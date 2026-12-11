import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { hash } from 'argon2';
import { randomUUID } from 'node:crypto';

import { PrismaService } from '../prisma/prisma.service';
import { UpdateCustomerDto } from './dto/update-customer.dto';

const CUSTOMER_SELECT = {
  id: true,
  email: true,
  name: true,
  phone: true,
  birthday: true,
  status: true,
  emailVerified: true,
  marketingOptIn: true,
  consentAt: true,
  anonymizedAt: true,
  lastLoginAt: true,
  createdAt: true,
} as const;

@Injectable()
export class CustomersService {
  constructor(private readonly prisma: PrismaService) {}

  async list(organizationId: string, query?: string) {
    const search = query?.trim();

    const customers = await this.prisma.customer.findMany({
      where: {
        organizationId,
        anonymizedAt: null,
        ...(search
          ? {
              OR: [
                { name: { contains: search, mode: 'insensitive' } },
                { email: { contains: search, mode: 'insensitive' } },
                { phone: { contains: search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }],
      take: 200,
      select: {
        ...CUSTOMER_SELECT,
        loyaltyAccount: { select: { balanceCents: true } },
        _count: { select: { orders: true } },
        orders: {
          where: { status: 'CLOSED' },
          orderBy: { closedAt: 'desc' },
          take: 1,
          select: { total: true, closedAt: true },
        },
      },
    });

    return customers.map((customer) => ({
      ...customer,
      loyaltyBalance: (customer.loyaltyAccount?.balanceCents ?? 0) / 100,
      loyaltyAccount: undefined,
      ordersCount: customer._count.orders,
      lastOrder: customer.orders[0]
        ? {
            total: customer.orders[0].total.toString(),
            closedAt: customer.orders[0].closedAt,
          }
        : null,
      orders: undefined,
      _count: undefined,
    }));
  }

  async stats(organizationId: string) {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const [total, active, createdLast30, withOrders] = await Promise.all([
      this.prisma.customer.count({
        where: { organizationId, anonymizedAt: null },
      }),
      this.prisma.customer.count({
        where: { organizationId, status: 'ACTIVE', anonymizedAt: null },
      }),
      this.prisma.customer.count({
        where: {
          organizationId,
          createdAt: { gte: since },
          anonymizedAt: null,
        },
      }),
      this.prisma.customer.count({
        where: {
          organizationId,
          anonymizedAt: null,
          orders: { some: {} },
        },
      }),
    ]);

    return { total, active, createdLast30, withOrders };
  }

  async get(organizationId: string, id: string) {
    const customer = await this.prisma.customer.findFirst({
      where: { id, organizationId },
      select: {
        ...CUSTOMER_SELECT,
        loyaltyAccount: { select: { balanceCents: true } },
        orders: {
          orderBy: { createdAt: 'desc' },
          take: 30,
          select: {
            id: true,
            ticketUid: true,
            status: true,
            total: true,
            createdAt: true,
            closedAt: true,
          },
        },
      },
    });

    if (!customer) throw new NotFoundException('Cliente no encontrado');

    return {
      ...customer,
      loyaltyBalance: (customer.loyaltyAccount?.balanceCents ?? 0) / 100,
      loyaltyAccount: undefined,
      orders: customer.orders.map((order) => ({
        ...order,
        total: order.total.toString(),
      })),
    };
  }

  async update(
    organizationId: string,
    id: string,
    dto: UpdateCustomerDto,
  ) {
    const current = await this.prisma.customer.findFirst({
      where: { id, organizationId },
      select: {
        name: true,
        phone: true,
        birthday: true,
        marketingOptIn: true,
        status: true,
        anonymizedAt: true,
      },
    });

    if (!current) throw new NotFoundException('Cliente no encontrado');

    if (current.anonymizedAt) {
      throw new BadRequestException(
        'El cliente está anonimizado y no se puede editar.',
      );
    }

    const data: Prisma.CustomerUpdateInput = {};

    if (dto.name !== undefined && dto.name.trim() !== current.name) {
      data.name = dto.name.trim();
    }
    if (
      dto.phone !== undefined &&
      (dto.phone?.trim() || null) !== current.phone
    ) {
      data.phone = dto.phone?.trim() || null;
    }
    if (dto.birthday !== undefined) {
      const next = dto.birthday ? new Date(dto.birthday) : null;
      const oldValue = current.birthday?.toISOString().slice(0, 10) ?? null;
      const nextValue = next?.toISOString().slice(0, 10) ?? null;
      if (oldValue !== nextValue) data.birthday = next;
    }
    if (
      dto.marketingOptIn !== undefined &&
      dto.marketingOptIn !== current.marketingOptIn
    ) {
      data.marketingOptIn = dto.marketingOptIn;
    }
    if (dto.status !== undefined && dto.status !== current.status) {
      data.status = dto.status;
    }

    if (Object.keys(data).length === 0) {
      return this.get(organizationId, id);
    }

    await this.prisma.customer.update({ where: { id }, data });
    return this.get(organizationId, id);
  }

  /**
   * Anonimiza la PII de un comensal y revoca su acceso.
   *
   * Conserva la fila `Customer` y sus pedidos para no romper reportes ni
   * obligaciones fiscales; solo se pierde la identidad. Es idempotente.
   */
  async anonymize(organizationId: string, id: string, userId?: string) {
    const current = await this.prisma.customer.findFirst({
      where: { id, organizationId },
      select: {
        id: true,
        status: true,
        anonymizedAt: true,
        loyaltyAccount: { select: { balanceCents: true } },
      },
    });

    if (!current) throw new NotFoundException('Cliente no encontrado');

    if (current.anonymizedAt) {
      return this.get(organizationId, id);
    }

    if ((current.loyaltyAccount?.balanceCents ?? 0) !== 0) {
      throw new BadRequestException(
        'El cliente tiene saldo de cashback. Resuélvelo antes de anonimizarlo.',
      );
    }

    const now = new Date();
    const anonymizedEmail = `anonimizado+${id}@privacidad.invalid`;
    const passwordHash = await hash(randomUUID());

    await this.prisma.$transaction(async (tx) => {
      await tx.customerSession.updateMany({
        where: { customerId: id, revokedAt: null },
        data: { revokedAt: now, revokedReason: 'ANONYMIZED' },
      });

      await tx.customerToken.deleteMany({ where: { customerId: id } });

      // Revalidar dentro de la transacción: un canje/ajuste concurrente pudo
      // dejar saldo después de la comprobación inicial.
      const loyalty = await tx.loyaltyAccount.findUnique({
        where: { customerId: id },
        select: { balanceCents: true },
      });

      if ((loyalty?.balanceCents ?? 0) !== 0) {
        throw new BadRequestException(
          'El cliente tiene saldo de cashback. Resuélvelo antes de anonimizarlo.',
        );
      }

      await tx.loyaltyCard.deleteMany({ where: { customerId: id } });
      await tx.loyaltyAccount.deleteMany({ where: { customerId: id } });

      await tx.customer.update({
        where: { id },
        data: {
          email: anonymizedEmail,
          name: 'Cliente anonimizado',
          phone: null,
          birthday: null,
          passwordHash,
          status: 'BLOCKED',
          emailVerified: false,
          marketingOptIn: false,
          lastLoginAt: null,
          anonymizedAt: now,
        },
      });

      await tx.auditLog.create({
        data: {
          organizationId,
          userId: userId ?? null,
          action: 'ANONYMIZE',
          entity: 'Customer',
          entityId: id,
          oldValues: { status: current.status },
          newValues: { anonymizedAt: now.toISOString() },
        },
      });
    });

    return this.get(organizationId, id);
  }
}
