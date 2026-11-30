-- CreateEnum
CREATE TYPE "OrderMergeStatus" AS ENUM ('ACTIVE', 'UNDONE');

-- CreateTable
CREATE TABLE "OrderMerge" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT,
    "targetOrderId" TEXT NOT NULL,
    "sourceOrderId" TEXT NOT NULL,
    "targetTotal" DECIMAL(12,2) NOT NULL,
    "sourceTotal" DECIMAL(12,2) NOT NULL,
    "sourceTableIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "targetTableIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "sourceRoundIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "sourceGuestIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "splitId" TEXT,
    "status" "OrderMergeStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "undoneAt" TIMESTAMP(3),

    CONSTRAINT "OrderMerge_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OrderMerge_targetOrderId_status_idx" ON "OrderMerge"("targetOrderId", "status");

-- CreateIndex
CREATE INDEX "OrderMerge_sourceOrderId_idx" ON "OrderMerge"("sourceOrderId");

-- AddForeignKey
ALTER TABLE "OrderMerge" ADD CONSTRAINT "OrderMerge_targetOrderId_fkey" FOREIGN KEY ("targetOrderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderMerge" ADD CONSTRAINT "OrderMerge_sourceOrderId_fkey" FOREIGN KEY ("sourceOrderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill de merges históricos desde la auditoría. Las rondas movidas no se
-- registraron en el pasado; el endpoint de separación las infiere por fecha y
-- por el importe de la cuenta origen.
INSERT INTO "OrderMerge" (
    "id",
    "organizationId",
    "branchId",
    "targetOrderId",
    "sourceOrderId",
    "targetTotal",
    "sourceTotal",
    "sourceTableIds",
    "targetTableIds",
    "sourceRoundIds",
    "sourceGuestIds",
    "splitId",
    "status",
    "createdAt",
    "undoneAt"
)
SELECT
    gen_random_uuid()::text,
    o."organizationId",
    o."branchId",
    o.id,
    s.id,
    COALESCE((a."newValues"->>'targetTotal')::numeric, 0),
    COALESCE((a."newValues"->>'sourceTotal')::numeric, 0),
    COALESCE(ARRAY(
        SELECT ot."tableId"
        FROM "OrderTable" ot
        JOIN "DiningTable" dt ON dt.id = ot."tableId"
        WHERE ot."orderId" = o.id
          AND s."tableNumber" IS NOT NULL
          AND dt.number = s."tableNumber"
    ), ARRAY[]::TEXT[]),
    COALESCE(ARRAY(
        SELECT ot."tableId"
        FROM "OrderTable" ot
        JOIN "DiningTable" dt ON dt.id = ot."tableId"
        WHERE ot."orderId" = o.id
          AND o."tableNumber" IS NOT NULL
          AND dt.number = o."tableNumber"
    ), ARRAY[]::TEXT[]),
    ARRAY[]::TEXT[],
    ARRAY[]::TEXT[],
    NULL,
    'ACTIVE',
    a."createdAt",
    NULL
FROM "AuditLog" a
JOIN "Order" o ON o.id = a."entityId"
JOIN "Order" s ON s.id = (a."newValues"->>'sourceOrderId')
WHERE a.action = 'order.merged'
  AND o."organizationId" IS NOT NULL
  AND NOT EXISTS (
      SELECT 1
      FROM "OrderMerge" m
      WHERE m."targetOrderId" = o.id
        AND m."sourceOrderId" = s.id
        AND m."createdAt" = a."createdAt"
  );
