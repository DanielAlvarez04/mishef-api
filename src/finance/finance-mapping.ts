import type { FinanceCategoryGroup } from '@prisma/client';

export interface FinanceMappingCategory {
  id: string;
  name: string;
  group: FinanceCategoryGroup;
}

export interface FinanceCategorySuggestion {
  categoryId: string | null;
  categoryName: string | null;
  reason: string | null;
}

interface CategoryRule {
  test: RegExp;
  names: string[];
  group: FinanceCategoryGroup;
  reason: string;
}

/**
 * Reglas deterministas para sugerir una categoría.
 *
 * No sustituyen la revisión humana: solo preseleccionan una categoría para que
 * el usuario confirme o cambie. Se evalúan en orden, de lo más específico a lo
 * más general.
 */
const RULES: CategoryRule[] = [
  {
    test: /(renta|arrendamiento|arrendadora)/i,
    names: ['Renta'],
    group: 'OCCUPANCY',
    reason: 'renta',
  },
  {
    test: /(luz|agua|\bgas\b|internet|telefono|teléfono|telmex|izzi|totalplay|cfe|comision federal|comisión federal)/i,
    names: ['Luz, agua y gas', 'Internet y teléfono'],
    group: 'OCCUPANCY',
    reason: 'servicio',
  },
  {
    test: /(nomina|nómina|sueldo|salario|imss|infonavit)/i,
    names: ['Nómina'],
    group: 'PAYROLL',
    reason: 'nómina',
  },
  {
    test: /(publicidad|marketing|facebook|instagram|google ads|anuncio|promocion|promoción)/i,
    names: ['Marketing'],
    group: 'OPEX',
    reason: 'marketing',
  },
  {
    test: /(limpieza|detergente|cloro|jabon|jabón|papel|sanitizante)/i,
    names: ['Limpieza'],
    group: 'OPEX',
    reason: 'limpieza',
  },
  {
    test: /(mantenimiento|reparacion|reparación|plomero|electricista|refaccion|refacción)/i,
    names: ['Mantenimiento'],
    group: 'OPEX',
    reason: 'mantenimiento',
  },
  {
    test: /(comision|comisión|bbva|banorte|santander|hsbc|banamex|banco)/i,
    names: ['Comisiones bancarias'],
    group: 'OPEX',
    reason: 'comisión bancaria',
  },
  {
    test: /(software|sistema|licencia|suscripcion|suscripción|\bpos\b|facturacion|facturación)/i,
    names: ['Software y servicios'],
    group: 'OPEX',
    reason: 'software',
  },
  {
    test: /(super|walmart|soriana|heb|comer|bodega|mercado|abarrotes|fruta|verdura|carne|pollo|tortilla|queso|jitomate|cebolla|insumo|mayorista)/i,
    names: ['Insumos y mercancía'],
    group: 'COGS',
    reason: 'insumo',
  },
  {
    test: /(ticket|factura|compra)/i,
    names: ['Insumos y mercancía'],
    group: 'COGS',
    reason: 'compra',
  },
];

export function suggestFinanceCategory(
  text: string,
  categories: FinanceMappingCategory[],
): FinanceCategorySuggestion {
  const haystack = text.toLowerCase();

  for (const rule of RULES) {
    if (!rule.test.test(haystack)) continue;

    const byName = categories.find((category) =>
      rule.names.some(
        (name) => category.name.toLowerCase() === name.toLowerCase(),
      ),
    );
    const chosen =
      byName ?? categories.find((category) => category.group === rule.group);

    if (chosen) {
      return {
        categoryId: chosen.id,
        categoryName: chosen.name,
        reason: rule.reason,
      };
    }
  }

  const fallback = categories.find((category) => category.group === 'COGS');
  return {
    categoryId: fallback?.id ?? null,
    categoryName: fallback?.name ?? null,
    reason: fallback ? 'compra' : null,
  };
}
