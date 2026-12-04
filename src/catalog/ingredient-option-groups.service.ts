import { Injectable } from '@nestjs/common';
import {
  OptionEffectAction,
  OptionSelection,
  Prisma,
} from '@prisma/client';

interface RecipeLine {
  id: string;
  ingredientId: string;
  presentationId: string | null;
  label: string | null;
  isOptional: boolean;
}

interface PresentationRow {
  id: string;
  name: string;
  isDefault: boolean;
  extraPrice: Prisma.Decimal;
}

interface IngredientContext {
  id: string;
  name: string;
  presentations: PresentationRow[];
  lines: RecipeLine[];
}

interface LibraryValue {
  id: string;
  presentationId: string | null;
  isNoOption: boolean;
  name: string;
}

interface EffectInput {
  action: OptionEffectAction;
  recipeIngredientId?: string | null;
  replacesIngredientId?: string | null;
  ingredientId?: string | null;
  presentationId?: string | null;
  quantity?: Prisma.Decimal | null;
}

/**
 * Mantiene los grupos de opciones que pertenecen a un insumo.
 *
 * Un insumo con varias presentaciones (o marcado como opcional en una receta)
 * estrena un solo grupo en la biblioteca del negocio. El grupo se comparte
 * entre todos los artículos que usan el insumo; el precio y los efectos se
 * guardan por artículo, así que editar un platillo no altera los demás.
 */
@Injectable()
export class IngredientOptionGroupsService {
  /** Sincroniza los grupos administrados de un artículo con sus recetas. */
  async syncItem(
    tx: Prisma.TransactionClient,
    organizationId: string | null,
    itemId: string,
  ) {
    if (!organizationId) return;

    // Si el artículo vende un insumo, sus variantes siempre reflejan las
    // presentaciones, aunque se edite desde el catálogo.
    const soldIngredient = await tx.ingredient.findFirst({
      where: { soldItemId: itemId, organizationId },
      select: { id: true },
    });

    if (soldIngredient) {
      await this.syncSoldItemVariants(
        tx,
        organizationId,
        soldIngredient.id,
      );
    }

    // Un artículo puede ser un borrador archivado cuya receta aún no tiene
    // `itemId`; comparten `catalogEntryId`.
    const item = await tx.item.findUnique({
      where: { id: itemId },
      select: { catalogEntryId: true },
    });

    const recipes = await tx.recipe.findMany({
      where: {
        isActive: true,
        OR: [
          { itemId },
          ...(item?.catalogEntryId
            ? [{ catalogEntryId: item.catalogEntryId }]
            : []),
        ],
      },
      select: {
        ingredients: {
          select: {
            id: true,
            ingredientId: true,
            presentationId: true,
            label: true,
            isOptional: true,
          },
        },
      },
    });

    const lines = recipes.flatMap((recipe) => recipe.ingredients);

    await this.syncLines(tx, organizationId, itemId, lines);
  }

  /**
   * Sincroniza el grupo de un insumo y las variantes de su artículo vendible.
   * Se llama cuando cambian sus presentaciones (nombre, precio extra o alta/baja).
   */
  async syncIngredient(
    tx: Prisma.TransactionClient,
    organizationId: string | null,
    ingredientId: string,
  ) {
    if (!organizationId) return;

    // Artículos publicados que usan el insumo en alguna receta.
    const draftEntries = await tx.recipe.findMany({
      where: {
        organizationId,
        isActive: true,
        itemId: null,
        catalogEntryId: { not: null },
        ingredients: { some: { ingredientId } },
      },
      select: { catalogEntryId: true },
    });

    const entryIds = [
      ...new Set(
        draftEntries
          .map((recipe) => recipe.catalogEntryId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];

    const items = await tx.item.findMany({
      where: {
        organizationId,
        OR: [
          {
            recipes: {
              some: {
                isActive: true,
                ingredients: { some: { ingredientId } },
              },
            },
          },
          ...(entryIds.length > 0
            ? [{ catalogEntryId: { in: entryIds } }]
            : []),
        ],
      },
      select: { id: true },
    });

    for (const item of items) {
      await this.syncItem(tx, organizationId, item.id);
    }

    await this.syncSoldItemVariants(tx, organizationId, ingredientId);
  }

  private async syncLines(
    tx: Prisma.TransactionClient,
    organizationId: string,
    itemId: string,
    lines: RecipeLine[],
  ) {
    const byIngredient = new Map<string, RecipeLine[]>();

    for (const line of lines) {
      const current = byIngredient.get(line.ingredientId) ?? [];
      current.push(line);
      byIngredient.set(line.ingredientId, current);
    }

    const ingredients = await tx.ingredient.findMany({
      where: {
        id: { in: [...byIngredient.keys()] },
        OR: [{ organizationId }, { organizationId: null }],
      },
      select: {
        id: true,
        name: true,
        soldItemId: true,
        presentations: {
          where: { isActive: true },
          orderBy: [{ isDefault: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
          select: {
            id: true,
            name: true,
            isDefault: true,
            extraPrice: true,
          },
        },
      },
    });

    const required = new Map<string, IngredientContext>();

    for (const ingredient of ingredients) {
      // El insumo vendido como artículo ya elige su presentación con variantes;
      // no debe repetirse como grupo de opciones.
      if (ingredient.soldItemId === itemId) continue;

      const ingredientLines = byIngredient.get(ingredient.id) ?? [];
      const needsGroup =
        ingredient.presentations.length > 1 ||
        ingredientLines.some((line) => line.isOptional);

      if (!needsGroup) continue;

      required.set(ingredient.id, {
        ...ingredient,
        lines: ingredientLines,
      });
    }

    const existingGroups = await tx.itemOptionGroup.findMany({
      where: { itemId },
      select: {
        id: true,
        group: { select: { ingredientId: true } },
      },
    });

    // Los grupos administrados que ya no corresponden a una receta se sueltan
    // del artículo; el grupo de la biblioteca se conserva.
    for (const group of existingGroups) {
      if (
        group.group.ingredientId &&
        !required.has(group.group.ingredientId)
      ) {
        await tx.itemOptionGroup.delete({ where: { id: group.id } });
      }
    }

    let sortOrder = existingGroups.filter(
      (group) => group.group.ingredientId,
    ).length;

    for (const context of required.values()) {
      await this.syncItemGroup(
        tx,
        organizationId,
        itemId,
        context,
        sortOrder,
      );
      sortOrder += 1;
    }
  }

  private async syncItemGroup(
    tx: Prisma.TransactionClient,
    organizationId: string,
    itemId: string,
    context: IngredientContext,
    sortOrder: number,
  ) {
    const anyOptional = context.lines.some((line) => line.isOptional);

    if (context.presentations.length === 0 && !anyOptional) return;

    const library = await this.ensureLibraryGroup(
      tx,
      organizationId,
      context,
    );

    const isRequired = context.lines.some((line) => !line.isOptional);
    const defaultPresentationId = this.defaultPresentationId(context);
    const needsSin = context.lines.some((line) => line.isOptional);

    let itemGroup = await tx.itemOptionGroup.findUnique({
      where: { itemId_groupId: { itemId, groupId: library.groupId } },
      include: { values: { include: { effects: true } } },
    });

    if (!itemGroup) {
      itemGroup = await tx.itemOptionGroup.create({
        data: {
          itemId,
          groupId: library.groupId,
          isRequired,
          selection: OptionSelection.SINGLE,
          minSelect: isRequired ? 1 : 0,
          maxSelect: 1,
          sortOrder,
        },
        include: { values: { include: { effects: true } } },
      });
    } else {
      const data: Prisma.ItemOptionGroupUncheckedUpdateInput = {};

      if (itemGroup.isRequired !== isRequired) {
        data.isRequired = isRequired;
      }

      const minSelect = isRequired ? 1 : 0;

      if (itemGroup.minSelect !== minSelect) data.minSelect = minSelect;
      if (itemGroup.maxSelect !== 1) data.maxSelect = 1;
      if (itemGroup.selection !== OptionSelection.SINGLE) {
        data.selection = OptionSelection.SINGLE;
      }
      if (itemGroup.sortOrder !== sortOrder) data.sortOrder = sortOrder;

      if (Object.keys(data).length > 0) {
        itemGroup = await tx.itemOptionGroup.update({
          where: { id: itemGroup.id },
          data,
          include: { values: { include: { effects: true } } },
        });
      }
    }

    const sinValue = library.values.find((value) => value.isNoOption);

    const keptValueIds = new Set<string>();

    for (const [index, presentation] of context.presentations.entries()) {
      const libraryValue = library.values.find(
        (value) => value.presentationId === presentation.id,
      );

      if (!libraryValue) continue;

      keptValueIds.add(libraryValue.id);

      const isDefault = presentation.id === defaultPresentationId;
      const price = presentation.extraPrice;
      const effects = context.lines.map((line) =>
        this.replacementEffect(line, presentation.id),
      );

      await this.upsertItemValue(
        tx,
        itemGroup.id,
        libraryValue.id,
        {
          price,
          isDefault,
          sortOrder: index,
          effects,
        },
        itemGroup.values,
      );
    }

    if (sinValue && needsSin) {
      keptValueIds.add(sinValue.id);

      const effects = context.lines
        .filter((line) => line.isOptional)
        .map((line) => this.removalEffect(line));

      await this.upsertItemValue(
        tx,
        itemGroup.id,
        sinValue.id,
        {
          price: new Prisma.Decimal(0),
          isDefault: false,
          sortOrder: context.presentations.length,
          effects,
        },
        itemGroup.values,
      );
    }

    const stale = itemGroup.values.filter(
      (value) => !keptValueIds.has(value.valueId ?? ''),
    );

    if (stale.length > 0) {
      await tx.itemOptionValue.updateMany({
        where: { id: { in: stale.map((value) => value.id) } },
        data: { isActive: false, isDefault: false },
      });
    }
  }

  private async upsertItemValue(
    tx: Prisma.TransactionClient,
    itemOptionGroupId: string,
    valueId: string,
    desired: {
      price: Prisma.Decimal;
      isDefault: boolean;
      sortOrder: number;
      effects: EffectInput[];
    },
    currentValues: Array<{
      id: string;
      valueId: string | null;
      priceDelta: Prisma.Decimal;
      priceOverridden: boolean;
      isDefault: boolean;
      sortOrder: number;
      isActive: boolean;
      effects: Array<{
        action: OptionEffectAction;
        recipeIngredientId: string | null;
        replacesIngredientId: string | null;
        ingredientId: string | null;
        presentationId: string | null;
        quantity: Prisma.Decimal | null;
      }>;
    }>,
  ) {
    const current = currentValues.find((value) => value.valueId === valueId);

    if (!current) {
      const created = await tx.itemOptionValue.create({
        data: {
          itemOptionGroupId,
          valueId,
          priceDelta: desired.price,
          priceOverridden: false,
          isDefault: desired.isDefault,
          sortOrder: desired.sortOrder,
          isActive: true,
        },
        select: { id: true },
      });

      if (desired.effects.length > 0) {
        await tx.itemOptionEffect.createMany({
          data: desired.effects.map((effect) => ({
            itemOptionValueId: created.id,
            ...effect,
          })),
        });
      }
      return;
    }

    const data: Prisma.ItemOptionValueUncheckedUpdateInput = {};

    if (
      !current.priceOverridden &&
      !current.priceDelta.equals(desired.price)
    ) {
      data.priceDelta = desired.price;
    }
    if (current.isDefault !== desired.isDefault) {
      data.isDefault = desired.isDefault;
    }
    if (current.sortOrder !== desired.sortOrder) {
      data.sortOrder = desired.sortOrder;
    }
    if (!current.isActive) data.isActive = true;

    if (Object.keys(data).length > 0) {
      await tx.itemOptionValue.update({
        where: { id: current.id },
        data,
      });
    }

    if (
      this.effectsSignature(current.effects) !==
      this.effectsSignature(desired.effects)
    ) {
      await tx.itemOptionEffect.deleteMany({
        where: { itemOptionValueId: current.id },
      });

      if (desired.effects.length > 0) {
        await tx.itemOptionEffect.createMany({
          data: desired.effects.map((effect) => ({
            itemOptionValueId: current.id,
            ...effect,
          })),
        });
      }
    }
  }

  private async ensureLibraryGroup(
    tx: Prisma.TransactionClient,
    organizationId: string,
    context: IngredientContext,
  ): Promise<{ groupId: string; values: LibraryValue[] }> {
    let group = await tx.optionGroup.findFirst({
      where: { organizationId, ingredientId: context.id },
      select: { id: true, name: true },
    });

    const description = `Presentaciones de ${context.name}`;

    if (!group) {
      // Si el negocio ya tenía un grupo manual con el nombre del insumo, se
      // adopta para no romper el guardado por el nombre único.
      const sameName = await tx.optionGroup.findFirst({
        where: { organizationId, name: context.name },
        select: { id: true, name: true, ingredientId: true },
      });

      if (sameName && !sameName.ingredientId) {
        await tx.optionGroup.update({
          where: { id: sameName.id },
          data: {
            ingredientId: context.id,
            description,
            isActive: true,
          },
        });
        group = { id: sameName.id, name: sameName.name };
      } else {
        group = await tx.optionGroup.create({
          data: {
            organizationId,
            ingredientId: context.id,
            name: sameName
              ? `${context.name} (${context.id.slice(-4)})`
              : context.name,
            description,
          },
          select: { id: true, name: true },
        });
      }

      for (const [index, presentation] of context.presentations.entries()) {
        const existing = await tx.optionValue.findFirst({
          where: { groupId: group.id, name: presentation.name },
          select: { id: true },
        });

        if (existing) {
          await tx.optionValue.update({
            where: { id: existing.id },
            data: {
              presentationId: presentation.id,
              sortOrder: index,
              isActive: true,
            },
          });
        } else {
          await tx.optionValue.create({
            data: {
              groupId: group.id,
              presentationId: presentation.id,
              name: presentation.name,
              sortOrder: index,
            },
          });
        }
      }
    } else {
      const nameTaken = await tx.optionGroup.findFirst({
        where: {
          organizationId,
          name: context.name,
          id: { not: group.id },
        },
        select: { id: true },
      });

      const data: Prisma.OptionGroupUncheckedUpdateInput = {};

      if (!nameTaken && group.name !== context.name) {
        data.name = context.name;
      }

      await tx.optionGroup.update({
        where: { id: group.id },
        data: {
          ...data,
          description,
          isActive: true,
        },
      });

      for (const [index, presentation] of context.presentations.entries()) {
        const existing = await tx.optionValue.findFirst({
          where: { groupId: group.id, presentationId: presentation.id },
          select: { id: true, name: true, sortOrder: true, isActive: true },
        });

        if (existing) {
          const valueData: Prisma.OptionValueUncheckedUpdateInput = {};

          if (existing.name !== presentation.name) {
            valueData.name = presentation.name;
          }
          if (existing.sortOrder !== index) valueData.sortOrder = index;
          if (!existing.isActive) valueData.isActive = true;

          if (Object.keys(valueData).length > 0) {
            await tx.optionValue.update({
              where: { id: existing.id },
              data: valueData,
            });
          }
        } else {
          await tx.optionValue.create({
            data: {
              groupId: group.id,
              presentationId: presentation.id,
              name: presentation.name,
              sortOrder: index,
            },
          });
        }
      }

      const activePresentationIds = context.presentations.map(
        (presentation) => presentation.id,
      );

      await tx.optionValue.updateMany({
        where: {
          groupId: group.id,
          isNoOption: false,
          presentationId: { notIn: activePresentationIds },
        },
        data: { isActive: false },
      });
    }

    const needsSin = context.lines.some((line) => line.isOptional);
    const sinName = `Sin ${context.name}`;
    let sin = await tx.optionValue.findFirst({
      where: {
        groupId: group.id,
        isNoOption: true,
        presentationId: null,
      },
      select: { id: true, name: true, isActive: true },
    });

    if (!sin) {
      const sameName = await tx.optionValue.findFirst({
        where: {
          groupId: group.id,
          name: sinName,
          presentationId: null,
        },
        select: { id: true, name: true, isActive: true },
      });

      if (sameName) {
        await tx.optionValue.update({
          where: { id: sameName.id },
          data: { isNoOption: true, isActive: needsSin },
        });
        sin = { ...sameName, isActive: needsSin };
      }
    }

    if (needsSin) {
      if (!sin) {
        await tx.optionValue.create({
          data: {
            groupId: group.id,
            name: sinName,
            isNoOption: true,
            sortOrder: 1000,
          },
        });
      } else {
        const data: Prisma.OptionValueUncheckedUpdateInput = {};

        if (sin.name !== sinName) data.name = sinName;
        if (!sin.isActive) data.isActive = true;

        if (Object.keys(data).length > 0) {
          await tx.optionValue.update({
            where: { id: sin.id },
            data,
          });
        }
      }
    } else if (sin?.isActive) {
      await tx.optionValue.update({
        where: { id: sin.id },
        data: { isActive: false },
      });
    }

    const values = await tx.optionValue.findMany({
      where: { groupId: group.id, isActive: true },
      select: {
        id: true,
        presentationId: true,
        isNoOption: true,
        name: true,
      },
    });

    return { groupId: group.id, values };
  }

  /**
   * Alinea las variantes del insumo vendible con sus presentaciones activas.
   * Los precios marcados como excepción no se tocan.
   */
  async syncSoldItemVariants(
    tx: Prisma.TransactionClient,
    organizationId: string,
    ingredientId: string,
  ) {
    const ingredient = await tx.ingredient.findFirst({
      where: { id: ingredientId, organizationId },
      select: {
        id: true,
        soldItemId: true,
        presentations: {
          where: { isActive: true },
          orderBy: [{ isDefault: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
          select: {
            id: true,
            name: true,
            isDefault: true,
            extraPrice: true,
          },
        },
      },
    });

    if (!ingredient?.soldItemId || ingredient.presentations.length === 0) {
      return;
    }

    const itemId = ingredient.soldItemId;
    const variants = await tx.itemVariant.findMany({
      where: { itemId },
    });

    const defaultPresentation =
      ingredient.presentations.find((presentation) => presentation.isDefault) ??
      ingredient.presentations[0];

    const keptIds = new Set<string>();

    for (const [index, presentation] of ingredient.presentations.entries()) {
      const match =
        variants.find(
          (variant) => variant.presentationId === presentation.id,
        ) ??
        variants.find(
          (variant) =>
            !variant.presentationId &&
            variant.name.trim().toLowerCase() ===
              presentation.name.trim().toLowerCase(),
        );

      if (match) {
        keptIds.add(match.id);

        const data: Prisma.ItemVariantUncheckedUpdateInput = {};

        if (match.presentationId !== presentation.id) {
          data.presentationId = presentation.id;
        }
        if (match.name !== presentation.name) data.name = presentation.name;
        if (match.sortOrder !== index) data.sortOrder = index;
        if (!match.isActive) data.isActive = true;
        if (
          !match.priceOverridden &&
          !match.priceAdjust.equals(presentation.extraPrice)
        ) {
          data.priceAdjust = presentation.extraPrice;
        }

        if (Object.keys(data).length > 0) {
          await tx.itemVariant.update({
            where: { id: match.id },
            data,
          });
        }
      } else {
        const created = await tx.itemVariant.create({
          data: {
            itemId,
            presentationId: presentation.id,
            name: presentation.name,
            priceAdjust: presentation.extraPrice,
            sortOrder: index,
            isActive: true,
          },
        });

        keptIds.add(created.id);
      }
    }

    const stale = variants.filter((variant) => !keptIds.has(variant.id));

    if (stale.length > 0) {
      await tx.itemVariant.updateMany({
        where: { id: { in: stale.map((variant) => variant.id) } },
        data: { isActive: false, isPrimary: false },
      });
    }

    await tx.itemVariant.updateMany({
      where: { itemId },
      data: { isPrimary: false },
    });

    const primary =
      variants.find(
        (variant) =>
          variant.presentationId === defaultPresentation.id &&
          keptIds.has(variant.id),
      ) ??
      (await tx.itemVariant.findFirst({
        where: {
          itemId,
          presentationId: defaultPresentation.id,
          isActive: true,
        },
        select: { id: true },
      }));

    if (primary) {
      await tx.itemVariant.update({
        where: { id: primary.id },
        data: { isPrimary: true, isActive: true },
      });
    }
  }

  private defaultPresentationId(context: IngredientContext) {
    const preferred = context.lines
      .map((line) => line.presentationId)
      .find(
        (id): id is string =>
          Boolean(id) &&
          context.presentations.some((presentation) => presentation.id === id),
      );

    return (
      preferred ??
      context.presentations.find((presentation) => presentation.isDefault)?.id ??
      context.presentations[0]?.id ??
      null
    );
  }

  private replacementEffect(
    line: RecipeLine,
    presentationId: string,
  ): EffectInput {
    return {
      action: OptionEffectAction.REPLACE,
      recipeIngredientId: line.id,
      ingredientId: line.ingredientId,
      presentationId,
    };
  }

  private removalEffect(line: RecipeLine): EffectInput {
    return {
      action: OptionEffectAction.REMOVE,
      recipeIngredientId: line.id,
    };
  }

  private effectsSignature(effects: ReadonlyArray<EffectInput>) {
    return JSON.stringify(
      [...effects]
        .map(
          (effect) =>
            `${effect.action}|${effect.recipeIngredientId ?? ''}|${
              effect.replacesIngredientId ?? ''
            }|${effect.ingredientId ?? ''}|${effect.presentationId ?? ''}|${
              effect.quantity?.toString() ?? ''
            }`,
        )
        .sort(),
    );
  }
}
