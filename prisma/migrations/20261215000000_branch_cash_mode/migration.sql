-- Modo de caja por sucursal: compartida (default) o por cajero.
CREATE TYPE "CashMode" AS ENUM ('SHARED', 'PER_CASHIER');

ALTER TABLE "Branch"
    ADD COLUMN "cashMode" "CashMode" NOT NULL DEFAULT 'SHARED';

-- El índice global por sucursal impedía que dos cajeros abrieran su caja.
-- Ahora la unicidad es por cajero abierto dentro de la sucursal; en modo
-- compartido la regla de una sola caja se valida en el servicio.
DROP INDEX IF EXISTS "CashSession_branch_open_key";
DROP INDEX IF EXISTS "CashSession_org_open_no_branch_key";

CREATE UNIQUE INDEX "CashSession_user_open_key"
    ON "CashSession" ("organizationId", COALESCE("branchId", ''), "openedById")
    WHERE "status" = 'OPEN' AND "openedById" IS NOT NULL;

CREATE INDEX "CashSession_organizationId_branchId_openedById_status_idx"
    ON "CashSession" ("organizationId", "branchId", "openedById", "status");
