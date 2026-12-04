-- Opciones de los componentes de un combo dentro de la línea del combo.
ALTER TABLE "OrderItemOption" ADD COLUMN "comboComponentId" TEXT;
ALTER TABLE "OrderItemOption" ADD COLUMN "componentName" TEXT;
