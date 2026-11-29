-- CreateEnum
CREATE TYPE "KitchenDeliveryPolicy" AS ENUM ('PER_ITEM', 'TOGETHER');

-- AlterTable
ALTER TABLE "Branch" ADD COLUMN "kitchenDeliveryPolicy" "KitchenDeliveryPolicy" NOT NULL DEFAULT 'TOGETHER';

-- AlterTable
ALTER TABLE "OrderItem"
ADD COLUMN "prepMinutes" INTEGER,
ADD COLUMN "kitchenStatus" "KitchenItemStatus" NOT NULL DEFAULT 'PENDING',
ADD COLUMN "kitchenStartedAt" TIMESTAMP(3),
ADD COLUMN "kitchenReadyAt" TIMESTAMP(3),
ADD COLUMN "kitchenHeldAt" TIMESTAMP(3),
ADD COLUMN "kitchenReleasedAt" TIMESTAMP(3),
ADD COLUMN "kitchenDeliveredAt" TIMESTAMP(3),
ADD COLUMN "kitchenVoidReason" TEXT;

-- CreateIndex
CREATE INDEX "OrderItem_kitchenStatus_idx" ON "OrderItem"("kitchenStatus");
CREATE INDEX "OrderItem_orderRoundId_kitchenStatus_idx" ON "OrderItem"("orderRoundId", "kitchenStatus");

-- Snapshot del tiempo de preparación del catálogo para artículos existentes.
UPDATE "OrderItem" oi
SET "prepMinutes" = p."prepMinutes"
FROM "Product" p
WHERE oi."productId" = p."id" AND p."prepMinutes" IS NOT NULL;

-- Rellenar el estado por artículo a partir del estado actual de la ronda.
UPDATE "OrderItem" oi
SET
  "kitchenStatus" = (
    CASE r.status
      WHEN 'PREPARING' THEN 'PREPARING'
      WHEN 'READY' THEN 'READY'
      WHEN 'PICKED_UP' THEN 'PICKED_UP'
      WHEN 'DELIVERED' THEN 'DELIVERED'
      WHEN 'CANCELLED' THEN 'VOID'
      ELSE 'PENDING'
    END
  )::"KitchenItemStatus",
  "kitchenStartedAt" = r."startedAt",
  "kitchenReadyAt" = r."readyAt",
  "kitchenDeliveredAt" = r."deliveredAt"
FROM "OrderRound" r
WHERE oi."orderRoundId" = r.id;
