import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CashMovementType,
  CashSessionStatus,
  FinanceCategoryGroup,
  FinanceEntryDirection,
  FinanceEntryKind,
  FinanceEntrySource,
  FinanceEntryStatus,
  FinancePaymentMethod,
  Prisma,
  PurchaseStatus,
} from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { readIntelSettings } from '../intel/intel.config';
import { AiSecretCipher } from './ai-secret-cipher';
import { computeFinanceEntryAmounts } from './finance-calculations';
import {
  CreateFinanceAccountDto,
  CreateFinanceCategoryDto,
  CreateFinanceEntryDto,
  CreateFinanceTransferDto,
  ListFinanceEntriesQueryDto,
  UpdateFinanceAccountDto,
  UpdateFinanceAiConfigDto,
  UpdateFinanceCategoryDto,
  UpdateFinanceEntryDto,
} from './dto/finance.dto';

interface Scope {
  organizationId: string;
  branchId: string | null;
}

interface DateRange {
  from: Date;
  to: Date;
}

const round2 = (value: number) =>
  Math.round((value + Number.EPSILON) * 100) / 100;

const round4 = (value: number) =>
  Math.round((value + Number.EPSILON) * 10000) / 10000;

function parseDate(value: string | undefined, fallback: Date): Date {
  if (!value) return fallback;

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestException('La fecha no es válida');
  }

  return date;
}

function startOfDay(date: Date): Date {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

function endOfDay(date: Date): Date {
  const copy = new Date(date);
  copy.setHours(23, 59, 59, 999);
  return copy;
}

function currentMonthRange(): DateRange {
  const now = new Date();
  return {
    from: startOfDay(new Date(now.getFullYear(), now.getMonth(), 1)),
    to: endOfDay(now),
  };
}

function parseRange(from?: string, to?: string): DateRange {
  const fallback = currentMonthRange();
  const start = startOfDay(parseDate(from, fallback.from));
  const end = endOfDay(parseDate(to, fallback.to));

  if (start > end) {
    throw new BadRequestException('El periodo no es válido');
  }

  return { from: start, to: end };
}

function decimal(value: number | undefined | null): Prisma.Decimal {
  return new Prisma.Decimal(value ?? 0);
}

function asNumber(value: Prisma.Decimal | number | null | undefined): number {
  return Number(value ?? 0);
}

@Injectable()
export class FinanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cipher: AiSecretCipher,
  ) {}

  // ---------------------------------------------------------------------------
  // Configuración de IA por organización
  // ---------------------------------------------------------------------------

  async getAiConfig(organizationId: string) {
    const config = await this.prisma.aiProviderConfig.findUnique({
      where: { organizationId },
    });

    if (!config) {
      // Sin configuración propia se muestra la de plataforma para que la UI
      // no llegue vacía y el usuario sepa qué modelos están activos.
      const env = readIntelSettings();
      const target = env.targets[0];

      if (!target) return null;

      return {
        provider: target.provider,
        baseUrl: target.baseUrl,
        model: target.model,
        visionModel:
          process.env.INTEL_VISION_MODEL?.trim() || target.model,
        pdfModel: process.env.INTEL_PDF_MODEL?.trim() || null,
        monthlyTokenLimit: env.monthlyTokenLimit,
        isEnabled: true,
        hasKey: false,
      };
    }

    return {
      provider: config.provider,
      baseUrl: config.baseUrl,
      model: config.model,
      visionModel: config.visionModel,
      pdfModel: config.pdfModel,
      monthlyTokenLimit: config.monthlyTokenLimit,
      isEnabled: config.isEnabled,
      hasKey: Boolean(config.apiKeyEncrypted),
    };
  }

  async updateAiConfig(
    scope: Scope,
    userId: string,
    dto: UpdateFinanceAiConfigDto,
  ) {
    const existing = await this.prisma.aiProviderConfig.findUnique({
      where: { organizationId: scope.organizationId },
    });

    if (!existing && (!dto.baseUrl || !dto.model)) {
      throw new BadRequestException(
        'Para configurar la IA indica la URL base y el modelo',
      );
    }

    const apiKeyEncrypted = dto.clearApiKey
      ? null
      : dto.apiKey?.trim()
        ? this.cipher.encrypt(dto.apiKey.trim())
        : (existing?.apiKeyEncrypted ?? null);

    const monthlyTokenLimit =
      dto.monthlyTokenLimit === undefined
        ? existing?.monthlyTokenLimit ?? null
        : dto.monthlyTokenLimit === 0
          ? null
          : dto.monthlyTokenLimit;

    if (!existing) {
      await this.prisma.aiProviderConfig.create({
        data: {
          organizationId: scope.organizationId,
          provider: dto.provider?.trim() || 'openai-compatible',
          baseUrl: dto.baseUrl!.trim(),
          model: dto.model!.trim(),
          visionModel: dto.visionModel?.trim() || null,
          pdfModel: dto.pdfModel?.trim() || null,
          monthlyTokenLimit,
          isEnabled: dto.isEnabled ?? true,
          apiKeyEncrypted,
        },
      });
    } else {
      await this.prisma.aiProviderConfig.update({
        where: { organizationId: scope.organizationId },
        data: {
          ...(dto.provider !== undefined
            ? { provider: dto.provider.trim() || 'openai-compatible' }
            : {}),
          ...(dto.baseUrl !== undefined ? { baseUrl: dto.baseUrl.trim() } : {}),
          ...(dto.model !== undefined ? { model: dto.model.trim() } : {}),
          ...(dto.visionModel !== undefined
            ? { visionModel: dto.visionModel?.trim() || null }
            : {}),
          ...(dto.pdfModel !== undefined
            ? { pdfModel: dto.pdfModel?.trim() || null }
            : {}),
          ...(monthlyTokenLimit !== undefined ? { monthlyTokenLimit } : {}),
          ...(dto.isEnabled !== undefined ? { isEnabled: dto.isEnabled } : {}),
          ...(dto.apiKey !== undefined || dto.clearApiKey
            ? { apiKeyEncrypted }
            : {}),
        },
      });
    }

    await this.audit(
      scope.organizationId,
      userId,
      'FINANCE_AI_CONFIG_UPDATED',
      scope.organizationId,
      { hasKey: Boolean(apiKeyEncrypted), provider: dto.provider ?? null },
    );

    return this.getAiConfig(scope.organizationId);
  }

  // ---------------------------------------------------------------------------
  // Catálogos base
  // ---------------------------------------------------------------------------

  async listAccounts(scope: Scope) {
    await this.ensureDefaults(scope.organizationId);

    return this.prisma.financeAccount.findMany({
      where: {
        organizationId: scope.organizationId,
        ...this.accountBranchWhere(scope.branchId),
      },
      orderBy: [{ type: 'asc' }, { name: 'asc' }],
    });
  }

  async createAccount(scope: Scope, dto: CreateFinanceAccountDto) {
    if (dto.branchId) {
      await this.assertBranch(scope.organizationId, dto.branchId);
    }

    return this.prisma.financeAccount.create({
      data: {
        organizationId: scope.organizationId,
        branchId: dto.branchId ?? scope.branchId ?? null,
        name: dto.name.trim(),
        type: dto.type,
        currency: dto.currency?.trim().toUpperCase() || 'MXN',
        openingBalance: decimal(dto.openingBalance),
        isActive: dto.isActive ?? true,
      },
    });
  }

  async updateAccount(scope: Scope, id: string, dto: UpdateFinanceAccountDto) {
    const account = await this.prisma.financeAccount.findFirst({
      where: { id, organizationId: scope.organizationId },
    });

    if (!account) throw new NotFoundException('Cuenta no encontrada');
    if (dto.branchId) await this.assertBranch(scope.organizationId, dto.branchId);

    return this.prisma.financeAccount.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.type !== undefined ? { type: dto.type } : {}),
        ...(dto.branchId !== undefined ? { branchId: dto.branchId } : {}),
        ...(dto.currency !== undefined
          ? { currency: dto.currency.trim().toUpperCase() }
          : {}),
        ...(dto.openingBalance !== undefined
          ? { openingBalance: decimal(dto.openingBalance) }
          : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
  }

  async listCategories(scope: Scope) {
    await this.ensureDefaults(scope.organizationId);

    return this.prisma.financeCategory.findMany({
      where: { organizationId: scope.organizationId },
      orderBy: [{ group: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }],
    });
  }

  async createCategory(scope: Scope, dto: CreateFinanceCategoryDto) {
    return this.prisma.financeCategory.create({
      data: {
        organizationId: scope.organizationId,
        name: dto.name.trim(),
        group: dto.group,
        costBehavior: dto.costBehavior ?? 'VARIABLE',
        isDeductible: dto.isDeductible ?? true,
        defaultTaxRate:
          dto.defaultTaxRate === undefined || dto.defaultTaxRate === null
            ? null
            : decimal(dto.defaultTaxRate),
        isActive: dto.isActive ?? true,
        sortOrder: dto.sortOrder ?? 0,
      },
    });
  }

  async updateCategory(
    scope: Scope,
    id: string,
    dto: UpdateFinanceCategoryDto,
  ) {
    const category = await this.prisma.financeCategory.findFirst({
      where: { id, organizationId: scope.organizationId },
    });

    if (!category) throw new NotFoundException('Categoría no encontrada');

    return this.prisma.financeCategory.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.group !== undefined ? { group: dto.group } : {}),
        ...(dto.costBehavior !== undefined
          ? { costBehavior: dto.costBehavior }
          : {}),
        ...(dto.isDeductible !== undefined
          ? { isDeductible: dto.isDeductible }
          : {}),
        ...(dto.defaultTaxRate !== undefined
          ? {
              defaultTaxRate:
                dto.defaultTaxRate === null ? null : decimal(dto.defaultTaxRate),
            }
          : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Gastos e ingresos
  // ---------------------------------------------------------------------------

  async listEntries(scope: Scope, query: ListFinanceEntriesQueryDto) {
    const range = parseRange(query.from, query.to);

    return this.prisma.financeEntry.findMany({
      where: {
        organizationId: scope.organizationId,
        ...this.entryBranchWhere(scope.branchId),
        issueDate: { gte: range.from, lte: range.to },
        ...(query.kind ? { kind: query.kind } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.accountId ? { accountId: query.accountId } : {}),
        ...(query.categoryId ? { categoryId: query.categoryId } : {}),
        ...(query.supplierId ? { supplierId: query.supplierId } : {}),
      },
      include: {
        category: { select: { id: true, name: true, group: true } },
        account: { select: { id: true, name: true, type: true } },
        supplier: { select: { id: true, name: true } },
        lines: true,
      },
      orderBy: [{ issueDate: 'desc' }, { createdAt: 'desc' }],
      take: query.limit ?? 200,
    });
  }

  async createEntry(
    scope: Scope,
    userId: string,
    dto: CreateFinanceEntryDto,
  ) {
    const issueDate = startOfDay(parseDate(dto.issueDate, new Date()));

    if (dto.accountId) {
      await this.assertAccount(scope.organizationId, dto.accountId);
    }
    if (dto.categoryId) {
      await this.assertCategory(scope.organizationId, dto.categoryId);
    }
    if (dto.supplierId) {
      await this.assertSupplier(scope.organizationId, dto.supplierId);
    }

    const computed = this.computeEntryAmounts(dto);
    const status = dto.status ?? FinanceEntryStatus.CONFIRMED;
    const paidAt =
      status === FinanceEntryStatus.DRAFT || status === FinanceEntryStatus.VOID
        ? null
        : issueDate;

    const entry = await this.prisma.financeEntry.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        kind: dto.kind,
        direction:
          dto.kind === FinanceEntryKind.EXPENSE
            ? FinanceEntryDirection.OUT
            : FinanceEntryDirection.IN,
        status,
        issueDate,
        dueDate: dto.dueDate ? startOfDay(parseDate(dto.dueDate, issueDate)) : null,
        paidAt,
        currency: dto.currency?.trim().toUpperCase() || 'MXN',
        subtotal: decimal(computed.subtotal),
        tax: decimal(computed.tax),
        total: decimal(computed.total),
        categoryId: dto.categoryId ?? null,
        accountId: dto.accountId ?? null,
        supplierId: dto.supplierId ?? null,
        customerName: dto.customerName?.trim() || null,
        description: dto.description.trim(),
        reference: dto.reference?.trim() || null,
        source: FinanceEntrySource.MANUAL,
        documentKey: dto.documentKey ?? null,
        documentMime: dto.documentMime ?? null,
        cfdiUuid: dto.cfdiUuid?.trim() || null,
        rfc: dto.rfc?.trim() || null,
        notes: dto.notes?.trim() || null,
        createdById: userId,
        lines: computed.lines.length
          ? {
              create: computed.lines.map((line) => ({
                description: line.description,
                quantity: decimal(line.quantity),
                unit: line.unit ?? null,
                unitPrice: decimal(line.unitPrice),
                subtotal: decimal(line.subtotal),
                taxRate:
                  line.taxRate === null || line.taxRate === undefined
                    ? null
                    : decimal(line.taxRate),
                tax: decimal(line.tax),
                total: decimal(line.total),
              })),
            }
          : undefined,
      },
      include: {
        category: { select: { id: true, name: true, group: true } },
        account: { select: { id: true, name: true, type: true } },
        supplier: { select: { id: true, name: true } },
        lines: true,
      },
    });

    if (dto.accountId && paidAt) {
      await this.linkCashMovement(scope, userId, entry.id, {
        accountId: dto.accountId,
        kind: dto.kind,
        total: computed.total,
        description: dto.description.trim(),
        categoryId: dto.categoryId ?? null,
        supplierId: dto.supplierId ?? null,
        documentKey: dto.documentKey ?? null,
      });

      await this.prisma.financePayment.create({
        data: {
          entryId: entry.id,
          accountId: dto.accountId,
          amount: decimal(computed.total),
          paidAt,
          method: FinancePaymentMethod.OTHER,
          reference: dto.reference?.trim() || null,
          createdById: userId,
        },
      });
    }

    await this.audit(scope.organizationId, userId, 'FINANCE_ENTRY_CREATED', entry.id, {
      kind: entry.kind,
      total: computed.total,
    });

    return this.prisma.financeEntry.findUniqueOrThrow({
      where: { id: entry.id },
      include: {
        category: { select: { id: true, name: true, group: true } },
        account: { select: { id: true, name: true, type: true } },
        supplier: { select: { id: true, name: true } },
        lines: true,
        cashMovement: true,
      },
    });
  }

  async updateEntry(
    scope: Scope,
    userId: string,
    id: string,
    dto: UpdateFinanceEntryDto,
  ) {
    const entry = await this.prisma.financeEntry.findFirst({
      where: { id, organizationId: scope.organizationId },
    });

    if (!entry) throw new NotFoundException('Movimiento no encontrado');
    if (entry.status === FinanceEntryStatus.VOID) {
      throw new BadRequestException('No se puede editar un movimiento anulado');
    }

    if (dto.accountId) {
      await this.assertAccount(scope.organizationId, dto.accountId);
    }
    if (dto.categoryId) {
      await this.assertCategory(scope.organizationId, dto.categoryId);
    }
    if (dto.supplierId) {
      await this.assertSupplier(scope.organizationId, dto.supplierId);
    }

    const subtotal =
      dto.subtotal !== undefined
        ? dto.subtotal
        : dto.total !== undefined
          ? Number(entry.subtotal) + Number(dto.total) - Number(entry.total)
          : undefined;
    const tax =
      dto.tax !== undefined
        ? dto.tax
        : dto.total !== undefined
          ? Number(entry.tax) + Number(dto.total) - Number(entry.total)
          : undefined;
    const total =
      dto.total !== undefined
        ? dto.total
        : subtotal !== undefined && tax !== undefined
          ? subtotal + tax
          : undefined;

    const updated = await this.prisma.financeEntry.update({
      where: { id },
      data: {
        ...(dto.issueDate
          ? { issueDate: startOfDay(parseDate(dto.issueDate, entry.issueDate)) }
          : {}),
        ...(dto.dueDate !== undefined
          ? {
              dueDate: dto.dueDate
                ? startOfDay(parseDate(dto.dueDate, entry.issueDate))
                : null,
            }
          : {}),
        ...(dto.accountId !== undefined ? { accountId: dto.accountId } : {}),
        ...(dto.categoryId !== undefined ? { categoryId: dto.categoryId } : {}),
        ...(dto.supplierId !== undefined ? { supplierId: dto.supplierId } : {}),
        ...(dto.customerName !== undefined
          ? { customerName: dto.customerName?.trim() || null }
          : {}),
        ...(dto.description !== undefined
          ? { description: dto.description.trim() }
          : {}),
        ...(dto.reference !== undefined
          ? { reference: dto.reference?.trim() || null }
          : {}),
        ...(subtotal !== undefined ? { subtotal: decimal(subtotal) } : {}),
        ...(tax !== undefined ? { tax: decimal(tax) } : {}),
        ...(total !== undefined ? { total: decimal(total) } : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes?.trim() || null } : {}),
        ...(dto.cfdiUuid !== undefined
          ? { cfdiUuid: dto.cfdiUuid?.trim() || null }
          : {}),
        ...(dto.rfc !== undefined ? { rfc: dto.rfc?.trim() || null } : {}),
        ...(dto.status !== undefined
          ? {
              status: dto.status,
              paidAt:
                dto.status === FinanceEntryStatus.DRAFT ||
                dto.status === FinanceEntryStatus.VOID
                  ? null
                  : (entry.paidAt ?? new Date()),
            }
          : {}),
      },
    });

    await this.audit(scope.organizationId, userId, 'FINANCE_ENTRY_UPDATED', id, {
      fields: Object.keys(dto),
    });

    return updated;
  }

  async confirmEntry(scope: Scope, userId: string, id: string) {
    const entry = await this.prisma.financeEntry.findFirst({
      where: { id, organizationId: scope.organizationId },
    });

    if (!entry) throw new NotFoundException('Movimiento no encontrado');
    if (entry.status === FinanceEntryStatus.VOID) {
      throw new BadRequestException('El movimiento está anulado');
    }

    const updated = await this.prisma.financeEntry.update({
      where: { id },
      data: {
        status: FinanceEntryStatus.CONFIRMED,
        paidAt: entry.paidAt ?? entry.issueDate,
        approvedById: userId,
        approvedAt: new Date(),
      },
    });

    await this.audit(scope.organizationId, userId, 'FINANCE_ENTRY_CONFIRMED', id);
    return updated;
  }

  async voidEntry(scope: Scope, userId: string, id: string) {
    const entry = await this.prisma.financeEntry.findFirst({
      where: { id, organizationId: scope.organizationId },
    });

    if (!entry) throw new NotFoundException('Movimiento no encontrado');

    const updated = await this.prisma.financeEntry.update({
      where: { id },
      data: {
        status: FinanceEntryStatus.VOID,
        paidAt: null,
      },
    });

    await this.prisma.cashMovement.deleteMany({
      where: { financeEntryId: id },
    });

    await this.audit(scope.organizationId, userId, 'FINANCE_ENTRY_VOID', id);
    return updated;
  }

  async createTransfer(
    scope: Scope,
    userId: string,
    dto: CreateFinanceTransferDto,
  ) {
    if (dto.fromAccountId === dto.toAccountId) {
      throw new BadRequestException('Elige dos cuentas distintas');
    }

    await this.assertAccount(scope.organizationId, dto.fromAccountId);
    await this.assertAccount(scope.organizationId, dto.toAccountId);

    const transfer = await this.prisma.financeTransfer.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        fromAccountId: dto.fromAccountId,
        toAccountId: dto.toAccountId,
        amount: decimal(dto.amount),
        fee: decimal(dto.fee),
        reference: dto.reference?.trim() || null,
        occurredAt: parseDate(dto.occurredAt, new Date()),
        createdById: userId,
      },
    });

    await this.audit(
      scope.organizationId,
      userId,
      'FINANCE_TRANSFER_CREATED',
      transfer.id,
      { amount: dto.amount },
    );

    return transfer;
  }

  // ---------------------------------------------------------------------------
  // Reportes
  // ---------------------------------------------------------------------------

  async summary(scope: Scope, from?: string, to?: string) {
    await this.ensureDefaults(scope.organizationId);
    const range = parseRange(from, to);
    const branchFilter = this.operationBranchWhere(scope.branchId);

    const [orders, expenses, purchases, purchaseTax, unlinkedPurchases] =
      await Promise.all([
        this.prisma.order.findMany({
          where: {
            organizationId: scope.organizationId,
            ...branchFilter,
            createdAt: { gte: range.from, lte: range.to },
            status: { not: 'CANCELLED' },
            payments: {
              some: {
                status: 'CONFIRMED',
                confirmedAt: { gte: range.from, lte: range.to },
              },
            },
          },
          select: {
            id: true,
            subtotal: true,
            taxTotal: true,
            total: true,
            payments: {
              where: {
                status: 'CONFIRMED',
                confirmedAt: { gte: range.from, lte: range.to },
              },
              select: { amount: true, tipAmount: true, method: true },
            },
          },
        }),
        this.prisma.financeEntry.findMany({
          where: {
            organizationId: scope.organizationId,
            ...this.entryBranchWhere(scope.branchId),
            issueDate: { gte: range.from, lte: range.to },
            status: {
              in: [FinanceEntryStatus.CONFIRMED, FinanceEntryStatus.PAID],
            },
          },
          include: {
            category: { select: { id: true, name: true, group: true, isDeductible: true } },
            account: { select: { id: true, name: true, type: true } },
            supplier: { select: { id: true, name: true } },
          },
        }),
        this.prisma.purchase.aggregate({
          where: {
            organizationId: scope.organizationId,
            ...branchFilter,
            status: PurchaseStatus.APPROVED,
            purchasedAt: { gte: range.from, lte: range.to },
          },
          _sum: { total: true },
          _count: { _all: true },
        }),
        this.prisma.purchaseItem.aggregate({
          where: {
            purchase: {
              organizationId: scope.organizationId,
              ...branchFilter,
              status: PurchaseStatus.APPROVED,
              purchasedAt: { gte: range.from, lte: range.to },
            },
          },
          _sum: { taxAmount: true },
        }),
        this.prisma.purchase.aggregate({
          where: {
            organizationId: scope.organizationId,
            ...branchFilter,
            status: PurchaseStatus.APPROVED,
            purchasedAt: { gte: range.from, lte: range.to },
            financeEntryId: null,
          },
          _sum: { total: true },
        }),
      ]);

    const salesNet = orders.reduce(
      (sum, order) => sum + asNumber(order.subtotal),
      0,
    );
    const salesTax = orders.reduce(
      (sum, order) => sum + asNumber(order.taxTotal),
      0,
    );
    const salesGross = orders.reduce(
      (sum, order) => sum + asNumber(order.total),
      0,
    );
    const tips = orders.reduce(
      (sum, order) =>
        sum +
        order.payments.reduce(
          (paymentSum, payment) => paymentSum + asNumber(payment.tipAmount),
          0,
        ),
      0,
    );
    const cashSales = orders.reduce(
      (sum, order) =>
        sum +
        order.payments
          .filter((payment) => payment.method === 'CASH')
          .reduce((paymentSum, payment) => paymentSum + asNumber(payment.amount), 0),
      0,
    );
    const bankSales = salesGross - cashSales;

    const cogs = await this.theoreticalCogs(
      scope.organizationId,
      scope.branchId,
      range,
      orders.map((order) => order.id),
    );

    let opex = 0;
    let payroll = 0;
    let taxes = 0;
    let otherIncome = 0;
    let otherIncomeCash = 0;
    let expensesTotal = 0;
    let expensesTax = 0;
    let cashExpenses = 0;
    let bankExpenses = 0;
    const byCategory = new Map<string, { name: string; total: number }>();

    for (const entry of expenses) {
      const subtotal = asNumber(entry.subtotal) || asNumber(entry.total) - asNumber(entry.tax);
      const total = asNumber(entry.total);

      if (entry.kind === FinanceEntryKind.OTHER_INCOME) {
        otherIncome += subtotal;
        otherIncomeCash += total;
        continue;
      }

      expensesTotal += total;
      if (entry.category?.isDeductible !== false) {
        expensesTax += asNumber(entry.tax);
      }

      if (entry.account?.type === 'CASH') cashExpenses += total;
      else bankExpenses += total;

      const group = entry.category?.group ?? FinanceCategoryGroup.OTHER;

      if (group === FinanceCategoryGroup.PAYROLL) payroll += subtotal;
      else if (group === FinanceCategoryGroup.TAX) taxes += subtotal;
      else opex += subtotal;

      const key = entry.category?.id ?? 'sin-categoria';
      const current = byCategory.get(key) ?? {
        name: entry.category?.name ?? 'Sin categoría',
        total: 0,
      };
      current.total += total;
      byCategory.set(key, current);
    }

    const purchasesTotal = asNumber(purchases._sum.total);
    const purchasesTax = asNumber(purchaseTax._sum.taxAmount);
    const purchasesUnlinked = asNumber(unlinkedPurchases._sum.total);

    const salesTransferredTax = salesTax;
    const ivaCreditable = purchasesTax + expensesTax;
    const ivaPayable = salesTransferredTax - ivaCreditable;

    const cashIn = cashSales + bankSales + otherIncomeCash;
    const cashOut = expensesTotal + purchasesUnlinked;
    const cashNet = cashIn - cashOut;
    const utility =
      salesNet + otherIncome - cogs.total - opex - payroll - taxes;

    const suppliers = await this.supplierTotals(
      scope,
      range,
      purchasesTotal,
      expenses,
    );

    return {
      period: {
        from: range.from.toISOString(),
        to: range.to.toISOString(),
      },
      sales: {
        net: round2(salesNet),
        tax: round2(salesTax),
        gross: round2(salesGross),
        tips: round2(tips),
        orders: orders.length,
        cash: round2(cashSales),
        bank: round2(bankSales),
      },
      purchases: {
        total: round2(purchasesTotal),
        tax: round2(purchasesTax),
        count: purchases._count._all,
      },
      expenses: {
        total: round2(expensesTotal),
        tax: round2(expensesTax),
        cash: round2(cashExpenses),
        bank: round2(bankExpenses),
        byCategory: [...byCategory]
          .map(([id, value]) => ({ id, ...value, total: round2(value.total) }))
          .sort((left, right) => right.total - left.total),
      },
      cogs: {
        total: round2(cogs.total),
        incompleteLines: cogs.incomplete,
      },
      opex: round2(opex),
      payroll: round2(payroll),
      taxes: round2(taxes),
      otherIncome: round2(otherIncome),
      utility: round2(utility),
      margin: salesNet > 0 ? round4(utility / salesNet) : 0,
      cash: {
        in: round2(cashIn),
        out: round2(cashOut),
        net: round2(cashNet),
        cashSales: round2(cashSales),
        bankSales: round2(bankSales),
        cashExpenses: round2(cashExpenses),
        bankExpenses: round2(bankExpenses),
        purchasesUnlinked: round2(purchasesUnlinked),
      },
      iva: {
        transferred: round2(salesTransferredTax),
        creditable: round2(ivaCreditable),
        purchases: round2(purchasesTax),
        expenses: round2(expensesTax),
        payable: round2(ivaPayable),
      },
      topSuppliers: suppliers,
    };
  }

  async pnl(scope: Scope, from?: string, to?: string) {
    const summary = await this.summary(scope, from, to);

    return {
      period: summary.period,
      revenue: {
        net: summary.sales.net,
        otherIncome: summary.otherIncome,
      },
      cogs: summary.cogs,
      opex: summary.opex,
      payroll: summary.payroll,
      taxes: summary.taxes,
      utility: summary.utility,
      margin: summary.margin,
      purchasesMemo: summary.purchases.total,
    };
  }

  async cashFlow(scope: Scope, from?: string, to?: string) {
    const summary = await this.summary(scope, from, to);

    return {
      period: summary.period,
      ...summary.cash,
    };
  }

  async iva(scope: Scope, from?: string, to?: string) {
    const summary = await this.summary(scope, from, to);
    return { period: summary.period, ...summary.iva };
  }

  async supplierSpend(scope: Scope, from?: string, to?: string) {
    const range = parseRange(from, to);
    return this.supplierTotals(scope, range, 0, []);
  }

  // ---------------------------------------------------------------------------
  // Utilidades
  // ---------------------------------------------------------------------------

  private async supplierTotals(
    scope: Scope,
    range: DateRange,
    _purchasesTotal: number,
    expenses: Array<{
      supplier: { id: string; name: string } | null;
      total: Prisma.Decimal;
      kind: FinanceEntryKind;
    }>,
  ) {
    const branchFilter = this.operationBranchWhere(scope.branchId);
    const [purchases, entries] = await Promise.all([
      this.prisma.purchase.groupBy({
        by: ['supplierId'],
        where: {
          organizationId: scope.organizationId,
          ...branchFilter,
          status: PurchaseStatus.APPROVED,
          purchasedAt: { gte: range.from, lte: range.to },
          supplierId: { not: null },
        },
        _sum: { total: true },
      }),
      Promise.resolve(expenses),
    ]);

    const supplierIds = [
      ...new Set([
        ...purchases.map((row) => row.supplierId).filter(Boolean),
        ...entries
          .map((entry) => entry.supplier?.id)
          .filter((id): id is string => Boolean(id)),
      ]),
    ] as string[];

    const names = await this.prisma.supplier.findMany({
      where: { id: { in: supplierIds }, organizationId: scope.organizationId },
      select: { id: true, name: true },
    });
    const nameMap = new Map(names.map((supplier) => [supplier.id, supplier.name]));
    const totals = new Map<string, { id: string; name: string; purchases: number; expenses: number }>();

    for (const row of purchases) {
      if (!row.supplierId) continue;
      const current = totals.get(row.supplierId) ?? {
        id: row.supplierId,
        name: nameMap.get(row.supplierId) ?? 'Proveedor',
        purchases: 0,
        expenses: 0,
      };
      current.purchases += asNumber(row._sum.total);
      totals.set(row.supplierId, current);
    }

    for (const entry of entries) {
      if (!entry.supplier || entry.kind !== FinanceEntryKind.EXPENSE) continue;
      const current = totals.get(entry.supplier.id) ?? {
        id: entry.supplier.id,
        name: entry.supplier.name,
        purchases: 0,
        expenses: 0,
      };
      current.expenses += asNumber(entry.total);
      totals.set(entry.supplier.id, current);
    }

    return [...totals.values()]
      .map((row) => ({
        ...row,
        purchases: round2(row.purchases),
        expenses: round2(row.expenses),
        total: round2(row.purchases + row.expenses),
      }))
      .sort((left, right) => right.total - left.total)
      .slice(0, 20);
  }

  private async theoreticalCogs(
    organizationId: string,
    branchId: string | null,
    range: DateRange,
    orderIds: string[],
  ) {
    if (orderIds.length === 0) return { total: 0, incomplete: 0 };

    const items = await this.prisma.orderItem.findMany({
      where: {
        orderRound: {
          order: {
            id: { in: orderIds },
            organizationId,
            ...(branchId ? { branchId } : {}),
          },
        },
      },
      select: {
        itemVariantId: true,
        quantity: true,
        item: {
          select: {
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
        },
      },
    });

    let total = 0;
    let incomplete = 0;

    for (const line of items) {
      const recipe =
        line.item.recipes.find(
          (candidate) => candidate.variantId === line.itemVariantId,
        ) ??
        line.item.recipes.find((candidate) => candidate.variantId === null);

      if (!recipe) {
        incomplete += line.quantity;
        continue;
      }

      let unitCost = 0;
      let missing = false;

      for (const ingredient of recipe.ingredients) {
        if (ingredient.isOptional) continue;

        const cost = asNumber(ingredient.ingredient.unitCost);
        if (cost <= 0) {
          missing = true;
          continue;
        }

        unitCost += asNumber(ingredient.quantity) * cost;
      }

      if (missing) incomplete += line.quantity;
      total += unitCost * line.quantity;
    }

    return { total, incomplete };
  }

  /**
   * Refleja el gasto/ingreso en la caja operativa cuando la cuenta es CASH.
   *
   * La caja del POS se lleva por turno. Si no hay turno abierto, el gasto
   * queda solo en Finanzas; el usuario puede abrir caja y recalcular.
   */
  private async linkCashMovement(
    scope: Scope,
    userId: string,
    entryId: string,
    input: {
      accountId: string;
      kind: FinanceEntryKind;
      total: number;
      description: string;
      categoryId: string | null;
      supplierId: string | null;
      documentKey: string | null;
    },
  ) {
    const account = await this.prisma.financeAccount.findFirst({
      where: { id: input.accountId, organizationId: scope.organizationId },
      select: { type: true },
    });

    if (account?.type !== 'CASH') return;

    const session = await this.prisma.cashSession.findFirst({
      where: {
        organizationId: scope.organizationId,
        ...(scope.branchId ? { branchId: scope.branchId } : {}),
        status: CashSessionStatus.OPEN,
      },
      orderBy: { openedAt: 'desc' },
    });

    if (!session) return;

    await this.prisma.cashMovement.upsert({
      where: { financeEntryId: entryId },
      create: {
        organizationId: scope.organizationId,
        branchId: session.branchId ?? scope.branchId,
        sessionId: session.id,
        type:
          input.kind === FinanceEntryKind.EXPENSE
            ? CashMovementType.EXPENSE
            : CashMovementType.DEPOSIT,
        amount: decimal(input.total),
        reason: input.description,
        userId,
        financeEntryId: entryId,
        categoryId: input.categoryId,
        supplierId: input.supplierId,
        attachmentKey: input.documentKey,
      },
      update: {
        amount: decimal(input.total),
        reason: input.description,
        categoryId: input.categoryId,
        supplierId: input.supplierId,
        attachmentKey: input.documentKey,
      },
    });
  }

  private computeEntryAmounts(dto: CreateFinanceEntryDto) {
    return computeFinanceEntryAmounts(dto);
  }

  private accountBranchWhere(branchId: string | null) {
    return branchId
      ? { OR: [{ branchId }, { branchId: null }] }
      : {};
  }

  private entryBranchWhere(branchId: string | null) {
    return branchId
      ? { OR: [{ branchId }, { branchId: null }] }
      : {};
  }

  private operationBranchWhere(branchId: string | null) {
    return branchId ? { branchId } : {};
  }

  private async assertBranch(organizationId: string, branchId: string) {
    const branch = await this.prisma.branch.findFirst({
      where: { id: branchId, organizationId },
    });
    if (!branch) throw new NotFoundException('Sucursal no encontrada');
  }

  private async assertAccount(organizationId: string, accountId: string) {
    const account = await this.prisma.financeAccount.findFirst({
      where: { id: accountId, organizationId },
    });
    if (!account) throw new NotFoundException('Cuenta no encontrada');
  }

  private async assertCategory(organizationId: string, categoryId: string) {
    const category = await this.prisma.financeCategory.findFirst({
      where: { id: categoryId, organizationId },
    });
    if (!category) throw new NotFoundException('Categoría no encontrada');
  }

  private async assertSupplier(organizationId: string, supplierId: string) {
    const supplier = await this.prisma.supplier.findFirst({
      where: { id: supplierId, organizationId },
    });
    if (!supplier) throw new NotFoundException('Proveedor no encontrado');
  }

  private async audit(
    organizationId: string,
    userId: string,
    action: string,
    entityId: string,
    newValues?: Record<string, unknown>,
  ) {
    await this.prisma.auditLog.create({
      data: {
        organizationId,
        userId,
        action,
        entity: 'FinanceEntry',
        entityId,
        newValues: newValues
          ? (newValues as Prisma.InputJsonValue)
          : undefined,
      },
    });
  }

  private async ensureDefaults(organizationId: string) {
    await this.prisma.financeAccount.createMany({
      data: [
        {
          organizationId,
          name: 'Caja',
          type: 'CASH',
          currency: 'MXN',
        },
        {
          organizationId,
          name: 'Banco',
          type: 'BANK',
          currency: 'MXN',
        },
      ],
      skipDuplicates: true,
    });

    const categories: Array<{
      name: string;
      group: FinanceCategoryGroup;
      costBehavior: 'FIXED' | 'VARIABLE' | 'MIXED';
      isDeductible: boolean;
      sortOrder: number;
    }> = [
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

    await this.prisma.financeCategory.createMany({
      data: categories.map((category) => ({
        organizationId,
        ...category,
      })),
      skipDuplicates: true,
    });
  }
}
