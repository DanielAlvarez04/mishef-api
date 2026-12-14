import {
  BadRequestException,
  Injectable,
  NotFoundException,
  type MessageEvent,
} from '@nestjs/common';
import {
  OrderChannel,
  OrderOrigin,
  OrderRoundOrigin,
  OrderRoundStatus,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { randomBytes } from 'node:crypto';
import {
  EMPTY,
  filter,
  from,
  interval,
  map,
  merge,
  switchMap,
  type Observable,
} from 'rxjs';

import { OrdersService } from '../orders/orders.service';
import { OrdersEventsService } from '../orders/orders.events';
import { PrismaService } from '../prisma/prisma.service';
import { TicketSequenceService } from '../tickets/ticket-sequence.service';
import { menuIsAvailableNow } from '../catalog/menus.service';
import { MercadoPagoLinkService } from '../mercadopago/mercadopago-link.service';
import { CreatePublicOrderDto } from './dto/public-order.dto';

@Injectable()
export class PublicOrderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly events: OrdersEventsService,
    private readonly tickets: TicketSequenceService,
    private readonly links: MercadoPagoLinkService,
  ) {}

  async create(
    dto: CreatePublicOrderDto,
    customerId: string | null,
  ) {
    if (!dto.tableToken) {
      return this.createOnline(dto, customerId);
    }

    const table = await this.prisma.diningTable.findFirst({
      where: {
        qrToken: dto.tableToken,
        isActive: true,
        qrEnabled: true,
        organization: { isActive: true },
      },
      select: {
        id: true,
        number: true,
        branchId: true,
        organizationId: true,
        organization: {
          select: {
            taxRate: true,
            pricesIncludeTax: true,
            digitalMenuSettings: {
              select: {
                enabled: true,
                tableOrderingEnabled: true,
              },
            },
          },
        },
      },
    });

    if (!table) {
      throw new NotFoundException('Mesa no encontrada');
    }

    const settings = table.organization.digitalMenuSettings;
    if (!settings?.enabled || !settings.tableOrderingEnabled) {
      throw new BadRequestException(
        'Este negocio no acepta pedidos desde el QR de mesa',
      );
    }

    if (dto.idempotencyKey) {
      const existing = await this.prisma.orderRound.findUnique({
        where: { idempotencyKey: dto.idempotencyKey },
        select: {
          id: true,
          publicToken: true,
          orderId: true,
          order: {
            select: {
              total: true,
              tableNumber: true,
              organizationId: true,
              branchId: true,
            },
          },
        },
      });

      if (existing) {
        if (
          existing.order.organizationId !== table.organizationId ||
          existing.order.branchId !== table.branchId
        ) {
          throw new BadRequestException('Clave de idempotencia inválida');
        }

        return {
          orderId: existing.orderId,
          roundId: existing.id,
          publicToken: existing.publicToken,
          tableNumber: existing.order.tableNumber,
          total: Number(existing.order.total),
          status: OrderRoundStatus.AWAITING_CONFIRMATION,
          duplicated: true,
        };
      }
    }

    const customer = customerId
      ? await this.prisma.customer.findFirst({
          where: { id: customerId, organizationId: table.organizationId },
          select: { id: true, name: true, phone: true },
        })
      : null;

    if (customerId && !customer) {
      throw new NotFoundException('Cliente no encontrado');
    }

    if (!dto.customerPhone?.trim() && !customer?.phone) {
      throw new BadRequestException('Escribe un teléfono de contacto');
    }

    await this.assertItemsArePublic(
      table.organizationId,
      dto.items.map((item) => item.itemId),
    );

    const built = await this.orders.buildItems(
      table.organizationId,
      dto.items,
      table.organization.taxRate,
      table.organization.pricesIncludeTax,
      Promise.resolve(0),
    );

    const publicToken = randomBytes(24).toString('base64url');

    const result = await this.prisma.$transaction(async (tx) => {
      // Serializa las dos primeras comandas simultáneas de la misma mesa.
      await tx.$queryRaw`SELECT id FROM "DiningTable" WHERE id = ${table.id} FOR UPDATE`;

      const existingTableOrder = await tx.orderTable.findFirst({
        where: {
          tableId: table.id,
          order: { status: OrderStatus.OPEN },
        },
        orderBy: { createdAt: 'asc' },
        select: { orderId: true },
      });

      let orderId = existingTableOrder?.orderId ?? null;

      if (!orderId) {
        const ticket = await this.tickets.next(table.branchId, new Date(), tx);
        const order = await tx.order.create({
          data: {
            organizationId: table.organizationId,
            branchId: table.branchId,
            tableNumber: table.number,
            channel: OrderChannel.DINE_IN,
            origin: OrderOrigin.QR_TABLE,
            customerId: customer?.id ?? null,
            customerName: dto.customerName?.trim() || customer?.name || null,
            customerPhone: dto.customerPhone?.trim() || customer?.phone || null,
            partySize: 1,
            pricesIncludeTax: table.organization.pricesIncludeTax,
            ticketNumber: ticket.number,
            ticketUid: ticket.uid,
            servedByName: 'QR mesa',
          },
          select: { id: true },
        });

        orderId = order.id;
        await tx.orderTable.create({
          data: { orderId, tableId: table.id, isPrimary: true },
        });
      } else if (
        customer?.id ||
        dto.customerName?.trim() ||
        dto.customerPhone?.trim()
      ) {
        await tx.order.update({
          where: { id: orderId },
          data: {
            ...(customer?.id ? { customerId: customer.id } : {}),
            ...(dto.customerName?.trim()
              ? { customerName: dto.customerName.trim() }
              : {}),
            ...(dto.customerPhone?.trim()
              ? { customerPhone: dto.customerPhone.trim() }
              : {}),
          },
        });
      }

      const round = await tx.orderRound.create({
        data: {
          orderId,
          status: OrderRoundStatus.AWAITING_CONFIRMATION,
          origin: OrderRoundOrigin.QR_TABLE,
          customerId: customer?.id ?? null,
          publicToken,
          idempotencyKey: dto.idempotencyKey?.trim() || null,
          estimatedMinutes: built.estimatedMinutes,
          items: { create: built.items },
        },
        select: { id: true },
      });

      await this.recalculateTotals(tx, orderId);

      const order = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { tableNumber: true },
      });

      const roundTotal = built.items.reduce(
        (sum, item) => sum.plus(item.subtotal ?? 0),
        new Prisma.Decimal(0),
      );

      return {
        orderId,
        roundId: round.id,
        publicToken,
        tableNumber: order.tableNumber,
        total: Number(roundTotal),
        status: OrderRoundStatus.AWAITING_CONFIRMATION,
      };
    });

    this.events.publish({
      type: 'ROUND_PENDING_CONFIRMATION',
      organizationId: table.organizationId,
      branchId: table.branchId,
      orderId: result.orderId,
      roundId: result.roundId,
      status: OrderRoundStatus.AWAITING_CONFIRMATION,
      tableNumber: result.tableNumber,
    });

    return result;
  }

  /**
   * Pedido público para recoger o a domicilio. No usa mesa y cobra el envío
   * configurado por el negocio, nunca un importe enviado por el cliente.
   */
  private async createOnline(
    dto: CreatePublicOrderDto,
    customerId: string | null,
  ) {
    const mode = dto.mode ?? 'PICKUP';
    if (mode !== 'PICKUP' && mode !== 'DELIVERY') {
      throw new BadRequestException('Modalidad de pedido inválida');
    }

    if (!dto.branchId) {
      throw new BadRequestException('Selecciona una sucursal');
    }

    const branch = await this.prisma.branch.findFirst({
      where: {
        id: dto.branchId,
        isActive: true,
        organization: { isActive: true },
      },
      select: {
        id: true,
        organizationId: true,
        organization: {
          select: {
            taxRate: true,
            pricesIncludeTax: true,
            transferEnabled: true,
            transferClabe: true,
            transferAccountHolder: true,
            digitalMenuSettings: {
              select: {
                enabled: true,
                orderingEnabled: true,
                pickupEnabled: true,
                deliveryEnabled: true,
                deliveryFeeCents: true,
                minOrderCents: true,
              },
            },
          },
        },
      },
    });

    if (!branch) throw new NotFoundException('Sucursal no encontrada');

    const settings = branch.organization.digitalMenuSettings;
    if (!settings?.enabled || !settings.orderingEnabled) {
      throw new BadRequestException(
        'Este negocio no acepta pedidos en línea',
      );
    }
    if (mode === 'PICKUP' && !settings.pickupEnabled) {
      throw new BadRequestException('El pedido para recoger no está habilitado');
    }
    if (mode === 'DELIVERY' && !settings.deliveryEnabled) {
      throw new BadRequestException('El pedido a domicilio no está habilitado');
    }
    if (mode === 'DELIVERY' && !dto.deliveryAddress?.trim()) {
      throw new BadRequestException('Escribe la dirección de entrega');
    }
    if (mode === 'DELIVERY' && !dto.customerPhone?.trim()) {
      throw new BadRequestException('Escribe un teléfono de contacto');
    }

    const connection = await this.prisma.mercadoPagoConnection.findUnique({
      where: { organizationId: branch.organizationId },
      select: { status: true, expiresAt: true },
    });

    const onlinePaymentAvailable = Boolean(
      connection &&
        connection.status === 'ACTIVE' &&
        connection.expiresAt.getTime() > Date.now(),
    );
    const transferAvailable = Boolean(
      branch.organization.transferEnabled &&
        branch.organization.transferClabe &&
        branch.organization.transferAccountHolder,
    );
    const paymentMethod =
      dto.paymentMethod ??
      (onlinePaymentAvailable
        ? 'ONLINE'
        : transferAvailable
          ? 'TRANSFER'
          : null);

    if (!paymentMethod) {
      throw new BadRequestException(
        'Este negocio no tiene un método de pago en línea disponible.',
      );
    }

    if (paymentMethod === 'ONLINE' && !onlinePaymentAvailable) {
      throw new BadRequestException(
        'El pago con Mercado Pago no está disponible en este momento.',
      );
    }

    if (paymentMethod === 'TRANSFER' && !transferAvailable) {
      throw new BadRequestException(
        'La transferencia bancaria no está disponible en este momento.',
      );
    }

    if (dto.idempotencyKey) {
      const existing = await this.prisma.orderRound.findUnique({
        where: { idempotencyKey: dto.idempotencyKey },
        select: {
          id: true,
          publicToken: true,
          orderId: true,
          status: true,
          order: {
            select: {
              total: true,
              tableNumber: true,
              organizationId: true,
              branchId: true,
            },
          },
        },
      });

      if (existing) {
        if (
          existing.order.organizationId !== branch.organizationId ||
          existing.order.branchId !== branch.id
        ) {
          throw new BadRequestException('Clave de idempotencia inválida');
        }

        return {
          orderId: existing.orderId,
          roundId: existing.id,
          publicToken: existing.publicToken,
          tableNumber: null,
          mode,
          total: Number(existing.order.total),
          status: existing.status,
          duplicated: true,
        };
      }
    }

    const customer = customerId
      ? await this.prisma.customer.findFirst({
          where: { id: customerId, organizationId: branch.organizationId },
          select: { id: true, name: true, phone: true },
        })
      : null;

    if (customerId && !customer) {
      throw new NotFoundException('Cliente no encontrado');
    }

    if (!dto.customerPhone?.trim() && !customer?.phone) {
      throw new BadRequestException('Escribe un teléfono de contacto');
    }

    await this.assertItemsArePublic(
      branch.organizationId,
      dto.items.map((item) => item.itemId),
    );

    const built = await this.orders.buildItems(
      branch.organizationId,
      dto.items,
      branch.organization.taxRate,
      branch.organization.pricesIncludeTax,
      Promise.resolve(0),
    );

    const gross = built.items.reduce(
      (sum, item) => sum.plus(item.subtotal ?? 0),
      new Prisma.Decimal(0),
    );
    const minOrderCents = settings.minOrderCents;
    if (Math.round(Number(gross) * 100) < minOrderCents) {
      throw new BadRequestException(
        `El pedido mínimo es $${(minOrderCents / 100).toFixed(2)}`,
      );
    }

    const fee =
      mode === 'DELIVERY'
        ? new Prisma.Decimal(settings.deliveryFeeCents).div(100)
        : new Prisma.Decimal(0);
    const publicToken = randomBytes(24).toString('base64url');

    const result = await this.prisma.$transaction(async (tx) => {
      const ticket = await this.tickets.next(branch.id, new Date(), tx);
      const order = await tx.order.create({
        data: {
          organizationId: branch.organizationId,
          branchId: branch.id,
          channel:
            mode === 'DELIVERY' ? OrderChannel.DELIVERY : OrderChannel.COUNTER,
          origin: OrderOrigin.CUSTOMER_WEB,
          isTakeaway: mode === 'PICKUP',
          customerId: customer?.id ?? null,
          customerName: dto.customerName?.trim() || customer?.name || null,
          customerPhone: dto.customerPhone?.trim() || customer?.phone || null,
          deliveryAddress:
            mode === 'DELIVERY' ? dto.deliveryAddress?.trim() || null : null,
          deliveryFee: fee,
          partySize: 1,
          pricesIncludeTax: branch.organization.pricesIncludeTax,
          ticketNumber: ticket.number,
          ticketUid: ticket.uid,
          servedByName: 'Pedido en línea',
        },
        select: { id: true },
      });

      const round = await tx.orderRound.create({
        data: {
          orderId: order.id,
          status: OrderRoundStatus.PENDING_PAYMENT,
          origin: OrderRoundOrigin.CUSTOMER_WEB,
          customerId: customer?.id ?? null,
          publicToken,
          idempotencyKey: dto.idempotencyKey?.trim() || null,
          estimatedMinutes: built.estimatedMinutes,
          items: { create: built.items },
        },
        select: { id: true },
      });

      await this.recalculateTotals(tx, order.id);

      const saved = await tx.order.findUniqueOrThrow({
        where: { id: order.id },
        select: { total: true },
      });

      if (paymentMethod === 'TRANSFER') {
        await tx.payment.create({
          data: {
            organizationId: branch.organizationId,
            branchId: branch.id,
            orderId: order.id,
            method: PaymentMethod.TRANSFER,
            amount: saved.total,
            status: PaymentStatus.PENDING,
            idempotencyKey: `public:${publicToken}:transfer`,
            provider: 'transfer',
            providerStatus: 'awaiting_transfer',
            reference: `PEDIDO ${publicToken.slice(0, 8).toUpperCase()}`,
          },
        });
      }

      return {
        orderId: order.id,
        roundId: round.id,
        publicToken,
        tableNumber: null,
        mode,
        paymentMethod,
        total: Number(saved.total),
        status: OrderRoundStatus.PENDING_PAYMENT,
      };
    });

    return result;
  }

  /**
   * Crea (o reutiliza) el link de Checkout Pro de una comanda pública.
   *
   * El pedido sigue en `PENDING_PAYMENT` hasta que el webhook confirma el
   * cobro; entonces la ronda pasa a la bandeja del POS.
   */
  async createPaymentLink(publicToken: string) {
    const round = await this.prisma.orderRound.findUnique({
      where: { publicToken },
      select: {
        status: true,
        order: {
          select: {
            id: true,
            organizationId: true,
            status: true,
            total: true,
          },
        },
      },
    });

    if (!round) throw new NotFoundException('Pedido no encontrado');

    if (
      round.status === OrderRoundStatus.CANCELLED ||
      round.order.status !== OrderStatus.OPEN
    ) {
      throw new BadRequestException(
        'El pedido ya no está disponible para pago en línea',
      );
    }

    if (!round.order.organizationId) {
      throw new BadRequestException('El pedido no tiene un negocio válido');
    }

    const transfer = await this.prisma.payment.findFirst({
      where: {
        orderId: round.order.id,
        method: PaymentMethod.TRANSFER,
        status: { in: [PaymentStatus.PENDING, PaymentStatus.CONFIRMED] },
      },
      select: { status: true },
    });

    if (transfer) {
      if (transfer.status === PaymentStatus.CONFIRMED) {
        return { paid: true, paymentId: null, checkoutUrl: null };
      }

      throw new BadRequestException(
        'Este pedido se paga por transferencia bancaria',
      );
    }

    return this.links.createPublicLink({
      organizationId: round.order.organizationId,
      orderId: round.order.id,
      publicToken,
      amount: Number(round.order.total),
      label: `Pedido ${publicToken.slice(0, 6)}`,
    });
  }

  /** Cambios de la ronda en tiempo real para el seguimiento público. */
  stream(publicToken: string): Observable<MessageEvent> {
    return from(
      this.prisma.orderRound.findUnique({
        where: { publicToken },
        select: { orderId: true },
      }),
    ).pipe(
      switchMap((round) =>
        round
          ? merge(
              this.events.stream.pipe(
                filter((event) => event.orderId === round.orderId),
                map(
                  (event) =>
                    ({
                      data: { type: event.type, at: event.at },
                    }) as MessageEvent,
                ),
              ),
              interval(25_000).pipe(
                map(() => ({ data: { type: 'ping' } }) as MessageEvent),
              ),
            )
          : EMPTY,
      ),
    );
  }

  async tracking(publicToken: string) {
    const round = await this.prisma.orderRound.findUnique({
      where: { publicToken },
      select: {
        id: true,
        status: true,
        createdAt: true,
        estimatedMinutes: true,
        confirmedAt: true,
        order: {
          select: {
            id: true,
            tableNumber: true,
            status: true,
            total: true,
            channel: true,
            isTakeaway: true,
            deliveryAddress: true,
            organizationId: true,
            branchId: true,
            organization: {
              select: {
                transferClabe: true,
                transferBank: true,
                transferAccountHolder: true,
                transferInstructions: true,
              },
            },
            payments: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: {
                id: true,
                method: true,
                status: true,
                providerCheckoutUrl: true,
                amount: true,
                paidAt: true,
                reference: true,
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
            subtotal: true,
            guestName: true,
            options: {
              select: {
                groupName: true,
                optionName: true,
                componentName: true,
              },
            },
            extras: {
              select: { extraName: true, extraPrice: true },
            },
          },
        },
      },
    });

    if (!round) throw new NotFoundException('Pedido no encontrado');

    const roundTotal = round.items.reduce(
      (sum, item) => sum.plus(item.subtotal),
      new Prisma.Decimal(0),
    );

    return {
      id: round.id,
      status: round.status,
      createdAt: round.createdAt,
      estimatedMinutes: round.estimatedMinutes,
      confirmedAt: round.confirmedAt,
      order: {
        id: round.order.id,
        tableNumber: round.order.tableNumber,
        status: round.order.status,
        channel: round.order.channel,
        isTakeaway: round.order.isTakeaway,
        deliveryAddress: round.order.deliveryAddress,
        total: round.order.tableNumber
          ? Number(roundTotal)
          : Number(round.order.total),
      },
      payment: round.order.payments[0]
        ? {
            id: round.order.payments[0].id,
            method: round.order.payments[0].method,
            status: round.order.payments[0].status,
            checkoutUrl: round.order.payments[0].providerCheckoutUrl,
            amount: Number(round.order.payments[0].amount),
            paidAt: round.order.payments[0].paidAt,
          }
        : null,
      transfer:
        round.order.payments[0]?.method === PaymentMethod.TRANSFER
          ? {
              clabe: round.order.organization?.transferClabe ?? null,
              bank: round.order.organization?.transferBank ?? null,
              accountHolder:
                round.order.organization?.transferAccountHolder ?? null,
              instructions:
                round.order.organization?.transferInstructions ?? null,
              reference:
                round.order.payments[0].reference ??
                `PEDIDO ${publicToken.slice(0, 8).toUpperCase()}`,
              amount: Number(round.order.payments[0].amount),
              status: round.order.payments[0].status,
            }
          : null,
      items: round.items.map((item) => ({
        id: item.id,
        name: item.itemName,
        variant: item.variantName,
        quantity: item.quantity,
        notes: item.notes,
        total: Number(item.subtotal),
        guestName: item.guestName,
        options: item.options.map((option) =>
          option.componentName
            ? `${option.componentName}: ${option.optionName}`
            : option.optionName
        ),
        extras: item.extras.map((extra) => ({
          name: extra.extraName,
          price: Number(extra.extraPrice),
        })),
      })),
    };
  }

  /**
   * Resumen de varias comandas por token, en el orden recibido.
   *
   * Se usa en `/mi/orders` para mostrar los pedidos guest guardados en la
   * cookie del navegador sin repetir una petición por pedido.
   */
  async trackMany(tokens: string[]) {
    const unique = [...new Set(tokens)].slice(0, 20);
    if (unique.length === 0) return [];

    const rounds = await this.prisma.orderRound.findMany({
      where: { publicToken: { in: unique } },
      select: {
        publicToken: true,
        status: true,
        createdAt: true,
        estimatedMinutes: true,
        items: {
          orderBy: { id: 'asc' },
          select: {
            itemName: true,
            variantName: true,
            quantity: true,
            subtotal: true,
          },
        },
        order: {
          select: {
            id: true,
            tableNumber: true,
            status: true,
            total: true,
            channel: true,
            isTakeaway: true,
            deliveryAddress: true,
            payments: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: { method: true, status: true },
            },
          },
        },
      },
    });

    const byToken = new Map(rounds.map((round) => [round.publicToken, round]));

    return unique.flatMap((token) => {
      const round = byToken.get(token);
      if (!round) return [];

      return [
        {
          token,
          status: round.status,
          createdAt: round.createdAt,
          estimatedMinutes: round.estimatedMinutes,
          total: Number(round.order.total),
          tableNumber: round.order.tableNumber,
          channel: round.order.channel,
          isTakeaway: round.order.isTakeaway,
          deliveryAddress: round.order.deliveryAddress,
          items: round.items.map((item) => ({
            name: item.itemName,
            variant: item.variantName,
            quantity: item.quantity,
            total: Number(item.subtotal),
          })),
          paymentStatus: round.order.payments[0]?.status ?? null,
          paymentMethod: round.order.payments[0]?.method ?? null,
        },
      ];
    });
  }

  async cancel(publicToken: string) {
    const round = await this.prisma.orderRound.findUnique({
      where: { publicToken },
      select: { id: true, orderId: true, status: true },
    });

    if (!round) throw new NotFoundException('Pedido no encontrado');

    if (round.status !== OrderRoundStatus.AWAITING_CONFIRMATION) {
      throw new BadRequestException(
        'El mesero ya tomó el pedido. Pídele que lo modifique o cancele.',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.orderRound.update({
        where: { id: round.id },
        data: { status: OrderRoundStatus.CANCELLED },
      });

      await this.recalculateTotals(tx, round.orderId);

      const remaining = await tx.orderRound.count({
        where: {
          orderId: round.orderId,
          status: { not: OrderRoundStatus.CANCELLED },
        },
      });

      if (remaining === 0) {
        await tx.order.update({
          where: { id: round.orderId },
          data: { status: OrderStatus.CANCELLED },
        });
      }
    });

    return { ok: true };
  }

  private async assertItemsArePublic(
    organizationId: string,
    itemIds: string[],
  ) {
    const uniqueIds = [...new Set(itemIds)];

    const catalog = await this.prisma.item.findMany({
      where: {
        id: { in: uniqueIds },
        organizationId,
        isActive: true,
        isSoldOut: false,
      },
      select: { id: true },
    });

    if (catalog.length !== uniqueIds.length) {
      throw new BadRequestException(
        'Uno o más artículos ya no están disponibles en el menú digital',
      );
    }

    const now = new Date();
    const menus = await this.prisma.menu.findMany({
      where: {
        organizationId,
        OR: [{ isActive: true }, { isPublic: true }],
      },
      orderBy: [{ isGlobal: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        isActive: true,
        isPublic: true,
        daysOfWeek: true,
        startTime: true,
        endTime: true,
        startsAt: true,
        endsAt: true,
        items: { select: { itemId: true } },
      },
    });

    // La carta usa un solo menú: el elegido, o el primer activo disponible
    // como respaldo. Un artículo fuera de esa carta no se puede pedir.
    const selected = menus.find((menu) => menu.isPublic) ?? null;
    const source =
      selected ??
      menus.find((menu) => menu.isActive && menuIsAvailableNow(menu, now)) ??
      menus.find((menu) => menu.isActive) ??
      null;

    const available = new Set(
      source && menuIsAvailableNow(source, now)
        ? source.items.map((item) => item.itemId)
        : [],
    );

    const missing = uniqueIds.filter((itemId) => !available.has(itemId));
    if (missing.length > 0) {
      throw new BadRequestException(
        'Uno o más artículos ya no están disponibles en el menú digital',
      );
    }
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
