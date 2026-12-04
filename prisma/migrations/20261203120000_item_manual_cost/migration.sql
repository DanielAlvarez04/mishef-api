-- Costo manual para artículos sin receta (productos de reventa).
ALTER TABLE "Product" ADD COLUMN "manualCost" DECIMAL(12,2);
