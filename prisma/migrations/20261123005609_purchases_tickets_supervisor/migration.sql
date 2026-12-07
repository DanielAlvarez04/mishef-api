-- Migración idempotente.
--
-- Producción ya tenía `Category.color` por una migración de master, así que
-- esta migración debe poder reintentarse después de un fallo parcial sin
-- volver a crear enums, columnas, tablas, índices ni llaves foráneas.

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "PurchaseStatus" AS ENUM ('PROCESSING', 'NEEDS_REVIEW', 'APPROVED', 'REJECTED', 'FAILED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AlterEnum
ALTER TYPE "InventoryMovementType" ADD VALUE IF NOT EXISTS 'PURCHASE';

-- AlterEnum
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'SUPERVISOR';

-- AlterTable
ALTER TABLE "Category" ADD COLUMN IF NOT EXISTS "color" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "Supplier" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "rfc" TEXT,
    "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "defaultTaxRate" DECIMAL(5,4),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Supplier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "SupplierProduct" (
    "id" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "rawName" TEXT NOT NULL,
    "normalizedName" TEXT NOT NULL,
    "ingredientId" TEXT,
    "quantity" DECIMAL(12,4) NOT NULL,
    "unit" "UnitCode" NOT NULL,
    "lastUnitCostGross" DECIMAL(12,6),
    "timesSeen" INTEGER NOT NULL DEFAULT 0,
    "lastSeenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "Purchase" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT,
    "supplierId" TEXT,
    "folio" TEXT,
    "purchasedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "total" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "status" "PurchaseStatus" NOT NULL DEFAULT 'PROCESSING',
    "documentKey" TEXT,
    "documentMime" TEXT,
    "extractedJson" JSONB,
    "confidence" DECIMAL(5,4),
    "dedupeKey" TEXT,
    "createdBy" TEXT,
    "approvedBy" TEXT,
    "approvedAt" TIMESTAMP(3),
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Purchase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "PurchaseItem" (
    "id" TEXT NOT NULL,
    "purchaseId" TEXT NOT NULL,
    "rawDescription" TEXT NOT NULL,
    "ingredientId" TEXT,
    "quantity" DECIMAL(12,4) NOT NULL,
    "unit" "UnitCode" NOT NULL,
    "unitCostGross" DECIMAL(12,6) NOT NULL,
    "lineTotalGross" DECIMAL(12,2) NOT NULL,
    "confidence" DECIMAL(5,4),
    "mappingSource" TEXT,
    "taxRate" DECIMAL(5,4),
    "taxAmount" DECIMAL(12,2),

    CONSTRAINT "PurchaseItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Supplier_organizationId_idx" ON "Supplier"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "Supplier_organizationId_name_key" ON "Supplier"("organizationId", "name");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SupplierProduct_ingredientId_idx" ON "SupplierProduct"("ingredientId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "SupplierProduct_supplierId_normalizedName_key" ON "SupplierProduct"("supplierId", "normalizedName");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "Purchase_dedupeKey_key" ON "Purchase"("dedupeKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Purchase_organizationId_status_purchasedAt_idx" ON "Purchase"("organizationId", "status", "purchasedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Purchase_branchId_purchasedAt_idx" ON "Purchase"("branchId", "purchasedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Purchase_supplierId_purchasedAt_idx" ON "Purchase"("supplierId", "purchasedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "PurchaseItem_purchaseId_idx" ON "PurchaseItem"("purchaseId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "PurchaseItem_ingredientId_idx" ON "PurchaseItem"("ingredientId");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "Supplier" ADD CONSTRAINT "Supplier_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "SupplierProduct" ADD CONSTRAINT "SupplierProduct_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "SupplierProduct" ADD CONSTRAINT "SupplierProduct_ingredientId_fkey" FOREIGN KEY ("ingredientId") REFERENCES "Ingredient"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "PurchaseItem" ADD CONSTRAINT "PurchaseItem_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "PurchaseItem" ADD CONSTRAINT "PurchaseItem_ingredientId_fkey" FOREIGN KEY ("ingredientId") REFERENCES "Ingredient"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
