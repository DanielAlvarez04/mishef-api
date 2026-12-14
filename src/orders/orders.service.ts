import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  InventoryMovementType,
  KitchenDeliveryPolicy,
  KitchenItemStatus,
  KitchenMode,
  KitchenTicketStatus,
  OptionEffectAction,
  OptionSelection,
  OrderChannel,
  OrderGroupStatus,
  OrderMergeStatus,
  OrderOrigin,
  OrderRoundStatus,
  OrderStatus,
  PaymentStatus,
  Prisma,
  PromotionType,
  Role,
  SplitMode,
  SplitStatus,
  UnitCode,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AnalyticsService } from '../analytics/analytics.service';
import { ANALYTICS_EVENTS } from '../analytics/analytics.events';
import { isNoPriceOptionGroup } from '../catalog/option-presets';
import {
  estimatePrepMinutes,
  prepPriority,
  type PrepPriority,
} from '../common/prep';
import { ACTIVE_ROUND_STATUSES } from '../common/order-rounds';
import { KitchenService } from '../kitchen/kitchen.service';
import { KitchenTicketingService } from '../kitchen/kitchen-ticketing.service';
import {
  AttachOrderCustomerDto,
  CancelOrderDto,
  CreateOrderDto,
  OrderGuestDto,
  RoundItemDto,
  RoundItemOptionDto,
  SendRoundDto,
  TransitionRoundDto,
} from './dto/orders.dto';
import { OrdersEventsService } from './orders.events';
import { OrderSplitsService } from './order-splits.service';
import { OrderGroupsService } from './order-groups.service';
import { TicketSequenceService } from '../tickets/ticket-sequence.service';
import { TransitionKitchenTicketDto } from '../kitchen/dto/kitchen-ticket.dto';
import type { JwtUser } from '../auth/auth.service';

/** Estados a los que puede pasar cada estado de ronda (plan.md §6.6). */
const ALLOWED_TRANSITIONS: Record<OrderRoundStatus, OrderRoundStatus[]> = {
  [OrderRoundStatus.PENDING]: [
    OrderRoundStatus.FIRED,
    OrderRoundStatus.PREPARING,
    OrderRoundStatus.CANCELLED,
  ],
  [OrderRoundStatus.HELD]: [
    OrderRoundStatus.FIRED,
    OrderRoundStatus.CANCELLED,
  ],
  [OrderRoundStatus.PENDING_PAYMENT]: [
    OrderRoundStatus.CANCELLED,
  ],
  [OrderRoundStatus.AWAITING_CONFIRMATION]: [
    OrderRoundStatus.PENDING,
    OrderRoundStatus.FIRED,
    OrderRoundStatus.CANCELLED,
  ],
  [OrderRoundStatus.FIRED]: [
    OrderRoundStatus.PREPARING,
    OrderRoundStatus.CANCELLED,
  ],
  [OrderRoundStatus.PREPARING]: [
    OrderRoundStatus.READY,
    OrderRoundStatus.CANCELLED,
  ],
  [OrderRoundStatus.READY]: [
    OrderRoundStatus.PICKED_UP,
    OrderRoundStatus.DELIVERED,
    OrderRoundStatus.CANCELLED,
  ],
  [OrderRoundStatus.PICKED_UP]: [
    OrderRoundStatus.DELIVERED,
    OrderRoundStatus.CANCELLED,
  ],
  [OrderRoundStatus.DELIVERED]: [],
  [OrderRoundStatus.CANCELLED]: [],
};

/** Transiciones de un ticket de estación. */
const TICKET_TRANSITIONS: Record<
  KitchenTicketStatus,
  KitchenTicketStatus[]
> = {
  [KitchenTicketStatus.PENDING]: [
    KitchenTicketStatus.PREPARING,
    KitchenTicketStatus.CANCELLED,
  ],
  [KitchenTicketStatus.PREPARING]: [
    KitchenTicketStatus.READY,
    KitchenTicketStatus.CANCELLED,
  ],
  [KitchenTicketStatus.READY]: [
    KitchenTicketStatus.PICKED_UP,
    KitchenTicketStatus.DELIVERED,
    KitchenTicketStatus.CANCELLED,
  ],
  [KitchenTicketStatus.PICKED_UP]: [
    KitchenTicketStatus.DELIVERED,
    KitchenTicketStatus.CANCELLED,
  ],
  [KitchenTicketStatus.DELIVERED]: [],
  [KitchenTicketStatus.CANCELLED]: [],
};

const kitchenTicketInclude: Prisma.KitchenTicketInclude = {
  station: {
    select: { id: true, name: true, code: true, color: true, slaMinutes: true },
  },
  assignedMembership: {
    select: { id: true, user: { select: { name: true, username: true } } },
  },
  items: {
    include: {
      orderItem: {
        include: {
          extras: true,
          options: true,
          exclusions: {
            include: {
              ingredient: {
                select: {
                  id: true,
                  name: true,
                  baseUnit: true,
                  displayUnit: true,
                },
              },
            },
          },
        },
      },
    },
  },
  orderRound: {
    select: {
      id: true,
      sentAt: true,
      createdAt: true,
      orderId: true,
      estimatedMinutes: true,
      prioritizedAt: true,
      order: {
        select: {
          id: true,
          tableNumber: true,
          channel: true,
          customerName: true,
          isTakeaway: true,
          branchId: true,
          status: true,
        },
      },
    },
  },
};

const roundInclude: Prisma.OrderRoundInclude = {
  items: {
    orderBy: { id: 'asc' },
    include: {
      extras: true,
      options: true,
      exclusions: {
        include: {
          ingredient: {
            select: {
              id: true,
              name: true,
              baseUnit: true,
              displayUnit: true,
            },
          },
        },
      },
    },
  },
  statusHistory: {
    orderBy: { changedAt: 'asc' },
    include: {
      changedBy: { select: { id: true, name: true, username: true } },
    },
  },
};

const orderInclude: Prisma.OrderInclude = {
  rounds: { orderBy: { createdAt: 'asc' }, include: roundInclude },
  guests: { orderBy: { sortOrder: 'asc' } },
  tables: {
    orderBy: { isPrimary: 'desc' },
    include: { table: true },
  },
  splits: {
    where: { status: { not: SplitStatus.CANCELLED } },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
  },
  group: {
    select: {
      id: true,
      label: true,
      status: true,
      tables: {
        where: { leftAt: null },
        select: {
          tableId: true,
          table: { select: { id: true, number: true } },
        },
      },
    },
  },
  user: { select: { id: true, name: true, username: true } },
  payments: {
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      method: true,
      amount: true,
      tipAmount: true,
      tipRecipientId: true,
      status: true,
      paidAt: true,
      confirmedAt: true,
      createdAt: true,
      user: { select: { id: true, name: true, username: true } },
      confirmedBy: { select: { id: true, name: true, username: true } },
      tipRecipient: { select: { id: true, name: true, username: true } },
    },
  },
};

const kitchenInclude: Prisma.OrderRoundInclude = {
  items: { include: { extras: true, options: true, exclusions: true } },
  order: {
    select: {
      id: true,
      tableNumber: true,
      isTakeaway: true,
      channel: true,
      customerName: true,
      customerPhone: true,
      deliveryAddress: true,
      status: true,
      total: true,
      createdAt: true,
      ticketNumber: true,
      tables: {
        select: { table: { select: { number: true } } },
      },
      branch: { select: { id: true, name: true } },
    },
  },
};

export interface OrderFilters {
  status?: OrderStatus;
  limit?: number;
  offset?: number;
}

export interface KitchenItemFilters {
  status?: KitchenItemStatus;
  stationId?: string;
  /** Solo artículos listos y liberados para entregar desde el POS. */
  deliveryOnly?: boolean;
  /** Incluye entregados recientes para el historial de la pestaña. */
  history?: boolean;
}

export interface ConsumptionWarning {
  ingredientId: string;
  name: string;
  stockAfter: string;
}

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: OrdersEventsService,
    private readonly analytics: AnalyticsService,
    private readonly kitchen: KitchenService,
    private readonly kitchenTicketing: KitchenTicketingService,
    private readonly splits: OrderSplitsService,
    private readonly groups: OrderGroupsService,
    private readonly tickets: TicketSequenceService,
  ) {}

  // --------------------------------------------------------------------------
  // Cuentas (pedidos)
  // --------------------------------------------------------------------------

  async create(
    organizationId: string | null,
    userId: string,
    dto: CreateOrderDto,
    branchId: string | null = null,
  ) {
    const idempotencyKey = dto.idempotencyKey?.trim() || null;

    if (idempotencyKey) {
      const existing = await this.prisma.order.findUnique({
        where: { idempotencyKey },
        include: orderInclude,
      });

      if (existing) {
        if (existing.organizationId !== organizationId) {
          throw new ConflictException('La clave de idempotencia ya está en uso');
        }

        return { ...existing, duplicated: true };
      }
    }

    // La sucursal es obligatoria para abrir una cuenta: de ella dependen el
    // consecutivo diario, la caja y los reportes. Si la petición no trae
    // sucursal, se resuelve la única activa del negocio.
    const scopedBranchId =
      branchId ?? (await this.resolveSingleBranch(organizationId));

    if (!scopedBranchId) {
      throw new BadRequestException(
        'Selecciona una sucursal para abrir la cuenta.',
      );
    }

    // Snapshot del modo de impuesto: cambiar la configuración del negocio no
    // altera las cuentas que ya están abiertas.
    const taxSettings = organizationId
      ? await this.prisma.organization.findUnique({
          where: { id: organizationId },
          select: { pricesIncludeTax: true },
        })
      : null;
    const pricesIncludeTax = taxSettings?.pricesIncludeTax ?? true;

    // Reconciliación offline: dos dispositivos pueden haber abierto una cuenta
    // para la misma mesa sin red. Al sincronizar, la ronda se une a la cuenta
    // que ya está abierta en el servidor en lugar de abrir una segunda.
    const requestedChannel =
      dto.channel ??
      (dto.isTakeaway ? OrderChannel.COUNTER : OrderChannel.DINE_IN);

    const requestedTable = dto.tableNumber?.trim();
    const requestedTableIds = [...new Set(dto.tableIds ?? [])];
    const requestedGroupId = dto.groupId?.trim() || null;

    if (requestedTableIds.length > 0 && !organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const requestedGroup = requestedGroupId
      ? await this.prisma.orderGroup.findFirst({
          where: {
            id: requestedGroupId,
            organizationId: organizationId ?? undefined,
            branchId: scopedBranchId,
          },
          include: {
            tables: { where: { leftAt: null }, select: { tableId: true } },
          },
        })
      : null;

    if (requestedGroupId && !requestedGroup) {
      throw new NotFoundException('Grupo de mesas no encontrado');
    }

    if (requestedGroup && requestedGroup.status !== OrderGroupStatus.OPEN) {
      throw new BadRequestException('El grupo de mesas ya está cerrado');
    }

    if (requestedGroupId && requestedTableIds.length !== 1) {
      throw new BadRequestException(
        'Abre la cuenta de una mesa del grupo a la vez',
      );
    }

    const requestedTables =
      requestedTableIds.length > 0
        ? await this.prisma.diningTable.findMany({
            where: {
              id: { in: requestedTableIds },
              organizationId: organizationId!,
              branchId: scopedBranchId,
              isActive: true,
            },
            orderBy: [{ sortOrder: 'asc' }, { number: 'asc' }],
          })
        : [];

    if (
      requestedTableIds.length > 0 &&
      requestedTables.length !== requestedTableIds.length
    ) {
      throw new BadRequestException(
        'Alguna mesa no existe, está inactiva o es de otra sucursal',
      );
    }

    if (
      requestedGroup &&
      requestedTables[0] &&
      !requestedGroup.tables.some(
        (row) => row.tableId === requestedTables[0].id,
      )
    ) {
      throw new BadRequestException('La mesa no pertenece al grupo');
    }

    if (requestedTables.length > 0) {
      if (requestedChannel !== OrderChannel.DINE_IN) {
        throw new BadRequestException(
          'Solo las cuentas de mesa pueden ocupar mesas',
        );
      }

      // Con grupo, las demás mesas ya están ocupadas por el grupo y solo se
      // valida la mesa de esta cuenta. Sin grupo, todas deben estar libres.
      const tablesToCheck = requestedGroupId
        ? [requestedTables[0].id]
        : requestedTables.map((table) => table.id);

      const occupied = await this.prisma.orderTable.findFirst({
        where: {
          tableId: { in: tablesToCheck },
          order: {
            organizationId,
            branchId: scopedBranchId,
            status: OrderStatus.OPEN,
          },
        },
        select: { orderId: true },
      });

      if (occupied) {
        throw new ConflictException(
          'Una de las mesas seleccionadas ya tiene una cuenta abierta',
        );
      }
    }

    if (
      dto.reuseOpenTable &&
      requestedChannel === OrderChannel.DINE_IN &&
      requestedTable
    ) {
      const openOrder = await this.prisma.order.findFirst({
        where: {
          organizationId,
          branchId: scopedBranchId,
          status: OrderStatus.OPEN,
          channel: OrderChannel.DINE_IN,
          tableNumber: requestedTable,
        },
        include: orderInclude,
        orderBy: { createdAt: 'asc' },
      });

      if (openOrder) {
        return { ...openOrder, reconciled: true };
      }
    }

    const actor = await this.prisma.membership.findFirst({
      where: {
        userId,
        ...(organizationId ? { organizationId } : {}),
      },
      select: {
        username: true,
        user: { select: { name: true } },
      },
    });
    const servedByName =
      actor?.user.name?.trim() || actor?.username?.trim() || null;

    const createdRow = await this.prisma.$transaction(async (tx) => {
      const channel =
        dto.channel ??
        (dto.isTakeaway ? OrderChannel.COUNTER : OrderChannel.DINE_IN);

      if (channel === OrderChannel.DELIVERY && !dto.deliveryAddress?.trim()) {
        throw new BadRequestException(
          'La dirección es obligatoria para un pedido a domicilio',
        );
      }

      if (
        channel === OrderChannel.DELIVERY &&
        !dto.customerPhone?.trim()
      ) {
        throw new BadRequestException(
          'El teléfono del cliente es obligatorio para domicilio',
        );
      }

      if (
        channel === OrderChannel.PHONE &&
        !dto.customerName?.trim()
      ) {
        throw new BadRequestException(
          'El nombre del cliente es obligatorio para Drive-Thru',
        );
      }

      const ticket = await this.tickets.next(scopedBranchId, new Date(), tx);
      const deliveryFee = new Prisma.Decimal(dto.deliveryFee ?? 0).toDecimalPlaces(
        2,
      );
      const guestInputs = (dto.guests ?? []).map((raw) => ({
        name: raw.name?.trim() ?? '',
        title: raw.title ?? null,
        sex: raw.sex ?? null,
        ageRange: raw.ageRange ?? null,
      }));
      const guestNames: string[] = [];

      for (const guest of guestInputs) {
        if (!guest.name) continue;

        if (
          guestNames.some(
            (entry) => entry.toLowerCase() === guest.name.toLowerCase(),
          )
        ) {
          throw new BadRequestException(
            `El cliente "${guest.name}" está repetido en la cuenta`,
          );
        }

        guestNames.push(guest.name);
      }

      const partySize = Math.min(
        20,
        Math.max(1, dto.partySize ?? guestInputs.length, guestInputs.length),
      );

      const order = await tx.order.create({
        data: {
          organizationId: organizationId ?? undefined,
          branchId: scopedBranchId,
          groupId: requestedGroupId ?? undefined,
          userId,
          channel,
          partySize,
          tableNumber:
            channel === OrderChannel.DINE_IN
              ? requestedTables[0]?.number ??
                dto.tableNumber?.trim() ??
                null
              : null,
          isTakeaway:
            dto.isTakeaway ??
            (channel === OrderChannel.COUNTER ||
              channel === OrderChannel.PHONE ||
              channel === OrderChannel.DELIVERY),
          customerName: dto.customerName?.trim() || null,
          customerPhone: dto.customerPhone?.trim() || null,
          deliveryAddress: dto.deliveryAddress?.trim() || null,
          deliveryFee,
          scheduledAt: dto.scheduledAt ? new Date(dto.scheduledAt) : null,
          ticketNumber: ticket.number,
          ticketUid: ticket.uid,
          servedByName,
          total: deliveryFee,
          subtotal: deliveryFee,
          pricesIncludeTax,
          idempotencyKey,
          ...(guestInputs.length > 0
            ? {
                guests: {
                  create: guestInputs.map((guest, index) => ({
                    name: guest.name,
                    title: guest.title,
                    sex: guest.sex,
                    ageRange: guest.ageRange,
                    sortOrder: index,
                  })),
                },
              }
            : {}),
        },
        select: { id: true, branchId: true },
      });

      if (requestedTables.length > 0) {
        // Cada cuenta tiene una sola mesa. Las demás mesas de un grupo se
        // registran en OrderGroupTable y no se mezclan con esta cuenta.
        const primaryTable = requestedTables[0];

        await tx.orderTable.create({
          data: {
            orderId: order.id,
            tableId: primaryTable.id,
            isPrimary: true,
          },
        });
      }

      return order;
    });

    if (!requestedGroupId && requestedTableIds.length > 1 && organizationId) {
      // Compatibilidad con clientes anteriores: varias mesas al abrir la
      // cuenta ahora se interpretan como un grupo, no como una cuenta con
      // varias mesas.
      await this.groups.join(
        { sub: userId, organizationId },
        scopedBranchId,
        requestedTableIds,
        createdRow.id,
      );
    }

    const created = await this.prisma.order.findUniqueOrThrow({
      where: { id: createdRow.id },
      include: orderInclude,
    });

    this.events.publish({
      type: 'ORDER_CREATED',
      organizationId,
      branchId: created.branchId,
      orderId: created.id,
    });

    return this.withBalance(created);
  }

  list(
    organizationId: string | null,
    filters: OrderFilters = {},
    branchId: string | null = null,
  ) {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    const offset = Math.max(filters.offset ?? 0, 0);

    return this.prisma.order
      .findMany({
        where: {
          organizationId: organizationId ?? undefined,
          ...(branchId ? { branchId } : {}),
          ...(filters.status ? { status: filters.status } : {}),
          // Los pedidos públicos de pickup/domicilio no aparecen en el POS
          // hasta que Mercado Pago confirma el pago.
          NOT: {
            origin: OrderOrigin.CUSTOMER_WEB,
            rounds: {
              every: { status: OrderRoundStatus.PENDING_PAYMENT },
            },
          },
        },
        // `include` devuelve todos los escalares de Order (incluido
        // `updatedAt`) además de estas relaciones.
        include: {
          branch: { select: { id: true, name: true } },
          user: { select: { id: true, name: true, username: true } },
          guests: { orderBy: { sortOrder: 'asc' } },
          payments: {
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              method: true,
              amount: true,
              tipAmount: true,
              tipRecipientId: true,
              status: true,
              paidAt: true,
              confirmedAt: true,
              createdAt: true,
            },
          },
          rounds: {
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              status: true,
              sentAt: true,
              createdAt: true,
              _count: { select: { items: true } },
            },
          },
          tables: {
            orderBy: { isPrimary: 'desc' },
            include: { table: true },
          },
          splits: {
            where: { status: { not: SplitStatus.CANCELLED } },
            orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
          },
          group: {
            select: {
              id: true,
              label: true,
              status: true,
              tables: {
                where: { leftAt: null },
                select: {
                  tableId: true,
                  table: { select: { id: true, number: true } },
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      })
      .then((orders) => orders.map((order) => this.withBalance(order)));
  }

  /**
   * Cuentas cerradas en los últimos 5 minutos sin propina registrada.
   *
   * El POS las mantiene en «Cuentas pendientes» para que el mesero registre la
   * propina después de liberar la mesa. Si la cuenta ya tiene propina en un
   * pago confirmado, no aparece.
   */
  pendingTips(organizationId: string | null, branchId: string | null = null) {
    const cutoff = new Date(Date.now() - 5 * 60 * 1000);

    return this.prisma.order.findMany({
      where: {
        organizationId: organizationId ?? undefined,
        ...(branchId ? { branchId } : {}),
        status: OrderStatus.CLOSED,
        tipRegisteredAt: null,
        closedAt: { gte: cutoff },
        payments: {
          none: {
            status: PaymentStatus.CONFIRMED,
            tipAmount: { gt: 0 },
          },
        },
      },
      select: {
        id: true,
        tableNumber: true,
        partySize: true,
        isTakeaway: true,
        channel: true,
        customerName: true,
        ticketNumber: true,
        status: true,
        total: true,
        createdAt: true,
        closedAt: true,
        guests: { orderBy: { sortOrder: 'asc' } },
      },
      orderBy: { closedAt: 'asc' },
      take: 50,
    });
  }

  async get(organizationId: string | null, orderId: string) {    const order = await this.prisma.order.findFirst({
      where: { id: orderId, organizationId },
      include: orderInclude,
    });

    if (!order) {
      throw new NotFoundException('Pedido no encontrado');
    }

    return this.withBalance(order);
  }

  /** Detalle ligero para pintar la comanda sin historial, pagos ni relaciones. */
  async comandaDetail(organizationId: string | null, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, organizationId },
      select: {
        id: true,
        total: true,
        pricesIncludeTax: true,
        rounds: {
          where: { status: { not: OrderRoundStatus.CANCELLED } },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            status: true,
            sentAt: true,
            createdAt: true,
            items: {
              orderBy: { id: 'asc' },
              select: {
                id: true,
                itemId: true,
                itemVariantId: true,
                itemName: true,
                variantName: true,
                quantity: true,
                subtotal: true,
                taxAmount: true,
                notes: true,
                guestId: true,
                guestName: true,
                prepMinutes: true,
                kitchenStatus: true,
                kitchenStartedAt: true,
                kitchenReadyAt: true,
                kitchenHeldAt: true,
                kitchenReleasedAt: true,
                kitchenDeliveredAt: true,
                extras: {
                  select: { id: true, extraName: true, extraPrice: true },
                },
                options: {
                  select: {
                    itemOptionValueId: true,
                    groupName: true,
                    optionName: true,
                    priceDelta: true,
                  },
                },
                exclusions: {
                  select: { ingredient: { select: { name: true } } },
                },
              },
            },
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Pedido no encontrado');
    }

    return order;
  }

  /**
   * Cambia la mesa de una cuenta abierta sin grupo.
   *
   * Juntar mesas ya no se hace aquí: usa `POST /order-groups/join` para
   * agrupar mesas sin mezclar sus cuentas.
   */
  async setOrderTables(
    user: JwtUser,
    orderId: string,
    tableIds: string[],
  ) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const uniqueIds = [...new Set(tableIds)];

    if (uniqueIds.length !== 1) {
      throw new BadRequestException(
        'Una cuenta solo puede ocupar una mesa. Usa juntar mesas para agrupar.',
      );
    }

    const order = await this.prisma.order.findFirst({
      where: { id: orderId, organizationId: user.organizationId },
      include: { tables: true },
    });

    if (!order) throw new NotFoundException('Pedido no encontrado');
    if (order.status !== OrderStatus.OPEN) {
      throw new BadRequestException('La cuenta ya no está abierta');
    }
    if (order.channel !== OrderChannel.DINE_IN) {
      throw new BadRequestException('Solo las cuentas de mesa tienen mesas');
    }
    if (!order.branchId) {
      throw new BadRequestException('La cuenta no tiene sucursal');
    }
    if (order.groupId) {
      throw new BadRequestException(
        'Separa la mesa del grupo antes de cambiarla de mesa',
      );
    }

    const tables = await this.prisma.diningTable.findMany({
      where: {
        id: { in: uniqueIds },
        organizationId: user.organizationId,
        branchId: order.branchId,
        isActive: true,
      },
      orderBy: [{ sortOrder: 'asc' }, { number: 'asc' }],
    });

    if (tables.length !== uniqueIds.length) {
      throw new BadRequestException(
        'Alguna mesa no existe, está inactiva o es de otra sucursal',
      );
    }

    const occupied = await this.prisma.orderTable.findFirst({
      where: {
        tableId: { in: uniqueIds },
        orderId: { not: orderId },
        order: { status: OrderStatus.OPEN },
      },
      select: { orderId: true },
    });

    if (occupied) {
      throw new ConflictException(
        'Una de las mesas ya tiene otra cuenta abierta',
      );
    }

    const previous = order.tables.map((row) => row.tableId);
    const primary = tables[0];

    await this.prisma.$transaction(async (tx) => {
      await tx.orderTable.deleteMany({ where: { orderId } });
      await tx.orderTable.create({
        data: {
          orderId,
          tableId: primary.id,
          isPrimary: true,
        },
      });
      await tx.order.update({
        where: { id: orderId },
        data: { tableNumber: primary.number },
      });
      await tx.auditLog.create({
        data: {
          organizationId: user.organizationId,
          userId: user.sub,
          action: 'order.tables_updated',
          entity: 'Order',
          entityId: orderId,
          newValues: {
            from: previous,
            to: [primary.id],
          },
        },
      });
    });

    const updated = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: {
        id: true,
        tableNumber: true,
        partySize: true,
        status: true,
        updatedAt: true,
        tables: {
          orderBy: { isPrimary: 'desc' },
          include: { table: true },
        },
      },
    });

    this.events.publish({
      type: 'ORDER_UPDATED',
      organizationId: user.organizationId,
      branchId: order.branchId,
      orderId,
    });

    return updated;
  }

  /**
   * Une dos cuentas abiertas de mesa en una sola.
   *
   * Las rondas y clientes se mueven a la cuenta destino; la cuenta origen queda
   * cancelada como referencia. Se crean dos partes de cobro (las cuentas
   * originales) para que puedan pagarse por separado.
   */
  async mergeOrders(
    user: JwtUser,
    targetOrderId: string,
    sourceOrderId: string,
  ) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const organizationId = user.organizationId;

    if (targetOrderId === sourceOrderId) {
      throw new BadRequestException('No puedes juntar una cuenta consigo misma');
    }

    const [target, source] = await Promise.all([
      this.prisma.order.findFirst({
        where: { id: targetOrderId, organizationId },
        include: { tables: true },
      }),
      this.prisma.order.findFirst({
        where: { id: sourceOrderId, organizationId },
        include: {
          tables: true,
          rounds: { select: { id: true } },
          guests: { select: { id: true } },
        },
      }),
    ]);

    if (!target || !source) throw new NotFoundException('Cuenta no encontrada');

    for (const order of [target, source]) {
      if (order.status !== OrderStatus.OPEN) {
        throw new BadRequestException('Solo se pueden juntar cuentas abiertas');
      }
      if (order.channel !== OrderChannel.DINE_IN) {
        throw new BadRequestException('Solo se pueden juntar cuentas de mesa');
      }
    }

    if (target.branchId !== source.branchId) {
      throw new BadRequestException('Las cuentas son de sucursales distintas');
    }

    const payments = await this.prisma.payment.count({
      where: {
        orderId: { in: [targetOrderId, sourceOrderId] },
        status: { in: [PaymentStatus.PENDING, PaymentStatus.CONFIRMED] },
      },
    });

    if (payments > 0) {
      throw new BadRequestException(
        'Una de las cuentas ya tiene pagos; no se puede juntar',
      );
    }

    const targetTotal = target.total;
    const sourceTotal = source.total;
    const targetLabel = target.tableNumber
      ? `Mesa ${target.tableNumber}`
      : 'Cuenta principal';
    const sourceLabel = source.tableNumber
      ? `Mesa ${source.tableNumber}`
      : 'Cuenta secundaria';
    const sourceTableIds = source.tables.map((row) => row.tableId);
    const targetTableIds = target.tables.map((row) => row.tableId);
    const sourceRoundIds = source.rounds.map((round) => round.id);
    const sourceGuestIds = source.guests.map((guest) => guest.id);

    const merged = await this.prisma.$transaction(async (tx) => {
      await tx.orderRound.updateMany({
        where: { orderId: sourceOrderId },
        data: { orderId: targetOrderId },
      });
      await tx.orderGuest.updateMany({
        where: { orderId: sourceOrderId },
        data: { orderId: targetOrderId },
      });

      if (sourceTableIds.length > 0) {
        await tx.orderTable.deleteMany({ where: { orderId: sourceOrderId } });
        await tx.orderTable.createMany({
          data: sourceTableIds.map((tableId) => ({
            orderId: targetOrderId,
            tableId,
            isPrimary: false,
          })),
          skipDuplicates: true,
        });
      }

      // Una división sin pagos es solo una propuesta de reparto: al juntar
      // las cuentas se cancela y se crea una nueva división con las cuentas
      // originales. Si hubiera pagos, la comprobación anterior ya bloqueó.
      await tx.orderSplit.updateMany({
        where: {
          orderId: { in: [targetOrderId, sourceOrderId] },
          status: { not: SplitStatus.CANCELLED },
        },
        data: { status: SplitStatus.CANCELLED },
      });

      await this.recalculateTotals(tx, targetOrderId);
      await this.recalculateTotals(tx, sourceOrderId);

      await tx.order.update({
        where: { id: sourceOrderId },
        data: { status: OrderStatus.CANCELLED },
      });

      await tx.auditLog.create({
        data: {
          organizationId,
          userId: user.sub,
          action: 'order.merged',
          entity: 'Order',
          entityId: targetOrderId,
          newValues: { sourceOrderId, targetTotal: targetTotal.toFixed(2), sourceTotal: sourceTotal.toFixed(2) },
        },
      });

      const mergeRecord = await tx.orderMerge.create({
        data: {
          organizationId,
          branchId: target.branchId,
          targetOrderId,
          sourceOrderId,
          targetTotal,
          sourceTotal,
          targetTableIds,
          sourceTableIds,
          sourceRoundIds,
          sourceGuestIds,
          status: OrderMergeStatus.ACTIVE,
        },
        select: { id: true },
      });

      const mergedOrder = await tx.order.findUniqueOrThrow({
        where: { id: targetOrderId },
        select: { total: true },
      });

      return { total: mergedOrder.total, mergeId: mergeRecord.id };
    });

    const mergedTotal = Number(merged.total)

    if (mergedTotal > 0) {
      const targetAmount = Math.min(Number(targetTotal), mergedTotal)
      const sourceAmount = Math.max(0, mergedTotal - targetAmount)

      const createdSplits = await this.splits.create(
        organizationId,
        targetOrderId,
        {
          mode: SplitMode.CUSTOM,
          amounts: [
            { label: targetLabel, amount: targetAmount },
            { label: sourceLabel, amount: sourceAmount },
          ],
        },
        true,
      );

      // Se guarda la división del merge para poder cancelarla al separar.
      const mergeSplit = createdSplits.find(
        (split) => split.mode === SplitMode.CUSTOM && split.label === sourceLabel,
      );

      if (mergeSplit) {
        await this.prisma.orderMerge.update({
          where: { id: merged.mergeId },
          data: { splitId: mergeSplit.id },
        });
      }
    }

    this.events.publish({
      type: 'ORDER_UPDATED',
      organizationId,
      branchId: target.branchId,
      orderId: targetOrderId,
    });

    return this.get(organizationId, targetOrderId);
  }

  /**
   * Deshace la última unión de cuentas de una mesa.
   *
   * Devuelve las rondas, clientes y mesas de la cuenta origen a su propia
   * cuenta y la reabre. Las divisiones del merge eran una propuesta de
   * reparto, por eso se cancelan; si ya hay pagos, la separación se bloquea.
   */
  async unmergeOrders(user: JwtUser, targetOrderId: string) {
    const organizationId = user.organizationId;

    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const merge = await this.prisma.orderMerge.findFirst({
      where: {
        targetOrderId,
        organizationId,
        status: OrderMergeStatus.ACTIVE,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!merge) {
      throw new NotFoundException('Esta cuenta no tiene una unión por deshacer');
    }

    const [target, source] = await Promise.all([
      this.prisma.order.findFirst({
        where: { id: targetOrderId, organizationId },
        include: { tables: { include: { table: true } } },
      }),
      this.prisma.order.findFirst({
        where: { id: merge.sourceOrderId, organizationId },
        include: { tables: true },
      }),
    ]);

    if (!target || !source) throw new NotFoundException('Cuenta no encontrada');

    if (target.status !== OrderStatus.OPEN) {
      throw new BadRequestException('Solo se pueden separar cuentas abiertas');
    }

    if (source.status !== OrderStatus.CANCELLED) {
      throw new BadRequestException('La cuenta original ya no está disponible');
    }

    const payments = await this.prisma.payment.count({
      where: {
        orderId: { in: [targetOrderId, merge.sourceOrderId] },
        status: { in: [PaymentStatus.PENDING, PaymentStatus.CONFIRMED] },
      },
    });

    if (payments > 0) {
      throw new BadRequestException(
        'La cuenta ya tiene pagos; termina o anula los cobros antes de separarla',
      );
    }

    const rounds = await this.prisma.orderRound.findMany({
      where: { orderId: targetOrderId },
      select: {
        id: true,
        status: true,
        items: { select: { subtotal: true, guestId: true } },
      },
    });

    const existingRoundIds = new Set(rounds.map((round) => round.id));
    let sourceRoundIds = merge.sourceRoundIds.filter((id) =>
      existingRoundIds.has(id),
    );

    if (sourceRoundIds.length === 0 && Number(merge.sourceTotal) > 0) {
      // Merges anteriores al registro: se reconstruyen por importe. La suma
      // de los artículos de la cuenta origen quedó en `sourceTotal`.
      sourceRoundIds = this.pickRoundsByAmount(
        rounds.filter((round) => round.status !== OrderRoundStatus.CANCELLED),
        Number(merge.sourceTotal),
      );
    }

    if (sourceRoundIds.length === 0 && Number(merge.sourceTotal) > 0) {
      throw new BadRequestException(
        'No se pudo reconstruir la cuenta original de esta unión; separa los artículos manualmente',
      );
    }

    const movingRoundIds = new Set(sourceRoundIds);
    const movingGuestIds = new Set(merge.sourceGuestIds);

    for (const round of rounds) {
      if (!movingRoundIds.has(round.id)) continue;
      for (const item of round.items) {
        if (item.guestId) movingGuestIds.add(item.guestId);
      }
    }

    // Un cliente que todavía tiene artículos en la cuenta destino se queda.
    for (const round of rounds) {
      if (movingRoundIds.has(round.id)) continue;
      for (const item of round.items) {
        if (item.guestId) movingGuestIds.delete(item.guestId);
      }
    }

    const targetTableIds = target.tables.map((row) => row.tableId);
    let sourceTableIds = merge.sourceTableIds.filter((id) =>
      targetTableIds.includes(id),
    );

    if (sourceTableIds.length === 0 && source.tableNumber && target.branchId) {
      const table = await this.prisma.diningTable.findFirst({
        where: {
          branchId: target.branchId,
          number: source.tableNumber,
        },
        select: {
          id: true,
          orders: {
            select: { orderId: true, order: { select: { status: true } } },
          },
        },
      });

      if (table) {
        const attachedToTarget = targetTableIds.includes(table.id);
        const attachedElsewhere = table.orders.some(
          (row) =>
            row.orderId !== targetOrderId &&
            row.order.status === OrderStatus.OPEN,
        );

        if (attachedToTarget || !attachedElsewhere) {
          sourceTableIds = [table.id];
        }
      }
    }

    await this.prisma.$transaction(async (tx) => {
      if (sourceRoundIds.length > 0) {
        await tx.orderRound.updateMany({
          where: { id: { in: sourceRoundIds }, orderId: targetOrderId },
          data: { orderId: merge.sourceOrderId },
        });
      }

      if (movingGuestIds.size > 0) {
        await tx.orderGuest.updateMany({
          where: {
            id: { in: [...movingGuestIds] },
            orderId: targetOrderId,
          },
          data: { orderId: merge.sourceOrderId },
        });
      }

      if (sourceTableIds.length > 0) {
        await tx.orderTable.deleteMany({
          where: { orderId: targetOrderId, tableId: { in: sourceTableIds } },
        });
        await tx.orderTable.createMany({
          data: sourceTableIds.map((tableId, index) => ({
            orderId: merge.sourceOrderId,
            tableId,
            isPrimary: index === 0,
          })),
          skipDuplicates: true,
        });
      }

      await tx.orderSplit.updateMany({
        where: {
          orderId: { in: [targetOrderId, merge.sourceOrderId] },
          status: { not: SplitStatus.CANCELLED },
        },
        data: { status: SplitStatus.CANCELLED },
      });

      await tx.order.update({
        where: { id: merge.sourceOrderId },
        data: { status: OrderStatus.OPEN },
      });

      await this.recalculateTotals(tx, targetOrderId);
      await this.recalculateTotals(tx, merge.sourceOrderId);

      await tx.orderMerge.update({
        where: { id: merge.id },
        data: { status: OrderMergeStatus.UNDONE, undoneAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          organizationId,
          userId: user.sub,
          action: 'order.unmerged',
          entity: 'Order',
          entityId: targetOrderId,
          newValues: {
            sourceOrderId: merge.sourceOrderId,
            sourceTotal: merge.sourceTotal.toFixed(2),
            targetTotal: merge.targetTotal.toFixed(2),
            rounds: sourceRoundIds.length,
            tables: sourceTableIds.length,
          },
        },
      });
    });

    this.events.publish({
      type: 'ORDER_UPDATED',
      organizationId,
      branchId: target.branchId,
      orderId: targetOrderId,
    });
    this.events.publish({
      type: 'ORDER_UPDATED',
      organizationId,
      branchId: target.branchId,
      orderId: merge.sourceOrderId,
    });

    return this.get(organizationId, targetOrderId);
  }

  /**
   * Busca un conjunto de rondas cuya suma de artículos coincida con el importe
   * original. Solo se usa con merges anteriores a `OrderMerge`, que no
   * guardaron qué rondas se movieron.
   */
  private pickRoundsByAmount(
    rounds: Array<{
      id: string;
      items: Array<{ subtotal: Prisma.Decimal }>;
    }>,
    amount: number,
  ): string[] {
    const target = Math.round(amount * 100);

    if (target <= 0) return [];

    const candidates = rounds
      .map((round) => ({
        id: round.id,
        cents: round.items.reduce(
          (sum, item) => sum + Math.round(Number(item.subtotal) * 100),
          0,
        ),
      }))
      .filter((round) => round.cents > 0 && round.cents <= target);

    const seen = new Set<string>();
    let explored = 0;

    // Búsqueda con memo y tope de nodos: una unión antigua no debe poder
    // bloquear la API con una combinación de rondas muy grande.
    const search = (
      index: number,
      remaining: number,
      picked: string[],
    ): string[] | null => {
      if (remaining === 0) return picked;
      if (index >= candidates.length || remaining < 0) return null;
      if (explored++ > 50_000) return null;

      const key = `${index}:${remaining}`;
      if (seen.has(key)) return null;
      seen.add(key);

      const candidate = candidates[index];

      if (candidate.cents <= remaining) {
        const withCandidate = search(
          index + 1,
          remaining - candidate.cents,
          [...picked, candidate.id],
        );

        if (withCandidate) return withCandidate;
      }

      return search(index + 1, remaining, picked);
    };

    return search(0, target, []) ?? [];
  }

  /**
   * Resumen mínimo para el diálogo de cobro.
   *
   * Evita el detalle completo (historial, extras, opciones, exclusiones y
   * usuarios de pago): el repaso solo necesita nombres, cantidades e importes.
   */
  async chargeSummary(organizationId: string | null, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, organizationId },
      select: {
        id: true,
        tableNumber: true,
        partySize: true,
        channel: true,
        customerName: true,
        total: true,
        subtotal: true,
        taxTotal: true,
        pricesIncludeTax: true,
        deliveryFee: true,
        customer: {
          select: {
            id: true,
            name: true,
            loyaltyAccount: { select: { balanceCents: true } },
          },
        },
        guests: {
          orderBy: { sortOrder: 'asc' },
          select: {
            id: true,
            name: true,
            title: true,
            sex: true,
            ageRange: true,
            sortOrder: true,
          },
        },
        rounds: {
          where: { status: { not: OrderRoundStatus.CANCELLED } },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            items: {
              select: {
                id: true,
                itemName: true,
                variantName: true,
                quantity: true,
                subtotal: true,
                taxAmount: true,
                guestId: true,
                guestName: true,
                notes: true,
              },
            },
          },
        },
        payments: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            amount: true,
            tipAmount: true,
            status: true,
            method: true,
            splitId: true,
            provider: true,
            createdAt: true,
            confirmedAt: true,
          },
        },
        splits: {
          where: { status: { not: SplitStatus.CANCELLED } },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
          select: {
            id: true,
            label: true,
            mode: true,
            status: true,
            guestId: true,
            expectedAmount: true,
            sortOrder: true,
            guest: { select: { name: true } },
            payments: {
              where: {
                status: {
                  in: [PaymentStatus.PENDING, PaymentStatus.CONFIRMED],
                },
              },
              select: { amount: true, status: true },
            },
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Pedido no encontrado');
    }

    const paid = order.payments
      .filter((payment) => payment.status === PaymentStatus.CONFIRMED)
      .reduce(
        (sum, payment) => sum.plus(payment.amount),
        new Prisma.Decimal(0),
      );

    return {
      id: order.id,
      tableNumber: order.tableNumber,
      partySize: order.partySize,
      channel: order.channel,
      customerName: order.customerName,
      customer: order.customer
        ? {
            id: order.customer.id,
            name: order.customer.name,
            loyaltyAccount: order.customer.loyaltyAccount
              ? {
                  balanceCents:
                    order.customer.loyaltyAccount.balanceCents,
                }
              : null,
          }
        : null,
      total: order.total.toFixed(2),
      subtotal: order.subtotal.toFixed(2),
      taxTotal: order.taxTotal.toFixed(2),
      pricesIncludeTax: order.pricesIncludeTax,
      deliveryFee: order.deliveryFee.toFixed(2),
      paidTotal: paid.toFixed(2),
      balance: order.total.minus(paid).toFixed(2),
      payments: order.payments.map((payment) => ({
        id: payment.id,
        method: payment.method,
        amount: payment.amount.toFixed(2),
        tipAmount: payment.tipAmount.toFixed(2),
        status: payment.status,
        splitId: payment.splitId,
        provider: payment.provider,
        createdAt: payment.createdAt.toISOString(),
        confirmedAt: payment.confirmedAt?.toISOString() ?? null,
      })),
      guests: order.guests,
      rounds: order.rounds,
      splits: order.splits.map((split) => {
        const splitPaid = split.payments
          .filter((payment) => payment.status === PaymentStatus.CONFIRMED)
          .reduce(
            (sum, payment) => sum + Number(payment.amount),
            0,
          );
        const splitPending = split.payments
          .filter((payment) => payment.status === PaymentStatus.PENDING)
          .reduce(
            (sum, payment) => sum + Number(payment.amount),
            0,
          );
        const expected = Number(split.expectedAmount);

        return {
          id: split.id,
          label: split.label,
          mode: split.mode,
          status:
            splitPaid + 0.004 >= expected
              ? SplitStatus.PAID
              : split.status,
          guestId: split.guestId,
          guestName: split.guest?.name ?? null,
          expectedAmount: expected,
          paidAmount: Math.round(splitPaid * 100) / 100,
          pendingAmount: Math.round(splitPending * 100) / 100,
          remainingAmount:
            Math.max(0, Math.round((expected - splitPaid) * 100) / 100),
          sortOrder: split.sortOrder,
        };
      }),
    };
  }

  // --------------------------------------------------------------------------
  // Rondas (comandas)
  // --------------------------------------------------------------------------

  async sendRound(
    organizationId: string | null,
    userId: string,
    orderId: string,
    dto: SendRoundDto,
  ) {
    const order = await this.getOrderRow(organizationId, orderId);

    if (order.status !== OrderStatus.OPEN) {
      throw new BadRequestException('El pedido ya no está abierto');
    }

    const idempotencyKey = dto.idempotencyKey?.trim() || null;

    if (idempotencyKey) {
      const existing = await this.prisma.orderRound.findUnique({
        where: { idempotencyKey },
        include: roundInclude,
      });

      if (existing) {
        if (existing.orderId !== orderId) {
          throw new ConflictException('La clave de idempotencia ya está en uso');
        }

        return { ...existing, duplicated: true };
      }
    }

    // Datos que ya vienen con la cuenta: evita dos consultas por ronda.
    const organization = order.organization ?? {
      taxRate: new Prisma.Decimal(0),
    };
    const advanced = order.branch?.kitchenMode === KitchenMode.ADVANCED;
    const hold = advanced && dto.hold === true;
    const paymentPending = dto.paymentPending === true;

    if (paymentPending) {
      if (hold) {
        throw new BadRequestException(
          'Una ronda no puede estar retenida y pendiente de pago a la vez',
        );
      }

      if (order.channel !== OrderChannel.COUNTER) {
        throw new BadRequestException(
          'El pago antes de enviar solo aplica a mostrador',
        );
      }
    }

    let courseId: string | null = null;

    if (dto.courseId) {
      if (!advanced) {
        throw new BadRequestException(
          'Los cursos solo están disponibles en cocina Avanzada',
        );
      }

      if (!organizationId) {
        throw new BadRequestException('La sesión no tiene un negocio activo');
      }

      // La consulta del curso se hace en paralelo con los artículos.
    }

    const initialStatus = paymentPending
      ? OrderRoundStatus.PENDING_PAYMENT
      : hold
        ? OrderRoundStatus.HELD
        : advanced
          ? OrderRoundStatus.FIRED
          : OrderRoundStatus.PENDING;

    const needsGuests = dto.items.some((line) => line.guestId);
    const fallbackMinutesPromise = this.kitchen.fallbackMinutes(
      organizationId,
      order.branchId,
    );
    // `buildItems` puede fallar antes de esperar el respaldo; evita un
    // rechazo no manejado sin alterar el resultado que sí se espera.
    void fallbackMinutesPromise.catch(() => undefined);
    const [course, built, guestRows] = await Promise.all([
      dto.courseId
        ? this.prisma.kitchenCourse.findFirst({
            where: {
              id: dto.courseId,
              organizationId: organizationId ?? undefined,
              isActive: true,
            },
            select: { id: true },
          })
        : Promise.resolve(null),
      this.buildItems(
        organizationId,
        dto.items,
        organization.taxRate,
        order.pricesIncludeTax,
        fallbackMinutesPromise,
      ),
      needsGuests
        ? this.prisma.orderGuest.findMany({
            where: { orderId },
            select: { id: true, name: true },
          })
        : Promise.resolve([] as Array<{ id: string; name: string }>),
    ]);

    if (dto.courseId) {
      if (!course) throw new NotFoundException('Curso no encontrado');
      courseId = course.id;
    }

    const { items, selections, estimatedMinutes } = built;
    const guestById = new Map(guestRows.map((guest) => [guest.id, guest.name]));

    for (const line of dto.items) {
      if (line.guestId && !guestById.has(line.guestId)) {
        throw new BadRequestException(
          'El cliente indicado no pertenece a esta cuenta',
        );
      }
    }

    const itemsWithGuest = items.map((row) => ({
      ...row,
      guestName: row.guestId ? guestById.get(row.guestId) ?? null : null,
    }));

    // Snapshot del estimado: si mañana cambian los tiempos del catálogo, el
    // histórico de esta ronda no se reescribe.

    const created = await this.prisma.$transaction(async (tx) => {
      const round = await tx.orderRound.create({
        data: {
          orderId,
          status: initialStatus,
          courseId,
          heldAt: hold ? new Date() : null,
          firedAt: advanced && !hold && !paymentPending ? new Date() : null,
          sentAt: new Date(),
          sentById: userId,
          idempotencyKey,
          estimatedMinutes,
          items: { create: itemsWithGuest },
        },
        select: { id: true },
      });

      if (!hold && !paymentPending) {
        const roundItems = advanced
          ? await tx.orderItem.findMany({
              where: { orderRoundId: round.id },
              select: { id: true, itemId: true },
            })
          : [];

        await this.kitchenTicketing.createForRound(tx, {
          organizationId,
          branchId: order.branchId,
          roundId: round.id,
          items: roundItems,
          advanced,
        });
      }

      await tx.orderStatusHistory.create({
        data: {
          orderRoundId: round.id,
          previousStatus: null,
          newStatus: initialStatus,
          changedById: userId,
          reason: paymentPending
            ? 'Ronda pendiente de pago'
            : hold
              ? 'Ronda retenida para un curso'
              : 'Ronda enviada a cocina',
        },
      });

      await this.recalculateTotals(tx, orderId);

      // Si la cuenta ya estaba dividida, lo nuevo se cobra en una parte
      // adicional para no recalcular importes que el cliente ya pagó.
      const roundAmount = itemsWithGuest.reduce(
        (sum, item) => sum.plus(item.subtotal),
        new Prisma.Decimal(0),
      );
      await this.splits.addRoundShare(
        tx,
        orderId,
        round.id,
        `Adicional · Ronda ${round.id.slice(-4)}`,
        roundAmount,
      );

      return round;
    });

    const round = await this.prisma.orderRound.findUniqueOrThrow({
      where: { id: created.id },
      include: roundInclude,
    });

    this.events.publish({
      type: 'ROUND_CREATED',
      organizationId,
      branchId: order.branchId,
      orderId,
      roundId: round.id,
      status: round.status,
    });

    const orderLabel =
      order.channel === OrderChannel.DELIVERY
        ? 'Domicilio'
        : order.channel === OrderChannel.PHONE
          ? order.customerName?.trim() || 'Drive-Thru'
          : order.channel === OrderChannel.COUNTER
            ? 'Mostrador'
            : order.tableNumber
              ? `Mesa ${order.tableNumber}`
              : 'Pedido';

    void this.analytics.recordMany([
      {
        name: ANALYTICS_EVENTS.orderRoundSent,
        organizationId,
        branchId: order.branchId,
        userId,
        subjectType: 'order',
        subjectId: orderId,
        subjectName: orderLabel,
        orderId,
        amount: items.reduce(
          (sum, item) => sum.plus(item.subtotal),
          new Prisma.Decimal(0),
        ),
        metadata: {
          roundId: round.id,
          lines: items.length,
        } as Prisma.InputJsonValue,
      },
      ...items.map((item) => ({
        name: ANALYTICS_EVENTS.itemSold,
        organizationId,
        branchId: order.branchId,
        userId,
        subjectType: 'item',
        subjectId: item.itemId,
        subjectName: item.itemName,
        itemId: item.itemId,
        orderId,
        quantity: item.quantity,
        amount: item.subtotal,
        metadata: {
          roundId: round.id,
          variantName: item.variantName,
        } as Prisma.InputJsonValue,
      })),
      ...selections.map((selection) => ({
        name: ANALYTICS_EVENTS.optionGroupSelected,
        organizationId,
        branchId: order.branchId,
        userId,
        subjectType: 'optionGroup',
        subjectId: selection.groupId,
        subjectName: selection.groupName,
        itemId: selection.itemId,
        orderId,
        quantity: selection.quantity,
        metadata: {
          roundId: round.id,
          valueId: selection.valueId,
          valueName: selection.valueName,
          isDefault: selection.isDefault,
        } as Prisma.InputJsonValue,
      })),
      ...selections.map((selection) => ({
        name: ANALYTICS_EVENTS.optionValueSelected,
        organizationId,
        branchId: order.branchId,
        userId,
        subjectType: 'optionValue',
        subjectId: selection.valueId,
        subjectName: selection.valueName,
        itemId: selection.itemId,
        orderId,
        quantity: selection.quantity,
        metadata: {
          roundId: round.id,
          groupId: selection.groupId,
          groupName: selection.groupName,
          isDefault: selection.isDefault,
        } as Prisma.InputJsonValue,
      })),
    ]);

    return round;
  }

  /**
   * Libera una ronda de mostrador retenida por pago.
   *
   * Solo se envía a cocina cuando los pagos confirmados cubren el total de la
   * cuenta. Es idempotente: si la ronda ya fue liberada, la devuelve.
   */
  async releasePaymentRound(
    user: JwtUser,
    orderId: string,
    roundId: string,
  ) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const round = await this.prisma.orderRound.findFirst({
      where: {
        id: roundId,
        orderId,
        order: { organizationId: user.organizationId },
      },
      include: {
        order: {
          select: {
            id: true,
            status: true,
            total: true,
            branchId: true,
            channel: true,
          },
        },
        items: { select: { id: true, itemId: true } },
      },
    });

    if (!round) throw new NotFoundException('Ronda no encontrada');

    if (round.status !== OrderRoundStatus.PENDING_PAYMENT) {
      if (
        round.status === OrderRoundStatus.FIRED ||
        round.status === OrderRoundStatus.PENDING
      ) {
        return this.prisma.orderRound.findUniqueOrThrow({
          where: { id: roundId },
          include: roundInclude,
        });
      }

      throw new BadRequestException('La ronda no está pendiente de pago');
    }

    if (
      round.order.status !== OrderStatus.OPEN &&
      round.order.status !== OrderStatus.CLOSED
    ) {
      throw new BadRequestException('La cuenta ya no está abierta');
    }

    if (round.order.channel !== OrderChannel.COUNTER) {
      throw new BadRequestException(
        'El pago antes de enviar solo aplica a mostrador',
      );
    }

    const paid = await this.prisma.payment.aggregate({
      where: { orderId, status: PaymentStatus.CONFIRMED },
      _sum: { amount: true },
    });
    const paidTotal = paid._sum.amount ?? new Prisma.Decimal(0);

    if (paidTotal.lt(round.order.total)) {
      const missing = round.order.total.minus(paidTotal).toFixed(2);
      throw new BadRequestException(
        `Faltan ${missing} por cobrar antes de enviar a cocina`,
      );
    }

    const branch = round.order.branchId
      ? await this.prisma.branch.findUnique({
          where: { id: round.order.branchId },
          select: { kitchenMode: true },
        })
      : null;
    const advanced = branch?.kitchenMode === KitchenMode.ADVANCED;
    const nextStatus = advanced
      ? OrderRoundStatus.FIRED
      : OrderRoundStatus.PENDING;
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.orderRound.updateMany({
        where: { id: roundId, status: OrderRoundStatus.PENDING_PAYMENT },
        data: {
          status: nextStatus,
          ...(advanced ? { firedAt: now } : {}),
        },
      });

      if (claimed.count === 0) {
        throw new ConflictException('La ronda ya cambió de estado');
      }

      if (advanced) {
        await this.kitchenTicketing.createForRound(tx, {
          organizationId: user.organizationId,
          branchId: round.order.branchId,
          roundId,
          items: round.items.map((item) => ({
            id: item.id,
            itemId: item.itemId,
          })),
          advanced,
        });
      }

      await tx.orderStatusHistory.create({
        data: {
          orderRoundId: roundId,
          previousStatus: OrderRoundStatus.PENDING_PAYMENT,
          newStatus: nextStatus,
          changedById: user.sub,
          reason: 'Pago confirmado; ronda enviada a cocina',
        },
      });
    });

    const updated = await this.prisma.orderRound.findUniqueOrThrow({
      where: { id: roundId },
      include: roundInclude,
    });

    this.events.publish({
      type: 'ROUND_UPDATED',
      organizationId: user.organizationId,
      branchId: round.order.branchId,
      orderId,
      roundId,
      status: nextStatus,
    });

    return updated;
  }

  /**
   * Cambia el estado de una ronda.
   *
   * - `PENDING → PREPARING` descuenta inventario de forma atómica e idempotente.
   * - Cancelar después de empezar la preparación **no** devuelve stock
   *   automáticamente (`plan.md` §6.6): se corrige con un ajuste auditado.
   */
  /**
   * Dispara una ronda retenida (HELD) en modo Avanzado.
   *
   * Crea los tickets por estación y deja la ronda en FIRED. Lo puede hacer el
   * mesero o el chef; la estación se resuelve con el ruteo configurado.
   */
  async fireRound(user: JwtUser, roundId: string) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const round = await this.prisma.orderRound.findFirst({
      where: {
        id: roundId,
        order: { organizationId: user.organizationId },
      },
      include: {
        order: {
          select: {
            id: true,
            branchId: true,
            tableNumber: true,
            isTakeaway: true,
            status: true,
          },
        },
        items: { select: { id: true, itemId: true } },
      },
    });

    if (!round) throw new NotFoundException('Ronda no encontrada');

    if (round.status !== OrderRoundStatus.HELD) {
      throw new BadRequestException('La ronda no está retenida');
    }

    if (!round.order.branchId) {
      throw new BadRequestException('La ronda no tiene sucursal');
    }

    const branch = await this.prisma.branch.findUnique({
      where: { id: round.order.branchId },
      select: { kitchenMode: true },
    });

    if (branch?.kitchenMode !== KitchenMode.ADVANCED) {
      throw new BadRequestException('La sucursal no usa cocina Avanzada');
    }

    const now = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.orderRound.updateMany({
        where: { id: roundId, status: OrderRoundStatus.HELD },
        data: {
          status: OrderRoundStatus.FIRED,
          firedAt: now,
        },
      });

      if (claimed.count === 0) {
        throw new ConflictException('La ronda ya cambió de estado');
      }

      await this.kitchenTicketing.createForRound(tx, {
        organizationId: user.organizationId,
        branchId: round.order.branchId,
        roundId,
        items: round.items.map((item) => ({
          id: item.id,
          itemId: item.itemId,
        })),
      });

      await tx.orderStatusHistory.create({
        data: {
          orderRoundId: roundId,
          previousStatus: OrderRoundStatus.HELD,
          newStatus: OrderRoundStatus.FIRED,
          changedById: user.sub,
          reason: 'Curso disparado',
        },
      });

      return tx.orderRound.findUniqueOrThrow({
        where: { id: roundId },
        include: roundInclude,
      });
    });

    this.events.publish({
      type: 'ROUND_UPDATED',
      organizationId: user.organizationId,
      branchId: round.order.branchId,
      orderId: round.order.id,
      roundId,
      status: OrderRoundStatus.FIRED,
    });

    return updated;
  }

  async transitionRound(
    organizationId: string | null,
    userId: string,
    orderId: string,
    roundId: string,
    dto: TransitionRoundDto,
  ) {    const order = await this.getOrderRow(organizationId, orderId);

    if (order.branchId) {
      const branch = await this.prisma.branch.findUnique({
        where: { id: order.branchId },
        select: { kitchenMode: true },
      });

      if (branch?.kitchenMode === KitchenMode.ADVANCED) {
        throw new BadRequestException(
          'El modo Avanzado se opera por estación. Usa el tablero de tickets.',
        );
      }
    }

    const round = await this.prisma.orderRound.findFirst({
      where: { id: roundId, orderId },
      select: { id: true, status: true, sentById: true },
    });

    if (!round) {
      throw new NotFoundException('Ronda no encontrada');
    }

    if (!ALLOWED_TRANSITIONS[round.status].includes(dto.status)) {
      throw new BadRequestException(
        `No se puede pasar de ${round.status} a ${dto.status}`,
      );
    }

    const now = new Date();
    const partial = dto.partial === true;

    const result = await this.prisma.$transaction(async (tx) => {
      if (partial && dto.status === OrderRoundStatus.PICKED_UP) {
        await this.pickupReadyItems(tx, roundId);

        await this.syncRoundFromItems(tx, roundId, userId);

        const updated = await tx.orderRound.findUniqueOrThrow({
          where: { id: roundId },
          include: roundInclude,
        });

        return {
          updated,
          warnings: [] as ConsumptionWarning[],
          orderClosed: false,
        };
      }

      // Guarda contra dobles clics / reintentos: solo una petición gana.
      const claimed = await tx.orderRound.updateMany({
        where: { id: roundId, orderId, status: round.status },
        data: {
          status: dto.status,
          ...(dto.status === OrderRoundStatus.PREPARING
            ? { startedAt: now }
            : {}),
          ...(dto.status === OrderRoundStatus.READY ? { readyAt: now } : {}),
          ...(dto.status === OrderRoundStatus.PICKED_UP
            ? { pickedUpAt: now }
            : {}),
          ...(dto.status === OrderRoundStatus.DELIVERED
            ? { deliveredAt: now }
            : {}),
          ...(dto.status === OrderRoundStatus.CANCELLED
            ? { cancelledAt: now }
            : {}),
        },
      });

      if (claimed.count === 0) {
        throw new ConflictException(
          'La ronda ya cambió de estado; recarga el tablero',
        );
      }

      if (partial && dto.status === OrderRoundStatus.READY) {
        const readyCount = await tx.orderItem.count({
          where: {
            orderRoundId: roundId,
            kitchenStatus: KitchenItemStatus.READY,
          },
        });

        if (readyCount === 0) {
          throw new BadRequestException(
            'Marca al menos un artículo como listo antes de cerrar la ronda',
          );
        }
      } else {
        await this.mirrorRoundStatusToItems(
          tx,
          roundId,
          dto.status,
          dto.reason,
        );
      }

      const warnings =
        dto.status === OrderRoundStatus.PREPARING
          ? await this.consumeRound(tx, organizationId, userId, order, roundId)
          : [];

      await tx.orderStatusHistory.create({
        data: {
          orderRoundId: roundId,
          previousStatus: round.status,
          newStatus: dto.status,
          changedById: userId,
          reason: dto.reason?.trim() || null,
        },
      });

      await this.recalculateTotals(tx, orderId);

      const orderClosed =
        dto.status === OrderRoundStatus.DELIVERED ||
        dto.status === OrderRoundStatus.CANCELLED
          ? await this.maybeAutoClosePaidOrder(tx, orderId, userId)
          : false;

      const updated = await tx.orderRound.findUniqueOrThrow({
        where: { id: roundId },
        include: roundInclude,
      });

      return { updated, warnings, orderClosed };
    });

    if (result.orderClosed) {
      this.events.publish({
        type: 'ORDER_CLOSED',
        organizationId,
        branchId: order.branchId,
        orderId,
      });
    }

    this.events.publish({
      type: 'ROUND_UPDATED',
      organizationId,
      branchId: order.branchId,
      orderId,
      roundId,
      status: dto.status,
      userId: round.sentById ?? order.userId,
      tableNumber: order.tableNumber,
      notifyReady: dto.status === OrderRoundStatus.READY,
    });

    return { ...result.updated, warnings: result.warnings };
  }

  /** Vincula una cuenta abierta a un cliente del negocio. */
  async attachCustomer(
    organizationId: string | null,
    userId: string | null,
    orderId: string,
    dto: AttachOrderCustomerDto,
  ) {
    const order = await this.getOrderRow(organizationId, orderId);

    if (order.status !== OrderStatus.OPEN) {
      throw new BadRequestException('La cuenta ya no está abierta');
    }

    const customer = await this.prisma.customer.findFirst({
      where: {
        id: dto.customerId,
        organizationId: organizationId ?? undefined,
        status: 'ACTIVE',
      },
      select: { id: true, name: true, phone: true },
    });

    if (!customer) throw new NotFoundException('Cliente no encontrado');

    await this.prisma.$transaction([
      this.prisma.order.update({
        where: { id: orderId },
        data: {
          customerId: customer.id,
          customerName: customer.name,
          customerPhone: customer.phone,
        },
      }),
      this.prisma.auditLog.create({
        data: {
          organizationId,
          userId,
          action: 'order.customer.attached',
          entity: 'Order',
          entityId: orderId,
          newValues: { customerId: customer.id },
        },
      }),
    ]);

    return { customerId: customer.id, customerName: customer.name };
  }

  async cancelOrder(
    organizationId: string | null,
    userId: string,
    orderId: string,
    dto: CancelOrderDto = {},
  ) {
    const order = await this.getOrderRow(organizationId, orderId);

    if (order.status !== OrderStatus.OPEN) {
      throw new BadRequestException('Solo se puede cancelar un pedido abierto');
    }

    // Una cuenta con dinero confirmado no se cancela: primero se reembolsa el
    // pago (acción auditada) y después se cancela la cuenta.
    const confirmedPayments = await this.prisma.payment.count({
      where: { orderId, status: PaymentStatus.CONFIRMED },
    });

    if (confirmedPayments > 0) {
      throw new BadRequestException(
        'La cuenta tiene pagos confirmados; reembólsalos antes de cancelarla',
      );
    }

    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      const rounds = await tx.orderRound.findMany({
        where: { orderId, status: { in: ACTIVE_ROUND_STATUSES } },
        select: { id: true, status: true },
      });

      if (rounds.length > 0 && !dto.reason?.trim()) {
        throw new BadRequestException(
          'Explica el motivo de la cancelación: la cuenta ya tiene comandas enviadas',
        );
      }

      for (const round of rounds) {
        await tx.orderRound.update({
          where: { id: round.id },
          data: { status: OrderRoundStatus.CANCELLED, cancelledAt: now },
        });

        await tx.orderStatusHistory.create({
          data: {
            orderRoundId: round.id,
            previousStatus: round.status,
            newStatus: OrderRoundStatus.CANCELLED,
            changedById: userId,
            reason: dto.reason?.trim() || 'Pedido cancelado',
          },
        });
      }

      await tx.order.update({
        where: { id: orderId },
        data: { status: OrderStatus.CANCELLED },
      });

      // Los pagos pendientes de una cuenta cancelada no pueden confirmarse
      // después: se anulan en la misma transacción para que la caja no quede
      // con cobros "fantasma".
      await tx.payment.updateMany({
        where: { orderId, status: PaymentStatus.PENDING },
        data: { status: PaymentStatus.CANCELLED },
      });

      await tx.auditLog.create({
        data: {
          organizationId,
          userId,
          action: 'order.cancelled',
          entity: 'Order',
          entityId: orderId,
          newValues: {
            reason: dto.reason?.trim() || null,
            rounds: rounds.length,
            total: order.total.toFixed(2),
          },
        },
      });

      await this.groups.closeIfSettledInTransaction(tx, orderId);
    });

    this.events.publish({
      type: 'ORDER_CANCELLED',
      organizationId,
      branchId: order.branchId,
      orderId,
    });

    return this.get(organizationId, orderId);
  }

  /**
   * Marca una ronda para que cocina la atienda primero.
   *
   * La prioridad se guarda en la ronda y se publica por SSE; el tablero la
   * ordena antes que las demás sin cambiar el estado de preparación.
   */
  async prioritizeRound(user: JwtUser, orderId: string, roundId: string) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const round = await this.prisma.orderRound.findFirst({
      where: {
        id: roundId,
        orderId,
        order: { organizationId: user.organizationId },
      },
      select: {
        id: true,
        status: true,
        order: { select: { branchId: true } },
      },
    });

    if (!round) throw new NotFoundException('Ronda no encontrada');

    if (
      !(
        [
          OrderRoundStatus.PENDING,
          OrderRoundStatus.HELD,
          OrderRoundStatus.FIRED,
          OrderRoundStatus.PREPARING,
        ] as OrderRoundStatus[]
      ).includes(round.status)
    ) {
      throw new BadRequestException(
        'La ronda ya está lista o cerrada; no necesita prioridad',
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.orderRound.update({
        where: { id: roundId },
        data: { prioritizedAt: new Date() },
        include: roundInclude,
      });

      await tx.auditLog.create({
        data: {
          organizationId: user.organizationId,
          userId: user.sub,
          action: 'order.round_prioritized',
          entity: 'OrderRound',
          entityId: roundId,
          newValues: { orderId },
        },
      });

      return row;
    });

    this.events.publish({
      type: 'ROUND_UPDATED',
      organizationId: user.organizationId,
      branchId: round.order.branchId,
      orderId,
      roundId,
      status: round.status,
    });

    return updated;
  }

  /** Entrega una ronda desde el POS, en modo General o Avanzado. */
  deliverRoundFromPos(user: JwtUser, orderId: string, roundId: string) {
    return this.finishRoundFromPos(user, orderId, roundId, 'DELIVER');
  }

  /**
   * Marca como recogidos los artículos listos de una ronda desde el POS.
   *
   * Es el paso previo a la entrega: el mesero toma lo que ya está listo y
   * después registra el entregado. Los pendientes siguen en cocina.
   */
  async pickupRoundFromPos(
    user: JwtUser,
    orderId: string,
    roundId: string,
  ) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const round = await this.prisma.orderRound.findFirst({
      where: {
        id: roundId,
        orderId,
        order: { organizationId: user.organizationId },
      },
      select: {
        id: true,
        status: true,
        order: { select: { branchId: true } },
      },
    });

    if (!round) throw new NotFoundException('Ronda no encontrada');

    if (
      round.status !== OrderRoundStatus.READY &&
      round.status !== OrderRoundStatus.PICKED_UP
    ) {
      throw new BadRequestException('La ronda todavía no está lista');
    }

    const now = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.kitchenTicket.updateMany({
        where: {
          orderRoundId: roundId,
          status: KitchenTicketStatus.READY,
        },
        data: {
          status: KitchenTicketStatus.PICKED_UP,
          pickedUpAt: now,
        },
      });

      await tx.kitchenTicketItem.updateMany({
        where: {
          ticket: { orderRoundId: roundId },
          status: KitchenItemStatus.READY,
        },
        data: { status: KitchenItemStatus.PICKED_UP },
      });

      await this.pickupReadyItems(tx, roundId);
      await this.syncRoundFromItems(tx, roundId, user.sub);

      return tx.orderRound.findUniqueOrThrow({
        where: { id: roundId },
        include: roundInclude,
      });
    });

    this.events.publish({
      type: 'ROUND_UPDATED',
      organizationId: user.organizationId,
      branchId: round.order.branchId,
      orderId,
      roundId,
      status: updated.status,
    });

    return updated;
  }

  /** Cancela una ronda desde el POS, en modo General o Avanzado. */
  cancelRoundFromPos(user: JwtUser, orderId: string, roundId: string) {
    return this.finishRoundFromPos(user, orderId, roundId, 'CANCEL');
  }

  private async finishRoundFromPos(
    user: JwtUser,
    orderId: string,
    roundId: string,
    action: 'DELIVER' | 'CANCEL',
  ) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const round = await this.prisma.orderRound.findFirst({
      where: {
        id: roundId,
        orderId,
        order: { organizationId: user.organizationId },
      },
      select: {
        id: true,
        status: true,
        order: {
          select: {
            id: true,
            branchId: true,
            status: true,
            organizationId: true,
          },
        },
        tickets: { select: { id: true, status: true } },
      },
    });

    if (!round) throw new NotFoundException('Ronda no encontrada');

    if (action === 'DELIVER') {
      if (
        round.status !== OrderRoundStatus.READY &&
        round.status !== OrderRoundStatus.PICKED_UP
      ) {
        throw new BadRequestException('La ronda todavía no está lista');
      }
    } else {
      if (
        round.status === OrderRoundStatus.DELIVERED ||
        round.status === OrderRoundStatus.CANCELLED
      ) {
        throw new BadRequestException('La ronda ya está cerrada');
      }

      if (round.order.status !== OrderStatus.OPEN) {
        throw new BadRequestException(
          'La cuenta ya está cerrada; no se puede cancelar la ronda',
        );
      }
    }

    const branch = round.order.branchId
      ? await this.prisma.branch.findUnique({
          where: { id: round.order.branchId },
          select: { kitchenMode: true },
        })
      : null;
    const advanced =
      branch?.kitchenMode === KitchenMode.ADVANCED &&
      round.tickets.length > 0;
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      if (advanced) {
        const next = action === 'DELIVER'
          ? KitchenTicketStatus.DELIVERED
          : KitchenTicketStatus.CANCELLED;

        for (const ticket of round.tickets) {
          if (
            ticket.status === KitchenTicketStatus.DELIVERED ||
            ticket.status === KitchenTicketStatus.CANCELLED
          ) {
            continue;
          }

          const claimed = await tx.kitchenTicket.updateMany({
            where: { id: ticket.id, status: ticket.status },
            data: {
              status: next,
              ...(action === 'DELIVER'
                ? { deliveredAt: now }
                : {
                    cancelledAt: now,
                    cancelReason: 'Cancelada desde el POS',
                  }),
            },
          });

          if (claimed.count === 0) continue;

          await tx.kitchenTicketItem.updateMany({
            where: { ticketId: ticket.id },
            data: {
              status:
                action === 'DELIVER'
                  ? KitchenItemStatus.DELIVERED
                  : KitchenItemStatus.VOID,
              ...(action === 'CANCEL'
                ? { voidReason: 'Cancelada desde el POS' }
                : {}),
            },
          });

          await tx.kitchenTicketHistory.create({
            data: {
              ticketId: ticket.id,
              previousStatus: ticket.status,
              newStatus: next,
              changedById: user.sub,
              changedByName: user.email ?? user.sub,
              reason:
                action === 'DELIVER'
                  ? 'Entregada desde el POS'
                  : 'Cancelada desde el POS',
            },
          });
        }

        await this.mirrorRoundStatusToItems(
          tx,
          roundId,
          action === 'DELIVER'
            ? OrderRoundStatus.DELIVERED
            : OrderRoundStatus.CANCELLED,
          action === 'CANCEL' ? 'Cancelada desde el POS' : undefined,
        );
        await this.syncRoundFromItems(tx, roundId, user.sub);
      } else if (action === 'DELIVER') {
        await tx.orderItem.updateMany({
          where: {
            orderRoundId: roundId,
            kitchenStatus: KitchenItemStatus.READY,
          },
          data: {
            kitchenStatus: KitchenItemStatus.DELIVERED,
            kitchenPickedUpAt: now,
            kitchenDeliveredAt: now,
          },
        });

        await tx.orderItem.updateMany({
          where: {
            orderRoundId: roundId,
            kitchenStatus: KitchenItemStatus.PICKED_UP,
          },
          data: {
            kitchenStatus: KitchenItemStatus.DELIVERED,
            kitchenDeliveredAt: now,
          },
        });

        await this.syncRoundFromItems(tx, roundId, user.sub);
      } else {
        const claimed = await tx.orderRound.updateMany({
          where: { id: roundId, status: round.status },
          data: {
            status: OrderRoundStatus.CANCELLED,
            cancelledAt: now,
          },
        });

        if (claimed.count === 0) {
          throw new ConflictException(
            'La ronda ya cambió de estado; recarga el POS',
          );
        }

        await this.mirrorRoundStatusToItems(
          tx,
          roundId,
          OrderRoundStatus.CANCELLED,
          'Cancelada desde el POS',
        );

        await tx.orderStatusHistory.create({
          data: {
            orderRoundId: roundId,
            previousStatus: round.status,
            newStatus: OrderRoundStatus.CANCELLED,
            changedById: user.sub,
            reason: 'Cancelada desde el POS',
          },
        });
      }

      await this.recalculateTotals(tx, orderId);
      const orderClosed = await this.maybeAutoClosePaidOrder(
        tx,
        orderId,
        user.sub,
      );
      const updated = await tx.orderRound.findUniqueOrThrow({
        where: { id: roundId },
        include: roundInclude,
      });

      return { updated, orderClosed };
    });

    if (result.orderClosed) {
      this.events.publish({
        type: 'ORDER_CLOSED',
        organizationId: user.organizationId,
        branchId: round.order.branchId,
        orderId,
      });
    }

    this.events.publish({
      type: 'ROUND_UPDATED',
      organizationId: user.organizationId,
      branchId: round.order.branchId,
      orderId,
      roundId,
      status: result.updated.status,
    });

    return result.updated;
  }

  /** Añade una persona a la cuenta para pedir por comensal. */
  async addGuest(
    organizationId: string | null,
    orderId: string,
    dto: OrderGuestDto,
  ) {
    const order = await this.getOrderRow(organizationId, orderId);

    if (order.status !== OrderStatus.OPEN) {
      throw new BadRequestException('La cuenta ya no está abierta');
    }

    const name = dto.name?.trim() ?? '';
    const guests = await this.prisma.orderGuest.findMany({
      where: { orderId },
      select: { name: true, sortOrder: true },
    });

    if (
      name &&
      guests.some((guest) => guest.name.toLowerCase() === name.toLowerCase())
    ) {
      throw new BadRequestException(`Ya existe un cliente llamado "${name}"`);
    }

    const sortOrder =
      guests.reduce((max, guest) => Math.max(max, guest.sortOrder), -1) + 1;

    return this.prisma.$transaction(async (tx) => {
      const guest = await tx.orderGuest.create({
        data: {
          orderId,
          name,
          title: dto.title ?? null,
          sex: dto.sex ?? null,
          ageRange: dto.ageRange ?? null,
          sortOrder,
        },
      });

      await tx.order.update({
        where: { id: orderId },
        data: {
          partySize: Math.min(
            20,
            Math.max(order.partySize, guests.length) + 1,
          ),
        },
      });

      return guest;
    });
  }

  /** Ajusta el número de comensales creando/eliminando en una sola transacción. */
  async setPartySize(
    organizationId: string | null,
    orderId: string,
    nextPartySize: number,
  ) {
    const order = await this.getOrderRow(organizationId, orderId);

    if (order.status !== OrderStatus.OPEN) {
      throw new BadRequestException('La cuenta ya no está abierta');
    }

    const target = Math.min(20, Math.max(1, Math.trunc(nextPartySize)));
    const guests = await this.prisma.orderGuest.findMany({
      where: { orderId },
      orderBy: { sortOrder: 'asc' },
    });

    if (order.partySize === target && guests.length === target) {
      return guests;
    }

    return this.prisma.$transaction(async (tx) => {
      const current = await tx.orderGuest.findMany({
        where: { orderId },
        orderBy: { sortOrder: 'asc' },
      });

      if (target > current.length) {
        const maxSortOrder = current.reduce(
          (max, guest) => Math.max(max, guest.sortOrder),
          -1,
        );

        await tx.orderGuest.createMany({
          data: Array.from({ length: target - current.length }, (_, index) => ({
            orderId,
            name: '',
            sortOrder: maxSortOrder + index + 1,
          })),
        });
      } else if (target < current.length) {
        const removed = current.slice(target);

        await tx.orderGuest.deleteMany({
          where: { id: { in: removed.map((guest) => guest.id) } },
        });
      }

      if (order.partySize !== target) {
        await tx.order.update({
          where: { id: orderId },
          data: { partySize: target },
        });
      }

      return tx.orderGuest.findMany({
        where: { orderId },
        orderBy: { sortOrder: 'asc' },
      });
    });
  }

  /** Edita el nombre y/o el tratamiento de una persona. */
  async renameGuest(
    organizationId: string | null,
    orderId: string,
    guestId: string,
    dto: OrderGuestDto,
  ) {
    const order = await this.getOrderRow(organizationId, orderId);

    if (order.status !== OrderStatus.OPEN) {
      throw new BadRequestException('La cuenta ya no está abierta');
    }

    const guest = await this.prisma.orderGuest.findFirst({
      where: { id: guestId, orderId },
    });

    if (!guest) {
      throw new NotFoundException('Cliente no encontrado');
    }

    const name = dto.name === undefined ? guest.name : dto.name.trim();
    const title = dto.title === undefined ? guest.title : dto.title;
    const sex = dto.sex === undefined ? guest.sex : dto.sex;
    const ageRange =
      dto.ageRange === undefined ? guest.ageRange : dto.ageRange;

    if (name) {
      const others = await this.prisma.orderGuest.findMany({
        where: { orderId, NOT: { id: guestId } },
        select: { name: true },
      });

      if (
        others.some((entry) => entry.name.toLowerCase() === name.toLowerCase())
      ) {
        throw new BadRequestException(
          `Ya existe un cliente llamado "${name}"`,
        );
      }
    }

    if (
      name === guest.name &&
      title === guest.title &&
      sex === guest.sex &&
      ageRange === guest.ageRange
    ) {
      return guest;
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.orderGuest.update({
        where: { id: guestId },
        data: {
          ...(name === guest.name ? {} : { name }),
          ...(title === guest.title ? {} : { title }),
          ...(sex === guest.sex ? {} : { sex }),
          ...(ageRange === guest.ageRange ? {} : { ageRange }),
        },
      });

      if (name !== guest.name) {
        await tx.orderItem.updateMany({
          where: { guestId },
          data: { guestName: name },
        });
      }

      return updated;
    });
  }

  /** Quita una persona; sus líneas conservan el nombre como snapshot. */
  async removeGuest(
    organizationId: string | null,
    orderId: string,
    guestId: string,
  ) {
    const order = await this.getOrderRow(organizationId, orderId);

    if (order.status !== OrderStatus.OPEN) {
      throw new BadRequestException('La cuenta ya no está abierta');
    }

    if (order.partySize <= 1) {
      throw new BadRequestException(
        'La mesa debe tener al menos un cliente',
      );
    }

    const guest = await this.prisma.orderGuest.findFirst({
      where: { id: guestId, orderId },
    });

    if (!guest) {
      throw new NotFoundException('Cliente no encontrado');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.orderGuest.delete({ where: { id: guestId } });
      await tx.order.update({
        where: { id: orderId },
        data: { partySize: Math.max(1, order.partySize - 1) },
      });
    });

    return { ok: true };
  }

  // --------------------------------------------------------------------------
  // Cocina
  // --------------------------------------------------------------------------

  kitchenRounds(organizationId: string | null, branchId: string | null = null) {
    return this.enrichedKitchenRounds(organizationId, branchId);
  }

  /** Resumen ligero para contadores del POS; no trae artículos. */
  kitchenRoundsSummary(
    organizationId: string | null,
    branchId: string | null = null,
  ) {
    return this.prisma.orderRound.findMany({
      where: {
        order: {
          organizationId: organizationId,
          ...(branchId ? { branchId } : {}),
        },
        status: {
          in: ACTIVE_ROUND_STATUSES.filter(
            (status) => status !== OrderRoundStatus.PENDING_PAYMENT,
          ),
        },
      },
      select: {
        id: true,
        status: true,
        sentAt: true,
        createdAt: true,
        prioritizedAt: true,
        estimatedMinutes: true,
        order: {
          select: {
            id: true,
            tableNumber: true,
            channel: true,
            customerName: true,
            isTakeaway: true,
            status: true,
            ticketNumber: true,
          },
        },
        _count: { select: { items: true } },
        items: { select: { kitchenStatus: true } },
      },
      orderBy: [{ sentAt: 'asc' }, { createdAt: 'asc' }],
    });
  }

  /**
   * Cola de artículos activos para la vista «Por artículo».
   *
   * En modo Avanzado los artículos viven en tickets por estación; en General
   * viven directamente en `OrderItem`. Ambos se reflejan en `OrderItem` para
   * que la cola, el POS y los reportes lean una sola fuente.
   */
  async kitchenItems(
    organizationId: string | null,
    branchId: string | null = null,
    filters: KitchenItemFilters = {},
  ) {
    const branch = branchId
      ? await this.prisma.branch.findFirst({
          where: { id: branchId, organizationId: organizationId ?? undefined },
          select: { kitchenDeliveryPolicy: true },
        })
      : null;
    const policy =
      branch?.kitchenDeliveryPolicy ?? KitchenDeliveryPolicy.TOGETHER;
    const recentCutoff = new Date(Date.now() - 4 * 60 * 60 * 1000);
    const roundStatuses = filters.history
      ? [
          OrderRoundStatus.PENDING,
          OrderRoundStatus.FIRED,
          OrderRoundStatus.PREPARING,
          OrderRoundStatus.READY,
          OrderRoundStatus.PICKED_UP,
          OrderRoundStatus.DELIVERED,
        ]
      : [
          OrderRoundStatus.PENDING,
          OrderRoundStatus.FIRED,
          OrderRoundStatus.PREPARING,
          OrderRoundStatus.READY,
          OrderRoundStatus.PICKED_UP,
        ];

    const rows = await this.prisma.orderItem.findMany({
      where: {
        orderRound: {
          status: { in: roundStatuses },
          order: {
            organizationId: organizationId ?? undefined,
            ...(branchId ? { branchId } : {}),
          },
        },
        ...(filters.status
          ? { kitchenStatus: filters.status }
          : filters.deliveryOnly
            ? {
                kitchenStatus: {
                  in: [
                    KitchenItemStatus.READY,
                    KitchenItemStatus.PICKED_UP,
                  ],
                },
              }
            : { kitchenStatus: { notIn: [KitchenItemStatus.DELIVERED, KitchenItemStatus.VOID] } }),
        ...(filters.status === KitchenItemStatus.DELIVERED
          ? { kitchenDeliveredAt: { gte: recentCutoff } }
          : {}),
        ...(filters.deliveryOnly
          ? { kitchenDeliveredAt: null }
          : {}),
        ...(filters.deliveryOnly && policy === KitchenDeliveryPolicy.TOGETHER
          ? { kitchenReleasedAt: { not: null } }
          : {}),
        ...(filters.deliveryOnly && policy === KitchenDeliveryPolicy.PER_ITEM
          ? { kitchenHeldAt: null }
          : {}),
        ...(filters.stationId ? { stationId: filters.stationId } : {}),
      },
      include: {
        extras: true,
        options: true,
        exclusions: {
          include: { ingredient: { select: { id: true, name: true } } },
        },
        station: { select: { id: true, name: true } },
        orderRound: {
          select: {
            id: true,
            sentAt: true,
            createdAt: true,
            prioritizedAt: true,
            order: {
              select: {
                id: true,
                tableNumber: true,
                channel: true,
                customerName: true,
                ticketNumber: true,
                isTakeaway: true,
                status: true,
              },
            },
          },
        },
      },
      orderBy: { id: 'asc' },
      take: 500,
    });

    const maxPrepByRound = new Map<string, number>();

    for (const row of rows) {
      const prep = row.prepMinutes ?? 0;
      maxPrepByRound.set(
        row.orderRoundId,
        Math.max(maxPrepByRound.get(row.orderRoundId) ?? 0, prep),
      );
    }

    const items = rows.map((row) => {
      const sentAt = row.orderRound.sentAt ?? row.orderRound.createdAt;
      const prepMinutes = row.prepMinutes ?? 0;
      const maxPrep = maxPrepByRound.get(row.orderRoundId) ?? prepMinutes;
      const targetReadyAt =
        policy === KitchenDeliveryPolicy.TOGETHER
          ? new Date(sentAt.getTime() + maxPrep * 60_000)
          : null;
      const suggestedStartAt =
        targetReadyAt === null
          ? sentAt
          : new Date(targetReadyAt.getTime() - prepMinutes * 60_000);
      const held =
        row.kitchenStatus === KitchenItemStatus.READY &&
        row.kitchenHeldAt !== null &&
        row.kitchenReleasedAt === null;

      return {
        id: row.id,
        orderId: row.orderRound.order.id,
        roundId: row.orderRound.id,
        tableNumber: row.orderRound.order.tableNumber,
        channel: row.orderRound.order.channel,
        customerName: row.orderRound.order.customerName,
        ticketNumber: row.orderRound.order.ticketNumber,
        isTakeaway: row.orderRound.order.isTakeaway,
        itemName: row.itemName,
        variantName: row.variantName,
        quantity: row.quantity,
        notes: row.notes,
        guestName: row.guestName,
        stationId: row.stationId,
        stationName: row.station?.name ?? null,
        status: row.kitchenStatus,
        held,
        prepMinutes,
        sentAt,
        startedAt: row.kitchenStartedAt,
        readyAt: row.kitchenReadyAt,
        heldAt: row.kitchenHeldAt,
        releasedAt: row.kitchenReleasedAt,
        deliveredAt: row.kitchenDeliveredAt,
        targetReadyAt,
        suggestedStartAt,
        prioritized: row.orderRound.prioritizedAt !== null,
        policy,
        extras: row.extras.map((extra) => ({
          id: extra.id,
          name: extra.extraName,
        })),
        options: row.options.map((option) => ({
          id: option.id,
          groupName: option.groupName,
          optionName: option.optionName,
          kitchenLabel: option.kitchenLabel,
        })),
        exclusions: row.exclusions.map((exclusion) => ({
          id: exclusion.id,
          name: exclusion.ingredient.name,
        })),
      };
    });

    if (filters.status === KitchenItemStatus.DELIVERED) {
      items.sort(
        (left, right) =>
          new Date(right.deliveredAt ?? right.sentAt).getTime() -
          new Date(left.deliveredAt ?? left.sentAt).getTime(),
      );
      return items;
    }

    items.sort((left, right) => {
      if (left.prioritized !== right.prioritized) {
        return left.prioritized ? -1 : 1;
      }

      if (policy === KitchenDeliveryPolicy.TOGETHER) {
        return (
          left.suggestedStartAt.getTime() -
          right.suggestedStartAt.getTime()
        );
      }

      return (
        left.sentAt.getTime() - right.sentAt.getTime() ||
        right.prepMinutes - left.prepMinutes
      );
    });

    return items;
  }

  /**
   * Mueve un artículo individual y refleja el cambio en su ticket (Avanzado)
   * y en el estado agregado de la ronda.
   */
  async transitionKitchenItem(
    user: JwtUser,
    branchId: string | null,
    orderItemId: string,
    status: KitchenItemStatus,
    reason?: string,
  ) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const item = await this.prisma.orderItem.findFirst({
      where: {
        id: orderItemId,
        orderRound: {
          order: {
            organizationId: user.organizationId,
            ...(branchId ?? user.branchId
              ? { branchId: branchId ?? user.branchId }
              : {}),
          },
        },
      },
      include: {
        orderRound: {
          select: {
            id: true,
            orderId: true,
            status: true,
            sentAt: true,
            createdAt: true,
            sentById: true,
            order: {
              select: {
                id: true,
                organizationId: true,
                branchId: true,
                tableNumber: true,
                isTakeaway: true,
                status: true,
                userId: true,
              },
            },
          },
        },
      },
    });

    if (!item) throw new NotFoundException('Artículo de cocina no encontrado');

    const allowed: Record<KitchenItemStatus, KitchenItemStatus[]> = {
      [KitchenItemStatus.PENDING]: [
        KitchenItemStatus.PREPARING,
        KitchenItemStatus.VOID,
      ],
      [KitchenItemStatus.PREPARING]: [
        KitchenItemStatus.READY,
        KitchenItemStatus.VOID,
      ],
      [KitchenItemStatus.READY]: [
        KitchenItemStatus.PREPARING,
        KitchenItemStatus.PICKED_UP,
        KitchenItemStatus.DELIVERED,
        KitchenItemStatus.VOID,
      ],
      [KitchenItemStatus.PICKED_UP]: [
        KitchenItemStatus.DELIVERED,
        KitchenItemStatus.VOID,
      ],
      [KitchenItemStatus.DELIVERED]: [],
      [KitchenItemStatus.VOID]: [],
    };

    if (!allowed[item.kitchenStatus].includes(status)) {
      throw new BadRequestException(
        `No se puede pasar de ${item.kitchenStatus} a ${status}`,
      );
    }

    if (
      !(
        [
          OrderRoundStatus.PENDING,
          OrderRoundStatus.FIRED,
          OrderRoundStatus.PREPARING,
          OrderRoundStatus.READY,
          OrderRoundStatus.PICKED_UP,
        ] as OrderRoundStatus[]
      ).includes(item.orderRound.status)
    ) {
      throw new BadRequestException(
        'La ronda no está disponible para cocina en este momento',
      );
    }

    if (
      status === KitchenItemStatus.DELIVERED &&
      item.kitchenHeldAt !== null &&
      item.kitchenReleasedAt === null
    ) {
      throw new BadRequestException(
        'El artículo está retenido. Usa «Adelantar» antes de entregarlo.',
      );
    }

    const branch = item.orderRound.order.branchId
      ? await this.prisma.branch.findUnique({
          where: { id: item.orderRound.order.branchId },
          select: { kitchenDeliveryPolicy: true },
        })
      : null;
    const policy =
      branch?.kitchenDeliveryPolicy ?? KitchenDeliveryPolicy.TOGETHER;
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.orderItem.updateMany({
        where: { id: orderItemId, kitchenStatus: item.kitchenStatus },
        data: {
          kitchenStatus: status,
          ...(status === KitchenItemStatus.PREPARING &&
          item.kitchenStartedAt === null
            ? { kitchenStartedAt: now }
            : {}),
          ...(status === KitchenItemStatus.READY &&
          item.kitchenReadyAt === null
            ? { kitchenReadyAt: now }
            : {}),
          // Desmarcar «listo» devuelve el artículo a preparación: el tiempo de
          // listo y las retenciones de la política «juntos» dejan de aplicar.
          ...(status === KitchenItemStatus.PREPARING &&
          item.kitchenReadyAt !== null
            ? {
                kitchenReadyAt: null,
                kitchenHeldAt: null,
                kitchenReleasedAt: null,
              }
            : {}),
          ...(status === KitchenItemStatus.PICKED_UP
            ? { kitchenPickedUpAt: now }
            : {}),
          ...(status === KitchenItemStatus.DELIVERED
            ? { kitchenDeliveredAt: now }
            : {}),
          ...(status === KitchenItemStatus.VOID
            ? { kitchenVoidReason: reason?.trim() || null }
            : {}),
        },
      });

      if (claimed.count === 0) {
        throw new ConflictException(
          'El artículo ya cambió de estado; recarga la cocina',
        );
      }

      if (status === KitchenItemStatus.PREPARING) {
        await this.consumeRound(
          tx,
          user.organizationId,
          user.sub,
          {
            tableNumber: item.orderRound.order.tableNumber,
            isTakeaway: item.orderRound.order.isTakeaway,
            branchId: item.orderRound.order.branchId,
          },
          item.orderRoundId,
          { orderItemIds: [orderItemId] },
        );

        // Si el artículo estaba listo y se desmarcó, los demás listos de una
        // ronda «juntos» vuelven a quedar retenidos hasta completar la ronda.
        if (
          item.kitchenStatus === KitchenItemStatus.READY &&
          policy === KitchenDeliveryPolicy.TOGETHER
        ) {
          await this.applyTogetherHold(tx, item.orderRoundId);
        }
      }

      const ticketItem = await tx.kitchenTicketItem.findFirst({
        where: {
          orderItemId,
          ticket: {
            status: {
              notIn: [
                KitchenTicketStatus.DELIVERED,
                KitchenTicketStatus.CANCELLED,
              ],
            },
          },
        },
        select: { id: true, ticketId: true },
      });

      if (ticketItem) {
        await tx.kitchenTicketItem.update({
          where: { id: ticketItem.id },
          data: {
            status,
            ...(status === KitchenItemStatus.VOID
              ? { voidReason: reason?.trim() || null }
              : {}),
          },
        });
        await this.recomputeTicketFromItems(tx, ticketItem.ticketId, user);
      }

      if (
        (status === KitchenItemStatus.READY ||
          status === KitchenItemStatus.VOID ||
          status === KitchenItemStatus.DELIVERED) &&
        policy === KitchenDeliveryPolicy.TOGETHER
      ) {
        await this.applyTogetherHold(tx, item.orderRoundId);
      } else if (status === KitchenItemStatus.READY) {
        await tx.orderItem.update({
          where: { id: orderItemId },
          data: { kitchenHeldAt: null, kitchenReleasedAt: null },
        });
      }

      const roundStatus = await this.syncRoundFromItems(
        tx,
        item.orderRoundId,
        user.sub,
      );

      await tx.auditLog.create({
        data: {
          organizationId: user.organizationId,
          userId: user.sub,
          action: 'order.item_status',
          entity: 'OrderItem',
          entityId: orderItemId,
          newValues: { status, roundStatus, reason: reason ?? null },
        },
      });

      return { roundStatus, ticketId: ticketItem?.ticketId ?? null };
    });

    this.events.publish({
      type: 'ROUND_UPDATED',
      organizationId: user.organizationId,
      branchId: item.orderRound.order.branchId,
      orderId: item.orderRound.orderId,
      roundId: item.orderRoundId,
      status: result.roundStatus ?? undefined,
      userId: item.orderRound.sentById ?? item.orderRound.order.userId,
      tableNumber: item.orderRound.order.tableNumber,
      notifyReady: status === KitchenItemStatus.READY,
      ...(status === KitchenItemStatus.READY
        ? { orderItemId, itemName: item.itemName }
        : {}),
    });

    return {
      orderItemId,
      status,
      roundStatus: result.roundStatus,
      ticketId: result.ticketId,
    };
  }

  /** Libera manualmente un artículo retenido para poder entregarlo antes. */
  async releaseKitchenItem(
    user: JwtUser,
    branchId: string | null,
    orderItemId: string,
    reason?: string,
  ) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const item = await this.prisma.orderItem.findFirst({
      where: {
        id: orderItemId,
        orderRound: {
          order: {
            organizationId: user.organizationId,
            ...(branchId ?? user.branchId
              ? { branchId: branchId ?? user.branchId }
              : {}),
          },
        },
      },
      select: {
        id: true,
        orderRoundId: true,
        kitchenStatus: true,
        kitchenHeldAt: true,
        kitchenReleasedAt: true,
        orderRound: {
          select: {
            orderId: true,
            order: { select: { branchId: true } },
          },
        },
      },
    });

    if (!item) throw new NotFoundException('Artículo de cocina no encontrado');

    if (
      item.kitchenStatus !== KitchenItemStatus.READY ||
      item.kitchenHeldAt === null ||
      item.kitchenReleasedAt !== null
    ) {
      throw new BadRequestException('El artículo no está retenido');
    }

    await this.prisma.$transaction(async (tx) => {
      const now = new Date();

      await tx.orderItem.update({
        where: { id: orderItemId },
        data: { kitchenReleasedAt: now },
      });

      await tx.auditLog.create({
        data: {
          organizationId: user.organizationId,
          userId: user.sub,
          action: 'order.item_released',
          entity: 'OrderItem',
          entityId: orderItemId,
          newValues: { reason: reason?.trim() || null },
        },
      });
    });

    this.events.publish({
      type: 'ROUND_UPDATED',
      organizationId: user.organizationId,
      branchId: item.orderRound.order.branchId,
      orderId: item.orderRound.orderId,
      roundId: item.orderRoundId,
      status: OrderRoundStatus.PREPARING,
    });

    return { orderItemId, releasedAt: new Date().toISOString() };
  }

  /**
   * Retiene los listos de una ronda con política TOGETHER, salvo que ya estén
   * todos listos: en ese caso los libera a todos.
   */
  private async applyTogetherHold(
    tx: Prisma.TransactionClient,
    roundId: string,
  ) {
    const items = await tx.orderItem.findMany({
      where: { orderRoundId: roundId, kitchenStatus: { not: KitchenItemStatus.VOID } },
      select: { id: true, kitchenStatus: true },
    });
    const allReady = items.every(
      (item) =>
        item.kitchenStatus === KitchenItemStatus.READY ||
        item.kitchenStatus === KitchenItemStatus.PICKED_UP ||
        item.kitchenStatus === KitchenItemStatus.DELIVERED,
    );
    const now = new Date();

    if (allReady) {
      await tx.orderItem.updateMany({
        where: {
          orderRoundId: roundId,
          kitchenStatus: KitchenItemStatus.READY,
          kitchenReleasedAt: null,
        },
        data: { kitchenReleasedAt: now },
      });
      return;
    }

    // Si la ronda volvió a tener un artículo en preparación, los que ya
    // estaban listos dejar de estar liberados y vuelven a esperar.
    await tx.orderItem.updateMany({
      where: {
        orderRoundId: roundId,
        kitchenStatus: KitchenItemStatus.READY,
        kitchenReleasedAt: { not: null },
      },
      data: { kitchenReleasedAt: null },
    });

    await tx.orderItem.updateMany({
      where: {
        orderRoundId: roundId,
        kitchenStatus: KitchenItemStatus.READY,
        kitchenHeldAt: null,
      },
      data: { kitchenHeldAt: now },
    });
  }

  /** Refleja una transición masiva de ronda en sus artículos. */
  private async mirrorRoundStatusToItems(
    tx: Prisma.TransactionClient,
    roundId: string,
    status: OrderRoundStatus,
    reason?: string,
  ) {
    const now = new Date();
    const itemStatus =
      status === OrderRoundStatus.CANCELLED
        ? KitchenItemStatus.VOID
        : status === OrderRoundStatus.PREPARING
          ? KitchenItemStatus.PREPARING
          : status === OrderRoundStatus.READY
            ? KitchenItemStatus.READY
            : status === OrderRoundStatus.PICKED_UP
              ? KitchenItemStatus.PICKED_UP
              : status === OrderRoundStatus.DELIVERED
                ? KitchenItemStatus.DELIVERED
                : null;

    if (!itemStatus) return;

    if (itemStatus === KitchenItemStatus.PREPARING) {
      await tx.orderItem.updateMany({
        where: { orderRoundId: roundId, kitchenStatus: KitchenItemStatus.PENDING },
        data: {
          kitchenStatus: KitchenItemStatus.PREPARING,
          kitchenStartedAt: now,
        },
      });
      return;
    }

    if (itemStatus === KitchenItemStatus.READY) {
      await tx.orderItem.updateMany({
        where: {
          orderRoundId: roundId,
          kitchenStatus: {
            in: [KitchenItemStatus.PENDING, KitchenItemStatus.PREPARING],
          },
        },
        data: {
          kitchenStatus: KitchenItemStatus.READY,
          kitchenReadyAt: now,
        },
      });

      if (await this.usesTogetherPolicy(tx, roundId)) {
        await this.applyTogetherHold(tx, roundId);
      }
      return;
    }

    if (itemStatus === KitchenItemStatus.PICKED_UP) {
      await tx.orderItem.updateMany({
        where: {
          orderRoundId: roundId,
          kitchenStatus: KitchenItemStatus.READY,
        },
        data: {
          kitchenStatus: KitchenItemStatus.PICKED_UP,
          kitchenPickedUpAt: now,
        },
      });
      return;
    }

    if (itemStatus === KitchenItemStatus.DELIVERED) {
      await tx.orderItem.updateMany({
        where: {
          orderRoundId: roundId,
          kitchenStatus: {
            notIn: [KitchenItemStatus.DELIVERED, KitchenItemStatus.VOID],
          },
        },
        data: {
          kitchenStatus: KitchenItemStatus.DELIVERED,
          kitchenDeliveredAt: now,
        },
      });
      return;
    }

    await tx.orderItem.updateMany({
      where: {
        orderRoundId: roundId,
        kitchenStatus: {
          notIn: [KitchenItemStatus.DELIVERED, KitchenItemStatus.VOID],
        },
      },
      data: {
        kitchenStatus: KitchenItemStatus.VOID,
        kitchenVoidReason: reason?.trim() || null,
      },
    });
  }

  /** Refleja una transición de ticket en los artículos que contiene. */
  private async mirrorTicketStatusToItems(
    tx: Prisma.TransactionClient,
    orderItemIds: string[],
    roundId: string,
    status: KitchenTicketStatus,
    reason?: string,
  ) {
    if (orderItemIds.length === 0) return;

    const now = new Date();

    if (status === KitchenTicketStatus.PREPARING) {
      await tx.orderItem.updateMany({
        where: {
          id: { in: orderItemIds },
          kitchenStatus: KitchenItemStatus.PENDING,
        },
        data: {
          kitchenStatus: KitchenItemStatus.PREPARING,
          kitchenStartedAt: now,
        },
      });
      return;
    }

    if (status === KitchenTicketStatus.READY) {
      await tx.orderItem.updateMany({
        where: {
          id: { in: orderItemIds },
          kitchenStatus: {
            in: [KitchenItemStatus.PENDING, KitchenItemStatus.PREPARING],
          },
        },
        data: {
          kitchenStatus: KitchenItemStatus.READY,
          kitchenReadyAt: now,
        },
      });

      if (await this.usesTogetherPolicy(tx, roundId)) {
        await this.applyTogetherHold(tx, roundId);
      }
      return;
    }

    if (status === KitchenTicketStatus.PICKED_UP) {
      await tx.orderItem.updateMany({
        where: {
          id: { in: orderItemIds },
          kitchenStatus: KitchenItemStatus.READY,
        },
        data: {
          kitchenStatus: KitchenItemStatus.PICKED_UP,
          kitchenPickedUpAt: now,
        },
      });
      return;
    }

    if (status === KitchenTicketStatus.DELIVERED) {
      await tx.orderItem.updateMany({
        where: {
          id: { in: orderItemIds },
          kitchenStatus: {
            notIn: [KitchenItemStatus.DELIVERED, KitchenItemStatus.VOID],
          },
        },
        data: {
          kitchenStatus: KitchenItemStatus.DELIVERED,
          kitchenDeliveredAt: now,
        },
      });
      return;
    }

    await tx.orderItem.updateMany({
      where: {
        id: { in: orderItemIds },
        kitchenStatus: {
          notIn: [KitchenItemStatus.DELIVERED, KitchenItemStatus.VOID],
        },
      },
      data: {
        kitchenStatus: KitchenItemStatus.VOID,
        kitchenVoidReason: reason?.trim() || null,
      },
    });
  }

  /** ¿La sucursal de la ronda usa entrega conjunta? */
  private async usesTogetherPolicy(
    tx: Prisma.TransactionClient,
    roundId: string,
  ) {
    const round = await tx.orderRound.findUnique({
      where: { id: roundId },
      select: { order: { select: { branchId: true } } },
    });
    const branchId = round?.order.branchId;

    if (!branchId) return false;

    const branch = await tx.branch.findUnique({
      where: { id: branchId },
      select: { kitchenDeliveryPolicy: true },
    });

    return branch?.kitchenDeliveryPolicy === KitchenDeliveryPolicy.TOGETHER;
  }

  /** Recalcula el estado de una ronda a partir del estado de sus artículos. */
  /** Marca como recogidos solo los artículos que ya estaban listos. */
  private async pickupReadyItems(
    tx: Prisma.TransactionClient,
    roundId: string,
  ) {
    const now = new Date();

    await tx.orderItem.updateMany({
      where: {
        orderRoundId: roundId,
        kitchenStatus: KitchenItemStatus.READY,
      },
      data: {
        kitchenStatus: KitchenItemStatus.PICKED_UP,
        kitchenPickedUpAt: now,
      },
    });
  }

  private async syncRoundFromItems(
    tx: Prisma.TransactionClient,
    roundId: string,
    userId: string,
  ) {
    const [round, items] = await Promise.all([
      tx.orderRound.findUnique({
        where: { id: roundId },
        select: { id: true, status: true, readyAt: true, pickedUpAt: true },
      }),
      tx.orderItem.findMany({
        where: { orderRoundId: roundId },
        select: {
          kitchenStatus: true,
          kitchenStartedAt: true,
          kitchenReadyAt: true,
          kitchenPickedUpAt: true,
          kitchenDeliveredAt: true,
        },
      }),
    ]);

    if (!round) return null;

    const active = items.filter(
      (item) => item.kitchenStatus !== KitchenItemStatus.VOID,
    );
    let next: OrderRoundStatus;

    if (active.length === 0) {
      next = OrderRoundStatus.CANCELLED;
    } else if (
      active.every(
        (item) => item.kitchenStatus === KitchenItemStatus.DELIVERED,
      )
    ) {
      next = OrderRoundStatus.DELIVERED;
    } else if (
      active.every((item) =>
        ([
          KitchenItemStatus.PICKED_UP,
          KitchenItemStatus.DELIVERED,
        ] as KitchenItemStatus[]).includes(item.kitchenStatus),
      )
    ) {
      next = OrderRoundStatus.PICKED_UP;
    } else if (
      active.every((item) =>
        ([
          KitchenItemStatus.READY,
          KitchenItemStatus.PICKED_UP,
          KitchenItemStatus.DELIVERED,
        ] as KitchenItemStatus[]).includes(item.kitchenStatus),
      )
    ) {
      next = OrderRoundStatus.READY;
    } else if (
      active.some((item) =>
        ([
          KitchenItemStatus.PREPARING,
          KitchenItemStatus.READY,
          KitchenItemStatus.PICKED_UP,
          KitchenItemStatus.DELIVERED,
        ] as KitchenItemStatus[]).includes(item.kitchenStatus),
      )
    ) {
      next = OrderRoundStatus.PREPARING;
    } else {
      next = OrderRoundStatus.PENDING;
    }

    if (round.status === next) return next;

    // Una ronda ya declarada lista (o recogida) no retrocede porque un
    // artículo pendiente siga en cocina; el tablero la parte en dos tarjetas.
    if (
      (round.status === OrderRoundStatus.READY ||
        round.status === OrderRoundStatus.PICKED_UP) &&
      (next === OrderRoundStatus.PENDING ||
        next === OrderRoundStatus.PREPARING ||
        (round.status === OrderRoundStatus.PICKED_UP &&
          next === OrderRoundStatus.READY))
    ) {
      return round.status;
    }

    const started = items
      .map((item) => item.kitchenStartedAt)
      .filter((value): value is Date => value !== null);
    const ready = items
      .map((item) => item.kitchenReadyAt)
      .filter((value): value is Date => value !== null);
    const picked = items
      .map((item) => item.kitchenPickedUpAt)
      .filter((value): value is Date => value !== null);
    const delivered = items
      .map((item) => item.kitchenDeliveredAt)
      .filter((value): value is Date => value !== null);
    const now = new Date();

    await tx.orderRound.update({
      where: { id: roundId },
      data: {
        status: next,
        ...(started.length > 0
          ? { startedAt: new Date(Math.min(...started.map((v) => v.getTime()))) }
          : {}),
        ...(ready.length > 0 &&
        next !== OrderRoundStatus.PENDING &&
        !round.readyAt
          ? { readyAt: new Date(Math.max(...ready.map((v) => v.getTime()))) }
          : {}),
        ...(next === OrderRoundStatus.PICKED_UP
          ? {
              pickedUpAt: new Date(
                picked.length > 0
                  ? Math.max(...picked.map((v) => v.getTime()))
                  : now.getTime(),
              ),
            }
          : {}),
        ...(next === OrderRoundStatus.DELIVERED && !round.pickedUpAt
          ? {
              pickedUpAt: new Date(
                picked.length > 0
                  ? Math.max(...picked.map((v) => v.getTime()))
                  : now.getTime(),
              ),
            }
          : {}),
        ...(delivered.length > 0 && next === OrderRoundStatus.DELIVERED
          ? {
              deliveredAt: new Date(
                Math.max(...delivered.map((v) => v.getTime())),
              ),
            }
          : {}),
        ...(next === OrderRoundStatus.CANCELLED ? { cancelledAt: now } : {}),
      },
    });

    await tx.orderStatusHistory.create({
      data: {
        orderRoundId: roundId,
        previousStatus: round.status,
        newStatus: next,
        changedById: userId,
        reason: 'Actualizado por artículo',
      },
    });

    return next;
  }

  /** Recalcula el estado de un ticket de estación a partir de sus artículos. */
  private async recomputeTicketFromItems(
    tx: Prisma.TransactionClient,
    ticketId: string,
    user: JwtUser,
  ) {
    const ticket = await tx.kitchenTicket.findUnique({
      where: { id: ticketId },
      select: {
        id: true,
        status: true,
        startedAt: true,
        readyAt: true,
        deliveredAt: true,
        cancelledAt: true,
      },
    });

    if (!ticket) return null;

    const items = await tx.kitchenTicketItem.findMany({
      where: { ticketId },
      select: {
        status: true,
        orderItem: {
          select: {
            kitchenStartedAt: true,
            kitchenReadyAt: true,
            kitchenDeliveredAt: true,
          },
        },
      },
    });
    const active = items.filter(
      (item) => item.status !== KitchenItemStatus.VOID,
    );
    let next: KitchenTicketStatus;

    if (active.length === 0) {
      next = KitchenTicketStatus.CANCELLED;
    } else if (
      active.every((item) => item.status === KitchenItemStatus.DELIVERED)
    ) {
      next = KitchenTicketStatus.DELIVERED;
    } else if (
      active.every((item) =>
        ([
          KitchenItemStatus.READY,
          KitchenItemStatus.PICKED_UP,
          KitchenItemStatus.DELIVERED,
        ] as KitchenItemStatus[]).includes(item.status),
      )
    ) {
      next = KitchenTicketStatus.READY;
    } else if (
      active.some((item) =>
        ([
          KitchenItemStatus.PREPARING,
          KitchenItemStatus.READY,
          KitchenItemStatus.PICKED_UP,
          KitchenItemStatus.DELIVERED,
        ] as KitchenItemStatus[]).includes(item.status),
      )
    ) {
      next = KitchenTicketStatus.PREPARING;
    } else {
      next = KitchenTicketStatus.PENDING;
    }

    const now = new Date();
    const started = items
      .map((item) => item.orderItem.kitchenStartedAt)
      .filter((value): value is Date => value !== null);
    const ready = items
      .map((item) => item.orderItem.kitchenReadyAt)
      .filter((value): value is Date => value !== null);
    const delivered = items
      .map((item) => item.orderItem.kitchenDeliveredAt)
      .filter((value): value is Date => value !== null);

    if (ticket.status === next) {
      await tx.kitchenTicket.update({
        where: { id: ticketId },
        data: {
          ...(started.length > 0
            ? {
                startedAt: new Date(
                  Math.min(...started.map((v) => v.getTime())),
                ),
              }
            : {}),
          ...(ready.length > 0 && next !== KitchenTicketStatus.PENDING
            ? { readyAt: new Date(Math.max(...ready.map((v) => v.getTime()))) }
            : {}),
          ...(delivered.length > 0 && next === KitchenTicketStatus.DELIVERED
            ? {
                deliveredAt: new Date(
                  Math.max(...delivered.map((v) => v.getTime())),
                ),
              }
            : {}),
        },
      });
      return next;
    }

    await tx.kitchenTicket.update({
      where: { id: ticketId },
      data: {
        status: next,
        ...(next === KitchenTicketStatus.PREPARING && !ticket.startedAt
          ? { startedAt: now }
          : {}),
        ...(next === KitchenTicketStatus.READY ? { readyAt: now } : {}),
        ...(next === KitchenTicketStatus.DELIVERED ? { deliveredAt: now } : {}),
        ...(next === KitchenTicketStatus.CANCELLED
          ? { cancelledAt: now }
          : {}),
      },
    });

    await tx.kitchenTicketHistory.create({
      data: {
        ticketId,
        previousStatus: ticket.status,
        newStatus: next,
        changedById: user.sub,
        changedByName: user.email ?? user.sub,
        reason: 'Actualizado por artículo',
      },
    });

    return next;
  }

  /** Modo efectivo de la sucursal (para POS y cocina). */
  async kitchenMode(user: JwtUser, branchId: string | null) {
    if (!user.organizationId) {
      return {
        mode: KitchenMode.GENERAL,
        deliveryPolicy: KitchenDeliveryPolicy.TOGETHER,
      };
    }

    const effectiveBranchId = branchId ?? user.branchId ?? null;

    if (!effectiveBranchId) {
      return {
        mode: KitchenMode.GENERAL,
        deliveryPolicy: KitchenDeliveryPolicy.TOGETHER,
      };
    }

    const branch = await this.prisma.branch.findFirst({
      where: { id: effectiveBranchId, organizationId: user.organizationId },
      select: { kitchenMode: true, kitchenDeliveryPolicy: true },
    });

    return {
      mode: branch?.kitchenMode ?? KitchenMode.GENERAL,
      deliveryPolicy:
        branch?.kitchenDeliveryPolicy ?? KitchenDeliveryPolicy.TOGETHER,
    };
  }

  /** Cursos activos de la sucursal (modo Avanzado). */
  async kitchenCourses(user: JwtUser, branchId: string | null) {
    if (!user.organizationId) return [];

    const effectiveBranchId = branchId ?? user.branchId ?? null;

    if (!effectiveBranchId) return [];

    const branch = await this.prisma.branch.findFirst({
      where: { id: effectiveBranchId, organizationId: user.organizationId },
      select: { kitchenMode: true },
    });

    if (branch?.kitchenMode !== KitchenMode.ADVANCED) return [];

    return this.prisma.kitchenCourse.findMany({
      where: {
        organizationId: user.organizationId,
        isActive: true,
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, sortOrder: true },
    });
  }

  /** Estaciones activas para configurar el ruteo de un artículo. */
  async kitchenStations(user: JwtUser, branchId: string | null) {
    if (!user.organizationId) return [];

    const effectiveBranchId = branchId ?? user.branchId ?? null;

    if (!effectiveBranchId) return [];

    return this.prisma.kitchenStation.findMany({
      where: {
        organizationId: user.organizationId,
        branchId: effectiveBranchId,
        isActive: true,
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        code: true,
        color: true,
        slaMinutes: true,
      },
    });
  }

  /**
   * Tablero de tickets por estación (modo Avanzado).
   *
   * El alcance se resuelve en el servidor: ADMIN y meseros ven todo; un
   * `KITCHEN` con posición ve `kitchen.view.all` o solo sus estaciones.
   */
  async kitchenTickets(user: JwtUser, branchId: string | null) {
    const organizationId = user.organizationId;

    if (!organizationId) {
      return {
        mode: KitchenMode.GENERAL,
        stations: [],
        tickets: [],
        heldRounds: [],
        recentTickets: [],
      };
    }

    const effectiveBranchId = branchId ?? user.branchId ?? null;

    if (!effectiveBranchId) {
      return {
        mode: KitchenMode.GENERAL,
        stations: [],
        tickets: [],
        heldRounds: [],
        recentTickets: [],
      };
    }

    const branch = await this.prisma.branch.findFirst({
      where: { id: effectiveBranchId, organizationId },
      select: { id: true, kitchenMode: true },
    });

    if (!branch || branch.kitchenMode !== KitchenMode.ADVANCED) {
      return {
        mode: branch?.kitchenMode ?? KitchenMode.GENERAL,
        stations: [],
        tickets: [],
        heldRounds: [],
        recentTickets: [],
      };
    }

    const membership = await this.prisma.membership.findUnique({
      where: {
        userId_organizationId: { userId: user.sub, organizationId },
      },
      select: {
        id: true,
        kitchenPositionId: true,
        kitchenPosition: { select: { permissions: true } },
        kitchenAssignments: { select: { stationId: true } },
      },
    });

    const positionPermissions = membership?.kitchenPosition?.permissions ?? [];
    const isAdmin = user.roles.includes(Role.ADMIN);
    const isWaiter = user.roles.includes(Role.WAITER);
    const canViewAll =
      isAdmin || isWaiter || positionPermissions.includes('kitchen.view.all');

    if (!canViewAll && !membership?.kitchenPositionId) {
      return {
        mode: KitchenMode.ADVANCED,
        stations: [],
        tickets: [],
        heldRounds: [],
        recentTickets: [],
      };
    }

    const stationIds = canViewAll
      ? undefined
      : membership?.kitchenAssignments.map((assignment) => assignment.stationId) ??
        [];

    if (stationIds && stationIds.length === 0) {
      return {
        mode: KitchenMode.ADVANCED,
        stations: [],
        tickets: [],
        heldRounds: [],
        recentTickets: [],
      };
    }

    const recentCutoff = new Date(Date.now() - 4 * 60 * 60 * 1000);
    const [stations, tickets, heldRounds, recentTickets] = await Promise.all([
      this.prisma.kitchenStation.findMany({
        where: {
          organizationId,
          branchId: branch.id,
          isActive: true,
          ...(stationIds ? { id: { in: stationIds } } : {}),
        },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          name: true,
          code: true,
          color: true,
          sortOrder: true,
          slaMinutes: true,
        },
      }),
      this.prisma.kitchenTicket.findMany({
        where: {
          organizationId,
          branchId: branch.id,
          status: {
            in: [
              KitchenTicketStatus.PENDING,
              KitchenTicketStatus.PREPARING,
              KitchenTicketStatus.READY,
              KitchenTicketStatus.PICKED_UP,
            ],
          },
          ...(stationIds ? { stationId: { in: stationIds } } : {}),
        },
        orderBy: [{ createdAt: 'asc' }],
        include: kitchenTicketInclude,
      }),
      this.prisma.orderRound.findMany({
        where: {
          status: OrderRoundStatus.HELD,
          order: {
            organizationId,
            branchId: branch.id,
            status: OrderStatus.OPEN,
          },
        },
        orderBy: [{ createdAt: 'asc' }],
        select: {
          id: true,
          createdAt: true,
          sentAt: true,
          course: { select: { id: true, name: true } },
          order: {
            select: {
              id: true,
              tableNumber: true,
              channel: true,
              customerName: true,
            },
          },
          items: {
            select: {
              id: true,
              itemName: true,
              variantName: true,
              quantity: true,
              notes: true,
            },
          },
        },
      }),
      this.prisma.kitchenTicket.findMany({
        where: {
          organizationId,
          branchId: branch.id,
          status: {
            in: [KitchenTicketStatus.DELIVERED, KitchenTicketStatus.CANCELLED],
          },
          createdAt: { gte: recentCutoff },
          ...(stationIds ? { stationId: { in: stationIds } } : {}),
        },
        orderBy: [{ createdAt: 'desc' }],
        take: 20,
        include: kitchenTicketInclude,
      }),
    ]);

    // Las rondas priorizadas desde el POS se atienden primero en todas las
    // estaciones, sin cambiar el orden dentro del mismo grupo.
    tickets.sort((left, right) => {
      const leftPriority = left.orderRound.prioritizedAt ? 1 : 0;
      const rightPriority = right.orderRound.prioritizedAt ? 1 : 0;

      return (
        rightPriority - leftPriority ||
        left.createdAt.getTime() - right.createdAt.getTime()
      );
    });

    return {
      mode: KitchenMode.ADVANCED,
      stations,
      tickets,
      heldRounds,
      recentTickets,
    };
  }

  /**
   * Cambia el estado de un ticket de estación.
   *
   * - Cocina (KITCHEN) inicia y marca listo en sus estaciones.
   * - El mesero (WAITER) recoge en el pase y entrega en la mesa.
   * - El agregado de la ronda se recalcula después de cada cambio.
   */
  async transitionKitchenTicket(
    user: JwtUser,
    ticketId: string,
    dto: TransitionKitchenTicketDto,
  ) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const ticket = await this.prisma.kitchenTicket.findFirst({
      where: { id: ticketId, organizationId: user.organizationId },
      include: {
        station: { select: { id: true, name: true } },
        items: { select: { orderItemId: true } },
        orderRound: {
          select: {
            id: true,
            orderId: true,
            sentById: true,
            order: {
              select: {
                tableNumber: true,
                isTakeaway: true,
                branchId: true,
                channel: true,
                status: true,
                total: true,
                userId: true,
              },
            },
          },
        },
      },
    });

    if (!ticket) throw new NotFoundException('Ticket no encontrado');

    const branch = ticket.branchId
      ? await this.prisma.branch.findFirst({
          where: { id: ticket.branchId, organizationId: user.organizationId },
          select: { kitchenMode: true },
        })
      : null;

    if (branch?.kitchenMode !== KitchenMode.ADVANCED) {
      throw new BadRequestException(
        'El ticket pertenece a una sucursal en modo General',
      );
    }

    const membership = await this.prisma.membership.findUnique({
      where: {
        userId_organizationId: {
          userId: user.sub,
          organizationId: user.organizationId,
        },
      },
      select: {
        id: true,
        kitchenPositionId: true,
        kitchenPosition: { select: { permissions: true } },
        kitchenAssignments: { select: { stationId: true } },
      },
    });

    const positionPermissions = membership?.kitchenPosition?.permissions ?? [];
    const isAdmin = user.roles.includes(Role.ADMIN);
    const isWaiter = user.roles.includes(Role.WAITER);
    const isPickup =
      dto.status === KitchenTicketStatus.PICKED_UP ||
      dto.status === KitchenTicketStatus.DELIVERED;

    if (isPickup) {
      const allowed =
        isAdmin ||
        isWaiter ||
        (dto.status === KitchenTicketStatus.PICKED_UP
          ? positionPermissions.includes('kitchen.pickup')
          : positionPermissions.includes('kitchen.deliver'));

      if (!allowed) {
        throw new ForbiddenException(
          'Solo el mesero puede recoger o entregar un ticket',
        );
      }
    } else {
      const allowed =
        isAdmin ||
        (dto.status === KitchenTicketStatus.PREPARING &&
          positionPermissions.includes('kitchen.transition.start')) ||
        (dto.status === KitchenTicketStatus.READY &&
          (positionPermissions.includes('kitchen.transition.ready') ||
            positionPermissions.includes('kitchen.expo'))) ||
        (dto.status === KitchenTicketStatus.CANCELLED &&
          positionPermissions.includes('kitchen.void'));

      if (!allowed) {
        throw new ForbiddenException(
          'No tienes permiso para operar este ticket',
        );
      }

      if (
        !isAdmin &&
        !positionPermissions.includes('kitchen.view.all')
      ) {
        if (!membership?.kitchenPositionId) {
          throw new ForbiddenException(
            'Configura tu puesto de cocina para operar estaciones',
          );
        }

        const assigned = membership.kitchenAssignments.some(
          (assignment) => assignment.stationId === ticket.stationId,
        );

        if (!assigned) {
          throw new ForbiddenException(
            'Este ticket pertenece a otra estación',
          );
        }
      }
    }

    if (!TICKET_TRANSITIONS[ticket.status].includes(dto.status)) {
      throw new BadRequestException(
        `No se puede pasar de ${ticket.status} a ${dto.status}`,
      );
    }

    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.kitchenTicket.updateMany({
        where: { id: ticketId, status: ticket.status },
        data: {
          status: dto.status,
          ...(dto.status === KitchenTicketStatus.PREPARING
            ? { startedAt: now }
            : {}),
          ...(dto.status === KitchenTicketStatus.READY
            ? { readyAt: now }
            : {}),
          ...(dto.status === KitchenTicketStatus.PICKED_UP
            ? { pickedUpAt: now }
            : {}),
          ...(dto.status === KitchenTicketStatus.DELIVERED
            ? { deliveredAt: now }
            : {}),
          ...(dto.status === KitchenTicketStatus.CANCELLED
            ? { cancelledAt: now, cancelReason: dto.reason?.trim() || null }
            : {}),
          ...(dto.status === KitchenTicketStatus.PREPARING &&
          !ticket.assignedMembershipId &&
          membership?.id
            ? { assignedMembershipId: membership.id }
            : {}),
        },
      });

      if (claimed.count === 0) {
        throw new ConflictException(
          'El ticket ya cambió de estado; recarga el tablero',
        );
      }

      const itemStatus =
        dto.status === KitchenTicketStatus.CANCELLED
          ? KitchenItemStatus.VOID
          : (dto.status as unknown as KitchenItemStatus);

      await tx.kitchenTicketItem.updateMany({
        where: { ticketId },
        data: {
          status: itemStatus,
          ...(dto.status === KitchenTicketStatus.CANCELLED
            ? { voidReason: dto.reason?.trim() || null }
            : {}),
        },
      });

      await this.mirrorTicketStatusToItems(
        tx,
        ticket.items.map((item) => item.orderItemId),
        ticket.orderRoundId,
        dto.status,
        dto.reason,
      );

      await tx.kitchenTicketHistory.create({
        data: {
          ticketId,
          previousStatus: ticket.status,
          newStatus: dto.status,
          changedById: user.sub,
          changedByName: user.email ?? user.sub,
          reason: dto.reason?.trim() || null,
        },
      });

      let warnings: ConsumptionWarning[] = [];

      if (
        dto.status === KitchenTicketStatus.PREPARING &&
        !ticket.startedAt
      ) {
        warnings = await this.consumeRound(
          tx,
          user.organizationId,
          user.sub,
          {
            tableNumber: ticket.orderRound.order.tableNumber,
            isTakeaway: ticket.orderRound.order.isTakeaway,
            branchId: ticket.orderRound.order.branchId,
          },
          ticket.orderRoundId,
          {
            orderItemIds: ticket.items.map((item) => item.orderItemId),
          },
        );
      }

      const roundStatus = await this.syncRoundFromItems(
        tx,
        ticket.orderRoundId,
        user.sub,
      );

      const orderClosed =
        dto.status === KitchenTicketStatus.DELIVERED ||
        dto.status === KitchenTicketStatus.CANCELLED
          ? await this.maybeAutoClosePaidOrder(
              tx,
              ticket.orderRound.orderId,
              user.sub,
            )
          : false;

      const updated = await tx.kitchenTicket.findUniqueOrThrow({
        where: { id: ticketId },
        include: kitchenTicketInclude,
      });

      return { updated, warnings, roundStatus, orderClosed };
    });

    if (result.orderClosed) {
      this.events.publish({
        type: 'ORDER_CLOSED',
        organizationId: user.organizationId,
        branchId: ticket.branchId,
        orderId: ticket.orderRound.orderId,
      });
    }

    this.events.publish({
      type: 'ROUND_UPDATED',
      organizationId: user.organizationId,
      branchId: ticket.branchId,
      orderId: ticket.orderRound.orderId,
      roundId: ticket.orderRoundId,
      status: result.roundStatus ?? undefined,
      userId: ticket.orderRound.sentById ?? ticket.orderRound.order.userId,
      tableNumber: ticket.orderRound.order.tableNumber,
      notifyReady: result.roundStatus === OrderRoundStatus.READY,
    });

    return {
      ...result.updated,
      warnings: result.warnings,
      roundStatus: result.roundStatus,
    };
  }

  /**
   * Cierra una cuenta pagada que quedó abierta.
   *
   * El cierre normal ocurre al confirmar el pago; este respaldo se ejecuta al
   * entregar o cancelar tickets para cuentas que se pagaron antes del cierre
   * automático. Exige que no queden rondas activas ni cobros pendientes.
   */
  private async maybeAutoClosePaidOrder(
    tx: Prisma.TransactionClient,
    orderId: string,
    userId: string,
  ) {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        total: true,
        organizationId: true,
      },
    });

    if (!order || order.status !== OrderStatus.OPEN) {
      return false;
    }

    const activeRounds = await tx.orderRound.count({
      where: {
        orderId,
        status: { in: ACTIVE_ROUND_STATUSES },
      },
    });

    if (activeRounds > 0) return false;

    // Un cobro sin confirmar tampoco permite cerrar: primero se resuelve.
    const pendingPayments = await tx.payment.count({
      where: { orderId, status: PaymentStatus.PENDING },
    });

    if (pendingPayments > 0) return false;

    const paid = await tx.payment.aggregate({
      where: { orderId, status: PaymentStatus.CONFIRMED },
      _sum: { amount: true },
    });

    if ((paid._sum.amount ?? new Prisma.Decimal(0)).lt(order.total)) {
      return false;
    }

    const claimed = await tx.order.updateMany({
      where: { id: orderId, status: OrderStatus.OPEN },
      data: { status: OrderStatus.CLOSED, closedAt: new Date() },
    });

    if (claimed.count === 0) return false;

    await tx.auditLog.create({
      data: {
        organizationId: order.organizationId,
        userId,
        action: 'order.closed',
        entity: 'Order',
        entityId: orderId,
        newValues: { total: order.total.toFixed(2), automatic: true },
      },
    });

    await this.groups.closeIfSettledInTransaction(tx, orderId);

    return true;
  }

  /**
   * Valida un ticket en el pase/expo. No cambia el estado de preparación:
   * agrega la marca de calidad y el responsable para el handoff.
   */
  async expoValidateTicket(user: JwtUser, ticketId: string) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const ticket = await this.prisma.kitchenTicket.findFirst({
      where: { id: ticketId, organizationId: user.organizationId },
      include: {
        station: { select: { id: true, name: true } },
        orderRound: {
          select: { id: true, orderId: true, order: { select: { branchId: true } } },
        },
      },
    });

    if (!ticket) throw new NotFoundException('Ticket no encontrado');

    const branch = ticket.branchId
      ? await this.prisma.branch.findFirst({
          where: { id: ticket.branchId, organizationId: user.organizationId },
          select: { kitchenMode: true },
        })
      : null;

    if (branch?.kitchenMode !== KitchenMode.ADVANCED) {
      throw new BadRequestException('La sucursal no usa cocina Avanzada');
    }

    if (ticket.expoAt) {
      return this.prisma.kitchenTicket.findUniqueOrThrow({
        where: { id: ticketId },
        include: kitchenTicketInclude,
      });
    }

    if (
      ticket.status !== KitchenTicketStatus.READY &&
      ticket.status !== KitchenTicketStatus.PICKED_UP
    ) {
      throw new BadRequestException(
        'El ticket todavía no está listo en la estación',
      );
    }

    const membership = await this.prisma.membership.findUnique({
      where: {
        userId_organizationId: {
          userId: user.sub,
          organizationId: user.organizationId,
        },
      },
      select: {
        id: true,
        kitchenPositionId: true,
        kitchenPosition: { select: { permissions: true } },
        kitchenAssignments: { select: { stationId: true } },
      },
    });

    const permissions = membership?.kitchenPosition?.permissions ?? [];
    const isAdmin = user.roles.includes(Role.ADMIN);
    const canExpo = isAdmin || permissions.includes('kitchen.expo');

    if (!canExpo) {
      throw new ForbiddenException(
        'No tienes permiso para validar tickets en el pase',
      );
    }

    if (
      !isAdmin &&
      !permissions.includes('kitchen.view.all') &&
      !membership?.kitchenAssignments.some(
        (assignment) => assignment.stationId === ticket.stationId,
      )
    ) {
      throw new ForbiddenException('Este ticket pertenece a otra estación');
    }

    const now = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.kitchenTicket.update({
        where: { id: ticketId },
        data: {
          expoAt: now,
          expoValidatedById: user.sub,
          expoValidatedByName: user.email ?? user.sub,
        },
      });

      await tx.kitchenTicketHistory.create({
        data: {
          ticketId,
          previousStatus: ticket.status,
          newStatus: ticket.status,
          changedById: user.sub,
          changedByName: user.email ?? user.sub,
          reason: 'Validado en pase',
        },
      });

      return tx.kitchenTicket.findUniqueOrThrow({
        where: { id: ticketId },
        include: kitchenTicketInclude,
      });
    });

    return updated;
  }

  /** Historial detallado de un ticket (auditoría). */
  async ticketHistory(user: JwtUser, ticketId: string) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const ticket = await this.prisma.kitchenTicket.findFirst({
      where: { id: ticketId, organizationId: user.organizationId },
      select: { id: true, stationId: true },
    });

    if (!ticket) throw new NotFoundException('Ticket no encontrado');

    if (!user.roles.includes(Role.ADMIN) && !user.roles.includes(Role.WAITER)) {
      const membership = await this.prisma.membership.findUnique({
        where: {
          userId_organizationId: {
            userId: user.sub,
            organizationId: user.organizationId,
          },
        },
        select: {
          kitchenPositionId: true,
          kitchenPosition: { select: { permissions: true } },
          kitchenAssignments: { select: { stationId: true } },
        },
      });

      const permissions = membership?.kitchenPosition?.permissions ?? [];

      if (
        !membership?.kitchenPositionId ||
        (!permissions.includes('kitchen.view.all') &&
          !membership.kitchenAssignments.some(
            (assignment) => assignment.stationId === ticket.stationId,
          ))
      ) {
        throw new ForbiddenException(
          'No tienes permiso para ver el historial de este ticket',
        );
      }
    }

    return this.prisma.kitchenTicketHistory.findMany({
      where: { ticketId },
      orderBy: { changedAt: 'asc' },
    });
  }

  /**
   * Rehace un ticket de estación: crea uno nuevo con los mismos ítems en la
   * misma estación y lo deja pendiente. La ronda se recalcula sola.
   */
  async refireKitchenTicket(user: JwtUser, ticketId: string) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const ticket = await this.prisma.kitchenTicket.findFirst({
      where: { id: ticketId, organizationId: user.organizationId },
      include: {
        items: { select: { id: true, orderItemId: true } },
        orderRound: {
          select: {
            id: true,
            orderId: true,
            order: { select: { branchId: true } },
          },
        },
      },
    });

    if (!ticket) throw new NotFoundException('Ticket no encontrado');

    const branch = ticket.branchId
      ? await this.prisma.branch.findFirst({
          where: { id: ticket.branchId, organizationId: user.organizationId },
          select: { kitchenMode: true },
        })
      : null;

    if (branch?.kitchenMode !== KitchenMode.ADVANCED) {
      throw new BadRequestException('La sucursal no usa cocina Avanzada');
    }

    const membership = await this.prisma.membership.findUnique({
      where: {
        userId_organizationId: {
          userId: user.sub,
          organizationId: user.organizationId,
        },
      },
      select: {
        id: true,
        kitchenPositionId: true,
        kitchenPosition: { select: { permissions: true } },
        kitchenAssignments: { select: { stationId: true } },
      },
    });

    const permissions = membership?.kitchenPosition?.permissions ?? [];
    const isAdmin = user.roles.includes(Role.ADMIN);
    const canRefire = isAdmin || permissions.includes('kitchen.refire');

    if (!canRefire) {
      throw new ForbiddenException('No tienes permiso para rehacer tickets');
    }

    if (
      !isAdmin &&
      !permissions.includes('kitchen.view.all') &&
      !membership?.kitchenAssignments.some(
        (assignment) => assignment.stationId === ticket.stationId,
      )
    ) {
      throw new ForbiddenException('Este ticket pertenece a otra estación');
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const replica = await tx.kitchenTicket.create({
        data: {
          organizationId: user.organizationId!,
          branchId: ticket.branchId,
          orderRoundId: ticket.orderRoundId,
          stationId: ticket.stationId,
          status: KitchenTicketStatus.PENDING,
          items: {
            create: ticket.items.map((item) => ({
              orderItemId: item.orderItemId,
              refiredFromId: item.id,
            })),
          },
        },
        include: kitchenTicketInclude,
      });

      await tx.kitchenTicketHistory.create({
        data: {
          ticketId: replica.id,
          previousStatus: null,
          newStatus: KitchenTicketStatus.PENDING,
          changedById: user.sub,
          changedByName: user.email ?? user.sub,
          reason: 'Refire',
        },
      });

      await tx.orderItem.updateMany({
        where: { id: { in: ticket.items.map((item) => item.orderItemId) } },
        data: {
          kitchenStatus: KitchenItemStatus.PENDING,
          kitchenStartedAt: null,
          kitchenReadyAt: null,
          kitchenHeldAt: null,
          kitchenReleasedAt: null,
          kitchenDeliveredAt: null,
          kitchenVoidReason: null,
        },
      });

      await this.syncRoundFromItems(tx, ticket.orderRoundId, user.sub);

      return replica;
    });

    this.events.publish({
      type: 'ROUND_UPDATED',
      organizationId: user.organizationId,
      branchId: ticket.branchId,
      orderId: ticket.orderRound.orderId,
      roundId: ticket.orderRoundId,
      status: OrderRoundStatus.PENDING,
    });

    return created;
  }

  /** Recalcula el estado agregado de la ronda a partir de sus tickets. */  private async syncRoundFromTickets(
    tx: Prisma.TransactionClient,
    roundId: string,
    userId: string,
  ) {
    const tickets = await tx.kitchenTicket.findMany({
      where: { orderRoundId: roundId },
      select: { status: true },
    });

    if (tickets.length === 0) return null;

    const statuses = tickets.map((ticket) => ticket.status);
    let next: OrderRoundStatus;

    if (
      statuses.every(
        (status) =>
          status === KitchenTicketStatus.DELIVERED ||
          status === KitchenTicketStatus.CANCELLED,
      )
    ) {
      next = statuses.every(
        (status) => status === KitchenTicketStatus.CANCELLED,
      )
        ? OrderRoundStatus.CANCELLED
        : OrderRoundStatus.DELIVERED;
    } else if (
      statuses.every((status) =>
        (
          [
            KitchenTicketStatus.PICKED_UP,
            KitchenTicketStatus.DELIVERED,
            KitchenTicketStatus.CANCELLED,
          ] as KitchenTicketStatus[]
        ).includes(status),
      )
    ) {
      next = OrderRoundStatus.PICKED_UP;
    } else if (
      statuses.every((status) =>
        (
          [
            KitchenTicketStatus.READY,
            KitchenTicketStatus.PICKED_UP,
            KitchenTicketStatus.DELIVERED,
            KitchenTicketStatus.CANCELLED,
          ] as KitchenTicketStatus[]
        ).includes(status),
      )
    ) {
      next = OrderRoundStatus.READY;
    } else if (
      statuses.some((status) =>
        (
          [
            KitchenTicketStatus.PREPARING,
            KitchenTicketStatus.READY,
            KitchenTicketStatus.PICKED_UP,
            KitchenTicketStatus.DELIVERED,
          ] as KitchenTicketStatus[]
        ).includes(status),
      )
    ) {
      next = OrderRoundStatus.PREPARING;
    } else {
      next = OrderRoundStatus.PENDING;
    }

    const round = await tx.orderRound.findUnique({
      where: { id: roundId },
      select: { status: true, pickedUpAt: true },
    });

    if (!round || round.status === next) return next;

    if (
      (round.status === OrderRoundStatus.READY ||
        round.status === OrderRoundStatus.PICKED_UP) &&
      (next === OrderRoundStatus.PENDING ||
        next === OrderRoundStatus.PREPARING ||
        (round.status === OrderRoundStatus.PICKED_UP &&
          next === OrderRoundStatus.READY))
    ) {
      return round.status;
    }

    const now = new Date();

    await tx.orderRound.update({
      where: { id: roundId },
      data: {
        status: next,
        ...(next === OrderRoundStatus.PREPARING
          ? { startedAt: now }
          : next === OrderRoundStatus.READY
            ? { readyAt: now }
            : next === OrderRoundStatus.PICKED_UP
              ? { pickedUpAt: now }
              : next === OrderRoundStatus.DELIVERED
                ? { deliveredAt: now, ...(round.pickedUpAt ? {} : { pickedUpAt: now }) }
                : next === OrderRoundStatus.CANCELLED
                  ? { cancelledAt: now }
                  : {}),
      },
    });

    await tx.orderStatusHistory.create({
      data: {
        orderRoundId: roundId,
        previousStatus: round.status,
        newStatus: next,
        changedById: userId,
        reason: 'Actualización por ticket de estación',
      },
    });

    return next;
  }

  /**
   * Rondas activas enriquecidas con el estimado y la prioridad sugerida.
   *
   * La prioridad se calcula en el servidor para que el tablero no tenga que
   * repetir las reglas; el cliente solo vuelve a pedirlas por SSE o sondeo.
   */
  private async enrichedKitchenRounds(
    organizationId: string | null,
    branchId: string | null = null,
  ) {
    const [rounds, settings] = await Promise.all([
      this.prisma.orderRound.findMany({
        where: {
          order: {
            organizationId: organizationId,
            ...(branchId ? { branchId } : {}),
          },
          status: {
            in: ACTIVE_ROUND_STATUSES.filter(
              (status) => status !== OrderRoundStatus.PENDING_PAYMENT,
            ),
          },
        },
        include: kitchenInclude,
        orderBy: [{ sentAt: 'asc' }, { createdAt: 'asc' }],
      }),
      this.kitchen.settings(organizationId, branchId),
    ]);

    const now = Date.now();
    const enriched = rounds.map((round) => {
      const estimateMinutes =
        round.estimatedMinutes ?? settings.effectiveMinutes;
      const sentAt = round.sentAt ?? round.createdAt;
      const stageStartedAt =
        round.status === OrderRoundStatus.READY
          ? round.readyAt ?? round.startedAt ?? sentAt
          : round.status === OrderRoundStatus.PREPARING
            ? round.startedAt ?? sentAt
            : sentAt;

      const stageMinutes = Math.max(
        0,
        Math.floor((now - stageStartedAt.getTime()) / 60_000),
      );
      const waitMinutes = Math.max(
        0,
        Math.floor((now - sentAt.getTime()) / 60_000),
      );
      const items = round.items.reduce(
        (sum, item) => sum + item.quantity,
        0,
      );
      const actionable =
        round.status === OrderRoundStatus.PENDING ||
        round.status === OrderRoundStatus.PREPARING;
      const prioritized = round.prioritizedAt !== null;
      const urgency = actionable
        ? estimateMinutes > 0
          ? stageMinutes / estimateMinutes
          : 0
        : 0;
      const priority: PrepPriority = actionable
        ? prepPriority(urgency)
        : 'on_time';
      const score = actionable
        ? Math.round(
            urgency * 100 + waitMinutes * 0.4 + items * 0.3,
          ) + (prioritized ? 10_000 : 0)
        : 0;
      const reasons: string[] = [];

      if (prioritized) {
        reasons.push('Priorizada desde el POS');
      }

      if (priority === 'late') {
        reasons.push(
          `Lleva ${stageMinutes} min de ${estimateMinutes} estimados`,
        );
      } else if (priority === 'at_risk') {
        reasons.push(
          `Cerca del estimado (${stageMinutes}/${estimateMinutes} min)`,
        );
      }

      if (waitMinutes >= estimateMinutes && waitMinutes > 0) {
        reasons.push(`Espera ${waitMinutes} min desde el envío`);
      }

      if (items >= 6) reasons.push(`${items} artículos`);

      return {
        ...round,
        estimateMinutes,
        estimateFromSnapshot: round.estimatedMinutes !== null,
        prioritized,
        stageMinutes,
        waitMinutes,
        itemCount: items,
        urgency: Math.round(urgency * 100) / 100,
        priority,
        score,
        reasons,
        estimatedReadyAt: new Date(
          (round.startedAt ?? sentAt).getTime() + estimateMinutes * 60_000,
        ).toISOString(),
      };
    });

    const ranked = enriched
      .filter(
        (round) =>
          round.status === OrderRoundStatus.PENDING ||
          round.status === OrderRoundStatus.PREPARING,
      )
      .sort((left, right) => right.score - left.score);
    const rankById = new Map(
      ranked.map((round, index) => [round.id, index + 1]),
    );

    return enriched.map((round) => ({
      ...round,
      suggestedRank: rankById.get(round.id) ?? null,
    }));
  }

  // --------------------------------------------------------------------------
  // Interno
  // --------------------------------------------------------------------------

  /**
   * Añade el importe cobrado y el saldo a una cuenta.
   *
   * Solo cuentan los pagos CONFIRMADOS: un pago pendiente no reduce el saldo
   * (`plan.md` §6.8).
   */
  private withBalance<
    T extends {
      total: Prisma.Decimal;
      payments: Array<{ amount: Prisma.Decimal; status: PaymentStatus }>;
    },
  >(order: T) {
    const paid = order.payments
      .filter((payment) => payment.status === PaymentStatus.CONFIRMED)
      .reduce(
        (sum, payment) => sum.plus(payment.amount),
        new Prisma.Decimal(0),
      );

    return {
      ...order,
      paidTotal: paid.toFixed(2),
      balance: order.total.minus(paid).toFixed(2),
    };
  }

  private async getOrderRow(organizationId: string | null, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, organizationId },
      select: {
        id: true,
        status: true,
        tableNumber: true,
        partySize: true,
        isTakeaway: true,
        channel: true,
        customerName: true,
        branchId: true,
        userId: true,
        total: true,
        pricesIncludeTax: true,
        organization: { select: { taxRate: true } },
        branch: { select: { kitchenMode: true } },
      },
    });

    if (!order) {
      throw new NotFoundException('Pedido no encontrado');
    }

    return order;
  }

  /**
   * Valida líneas contra el catálogo y calcula precios e impuesto.
   *
   * Si `pricesIncludeTax` es true, el precio capturado es final y el impuesto
   * se extrae; si es false, el precio es neto y el impuesto se suma.
   * `OrderItem.subtotal` conserva siempre el bruto con impuesto.
   */
  async buildItems(
    organizationId: string | null,
    items: RoundItemDto[],
    defaultTaxRate: Prisma.Decimal,
    pricesIncludeTax: boolean,
    fallbackMinutesPromise: Promise<number>,
  ) {
    const itemIds = [...new Set(items.map((line) => line.itemId))];

    const catalogItems = await this.prisma.item.findMany({
      where: { id: { in: itemIds }, organizationId },
      include: {
        variants: true,
        extras: true,
        ingredientExclusions: true,
        optionGroups: {
          orderBy: { sortOrder: 'asc' },
          include: {
            group: { select: { id: true, name: true, isActive: true } },
            values: {
              orderBy: [{ sortOrder: 'asc' }, { value: { name: 'asc' } }],
              include: {
                value: {
                  select: {
                    id: true,
                    name: true,
                    kitchenLabel: true,
                    isNoOption: true,
                    isActive: true,
                  },
                },
              },
            },
          },
        },
        promotions: { where: { isActive: true } },
        comboComponents: {
          include: {
            componentItem: {
              select: {
                id: true,
                name: true,
                price: true,
                prepMinutes: true,
                optionGroups: {
                  orderBy: { sortOrder: 'asc' },
                  include: {
                    group: {
                      select: { id: true, name: true, isActive: true },
                    },
                    values: {
                      orderBy: [
                        { sortOrder: 'asc' },
                        { value: { name: 'asc' } },
                      ],
                      include: {
                        value: {
                          select: {
                            id: true,
                            name: true,
                            kitchenLabel: true,
                            isNoOption: true,
                            isActive: true,
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            variant: { select: { id: true, name: true, priceAdjust: true } },
          },
        },
      },
    });

    const byId = new Map(catalogItems.map((item) => [item.id, item]));

    const selections: Array<{
      itemId: string;
      itemName: string;
      groupId: string;
      groupName: string;
      valueId: string;
      valueName: string;
      quantity: number;
      isDefault: boolean;
    }> = [];

    const rows = items.map((line) => {
      const item = byId.get(line.itemId);

      if (!item) {
        throw new BadRequestException(
          'Uno de los artículos del pedido no existe en el catálogo',
        );
      }

      if (!item.isActive) {
        throw new BadRequestException(`${item.name} está desactivado`);
      }

      const variant = line.variantId
        ? item.variants.find((candidate) => candidate.id === line.variantId)
        : undefined;

      if (line.variantId && !variant) {
        throw new BadRequestException(
          `La variante no pertenece a ${item.name}`,
        );
      }

      if (variant && !variant.isActive) {
        throw new BadRequestException(
          `La variante ${variant.name} está desactivada`,
        );
      }

      const extras = (line.extras ?? []).map((selection) => {
        const extra = item.extras.find(
          (candidate) => candidate.id === selection.extraId,
        );

        if (!extra) {
          throw new BadRequestException(
            `El extra no pertenece a ${item.name}`,
          );
        }

        if (!extra.isActive) {
          throw new BadRequestException(
            `El extra ${extra.name} está desactivado`,
          );
        }

        return extra;
      });

      const exclusions = (line.excludedIngredientIds ?? []).map(
        (ingredientId) => {
          const allowed = item.ingredientExclusions.some(
            (exclusion) => exclusion.ingredientId === ingredientId,
          );

          if (!allowed) {
            throw new BadRequestException(
              `Ese ingrediente no se puede quitar de ${item.name}`,
            );
          }

          return { ingredientId };
        },
      );

      const quantity = line.quantity ?? 1;
      const ownSelections = (line.options ?? []).filter(
        (selection) => !selection.comboComponentId,
      );
      const options = this.resolveItemOptions(item, ownSelections).map(
        (option) => ({
          ...option,
          comboComponentId: null as string | null,
          componentName: null as string | null,
        }),
      );

      const components = item.comboComponents ?? [];
      const componentSelections = new Map<string, RoundItemOptionDto[]>();

      for (const selection of line.options ?? []) {
        if (!selection.comboComponentId) continue;

        const list = componentSelections.get(selection.comboComponentId) ?? [];
        list.push(selection);
        componentSelections.set(selection.comboComponentId, list);
      }

      const componentIds = new Set(components.map((component) => component.id));

      for (const componentId of componentSelections.keys()) {
        if (!componentIds.has(componentId)) {
          throw new BadRequestException(
            `La opción elegida no pertenece a ${item.name}`,
          );
        }
      }

      for (const component of components) {
        const componentOptions = this.resolveItemOptions(
          {
            name: `${item.name} · ${component.componentItem.name}`,
            optionGroups: component.componentItem.optionGroups,
          },
          componentSelections.get(component.id) ?? [],
        );

        for (const option of componentOptions) {
          options.push({
            ...option,
            groupName: `${component.componentItem.name} · ${option.groupName}`,
            comboComponentId: component.id,
            componentName: component.componentItem.name,
          });
        }
      }

      for (const option of options) {
        selections.push({
          itemId: item.id,
          itemName: item.name,
          groupId: option.groupId,
          groupName: option.groupName,
          valueId: option.valueId,
          valueName: option.valueName,
          quantity,
          isDefault: option.isDefault,
        });
      }

      const unitPrice = options.reduce(
        (sum, option) => sum.plus(option.priceDelta),
        extras.reduce(
          (sum, extra) => sum.plus(extra.price),
          item.price.plus(variant?.priceAdjust ?? 0),
        ),
      );

      const gross = unitPrice.times(quantity).toDecimalPlaces(2);
      const promotion = item.isCombo
        ? this.resolveComboPromotion(
            item.promotions,
            item.comboComponents,
            unitPrice,
            quantity,
          )
        : null;
      const discountAmount = promotion?.discount ?? new Prisma.Decimal(0);
      // `net` es el importe después del descuento y antes de impuesto.
      const net = gross.minus(discountAmount).toDecimalPlaces(2);
      const taxRate = item.taxRate ?? defaultTaxRate;
      let taxAmount = new Prisma.Decimal(0);
      let subtotal = net;

      if (taxRate.gt(0)) {
        if (pricesIncludeTax) {
          // El precio capturado ya trae impuesto: se separa del bruto.
          taxAmount = net
            .minus(net.dividedBy(taxRate.plus(1)))
            .toDecimalPlaces(2);
        } else {
          // El precio capturado es neto: el impuesto se suma al cobrar.
          taxAmount = net.times(taxRate).toDecimalPlaces(2);
          subtotal = net.plus(taxAmount).toDecimalPlaces(2);
        }
      }

      return {
        itemId: item.id,
        itemVariantId: variant?.id ?? null,
        itemName: item.name,
        variantName: variant?.name ?? null,
        itemPrice: unitPrice.toDecimalPlaces(2),
        taxRate,
        taxAmount,
        quantity,
        notes: line.notes?.trim() || null,
        subtotal,
        discountAmount,
        promotionId: promotion?.id ?? null,
        promotionName: promotion?.name ?? null,
        promotionType: promotion?.type ?? null,
        guestId: line.guestId?.trim() || null,
        extras: {
          create: extras.map((extra) => ({
            itemExtraId: extra.id,
            extraName: extra.name,
            extraPrice: extra.price,
          })),
        },
        options: {
          create: options.map((option) => ({
            itemOptionValueId: option.itemOptionValueId,
            groupName: option.groupName,
            optionName: option.optionName,
            kitchenLabel: option.kitchenLabel,
            priceDelta: option.priceDelta,
            comboComponentId: option.comboComponentId,
            componentName: option.componentName,
          })),
        },
        exclusions: { create: exclusions },
      };
    });

    const fallbackMinutes = await fallbackMinutesPromise;
    const comboMinutes = new Map<string, number>();

    for (const item of catalogItems) {
      if (!item.isCombo || item.comboComponents.length === 0) continue;

      let minutes = 0;

      for (const component of item.comboComponents) {
        minutes = Math.max(
          minutes,
          component.componentItem.prepMinutes ?? fallbackMinutes,
        );
      }

      comboMinutes.set(item.id, minutes);
    }

    const lineMinutes = items.map((line) => {
      const item = byId.get(line.itemId);

      if (!item) return fallbackMinutes;
      if (item.prepMinutes !== null) return item.prepMinutes;
      if (item.isCombo) return comboMinutes.get(item.id) ?? fallbackMinutes;

      return fallbackMinutes;
    });
    const estimatedMinutes = estimatePrepMinutes({
      lineMinutes,
      distinctLines: itemIds.length,
    });

    return {
      items: rows.map((row, index) => ({
        ...row,
        prepMinutes: lineMinutes[index] ?? fallbackMinutes,
      })),
      selections,
      estimatedMinutes,
    };
  }

  /**
   * Resuelve la selección de opciones de una línea.
   *
   * Si el cliente no manda nada para un grupo se aplican las opciones por
   * defecto (lo que el POS muestra preseleccionado). Valida obligatoriedad,
   * mínimos/máximos, selección única y que cada opción pertenezca al artículo.
   */
  private resolveItemOptions(
    item: {
      name: string;
      optionGroups: Array<{
        id: string;
        isRequired: boolean;
        selection: OptionSelection;
        minSelect: number;
        maxSelect: number | null;
        group: { id: string; name: string; isActive: boolean };
        values: Array<{
          id: string;
          valueId: string | null;
          customName: string | null;
          priceDelta: Prisma.Decimal;
          isDefault: boolean;
          isActive: boolean;
          value: {
            id: string;
            name: string;
            kitchenLabel: string | null;
            isNoOption: boolean;
            isActive: boolean;
          } | null;
        }>;
      }>;
    },
    selections: RoundItemOptionDto[],
  ) {
    const available = new Map<
      string,
      {
        /** Id de la asignación grupo-artículo (para agrupar la selección). */
        assignmentId: string;
        /** Id del grupo de la biblioteca (para analítica). */
        groupId: string;
        groupName: string;
        valueId: string;
        valueName: string;
        priceDelta: Prisma.Decimal;
        isDefault: boolean;
        optionName: string;
        kitchenLabel: string | null;
      }
    >();

    for (const group of item.optionGroups) {
      if (!group.group.isActive) continue;

      // Los grupos "Sin ..." y las opciones marcadas como «Sin» nunca suman al
      // precio, aunque el dato histórico tenga un cargo guardado.
      const groupNoPrice = isNoPriceOptionGroup(group.group.name);

      for (const value of group.values) {
        if (!value.isActive || (value.value && !value.value.isActive)) continue;

        const noPrice = groupNoPrice || Boolean(value.value?.isNoOption);

        const valueName = value.customName ?? value.value?.name ?? 'Opción';

        available.set(value.id, {
          assignmentId: group.id,
          groupId: group.group.id,
          groupName: group.group.name,
          valueId: value.valueId ?? value.id,
          valueName,
          priceDelta: noPrice ? new Prisma.Decimal(0) : value.priceDelta,
          isDefault: value.isDefault,
          optionName: valueName,
          kitchenLabel: value.value?.kitchenLabel ?? valueName,
        });
      }
    }

    const chosenByGroup = new Map<string, string[]>();
    const seen = new Set<string>();

    for (const selection of selections) {
      if (seen.has(selection.itemOptionValueId)) {
        throw new BadRequestException(
          'Una opción no puede repetirse en la misma línea',
        );
      }
      seen.add(selection.itemOptionValueId);

      const option = available.get(selection.itemOptionValueId);

      if (!option) {
        throw new BadRequestException(
          `La opción elegida no pertenece a ${item.name}`,
        );
      }

      const current = chosenByGroup.get(option.assignmentId) ?? [];
      current.push(selection.itemOptionValueId);
      chosenByGroup.set(option.assignmentId, current);
    }

    const result: Array<{
      itemOptionValueId: string;
      groupId: string;
      groupName: string;
      valueId: string;
      valueName: string;
      optionName: string;
      kitchenLabel: string | null;
      priceDelta: Prisma.Decimal;
      isDefault: boolean;
    }> = [];

    for (const group of item.optionGroups) {
      if (!group.group.isActive) continue;

      const activeValues = group.values.filter(
        (value) => value.isActive && (!value.value || value.value.isActive),
      );
      let chosen = chosenByGroup.get(group.id) ?? [];

      // Solo los grupos obligatorios aplican su opción por defecto. En un
      // grupo opcional, dejarlo vacío significa «sin opción» y no debe cobrar
      // ni consumir la default por sorpresa.
      if (chosen.length === 0 && group.isRequired) {
        chosen = activeValues
          .filter((value) => value.isDefault)
          .map((value) => value.id);
      }

      const maxSelect =
        group.maxSelect ??
        (group.selection === OptionSelection.SINGLE
          ? 1
          : activeValues.length);

      if (chosen.length === 0 && group.isRequired) {
        throw new BadRequestException(
          `Elige ${group.group.name} para ${item.name}`,
        );
      }

      if (group.selection === OptionSelection.SINGLE && chosen.length > 1) {
        throw new BadRequestException(
          `${group.group.name} solo admite una opción`,
        );
      }

      if (chosen.length > maxSelect) {
        throw new BadRequestException(
          `Elige como máximo ${maxSelect} opciones de ${group.group.name}`,
        );
      }

      if (chosen.length > 0 && chosen.length < group.minSelect) {
        throw new BadRequestException(
          `Elige al menos ${group.minSelect} opciones de ${group.group.name}`,
        );
      }

      for (const id of chosen) {
        const option = available.get(id);

        if (!option) {
          throw new BadRequestException(
            `La opción elegida no pertenece a ${item.name}`,
          );
        }

        result.push({
          itemOptionValueId: id,
          groupId: option.groupId,
          groupName: option.groupName,
          valueId: option.valueId,
          valueName: option.valueName,
          optionName: option.optionName,
          kitchenLabel: option.kitchenLabel,
          priceDelta: option.priceDelta,
          isDefault: option.isDefault,
        });
      }
    }

    return result;
  }

  /** Resuelve la promoción activa de un combo y calcula su descuento. */
  private resolveComboPromotion(
    promotions: Array<{
      id: string;
      name: string;
      type: PromotionType;
      value: Prisma.Decimal;
      payQuantity: number | null;
      getQuantity: number | null;
      specialPrice: Prisma.Decimal | null;
      freeItemId: string | null;
      freeVariantId: string | null;
      discountedItemId: string | null;
      discountedVariantId: string | null;
      isActive: boolean;
    }>,
    components: Array<{
      componentItemId: string;
      componentVariantId: string | null;
      componentItem: { price: Prisma.Decimal };
      variant: { priceAdjust: Prisma.Decimal } | null;
    }>,
    unitPrice: Prisma.Decimal,
    quantity: number,
  ) {
    // Solo existe una promoción por combo; la consulta ya filtra las activas.
    const promotion = promotions[0];
    if (!promotion?.isActive) return null;

    const gross = unitPrice.times(quantity);
    let discount = new Prisma.Decimal(0);

    const componentPrice = (itemId: string | null, variantId: string | null) => {
      if (!itemId) return null;

      const component = components.find(
        (candidate) =>
          candidate.componentItemId === itemId &&
          (candidate.componentVariantId ?? null) === (variantId ?? null),
      );

      if (!component) return null;

      return component.componentItem.price.plus(
        component.variant?.priceAdjust ?? 0,
      );
    };

    switch (promotion.type) {
      case PromotionType.PERCENT:
        discount = gross.times(promotion.value).dividedBy(100);
        break;

      case PromotionType.FIXED:
        discount = promotion.value.times(quantity);
        break;

      case PromotionType.BOGO:
      case PromotionType.PAY_X_GET_Y: {
        const pay =
          promotion.type === PromotionType.BOGO
            ? 1
            : (promotion.payQuantity ?? 1);
        const receive =
          promotion.type === PromotionType.BOGO
            ? 2
            : (promotion.getQuantity ?? 2);
        const groups = Math.floor(quantity / receive);
        const freeUnits = groups * (receive - pay);
        discount = unitPrice.times(Math.max(0, freeUnits));
        break;
      }

      case PromotionType.SPECIAL_PRICE: {
        if (promotion.specialPrice) {
          const difference = unitPrice.minus(promotion.specialPrice);
          if (difference.gt(0)) {
            discount = difference.times(quantity);
          }
        }
        break;
      }

      case PromotionType.FREE_ITEM: {
        const price = componentPrice(
          promotion.freeItemId,
          promotion.freeVariantId,
        );
        if (price) discount = price.times(quantity);
        break;
      }

      case PromotionType.SECOND_HALF_PRICE: {
        const price = componentPrice(
          promotion.discountedItemId,
          promotion.discountedVariantId,
        );
        if (price) discount = price.times(quantity).dividedBy(2);
        break;
      }
    }

    if (discount.gt(gross)) discount = gross;
    discount = discount.toDecimalPlaces(2);

    if (discount.lte(0)) return null;

    return {
      id: promotion.id,
      name: promotion.name,
      type: promotion.type,
      discount,
    };
  }

  /**
   * Sucursal única activa del negocio.
   *
   * Es el respaldo para sesiones que aún no eligieron sucursal (por ejemplo,
   * el dueño con una sola sucursal). Con varias sucursales se exige elegir
   * una para no abrir cuentas huérfanas.
   */
  private async resolveSingleBranch(organizationId: string | null) {
    if (!organizationId) return null;

    const branches = await this.prisma.branch.findMany({
      where: { organizationId, isActive: true },
      select: { id: true },
      take: 2,
    });

    return branches.length === 1 ? branches[0].id : null;
  }

  /** Recalcula los totales de la cuenta ignorando las rondas canceladas. */
  private async recalculateTotals(
    tx: Prisma.TransactionClient,
    orderId: string,
  ) {
    const [items, order] = await (async () => {
      const rows = await tx.orderItem.findMany({
        where: {
          orderRound: {
            orderId,
            status: { not: OrderRoundStatus.CANCELLED },
          },
          // Un artículo con todos sus tickets anulados ya no se cobra.
          kitchenTickets: {
            none: { status: { not: KitchenItemStatus.VOID } },
          },
        },
        select: { subtotal: true, taxAmount: true },
      });
      const row = await tx.order.findUnique({
        where: { id: orderId },
        select: { deliveryFee: true },
      });

      return [rows, row] as const;
    })();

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

  /**
   * Descuenta inventario de una ronda o de los artículos indicados al empezar
   * la preparación.
   *
   * Idempotente por `dedupeKey = item:{orderItemId}:{ingredientId}`. El stock
   * puede quedar negativo: la venta ya ocurrió y el plan pide advertencia, no
   * bloqueo (`plan.md` §13).
   */
  private async consumeRound(
    tx: Prisma.TransactionClient,
    organizationId: string | null,
    userId: string,
    order: {
      tableNumber: string | null;
      isTakeaway: boolean;
      branchId: string | null;
    },
    roundId: string,
    options?: {
      orderItemIds?: string[];
    },
  ): Promise<ConsumptionWarning[]> {
    const items = await tx.orderItem.findMany({
      where: {
        orderRoundId: roundId,
        ...(options?.orderItemIds?.length
          ? { id: { in: options.orderItemIds } }
          : {}),
      },
      include: {
        extras: true,
        exclusions: true,
        ingredientChoices: true,
        options: {
          include: {
            itemOptionValue: { include: { effects: true } },
          },
        },
        item: {
          include: {
            variants: {
              select: {
                id: true,
                recipeFactor: true,
                presentationId: true,
                presentation: { select: { ingredientId: true } },
              },
            },
            recipes: {
              where: { isActive: true },
              include: { ingredients: { include: { options: true } } },
            },
            extras: { include: { ingredients: true } },
            comboComponents: {
              include: {
                variant: {
                  select: {
                    id: true,
                    recipeFactor: true,
                    presentationId: true,
                    presentation: { select: { ingredientId: true } },
                  },
                },
                componentItem: {
                  include: {
                    recipes: {
                      where: { isActive: true },
                      include: { ingredients: { include: { options: true } } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    const totals = new Map<
      string,
      {
        orderItemId: string;
        ingredientId: string;
        presentationId: string | null;
        quantity: Prisma.Decimal;
      }
    >();

    for (const item of items) {
      const lineQuantity = new Prisma.Decimal(item.quantity);

      for (const consumption of consumptionForItem(item)) {
        const presentationId = consumption.presentationId ?? null;
        const key = `${item.id}:${consumption.ingredientId}:${presentationId ?? 'default'}`;
        const current = totals.get(key);
        const quantity = consumption.quantity.times(lineQuantity);

        if (current) {
          current.quantity = current.quantity.plus(quantity);
        } else {
          totals.set(key, {
            orderItemId: item.id,
            ingredientId: consumption.ingredientId,
            presentationId,
            quantity,
          });
        }
      }
    }

    const warnings: ConsumptionWarning[] = [];
    const reason = order.tableNumber
      ? `Consumo pedido · mesa ${order.tableNumber}`
      : 'Consumo pedido · para llevar';

    for (const {
      orderItemId,
      ingredientId,
      presentationId,
      quantity,
    } of totals.values()) {
      if (quantity.lte(0)) {
        continue;
      }

      // La deduplicación es por artículo y presentación: empezar una línea dos
      // veces (o empezar la ronda después de un artículo) nunca descuenta doble.
      const dedupeKey = `item:${orderItemId}:${ingredientId}${
        presentationId ? `:${presentationId}` : ''
      }`;

      const already = await tx.inventoryMovement.findUnique({
        where: { dedupeKey },
        select: { id: true },
      });

      if (already) {
        continue;
      }

      if (!organizationId) {
        continue; // Skip if no organization (should not happen for orders)
      }

      let stockAfter: Prisma.Decimal;
      let ingredientName: string;
      let displayUnit: UnitCode;

      if (order.branchId) {
        const amount = quantity.toString();

        await tx.$executeRaw`
          INSERT INTO "BranchStock" ("id", "branchId", "ingredientId", "quantity", "createdAt", "updatedAt")
          VALUES (gen_random_uuid()::text, ${order.branchId}, ${ingredientId}, 0, NOW(), NOW())
          ON CONFLICT ("branchId", "ingredientId") DO NOTHING
        `;

        const branchRows = await tx.$queryRaw<
          Array<{ quantity: Prisma.Decimal }>
        >`
          UPDATE "BranchStock"
          SET "quantity" = "quantity" - CAST(${amount} AS numeric),
              "updatedAt" = NOW()
          WHERE "branchId" = ${order.branchId}
            AND "ingredientId" = ${ingredientId}
          RETURNING "quantity"
        `;

        if (branchRows.length === 0) {
          continue;
        }

        const totals = await tx.$queryRaw<
          Array<{
            currentStock: Prisma.Decimal;
            name: string;
            displayUnit: UnitCode;
          }>
        >`
          UPDATE "Ingredient"
          SET "currentStock" = "currentStock" - CAST(${amount} AS numeric),
              "updatedAt" = NOW()
          WHERE "id" = ${ingredientId}
            AND "organizationId" = ${organizationId}
          RETURNING "currentStock", "name", "displayUnit"
        `;

        if (totals.length === 0) {
          continue;
        }

        stockAfter = new Prisma.Decimal(branchRows[0].quantity);
        ingredientName = totals[0].name;
        displayUnit = totals[0].displayUnit;
      } else {
        const rows = await tx.$queryRaw<
          Array<{
            currentStock: Prisma.Decimal;
            name: string;
            displayUnit: UnitCode;
          }>
        >`
          UPDATE "Ingredient"
          SET "currentStock" = "currentStock" - CAST(${quantity.toString()} AS numeric),
              "updatedAt" = NOW()
          WHERE "id" = ${ingredientId}
            AND "organizationId" = ${organizationId}
          RETURNING "currentStock", "name", "displayUnit"
        `;

        if (rows.length === 0) {
          continue;
        }

        stockAfter = new Prisma.Decimal(rows[0].currentStock);
        ingredientName = rows[0].name;
        displayUnit = rows[0].displayUnit;
      }

      // El consumo se descuenta de la presentación principal; el total del
      // insumo ya se movió arriba. Si no hay presentación (datos viejos) se
      // registra solo el movimiento del insumo.
      const presentation =
        (presentationId
          ? await tx.ingredientPresentation.findFirst({
              where: { id: presentationId, ingredientId },
              select: { id: true, name: true },
            })
          : null) ??
        (await tx.ingredientPresentation.findFirst({
          where: { ingredientId, isDefault: true },
          select: { id: true, name: true },
        }));

      if (presentation) {
        const amount = quantity.toString();

        if (order.branchId) {
          await tx.$executeRaw`
            INSERT INTO "IngredientPresentationStock" ("id", "presentationId", "branchId", "quantity", "createdAt", "updatedAt")
            VALUES (gen_random_uuid()::text, ${presentation.id}, ${order.branchId}, 0, NOW(), NOW())
            ON CONFLICT ("presentationId", "branchId") DO NOTHING
          `;
          await tx.$executeRaw`
            UPDATE "IngredientPresentationStock"
            SET "quantity" = "quantity" - CAST(${amount} AS numeric),
                "updatedAt" = NOW()
            WHERE "presentationId" = ${presentation.id}
              AND "branchId" = ${order.branchId}
          `;
        }

        await tx.$executeRaw`
          UPDATE "IngredientPresentation"
          SET "organizationStock" = "organizationStock" - CAST(${amount} AS numeric),
              "updatedAt" = NOW()
          WHERE "id" = ${presentation.id}
        `;
      }

      await tx.inventoryMovement.create({
        data: {
          organizationId,
          branchId: order.branchId,
          ingredientId,
          presentationId: presentation?.id ?? null,
          ingredientName,
          presentationName: presentation?.name ?? null,
          displayUnit,
          userId,
          type: InventoryMovementType.CONSUMPTION,
          quantity: quantity.negated(),
          stockAfter,
          reason,
          referenceType: 'ORDER_ROUND',
          referenceId: roundId,
          dedupeKey,
        },
      });

      if (stockAfter.lt(0)) {
        warnings.push({
          ingredientId,
          name: ingredientName,
          stockAfter: stockAfter.toFixed(4),
        });
      }
    }

    return warnings;
  }
}

interface ConsumptionLine {
  ingredientId: string;
  presentationId?: string | null;
  quantity: Prisma.Decimal;
}

interface RecipeLineLike {
  id: string;
  ingredientId: string;
  presentationId?: string | null;
  variantId: string | null;
  quantity: Prisma.Decimal;
  options: Array<{ ingredientId: string; quantity: Prisma.Decimal }>;
}

interface RecipeLike {
  variantId: string | null;
  ingredients: RecipeLineLike[];
}

interface VariantLike {
  id: string;
  recipeFactor: Prisma.Decimal;
  presentationId?: string | null;
  presentation?: { ingredientId: string } | null;
}

/**
 * Consumo de inventario de una línea (por unidad pedida).
 *
 * - Artículo normal: receta de la variante o, si no existe, la base escalada
 *   por `recipeFactor` de la presentación (Regular = 1).
 * - Combo: recetas de sus componentes (no hay combos anidados).
 * - Alternativas: se usa la opción elegida en el pedido o el insumo default.
 * - Extras: consumo declarado en el catálogo del extra.
 * - Exclusiones: el ingrediente que el cliente quitó no se descuenta.
 */
export function consumptionForItem(item: {
  itemVariantId: string | null;
  extras: Array<{ itemExtraId: string | null }>;
  exclusions: Array<{ ingredientId: string }>;
  ingredientChoices: Array<{
    recipeIngredientId: string;
    ingredientId: string;
  }>;
  options: Array<{
    comboComponentId?: string | null;
    itemOptionValue: {
      scaleFactor: Prisma.Decimal;
      effects: Array<{
        action: OptionEffectAction;
        recipeIngredientId: string | null;
        replacesIngredientId: string | null;
        ingredientId: string | null;
        presentationId?: string | null;
        quantity: Prisma.Decimal | null;
      }>;
    } | null;
  }>;
  item: {
    isCombo: boolean;
    variants: VariantLike[];
    recipes: RecipeLike[];
    extras: Array<{
      id: string;
      ingredients: Array<{
        ingredientId: string;
        quantity: Prisma.Decimal;
      }>;
    }>;
    comboComponents: Array<{
      id: string;
      componentVariantId: string | null;
      quantity: number;
      variant: VariantLike | null;
      componentItem: {
        recipes: RecipeLike[];
      };
    }>;
  };
}): ConsumptionLine[] {
  const excluded = new Set(
    item.exclusions.map((exclusion) => exclusion.ingredientId),
  );
  const choices = new Map(
    item.ingredientChoices.map((choice) => [
      choice.recipeIngredientId,
      choice.ingredientId,
    ]),
  );
  const lines: ConsumptionLine[] = [];

  type OptionEffects = {
    slotReplacements: Map<
      string,
      {
        ingredientId: string;
        presentationId: string | null;
        quantity: Prisma.Decimal | null;
      }
    >;
    ingredientReplacements: Map<
      string,
      {
        ingredientId: string;
        presentationId: string | null;
        quantity: Prisma.Decimal | null;
      }
    >;
    slotRemovals: Set<string>;
    ingredientRemovals: Set<string>;
    additions: Array<{
      ingredientId: string;
      presentationId?: string | null;
      quantity: Prisma.Decimal;
    }>;
    optionFactor: Prisma.Decimal;
  };

  const emptyEffects = (): OptionEffects => ({
    slotReplacements: new Map(),
    ingredientReplacements: new Map(),
    slotRemovals: new Set(),
    ingredientRemovals: new Set(),
    additions: [],
    optionFactor: new Prisma.Decimal(1),
  });

  // Efectos de un conjunto de opciones sobre la receta: reemplazar un slot,
  // quitar un insumo/slot o añadir consumo extra.
  const effectsFor = (
    options: typeof item.options,
  ): OptionEffects => {
    const effects = emptyEffects();

    for (const option of options) {
      const scale = option.itemOptionValue?.scaleFactor;
      if (scale) effects.optionFactor = effects.optionFactor.times(scale);

      for (const effect of option.itemOptionValue?.effects ?? []) {
        if (effect.action === OptionEffectAction.ADD && effect.ingredientId) {
          effects.additions.push({
            ingredientId: effect.ingredientId,
            presentationId: effect.presentationId,
            quantity: effect.quantity ?? new Prisma.Decimal(1),
          });
          continue;
        }

        if (
          effect.action === OptionEffectAction.REPLACE &&
          effect.ingredientId
        ) {
          if (effect.recipeIngredientId) {
            effects.slotReplacements.set(effect.recipeIngredientId, {
              ingredientId: effect.ingredientId,
              presentationId: effect.presentationId ?? null,
              quantity: effect.quantity,
            });
          } else if (effect.replacesIngredientId) {
            effects.ingredientReplacements.set(effect.replacesIngredientId, {
              ingredientId: effect.ingredientId,
              presentationId: effect.presentationId ?? null,
              quantity: effect.quantity,
            });
          }
          continue;
        }

        if (effect.action === OptionEffectAction.REMOVE) {
          if (effect.recipeIngredientId) {
            effects.slotRemovals.add(effect.recipeIngredientId);
          }
          if (effect.ingredientId) {
            effects.ingredientRemovals.add(effect.ingredientId);
          }
        }
      }
    }

    return effects;
  };

  const mergeEffects = (...list: OptionEffects[]): OptionEffects => {
    const merged = emptyEffects();

    for (const effects of list) {
      for (const [key, value] of effects.slotReplacements) {
        merged.slotReplacements.set(key, value);
      }
      for (const [key, value] of effects.ingredientReplacements) {
        merged.ingredientReplacements.set(key, value);
      }
      for (const id of effects.slotRemovals) merged.slotRemovals.add(id);
      for (const id of effects.ingredientRemovals) {
        merged.ingredientRemovals.add(id);
      }
      merged.additions.push(...effects.additions);
      merged.optionFactor = merged.optionFactor.times(effects.optionFactor);
    }

    return merged;
  };

  // Las opciones propias del combo aplican a todos sus componentes; las de un
  // componente se limitan a la receta de ese componente.
  const baseEffects = effectsFor(
    item.options.filter((option) => !option.comboComponentId),
  );

  // Insumos efectivos de una presentación: comunes + propios, con el propio
  // reemplazando al común si repiten insumo.
  const effectiveRecipeLines = (
    lines: RecipeLineLike[],
    variantId: string | null,
  ) => {
    const variantLines = variantId
      ? lines.filter((line) => line.variantId === variantId)
      : [];
    const overridden = new Set(variantLines.map((line) => line.ingredientId));

    return [
      ...lines.filter(
        (line) =>
          line.variantId === null && !overridden.has(line.ingredientId),
      ),
      ...variantLines,
    ];
  };

  const pushRecipe = (
    recipes: RecipeLike[],
    variantId: string | null,
    multiplier: Prisma.Decimal,
    variants: VariantLike[],
    effects: OptionEffects,
  ) => {
    const base = recipes.find((candidate) => candidate.variantId === null);
    const legacy = recipes.find(
      (candidate) => candidate.variantId === variantId,
    );
    const recipe = base ?? legacy;

    if (!recipe) {
      return;
    }

    const sourceLines = base
      ? effectiveRecipeLines(base.ingredients, variantId)
      : recipe.ingredients;

    // La receta base se escala con el factor de la presentación (Regular = 1).
    // Una receta antigua por variante ya trae sus cantidades.
    const factor = base
      ? (variants.find((variant) => variant.id === variantId)?.recipeFactor ??
        new Prisma.Decimal(1))
      : new Prisma.Decimal(1);
    const totalMultiplier = multiplier
      .times(factor)
      .times(effects.optionFactor);
    const selectedVariant = variantId
      ? variants.find((candidate) => candidate.id === variantId)
      : undefined;

    for (const line of sourceLines) {
      if (effects.slotRemovals.has(line.id)) {
        continue;
      }

      const replacement =
        effects.slotReplacements.get(line.id) ??
        effects.ingredientReplacements.get(line.ingredientId);
      const chosenIngredientId = choices.get(line.id);
      const option = chosenIngredientId
        ? line.options.find(
            (candidate) => candidate.ingredientId === chosenIngredientId,
          )
        : undefined;
      const ingredientId =
        replacement?.ingredientId ?? option?.ingredientId ?? line.ingredientId;
      const quantity =
        replacement?.quantity ?? option?.quantity ?? line.quantity;

      if (
        excluded.has(ingredientId) ||
        effects.ingredientRemovals.has(ingredientId)
      ) {
        continue;
      }

      // La variante del artículo vendible (ej. leche deslactosada) descuenta su
      // presentación; si no, se usa la presentación del slot o la default.
      const variantPresentationId =
        selectedVariant?.presentationId &&
        selectedVariant.presentation?.ingredientId === line.ingredientId
          ? selectedVariant.presentationId
          : null;

      const presentationId = replacement
        ? replacement.ingredientId === line.ingredientId
          ? (replacement.presentationId ?? line.presentationId ?? null)
          : replacement.presentationId
        : option
          ? null
          : (variantPresentationId ?? line.presentationId ?? null);

      lines.push({
        ingredientId,
        presentationId,
        quantity: quantity.times(totalMultiplier),
      });
    }
  };

  const pushAdditions = (
    additions: OptionEffects["additions"],
    removals: Set<string>,
  ) => {
    for (const addition of additions) {
      if (excluded.has(addition.ingredientId)) continue;
      if (removals.has(addition.ingredientId)) continue;

      lines.push(addition);
    }
  };

  if (item.item.isCombo) {
    pushAdditions(baseEffects.additions, baseEffects.ingredientRemovals);

    for (const component of item.item.comboComponents) {
      const componentEffects = effectsFor(
        item.options.filter(
          (option) => option.comboComponentId === component.id,
        ),
      );
      const merged = mergeEffects(baseEffects, componentEffects);

      pushRecipe(
        component.componentItem.recipes,
        component.componentVariantId,
        new Prisma.Decimal(component.quantity),
        component.variant ? [component.variant] : [],
        merged,
      );
      pushAdditions(
        componentEffects.additions,
        merged.ingredientRemovals,
      );
    }
  } else {
    pushRecipe(
      item.item.recipes,
      item.itemVariantId,
      new Prisma.Decimal(1),
      item.item.variants,
      baseEffects,
    );
    pushAdditions(baseEffects.additions, baseEffects.ingredientRemovals);
  }

  for (const extra of item.extras) {
    const catalogExtra = item.item.extras.find(
      (candidate) => candidate.id === extra.itemExtraId,
    );

    if (!catalogExtra) {
      continue;
    }

    for (const line of catalogExtra.ingredients) {
      lines.push({
        ingredientId: line.ingredientId,
        quantity: line.quantity,
      });
    }
  }

  return lines;
}
