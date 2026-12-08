-- IEPS separado del IVA en gastos e ingresos.
ALTER TABLE "FinanceEntry"
  ADD COLUMN "ieps" DECIMAL(12,2) NOT NULL DEFAULT 0;
