-- Separa la cantidad impresa en el ticket de la cantidad que entra al inventario.
ALTER TABLE "PurchaseItem"
  ADD COLUMN "sourceQuantity" DECIMAL(12,4),
  ADD COLUMN "sourceUnit" "UnitCode",
  ADD COLUMN "aliasQuantity" DECIMAL(12,4),
  ADD COLUMN "aliasUnit" "UnitCode";
