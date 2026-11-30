-- CreateEnum
CREATE TYPE "OrderGroupSplitMode" AS ENUM ('BY_GUEST', 'EQUAL');

-- CreateTable
CREATE TABLE "OrderGroupSplit" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "orderId" TEXT,
    "guestId" TEXT,
    "label" TEXT,
    "mode" "OrderGroupSplitMode" NOT NULL,
    "expectedAmount" DECIMAL(12,2) NOT NULL,
    "status" "SplitStatus" NOT NULL DEFAULT 'OPEN',
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrderGroupSplit_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "PaymentBatch" ADD COLUMN "groupSplitId" TEXT;

-- CreateIndex
CREATE INDEX "OrderGroupSplit_groupId_status_idx" ON "OrderGroupSplit"("groupId", "status");

-- CreateIndex
CREATE INDEX "OrderGroupSplit_orderId_idx" ON "OrderGroupSplit"("orderId");

-- CreateIndex
CREATE INDEX "PaymentBatch_groupSplitId_idx" ON "PaymentBatch"("groupSplitId");

-- AddForeignKey
ALTER TABLE "OrderGroupSplit" ADD CONSTRAINT "OrderGroupSplit_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "OrderGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderGroupSplit" ADD CONSTRAINT "OrderGroupSplit_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderGroupSplit" ADD CONSTRAINT "OrderGroupSplit_guestId_fkey" FOREIGN KEY ("guestId") REFERENCES "OrderGuest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentBatch" ADD CONSTRAINT "PaymentBatch_groupSplitId_fkey" FOREIGN KEY ("groupSplitId") REFERENCES "OrderGroupSplit"("id") ON DELETE SET NULL ON UPDATE CASCADE;
