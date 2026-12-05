/**
 * Cálculo de food cost compartido por el reporte por artículo y el benchmark.
 *
 * El costo sale de la receta base × el costo actual del insumo; el precio se
 * compara **sin IVA**, que es como se mide el food cost en un restaurante.
 */

export interface FoodCostIngredient {
  quantity: unknown;
  isOptional: boolean;
  ingredient: { name: string; unitCost: unknown };
}

export interface FoodCostRecipe {
  variantId: string | null;
  isActive: boolean;
  ingredients: FoodCostIngredient[];
}

export interface FoodCostVariant {
  isPrimary: boolean;
  isActive: boolean;
  /** Costo manual de la presentación; `null` hereda el del artículo. */
  manualCost?: unknown;
}

export interface FoodCostItemInput {
  id: string;
  name: string;
  price: unknown;
  /** Costo manual para artículos sin receta. */
  manualCost?: unknown;
  /** Presentaciones activas; la principal manda para el costo manual. */
  variants?: FoodCostVariant[];
  taxRate: unknown;
  isCombo: boolean;
  recipes: FoodCostRecipe[];
}

export interface FoodCostRow {
  id: string;
  name: string;
  isCombo: boolean;
  price: number;
  netPrice: number;
  cost: number;
  foodCostPct: number;
  margin: number;
  marginPct: number;
  hasRecipe: boolean;
  missing: string[];
  complete: boolean;
  aboveTarget: boolean;
}

export interface FoodCostSummary {
  items: number;
  withRecipe: number;
  withoutRecipe: number;
  incomplete: number;
  aboveTarget: number;
  averageFoodCostPct: number | null;
}

const round2 = (value: number) =>
  Math.round((value + Number.EPSILON) * 100) / 100;
const round4 = (value: number) =>
  Math.round((value + Number.EPSILON) * 10000) / 10000;

export function computeFoodCost(
  items: FoodCostItemInput[],
  target: number,
  pricesIncludeTax = true,
): { items: FoodCostRow[]; summary: FoodCostSummary } {
  const rows = items.map((item) => {
    const activeRecipes = item.recipes.filter(
      (candidate) => candidate.isActive && candidate.ingredients.length > 0,
    );
    const recipe =
      activeRecipes.find((candidate) => candidate.variantId === null) ??
      activeRecipes[0];

    let cost = 0;
    const missing: string[] = [];

    if (recipe) {
      for (const line of recipe.ingredients) {
        // «Opcional» significa que se puede quitar, no que falte por defecto:
        // el costo estándar incluye la línea.
        const unitCost = line.ingredient.unitCost;

        if (!unitCost || Number(unitCost) <= 0) {
          missing.push(line.ingredient.name);
          continue;
        }

        cost += Number(line.quantity) * Number(unitCost);
      }
    }

    const price = Number(item.price);
    const taxRate = item.taxRate ? Number(item.taxRate) : 0;
    const netPrice =
      pricesIncludeTax && taxRate > 0 ? price / (1 + taxRate) : price;

    const hasRecipe = Boolean(recipe);
    const activeVariants = item.variants?.filter((variant) => variant.isActive);
    const primaryVariant =
      activeVariants?.find((variant) => variant.isPrimary) ??
      activeVariants?.[0];
    const manualCost = primaryVariant?.manualCost ?? item.manualCost;
    const usableManualCost = manualCost ? Number(manualCost) : 0;
    // La receta activa manda: el costo manual solo aplica cuando no hay una.
    const effectiveCost = hasRecipe ? cost : usableManualCost;
    const complete = hasRecipe
      ? missing.length === 0 && cost > 0
      : usableManualCost > 0;
    const foodCostPct = netPrice > 0 ? effectiveCost / netPrice : 0;

    return {
      id: item.id,
      name: item.name,
      isCombo: item.isCombo,
      price: round2(price),
      netPrice: round2(netPrice),
      cost: round2(effectiveCost),
      foodCostPct: round4(foodCostPct),
      margin: round2(netPrice - effectiveCost),
      marginPct: round4(1 - foodCostPct),
      hasRecipe,
      missing,
      complete,
      aboveTarget: complete && foodCostPct > target,
    };
  });

  const costed = rows.filter((row) => row.complete);

  return {
    items: rows,
    summary: {
      items: rows.length,
      withRecipe: rows.filter((row) => row.hasRecipe).length,
      withoutRecipe: rows.filter((row) => !row.hasRecipe).length,
      incomplete: rows.filter((row) => row.hasRecipe && !row.complete).length,
      aboveTarget: rows.filter((row) => row.aboveTarget).length,
      averageFoodCostPct: costed.length
        ? round4(
            costed.reduce((sum, row) => sum + row.foodCostPct, 0) /
              costed.length,
          )
        : null,
    },
  };
}
