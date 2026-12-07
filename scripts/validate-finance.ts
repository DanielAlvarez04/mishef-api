// Validación de los reportes de Finanzas con un periodo conocido.
//
// Uso:
//   npm run finance:validate
//   FINANCE_VALIDATE_ORG=naranja-pimienta npm run finance:validate
//
// Crea un juego de datos sintético y aislado ([VALIDACION FINANZAS]) dentro de
// una organización de desarrollo, llama directamente a `FinanceService` y
// compara el P&L, el flujo de caja, el IVA y el filtro por sucursal contra los
// importes calculados de forma independiente. Al terminar borra sus datos.
//
// No requiere la API en marcha ni toca datos reales: solo usa DATABASE_URL.
import 'dotenv/config';
import 'reflect-metadata';
import { PrismaClient, Role } from '@prisma/client';

import { AiSecretCipher } from '../src/finance/ai-secret-cipher';
import { FinanceService } from '../src/finance/finance.service';
import { rolesHavePermission } from '../src/common/permissions';
import { PrismaService } from '../src/prisma/prisma.service';

const MARKER = '[VALIDACION FINANZAS]';
const ORDER_KEY = 'validacion-finanzas';
const BRANCH_NAME = 'VALIDACION FINANZAS';
const PERIOD = { from: '2024-02-01', to: '2024-02-29' };
const FIXTURE_DATE = new Date(2024, 1, 15, 12, 0, 0);

let failures = 0;

function check(name: string, condition: boolean, detail = '') {
  if (condition) {
    console.log(`  PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${name}${detail ? ` → ${detail}` : ''}`);
  }
}

function near(actual: number, expected: number, tolerance = 0.02): boolean {
  return Math.abs(actual - expected) <= tolerance;
}

function money(value: number): string {
  return value.toFixed(2);
}

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('Falta DATABASE_URL en api/.env');
    process.exit(1);
  }

  const prisma = new PrismaService();
  const finance = new FinanceService(prisma, new AiSecretCipher());

  try {
    const slug = process.env.FINANCE_VALIDATE_ORG?.trim() || 'naranja-pimienta';
    const organization = await prisma.organization.findUnique({
      where: { slug },
      select: { id: true, name: true, slug: true },
    });

    if (!organization) {
      throw new Error(`No existe la organización ${slug}`);
    }

    const branch = await prisma.branch.findFirst({
      where: { organizationId: organization.id, isActive: true },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true },
    });

    if (!branch) {
      throw new Error('La organización no tiene sucursales activas');
    }

    // Garantiza cuentas y categorías por defecto antes de armar el fixture.
    await finance.summary(
      { organizationId: organization.id, branchId: null },
      PERIOD.from,
      PERIOD.to,
    );

    const [accounts, categories] = await Promise.all([
      prisma.financeAccount.findMany({
        where: { organizationId: organization.id },
        select: { id: true, name: true, type: true },
      }),
      prisma.financeCategory.findMany({
        where: { organizationId: organization.id },
        select: { id: true, name: true, group: true, isDeductible: true },
      }),
    ]);

    const cash = accounts.find((row) => row.type === 'CASH');
    const bank = accounts.find((row) => row.type === 'BANK');
    const cogsCategory = categories.find(
      (row) => row.name === 'Insumos y mercancía',
    );
    const rentCategory = categories.find((row) => row.name === 'Renta');
    const incomeCategory = categories.find(
      (row) => row.name === 'Otros ingresos',
    );

    if (!cash || !bank || !cogsCategory || !rentCategory || !incomeCategory) {
      throw new Error('Faltan cuentas o categorías por defecto de Finanzas');
    }

    // Artículo con receta completa para calcular el COGS teórico real.
    const items = await prisma.item.findMany({
      where: {
        organizationId: organization.id,
        recipes: { some: { isActive: true } },
      },
      select: {
        id: true,
        name: true,
        price: true,
        taxRate: true,
        recipes: {
          where: { isActive: true },
          select: {
            variantId: true,
            ingredients: {
              select: {
                quantity: true,
                isOptional: true,
                ingredient: { select: { unitCost: true } },
              },
            },
          },
        },
      },
    });

    const item = items.find((candidate) => {
      const recipe =
        candidate.recipes.find((row) => row.variantId === null) ??
        candidate.recipes[0];

      if (!recipe) return false;

      return recipe.ingredients
        .filter((line) => !line.isOptional)
        .every((line) => Number(line.ingredient.unitCost) > 0);
    });

    if (!item) {
      throw new Error('No hay artículos con receta completa para validar COGS');
    }

    const recipe =
      item.recipes.find((row) => row.variantId === null) ?? item.recipes[0];
    const unitCogs = recipe!.ingredients
      .filter((line) => !line.isOptional)
      .reduce(
        (sum, line) =>
          sum + Number(line.quantity) * Number(line.ingredient.unitCost),
        0,
      );

    console.log('\n[fixtures]');
    console.log(
      `  Organización ${organization.name} (${organization.slug}), sucursal ${branch.name}`,
    );
    console.log(
      `  Artículo ${item.name}: costo unitario ${money(unitCogs)}`,
    );

    await cleanup(prisma);

    const secondBranch = await prisma.branch.create({
      data: {
        organizationId: organization.id,
        name: BRANCH_NAME,
        isActive: true,
      },
      select: { id: true, name: true },
    });

    const quantity = 2;
    const subtotal = Number(item.price) * quantity;
    const taxRate = Number(item.taxRate ?? 0.16);
    const tax = subtotal * taxRate;
    const total = subtotal + tax;

    const order = await prisma.order.create({
      data: {
        organizationId: organization.id,
        branchId: branch.id,
        status: 'CLOSED',
        channel: 'DINE_IN',
        subtotal,
        taxTotal: tax,
        total,
        createdAt: FIXTURE_DATE,
        idempotencyKey: ORDER_KEY,
      },
      select: { id: true },
    });

    const round = await prisma.orderRound.create({
      data: {
        orderId: order.id,
        status: 'DELIVERED',
        sentAt: FIXTURE_DATE,
        readyAt: FIXTURE_DATE,
        deliveredAt: FIXTURE_DATE,
        createdAt: FIXTURE_DATE,
      },
      select: { id: true },
    });

    await prisma.orderItem.create({
      data: {
        orderRoundId: round.id,
        itemId: item.id,
        itemVariantId: null,
        itemName: item.name,
        itemPrice: item.price,
        taxRate,
        taxAmount: tax,
        quantity,
        subtotal,
      },
    });

    await prisma.payment.create({
      data: {
        organizationId: organization.id,
        branchId: branch.id,
        orderId: order.id,
        method: 'CASH',
        amount: total,
        status: 'CONFIRMED',
        paidAt: FIXTURE_DATE,
        confirmedAt: FIXTURE_DATE,
        createdAt: FIXTURE_DATE,
      },
    });

    const expenseCash = await prisma.financeEntry.create({
      data: {
        organizationId: organization.id,
        branchId: branch.id,
        kind: 'EXPENSE',
        direction: 'OUT',
        status: 'CONFIRMED',
        source: 'IMPORT',
        issueDate: FIXTURE_DATE,
        paidAt: FIXTURE_DATE,
        currency: 'MXN',
        subtotal: 1000,
        tax: 160,
        total: 1160,
        accountId: cash.id,
        categoryId: cogsCategory.id,
        description: `${MARKER} insumos`,
      },
      select: { id: true },
    });

    await prisma.financeEntry.create({
      data: {
        organizationId: organization.id,
        branchId: branch.id,
        kind: 'EXPENSE',
        direction: 'OUT',
        status: 'CONFIRMED',
        source: 'IMPORT',
        issueDate: FIXTURE_DATE,
        paidAt: FIXTURE_DATE,
        currency: 'MXN',
        subtotal: 2000,
        tax: 0,
        total: 2000,
        accountId: bank.id,
        categoryId: rentCategory.id,
        description: `${MARKER} renta`,
      },
    });

    await prisma.financeEntry.create({
      data: {
        organizationId: organization.id,
        branchId: branch.id,
        kind: 'OTHER_INCOME',
        direction: 'IN',
        status: 'CONFIRMED',
        source: 'IMPORT',
        issueDate: FIXTURE_DATE,
        paidAt: FIXTURE_DATE,
        currency: 'MXN',
        subtotal: 5000,
        tax: 0,
        total: 5000,
        accountId: bank.id,
        categoryId: incomeCategory.id,
        description: `${MARKER} otro ingreso`,
      },
    });

    // Gasto de otra sucursal: no debe aparecer en el consolidado por sucursal.
    const otherBranchEntry = await prisma.financeEntry.create({
      data: {
        organizationId: organization.id,
        branchId: secondBranch.id,
        kind: 'EXPENSE',
        direction: 'OUT',
        status: 'CONFIRMED',
        source: 'IMPORT',
        issueDate: FIXTURE_DATE,
        paidAt: FIXTURE_DATE,
        currency: 'MXN',
        subtotal: 999,
        tax: 0,
        total: 999,
        accountId: bank.id,
        categoryId: rentCategory.id,
        description: `${MARKER} otra sucursal`,
      },
      select: { id: true },
    });

    // -----------------------------------------------------------------------
    // f5-01: P&L con COGS teórico
    // -----------------------------------------------------------------------
    const expectedCogs = unitCogs * quantity;
    // El P&L usa el subtotal (sin IVA); el flujo de caja usa el total pagado.
    const expectedOpex = 1000 + 2000;
    const expectedUtility = subtotal + 5000 - expectedCogs - expectedOpex;

    const summary = await finance.summary(
      { organizationId: organization.id, branchId: branch.id },
      PERIOD.from,
      PERIOD.to,
    );
    const pnl = await finance.pnl(
      { organizationId: organization.id, branchId: branch.id },
      PERIOD.from,
      PERIOD.to,
    );

    console.log('\n[f5-01] P&L con COGS teórico');
    check('ventas netas del periodo', near(summary.sales.net, subtotal), money(summary.sales.net));
    check('COGS teórico de la receta', near(summary.cogs.total, expectedCogs), `${money(summary.cogs.total)} vs ${money(expectedCogs)}`);
    check('OPEX del periodo', near(summary.opex, expectedOpex), money(summary.opex));
    check('utilidad esperada', near(summary.utility, expectedUtility), `${money(summary.utility)} vs ${money(expectedUtility)}`);
    check('P&L coincide con el resumen', near(pnl.utility, summary.utility) && near(pnl.revenue.net, summary.sales.net));
    check('margen sobre ventas netas', near(pnl.margin, expectedUtility / subtotal, 0.0001), String(pnl.margin));
    console.log(
      `  Food cost: ${money((expectedCogs / subtotal) * 100)}% de ${money(subtotal)}`,
    );

    // -----------------------------------------------------------------------
    // f5-02: flujo de caja
    // -----------------------------------------------------------------------
    const cashFlow = await finance.cashFlow(
      { organizationId: organization.id, branchId: branch.id },
      PERIOD.from,
      PERIOD.to,
    );
    const expectedCashIn = total + 5000;
    const expectedCashOut = 1160 + 2000;

    console.log('\n[f5-02] Flujo de caja');
    check('entradas de caja', near(cashFlow.in, expectedCashIn), money(cashFlow.in));
    check('salidas de caja', near(cashFlow.out, expectedCashOut), money(cashFlow.out));
    check('neto = entradas − salidas', near(cashFlow.net, expectedCashIn - expectedCashOut), money(cashFlow.net));
    check('el desglose suma el neto', near(cashFlow.cashSales + cashFlow.bankSales + (expectedCashIn - total) - cashFlow.out, cashFlow.net));
    check('gastos de caja y banco separados', near(cashFlow.cashExpenses, 1160) && near(cashFlow.bankExpenses, 2000), `${money(cashFlow.cashExpenses)} / ${money(cashFlow.bankExpenses)}`);
    check('sin compras pendientes de enlazar', near(cashFlow.purchasesUnlinked, 0), money(cashFlow.purchasesUnlinked));

    // -----------------------------------------------------------------------
    // f5-03: IVA
    // -----------------------------------------------------------------------
    const iva = await finance.iva(
      { organizationId: organization.id, branchId: branch.id },
      PERIOD.from,
      PERIOD.to,
    );

    console.log('\n[f5-03] IVA');
    check('IVA trasladado de la venta', near(iva.transferred, tax), money(iva.transferred));
    check('IVA acreditable del gasto', near(iva.creditable, 160), money(iva.creditable));
    check('IVA a pagar = trasladado − acreditable', near(iva.payable, tax - 160), money(iva.payable));

    // -----------------------------------------------------------------------
    // f5-04: sucursal y roles
    // -----------------------------------------------------------------------
    const consolidated = await finance.summary(
      { organizationId: organization.id, branchId: null },
      PERIOD.from,
      PERIOD.to,
    );

    console.log('\n[f5-04] Sucursal y roles');
    check(
      'el consolidado incluye el gasto de otra sucursal',
      near(consolidated.expenses.total, summary.expenses.total + 999),
      `${money(consolidated.expenses.total)} vs ${money(summary.expenses.total + 999)}`,
    );
    check(
      'la sucursal excluye el gasto ajeno',
      near(summary.expenses.total, 3160) && near(consolidated.utility, expectedUtility - 999),
      `${money(summary.expenses.total)} / ${money(consolidated.utility)}`,
    );
    check(
      'el cajero no tiene permiso de reportes',
      rolesHavePermission([Role.CASHIER], 'finance:reports') === false,
    );
    check(
      'el cajero sí opera caja y gastos',
      rolesHavePermission([Role.CASHIER], 'finance:manage') === true,
    );
    check(
      'el perfil de contador lee reportes pero no edita',
      rolesHavePermission([Role.INVENTORY_MANAGER], 'finance:reports') &&
        !rolesHavePermission([Role.INVENTORY_MANAGER], 'finance:manage'),
    );
    check(
      'el supervisor ve reportes y aprueba',
      rolesHavePermission([Role.SUPERVISOR], 'finance:reports') &&
        rolesHavePermission([Role.SUPERVISOR], 'finance:approve'),
    );

    // El fixture se borra incluso si alguna comprobación falló.
    void expenseCash;
    void otherBranchEntry;
  } finally {
    await cleanup(prisma);
    await prisma.$disconnect();
  }

  console.log(
    failures === 0
      ? '\nFinanzas validadas: todas las comprobaciones pasaron.'
      : `\nFinanzas: ${failures} comprobación(es) fallaron.`,
  );
  process.exitCode = failures === 0 ? 0 : 1;
}

async function cleanup(prisma: PrismaClient) {
  await prisma.financeEntry.deleteMany({
    where: { description: { startsWith: MARKER } },
  });
  await prisma.order.deleteMany({ where: { idempotencyKey: ORDER_KEY } });
  await prisma.branch.deleteMany({
    where: { name: BRANCH_NAME },
  });
}

main().catch((error) => {
  console.error('Error inesperado:', error);
  process.exitCode = 1;
});
