-- Cortes parciales de caja (blind count) sin cerrar el turno.
CREATE TABLE "CashCut" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT,
    "sessionId" TEXT NOT NULL,
    "userId" TEXT,
    "countedCash" DECIMAL(12,2) NOT NULL,
    "expectedCash" DECIMAL(12,2) NOT NULL,
    "difference" DECIMAL(12,2) NOT NULL,
    "notes" TEXT,
    "snapshot" JSONB NOT NULL,
    "cutIdempotencyKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CashCut_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CashCut_cutIdempotencyKey_key"
    ON "CashCut"("cutIdempotencyKey");

CREATE INDEX "CashCut_organizationId_createdAt_idx"
    ON "CashCut"("organizationId", "createdAt");

CREATE INDEX "CashCut_sessionId_createdAt_idx"
    ON "CashCut"("sessionId", "createdAt");

ALTER TABLE "CashCut"
    ADD CONSTRAINT "CashCut_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CashCut"
    ADD CONSTRAINT "CashCut_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CashCut"
    ADD CONSTRAINT "CashCut_sessionId_fkey"
    FOREIGN KEY ("sessionId") REFERENCES "CashSession"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CashCut"
    ADD CONSTRAINT "CashCut_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
