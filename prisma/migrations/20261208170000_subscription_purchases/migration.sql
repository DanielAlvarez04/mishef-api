-- CreateEnum
CREATE TYPE "SubscriptionPurchaseKind" AS ENUM ('PLAN_CHANGE', 'ADD_BRANCH', 'PLAN_AND_BRANCH');

-- CreateEnum
CREATE TYPE "SubscriptionPurchaseStatus" AS ENUM ('PENDING', 'PAID', 'APPLIED', 'CANCELED', 'FAILED');

-- CreateEnum
CREATE TYPE "SubscriptionCheckoutMode" AS ENUM ('ONE_TIME', 'NEW_PREAPPROVAL', 'MANUAL');

-- CreateEnum
CREATE TYPE "BranchCreditStatus" AS ENUM ('AVAILABLE', 'CONSUMED', 'EXPIRED');

-- CreateTable
CREATE TABLE "SubscriptionPurchase" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "kind" "SubscriptionPurchaseKind" NOT NULL,
    "checkoutMode" "SubscriptionCheckoutMode" NOT NULL,
    "fromPlanId" TEXT NOT NULL,
    "toPlanId" TEXT NOT NULL,
    "interval" "BillingInterval" NOT NULL,
    "fromQuantity" INTEGER NOT NULL,
    "toQuantity" INTEGER NOT NULL,
    "creditCents" INTEGER NOT NULL DEFAULT 0,
    "chargeCents" INTEGER NOT NULL,
    "recurringAmountCents" INTEGER NOT NULL,
    "periodStart" TIMESTAMP(3),
    "periodEnd" TIMESTAMP(3),
    "status" "SubscriptionPurchaseStatus" NOT NULL DEFAULT 'PENDING',
    "providerPreferenceId" TEXT,
    "providerInitPoint" TEXT,
    "providerPreapprovalId" TEXT,
    "providerPaymentId" TEXT,
    "payerEmail" TEXT,
    "appliedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SubscriptionPurchase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BranchCredit" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "purchaseId" TEXT NOT NULL,
    "status" "BranchCreditStatus" NOT NULL DEFAULT 'AVAILABLE',
    "consumedByBranchId" TEXT,
    "expiresAt" TIMESTAMP(3),
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BranchCredit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionPurchase_providerPreferenceId_key" ON "SubscriptionPurchase"("providerPreferenceId");

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionPurchase_providerPaymentId_key" ON "SubscriptionPurchase"("providerPaymentId");

-- CreateIndex
CREATE INDEX "SubscriptionPurchase_organizationId_status_idx" ON "SubscriptionPurchase"("organizationId", "status");

-- CreateIndex
CREATE INDEX "SubscriptionPurchase_subscriptionId_status_idx" ON "SubscriptionPurchase"("subscriptionId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "BranchCredit_purchaseId_key" ON "BranchCredit"("purchaseId");

-- CreateIndex
CREATE UNIQUE INDEX "BranchCredit_consumedByBranchId_key" ON "BranchCredit"("consumedByBranchId");

-- CreateIndex
CREATE INDEX "BranchCredit_organizationId_status_expiresAt_idx" ON "BranchCredit"("organizationId", "status", "expiresAt");

-- AddForeignKey
ALTER TABLE "SubscriptionPurchase" ADD CONSTRAINT "SubscriptionPurchase_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionPurchase" ADD CONSTRAINT "SubscriptionPurchase_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "OrganizationSubscription"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionPurchase" ADD CONSTRAINT "SubscriptionPurchase_fromPlanId_fkey" FOREIGN KEY ("fromPlanId") REFERENCES "Plan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionPurchase" ADD CONSTRAINT "SubscriptionPurchase_toPlanId_fkey" FOREIGN KEY ("toPlanId") REFERENCES "Plan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BranchCredit" ADD CONSTRAINT "BranchCredit_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BranchCredit" ADD CONSTRAINT "BranchCredit_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "SubscriptionPurchase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BranchCredit" ADD CONSTRAINT "BranchCredit_consumedByBranchId_fkey" FOREIGN KEY ("consumedByBranchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;
