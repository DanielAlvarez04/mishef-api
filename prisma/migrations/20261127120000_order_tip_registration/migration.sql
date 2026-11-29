-- AlterTable
ALTER TABLE "Order" ADD COLUMN "closedAt" TIMESTAMP(3),
ADD COLUMN "tipRegisteredAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Order_organizationId_status_closedAt_idx" ON "Order"("organizationId", "status", "closedAt");
