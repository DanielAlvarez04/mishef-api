-- Grupos de opciones compartidos por insumo y presentaciones en variantes.
ALTER TABLE "OptionGroup"
    ADD COLUMN "ingredientId" TEXT;

CREATE UNIQUE INDEX "OptionGroup_organizationId_ingredientId_key"
    ON "OptionGroup"("organizationId", "ingredientId");
CREATE INDEX "OptionGroup_ingredientId_idx"
    ON "OptionGroup"("ingredientId");

ALTER TABLE "OptionGroup"
    ADD CONSTRAINT "OptionGroup_ingredientId_fkey"
    FOREIGN KEY ("ingredientId") REFERENCES "Ingredient"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "OptionValue"
    ADD COLUMN "presentationId" TEXT,
    ADD COLUMN "isNoOption" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX "OptionValue_groupId_presentationId_key"
    ON "OptionValue"("groupId", "presentationId");
CREATE INDEX "OptionValue_presentationId_idx"
    ON "OptionValue"("presentationId");

ALTER TABLE "OptionValue"
    ADD CONSTRAINT "OptionValue_presentationId_fkey"
    FOREIGN KEY ("presentationId") REFERENCES "IngredientPresentation"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ItemOptionValue"
    ADD COLUMN "priceOverridden" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "ProductVariant"
    ADD COLUMN "presentationId" TEXT,
    ADD COLUMN "priceOverridden" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX "ProductVariant_productId_presentationId_key"
    ON "ProductVariant"("productId", "presentationId");
CREATE INDEX "ProductVariant_presentationId_idx"
    ON "ProductVariant"("presentationId");

ALTER TABLE "ProductVariant"
    ADD CONSTRAINT "ProductVariant_presentationId_fkey"
    FOREIGN KEY ("presentationId") REFERENCES "IngredientPresentation"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ItemOptionEffect"
    ADD COLUMN "presentationId" TEXT;

CREATE INDEX "ItemOptionEffect_presentationId_idx"
    ON "ItemOptionEffect"("presentationId");

ALTER TABLE "ItemOptionEffect"
    ADD CONSTRAINT "ItemOptionEffect_presentationId_fkey"
    FOREIGN KEY ("presentationId") REFERENCES "IngredientPresentation"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

-- Variantes existentes del insumo vendido: enlazar por nombre con su presentación.
-- Solo la primera variante de cada nombre y solo si esa presentación no está ya
-- enlazada, para no violar el único (productId, presentationId).
WITH matched AS (
    SELECT
        v."id" AS variant_id,
        p."id" AS presentation_id,
        row_number() OVER (
            PARTITION BY v."productId", p."id"
            ORDER BY v."id"
        ) AS position
    FROM "ProductVariant" v
    JOIN "Product" it ON it."id" = v."productId"
    JOIN "Ingredient" i ON i."soldItemId" = it."id"
    JOIN "IngredientPresentation" p ON p."ingredientId" = i."id"
    WHERE v."presentationId" IS NULL
      AND lower(btrim(v."name")) = lower(btrim(p."name"))
      AND NOT EXISTS (
          SELECT 1
          FROM "ProductVariant" used
          WHERE used."productId" = v."productId"
            AND used."presentationId" = p."id"
      )
)
UPDATE "ProductVariant" v
SET "presentationId" = matched.presentation_id
FROM matched
WHERE v."id" = matched.variant_id
  AND matched.position = 1;

-- Un precio distinto del extra global ya era una excepción del artículo.
UPDATE "ProductVariant" v
SET "priceOverridden" = true
FROM "IngredientPresentation" p
WHERE v."presentationId" = p."id"
  AND v."priceAdjust" <> p."extraPrice";
