import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  SplitStatus,
  TipSource,
} from '@prisma/client';
import type { JwtUser } from '../auth/auth.service';

type BatchActor = Pick<JwtUser, 'sub' | 'organizationId'>;
import { PrismaService } from '../prisma/prisma.service';
import { PaymentsService } from './payments.service';
import { ProviderPaymentRegistry } from './provider-payment.registry';
import { OrderGroupSplitsService } from '../orders/order-group-splits.service';
import { CreateGroupPaymentDto } from './dto/payment-batches.dto';

const batchInclude = {
  payments: {
    orderBy: { createdAt: 'asc' },
    include: {
      order: {
        select: {
          id: true,
          tableNumber: true,
          status: true,
          total: true,
        },
      },
    },
  },
} satisfies Prisma.PaymentBatchInclude;

type BatchRow = Prisma.PaymentBatchGetPayload<{
  include: typeof batchInclude;
}>;

@Injectable()
export class PaymentBatchesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly providers: ProviderPaymentRegistry,
    private readonly groupSplits: OrderGroupSplitsService,
  ) {}

  /**
   * Cobra el saldo completo de todas las cuentas abiertas del grupo.
   *
   * Crea un `PaymentBatch` y un `Payment` hijo por cuenta para que caja,
   * reportes y cierre sigan operando por mesa.
   */
  async create(
    user: BatchActor,
    groupId: string,
    dto: CreateGroupPaymentDto,
    options: { provider?: boolean } = {},
  ) {
    const organizationId = user.organizationId;

    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const providerMethod =
      dto.method === PaymentMethod.MERCADO_PAGO_POINT ||
      dto.method === PaymentMethod.MERCADO_PAGO_LINK;

    if (providerMethod && !options.provider) {
      throw new BadRequestException(
        'Los cobros con terminal o link se envían desde su endpoint',
      );
    }

    const idempotencyKey = dto.idempotencyKey?.trim() || null;

    if (idempotencyKey) {
      const existing = await this.prisma.paymentBatch.findFirst({
        where: { organizationId, idempotencyKey },
        include: batchInclude,
      });

      if (existing) {
        if (
          !options.provider &&
          existing.status === PaymentStatus.PENDING &&
          dto.confirm !== false
        ) {
          return this.confirm(
            {
              sub: user.sub,
              organizationId,
            },
            existing.id,
          );
        }

        return existing;
      }
    }

    const group = await this.prisma.orderGroup.findFirst({
      where: { id: groupId, organizationId },
      include: {
        orders: {
          where: { status: OrderStatus.OPEN },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            branchId: true,
            total: true,
            tableNumber: true,
            payments: {
              where: {
                status: {
                  in: [PaymentStatus.PENDING, PaymentStatus.CONFIRMED],
                },
              },
              select: { id: true, amount: true, status: true },
            },
            splits: {
              where: { status: { not: SplitStatus.CANCELLED } },
              select: {
                id: true,
                payments: {
                  where: {
                    status: {
                      in: [PaymentStatus.PENDING, PaymentStatus.CONFIRMED],
                    },
                  },
                  select: { id: true },
                },
              },
            },
          },
        },
      },
    });

    if (!group) throw new NotFoundException('Grupo de mesas no encontrado');

    if (group.status !== 'OPEN') {
      throw new BadRequestException('El grupo de mesas ya está cerrado');
    }

    const pendingBatch = await this.prisma.paymentBatch.findFirst({
      where: { groupId, status: PaymentStatus.PENDING },
      select: { id: true },
    });

    if (pendingBatch) {
      throw new ConflictException(
        'El grupo ya tiene un cobro pendiente. Termínalo o anúlalo antes de iniciar otro.',
      );
    }

    if (group.orders.length === 0) {
      throw new BadRequestException('El grupo no tiene cuentas abiertas');
    }

    for (const order of group.orders) {
      const pending = order.payments.filter(
        (payment) => payment.status === PaymentStatus.PENDING,
      );

      if (pending.length > 0) {
        throw new ConflictException(
          `La cuenta de la mesa ${order.tableNumber ?? ''} tiene pagos pendientes de confirmar`,
        );
      }

      if (order.splits.some((split) => split.payments.length > 0)) {
        throw new ConflictException(
          `La cuenta de la mesa ${order.tableNumber ?? ''} ya tiene pagos en sus partes. Termínala desde «Por cuenta».`,
        );
      }
    }

    const available = group.orders
      .map((order) => {
        const confirmed = order.payments
          .filter((payment) => payment.status === PaymentStatus.CONFIRMED)
          .reduce(
            (sum, payment) => sum.plus(payment.amount),
            new Prisma.Decimal(0),
          );
        const amount = Prisma.Decimal.max(
          order.total.minus(confirmed),
          new Prisma.Decimal(0),
        ).toDecimalPlaces(2);

        return {
          orderId: order.id,
          amount,
          tableNumber: order.tableNumber,
        };
      })
      .filter((allocation) => allocation.amount.gt(0));

    const total = available.reduce(
      (sum, allocation) => sum.plus(allocation.amount),
      new Prisma.Decimal(0),
    );

    if (total.lte(0)) {
      throw new BadRequestException('El grupo no tiene saldo por cobrar');
    }

    const groupSplitId = dto.groupSplitId?.trim() || null;
    const groupSplit = groupSplitId
      ? await this.groupSplits.assertPaymentFits(
          groupId,
          groupSplitId,
          new Prisma.Decimal(dto.amount ?? 0).toDecimalPlaces(2),
        )
      : null;

    let amount: Prisma.Decimal;
    let allocations = available;

    if (groupSplit) {
      if (dto.amount === undefined) {
        throw new BadRequestException('Indica el importe de esta parte');
      }

      amount = new Prisma.Decimal(dto.amount).toDecimalPlaces(2);

      if (amount.lte(0)) {
        throw new BadRequestException('El importe debe ser mayor que cero');
      }

      if (groupSplit.orderId) {
        const target = available.find(
          (allocation) => allocation.orderId === groupSplit.orderId,
        );

        if (!target || amount.gt(target.amount)) {
          throw new BadRequestException(
            'El importe supera el saldo de la cuenta de esta parte',
          );
        }

        allocations = [
          {
            orderId: target.orderId,
            tableNumber: target.tableNumber,
            amount,
          },
        ];
      } else if (amount.eq(total)) {
        // La última parte cubre todo el saldo restante: se asignan los saldos
        // exactos para que ninguna cuenta quede con centavos sueltos.
        allocations = available;
      } else {
        allocations = this.allocateProportionally(amount, available);
      }
    } else {
      amount =
        dto.amount === undefined
          ? total
          : new Prisma.Decimal(dto.amount).toDecimalPlaces(2);

      if (!amount.eq(total)) {
        throw new BadRequestException(
          `«Todo junto» cobra el saldo completo del grupo (${total.toFixed(
            2,
          )}). Para pagos parciales usa «Por cuenta».`,
        );
      }
    }

    const tipAmount = new Prisma.Decimal(dto.tipAmount ?? 0).toDecimalPlaces(2);
    const session = await this.payments.requireOpenSession(
      organizationId,
      group.branchId,
      user.sub,
    );

    if (dto.tipRecipientId) {
      const member = await this.prisma.membership.findFirst({
        where: {
          userId: dto.tipRecipientId,
          organizationId,
          isActive: true,
        },
        select: { id: true },
      });

      if (!member) {
        throw new BadRequestException(
          'Quien recibe la propina no pertenece al negocio',
        );
      }
    }

    let cashReceived: Prisma.Decimal | null = null;
    let changeGiven: Prisma.Decimal | null = null;

    if (dto.method === PaymentMethod.CASH) {
      const charged = amount.plus(tipAmount);

      if (dto.cashReceived === undefined) {
        cashReceived = charged;
      } else {
        cashReceived = new Prisma.Decimal(dto.cashReceived).toDecimalPlaces(2);

        if (cashReceived.lt(charged)) {
          throw new BadRequestException(
            'El efectivo recibido no cubre el importe más la propina',
          );
        }
      }

      changeGiven = cashReceived.minus(charged).toDecimalPlaces(2);
    } else if (dto.changeGiven !== undefined) {
      changeGiven = new Prisma.Decimal(dto.changeGiven).toDecimalPlaces(2);
    }

    const tipSource =
      dto.tipSource ??
      (tipAmount.gt(0) ? TipSource.CUSTOM : TipSource.NONE);
    const tipRecipientId =
      dto.tipRecipientId ?? (tipAmount.gt(0) ? user.sub : null);
    const tips = this.distributeTip(tipAmount, allocations);

    const created = await this.prisma.$transaction(async (tx) => {
      const batch = await tx.paymentBatch.create({
        data: {
          organizationId,
          branchId: group.branchId,
          groupId: group.id,
          groupSplitId,
          userId: user.sub,
          method: dto.method,
          amount,
          tipAmount,
          tipPercent:
            dto.tipPercent === undefined || dto.tipPercent === null
              ? null
              : new Prisma.Decimal(dto.tipPercent).toDecimalPlaces(2),
          tipSource,
          tipBaseAmount:
            dto.tipBaseAmount === undefined || dto.tipBaseAmount === null
              ? tipAmount.gt(0)
                ? amount
                : null
              : new Prisma.Decimal(dto.tipBaseAmount).toDecimalPlaces(2),
          tipRecipientId,
          cashReceived,
          changeGiven,
          status: PaymentStatus.PENDING,
          sessionId: session.id,
          idempotencyKey,
          reference: dto.reference?.trim() || null,
          paidAt: new Date(),
        },
        select: { id: true },
      });

      await tx.payment.createMany({
        data: allocations.map((allocation) => {
          const tip = tips.get(allocation.orderId) ?? new Prisma.Decimal(0);

          return {
            organizationId,
            branchId: group.branchId,
            orderId: allocation.orderId,
            userId: user.sub,
            method: dto.method,
            amount: allocation.amount,
            tipAmount: tip,
            tipPercent:
              dto.tipPercent === undefined || dto.tipPercent === null
                ? null
                : new Prisma.Decimal(dto.tipPercent).toDecimalPlaces(2),
            tipSource,
            tipBaseAmount: tip.gt(0) ? allocation.amount : null,
            tipRecipientId,
            sessionId: session.id,
            splitId: null,
            reference: dto.reference?.trim() || null,
            status: PaymentStatus.PENDING,
            paidAt: new Date(),
            batchId: batch.id,
            provider: providerMethod ? 'MERCADO_PAGO' : null,
          };
        }),
      });

      // Las partes sin pagos dejaban de tener sentido al cobrar todo junto.
      await tx.orderSplit.updateMany({
        where: {
          orderId: { in: allocations.map((allocation) => allocation.orderId) },
          status: { not: SplitStatus.CANCELLED },
        },
        data: { status: SplitStatus.CANCELLED },
      });

      return tx.paymentBatch.findUniqueOrThrow({
        where: { id: batch.id },
        include: batchInclude,
      });
    });

    if (dto.confirm === false || options.provider) return created;

    return this.confirm(user, created.id);
  }

  /** Confirma todos los pagos hijos y cierra el batch. */
  async confirm(user: BatchActor, batchId: string) {
    const organizationId = user.organizationId;

    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const batch = await this.prisma.paymentBatch.findFirst({
      where: { id: batchId, organizationId },
      include: batchInclude,
    });

    if (!batch) throw new NotFoundException('Cobro conjunto no encontrado');

    if (batch.status === PaymentStatus.CONFIRMED) return batch;

    if (batch.status !== PaymentStatus.PENDING) {
      throw new BadRequestException('El cobro conjunto ya no está pendiente');
    }

    for (const payment of batch.payments) {
      if (payment.status === PaymentStatus.PENDING) {
        await this.payments.confirm(organizationId, user.sub, payment.id);
      }
    }

    return this.finalizeConfirmed(organizationId, batch.id);
  }

  /** Confirma un batch desde el webhook o la conciliación del proveedor. */
  async confirmByProvider(
    organizationId: string | null,
    batchId: string,
    options: { paidAt?: Date; providerStatus?: string } = {},
  ) {
    const batch = await this.prisma.paymentBatch.findFirst({
      where: { id: batchId, organizationId: organizationId ?? undefined },
      include: batchInclude,
    });

    if (!batch) throw new NotFoundException('Cobro conjunto no encontrado');

    if (batch.status === PaymentStatus.CONFIRMED) return batch;

    if (batch.status !== PaymentStatus.PENDING) {
      throw new BadRequestException('El cobro conjunto ya no está pendiente');
    }

    for (const payment of batch.payments) {
      if (payment.status === PaymentStatus.PENDING) {
        await this.payments.confirmByProvider(organizationId, payment.id, {
          paidAt: options.paidAt,
          providerStatus: options.providerStatus,
        });
      }
    }

    return this.finalizeConfirmed(organizationId, batch.id);
  }

  /** Cancela un batch pendiente (fallo o expiración del proveedor). */
  async cancel(
    organizationId: string | null,
    batchId: string,
    reason: string,
  ) {
    const batch = await this.prisma.paymentBatch.findFirst({
      where: { id: batchId, organizationId: organizationId ?? undefined },
      include: batchInclude,
    });

    if (!batch) throw new NotFoundException('Cobro conjunto no encontrado');

    if (batch.status === PaymentStatus.CONFIRMED) {
      throw new BadRequestException(
        'El cobro conjunto ya está confirmado; usa el reembolso',
      );
    }

    if (
      batch.status === PaymentStatus.CANCELLED ||
      batch.status === PaymentStatus.REFUNDED
    ) {
      return batch;
    }

    if (
      batch.payments.some(
        (payment) => payment.status === PaymentStatus.CONFIRMED,
      )
    ) {
      throw new BadRequestException(
        'Una parte del cobro ya está confirmada; usa el reembolso',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.payment.updateMany({
        where: { batchId, status: PaymentStatus.PENDING },
        data: { status: PaymentStatus.CANCELLED },
      });
      await tx.paymentBatch.update({
        where: { id: batchId },
        data: {
          status: PaymentStatus.CANCELLED,
          cancelledAt: new Date(),
          providerStatusDetail: reason.slice(0, 200),
        },
      });
      await tx.auditLog.create({
        data: {
          organizationId,
          userId: null,
          action: 'payment_batch.cancelled',
          entity: 'PaymentBatch',
          entityId: batchId,
          newValues: { reason },
        },
      });
    });

    await this.groupSplits.recomputeStatus(batch.groupSplitId);

    return this.prisma.paymentBatch.findUniqueOrThrow({
      where: { id: batchId },
      include: batchInclude,
    });
  }

  /** Detalle de un cobro conjunto. */
  async get(user: BatchActor, batchId: string) {
    const batch = await this.prisma.paymentBatch.findFirst({
      where: { id: batchId, organizationId: user.organizationId ?? undefined },
      include: batchInclude,
    });

    if (!batch) throw new NotFoundException('Cobro conjunto no encontrado');

    return batch;
  }

  /**
   * Reembolsa un batch confirmado. Para Point/Link usa el registro de
   * proveedores; los pagos hijos se marcan REFUNDED para caja y reportes.
   */
  async refund(batchId: string, reason: string, organizationId: string | null) {
    const batch = await this.prisma.paymentBatch.findFirst({
      where: { id: batchId, organizationId: organizationId ?? undefined },
      include: batchInclude,
    });

    if (!batch) throw new NotFoundException('Cobro conjunto no encontrado');

    if (batch.status === PaymentStatus.REFUNDED) return batch;

    if (batch.status !== PaymentStatus.CONFIRMED) {
      throw new BadRequestException(
        'Solo se puede reembolsar un cobro conjunto confirmado',
      );
    }

    const providerMethod =
      batch.method === PaymentMethod.MERCADO_PAGO_POINT ||
      batch.method === PaymentMethod.MERCADO_PAGO_LINK;

    if (providerMethod) {
      const first = batch.payments[0];

      if (!first) {
        throw new BadRequestException('El cobro no tiene pagos hijos');
      }

      const handler = this.providers.find({
        id: first.id,
        organizationId: batch.organizationId,
        method: batch.method,
        provider: 'MERCADO_PAGO',
        providerOrderId: batch.providerOrderId,
        providerPaymentId: batch.providerPaymentId,
        amount:
          Number(batch.amount) +
          Number(batch.tipAmount ?? 0),
        currency: 'MXN',
      });

      if (!handler) {
        throw new BadRequestException(
          'El cobro no tiene un proveedor de reembolso disponible',
        );
      }

      const result = await handler.refund({
        id: first.id,
        organizationId: batch.organizationId,
        method: batch.method,
        provider: 'MERCADO_PAGO',
        providerOrderId: batch.providerOrderId,
        providerPaymentId: batch.providerPaymentId,
        amount:
          Number(batch.amount) +
          Number(batch.tipAmount ?? 0),
        currency: 'MXN',
      });

      if (result.status !== 'refunded') {
        throw new BadRequestException(
          `El proveedor no confirmó el reembolso (${result.providerStatus ?? result.status})`,
        );
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.payment.updateMany({
        where: { batchId, status: PaymentStatus.CONFIRMED },
        data: { status: PaymentStatus.REFUNDED },
      });

      await tx.paymentBatch.update({
        where: { id: batchId },
        data: {
          status: PaymentStatus.REFUNDED,
          cancelledAt: new Date(),
          providerStatus: providerMethod ? 'refunded' : batch.providerStatus,
        },
      });

      await tx.auditLog.create({
        data: {
          organizationId: batch.organizationId,
          userId: null,
          action: 'payment_batch.refunded',
          entity: 'PaymentBatch',
          entityId: batchId,
          newValues: { reason },
        },
      });
    });

    await this.groupSplits.recomputeStatus(batch.groupSplitId);

    return this.prisma.paymentBatch.findUniqueOrThrow({
      where: { id: batchId },
      include: batchInclude,
    });
  }

  /**
   * Aplica la propina que el cliente dejó en la terminal Point, repartiéndola
   * proporcionalmente entre las cuentas del grupo.
   */
  async applyProviderTip(batchId: string, tipAmount: number) {
    const batch = await this.prisma.paymentBatch.findUnique({
      where: { id: batchId },
      include: batchInclude,
    });

    if (!batch) throw new NotFoundException('Cobro conjunto no encontrado');

    const totalTip = new Prisma.Decimal(tipAmount).toDecimalPlaces(2);

    const allocations = batch.payments.map((payment) => ({
      orderId: payment.orderId,
      amount: payment.amount,
    }));
    const tips = this.distributeTip(totalTip, allocations);

    await this.prisma.$transaction(async (tx) => {
      await tx.paymentBatch.update({
        where: { id: batchId },
        data: {
          tipAmount: totalTip,
          tipPercent: null,
          tipSource: TipSource.TERMINAL,
          tipBaseAmount: batch.amount,
          tipRecipientId:
            totalTip.gt(0) ? (batch.tipRecipientId ?? batch.userId) : batch.tipRecipientId,
        },
      });

      for (const payment of batch.payments) {
        const tip = tips.get(payment.orderId) ?? new Prisma.Decimal(0);

        await tx.payment.update({
          where: { id: payment.id },
          data: {
            tipAmount: tip,
            tipPercent: null,
            tipSource: TipSource.TERMINAL,
            tipBaseAmount: tip.gt(0) ? payment.amount : null,
            tipRecipientId:
              tip.gt(0)
                ? (payment.tipRecipientId ?? payment.userId ?? batch.userId)
                : payment.tipRecipientId,
          },
        });
      }
    });
  }

  /** Reembolsa o anula un batch según el estado reportado por el proveedor. */
  /** Reparte un reembolso parcial del batch entre sus cuentas. */
  async handlePartialRefund(batchId: string, refundedCents: number) {
    const batch = await this.prisma.paymentBatch.findUnique({
      where: { id: batchId },
      select: {
        payments: {
          select: { id: true, amount: true, method: true },
        },
      },
    });
    if (!batch) return;

    const totalCents = batch.payments.reduce(
      (sum, payment) => sum + Math.round(Number(payment.amount) * 100),
      0,
    );
    if (totalCents <= 0 || refundedCents <= 0) return;

    for (const payment of batch.payments) {
      if (payment.method === PaymentMethod.CASHBACK) continue;
      const share = Math.round(
        (Math.round(Number(payment.amount) * 100) / totalCents) *
          refundedCents,
      );
      if (share > 0) {
        await this.payments
          .handleExternalPartialRefund(payment.id, share)
          .catch(() => undefined);
      }
    }
  }

  async markRefunded(batchId: string, detail: string) {
    const batch = await this.prisma.paymentBatch.findUnique({
      where: { id: batchId },
      include: batchInclude,
    });

    if (!batch) throw new NotFoundException('Cobro conjunto no encontrado');

    await this.prisma.$transaction(async (tx) => {
      if (batch.status === PaymentStatus.CONFIRMED) {
        await tx.payment.updateMany({
          where: { batchId, status: PaymentStatus.CONFIRMED },
          data: { status: PaymentStatus.REFUNDED },
        });
      } else {
        await tx.payment.updateMany({
          where: { batchId, status: PaymentStatus.PENDING },
          data: { status: PaymentStatus.CANCELLED },
        });
      }

      await tx.paymentBatch.update({
        where: { id: batchId },
        data: {
          status:
            batch.status === PaymentStatus.CONFIRMED
              ? PaymentStatus.REFUNDED
              : PaymentStatus.CANCELLED,
          cancelledAt: new Date(),
          providerStatus: detail,
        },
      });

      await tx.auditLog.create({
        data: {
          organizationId: batch.organizationId,
          userId: null,
          action: 'payment_batch.refunded',
          entity: 'PaymentBatch',
          entityId: batchId,
          newValues: { detail },
        },
      });
    });

    await this.groupSplits.recomputeStatus(batch.groupSplitId);

    for (const payment of batch.payments) {
      await this.payments.handleExternalRefund(payment.id).catch(() => undefined);
    }
  }

  /** Actualiza el batch a CONFIRMADO si todos sus hijos lo están. */
  private async finalizeConfirmed(
    organizationId: string | null,
    batchId: string,
  ) {
    const batch = await this.prisma.paymentBatch.findFirst({
      where: { id: batchId, organizationId: organizationId ?? undefined },
      include: batchInclude,
    });

    if (!batch) throw new NotFoundException('Cobro conjunto no encontrado');

    const confirmed = batch.payments.filter(
      (payment) => payment.status === PaymentStatus.CONFIRMED,
    );

    if (confirmed.length !== batch.payments.length) {
      throw new ConflictException(
        'No se pudieron confirmar todos los pagos del grupo; revisa las cuentas',
      );
    }

    const updated = await this.prisma.paymentBatch.update({
      where: { id: batchId },
      data: {
        status: PaymentStatus.CONFIRMED,
        confirmedAt: new Date(),
        confirmedById: batch.userId,
      },
      include: batchInclude,
    });

    await this.groupSplits.recomputeStatus(updated.groupSplitId);

    return updated;
  }

  /**
   * Reparte un importe entre cuentas en proporción a su saldo, sin excederlo
   * y sin perder centavos.
   */
  private allocateProportionally(
    amount: Prisma.Decimal,
    orders: Array<{
      orderId: string;
      amount: Prisma.Decimal;
      tableNumber: string | null;
    }>,
  ) {
    const totalCents = orders.reduce(
      (sum, order) => sum + Math.round(Number(order.amount) * 100),
      0,
    );
    const amountCents = Math.round(Number(amount) * 100);

    if (totalCents <= 0 || amountCents <= 0) return [];
    if (amountCents > totalCents) {
      throw new BadRequestException(
        'El importe supera el saldo disponible del grupo',
      );
    }

    const rows = orders.map((order) => {
      const balance = Math.round(Number(order.amount) * 100);
      const exact = amountCents * balance;

      return {
        orderId: order.orderId,
        tableNumber: order.tableNumber,
        balance,
        cents: Math.floor(exact / totalCents),
        remainder: exact % totalCents,
      };
    });

    let left = amountCents - rows.reduce((sum, row) => sum + row.cents, 0);

    for (const row of [...rows].sort(
      (left, right) => right.remainder - left.remainder,
    )) {
      if (left <= 0) break;
      if (row.cents >= row.balance) continue;
      row.cents += 1;
      left -= 1;
    }

    return rows
      .filter((row) => row.cents > 0)
      .map((row) => ({
        orderId: row.orderId,
        tableNumber: row.tableNumber,
        amount: new Prisma.Decimal(row.cents).dividedBy(100),
      }));
  }

  private distributeTip(
    totalTip: Prisma.Decimal,
    allocations: Array<{ orderId: string; amount: Prisma.Decimal }>,
  ) {
    const tips = new Map<string, Prisma.Decimal>();

    if (totalTip.lte(0) || allocations.length === 0) return tips;

    const total = allocations.reduce(
      (sum, allocation) => sum.plus(allocation.amount),
      new Prisma.Decimal(0),
    );

    let remaining = totalTip;

    allocations.forEach((allocation, index) => {
      const isLast = index === allocations.length - 1;
      const tip = isLast
        ? remaining
        : totalTip
            .mul(allocation.amount)
            .div(total)
            .toDecimalPlaces(2);

      if (tip.gt(0)) tips.set(allocation.orderId, tip);

      remaining = remaining.minus(tip);
    });

    return tips;
  }
}
