import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CashMode,
  CashMovementType,
  CashSessionStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  Role,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PointReceiptPrintService } from '../mercadopago/point-receipt-print.service';
import {
  buildCashCutLines,
  cashCutPdf,
  cashCutPointText,
  type CashCutSnapshot,
} from './cash-cut-ticket';
import {
  CashMovementDto,
  CloseCashSessionDto,
  CreateCashCutDto,
  ListCashSessionsQueryDto,
  OpenCashSessionDto,
} from './dto/cash.dto';

const sessionInclude = {
  branch: { select: { id: true, name: true, cashMode: true } },
  openedBy: { select: { id: true, name: true, username: true } },
  closedBy: { select: { id: true, name: true, username: true } },
} satisfies Prisma.CashSessionInclude;

const cashCutInclude = {
  user: { select: { id: true, name: true, username: true } },
  branch: { select: { id: true, name: true } },
} satisfies Prisma.CashCutInclude;

type CashCutWithRelations = Prisma.CashCutGetPayload<{
  include: typeof cashCutInclude;
}>;

const movementInclude = {
  user: { select: { id: true, name: true, username: true } },
} satisfies Prisma.CashMovementInclude;

const paymentInclude = {
  user: { select: { id: true, name: true, username: true } },
  tipRecipient: { select: { id: true, name: true, username: true } },
  order: {
    select: {
      id: true,
      tableNumber: true,
      channel: true,
      isTakeaway: true,
      status: true,
      total: true,
    },
  },
} satisfies Prisma.PaymentInclude;

export type CashSessionView = ReturnType<CashService['toSessionView']>;

@Injectable()
export class CashService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly receiptPrint: PointReceiptPrintService,
  ) {}

  /** Turno abierto de la sucursal activa (o el del cajero en modo por cajero). */
  async current(
    organizationId: string | null,
    branchId: string | null,
    userId?: string | null,
  ) {
    if (!organizationId) {
      return { session: null, summary: null, mode: CashMode.SHARED };
    }

    const mode = await this.resolveCashMode(organizationId, branchId);
    const session = await this.prisma.cashSession.findFirst({
      where: {
        organizationId,
        branchId,
        status: CashSessionStatus.OPEN,
        ...(mode === CashMode.PER_CASHIER
          ? { openedById: userId ?? '__none__' }
          : {}),
      },
      include: sessionInclude,
      orderBy: { openedAt: 'desc' },
    });

    if (!session) return { session: null, summary: null, mode };

    return { ...(await this.detailData(session)), mode };
  }

  /** Modo de caja configurado en la sucursal (compartido si no hay sucursal). */
  private async resolveCashMode(
    organizationId: string,
    branchId: string | null,
  ): Promise<CashMode> {
    if (!branchId) return CashMode.SHARED;

    const branch = await this.prisma.branch.findFirst({
      where: { id: branchId, organizationId },
      select: { cashMode: true },
    });

    return branch?.cashMode ?? CashMode.SHARED;
  }

  /** En caja por cajero solo el dueño del turno o un ADMIN pueden operarlo. */
  private assertCanOperate(
    session: {
      openedById: string | null;
      branch?: { cashMode?: CashMode | null } | null;
    },
    userId: string,
    roles: readonly Role[] = [],
  ) {
    if ((session.branch?.cashMode ?? CashMode.SHARED) !== CashMode.PER_CASHIER) {
      return;
    }

    if (session.openedById === userId || roles.includes(Role.ADMIN)) return;

    throw new ForbiddenException(
      'Solo el cajero que abrió esta caja o un administrador puede operar este turno',
    );
  }

  async open(
    organizationId: string | null,
    branchId: string | null,
    userId: string,
    dto: OpenCashSessionDto,
  ) {
    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const openingFloat = new Prisma.Decimal(dto.openingFloat ?? 0).toDecimalPlaces(
      2,
    );
    const session = await this.prisma.$transaction(async (tx) => {
      // Serializa las aperturas de la sucursal (o de la organización sin
      // sucursal) para que dos cajeros no abran una caja compartida a la vez.
      let mode: CashMode = CashMode.SHARED;

      if (branchId) {
        const locked = await tx.$queryRaw<Array<{ cashMode: CashMode }>>`
          SELECT "cashMode"::text AS "cashMode"
          FROM "Branch"
          WHERE "id" = ${branchId} AND "organizationId" = ${organizationId}
          FOR UPDATE
        `;

        mode = locked[0]?.cashMode ?? CashMode.SHARED;
      } else {
        await tx.$queryRaw`
          SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} FOR UPDATE
        `;
      }

      const existing = await tx.cashSession.findFirst({
        where: {
          organizationId,
          branchId,
          status: CashSessionStatus.OPEN,
          ...(mode === CashMode.PER_CASHIER ? { openedById: userId } : {}),
        },
        select: { id: true, openedAt: true },
      });

      if (existing) {
        throw new ConflictException(
          mode === CashMode.PER_CASHIER
            ? 'Ya tienes una caja abierta en esta sucursal. Ciérrala antes de abrir otra.'
            : 'Ya hay una caja abierta en esta sucursal. Ciérrala antes de abrir otra.',
        );
      }

      const created = await tx.cashSession.create({
        data: {
          organizationId,
          branchId,
          openedById: userId,
          openingFloat,
        },
        include: sessionInclude,
      });

      await tx.auditLog.create({
        data: {
          organizationId,
          userId,
          action: 'cash.opened',
          entity: 'CashSession',
          entityId: created.id,
          newValues: {
            branchId,
            openingFloat: openingFloat.toFixed(2),
          },
        },
      });

      return created;
    });

    return this.detailData(session);
  }

  async close(
    organizationId: string | null,
    sessionId: string,
    userId: string,
    dto: CloseCashSessionDto,
    roles: readonly Role[] = [],
  ) {
    const session = await this.findSession(organizationId, sessionId);
    this.assertCanOperate(session, userId, roles);
    const idempotencyKey = dto.idempotencyKey?.trim() || null;

    if (session.status !== CashSessionStatus.OPEN) {
      // Reintento del mismo cierre (red perdida después de que el servidor
      // cerró): devuelve el turno ya cerrado en vez de fallar.
      if (
        idempotencyKey &&
        session.closeIdempotencyKey === idempotencyKey
      ) {
        return this.detailData(session);
      }

      throw new BadRequestException('La caja ya está cerrada');
    }

    const reviewCount = await this.prisma.payment.count({
      where: {
        sessionId,
        status: PaymentStatus.PENDING,
        reviewRequired: true,
      },
    });

    if (reviewCount > 0) {
      throw new BadRequestException(
        `Hay ${reviewCount} pagos por conciliar. Resuélvelos antes de cerrar la caja.`,
      );
    }

    const expected = await this.expectedCash(session.id, session.openingFloat);
    const counted = new Prisma.Decimal(dto.countedCash).toDecimalPlaces(2);
    const difference = counted.minus(expected).toDecimalPlaces(2);

    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.cashSession.updateMany({
          where: { id: sessionId, status: CashSessionStatus.OPEN },
          data: {
            status: CashSessionStatus.CLOSED,
            closedById: userId,
            closedAt: new Date(),
            countedCash: counted,
            expectedCash: expected,
            difference,
            notes: dto.notes?.trim() || null,
            closeIdempotencyKey: idempotencyKey,
          },
        });

        if (claimed.count === 0) {
          throw new ConflictException('La caja ya cambió de estado');
        }

        await tx.auditLog.create({
          data: {
            organizationId: session.organizationId,
            userId,
            action: 'cash.closed',
            entity: 'CashSession',
            entityId: sessionId,
            newValues: {
              expectedCash: expected.toFixed(2),
              countedCash: counted.toFixed(2),
              difference: difference.toFixed(2),
              notes: dto.notes?.trim() || null,
              idempotencyKey,
            },
          },
        });

        return tx.cashSession.findUniqueOrThrow({
          where: { id: sessionId },
          include: sessionInclude,
        });
      });

      return this.detailData(updated);
    } catch (error) {
      // Otra petición pudo cerrar la caja entre la lectura y el update. Si
      // fue el mismo cierre idempotente, el resultado ya es el correcto.
      if (idempotencyKey && organizationId) {
        const latest = await this.findSession(organizationId, sessionId);

        if (
          latest.status === CashSessionStatus.CLOSED &&
          latest.closeIdempotencyKey === idempotencyKey
        ) {
          return this.detailData(latest);
        }
      }

      throw error;
    }
  }

  /** Corte parcial ciego: guarda una foto sin cerrar el turno. */
  async createCut(
    organizationId: string | null,
    sessionId: string,
    userId: string,
    dto: CreateCashCutDto,
    roles: readonly Role[] = [],
  ) {
    const session = await this.findSession(organizationId, sessionId);
    this.assertCanOperate(session, userId, roles);

    if (session.status !== CashSessionStatus.OPEN) {
      throw new BadRequestException('La caja ya está cerrada');
    }

    const idempotencyKey = dto.idempotencyKey?.trim() || null;

    if (idempotencyKey) {
      const existing = await this.prisma.cashCut.findUnique({
        where: { cutIdempotencyKey: idempotencyKey },
        include: cashCutInclude,
      });

      if (existing) {
        if (existing.sessionId !== sessionId) {
          throw new ConflictException(
            'La clave de idempotencia ya fue usada en otro turno',
          );
        }

        return this.cutResult(existing);
      }
    }

    const expected = await this.expectedCash(session.id, session.openingFloat);
    const counted = new Prisma.Decimal(dto.countedCash).toDecimalPlaces(2);
    const difference = counted.minus(expected).toDecimalPlaces(2);
    const pendingReviewCount = await this.prisma.payment.count({
      where: {
        sessionId,
        status: PaymentStatus.PENDING,
        reviewRequired: true,
      },
    });
    const detail = await this.detailData(session);
    const snapshot = JSON.parse(
      JSON.stringify({
        session: detail.session,
        summary: detail.summary,
        movements: detail.movements,
        pendingReviewCount,
        generatedAt: new Date().toISOString(),
      }),
    ) as Prisma.InputJsonValue;

    try {
      const cut = await this.prisma.$transaction(async (tx) => {
        const created = await tx.cashCut.create({
          data: {
            organizationId: session.organizationId,
            branchId: session.branchId,
            sessionId: session.id,
            userId,
            countedCash: counted,
            expectedCash: expected,
            difference,
            notes: dto.notes?.trim() || null,
            snapshot,
            cutIdempotencyKey: idempotencyKey,
          },
          include: cashCutInclude,
        });

        await tx.auditLog.create({
          data: {
            organizationId: session.organizationId,
            userId,
            action: 'cash.cut.created',
            entity: 'CashCut',
            entityId: created.id,
            newValues: {
              sessionId: session.id,
              expectedCash: expected.toFixed(2),
              countedCash: counted.toFixed(2),
              difference: difference.toFixed(2),
              pendingReviewCount,
              notes: dto.notes?.trim() || null,
            },
          },
        });

        return created;
      });

      return this.cutResult(cut);
    } catch (error) {
      // Reintento concurrente del mismo corte: devuelve el que ya quedó.
      if (idempotencyKey) {
        const existing = await this.prisma.cashCut.findUnique({
          where: { cutIdempotencyKey: idempotencyKey },
          include: cashCutInclude,
        });

        if (existing) return this.cutResult(existing);
      }

      throw error;
    }
  }

  async listCuts(organizationId: string | null, sessionId: string) {
    const session = await this.findSession(organizationId, sessionId);
    const cuts = await this.prisma.cashCut.findMany({
      where: { sessionId: session.id },
      include: cashCutInclude,
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return cuts.map((cut) => this.toCutView(cut));
  }

  async getCut(organizationId: string | null, cutId: string) {
    const cut = await this.findCut(organizationId, cutId);
    return this.cutResult(cut);
  }

  /** Intenta imprimir el corte en Point; el fallback de PDF lo decide la web. */
  async printCut(organizationId: string | null, cutId: string) {
    const cut = await this.findCut(organizationId, cutId);
    const snapshot = cut.snapshot as unknown as CashCutSnapshot;
    const business = await this.cutBusiness(organizationId, cut);
    const lines = buildCashCutLines({
      cut: this.cutTicketData(cut),
      snapshot,
      business,
    });

    try {
      const result = await this.receiptPrint.printText({
        organizationId: cut.organizationId,
        branchId: cut.branchId,
        content: cashCutPointText(lines),
        reference: `cash-cut-${cut.id}`,
      });

      return {
        printed: true,
        terminalId: result.terminalId,
        ticket: result.ticket,
        warnings: result.warnings,
      };
    } catch (error) {
      return {
        printed: false,
        message:
          error instanceof Error
            ? error.message
            : 'No se pudo imprimir en la terminal Point.',
      };
    }
  }

  async cutPdf(organizationId: string | null, cutId: string) {
    const cut = await this.findCut(organizationId, cutId);
    const snapshot = cut.snapshot as unknown as CashCutSnapshot;
    const business = await this.cutBusiness(organizationId, cut);
    const lines = buildCashCutLines({
      cut: this.cutTicketData(cut),
      snapshot,
      business,
    });

    return {
      buffer: await cashCutPdf(lines),
      filename: `corte-${cut.createdAt.toISOString().slice(0, 10)}-${cut.id.slice(-6)}.pdf`,
    };
  }

  private cutTicketData(cut: CashCutWithRelations) {
    return {
      id: cut.id,
      countedCash: cut.countedCash.toNumber(),
      expectedCash: cut.expectedCash.toNumber(),
      difference: cut.difference.toNumber(),
      notes: cut.notes,
      createdAt: cut.createdAt.toISOString(),
      user: cut.user,
    };
  }

  private async cutBusiness(
    organizationId: string | null,
    cut: CashCutWithRelations,
  ) {
    const [organization, branch] = await Promise.all([
      organizationId
        ? this.prisma.organization.findUnique({
            where: { id: organizationId },
            select: {
              name: true,
              address: true,
              fiscalProfile: { select: { rfc: true } },
            },
          })
        : Promise.resolve(null),
      cut.branchId
        ? this.prisma.branch.findUnique({
            where: { id: cut.branchId },
            select: { name: true, address: true },
          })
        : Promise.resolve(null),
    ]);

    return {
      name: organization?.name ?? 'Negocio',
      rfc: organization?.fiscalProfile?.rfc ?? null,
      address: organization?.address ?? null,
      branchName: branch?.name ?? cut.branch?.name ?? null,
      branchAddress: branch?.address ?? null,
    };
  }

  private cutResult(cut: CashCutWithRelations) {
    const snapshot = cut.snapshot as unknown as CashCutSnapshot;

    return {
      ...this.toCutView(cut),
      summary: snapshot.summary ?? null,
      movements: snapshot.movements ?? [],
      pendingReviewCount: snapshot.pendingReviewCount ?? 0,
    };
  }

  private toCutView(cut: CashCutWithRelations) {
    return {
      id: cut.id,
      sessionId: cut.sessionId,
      branchId: cut.branchId,
      branchName: cut.branch?.name ?? null,
      userId: cut.userId,
      user: cut.user,
      countedCash: cut.countedCash.toNumber(),
      expectedCash: cut.expectedCash.toNumber(),
      difference: cut.difference.toNumber(),
      notes: cut.notes,
      createdAt: cut.createdAt.toISOString(),
    };
  }

  private async findCut(organizationId: string | null, cutId: string) {
    const cut = await this.prisma.cashCut.findFirst({
      where: {
        id: cutId,
        ...(organizationId ? { organizationId } : {}),
      },
      include: cashCutInclude,
    });

    if (!cut) throw new NotFoundException('Corte de caja no encontrado');

    return cut;
  }

  async addMovement(
    organizationId: string | null,
    sessionId: string,
    userId: string,
    dto: CashMovementDto,
    roles: readonly Role[] = [],
  ) {
    const session = await this.findSession(organizationId, sessionId);
    this.assertCanOperate(session, userId, roles);

    if (session.status !== CashSessionStatus.OPEN) {
      throw new BadRequestException(
        'No se pueden registrar movimientos en una caja cerrada',
      );
    }

    const amount = new Prisma.Decimal(dto.amount).toDecimalPlaces(2);

    const movement = await this.prisma.$transaction(async (tx) => {
      const created = await tx.cashMovement.create({
        data: {
          organizationId: session.organizationId,
          branchId: session.branchId,
          sessionId,
          type: dto.type,
          amount,
          reason: dto.reason.trim(),
          userId,
        },
        include: movementInclude,
      });

      await tx.auditLog.create({
        data: {
          organizationId: session.organizationId,
          userId,
          action: 'cash.movement',
          entity: 'CashSession',
          entityId: sessionId,
          newValues: {
            type: dto.type,
            amount: amount.toFixed(2),
            reason: dto.reason.trim(),
          },
        },
      });

      return created;
    });

    return movement;
  }

  async list(
    organizationId: string | null,
    branchId: string | null,
    filters: ListCashSessionsQueryDto = {},
  ) {
    if (!organizationId) return { items: [], total: 0 };

    const limit = Math.min(Math.max(filters.limit ?? 30, 1), 200);
    const offset = Math.max(filters.offset ?? 0, 0);
    const from = parseDate(filters.from);
    const to = parseDate(filters.to, true);

    const where: Prisma.CashSessionWhereInput = {
      organizationId,
      ...(branchId ? { branchId } : {}),
      ...(filters.cashierId ? { openedById: filters.cashierId } : {}),
      ...(filters.status ? { status: filters.status } : {}),
      ...(from || to
        ? {
            openedAt: {
              ...(from ? { gte: from } : {}),
              ...(to ? { lte: to } : {}),
            },
          }
        : {}),
    };

    const [sessions, total] = await Promise.all([
      this.prisma.cashSession.findMany({
        where,
        include: sessionInclude,
        orderBy: { openedAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      this.prisma.cashSession.count({ where }),
    ]);

    const ids = sessions.map((session) => session.id);
    const grouped = ids.length
      ? await this.prisma.payment.groupBy({
          by: ['sessionId', 'status', 'method'],
          where: {
            sessionId: { in: ids },
            status: {
              in: [PaymentStatus.CONFIRMED, PaymentStatus.REFUNDED],
            },
          },
          _sum: { amount: true, tipAmount: true },
          _count: { _all: true },
        })
      : [];

    return {
      items: sessions.map((session) => {
        const rows = grouped.filter((row) => row.sessionId === session.id);
        const confirmed = rows.filter(
          (row) => row.status === PaymentStatus.CONFIRMED,
        );

        return {
          ...this.toSessionView(session),
          totals: {
            sales: round(
              confirmed.reduce(
                (sum, row) => sum + Number(row._sum.amount ?? 0),
                0,
              ),
            ),
            tips: round(
              confirmed.reduce(
                (sum, row) => sum + Number(row._sum.tipAmount ?? 0),
                0,
              ),
            ),
            count: confirmed.reduce((sum, row) => sum + row._count._all, 0),
            refunded: rows
              .filter((row) => row.status === PaymentStatus.REFUNDED)
              .reduce((sum, row) => sum + row._count._all, 0),
          },
        };
      }),
      total,
    };
  }

  async detail(organizationId: string | null, sessionId: string) {
    const session = await this.findSession(organizationId, sessionId);

    return this.detailData(session, true);
  }

  /**
   * Conciliación del turno para el cierre asistido.
   *
   * Devuelve de dónde sale cada peso del efectivo esperado (fondo, ventas,
   * propinas, retiros, gastos, ingresos), lo que entró por otros medios y las
   * alertas que el cajero debería revisar antes de cerrar. Con `counted`
   * calcula la diferencia en vivo sin cerrar el turno.
   */
  async reconciliation(
    organizationId: string | null,
    sessionId: string,
    counted?: number,
  ) {
    const session = await this.findSession(organizationId, sessionId);

    const [payments, movements, pendingPayments] = await Promise.all([
      this.prisma.payment.findMany({
        where: { sessionId, status: PaymentStatus.CONFIRMED },
        select: { method: true, amount: true, tipAmount: true },
      }),
      this.prisma.cashMovement.findMany({
        where: { sessionId },
        select: { type: true, amount: true },
      }),
      this.prisma.payment.findMany({
        where: {
          sessionId,
          status: PaymentStatus.PENDING,
          reviewRequired: true,
        },
        select: {
          id: true,
          orderId: true,
          method: true,
          amount: true,
          tipAmount: true,
          reference: true,
          offlineDeviceId: true,
          createdOfflineAt: true,
          createdAt: true,
          order: {
            select: { id: true, tableNumber: true, isTakeaway: true },
          },
        },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    const round2 = (value: number) =>
      Math.round((value + Number.EPSILON) * 100) / 100;

    let cashSales = 0;
    let cashTips = 0;
    let tipsTotal = 0;

    const byMethod = new Map<
      PaymentMethod,
      { method: PaymentMethod; total: number; tips: number; count: number }
    >();

    for (const payment of payments) {
      const amount = Number(payment.amount);
      const tip = Number(payment.tipAmount);

      tipsTotal += tip;

      const row = byMethod.get(payment.method) ?? {
        method: payment.method,
        total: 0,
        tips: 0,
        count: 0,
      };

      row.total += amount;
      row.tips += tip;
      row.count += 1;
      byMethod.set(payment.method, row);

      if (payment.method === PaymentMethod.CASH) {
        cashSales += amount;
        cashTips += tip;
      }
    }

    let withdrawals = 0;
    let expenses = 0;
    let deposits = 0;
    let adjustments = 0;

    for (const movement of movements) {
      const amount = Number(movement.amount);

      switch (movement.type) {
        case CashMovementType.WITHDRAWAL:
          withdrawals += amount;
          break;
        case CashMovementType.EXPENSE:
          expenses += amount;
          break;
        case CashMovementType.DEPOSIT:
          deposits += amount;
          break;
        default:
          adjustments += amount;
      }
    }

    const openingFloat = Number(session.openingFloat);
    const expectedCash = round2(
      openingFloat + cashSales + cashTips + deposits + adjustments -
        withdrawals - expenses,
    );

    const nonCash = [...byMethod.values()].filter(
      (row) => row.method !== PaymentMethod.CASH,
    );

    const pendingAmount = round2(
      pendingPayments.reduce(
        (sum, payment) =>
          sum + Number(payment.amount) + Number(payment.tipAmount),
        0,
      ),
    );

    const alerts: Array<{ code: string; message: string }> = [];

    if (expectedCash < 0) {
      alerts.push({
        code: 'negative_cash',
        message:
          'El efectivo esperado es negativo: revisa los retiros y los gastos del turno.',
      });
    }

    if (withdrawals + expenses > openingFloat + cashSales + cashTips + deposits) {
      alerts.push({
        code: 'withdrawals_exceed_available',
        message:
          'Los retiros y gastos superan el efectivo disponible del turno.',
      });
    }

    if (cashTips > 0) {
      alerts.push({
        code: 'cash_tips_included',
        message: `El conteo debe incluir ${round2(cashTips)} de propinas en efectivo.`,
      });
    }

    if (payments.length === 0) {
      alerts.push({
        code: 'no_payments',
        message: 'El turno no tiene cobros confirmados.',
      });
    }

    if (pendingPayments.length > 0) {
      alerts.push({
        code: 'pending_conciliation',
        message: `Hay ${pendingPayments.length} pagos por conciliar (${pendingAmount}). Confírmalos o anúlalos antes de cerrar.`,
      });
    }

    const proposed =
      counted !== undefined && Number.isFinite(counted)
        ? {
            counted: round2(counted),
            difference: round2(round2(counted) - expectedCash),
          }
        : null;

    if (proposed && Math.abs(proposed.difference) >= 50) {
      alerts.push({
        code: 'large_difference',
        message: `La diferencia del conteo es de ${proposed.difference}. Revisa antes de cerrar.`,
      });
    }

    return {
      sessionId: session.id,
      status: session.status,
      openedAt: session.openedAt,
      openingFloat: round2(openingFloat),
      cash: {
        openingFloat: round2(openingFloat),
        sales: round2(cashSales),
        tips: round2(cashTips),
        withdrawals: round2(withdrawals),
        expenses: round2(expenses),
        deposits: round2(deposits),
        adjustments: round2(adjustments),
        expected: expectedCash,
      },
      other: {
        total: round2(
          nonCash.reduce((sum, row) => sum + row.total + row.tips, 0),
        ),
        count: nonCash.reduce((sum, row) => sum + row.count, 0),
      },
      byMethod: [...byMethod.values()].map((row) => ({
        ...row,
        total: round2(row.total),
        tips: round2(row.tips),
      })),
      tips: {
        total: round2(tipsTotal),
        cash: round2(cashTips),
        other: round2(tipsTotal - cashTips),
      },
      totals: {
        payments: payments.length,
        amount: round2(
          payments.reduce(
            (sum, payment) =>
              sum + Number(payment.amount) + Number(payment.tipAmount),
            0,
          ),
        ),
      },
      pending: {
        count: pendingPayments.length,
        amount: pendingAmount,
        items: pendingPayments.map((payment) => ({
          id: payment.id,
          orderId: payment.orderId,
          method: payment.method,
          amount: round2(Number(payment.amount)),
          tipAmount: round2(Number(payment.tipAmount)),
          reference: payment.reference,
          deviceId: payment.offlineDeviceId,
          createdOfflineAt:
            payment.createdOfflineAt?.toISOString() ?? null,
          createdAt: payment.createdAt.toISOString(),
          order: payment.order,
        })),
      },
      proposed,
      alerts,
    };
  }

  /**
   * Cobros agrupados por usuario para detectar fallas o manejos indebidos:
   * ventas, propinas, anulaciones, reembolsos y cuentas canceladas.
   */
  async chargesReport(
    organizationId: string | null,
    branchId: string | null,
    from?: string,
    to?: string,
  ) {
    if (!organizationId) return { from: null, to: null, users: [], totals: null };

    const fromDate = parseDate(from);
    const toDate = parseDate(to, true);
    const createdAt =
      fromDate || toDate
        ? {
            ...(fromDate ? { gte: fromDate } : {}),
            ...(toDate ? { lte: toDate } : {}),
          }
        : undefined;

    const [payments, cancelledOrders, users] = await Promise.all([
      this.prisma.payment.groupBy({
        by: ['userId', 'method', 'status'],
        where: {
          organizationId,
          ...(branchId ? { branchId } : {}),
          ...(createdAt ? { createdAt } : {}),
        },
        _sum: { amount: true, tipAmount: true },
        _count: { _all: true },
      }),
      this.prisma.order.groupBy({
        by: ['userId'],
        where: {
          organizationId,
          ...(branchId ? { branchId } : {}),
          status: 'CANCELLED',
          ...(createdAt ? { createdAt } : {}),
        },
        _count: { _all: true },
      }),
      this.prisma.user.findMany({
        where: { memberships: { some: { organizationId } } },
        select: { id: true, name: true, username: true },
      }),
    ]);

    const userIds = new Set<string>();
    for (const row of payments) if (row.userId) userIds.add(row.userId);
    for (const row of cancelledOrders) if (row.userId) userIds.add(row.userId);

    const byMethod = (rows: typeof payments) => {
      const methods = new Map<
        PaymentMethod,
        { total: number; tips: number; count: number }
      >();

      for (const row of rows) {
        if (row.status !== PaymentStatus.CONFIRMED) continue;
        const current =
          methods.get(row.method) ?? { total: 0, tips: 0, count: 0 };
        current.total += Number(row._sum.amount ?? 0);
        current.tips += Number(row._sum.tipAmount ?? 0);
        current.count += row._count._all;
        methods.set(row.method, current);
      }

      return [...methods].map(([method, value]) => ({
        method,
        total: round(value.total),
        tips: round(value.tips),
        count: value.count,
      }));
    };

    const rows = [...userIds]
      .map((userId) => {
        const own = payments.filter((row) => row.userId === userId);
        const confirmed = own.filter(
          (row) => row.status === PaymentStatus.CONFIRMED,
        );
        const refunded = own.filter(
          (row) => row.status === PaymentStatus.REFUNDED,
        );
        const cancelled = own.filter(
          (row) => row.status === PaymentStatus.CANCELLED,
        );
        const user = users.find((entry) => entry.id === userId);
        const total = confirmed.reduce(
          (sum, row) => sum + Number(row._sum.amount ?? 0),
          0,
        );
        const tips = confirmed.reduce(
          (sum, row) => sum + Number(row._sum.tipAmount ?? 0),
          0,
        );
        const cancelledCount =
          cancelledOrders.find((row) => row.userId === userId)?._count._all ??
          0;

        return {
          userId,
          name: user?.name ?? 'Cuenta eliminada',
          username: user?.username ?? null,
          count: confirmed.reduce((sum, row) => sum + row._count._all, 0),
          total: round(total),
          tips: round(tips),
          refundedCount: refunded.reduce(
            (sum, row) => sum + row._count._all,
            0,
          ),
          refundedAmount: round(
            refunded.reduce(
              (sum, row) => sum + Number(row._sum.amount ?? 0),
              0,
            ),
          ),
          cancelledCount: cancelled.reduce(
            (sum, row) => sum + row._count._all,
            0,
          ),
          cancelledOrders: cancelledCount,
          byMethod: byMethod(own),
          refundRate:
            total > 0
              ? round(
                  (refunded.reduce(
                    (sum, row) => sum + Number(row._sum.amount ?? 0),
                    0,
                  ) /
                    total) *
                    100,
                )
              : 0,
        };
      })
      .filter((row) => row.count > 0 || row.refundedCount > 0)
      .sort((left, right) => right.total - left.total);

    return {
      from: fromDate?.toISOString() ?? null,
      to: toDate?.toISOString() ?? null,
      users: rows,
      totals: {
        count: rows.reduce((sum, row) => sum + row.count, 0),
        total: round(rows.reduce((sum, row) => sum + row.total, 0)),
        tips: round(rows.reduce((sum, row) => sum + row.tips, 0)),
        refundedCount: rows.reduce(
          (sum, row) => sum + row.refundedCount,
          0,
        ),
        refundedAmount: round(
          rows.reduce((sum, row) => sum + row.refundedAmount, 0),
        ),
        cancelledOrders: rows.reduce(
          (sum, row) => sum + row.cancelledOrders,
          0,
        ),
      },
    };
  }

  // --------------------------------------------------------------------------
  // Interno
  // --------------------------------------------------------------------------

  private async findSession(organizationId: string | null, sessionId: string) {
    if (!organizationId) {
      throw new NotFoundException('Turno de caja no encontrado');
    }

    const session = await this.prisma.cashSession.findFirst({
      where: { id: sessionId, organizationId },
      include: sessionInclude,
    });

    if (!session) throw new NotFoundException('Turno de caja no encontrado');

    return session;
  }

  private async expectedCash(sessionId: string, openingFloat: Prisma.Decimal) {
    const [cashPayments, movements] = await Promise.all([
      this.prisma.payment.findMany({
        where: {
          sessionId,
          method: PaymentMethod.CASH,
          status: PaymentStatus.CONFIRMED,
        },
        select: { amount: true, tipAmount: true },
      }),
      this.prisma.cashMovement.findMany({
        where: { sessionId },
        select: { type: true, amount: true },
      }),
    ]);

    let total = new Prisma.Decimal(openingFloat);

    for (const payment of cashPayments) {
      total = total.plus(payment.amount).plus(payment.tipAmount);
    }

    for (const movement of movements) {
      if (
        movement.type === CashMovementType.WITHDRAWAL ||
        movement.type === CashMovementType.EXPENSE
      ) {
        total = total.minus(movement.amount);
      } else {
        total = total.plus(movement.amount);
      }
    }

    return total.toDecimalPlaces(2);
  }

  private async detailData(
    session: Prisma.CashSessionGetPayload<{ include: typeof sessionInclude }>,
    withPayments = false,
  ) {
    const [grouped, byUser, movements, payments, expectedCash] =
      await Promise.all([
        this.prisma.payment.groupBy({
          by: ['method', 'status'],
          where: { sessionId: session.id },
          _sum: { amount: true, tipAmount: true },
          _count: { _all: true },
        }),
        this.prisma.payment.groupBy({
          by: ['userId', 'status', 'method'],
          where: { sessionId: session.id },
          _sum: { amount: true, tipAmount: true },
          _count: { _all: true },
        }),
        this.prisma.cashMovement.findMany({
          where: { sessionId: session.id },
          include: movementInclude,
          orderBy: { createdAt: 'asc' },
        }),
        withPayments
          ? this.prisma.payment.findMany({
              where: { sessionId: session.id },
              include: paymentInclude,
              orderBy: { createdAt: 'asc' },
            })
          : Promise.resolve([]),
        this.expectedCash(session.id, session.openingFloat),
      ]);

    const confirmed = grouped.filter(
      (row) => row.status === PaymentStatus.CONFIRMED,
    );
    const sales = round(
      confirmed.reduce((sum, row) => sum + Number(row._sum.amount ?? 0), 0),
    );
    const tips = round(
      confirmed.reduce((sum, row) => sum + Number(row._sum.tipAmount ?? 0), 0),
    );
    const cashSales = round(
      confirmed
        .filter((row) => row.method === PaymentMethod.CASH)
        .reduce(
          (sum, row) =>
            sum +
            Number(row._sum.amount ?? 0) +
            Number(row._sum.tipAmount ?? 0),
          0,
        ),
    );
    const withdrawals = round(
      movements
        .filter((row) => row.type === CashMovementType.WITHDRAWAL)
        .reduce((sum, row) => sum + Number(row.amount), 0),
    );
    const expenses = round(
      movements
        .filter((row) => row.type === CashMovementType.EXPENSE)
        .reduce((sum, row) => sum + Number(row.amount), 0),
    );
    const deposits = round(
      movements
        .filter(
          (row) =>
            row.type === CashMovementType.DEPOSIT ||
            row.type === CashMovementType.ADJUSTMENT,
        )
        .reduce((sum, row) => sum + Number(row.amount), 0),
    );

    const userGroups = new Map<
      string,
      {
        total: number;
        tips: number;
        count: number;
        refunds: number;
        cashTotal: number;
      }
    >();

    for (const row of byUser) {
      const key = row.userId ?? '__none__';
      const current = userGroups.get(key) ?? {
        total: 0,
        tips: 0,
        count: 0,
        refunds: 0,
        cashTotal: 0,
      };

      if (row.status === PaymentStatus.CONFIRMED) {
        const amount = Number(row._sum.amount ?? 0);
        const tips = Number(row._sum.tipAmount ?? 0);
        current.total += amount;
        current.tips += tips;
        current.count += row._count._all;

        if (row.method === PaymentMethod.CASH) {
          current.cashTotal += amount + tips;
        }
      }

      if (row.status === PaymentStatus.REFUNDED) {
        current.refunds += row._count._all;
      }

      userGroups.set(key, current);
    }

    const userIds = [...userGroups.keys()].filter((id) => id !== '__none__');
    const users = userIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, username: true },
        })
      : [];

    return {
      session: this.toSessionView(session),
      mode: session.branch?.cashMode ?? CashMode.SHARED,
      summary: {
        sales,
        tips,
        count: confirmed.reduce((sum, row) => sum + row._count._all, 0),
        expectedCash: expectedCash.toNumber(),
        cash: {
          openingFloat: session.openingFloat.toNumber(),
          sales: cashSales,
          withdrawals,
          expenses,
          deposits,
          expected: expectedCash.toNumber(),
          counted:
            session.countedCash === null
              ? null
              : session.countedCash.toNumber(),
          difference:
            session.difference === null
              ? null
              : session.difference.toNumber(),
        },
        byMethod: grouped.map((row) => ({
          method: row.method,
          status: row.status,
          total: round(Number(row._sum.amount ?? 0)),
          tips: round(Number(row._sum.tipAmount ?? 0)),
          count: row._count._all,
        })),
        byUser: [...userGroups].map(([userId, value]) => {
          const user = users.find((entry) => entry.id === userId);

          return {
            userId: userId === '__none__' ? null : userId,
            name: userId === '__none__' ? 'Sin usuario' : user?.name ?? '—',
            username: user?.username ?? null,
            total: round(value.total),
            tips: round(value.tips),
            cashTotal: round(value.cashTotal),
            count: value.count,
            refunds: value.refunds,
          };
        }),
      },
      movements: movements.map((movement) => ({
        id: movement.id,
        type: movement.type,
        amount: movement.amount.toNumber(),
        reason: movement.reason,
        createdAt: movement.createdAt,
        user: movement.user,
      })),
      payments,
    };
  }

  toSessionView(
    session: Prisma.CashSessionGetPayload<{ include: typeof sessionInclude }>,
  ) {
    return {
      id: session.id,
      status: session.status,
      branchId: session.branchId,
      branchName: session.branch?.name ?? null,
      cashMode: session.branch?.cashMode ?? CashMode.SHARED,
      openedAt: session.openedAt,
      openedBy: session.openedBy,
      closedAt: session.closedAt,
      closedBy: session.closedBy,
      openingFloat: session.openingFloat.toNumber(),
      countedCash:
        session.countedCash === null ? null : session.countedCash.toNumber(),
      expectedCash:
        session.expectedCash === null ? null : session.expectedCash.toNumber(),
      difference:
        session.difference === null ? null : session.difference.toNumber(),
      notes: session.notes,
    };
  }
}

function parseDate(value: string | undefined, endOfDay = false) {
  if (!value) return undefined;

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;

  if (endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    date.setHours(23, 59, 59, 999);
  }

  return date;
}

function round(value: number) {
  return Math.round(value * 100) / 100;
}
