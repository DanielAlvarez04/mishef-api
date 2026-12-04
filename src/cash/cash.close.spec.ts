import { Prisma, CashSessionStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CashService } from './cash.service';

function build() {
  const prisma: Record<string, any> = {
    cashSession: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: jest.fn(),
    },
    payment: {
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    cashMovement: { findMany: jest.fn().mockResolvedValue([]) },
    cashCut: {
      findUnique: jest.fn(),
      create: jest.fn(),
    },
    user: { findMany: jest.fn().mockResolvedValue([]) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn(),
  };

  prisma.$transaction.mockImplementation((fn: any) => fn(prisma));

  const service = new CashService(
    prisma as unknown as PrismaService,
    { printText: jest.fn() } as never,
  );

  return { service, prisma };
}

function session(overrides: Record<string, unknown> = {}) {
  return {
    id: 's1',
    organizationId: 'org1',
    branchId: null,
    status: CashSessionStatus.OPEN,
    openedById: 'u1',
    openedAt: new Date('2026-11-17T18:00:00Z'),
    openingFloat: new Prisma.Decimal(500),
    closedById: null,
    closedAt: null,
    countedCash: null,
    expectedCash: null,
    difference: null,
    notes: null,
    closeIdempotencyKey: null,
    createdAt: new Date('2026-11-17T18:00:00Z'),
    updatedAt: new Date('2026-11-17T18:00:00Z'),
    branch: null,
    openedBy: null,
    closedBy: null,
    ...overrides,
  };
}

describe('CashService — corte parcial ciego', () => {
  it('guarda el corte sin cerrar la sesión y calcula la diferencia', async () => {
    const { service, prisma } = build();
    prisma.cashSession.findFirst.mockResolvedValue(session());
    prisma.cashCut.create.mockImplementation(({ data }: any) =>
      Promise.resolve({
        id: 'cut1',
        ...data,
        user: null,
        branch: null,
        createdAt: new Date('2026-11-17T18:30:00Z'),
      }),
    );

    const result = await service.createCut('org1', 's1', 'u1', {
      countedCash: 480,
      notes: 'Corte antes del cambio de turno',
    });

    expect(result.expectedCash).toBe(500);
    expect(result.countedCash).toBe(480);
    expect(result.difference).toBe(-20);
    expect(result.notes).toBe('Corte antes del cambio de turno');
    expect(prisma.cashSession.updateMany).not.toHaveBeenCalled();
    expect(prisma.cashCut.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sessionId: 's1',
          countedCash: new Prisma.Decimal(480),
          expectedCash: new Prisma.Decimal(500),
          difference: new Prisma.Decimal(-20),
        }),
      }),
    );
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'cash.cut.created' }),
      }),
    );
  });
});

describe('CashService — cierre idempotente', () => {
  it('devuelve el mismo cierre al reintentar con la misma clave', async () => {
    const { service, prisma } = build();
    const closed = session({
      status: CashSessionStatus.CLOSED,
      closedById: 'u1',
      closedAt: new Date('2026-11-17T19:00:00Z'),
      countedCash: new Prisma.Decimal(500),
      expectedCash: new Prisma.Decimal(500),
      difference: new Prisma.Decimal(0),
      closeIdempotencyKey: 'key-1',
    });

    prisma.cashSession.findFirst
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(closed);
    prisma.cashSession.findUniqueOrThrow.mockResolvedValue(closed);

    const first = await service.close('org1', 's1', 'u1', {
      countedCash: 500,
      idempotencyKey: 'key-1',
    });

    expect(first.session.status).toBe(CashSessionStatus.CLOSED);
    expect(prisma.cashSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          closeIdempotencyKey: 'key-1',
          countedCash: new Prisma.Decimal(500),
        }),
      }),
    );

    const second = await service.close('org1', 's1', 'u1', {
      countedCash: 500,
      idempotencyKey: 'key-1',
    });

    expect(second.session.status).toBe(CashSessionStatus.CLOSED);
    expect(prisma.cashSession.updateMany).toHaveBeenCalledTimes(1);
  });

  it('rechaza un cierre distinto sobre una caja ya cerrada', async () => {
    const { service, prisma } = build();
    prisma.cashSession.findFirst.mockResolvedValue(
      session({
        status: CashSessionStatus.CLOSED,
        closeIdempotencyKey: 'key-1',
      }),
    );

    await expect(
      service.close('org1', 's1', 'u1', {
        countedCash: 400,
        idempotencyKey: 'key-2',
      }),
    ).rejects.toBeTruthy();
  });

  it('bloquea el cierre si hay pagos por conciliar', async () => {
    const { service, prisma } = build();
    prisma.cashSession.findFirst.mockResolvedValue(session());
    prisma.payment.count.mockResolvedValueOnce(2);

    await expect(
      service.close('org1', 's1', 'u1', {
        countedCash: 500,
        idempotencyKey: 'key-1',
      }),
    ).rejects.toThrow('pagos por conciliar');
  });
});
