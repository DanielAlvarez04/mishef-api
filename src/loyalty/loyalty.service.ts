import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import {
  LoyaltyEntryType,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { randomBytes } from 'node:crypto';

import { OrdersEventsService } from '../orders/orders.events';
import { PrismaService } from '../prisma/prisma.service';
import {
  AdjustLoyaltyDto,
  RedeemLoyaltyDto,
  UpdateLoyaltyProgramDto,
} from './dto/loyalty.dto';

const CARD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

@Injectable()
export class LoyaltyService implements OnModuleInit {
  private readonly logger = new Logger(LoyaltyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: OrdersEventsService,
  ) {}

  onModuleInit() {
    this.events.stream.subscribe((event) => {
      if (event.type === 'ORDER_CLOSED' && event.orderId) {
        void this.accrueForOrder(event.orderId).catch((error) => {
          this.logger.warn(
            `No se pudo acumular cashback del pedido ${event.orderId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
      }
    });
  }

  // --------------------------------------------------------------------------
  // Programa
  // --------------------------------------------------------------------------

  async getProgram(organizationId: string) {
    const program = await this.prisma.loyaltyProgram.findUnique({
      where: { organizationId },
    });

    return this.programView(program);
  }

  async updateProgram(
    organizationId: string,
    dto: UpdateLoyaltyProgramDto,
    userId: string,
  ) {
    const current = await this.prisma.loyaltyProgram.findUnique({
      where: { organizationId },
    });

    const data: Prisma.LoyaltyProgramUpdateInput = {};
    const create: Prisma.LoyaltyProgramCreateInput = {
      organization: { connect: { id: organizationId } },
      earnPercent: dto.earnPercent ?? 0,
      enabled: dto.enabled ?? false,
      minPurchaseCents: Math.round((dto.minPurchase ?? 0) * 100),
      maxRedemptionPercent: dto.maxRedemptionPercent ?? 100,
      expirationDays: dto.expirationDays ?? null,
      earnBase: dto.earnBase ?? 'TOTAL',
      terms: dto.terms?.trim() || null,
    };

    if (dto.enabled !== undefined && dto.enabled !== current?.enabled) {
      data.enabled = dto.enabled;
    }
    if (
      dto.earnPercent !== undefined &&
      Number(current?.earnPercent ?? 0) !== dto.earnPercent
    ) {
      data.earnPercent = dto.earnPercent;
    }
    if (dto.minPurchase !== undefined) {
      const next = Math.round(dto.minPurchase * 100);
      if (next !== (current?.minPurchaseCents ?? 0)) {
        data.minPurchaseCents = next;
      }
    }
    if (
      dto.maxRedemptionPercent !== undefined &&
      dto.maxRedemptionPercent !== (current?.maxRedemptionPercent ?? 100)
    ) {
      data.maxRedemptionPercent = dto.maxRedemptionPercent;
    }
    if (dto.expirationDays !== undefined) {
      const next = dto.expirationDays ?? null;
      if (next !== (current?.expirationDays ?? null)) {
        data.expirationDays = next;
      }
    }
    if (dto.earnBase !== undefined && dto.earnBase !== current?.earnBase) {
      data.earnBase = dto.earnBase;
    }
    if (dto.terms !== undefined) {
      const next = dto.terms?.trim() || null;
      if (next !== (current?.terms ?? null)) data.terms = next;
    }

    if (Object.keys(data).length === 0 && current) {
      return this.programView(current);
    }

    const saved = await this.prisma.loyaltyProgram.upsert({
      where: { organizationId },
      create,
      update: data,
    });

    await this.prisma.auditLog.create({
      data: {
        organizationId,
        userId,
        action: 'loyalty.program.updated',
        entity: 'LoyaltyProgram',
        entityId: saved.id,
        newValues: data as Prisma.InputJsonValue,
      },
    });

    return this.programView(saved);
  }

  // --------------------------------------------------------------------------
  // Cuenta y tarjeta del comensal
  // --------------------------------------------------------------------------

  async customerLoyalty(organizationId: string, customerId: string) {
    const [account, card, program] = await Promise.all([
      this.ensureAccount(organizationId, customerId),
      this.ensureCard(organizationId, customerId),
      this.getProgram(organizationId),
    ]);

    const entries = await this.prisma.loyaltyEntry.findMany({
      where: { accountId: account.id },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return {
      program,
      account: {
        balance: account.balanceCents / 100,
        balanceCents: account.balanceCents,
        lifetimeEarned: account.lifetimeEarnedCents / 100,
        lifetimeRedeemed: account.lifetimeRedeemedCents / 100,
      },
      card: {
        token: card.token,
        code: card.code,
      },
      entries: entries.map((entry) => ({
        id: entry.id,
        type: entry.type,
        amount: entry.amountCents / 100,
        balanceAfter: entry.balanceAfterCents / 100,
        note: entry.note,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      })),
    };
  }

  async cardByToken(token: string) {
    const card = await this.prisma.loyaltyCard.findUnique({
      where: { token },
      include: {
        customer: { select: { name: true, status: true } },
        organization: {
          select: {
            id: true,
            name: true,
            slug: true,
            brandColor: true,
            logoUrl: true,
            currency: true,
          },
        },
      },
    });

    if (!card || !card.isActive || card.customer.status !== 'ACTIVE') {
      throw new NotFoundException('Tarjeta no encontrada');
    }

    const account = await this.prisma.loyaltyAccount.findUnique({
      where: { customerId: card.customerId },
      select: { balanceCents: true },
    });

    return {
      code: card.code,
      customerName: card.customer.name,
      organization: card.organization,
      balance: (account?.balanceCents ?? 0) / 100,
    };
  }

  async lookup(organizationId: string, query: string) {
    const value = query.trim();
    if (!value) return null;

    const customer = await this.prisma.customer.findFirst({
      where: {
        organizationId,
        status: 'ACTIVE',
        OR: [
          { email: { equals: value.toLowerCase(), mode: 'insensitive' } },
          { phone: { contains: value } },
          {
            loyaltyCard: {
              is: { code: { equals: value.toUpperCase() } },
            },
          },
        ],
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        loyaltyAccount: { select: { balanceCents: true } },
        loyaltyCard: { select: { code: true, token: true } },
      },
    });

    if (!customer) return null;

    return {
      id: customer.id,
      name: customer.name,
      email: customer.email,
      phone: customer.phone,
      balance: (customer.loyaltyAccount?.balanceCents ?? 0) / 100,
      code: customer.loyaltyCard?.code ?? null,
      token: customer.loyaltyCard?.token ?? null,
    };
  }

  // --------------------------------------------------------------------------
  // Acumulación / canje
  // --------------------------------------------------------------------------

  async accrueForOrder(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        organizationId: true,
        branchId: true,
        customerId: true,
        total: true,
        subtotal: true,
        status: true,
        customer: { select: { id: true, status: true } },
      },
    });

    if (
      !order ||
      order.status !== OrderStatus.CLOSED ||
      !order.organizationId ||
      !order.customerId ||
      order.customer?.status !== 'ACTIVE'
    ) {
      return null;
    }

    const program = await this.prisma.loyaltyProgram.findUnique({
      where: { organizationId: order.organizationId },
    });

    if (!program?.enabled || Number(program.earnPercent) <= 0) return null;

    const base =
      program.earnBase === 'SUBTOTAL' ? order.subtotal : order.total;
    const baseCents = Math.max(0, Math.round(Number(base) * 100));

    if (baseCents < program.minPurchaseCents) return null;

    const amountCents = Math.round(
      (baseCents * Number(program.earnPercent)) / 100,
    );
    if (amountCents <= 0) return null;

    const idempotencyKey = `order:${order.id}:earn`;

    try {
      return await this.prisma.$transaction(async (tx) => {
        const existing = await tx.loyaltyEntry.findUnique({
          where: { idempotencyKey },
          select: { id: true },
        });
        if (existing) return null;

        const account = await tx.loyaltyAccount.upsert({
          where: { customerId: order.customerId! },
          create: {
            organizationId: order.organizationId!,
            customerId: order.customerId!,
          },
          update: {},
          select: { id: true, balanceCents: true },
        });

        const balanceAfter = account.balanceCents + amountCents;
        const expiresAt = program.expirationDays
          ? new Date(Date.now() + program.expirationDays * 24 * 60 * 60 * 1000)
          : null;

        await tx.loyaltyEntry.create({
          data: {
            accountId: account.id,
            type: LoyaltyEntryType.EARN,
            amountCents,
            remainingCents: amountCents,
            balanceAfterCents: balanceAfter,
            orderId: order.id,
            expiresAt,
            idempotencyKey,
            note: `Cashback ${Number(program.earnPercent).toFixed(2)}%`,
          },
        });

        await tx.loyaltyAccount.update({
          where: { id: account.id },
          data: {
            balanceCents: balanceAfter,
            lifetimeEarnedCents: { increment: amountCents },
          },
        });

        return { amountCents, balanceAfter };
      });
    } catch (error) {
      // El evento ORDER_CLOSED y una llamada explícita pueden competir por la
      // misma acumulación; la clave de idempotencia decide quién gana.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        return null;
      }
      throw error;
    }
  }

  async redeem(
    organizationId: string,
    userId: string,
    orderId: string,
    dto: RedeemLoyaltyDto,
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, organizationId, status: OrderStatus.OPEN },
      select: {
        id: true,
        organizationId: true,
        branchId: true,
        customerId: true,
        total: true,
      },
    });

    if (!order) throw new NotFoundException('Cuenta no encontrada');
    if (!order.customerId) {
      throw new BadRequestException(
        'La cuenta no tiene un cliente vinculado para canjear cashback',
      );
    }

    const awaiting = await this.prisma.orderRound.count({
      where: {
        orderId,
        status: 'AWAITING_CONFIRMATION',
      },
    });
    if (awaiting > 0) {
      throw new BadRequestException(
        'Confirma o rechaza las comandas del QR antes de canjear cashback',
      );
    }

    const program = await this.prisma.loyaltyProgram.findUnique({
      where: { organizationId },
    });
    if (!program?.enabled) {
      throw new BadRequestException('El programa de fidelización no está activo');
    }

    const amountCents = Math.round(dto.amount * 100);
    if (amountCents <= 0) throw new BadRequestException('Monto inválido');

    const existingPayment = await this.prisma.payment.findFirst({
      where: {
        orderId,
        method: PaymentMethod.CASHBACK,
        status: { not: PaymentStatus.CANCELLED },
      },
      select: { id: true },
    });
    if (existingPayment) {
      throw new BadRequestException(
        'Esta cuenta ya tiene un canje de cashback',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const account = await tx.loyaltyAccount.findUnique({
        where: { customerId: order.customerId! },
        select: { id: true, balanceCents: true, lifetimeRedeemedCents: true },
      });

      if (!account) {
        throw new BadRequestException('El cliente no tiene saldo de cashback');
      }

      const totalCents = Math.round(Number(order.total) * 100);
      const maxByOrder = Math.floor(
        (totalCents * program.maxRedemptionPercent) / 100,
      );
      const redeemCents = Math.min(amountCents, maxByOrder, account.balanceCents);

      if (redeemCents < amountCents) {
        throw new BadRequestException(
          `Solo puedes canjear $${(redeemCents / 100).toFixed(2)} en esta cuenta`,
        );
      }

      const payment = await tx.payment.create({
        data: {
          organizationId: order.organizationId,
          branchId: order.branchId,
          orderId: order.id,
          userId,
          method: PaymentMethod.CASHBACK,
          amount: new Prisma.Decimal(redeemCents / 100),
          status: PaymentStatus.CONFIRMED,
          paidAt: new Date(),
          confirmedAt: new Date(),
          confirmedById: userId,
          idempotencyKey: `order:${order.id}:cashback`,
        },
        select: { id: true, amount: true },
      });

      const balanceAfter = account.balanceCents - redeemCents;

      await tx.loyaltyEntry.create({
        data: {
          accountId: account.id,
          type: LoyaltyEntryType.REDEEM,
          amountCents: -redeemCents,
          balanceAfterCents: balanceAfter,
          orderId: order.id,
          paymentId: payment.id,
          idempotencyKey: `order:${order.id}:redeem`,
          createdById: userId,
          note: 'Canje de cashback',
        },
      });

      // Consume las acumulaciones más antiguas primero (FIFO).
      let remaining = redeemCents;
      const earnings = await tx.loyaltyEntry.findMany({
        where: {
          accountId: account.id,
          type: LoyaltyEntryType.EARN,
          remainingCents: { gt: 0 },
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true, remainingCents: true },
      });

      for (const earning of earnings) {
        if (remaining <= 0) break;
        const available = earning.remainingCents ?? 0;
        const consumed = Math.min(available, remaining);
        remaining -= consumed;
        await tx.loyaltyEntry.update({
          where: { id: earning.id },
          data: { remainingCents: available - consumed },
        });
      }

      await tx.loyaltyAccount.update({
        where: { id: account.id },
        data: {
          balanceCents: balanceAfter,
          lifetimeRedeemedCents: { increment: redeemCents },
        },
      });

      return {
        paymentId: payment.id,
        amount: Number(payment.amount),
        balance: balanceAfter / 100,
      };
    });
  }

  /**
   * Reverso de cashback cuando un pago se anula o se reembolsa.
   *
   * - Si el pago es un canje (`CASHBACK`), devuelve ese monto al cliente.
   * - Si ya no queda ningún pago confirmado en la cuenta, revierte también la
   *   acumulación del pedido. Es idempotente por pago y por pedido.
   */
  async onPaymentVoided(paymentId: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      select: {
        id: true,
        orderId: true,
        organizationId: true,
        method: true,
        amount: true,
        refundedAmount: true,
        status: true,
        order: { select: { customerId: true, status: true } },
      },
    });

    if (!payment || !payment.orderId) return null;

    if (payment.method === PaymentMethod.CASHBACK) {
      await this.restoreRedemption(payment);
    } else if (payment.status === PaymentStatus.REFUNDED) {
      const amountCents = Math.round(Number(payment.amount) * 100);
      const current = Math.round(Number(payment.refundedAmount) * 100);
      if (current < amountCents) {
        await this.prisma.payment.update({
          where: { id: payment.id },
          data: {
            refundedAmount: new Prisma.Decimal(amountCents / 100),
          },
        });
      }
    }

    await this.reverseEarnProportional(payment.orderId, payment.id);
    return { ok: true };
  }

  /**
   * Reverso proporcional cuando el proveedor devuelve solo una parte.
   * `refundedCents` es el acumulado reembolsado de ese pago, no el delta.
   */
  async onPartialRefund(paymentId: string, refundedCents: number) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      select: {
        id: true,
        orderId: true,
        organizationId: true,
        method: true,
        amount: true,
        refundedAmount: true,
        status: true,
        order: { select: { customerId: true, status: true } },
      },
    });

    if (!payment || !payment.orderId) return null;

    const amountCents = Math.round(Number(payment.amount) * 100);
    const current = Math.round(Number(payment.refundedAmount) * 100);
    const cumulative = Math.min(
      amountCents,
      Math.max(current, Math.round(refundedCents)),
    );

    if (cumulative <= 0) return { ok: true };

    await this.prisma.payment.update({
      where: { id: payment.id },
      data: { refundedAmount: new Prisma.Decimal(cumulative / 100) },
    });

    if (
      payment.method === PaymentMethod.CASHBACK &&
      cumulative >= amountCents
    ) {
      await this.restoreRedemption(payment);
    }

    await this.reverseEarnProportional(payment.orderId, payment.id);
    return { ok: true };
  }

  private async restoreRedemption(payment: {
    id: string;
    orderId: string | null;
    organizationId: string | null;
    amount: Prisma.Decimal;
    order: { customerId: string | null; status: OrderStatus } | null;
  }) {
    if (!payment.orderId || !payment.order?.customerId) return;

    const account = await this.prisma.loyaltyAccount.findUnique({
      where: { customerId: payment.order.customerId },
      select: { id: true, balanceCents: true },
    });
    if (!account) return;

    const entry = await this.prisma.loyaltyEntry.findFirst({
      where: {
        accountId: account.id,
        type: LoyaltyEntryType.REDEEM,
        paymentId: payment.id,
      },
      select: { id: true, amountCents: true },
    });
    if (!entry) return;

    const idempotencyKey = `payment:${payment.id}:redemption:reversal`;
    const existing = await this.prisma.loyaltyEntry.findUnique({
      where: { idempotencyKey },
      select: { id: true },
    });
    if (existing) return;

    const amountCents = Math.abs(entry.amountCents);
    const balanceAfter = account.balanceCents + amountCents;

    await this.prisma.$transaction([
      this.prisma.loyaltyEntry.create({
        data: {
          accountId: account.id,
          type: LoyaltyEntryType.REVERSAL,
          amountCents,
          balanceAfterCents: balanceAfter,
          orderId: payment.orderId,
          paymentId: payment.id,
          idempotencyKey,
          note: 'Devolución de canje por reembolso',
        },
      }),
      this.prisma.loyaltyAccount.update({
        where: { id: account.id },
        data: {
          balanceCents: balanceAfter,
          lifetimeRedeemedCents: { decrement: amountCents },
        },
      }),
    ]);
  }

  /**
   * Revierte la parte del cashback proporcional a lo reembolsado de la orden.
   * Usa el acumulado de todos los pagos (sin contar canjes) y el total de la
   * cuenta, de modo que varios reembolsos parciales no se pasen de largo.
   */
  private async reverseEarnProportional(
    orderId: string,
    paymentId: string | null,
  ) {
    const earn = await this.prisma.loyaltyEntry.findUnique({
      where: { idempotencyKey: `order:${orderId}:earn` },
      select: {
        id: true,
        accountId: true,
        amountCents: true,
        remainingCents: true,
        account: { select: { id: true, balanceCents: true } },
      },
    });
    if (!earn) return;

    const [order, payments, reversals] = await Promise.all([
      this.prisma.order.findUnique({
        where: { id: orderId },
        select: { total: true },
      }),
      this.prisma.payment.findMany({
        where: { orderId, method: { not: PaymentMethod.CASHBACK } },
        select: { amount: true, refundedAmount: true, status: true },
      }),
      this.prisma.loyaltyEntry.findMany({
        where: {
          orderId,
          type: LoyaltyEntryType.REVERSAL,
          amountCents: { lt: 0 },
        },
        select: { amountCents: true },
      }),
    ]);

    const orderTotalCents = Math.round(Number(order?.total ?? 0) * 100);
    if (orderTotalCents <= 0) return;

    const refundedCents = payments.reduce((sum, payment) => {
      const amountCents = Math.round(Number(payment.amount) * 100);
      const partialCents = Math.round(Number(payment.refundedAmount) * 100);
      if (payment.status === PaymentStatus.REFUNDED) {
        return sum + amountCents;
      }
      return sum + Math.max(0, Math.min(amountCents, partialCents));
    }, 0);

    const ratio = Math.min(1, refundedCents / orderTotalCents);
    if (ratio <= 0) return;

    const targetCents = Math.round(earn.amountCents * ratio);
    const alreadyReversedCents = reversals.reduce(
      (sum, entry) => sum + Math.abs(entry.amountCents),
      0,
    );
    const deltaCents = targetCents - alreadyReversedCents;
    if (deltaCents <= 0) return;

    const idempotencyKey =
      targetCents >= earn.amountCents
        ? `order:${orderId}:earn:reversal`
        : `order:${orderId}:refund:${targetCents}:earn`;

    const existing = await this.prisma.loyaltyEntry.findUnique({
      where: { idempotencyKey },
      select: { id: true },
    });
    if (existing) return;

    const balanceAfter = earn.account.balanceCents - deltaCents;
    const remaining = Math.max(
      0,
      (earn.remainingCents ?? earn.amountCents) - deltaCents,
    );

    await this.prisma.$transaction([
      this.prisma.loyaltyEntry.update({
        where: { id: earn.id },
        data: { remainingCents: remaining },
      }),
      this.prisma.loyaltyEntry.create({
        data: {
          accountId: earn.accountId,
          type: LoyaltyEntryType.REVERSAL,
          amountCents: -deltaCents,
          balanceAfterCents: balanceAfter,
          orderId,
          paymentId,
          idempotencyKey,
          note:
            targetCents >= earn.amountCents
              ? 'Reversi?n de cashback por reembolso total'
              : `Reversi?n proporcional de cashback (${Math.round(ratio * 100)}%)`,
        },
      }),
      this.prisma.loyaltyAccount.update({
        where: { id: earn.accountId },
        data: {
          balanceCents: balanceAfter,
          lifetimeEarnedCents: { decrement: deltaCents },
        },
      }),
    ]);

    if (balanceAfter < 0) {
      this.logger.warn(
        `El cliente qued? con saldo negativo (${balanceAfter / 100}) tras revertir el pedido ${orderId}`,
      );
    }
  }

  async undoRedemption(organizationId: string, userId: string, orderId: string) {
    const payment = await this.prisma.payment.findFirst({
      where: {
        orderId,
        organizationId,
        method: PaymentMethod.CASHBACK,
        status: PaymentStatus.CONFIRMED,
      },
      select: { id: true, amount: true },
    });

    if (!payment) throw new NotFoundException('No hay canje que anular');

    const amountCents = Math.round(Number(payment.amount) * 100);

    return this.prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: { id: payment.id },
        data: { status: PaymentStatus.CANCELLED },
      });

      const order = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { customerId: true },
      });
      if (!order.customerId) {
        throw new BadRequestException('La cuenta no tiene cliente');
      }

      const account = await tx.loyaltyAccount.findUniqueOrThrow({
        where: { customerId: order.customerId },
      });
      const balanceAfter = account.balanceCents + amountCents;

      await tx.loyaltyEntry.create({
        data: {
          accountId: account.id,
          type: LoyaltyEntryType.REVERSAL,
          amountCents,
          balanceAfterCents: balanceAfter,
          orderId,
          paymentId: payment.id,
          createdById: userId,
          note: 'Anulación de canje',
        },
      });

      await tx.loyaltyAccount.update({
        where: { id: account.id },
        data: {
          balanceCents: balanceAfter,
          lifetimeRedeemedCents: { decrement: amountCents },
        },
      });

      return { ok: true, balance: balanceAfter / 100 };
    });
  }

  async adjust(
    organizationId: string,
    userId: string,
    customerId: string,
    dto: AdjustLoyaltyDto,
  ) {
    const amountCents = Math.round(dto.amount * 100);
    if (amountCents === 0) throw new BadRequestException('Monto inválido');

    return this.prisma.$transaction(async (tx) => {
      const account = await tx.loyaltyAccount.upsert({
        where: { customerId },
        create: { organizationId, customerId },
        update: {},
        select: { id: true, balanceCents: true },
      });

      const balanceAfter = account.balanceCents + amountCents;
      if (balanceAfter < 0) {
        throw new BadRequestException('El ajuste dejaría un saldo negativo');
      }

      await tx.loyaltyEntry.create({
        data: {
          accountId: account.id,
          type: LoyaltyEntryType.ADJUST,
          amountCents,
          balanceAfterCents: balanceAfter,
          createdById: userId,
          note: dto.note.trim(),
        },
      });

      await tx.loyaltyAccount.update({
        where: { id: account.id },
        data: { balanceCents: balanceAfter },
      });

      return { balance: balanceAfter / 100 };
    });
  }

  async stats(organizationId: string) {
    const [accounts, earned, redeemed] = await Promise.all([
      this.prisma.loyaltyAccount.aggregate({
        where: { organizationId },
        _sum: { balanceCents: true },
        _count: { _all: true },
      }),
      this.prisma.loyaltyEntry.aggregate({
        where: {
          account: { organizationId },
          type: { in: [LoyaltyEntryType.EARN, LoyaltyEntryType.ADJUST] },
        },
        _sum: { amountCents: true },
      }),
      this.prisma.loyaltyEntry.aggregate({
        where: {
          account: { organizationId },
          type: LoyaltyEntryType.REDEEM,
        },
        _sum: { amountCents: true },
      }),
    ]);

    return {
      customers: accounts._count._all,
      outstandingBalance: (accounts._sum.balanceCents ?? 0) / 100,
      totalEarned: (earned._sum.amountCents ?? 0) / 100,
      totalRedeemed: Math.abs((redeemed._sum.amountCents ?? 0) / 100),
    };
  }

  /** Vence acumulaciones caducadas. Se puede llamar desde un job o a mano. */
  async expireAll() {
    const accounts = await this.prisma.loyaltyAccount.findMany({
      where: {
        entries: {
          some: {
            type: LoyaltyEntryType.EARN,
            remainingCents: { gt: 0 },
            expiresAt: { lte: new Date() },
          },
        },
      },
      select: { id: true, balanceCents: true },
    });

    let expiredTotal = 0;

    for (const account of accounts) {
      const entries = await this.prisma.loyaltyEntry.findMany({
        where: {
          accountId: account.id,
          type: LoyaltyEntryType.EARN,
          remainingCents: { gt: 0 },
          expiresAt: { lte: new Date() },
        },
        select: { id: true, remainingCents: true },
      });

      const expired = entries.reduce(
        (sum, entry) => sum + (entry.remainingCents ?? 0),
        0,
      );
      if (expired <= 0) continue;

      const debit = Math.min(expired, account.balanceCents);
      await this.prisma.$transaction(async (tx) => {
        await tx.loyaltyEntry.create({
          data: {
            accountId: account.id,
            type: LoyaltyEntryType.EXPIRE,
            amountCents: -debit,
            balanceAfterCents: account.balanceCents - debit,
            note: 'Vencimiento de cashback',
          },
        });

        for (const entry of entries) {
          await tx.loyaltyEntry.update({
            where: { id: entry.id },
            data: { remainingCents: 0 },
          });
        }

        await tx.loyaltyAccount.update({
          where: { id: account.id },
          data: { balanceCents: account.balanceCents - debit },
        });
      });

      expiredTotal += debit;
    }

    return { expiredCents: expiredTotal };
  }

  // --------------------------------------------------------------------------
  // Internos
  // --------------------------------------------------------------------------

  private async ensureAccount(organizationId: string, customerId: string) {
    return this.prisma.loyaltyAccount.upsert({
      where: { customerId },
      create: { organizationId, customerId },
      update: {},
      select: {
        id: true,
        balanceCents: true,
        lifetimeEarnedCents: true,
        lifetimeRedeemedCents: true,
      },
    });
  }

  private async ensureCard(organizationId: string, customerId: string) {
    const existing = await this.prisma.loyaltyCard.findUnique({
      where: { customerId },
    });
    if (existing) return existing;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = Array.from(randomBytes(6))
        .map((byte) => CARD_ALPHABET[byte % CARD_ALPHABET.length])
        .join('');
      const token = randomBytes(24).toString('base64url');

      try {
        return await this.prisma.loyaltyCard.create({
          data: { organizationId, customerId, token, code },
        });
      } catch {
        // Colisión de código o token: reintenta.
      }
    }

    throw new BadRequestException('No se pudo crear la tarjeta digital');
  }

  private programView(
    program: {
      enabled: boolean;
      earnPercent: Prisma.Decimal;
      minPurchaseCents: number;
      maxRedemptionPercent: number;
      expirationDays: number | null;
      earnBase: string;
      terms: string | null;
    } | null,
  ) {
    return {
      enabled: program?.enabled ?? false,
      earnPercent: Number(program?.earnPercent ?? 0),
      minPurchase: (program?.minPurchaseCents ?? 0) / 100,
      maxRedemptionPercent: program?.maxRedemptionPercent ?? 100,
      expirationDays: program?.expirationDays ?? null,
      earnBase: program?.earnBase ?? 'TOTAL',
      terms: program?.terms ?? null,
    };
  }
}
