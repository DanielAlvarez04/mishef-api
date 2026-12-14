import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  KitchenMode,
  OrderRoundOrigin,
  OrderRoundStatus,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
} from '@prisma/client';

import { KitchenTicketingService } from '../kitchen/kitchen-ticketing.service';
import { OrdersEventsService } from './orders.events';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class PendingOrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: OrdersEventsService,
    private readonly kitchenTicketing: KitchenTicketingService,
  ) {}

  async list(organizationId: string, branchId: string | null) {
    const rounds = await this.prisma.orderRound.findMany({
      where: {
        status: OrderRoundStatus.AWAITING_CONFIRMATION,
        order: {
          organizationId,
          status: OrderStatus.OPEN,
          ...(branchId ? { branchId } : {}),
        },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        createdAt: true,
        estimatedMinutes: true,
        customerId: true,
        order: {
          select: {
            id: true,
            tableNumber: true,
            customerName: true,
            customerPhone: true,
            channel: true,
            isTakeaway: true,
            deliveryAddress: true,
            total: true,
            branchId: true,
            tables: { select: { table: { select: { number: true } } } },
            customer: { select: { id: true, name: true, phone: true } },
          },
        },
        items: {
          select: {
            id: true,
            itemName: true,
            variantName: true,
            quantity: true,
            notes: true,
            guestName: true,
            subtotal: true,
          },
        },
      },
    });

    return rounds.map((round) => ({
      id: round.id,
      orderId: round.order.id,
      tableNumber:
        round.order.tableNumber ??
        round.order.tables[0]?.table.number ??
        null,
      customerName:
        round.order.customerName ?? round.order.customer?.name ?? null,
      customerPhone:
        round.order.customerPhone ?? round.order.customer?.phone ?? null,
      channel: round.order.channel,
      isTakeaway: round.order.isTakeaway,
      deliveryAddress: round.order.deliveryAddress,
      total: Number(round.order.total),
      createdAt: round.createdAt,
      estimatedMinutes: round.estimatedMinutes,
      items: round.items.map((item) => ({
        id: item.id,
        name: item.itemName,
        variant: item.variantName,
        quantity: item.quantity,
        notes: item.notes,
        guestName: item.guestName,
        total: Number(item.subtotal),
      })),
    }));
  }

  /** Pedidos públicos con transferencia pendiente de verificar. */
  async pendingTransfers(organizationId: string, branchId: string | null) {
    const rounds = await this.prisma.orderRound.findMany({
      where: {
        status: OrderRoundStatus.PENDING_PAYMENT,
        origin: OrderRoundOrigin.CUSTOMER_WEB,
        order: {
          organizationId,
          status: OrderStatus.OPEN,
          ...(branchId ? { branchId } : {}),
        },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        createdAt: true,
        customerId: true,
        order: {
          select: {
            id: true,
            tableNumber: true,
            customerName: true,
            customerPhone: true,
            channel: true,
            isTakeaway: true,
            deliveryAddress: true,
            total: true,
            branchId: true,
            payments: {
              where: {
                method: PaymentMethod.TRANSFER,
                status: PaymentStatus.PENDING,
              },
              take: 1,
              select: {
                id: true,
                amount: true,
                reference: true,
                createdAt: true,
              },
            },
          },
        },
        items: {
          select: {
            id: true,
            itemName: true,
            variantName: true,
            quantity: true,
            notes: true,
            guestName: true,
            subtotal: true,
          },
        },
      },
    });

    return rounds
      .filter((round) => round.order.payments.length > 0)
      .map((round) => {
        const payment = round.order.payments[0];

        return {
          id: round.id,
          orderId: round.order.id,
          paymentId: payment.id,
          reference: payment.reference,
          amount: Number(payment.amount),
          customerName: round.order.customerName,
          customerPhone: round.order.customerPhone,
          channel: round.order.channel,
          isTakeaway: round.order.isTakeaway,
          deliveryAddress: round.order.deliveryAddress,
          createdAt: round.createdAt,
          items: round.items.map((item) => ({
            id: item.id,
            name: item.itemName,
            variant: item.variantName,
            quantity: item.quantity,
            notes: item.notes,
            guestName: item.guestName,
            total: Number(item.subtotal),
          })),
        };
      });
  }

  /**
   * Envía a cocina una ronda pública cuyo pago ya se confirmó.
   *
   * No pasa por `AWAITING_CONFIRMATION`: el pago es la confirmación. Para
   * cocina avanzada crea los tickets de estación.
   */
  async autoConfirmPaid(
    organizationId: string,
    userId: string | null,
    orderId: string,
    roundId: string,
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      const round = await tx.orderRound.findFirst({
        where: {
          id: roundId,
          orderId,
          status: OrderRoundStatus.PENDING_PAYMENT,
          order: { organizationId, status: OrderStatus.OPEN },
        },
        select: {
          id: true,
          order: {
            select: {
              id: true,
              branchId: true,
              tableNumber: true,
              branch: { select: { kitchenMode: true } },
            },
          },
        },
      });

      if (!round) throw new NotFoundException('Comanda no encontrada');

      const advanced = round.order.branch?.kitchenMode === KitchenMode.ADVANCED;
      const nextStatus = advanced
        ? OrderRoundStatus.FIRED
        : OrderRoundStatus.PENDING;

      await tx.orderRound.update({
        where: { id: round.id },
        data: {
          status: nextStatus,
          sentAt: new Date(),
          confirmedAt: new Date(),
          confirmedById: userId,
          sentById: userId,
          firedAt: advanced ? new Date() : null,
        },
      });

      if (advanced) {
        const items = await tx.orderItem.findMany({
          where: { orderRoundId: round.id },
          select: { id: true, itemId: true },
        });

        await this.kitchenTicketing.createForRound(tx, {
          organizationId,
          branchId: round.order.branchId,
          roundId: round.id,
          items,
          advanced: true,
        });
      }

      await tx.orderStatusHistory.create({
        data: {
          orderRoundId: round.id,
          previousStatus: OrderRoundStatus.PENDING_PAYMENT,
          newStatus: nextStatus,
          changedById: userId,
          reason: 'ONLINE_PAYMENT_CONFIRMED',
        },
      });

      return {
        id: round.id,
        orderId: round.order.id,
        branchId: round.order.branchId,
        tableNumber: round.order.tableNumber,
        status: nextStatus,
      };
    });

    this.events.publish({
      type: 'ROUND_CONFIRMED',
      organizationId,
      branchId: result.branchId,
      orderId: result.orderId,
      roundId: result.id,
      status: result.status,
      tableNumber: result.tableNumber,
    });

    return result;
  }

  /** Rechaza un pedido con transferencia pendiente y cancela el cobro. */
  async rejectTransfer(
    organizationId: string,
    userId: string,
    orderId: string,
    roundId: string,
    reason: string,
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      const round = await tx.orderRound.findFirst({
        where: {
          id: roundId,
          orderId,
          status: OrderRoundStatus.PENDING_PAYMENT,
          origin: OrderRoundOrigin.CUSTOMER_WEB,
          order: { organizationId, status: OrderStatus.OPEN },
        },
        select: {
          id: true,
          order: { select: { id: true, tableNumber: true } },
        },
      });

      if (!round) throw new NotFoundException('Pedido no encontrado');

      await tx.payment.updateMany({
        where: {
          orderId,
          method: PaymentMethod.TRANSFER,
          status: PaymentStatus.PENDING,
        },
        data: {
          status: PaymentStatus.CANCELLED,
          providerStatus: 'rejected_by_staff',
        },
      });

      await tx.orderRound.update({
        where: { id: round.id },
        data: {
          status: OrderRoundStatus.CANCELLED,
          confirmedAt: new Date(),
          confirmedById: userId,
          cancelledAt: new Date(),
        },
      });

      await tx.orderStatusHistory.create({
        data: {
          orderRoundId: round.id,
          previousStatus: OrderRoundStatus.PENDING_PAYMENT,
          newStatus: OrderRoundStatus.CANCELLED,
          changedById: userId,
          reason: reason.trim() || 'TRANSFER_REJECTED',
        },
      });

      await this.recalculateTotals(tx, round.order.id);

      const remaining = await tx.orderRound.count({
        where: {
          orderId: round.order.id,
          status: { not: OrderRoundStatus.CANCELLED },
        },
      });

      let orderCancelled = false;
      if (remaining === 0) {
        await tx.order.update({
          where: { id: round.order.id },
          data: { status: OrderStatus.CANCELLED },
        });
        orderCancelled = true;
      }

      return {
        id: round.id,
        orderId: round.order.id,
        tableNumber: round.order.tableNumber,
        status: OrderRoundStatus.CANCELLED,
        orderCancelled,
      };
    });

    this.events.publish({
      type: 'ROUND_REJECTED',
      organizationId,
      orderId: result.orderId,
      roundId: result.id,
      status: result.status,
      tableNumber: result.tableNumber,
    });

    return result;
  }

  async confirm(
    organizationId: string,
    userId: string,
    orderId: string,
    roundId: string,
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      const round = await tx.orderRound.findFirst({
        where: {
          id: roundId,
          orderId,
          order: { organizationId, status: OrderStatus.OPEN },
        },
        select: {
          id: true,
          status: true,
          order: {
            select: {
              id: true,
              branchId: true,
              tableNumber: true,
              branch: { select: { kitchenMode: true } },
            },
          },
        },
      });

      if (!round) throw new NotFoundException('Comanda no encontrada');
      if (round.status !== OrderRoundStatus.AWAITING_CONFIRMATION) {
        throw new BadRequestException('La comanda ya fue procesada');
      }

      const advanced = round.order.branch?.kitchenMode === KitchenMode.ADVANCED;
      const nextStatus = advanced
        ? OrderRoundStatus.FIRED
        : OrderRoundStatus.PENDING;

      await tx.orderRound.update({
        where: { id: round.id },
        data: {
          status: nextStatus,
          sentAt: new Date(),
          confirmedAt: new Date(),
          confirmedById: userId,
          sentById: userId,
          firedAt: advanced ? new Date() : null,
        },
      });

      if (advanced) {
        const items = await tx.orderItem.findMany({
          where: { orderRoundId: round.id },
          select: { id: true, itemId: true },
        });

        await this.kitchenTicketing.createForRound(tx, {
          organizationId,
          branchId: round.order.branchId,
          roundId: round.id,
          items,
          advanced: true,
        });
      }

      await tx.orderStatusHistory.create({
        data: {
          orderRoundId: round.id,
          previousStatus: OrderRoundStatus.AWAITING_CONFIRMATION,
          newStatus: nextStatus,
          changedById: userId,
          reason: 'QR_TABLE_CONFIRMED',
        },
      });

      return {
        id: round.id,
        orderId: round.order.id,
        tableNumber: round.order.tableNumber,
        status: nextStatus,
      };
    });

    this.events.publish({
      type: 'ROUND_CONFIRMED',
      organizationId,
      orderId: result.orderId,
      roundId: result.id,
      status: result.status,
      tableNumber: result.tableNumber,
    });

    return result;
  }

  async reject(
    organizationId: string,
    userId: string,
    orderId: string,
    roundId: string,
    reason: string,
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      const round = await tx.orderRound.findFirst({
        where: {
          id: roundId,
          orderId,
          order: { organizationId, status: OrderStatus.OPEN },
        },
        select: {
          id: true,
          status: true,
          order: { select: { id: true, tableNumber: true } },
        },
      });

      if (!round) throw new NotFoundException('Comanda no encontrada');
      if (round.status !== OrderRoundStatus.AWAITING_CONFIRMATION) {
        throw new BadRequestException('La comanda ya fue procesada');
      }

      await tx.orderRound.update({
        where: { id: round.id },
        data: {
          status: OrderRoundStatus.CANCELLED,
          confirmedAt: new Date(),
          confirmedById: userId,
          cancelledAt: new Date(),
        },
      });

      await tx.orderStatusHistory.create({
        data: {
          orderRoundId: round.id,
          previousStatus: OrderRoundStatus.AWAITING_CONFIRMATION,
          newStatus: OrderRoundStatus.CANCELLED,
          changedById: userId,
          reason: reason.trim() || 'QR_TABLE_REJECTED',
        },
      });

      await this.recalculateTotals(tx, round.order.id);

      const remaining = await tx.orderRound.count({
        where: {
          orderId: round.order.id,
          status: { not: OrderRoundStatus.CANCELLED },
        },
      });

      let orderCancelled = false;
      if (remaining === 0) {
        await tx.order.update({
          where: { id: round.order.id },
          data: { status: OrderStatus.CANCELLED },
        });
        orderCancelled = true;
      }

      return {
        id: round.id,
        orderId: round.order.id,
        tableNumber: round.order.tableNumber,
        status: OrderRoundStatus.CANCELLED,
        orderCancelled,
      };
    });

    this.events.publish({
      type: 'ROUND_REJECTED',
      organizationId,
      orderId: result.orderId,
      roundId: result.id,
      status: result.status,
      tableNumber: result.tableNumber,
    });

    return result;
  }

  private async recalculateTotals(
    tx: Prisma.TransactionClient,
    orderId: string,
  ) {
    const [items, order] = await Promise.all([
      tx.orderItem.findMany({
        where: {
          orderRound: {
            orderId,
            status: { not: OrderRoundStatus.CANCELLED },
          },
        },
        select: { subtotal: true, taxAmount: true },
      }),
      tx.order.findUnique({
        where: { id: orderId },
        select: { deliveryFee: true },
      }),
    ]);

    const gross = items.reduce(
      (sum, item) => sum.plus(item.subtotal),
      new Prisma.Decimal(0),
    );
    const tax = items.reduce(
      (sum, item) => sum.plus(item.taxAmount),
      new Prisma.Decimal(0),
    );
    const fee = order?.deliveryFee ?? new Prisma.Decimal(0);
    const total = gross.plus(fee).toDecimalPlaces(2);

    await tx.order.update({
      where: { id: orderId },
      data: {
        subtotal: total.minus(tax).toDecimalPlaces(2),
        taxTotal: tax.toDecimalPlaces(2),
        total,
      },
    });
  }
}
