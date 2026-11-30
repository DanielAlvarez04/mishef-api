import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  OrderGroupSplitMode,
  OrderRoundStatus,
  OrderStatus,
  PaymentStatus,
  Prisma,
  SplitStatus,
} from '@prisma/client';
import { JwtUser } from '../auth/auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateOrderGroupSplitDto } from './dto/order-group-splits.dto';

function toCents(value: Prisma.Decimal | number | string): number {
  return Math.round(Number(value) * 100);
}

function fromCents(cents: number): Prisma.Decimal {
  return new Prisma.Decimal(cents).dividedBy(100).toDecimalPlaces(2);
}

@Injectable()
export class OrderGroupSplitsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(organizationId: string | null, groupId: string) {
    await this.assertGroup(organizationId, groupId);

    const splits = await this.prisma.orderGroupSplit.findMany({
      where: { groupId, status: { not: SplitStatus.CANCELLED } },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      include: {
        guest: { select: { id: true, name: true } },
        order: { select: { id: true, tableNumber: true } },
      },
    });

    if (splits.length === 0) return [];

    const batches = await this.prisma.paymentBatch.findMany({
      where: {
        groupSplitId: { in: splits.map((split) => split.id) },
        status: { in: [PaymentStatus.PENDING, PaymentStatus.CONFIRMED] },
      },
      select: { groupSplitId: true, amount: true, status: true },
    });

    const paid = new Map<string, number>();
    const pending = new Map<string, number>();

    for (const batch of batches) {
      if (!batch.groupSplitId) continue;
      const cents = toCents(batch.amount);

      if (batch.status === PaymentStatus.CONFIRMED) {
        paid.set(batch.groupSplitId, (paid.get(batch.groupSplitId) ?? 0) + cents);
      } else {
        pending.set(
          batch.groupSplitId,
          (pending.get(batch.groupSplitId) ?? 0) + cents,
        );
      }
    }

    return splits.map((split) => {
      const expected = toCents(split.expectedAmount);
      const paidCents = paid.get(split.id) ?? 0;
      const pendingCents = pending.get(split.id) ?? 0;
      const remaining = Math.max(0, expected - paidCents);

      return {
        id: split.id,
        label: split.label,
        mode: split.mode,
        status:
          paidCents + 0.004 >= expected ? SplitStatus.PAID : split.status,
        orderId: split.orderId,
        guestId: split.guestId,
        guestName: split.guest?.name ?? null,
        tableNumber: split.order?.tableNumber ?? null,
        expectedAmount: fromCents(expected).toNumber(),
        paidAmount: fromCents(paidCents).toNumber(),
        pendingAmount: fromCents(pendingCents).toNumber(),
        remainingAmount: fromCents(remaining).toNumber(),
        sortOrder: split.sortOrder,
      };
    });
  }

  async create(
    user: JwtUser,
    groupId: string,
    dto: CreateOrderGroupSplitDto,
  ) {
    const organizationId = user.organizationId;

    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const group = await this.prisma.orderGroup.findFirst({
      where: { id: groupId, organizationId },
      include: {
        orders: {
          where: { status: OrderStatus.OPEN },
          orderBy: { createdAt: 'asc' },
          include: {
            guests: { orderBy: { sortOrder: 'asc' } },
            payments: {
              where: {
                status: { in: [PaymentStatus.PENDING, PaymentStatus.CONFIRMED] },
              },
              select: { id: true },
            },
            splits: {
              where: { status: { not: SplitStatus.CANCELLED } },
              include: {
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
            rounds: {
              where: { status: { not: OrderRoundStatus.CANCELLED } },
              include: {
                items: {
                  select: { guestId: true, subtotal: true },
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

    if (group.orders.length === 0) {
      throw new BadRequestException('El grupo no tiene cuentas abiertas');
    }

    for (const order of group.orders) {
      if (order.payments.length > 0) {
        throw new BadRequestException(
          `La cuenta de la mesa ${order.tableNumber ?? ''} ya tiene pagos. Termínala antes de dividir todo junto.`,
        );
      }

      if (order.splits.some((split) => split.payments.length > 0)) {
        throw new BadRequestException(
          `La cuenta de la mesa ${order.tableNumber ?? ''} ya tiene pagos en sus partes. Termínala antes de dividir todo junto.`,
        );
      }
    }

    const existing = await this.prisma.orderGroupSplit.findMany({
      where: { groupId, status: { not: SplitStatus.CANCELLED } },
      include: {
        batches: {
          where: {
            status: { in: [PaymentStatus.PENDING, PaymentStatus.CONFIRMED] },
          },
          select: { id: true },
        },
      },
    });

    if (existing.some((split) => split.batches.length > 0)) {
      throw new BadRequestException(
        'La división del grupo ya tiene pagos. Termínala antes de cambiarla.',
      );
    }

    const totalCents = group.orders.reduce(
      (sum, order) => sum + toCents(order.total),
      0,
    );

    if (totalCents <= 0) {
      throw new BadRequestException('El grupo no tiene importe para dividir');
    }

    const parts: Array<{
      label: string;
      amount: Prisma.Decimal;
      orderId?: string;
      guestId?: string;
    }> =
      dto.mode === OrderGroupSplitMode.EQUAL
        ? this.buildEqualParts(totalCents, dto.parts)
        : this.buildGuestParts(group.orders, totalCents);

    if (parts.length === 0) {
      throw new BadRequestException('No hay partes para dividir el grupo');
    }

    const sum = parts.reduce((acc, part) => acc + toCents(part.amount), 0);

    if (sum !== totalCents) {
      throw new BadRequestException(
        `Las partes deben sumar ${fromCents(totalCents).toFixed(2)}; suman ${fromCents(sum).toFixed(2)}`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.orderGroupSplit.updateMany({
        where: { groupId, status: { not: SplitStatus.CANCELLED } },
        data: { status: SplitStatus.CANCELLED },
      });

      await tx.orderSplit.updateMany({
        where: {
          orderId: { in: group.orders.map((order) => order.id) },
          status: { not: SplitStatus.CANCELLED },
        },
        data: { status: SplitStatus.CANCELLED },
      });

      await tx.orderGroupSplit.createMany({
        data: parts.map((part, index) => ({
          groupId,
          orderId: part.orderId ?? null,
          guestId: part.guestId ?? null,
          label: part.label,
          mode: dto.mode,
          expectedAmount: part.amount,
          sortOrder: index,
          status: SplitStatus.OPEN,
        })),
      });
    });

    return this.list(organizationId, groupId);
  }

  async cancel(organizationId: string | null, groupId: string) {
    await this.assertGroup(organizationId, groupId);

    const splits = await this.prisma.orderGroupSplit.findMany({
      where: { groupId, status: { not: SplitStatus.CANCELLED } },
      select: {
        id: true,
        batches: {
          where: {
            status: { in: [PaymentStatus.PENDING, PaymentStatus.CONFIRMED] },
          },
          select: { id: true },
        },
      },
    });

    if (splits.some((split) => split.batches.length > 0)) {
      throw new BadRequestException(
        'La división ya tiene pagos. Termínala antes de cancelarla.',
      );
    }

    await this.prisma.orderGroupSplit.updateMany({
      where: { groupId, status: { not: SplitStatus.CANCELLED } },
      data: { status: SplitStatus.CANCELLED },
    });

    return { ok: true };
  }

  /** Valida que un pago de una parte no exceda lo que le falta. */
  async assertPaymentFits(
    groupId: string,
    splitId: string,
    amount: Prisma.Decimal,
  ) {
    const split = await this.prisma.orderGroupSplit.findFirst({
      where: { id: splitId, groupId, status: { not: SplitStatus.CANCELLED } },
      include: {
        batches: {
          where: {
            status: { in: [PaymentStatus.PENDING, PaymentStatus.CONFIRMED] },
          },
          select: { amount: true },
        },
      },
    });

    if (!split) throw new NotFoundException('Parte del grupo no encontrada');

    const used = split.batches.reduce(
      (sum, batch) => sum + toCents(batch.amount),
      0,
    );
    const remaining = toCents(split.expectedAmount) - used;

    if (toCents(amount) > remaining) {
      throw new BadRequestException(
        `El importe supera lo que falta de esta parte (${fromCents(remaining).toFixed(2)})`,
      );
    }

    return split;
  }

  /** Recalcula si una parte ya quedó pagada. */
  async recomputeStatus(splitId: string | null) {
    if (!splitId) return;

    const split = await this.prisma.orderGroupSplit.findUnique({
      where: { id: splitId },
      include: {
        batches: {
          where: { status: PaymentStatus.CONFIRMED },
          select: { amount: true },
        },
      },
    });

    if (!split || split.status === SplitStatus.CANCELLED) return;

    const paid = split.batches.reduce(
      (sum, batch) => sum + toCents(batch.amount),
      0,
    );
    const status =
      paid + 0.004 >= toCents(split.expectedAmount)
        ? SplitStatus.PAID
        : SplitStatus.OPEN;

    await this.prisma.orderGroupSplit.updateMany({
      where: { id: splitId, status: { not: SplitStatus.CANCELLED } },
      data: { status },
    });
  }

  private buildEqualParts(totalCents: number, parts?: number) {
    if (!parts || parts < 2 || parts > 20) {
      throw new BadRequestException('Indica entre 2 y 20 partes');
    }

    const base = Math.floor(totalCents / parts);
    const remainder = totalCents - base * parts;

    return Array.from({ length: parts }, (_, index) => ({
      label: `Parte ${index + 1} de ${parts}`,
      amount: fromCents(base + (index === 0 ? remainder : 0)),
    }));
  }

  private buildGuestParts(
    orders: Array<{
      id: string;
      tableNumber: string | null;
      total: Prisma.Decimal;
      guests: Array<{ id: string; name: string }>;
      rounds: Array<{
        items: Array<{ guestId: string | null; subtotal: Prisma.Decimal }>;
      }>;
    }>,
    totalCents: number,
  ) {
    const parts: Array<{
      label: string;
      guestId?: string;
      orderId: string;
      amount: Prisma.Decimal;
    }> = [];

    for (const order of orders) {
      const tableLabel = order.tableNumber
        ? `Mesa ${order.tableNumber}`
        : 'Cuenta';

      if (order.guests.length === 0) {
        parts.push({
          label: tableLabel,
          orderId: order.id,
          amount: order.total,
        });
        continue;
      }

      const orderCents = toCents(order.total);
      const centsByGuest = new Map<string, number>();
      let generalCents = orderCents;

      for (const round of order.rounds) {
        for (const item of round.items) {
          if (!item.guestId) continue;

          const cents = toCents(item.subtotal);
          centsByGuest.set(
            item.guestId,
            (centsByGuest.get(item.guestId) ?? 0) + cents,
          );
          generalCents -= cents;
        }
      }

      if (generalCents < 0) {
        throw new BadRequestException(
          `Los artículos asignados a clientes superan el total de ${tableLabel}`,
        );
      }

      const base = Math.floor(generalCents / order.guests.length);
      const remainder = generalCents - base * order.guests.length;

      order.guests.forEach((guest, index) => {
        const cents =
          (centsByGuest.get(guest.id) ?? 0) +
          base +
          (index === 0 ? remainder : 0);

        if (cents <= 0) return;

        parts.push({
          label: `${tableLabel} · ${
            guest.name.trim() || `Cliente ${index + 1}`
          }`,
          guestId: guest.id,
          orderId: order.id,
          amount: fromCents(cents),
        });
      });
    }

    const sum = parts.reduce((acc, part) => acc + toCents(part.amount), 0);

    if (sum !== totalCents) {
      throw new BadRequestException(
        'No se pudo repartir el total del grupo entre los clientes',
      );
    }

    return parts;
  }

  private async assertGroup(
    organizationId: string | null,
    groupId: string,
  ) {
    const group = await this.prisma.orderGroup.findFirst({
      where: { id: groupId, organizationId: organizationId ?? undefined },
      select: { id: true },
    });

    if (!group) throw new NotFoundException('Grupo de mesas no encontrado');
    return group;
  }
}
