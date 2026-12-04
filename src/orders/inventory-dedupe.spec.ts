import { Prisma, UnitCode } from '@prisma/client';

import { OrdersService } from './orders.service';

const d = (value: string | number) => new Prisma.Decimal(value);

type ConsumeRound = (
  tx: unknown,
  organizationId: string | null,
  userId: string,
  order: {
    tableNumber: string | null;
    isTakeaway: boolean;
    branchId: string | null;
  },
  roundId: string,
  options?: { orderItemIds?: string[] },
) => Promise<unknown>;

function buildService() {
  return new OrdersService(
    {} as never, // prisma: no se usa en consumeRound
    {} as never, // events
    {} as never, // analytics
    {} as never, // kitchen
    {} as never, // kitchen ticketing
    {} as never, // splits
    {} as never, // groups
    {} as never, // tickets
  );
}

function buildTx() {
  const keys = new Set<string>();
  const movements: Array<{ dedupeKey: string; quantity: Prisma.Decimal }> = [];
  const tx = {
    orderItem: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'oi1',
          orderRoundId: 'round1',
          itemId: 'item1',
          itemVariantId: 'A',
          quantity: 1,
          extras: [],
          exclusions: [],
          ingredientChoices: [],
          options: [],
          item: {
            isCombo: false,
            variants: [{ id: 'A', recipeFactor: d(1) }],
            recipes: [
              {
                variantId: null,
                ingredients: [
                  {
                    ingredientId: 'ing1',
                    variantId: null,
                    quantity: d(2),
                    options: [],
                  },
                ],
              },
            ],
            extras: [],
            comboComponents: [],
          },
        },
      ]),
    },
    ingredientPresentation: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 'presentation1', name: 'Principal' }),
    },
    inventoryMovement: {
      findUnique: jest.fn().mockImplementation(({ where }) =>
        keys.has(where.dedupeKey) ? { id: 'movement-existing' } : null,
      ),
      create: jest.fn().mockImplementation(({ data }) => {
        keys.add(data.dedupeKey);
        movements.push({
          dedupeKey: data.dedupeKey,
          quantity: data.quantity,
        });
        return data;
      }),
    },
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest
      .fn()
      .mockResolvedValueOnce([{ quantity: d(8) }])
      .mockResolvedValueOnce([
        { currentStock: d(8), name: 'Ingrediente', displayUnit: UnitCode.UNIT },
      ]),
  };

  return { tx, movements };
}

describe('consumeRound — deduplicación por artículo', () => {
  it('descuenta una sola vez el mismo orderItemId al repetir el inicio', async () => {
    const service = buildService();
    const { tx, movements } = buildTx();
    const consume = (
      service as unknown as { consumeRound: ConsumeRound }
    ).consumeRound.bind(service);
    const order = {
      tableNumber: null,
      isTakeaway: true,
      branchId: 'branch1',
    };

    await consume(tx, 'org1', 'user1', order, 'round1', {
      orderItemIds: ['oi1'],
    });
    await consume(tx, 'org1', 'user1', order, 'round1', {
      orderItemIds: ['oi1'],
    });

    expect(tx.inventoryMovement.create).toHaveBeenCalledTimes(1);
    expect(movements).toHaveLength(1);
    expect(movements[0].dedupeKey).toBe('item:oi1:ing1');
    expect(movements[0].quantity.toString()).toBe('-2');
    // El segundo intento encontró el movimiento y no volvió a tocar stock.
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
  });
});
