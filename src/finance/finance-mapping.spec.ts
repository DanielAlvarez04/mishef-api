import { suggestFinanceCategory } from './finance-mapping';

const categories = [
  { id: 'cogs', name: 'Insumos y mercancía', group: 'COGS' as const },
  { id: 'rent', name: 'Renta', group: 'OCCUPANCY' as const },
  { id: 'utilities', name: 'Luz, agua y gas', group: 'OCCUPANCY' as const },
  { id: 'payroll', name: 'Nómina', group: 'PAYROLL' as const },
  { id: 'marketing', name: 'Marketing', group: 'OPEX' as const },
  { id: 'cleaning', name: 'Limpieza', group: 'OPEX' as const },
];

describe('suggestFinanceCategory', () => {
  it('sugiere COGS para un ticket de supermercado', () => {
    const result = suggestFinanceCategory(
      'TIENDA EJEMPLO jitomate cebolla tortillas queso',
      categories,
    );

    expect(result.categoryId).toBe('cogs');
    expect(result.reason).toBe('insumo');
  });

  it('sugiere servicios para un recibo de CFE', () => {
    const result = suggestFinanceCategory(
      'Comisión Federal de Electricidad CFE',
      categories,
    );

    expect(result.categoryId).toBe('utilities');
    expect(result.reason).toBe('servicio');
  });

  it('sugiere nómina para un pago de sueldos', () => {
    const result = suggestFinanceCategory(
      'Pago de nómina quincenal',
      categories,
    );

    expect(result.categoryId).toBe('payroll');
  });

  it('sugiere marketing para publicidad', () => {
    const result = suggestFinanceCategory(
      'Campaña de publicidad en Facebook',
      categories,
    );

    expect(result.categoryId).toBe('marketing');
  });

  it('cae en COGS cuando no reconoce el texto', () => {
    const result = suggestFinanceCategory('Gasto diverso', categories);
    expect(result.categoryId).toBe('cogs');
  });
});
