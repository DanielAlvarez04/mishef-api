-- Costo manual por presentación y modo de impuesto del negocio.
ALTER TABLE "ProductVariant" ADD COLUMN "manualCost" DECIMAL(12,2);

ALTER TABLE "Organization"
  ADD COLUMN "pricesIncludeTax" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "Order"
  ADD COLUMN "pricesIncludeTax" BOOLEAN NOT NULL DEFAULT true;
