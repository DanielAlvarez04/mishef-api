// Seed de demostración de Finanzas.
//
// Uso:
//   FINANCE_DEMO_ORG=naranja-pimienta npm run finance:demo
//
// Es idempotente: crea cuentas/categorías faltantes y tres movimientos demo
// solo si no existen. No borra ni modifica datos reales.
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  console.error('Falta DATABASE_URL en api/.env');
  process.exit(1);
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString }),
});

const categories = [
  { name: 'Insumos y mercancía', group: 'COGS', costBehavior: 'VARIABLE', isDeductible: true, sortOrder: 10 },
  { name: 'Nómina', group: 'PAYROLL', costBehavior: 'FIXED', isDeductible: true, sortOrder: 20 },
  { name: 'Renta', group: 'OCCUPANCY', costBehavior: 'FIXED', isDeductible: true, sortOrder: 30 },
  { name: 'Luz, agua y gas', group: 'OCCUPANCY', costBehavior: 'VARIABLE', isDeductible: true, sortOrder: 31 },
  { name: 'Internet y teléfono', group: 'OCCUPANCY', costBehavior: 'FIXED', isDeductible: true, sortOrder: 32 },
  { name: 'Operación', group: 'OPEX', costBehavior: 'VARIABLE', isDeductible: true, sortOrder: 40 },
  { name: 'Limpieza', group: 'OPEX', costBehavior: 'VARIABLE', isDeductible: true, sortOrder: 41 },
  { name: 'Mantenimiento', group: 'OPEX', costBehavior: 'VARIABLE', isDeductible: true, sortOrder: 42 },
  { name: 'Marketing', group: 'OPEX', costBehavior: 'VARIABLE', isDeductible: true, sortOrder: 43 },
  { name: 'Comisiones bancarias', group: 'OPEX', costBehavior: 'VARIABLE', isDeductible: true, sortOrder: 44 },
  { name: 'Software y servicios', group: 'OPEX', costBehavior: 'FIXED', isDeductible: true, sortOrder: 45 },
  { name: 'Otros gastos', group: 'OTHER', costBehavior: 'MIXED', isDeductible: true, sortOrder: 90 },
  { name: 'Otros ingresos', group: 'REVENUE', costBehavior: 'VARIABLE', isDeductible: false, sortOrder: 100 },
  { name: 'Impuestos', group: 'TAX', costBehavior: 'FIXED', isDeductible: false, sortOrder: 110 },
  { name: 'Intereses', group: 'FINANCING', costBehavior: 'FIXED', isDeductible: true, sortOrder: 120 },
  { name: 'Equipos', group: 'CAPEX', costBehavior: 'FIXED', isDeductible: true, sortOrder: 130 },
];

function firstOfMonth() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

try {
  const slug = process.env.FINANCE_DEMO_ORG?.trim();
  const organization = slug
    ? await prisma.organization.findUnique({ where: { slug } })
    : await prisma.organization.findFirst({ orderBy: { createdAt: 'asc' } });

  if (!organization) {
    throw new Error(
      slug
        ? `No existe la organización ${slug}`
        : 'No hay organizaciones en la base',
    );
  }

  await prisma.financeAccount.createMany({
    data: [
      { organizationId: organization.id, name: 'Caja', type: 'CASH', currency: 'MXN' },
      { organizationId: organization.id, name: 'Banco', type: 'BANK', currency: 'MXN' },
    ],
    skipDuplicates: true,
  });

  await prisma.financeCategory.createMany({
    data: categories.map((category) => ({
      organizationId: organization.id,
      ...category,
    })),
    skipDuplicates: true,
  });

  const [accounts, savedCategories] = await Promise.all([
    prisma.financeAccount.findMany({
      where: { organizationId: organization.id },
      select: { id: true, name: true, type: true },
    }),
    prisma.financeCategory.findMany({
      where: { organizationId: organization.id },
      select: { id: true, name: true },
    }),
  ]);

  const cash = accounts.find((account) => account.type === 'CASH');
  const bank = accounts.find((account) => account.type === 'BANK');
  const category = (name) => savedCategories.find((row) => row.name === name);

  const demos = [
    {
      kind: 'EXPENSE',
      direction: 'OUT',
      description: 'Renta de local (demo)',
      total: 15000,
      tax: 0,
      subtotal: 15000,
      issueDate: firstOfMonth(),
      accountId: bank?.id ?? null,
      categoryId: category('Renta')?.id ?? null,
    },
    {
      kind: 'EXPENSE',
      direction: 'OUT',
      description: 'Compra de insumos (demo)',
      total: 2500,
      tax: 344.83,
      subtotal: 2155.17,
      issueDate: new Date(),
      accountId: cash?.id ?? null,
      categoryId: category('Insumos y mercancía')?.id ?? null,
    },
    {
      kind: 'OTHER_INCOME',
      direction: 'IN',
      description: 'Renta de salón (demo)',
      total: 3500,
      tax: 0,
      subtotal: 3500,
      issueDate: new Date(),
      accountId: bank?.id ?? null,
      categoryId: category('Otros ingresos')?.id ?? null,
    },
  ];

  let created = 0;

  for (const demo of demos) {
    const existing = await prisma.financeEntry.findFirst({
      where: {
        organizationId: organization.id,
        description: demo.description,
      },
      select: { id: true },
    });

    if (existing) continue;

    await prisma.financeEntry.create({
      data: {
        organizationId: organization.id,
        kind: demo.kind,
        direction: demo.direction,
        status: 'CONFIRMED',
        issueDate: demo.issueDate,
        paidAt: demo.issueDate,
        currency: 'MXN',
        subtotal: demo.subtotal,
        tax: demo.tax,
        total: demo.total,
        accountId: demo.accountId,
        categoryId: demo.categoryId,
        description: demo.description,
        source: 'IMPORT',
      },
    });
    created += 1;
  }

  console.log('Finanzas demo listo');
  console.log(`  Organización: ${organization.name} (${organization.slug})`);
  console.log(`  Cuentas: ${accounts.map((account) => account.name).join(', ')}`);
  console.log(`  Categorías: ${savedCategories.length}`);
  console.log(`  Movimientos demo creados: ${created}`);
} finally {
  await prisma.$disconnect();
}
