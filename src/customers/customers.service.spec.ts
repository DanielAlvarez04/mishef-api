import { BadRequestException } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';
import { CustomersService } from './customers.service';

function build() {
  const tx = {
    customerSession: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    customerToken: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    loyaltyCard: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    loyaltyAccount: {
      findUnique: jest.fn().mockResolvedValue({ balanceCents: 0 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    customer: { update: jest.fn().mockResolvedValue({}) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };

  const prisma: Record<string, any> = {
    customer: { findFirst: jest.fn() },
    $transaction: jest.fn((callback: (client: typeof tx) => unknown) =>
      callback(tx),
    ),
  };

  const service = new CustomersService(prisma as unknown as PrismaService);
  const get = jest
    .spyOn(service, 'get')
    .mockResolvedValue({ id: 'c1' } as never);

  return { service, prisma, tx, get };
}

describe('CustomersService.anonymize', () => {
  it('rechaza la anonimización si hay cashback pendiente', async () => {
    const { service, prisma } = build();
    prisma.customer.findFirst.mockResolvedValue({
      id: 'c1',
      status: 'ACTIVE',
      anonymizedAt: null,
      loyaltyAccount: { balanceCents: 150 },
    });

    await expect(service.anonymize('org1', 'c1', 'u1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('anonimiza la PII, revoca el acceso y audita sin guardar PII', async () => {
    const { service, prisma, tx, get } = build();
    prisma.customer.findFirst.mockResolvedValue({
      id: 'c1',
      status: 'ACTIVE',
      anonymizedAt: null,
      loyaltyAccount: { balanceCents: 0 },
    });

    await service.anonymize('org1', 'c1', 'u1');

    expect(get).toHaveBeenCalledWith('org1', 'c1');
    expect(tx.customer.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'c1' },
        data: expect.objectContaining({
          name: 'Cliente anonimizado',
          email: 'anonimizado+c1@privacidad.invalid',
          status: 'BLOCKED',
          marketingOptIn: false,
          anonymizedAt: expect.any(Date),
        }),
      }),
    );
    expect(tx.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'ANONYMIZE',
          entity: 'Customer',
          entityId: 'c1',
          oldValues: { status: 'ACTIVE' },
        }),
      }),
    );
    expect(tx.loyaltyAccount.deleteMany).toHaveBeenCalledWith({
      where: { customerId: 'c1' },
    });
    expect(tx.loyaltyCard.deleteMany).toHaveBeenCalledWith({
      where: { customerId: 'c1' },
    });
  });

  it('es idempotente si el cliente ya fue anonimizado', async () => {
    const { service, prisma, get } = build();
    prisma.customer.findFirst.mockResolvedValue({
      id: 'c1',
      status: 'BLOCKED',
      anonymizedAt: new Date(),
      loyaltyAccount: null,
    });

    await service.anonymize('org1', 'c1', 'u1');

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledWith('org1', 'c1');
  });
});
