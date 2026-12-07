import { BadRequestException } from '@nestjs/common';

import { computeFinanceEntryAmounts } from './finance-calculations';

describe('computeFinanceEntryAmounts', () => {
  it('calcula subtotal, IVA y total a partir de líneas', () => {
    const result = computeFinanceEntryAmounts({
      lines: [
        { description: 'Jitomate', quantity: 2, unitPrice: 45, taxRate: 0.16 },
        { description: 'Cebolla', quantity: 1, unitPrice: 30, taxRate: 0.16 },
      ],
    });

    expect(result.subtotal).toBe(120);
    expect(result.tax).toBe(19.2);
    expect(result.total).toBe(139.2);
    expect(result.lines).toHaveLength(2);
  });

  it('deriva el subtotal desde el total y el IVA', () => {
    const result = computeFinanceEntryAmounts({ total: 116, tax: 16 });

    expect(result.subtotal).toBe(100);
    expect(result.tax).toBe(16);
    expect(result.total).toBe(116);
  });

  it('usa el total capturado cuando no hay líneas ni IVA', () => {
    const result = computeFinanceEntryAmounts({ total: 250 });

    expect(result.subtotal).toBe(250);
    expect(result.tax).toBe(0);
    expect(result.total).toBe(250);
  });

  it('rechaza un total en cero', () => {
    expect(() => computeFinanceEntryAmounts({ total: 0 })).toThrow(
      BadRequestException,
    );
  });
});
