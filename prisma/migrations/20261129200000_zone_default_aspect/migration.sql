-- Unifica el aspecto por defecto de las zonas existentes a 5:3 (1000 x 600).
UPDATE "DiningZone" SET "canvasHeight" = 600;

-- Reacomoda las mesas que quedarían fuera del nuevo alto.
UPDATE "DiningTable" SET "height" = LEAST("height", 600);

UPDATE "DiningTable"
SET "posY" = GREATEST(0, 600 - "height")
WHERE "posY" + "height" > 600;
