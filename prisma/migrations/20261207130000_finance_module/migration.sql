-- CreateEnum
CREATE TYPE "FinanceAccountType" AS ENUM ('CASH', 'BANK', 'CARD', 'WALLET');

-- CreateEnum
CREATE TYPE "FinanceCategoryGroup" AS ENUM ('REVENUE', 'COGS', 'PAYROLL', 'OPEX', 'OCCUPANCY', 'TAX', 'FINANCING', 'CAPEX', 'OTHER');

-- CreateEnum
CREATE TYPE "FinanceCostBehavior" AS ENUM ('FIXED', 'VARIABLE', 'MIXED');

-- CreateEnum
CREATE TYPE "FinanceEntryKind" AS ENUM ('EXPENSE', 'OTHER_INCOME');

-- CreateEnum
CREATE TYPE "FinanceEntryDirection" AS ENUM ('IN', 'OUT');

-- CreateEnum
CREATE TYPE "FinanceEntryStatus" AS ENUM ('DRAFT', 'CONFIRMED', 'PAID', 'VOID');

-- CreateEnum
CREATE TYPE "FinanceEntrySource" AS ENUM ('MANUAL', 'AI_RECEIPT', 'CASH', 'PURCHASE', 'RECURRING', 'IMPORT');

-- CreateEnum
CREATE TYPE "FinancePaymentMethod" AS ENUM ('CASH', 'CARD', 'TRANSFER', 'OTHER');

-- AlterTable
ALTER TABLE "AiDocument" ADD COLUMN     "documentType" TEXT,
ADD COLUMN     "financeEntryId" TEXT;

-- AlterTable
ALTER TABLE "CashMovement" ADD COLUMN     "attachmentKey" TEXT,
ADD COLUMN     "categoryId" TEXT,
ADD COLUMN     "financeEntryId" TEXT,
ADD COLUMN     "supplierId" TEXT;

-- AlterTable
ALTER TABLE "Purchase" ADD COLUMN     "dueDate" TIMESTAMP(3),
ADD COLUMN     "financeEntryId" TEXT,
ADD COLUMN     "invoiceUuid" TEXT,
ADD COLUMN     "paymentStatus" TEXT,
ADD COLUMN     "subtotal" DECIMAL(12,2),
ADD COLUMN     "tax" DECIMAL(12,2);

-- CreateTable
CREATE TABLE "FinanceAccount" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT,
    "name" TEXT NOT NULL,
    "type" "FinanceAccountType" NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'MXN',
    "openingBalance" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FinanceAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FinanceCategory" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "group" "FinanceCategoryGroup" NOT NULL,
    "costBehavior" "FinanceCostBehavior" NOT NULL DEFAULT 'VARIABLE',
    "isDeductible" BOOLEAN NOT NULL DEFAULT true,
    "defaultTaxRate" DECIMAL(5,4),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FinanceCategory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FinanceEntry" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT,
    "kind" "FinanceEntryKind" NOT NULL,
    "direction" "FinanceEntryDirection" NOT NULL,
    "status" "FinanceEntryStatus" NOT NULL DEFAULT 'DRAFT',
    "issueDate" DATE NOT NULL,
    "dueDate" DATE,
    "paidAt" TIMESTAMP(3),
    "currency" TEXT NOT NULL DEFAULT 'MXN',
    "subtotal" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "tax" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "categoryId" TEXT,
    "accountId" TEXT,
    "supplierId" TEXT,
    "customerName" TEXT,
    "description" TEXT NOT NULL,
    "reference" TEXT,
    "source" "FinanceEntrySource" NOT NULL DEFAULT 'MANUAL',
    "sourceId" TEXT,
    "documentKey" TEXT,
    "documentMime" TEXT,
    "cfdiUuid" TEXT,
    "rfc" TEXT,
    "notes" TEXT,
    "createdById" TEXT,
    "approvedById" TEXT,
    "approvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FinanceEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FinanceEntryLine" (
    "id" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "quantity" DECIMAL(12,4) NOT NULL DEFAULT 1,
    "unit" "UnitCode",
    "unitPrice" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "subtotal" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "taxRate" DECIMAL(5,4),
    "tax" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "ingredientId" TEXT,
    "itemId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FinanceEntryLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FinancePayment" (
    "id" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL,
    "method" "FinancePaymentMethod" NOT NULL DEFAULT 'CASH',
    "reference" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FinancePayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FinanceTransfer" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT,
    "fromAccountId" TEXT NOT NULL,
    "toAccountId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "fee" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "reference" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FinanceTransfer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FinanceAccount_organizationId_branchId_type_idx" ON "FinanceAccount"("organizationId", "branchId", "type");

-- CreateIndex
CREATE UNIQUE INDEX "FinanceAccount_organizationId_name_key" ON "FinanceAccount"("organizationId", "name");

-- CreateIndex
CREATE INDEX "FinanceCategory_organizationId_group_isActive_idx" ON "FinanceCategory"("organizationId", "group", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "FinanceCategory_organizationId_name_key" ON "FinanceCategory"("organizationId", "name");

-- CreateIndex
CREATE INDEX "FinanceEntry_organizationId_issueDate_kind_status_idx" ON "FinanceEntry"("organizationId", "issueDate", "kind", "status");

-- CreateIndex
CREATE INDEX "FinanceEntry_organizationId_branchId_issueDate_idx" ON "FinanceEntry"("organizationId", "branchId", "issueDate");

-- CreateIndex
CREATE INDEX "FinanceEntry_accountId_issueDate_idx" ON "FinanceEntry"("accountId", "issueDate");

-- CreateIndex
CREATE INDEX "FinanceEntry_categoryId_issueDate_idx" ON "FinanceEntry"("categoryId", "issueDate");

-- CreateIndex
CREATE INDEX "FinanceEntry_supplierId_issueDate_idx" ON "FinanceEntry"("supplierId", "issueDate");

-- CreateIndex
CREATE INDEX "FinanceEntryLine_entryId_idx" ON "FinanceEntryLine"("entryId");

-- CreateIndex
CREATE INDEX "FinanceEntryLine_ingredientId_idx" ON "FinanceEntryLine"("ingredientId");

-- CreateIndex
CREATE INDEX "FinanceEntryLine_itemId_idx" ON "FinanceEntryLine"("itemId");

-- CreateIndex
CREATE INDEX "FinancePayment_entryId_idx" ON "FinancePayment"("entryId");

-- CreateIndex
CREATE INDEX "FinancePayment_accountId_paidAt_idx" ON "FinancePayment"("accountId", "paidAt");

-- CreateIndex
CREATE INDEX "FinanceTransfer_organizationId_occurredAt_idx" ON "FinanceTransfer"("organizationId", "occurredAt");

-- CreateIndex
CREATE INDEX "FinanceTransfer_fromAccountId_idx" ON "FinanceTransfer"("fromAccountId");

-- CreateIndex
CREATE INDEX "FinanceTransfer_toAccountId_idx" ON "FinanceTransfer"("toAccountId");

-- CreateIndex
CREATE INDEX "AiDocument_financeEntryId_idx" ON "AiDocument"("financeEntryId");

-- CreateIndex
CREATE UNIQUE INDEX "CashMovement_financeEntryId_key" ON "CashMovement"("financeEntryId");

-- CreateIndex
CREATE INDEX "CashMovement_categoryId_idx" ON "CashMovement"("categoryId");

-- CreateIndex
CREATE INDEX "CashMovement_supplierId_idx" ON "CashMovement"("supplierId");

-- CreateIndex
CREATE UNIQUE INDEX "Purchase_financeEntryId_key" ON "Purchase"("financeEntryId");

-- AddForeignKey
ALTER TABLE "CashMovement" ADD CONSTRAINT "CashMovement_financeEntryId_fkey" FOREIGN KEY ("financeEntryId") REFERENCES "FinanceEntry"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CashMovement" ADD CONSTRAINT "CashMovement_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "FinanceCategory"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CashMovement" ADD CONSTRAINT "CashMovement_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiDocument" ADD CONSTRAINT "AiDocument_financeEntryId_fkey" FOREIGN KEY ("financeEntryId") REFERENCES "FinanceEntry"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_financeEntryId_fkey" FOREIGN KEY ("financeEntryId") REFERENCES "FinanceEntry"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceAccount" ADD CONSTRAINT "FinanceAccount_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceAccount" ADD CONSTRAINT "FinanceAccount_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceCategory" ADD CONSTRAINT "FinanceCategory_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceEntry" ADD CONSTRAINT "FinanceEntry_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceEntry" ADD CONSTRAINT "FinanceEntry_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceEntry" ADD CONSTRAINT "FinanceEntry_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "FinanceCategory"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceEntry" ADD CONSTRAINT "FinanceEntry_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "FinanceAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceEntry" ADD CONSTRAINT "FinanceEntry_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceEntry" ADD CONSTRAINT "FinanceEntry_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceEntry" ADD CONSTRAINT "FinanceEntry_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceEntryLine" ADD CONSTRAINT "FinanceEntryLine_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "FinanceEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceEntryLine" ADD CONSTRAINT "FinanceEntryLine_ingredientId_fkey" FOREIGN KEY ("ingredientId") REFERENCES "Ingredient"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceEntryLine" ADD CONSTRAINT "FinanceEntryLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinancePayment" ADD CONSTRAINT "FinancePayment_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "FinanceEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinancePayment" ADD CONSTRAINT "FinancePayment_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "FinanceAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinancePayment" ADD CONSTRAINT "FinancePayment_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceTransfer" ADD CONSTRAINT "FinanceTransfer_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceTransfer" ADD CONSTRAINT "FinanceTransfer_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceTransfer" ADD CONSTRAINT "FinanceTransfer_fromAccountId_fkey" FOREIGN KEY ("fromAccountId") REFERENCES "FinanceAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceTransfer" ADD CONSTRAINT "FinanceTransfer_toAccountId_fkey" FOREIGN KEY ("toAccountId") REFERENCES "FinanceAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceTransfer" ADD CONSTRAINT "FinanceTransfer_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
