import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  OrderGroupStatus,
  OrderStatus,
  PaymentStatus,
  Prisma,
  SplitStatus,
} from '@prisma/client';
import type { JwtUser } from '../auth/auth.service';

type GroupActor = Pick<JwtUser, 'sub' | 'organizationId'>;
import { PrismaService } from '../prisma/prisma.service';
import { OrdersEventsService } from './orders.events';

type GroupOrderRow = Prisma.OrderGetPayload<{
  include: {
    tables: { include: { table: { select: { id: true; number: true } } } };
    guests: { select: { id: true } };
    rounds: { select: { id: true; status: true } };
    splits: {
      include: {
        payments: { select: { amount: true; status: true } };
      };
    };
    payments: {
      select: {
        id: true;
        amount: true;
        status: true;
        method: true;
        splitId: true;
      };
    };
  };
}>;

type GroupRow = Prisma.OrderGroupGetPayload<{
  include: {
    tables: {
      include: {
        table: {
          select: {
            id: true;
            number: true;
            seats: true;
            sortOrder: true;
            zone: { select: { id: true; name: true } };
          };
        };
      };
    };
    orders: {
      include: {
        tables: { include: { table: { select: { id: true; number: true } } } };
        guests: { select: { id: true } };
        rounds: { select: { id: true; status: true } };
        splits: {
          include: {
            payments: { select: { amount: true; status: true } };
          };
        };
        payments: {
          select: {
            id: true;
            amount: true;
            status: true;
            method: true;
            splitId: true;
          };
        };
      };
    };
  };
}>;

@Injectable()
export class OrderGroupsService implements OnModuleInit, OnModuleDestroy {
  private purgeTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: OrdersEventsService,
  ) {}

  onModuleInit() {
    this.purgeTimer = setInterval(() => {
      void this.purgeStaleGroups().catch(() => undefined);
    }, 60_000);

    this.purgeTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.purgeTimer) clearInterval(this.purgeTimer);
  }

  /** Une mesas. Crea el grupo si ninguna de ellas ya pertenece a uno. */
  async join(
    user: GroupActor,
    branchId: string | null,
    tableIds: string[],
    orderId?: string,
  ) {
    const organizationId = this.requireOrganization(user);
    const scopedBranchId = await this.resolveBranch(organizationId, branchId);
    const uniqueTableIds = [...new Set(tableIds)];

    if (uniqueTableIds.length === 0) {
      throw new BadRequestException('Selecciona al menos una mesa');
    }

    const tables = await this.loadTables(
      organizationId,
      scopedBranchId,
      uniqueTableIds,
    );

    const anchor = orderId
      ? await this.prisma.order.findFirst({
          where: { id: orderId, organizationId },
          include: { tables: true },
        })
      : null;

    if (orderId && !anchor) {
      throw new NotFoundException('Cuenta no encontrada');
    }

    if (anchor && anchor.status !== OrderStatus.OPEN) {
      throw new BadRequestException('Solo se pueden juntar cuentas abiertas');
    }

    const allTableIds = new Set(uniqueTableIds);

    for (const row of anchor?.tables ?? []) {
      allTableIds.add(row.tableId);
    }

    if (anchor) {
      const missing = [...allTableIds].filter(
        (id) => !tables.some((table) => table.id === id),
      );

      if (missing.length > 0) {
        const extra = await this.loadTables(
          organizationId,
          scopedBranchId,
          missing,
        );
        tables.push(...extra);
      }
    }

    const openOrders = await this.loadOpenOrders(
      organizationId,
      scopedBranchId,
      [...allTableIds],
    );

    if (anchor && !openOrders.some((order) => order.id === anchor.id)) {
      openOrders.push(anchor);
    }

    const groupIds = new Set<string>();

    for (const order of openOrders) {
      if (order.groupId) groupIds.add(order.groupId);
    }

    const memberships = await this.prisma.orderGroupTable.findMany({
      where: {
        tableId: { in: [...allTableIds] },
        leftAt: null,
        group: {
          organizationId,
          branchId: scopedBranchId,
          status: OrderGroupStatus.OPEN,
        },
      },
      select: { groupId: true },
    });

    for (const membership of memberships) {
      groupIds.add(membership.groupId);
    }

    if (groupIds.size > 1) {
      throw new ConflictException(
        'Las mesas seleccionadas ya pertenecen a grupos distintos',
      );
    }

    let groupId = [...groupIds][0] ?? null;

    if (!groupId) {
      if (allTableIds.size < 2) {
        // Una sola mesa no necesita grupo; la cuenta queda independiente.
        return null;
      }

      const created = await this.prisma.orderGroup.create({
        data: {
          organizationId,
          branchId: scopedBranchId,
          label: null,
          createdById: user.sub,
        },
        select: { id: true },
      });

      groupId = created.id;
    }

    await this.attachTables(
      groupId,
      [...allTableIds],
      openOrders,
      organizationId,
    );

    this.publishGroup(groupId, organizationId, scopedBranchId, openOrders);

    return this.get(user, groupId);
  }

  /** Agrega mesas a un grupo existente. */
  async addTables(
    user: GroupActor,
    groupId: string,
    branchId: string | null,
    tableIds: string[],
  ) {
    const organizationId = this.requireOrganization(user);
    const scopedBranchId = await this.resolveBranch(organizationId, branchId);
    const group = await this.findOpenGroup(organizationId, groupId);

    if (group.branchId !== scopedBranchId) {
      throw new BadRequestException('El grupo pertenece a otra sucursal');
    }

    const uniqueTableIds = [...new Set(tableIds)];

    if (uniqueTableIds.length === 0) {
      throw new BadRequestException('Selecciona al menos una mesa');
    }

    await this.loadTables(organizationId, scopedBranchId, uniqueTableIds);

    const openOrders = await this.loadOpenOrders(
      organizationId,
      scopedBranchId,
      uniqueTableIds,
    );

    for (const order of openOrders) {
      if (order.groupId && order.groupId !== groupId) {
        throw new ConflictException(
          'Una de las mesas ya está unida a otro grupo',
        );
      }
    }

    const foreignMemberships = await this.prisma.orderGroupTable.findMany({
      where: {
        tableId: { in: uniqueTableIds },
        leftAt: null,
        groupId: { not: groupId },
        group: {
          organizationId,
          branchId: scopedBranchId,
          status: OrderGroupStatus.OPEN,
        },
      },
      select: { id: true },
    });

    if (foreignMemberships.length > 0) {
      throw new ConflictException(
        'Una de las mesas ya está unida a otro grupo',
      );
    }

    await this.attachTables(
      groupId,
      uniqueTableIds,
      openOrders,
      organizationId,
    );

    this.publishGroup(
      groupId,
      organizationId,
      scopedBranchId,
      openOrders,
    );

    return this.get(user, groupId);
  }

  /** Saca una mesa del grupo sin tocar sus artículos. */
  async removeTable(user: GroupActor, groupId: string, tableId: string) {
    const organizationId = this.requireOrganization(user);
    const group = await this.prisma.orderGroup.findFirst({
      where: { id: groupId, organizationId },
      include: { tables: { where: { leftAt: null } } },
    });

    if (!group) throw new NotFoundException('Grupo no encontrado');

    if (group.status !== OrderGroupStatus.OPEN) {
      throw new BadRequestException('El grupo ya está cerrado');
    }

    const membership = group.tables.find((row) => row.tableId === tableId);

    if (!membership) {
      throw new NotFoundException('La mesa no pertenece al grupo');
    }

    const order = await this.prisma.order.findFirst({
      where: {
        organizationId,
        groupId,
        status: { in: [OrderStatus.OPEN, OrderStatus.CLOSED] },
        tables: { some: { tableId } },
      },
      include: {
        _count: {
          select: {
            rounds: true,
            payments: true,
          },
        },
      },
    });

    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.orderGroupTable.update({
        where: { id: membership.id },
        data: { leftAt: now },
      });

      if (order) {
        const isEmpty =
          order._count.rounds === 0 && order._count.payments === 0;

        if (isEmpty && order.status === OrderStatus.OPEN) {
          await tx.orderTable.deleteMany({ where: { orderId: order.id } });
          await tx.order.update({
            where: { id: order.id },
            data: { status: OrderStatus.CANCELLED, groupId: null },
          });
        } else {
          await tx.order.update({
            where: { id: order.id },
            data: { groupId: null },
          });
        }
      }

      const remaining = await tx.orderGroupTable.count({
        where: { groupId, leftAt: null },
      });

      if (remaining < 2) {
        await this.closeGroupInTransaction(tx, groupId, now);
      }
    });

    this.events.publish({
      type: 'ORDER_UPDATED',
      organizationId,
      branchId: group.branchId,
      orderId: order?.id ?? groupId,
    });

    const updated = await this.prisma.orderGroup.findUnique({
      where: { id: groupId },
      select: { status: true },
    });

    if (updated?.status !== OrderGroupStatus.OPEN) {
      return { id: groupId, status: updated?.status ?? 'CLOSED', closed: true };
    }

    return this.get(user, groupId);
  }

  /** Detalle del grupo con mesas, cuentas y saldos. */
  async get(user: GroupActor, groupId: string) {
    const organizationId = this.requireOrganization(user);
    const group = await this.prisma.orderGroup.findFirst({
      where: { id: groupId, organizationId },
      include: this.groupInclude(),
    });

    if (!group) throw new NotFoundException('Grupo no encontrado');

    return this.serializeGroup(group);
  }

  /** Resumen para el diálogo de cobro. */
  async chargeSummary(user: GroupActor, groupId: string) {
    return this.get(user, groupId);
  }

  /** Grupos abiertos de la sucursal. */
  async listOpen(user: GroupActor, branchId: string | null) {
    const organizationId = this.requireOrganization(user);
    const scopedBranchId = await this.resolveBranch(organizationId, branchId);

    const groups = await this.prisma.orderGroup.findMany({
      where: {
        organizationId,
        branchId: scopedBranchId,
        status: OrderGroupStatus.OPEN,
      },
      orderBy: { createdAt: 'asc' },
      include: this.groupInclude(),
    });

    return groups.map((group) => this.serializeGroup(group));
  }

  /**
   * Si la cuenta era la última abierta de su grupo, cierra el grupo y libera
   * las mesas que ya no tienen una cuenta pendiente.
   */
  async closeIfSettled(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, groupId: true, status: true },
    });

    if (!order?.groupId || order.status === OrderStatus.OPEN) return false;

    const openOrders = await this.prisma.order.count({
      where: { groupId: order.groupId, status: OrderStatus.OPEN },
    });

    if (openOrders > 0) return false;

    const group = await this.prisma.orderGroup.findUnique({
      where: { id: order.groupId },
      select: { id: true, branchId: true, organizationId: true },
    });

    if (!group) return false;

    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await this.closeGroupInTransaction(tx, group.id, now);
    });

    this.events.publish({
      type: 'ORDER_UPDATED',
      organizationId: group.organizationId,
      branchId: group.branchId,
      orderId,
    });

    return true;
  }

  /**
   * Versión transaccional: se usa cuando la cuenta se cierra dentro de la
   * misma transacción de pagos o cocina.
   */
  async closeIfSettledInTransaction(
    tx: Prisma.TransactionClient,
    orderId: string,
  ) {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { id: true, groupId: true, status: true },
    });

    if (!order?.groupId || order.status === OrderStatus.OPEN) return false;

    const openOrders = await tx.order.count({
      where: { groupId: order.groupId, status: OrderStatus.OPEN },
    });

    if (openOrders > 0) return false;

    await this.closeGroupInTransaction(tx, order.groupId, new Date());

    return true;
  }

  /** Cierra grupos vacíos que quedaron de una comanda abandonada. */
  async closeStaleEmptyGroups(organizationId: string, branchId: string) {
    const cutoff = new Date(Date.now() - 15 * 60 * 1000);
    const groups = await this.prisma.orderGroup.findMany({
      where: {
        organizationId,
        branchId,
        status: OrderGroupStatus.OPEN,
        createdAt: { lt: cutoff },
        orders: { none: { status: OrderStatus.OPEN } },
      },
      select: { id: true },
      take: 50,
    });

    for (const group of groups) {
      await this.prisma.$transaction(async (tx) => {
        const openOrders = await tx.order.count({
          where: { groupId: group.id, status: OrderStatus.OPEN },
        });

        if (openOrders === 0) {
          await this.closeGroupInTransaction(tx, group.id, new Date());
        }
      });
    }
  }

  /**
   * Barrido global de grupos abandonados. Un grupo recién creado desde una
   * comanda nueva no tiene cuentas; si nadie lo usa en 15 minutos, se libera.
   */
  private async purgeStaleGroups() {
    const cutoff = new Date(Date.now() - 15 * 60 * 1000);
    const groups = await this.prisma.orderGroup.findMany({
      where: {
        status: OrderGroupStatus.OPEN,
        createdAt: { lt: cutoff },
        orders: { none: { status: OrderStatus.OPEN } },
      },
      select: { id: true },
      take: 50,
    });

    for (const group of groups) {
      await this.prisma.$transaction(async (tx) => {
        const openOrders = await tx.order.count({
          where: { groupId: group.id, status: OrderStatus.OPEN },
        });

        if (openOrders === 0) {
          await this.closeGroupInTransaction(tx, group.id, new Date());
        }
      });
    }
  }

  private groupInclude() {
    return {
      tables: {
        where: { leftAt: null },
        include: {
          table: {
            select: {
              id: true,
              number: true,
              seats: true,
              sortOrder: true,
              zone: { select: { id: true, name: true } },
            },
          },
        },
      },
      orders: {
        orderBy: { createdAt: 'asc' },
        include: {
          tables: {
            include: { table: { select: { id: true, number: true } } },
          },
          guests: { select: { id: true } },
          rounds: { select: { id: true, status: true } },
          splits: {
            where: { status: { not: SplitStatus.CANCELLED } },
            orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
            include: {
              payments: { select: { amount: true, status: true } },
            },
          },
          payments: {
            select: {
              id: true,
              amount: true,
              status: true,
              method: true,
              splitId: true,
            },
          },
        },
      },
    } satisfies Prisma.OrderGroupInclude;
  }

  private serializeGroup(group: GroupRow) {
    const tableRows = [...group.tables].sort((left, right) => {
      const leftNumber = Number(left.table.number);
      const rightNumber = Number(right.table.number);

      if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) {
        return leftNumber - rightNumber;
      }

      return left.table.number.localeCompare(right.table.number);
    });

    const orders = group.orders.map((order) => {
      const paidTotal = order.payments
        .filter((payment) => payment.status === PaymentStatus.CONFIRMED)
        .reduce((sum, payment) => sum.plus(payment.amount), new Prisma.Decimal(0));

      const pendingTotal = order.payments
        .filter((payment) => payment.status === PaymentStatus.PENDING)
        .reduce((sum, payment) => sum.plus(payment.amount), new Prisma.Decimal(0));

      const balance = Prisma.Decimal.max(
        order.total.minus(paidTotal),
        new Prisma.Decimal(0),
      );

      return {
        id: order.id,
        tableNumber: order.tableNumber,
        ticketNumber: order.ticketNumber,
        status: order.status,
        partySize: order.partySize,
        channel: order.channel,
        customerName: order.customerName,
        total: order.total,
        paidTotal: paidTotal.toDecimalPlaces(2),
        pendingTotal: pendingTotal.toDecimalPlaces(2),
        balance: balance.toDecimalPlaces(2),
        guests: order.guests.length,
        rounds: order.rounds.length,
        tables: order.tables.map((row) => ({
          id: row.table.id,
          number: row.table.number,
        })),
        splits: order.splits.map((split) => {
          const paid = split.payments
            .filter((payment) => payment.status === PaymentStatus.CONFIRMED)
            .reduce(
              (sum, payment) => sum.plus(payment.amount),
              new Prisma.Decimal(0),
            );
          const pending = split.payments
            .filter((payment) => payment.status === PaymentStatus.PENDING)
            .reduce(
              (sum, payment) => sum.plus(payment.amount),
              new Prisma.Decimal(0),
            );

          return {
            id: split.id,
            label: split.label,
            mode: split.mode,
            guestId: split.guestId,
            expectedAmount: split.expectedAmount,
            paidAmount: paid.toDecimalPlaces(2),
            pendingAmount: pending.toDecimalPlaces(2),
            remainingAmount: Prisma.Decimal.max(
              split.expectedAmount.minus(paid),
              new Prisma.Decimal(0),
            ).toDecimalPlaces(2),
            sortOrder: split.sortOrder,
          };
        }),
      };
    });

    const totals = orders.reduce(
      (acc, order) => ({
        total: acc.total.plus(order.total),
        paid: acc.paid.plus(order.paidTotal),
        pending: acc.pending.plus(order.pendingTotal),
        balance: acc.balance.plus(order.balance),
      }),
      {
        total: new Prisma.Decimal(0),
        paid: new Prisma.Decimal(0),
        pending: new Prisma.Decimal(0),
        balance: new Prisma.Decimal(0),
      },
    );

    const orderByTable = new Map<string, GroupOrderRow>();

    for (const order of group.orders) {
      for (const row of order.tables) {
        orderByTable.set(row.table.id, order);
      }
    }

    return {
      id: group.id,
      organizationId: group.organizationId,
      branchId: group.branchId,
      label: group.label ?? this.groupLabel(tableRows),
      status: group.status,
      createdAt: group.createdAt,
      closedAt: group.closedAt,
      tables: tableRows.map((row) => ({
        id: row.table.id,
        number: row.table.number,
        seats: row.table.seats,
        zoneId: row.table.zone?.id ?? null,
        zoneName: row.table.zone?.name ?? null,
        orderId: orderByTable.get(row.table.id)?.id ?? null,
      })),
      orders,
      totals: {
        total: totals.total.toDecimalPlaces(2),
        paid: totals.paid.toDecimalPlaces(2),
        pending: totals.pending.toDecimalPlaces(2),
        balance: totals.balance.toDecimalPlaces(2),
      },
    };
  }

  private groupLabel(tables: GroupRow['tables']) {
    const numbers = tables.map((row) => row.table.number);

    if (numbers.length === 0) return 'Grupo sin mesas';
    if (numbers.length === 1) return `Mesa ${numbers[0]}`;

    const last = numbers[numbers.length - 1];

    return `Mesas ${numbers.slice(0, -1).join(', ')} y ${last}`;
  }

  private async attachTables(
    groupId: string,
    tableIds: string[],
    openOrders: Array<{ id: string; groupId: string | null }>,
    organizationId: string,
  ) {
    try {
      await this.prisma.$transaction(async (tx) => {
        for (const tableId of tableIds) {
          await tx.orderGroupTable.upsert({
            where: { groupId_tableId: { groupId, tableId } },
            update: { leftAt: null },
            create: { groupId, tableId },
          });
        }

        const orderIds = openOrders.map((order) => order.id);

        if (orderIds.length > 0) {
          await tx.order.updateMany({
            where: {
              id: { in: orderIds },
              organizationId,
              OR: [{ groupId: null }, { groupId }],
            },
            data: { groupId },
          });
        }
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'Una de las mesas ya está unida a otro grupo',
        );
      }

      throw error;
    }
  }

  private async loadTables(
    organizationId: string,
    branchId: string,
    tableIds: string[],
  ) {
    const tables = await this.prisma.diningTable.findMany({
      where: {
        id: { in: tableIds },
        organizationId,
        branchId,
        isActive: true,
      },
      select: { id: true },
    });

    if (tables.length !== tableIds.length) {
      throw new BadRequestException(
        'Alguna mesa no existe, está inactiva o es de otra sucursal',
      );
    }

    return tables;
  }

  private loadOpenOrders(
    organizationId: string,
    branchId: string,
    tableIds: string[],
  ) {
    return this.prisma.order.findMany({
      where: {
        organizationId,
        branchId,
        status: OrderStatus.OPEN,
        tables: { some: { tableId: { in: tableIds } } },
      },
      select: { id: true, groupId: true, branchId: true },
    });
  }

  private async findOpenGroup(organizationId: string, groupId: string) {
    const group = await this.prisma.orderGroup.findFirst({
      where: { id: groupId, organizationId },
      select: { id: true, branchId: true, status: true },
    });

    if (!group) throw new NotFoundException('Grupo no encontrado');

    if (group.status !== OrderGroupStatus.OPEN) {
      throw new BadRequestException('El grupo ya está cerrado');
    }

    return group;
  }

  private async closeGroupInTransaction(
    tx: Prisma.TransactionClient,
    groupId: string,
    now: Date,
  ) {
    const updated = await tx.orderGroup.updateMany({
      where: { id: groupId, status: OrderGroupStatus.OPEN },
      data: { status: OrderGroupStatus.CLOSED, closedAt: now },
    });

    if (updated.count === 0) return;

    await tx.orderGroupTable.updateMany({
      where: { groupId, leftAt: null },
      data: { leftAt: now },
    });

    await tx.orderGroupSplit.updateMany({
      where: { groupId, status: { not: SplitStatus.CANCELLED } },
      data: { status: SplitStatus.CANCELLED },
    });

    await tx.order.updateMany({
      where: { groupId },
      data: { groupId: null },
    });
  }

  private publishGroup(
    groupId: string,
    organizationId: string,
    branchId: string,
    orders: Array<{ id: string }>,
  ) {
    for (const order of orders) {
      this.events.publish({
        type: 'ORDER_UPDATED',
        organizationId,
        branchId,
        orderId: order.id,
      });
    }

    this.events.publish({
      type: 'ORDER_UPDATED',
      organizationId,
      branchId,
      orderId: groupId,
    });
  }

  private requireOrganization(user: GroupActor) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    return user.organizationId;
  }

  private async resolveBranch(
    organizationId: string,
    branchId: string | null,
  ) {
    if (branchId) return branchId;

    const branch = await this.prisma.branch.findFirst({
      where: { organizationId, isActive: true },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });

    if (!branch) {
      throw new BadRequestException(
        'Selecciona una sucursal para juntar mesas',
      );
    }

    return branch.id;
  }
}
