-- CreateEnum
CREATE TYPE "TablePickerView" AS ENUM ('SALON', 'CARDS');

-- CreateEnum
CREATE TYPE "DiningTableShape" AS ENUM ('ROUND', 'SQUARE', 'BAR');

-- AlterTable
ALTER TABLE "Branch" ADD COLUMN "tablePickerView" "TablePickerView" NOT NULL DEFAULT 'SALON';

-- CreateTable
CREATE TABLE "DiningZone" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DiningZone_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DiningZone_branchId_name_key" ON "DiningZone"("branchId", "name");

-- CreateIndex
CREATE INDEX "DiningZone_organizationId_branchId_isActive_idx" ON "DiningZone"("organizationId", "branchId", "isActive");

-- AddForeignKey
ALTER TABLE "DiningZone" ADD CONSTRAINT "DiningZone_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DiningZone" ADD CONSTRAINT "DiningZone_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "DiningTable"
ADD COLUMN "zoneId" TEXT,
ADD COLUMN "shape" "DiningTableShape" NOT NULL DEFAULT 'SQUARE',
ADD COLUMN "posX" INTEGER NOT NULL DEFAULT 60,
ADD COLUMN "posY" INTEGER NOT NULL DEFAULT 60,
ADD COLUMN "width" INTEGER NOT NULL DEFAULT 120,
ADD COLUMN "height" INTEGER NOT NULL DEFAULT 120;

-- Backfill: una zona por cada nombre distinto de la columna heredada.
WITH "zoneNames" AS (
    SELECT DISTINCT
        "organizationId",
        "branchId",
        BTRIM("zone") AS "name"
    FROM "DiningTable"
    WHERE "zone" IS NOT NULL AND BTRIM("zone") <> ''
),
"rankedZones" AS (
    SELECT
        *,
        (ROW_NUMBER() OVER (PARTITION BY "branchId" ORDER BY "name") - 1)::int AS "sortOrder"
    FROM "zoneNames"
)
INSERT INTO "DiningZone" (
    "id",
    "organizationId",
    "branchId",
    "name",
    "sortOrder",
    "isActive",
    "createdAt",
    "updatedAt"
)
SELECT
    gen_random_uuid()::text,
    "organizationId",
    "branchId",
    "name",
    "sortOrder",
    true,
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
FROM "rankedZones";

-- Asignar cada mesa a su zona.
UPDATE "DiningTable" AS t
SET "zoneId" = z."id"
FROM "DiningZone" AS z
WHERE z."branchId" = t."branchId"
  AND z."name" = BTRIM(t."zone")
  AND t."zone" IS NOT NULL;

-- Repartir las mesas existentes en una cuadricula inicial de 5 x 5.
WITH "rankedTables" AS (
    SELECT
        "id",
        (ROW_NUMBER() OVER (
            PARTITION BY "branchId", "zoneId"
            ORDER BY "sortOrder", "number"
        ) - 1)::int AS "position"
    FROM "DiningTable"
)
UPDATE "DiningTable" AS t
SET
    "width" = 100,
    "height" = 100,
    "posX" = 90 + ((r."position" % 5) * 180),
    "posY" = 50 + ((r."position" / 5) * 115)
FROM "rankedTables" AS r
WHERE r."id" = t."id";

-- DropColumn
ALTER TABLE "DiningTable" DROP COLUMN "zone";

-- CreateIndex
CREATE INDEX "DiningTable_zoneId_idx" ON "DiningTable"("zoneId");

-- AddForeignKey
ALTER TABLE "DiningTable" ADD CONSTRAINT "DiningTable_zoneId_fkey" FOREIGN KEY ("zoneId") REFERENCES "DiningZone"("id") ON DELETE SET NULL ON UPDATE CASCADE;
