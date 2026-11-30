-- CreateEnum
CREATE TYPE "OrderGroupStatus" AS ENUM ('OPEN', 'CLOSED', 'CANCELLED');

-- CreateTable
CREATE TABLE "OrderGroup" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "label" TEXT,
    "status" "OrderGroupStatus" NOT NULL DEFAULT 'OPEN',
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "OrderGroup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderGroupTable" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "tableId" TEXT NOT NULL,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leftAt" TIMESTAMP(3),

    CONSTRAINT "OrderGroupTable_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentBatch" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT,
    "branchId" TEXT,
    "groupId" TEXT NOT NULL,
    "userId" TEXT,
    "method" "PaymentMethod" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "tipAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "tipPercent" DECIMAL(5,2),
    "tipSource" "TipSource" NOT NULL DEFAULT 'NONE',
    "tipBaseAmount" DECIMAL(12,2),
    "tipRecipientId" TEXT,
    "cashReceived" DECIMAL(12,2),
    "changeGiven" DECIMAL(12,2),
    "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
    "sessionId" TEXT,
    "idempotencyKey" TEXT,
    "reference" TEXT,
    "provider" TEXT,
    "providerOrderId" TEXT,
    "providerPreferenceId" TEXT,
    "providerPaymentId" TEXT,
    "providerCheckoutUrl" TEXT,
    "providerStatus" TEXT,
    "providerStatusDetail" TEXT,
    "terminalId" TEXT,
    "expiresAt" TIMESTAMP(3),
    "providerData" JSONB,
    "paidAt" TIMESTAMP(3),
    "confirmedAt" TIMESTAMP(3),
    "confirmedById" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentBatch_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "groupId" TEXT;

-- AlterTable
ALTER TABLE "PosDraft" ADD COLUMN     "groupId" TEXT;

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "batchId" TEXT;

-- CreateIndex
CREATE INDEX "OrderGroup_organizationId_branchId_status_idx" ON "OrderGroup"("organizationId", "branchId", "status");

-- CreateIndex
CREATE INDEX "OrderGroup_branchId_status_idx" ON "OrderGroup"("branchId", "status");

-- CreateIndex
CREATE INDEX "OrderGroupTable_groupId_leftAt_idx" ON "OrderGroupTable"("groupId", "leftAt");

-- CreateIndex
CREATE INDEX "OrderGroupTable_tableId_leftAt_idx" ON "OrderGroupTable"("tableId", "leftAt");

-- Una mesa solo puede estar en un grupo abierto a la vez. El índice parcial
-- conserva las filas históricas con `leftAt` no nulo.
CREATE UNIQUE INDEX "OrderGroupTable_one_active_per_table"
ON "OrderGroupTable"("tableId")
WHERE "leftAt" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "PaymentBatch_providerOrderId_key" ON "PaymentBatch"("providerOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentBatch_providerPreferenceId_key" ON "PaymentBatch"("providerPreferenceId");

-- CreateIndex
CREATE INDEX "PaymentBatch_groupId_status_idx" ON "PaymentBatch"("groupId", "status");

-- CreateIndex
CREATE INDEX "PaymentBatch_sessionId_idx" ON "PaymentBatch"("sessionId");

-- CreateIndex
CREATE INDEX "PaymentBatch_provider_providerStatus_idx" ON "PaymentBatch"("provider", "providerStatus");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentBatch_organizationId_idempotencyKey_key" ON "PaymentBatch"("organizationId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "Order_groupId_status_idx" ON "Order"("groupId", "status");

-- CreateIndex
CREATE INDEX "Payment_batchId_idx" ON "Payment"("batchId");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_batchId_orderId_key" ON "Payment"("batchId", "orderId");

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "OrderGroup"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderGroup" ADD CONSTRAINT "OrderGroup_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderGroup" ADD CONSTRAINT "OrderGroup_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderGroupTable" ADD CONSTRAINT "OrderGroupTable_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "OrderGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderGroupTable" ADD CONSTRAINT "OrderGroupTable_tableId_fkey" FOREIGN KEY ("tableId") REFERENCES "DiningTable"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "PaymentBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentBatch" ADD CONSTRAINT "PaymentBatch_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "OrderGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;
