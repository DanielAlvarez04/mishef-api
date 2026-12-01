-- AlterTable
ALTER TABLE "Organization" ADD COLUMN "kitchenQueueMinutes" INTEGER NOT NULL DEFAULT 5;

-- AlterTable
ALTER TABLE "OrderRound" ADD COLUMN "pickedUpAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN "kitchenPickedUpAt" TIMESTAMP(3);
