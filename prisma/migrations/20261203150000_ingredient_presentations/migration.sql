-- Presentaciones de insumos y stock por presentación.
CREATE TABLE "IngredientPresentation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT,
    "ingredientId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sku" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "unitCost" DECIMAL(12,6),
    "minStock" DECIMAL(12,4),
    "maxStock" DECIMAL(12,4),
    "locationId" TEXT,
    "extraPrice" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "organizationStock" DECIMAL(12,4) NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "IngredientPresentation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "IngredientPresentation_ingredientId_name_key"
    ON "IngredientPresentation"("ingredientId", "name");
CREATE INDEX "IngredientPresentation_organizationId_isActive_idx"
    ON "IngredientPresentation"("organizationId", "isActive");
CREATE INDEX "IngredientPresentation_ingredientId_idx"
    ON "IngredientPresentation"("ingredientId");

CREATE TABLE "IngredientPresentationStock" (
    "id" TEXT NOT NULL,
    "presentationId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "quantity" DECIMAL(12,4) NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "IngredientPresentationStock_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "IngredientPresentationStock_presentationId_branchId_key"
    ON "IngredientPresentationStock"("presentationId", "branchId");
CREATE INDEX "IngredientPresentationStock_branchId_idx"
    ON "IngredientPresentationStock"("branchId");

ALTER TABLE "IngredientPresentation"
    ADD CONSTRAINT "IngredientPresentation_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "IngredientPresentation"
    ADD CONSTRAINT "IngredientPresentation_ingredientId_fkey"
    FOREIGN KEY ("ingredientId") REFERENCES "Ingredient"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "IngredientPresentation"
    ADD CONSTRAINT "IngredientPresentation_locationId_fkey"
    FOREIGN KEY ("locationId") REFERENCES "IngredientLocation"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "IngredientPresentationStock"
    ADD CONSTRAINT "IngredientPresentationStock_presentationId_fkey"
    FOREIGN KEY ("presentationId") REFERENCES "IngredientPresentation"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "IngredientPresentationStock"
    ADD CONSTRAINT "IngredientPresentationStock_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "InventoryMovement"
    ADD COLUMN "presentationId" TEXT,
    ADD COLUMN "presentationName" TEXT;
ALTER TABLE "Waste"
    ADD COLUMN "presentationId" TEXT,
    ADD COLUMN "presentationName" TEXT;
ALTER TABLE "RecipeIngredient"
    ADD COLUMN "presentationId" TEXT;

CREATE INDEX "InventoryMovement_presentationId_idx"
    ON "InventoryMovement"("presentationId");
CREATE INDEX "Waste_presentationId_idx"
    ON "Waste"("presentationId");

ALTER TABLE "InventoryMovement"
    ADD CONSTRAINT "InventoryMovement_presentationId_fkey"
    FOREIGN KEY ("presentationId") REFERENCES "IngredientPresentation"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Waste"
    ADD CONSTRAINT "Waste_presentationId_fkey"
    FOREIGN KEY ("presentationId") REFERENCES "IngredientPresentation"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "RecipeIngredient"
    ADD CONSTRAINT "RecipeIngredient_presentationId_fkey"
    FOREIGN KEY ("presentationId") REFERENCES "IngredientPresentation"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

-- Cada insumo existente recibe su presentación principal.
INSERT INTO "IngredientPresentation" (
    "id", "organizationId", "ingredientId", "name", "isDefault", "isActive",
    "sortOrder", "unitCost", "minStock", "maxStock", "locationId",
    "organizationStock", "extraPrice", "createdAt", "updatedAt"
)
SELECT
    gen_random_uuid()::text, i."organizationId", i."id", 'Principal', true, true,
    0, i."unitCost", i."minStock", i."maxStock", i."locationId",
    i."currentStock", 0, NOW(), NOW()
FROM "Ingredient" i
WHERE NOT EXISTS (
    SELECT 1 FROM "IngredientPresentation" p
    WHERE p."ingredientId" = i."id" AND p."isDefault" = true
);

-- Stock por sucursal existente -> presentación principal.
INSERT INTO "IngredientPresentationStock" (
    "id", "presentationId", "branchId", "quantity", "createdAt", "updatedAt"
)
SELECT gen_random_uuid()::text, p."id", bs."branchId", bs."quantity", NOW(), NOW()
FROM "BranchStock" bs
JOIN "IngredientPresentation" p
    ON p."ingredientId" = bs."ingredientId" AND p."isDefault" = true
WHERE NOT EXISTS (
    SELECT 1 FROM "IngredientPresentationStock" ps
    WHERE ps."presentationId" = p."id" AND ps."branchId" = bs."branchId"
);

UPDATE "InventoryMovement" m
SET "presentationId" = p."id", "presentationName" = p."name"
FROM "IngredientPresentation" p
WHERE m."ingredientId" = p."ingredientId"
  AND p."isDefault" = true
  AND m."presentationId" IS NULL;

UPDATE "Waste" w
SET "presentationId" = p."id", "presentationName" = p."name"
FROM "IngredientPresentation" p
WHERE w."ingredientId" = p."ingredientId"
  AND p."isDefault" = true
  AND w."presentationId" IS NULL;

UPDATE "RecipeIngredient" r
SET "presentationId" = p."id"
FROM "IngredientPresentation" p
WHERE r."ingredientId" = p."ingredientId"
  AND p."isDefault" = true
  AND r."presentationId" IS NULL;
