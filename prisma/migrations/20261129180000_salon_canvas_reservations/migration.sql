-- AlterEnum
ALTER TYPE "DiningTableShape" ADD VALUE 'RECT';

-- AlterTable
ALTER TABLE "DiningZone"
ADD COLUMN "canvasWidth" INTEGER NOT NULL DEFAULT 1000,
ADD COLUMN "canvasHeight" INTEGER NOT NULL DEFAULT 600;

-- Las zonas existentes conservan el lienzo con el que se hizo el backfill.
UPDATE "DiningZone" SET "canvasHeight" = 625;

-- AlterTable
ALTER TABLE "DiningTable"
ALTER COLUMN "posX" SET DEFAULT 40,
ALTER COLUMN "posY" SET DEFAULT 40,
ALTER COLUMN "width" SET DEFAULT 64,
ALTER COLUMN "height" SET DEFAULT 64;

-- Compacta las mesas cuadradas que quedaron con el tamaño del backfill inicial.
UPDATE "DiningTable"
SET
    "width" = 64,
    "height" = 64,
    "posX" = "posX" + 18,
    "posY" = "posY" + 18
WHERE "width" = 100 AND "height" = 100;

-- CreateEnum
CREATE TYPE "TableReservationStatus" AS ENUM ('PENDING', 'SEATED', 'CANCELLED', 'NO_SHOW');

-- CreateTable
CREATE TABLE "TableReservation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "tableId" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "partySize" INTEGER NOT NULL DEFAULT 2,
    "reservedFor" TIMESTAMP(3) NOT NULL,
    "notes" TEXT,
    "status" "TableReservationStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TableReservation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TableReservation_tableId_status_reservedFor_idx" ON "TableReservation"("tableId", "status", "reservedFor");

-- CreateIndex
CREATE INDEX "TableReservation_organizationId_branchId_reservedFor_idx" ON "TableReservation"("organizationId", "branchId", "reservedFor");

-- AddForeignKey
ALTER TABLE "TableReservation" ADD CONSTRAINT "TableReservation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TableReservation" ADD CONSTRAINT "TableReservation_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TableReservation" ADD CONSTRAINT "TableReservation_tableId_fkey" FOREIGN KEY ("tableId") REFERENCES "DiningTable"("id") ON DELETE CASCADE ON UPDATE CASCADE;
