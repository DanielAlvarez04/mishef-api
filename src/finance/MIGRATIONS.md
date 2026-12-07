# Migración y rollback de Finanzas

## Contexto

- `np_db` (base principal) tiene **87 migraciones** registradas, incluidas las
  de Intel que ya estaban aplicadas (`intel_foundation`, compras, proveedores,
  IA).
- La rama `feat/finanzas` contiene **49 migraciones**; las dos nuevas son:
  - `20261207130000_finance_module`
  - `20261207150000_finance_ai_pdf_model`
- `prisma migrate deploy` desde `feat/finanzas` aplica **solo las dos
  pendientes** sobre un clon de `np_db`; no reaplica ni borra el historial.

## Prueba ejecutada (7 dic 2026)

Entorno: PostgreSQL 18 local, base de prueba `np_finance_migration_test`
creada a partir de un `pg_dump` de `np_db`.

### 1. Backup y clon

```powershell
pg_dump -h localhost -p 5432 -U np_user -d np_db -Fc --no-owner --no-privileges -f pre.dump
psql -d postgres -c 'CREATE DATABASE np_finance_migration_test;'
pg_restore -h localhost -p 5432 -U np_user -d np_finance_migration_test --no-owner --no-privileges --exit-on-error pre.dump
```

Estado inicial verificado:

| Dato | Valor |
|---|---:|
| Organizaciones | 6 |
| Pedidos | 604 |
| Compras | 12 |
| Migraciones | 87 |
| Tabla `FinanceEntry` | no existe |

### 2. Migración

```powershell
$env:DATABASE_URL = 'postgresql://.../np_finance_migration_test'
npx prisma migrate deploy
```

Resultado:

- Aplicadas `20261207130000_finance_module` y
  `20261207150000_finance_ai_pdf_model`.
- Historial: **89** migraciones.
- Creadas `FinanceEntry`, `FinanceAccount`, `FinanceCategory`,
  `FinanceTransfer`, `FinancePayment` y `FinanceEntryLine`.
- Añadidas `AiProviderConfig.pdfModel`, `AiDocument.documentType`,
  `AiDocument.financeEntryId`, `CashMovement.financeEntryId` y
  `Purchase.financeEntryId`.
- Datos intactos: **6** organizaciones, **604** pedidos, **12** compras.

### 3. Rollback

Prisma no tiene migraciones "down"; el rollback probado es **restaurar el
backup previo**, que es el procedimiento de producción.

```powershell
psql -d postgres -c 'DROP DATABASE np_finance_migration_test WITH (FORCE);'
psql -d postgres -c 'CREATE DATABASE np_finance_migration_test;'
pg_restore ... pre.dump
```

Resultado en **4.59 s**:

- Historial de vuelta a **87** migraciones.
- `FinanceEntry` y `FinanceAccount` no existen.
- Datos originales intactos: **6** organizaciones, **604** pedidos,
  **12** compras.

### 4. Instalación limpia

En una base vacía, `npx prisma migrate deploy` aplicó las **49** migraciones y
creó las 6 tablas de Finanzas.

## Runbook de producción

1. Ejecutar backup de Dokploy o `deploy/scripts/backup.sh` y comprobar que el
   archivo no esté vacío.
2. Registrar conteos de `Organization`, `Order`, `Purchase` y
   `_prisma_migrations`.
3. Aplicar `npx prisma migrate deploy` con la `DATABASE_URL` de producción.
4. Verificar tablas, columnas y conteos del paso 2.
5. Si algo falla, restaurar el backup. **Nunca** ejecutar
   `prisma migrate reset` sobre `np_db`.

## Activación por organización (f5-10)

El deploy debe salir con Finanzas apagada. En `master` existe el catálogo de
funciones (`src/common/features.ts` y `web/lib/features.ts`); al portar
Finanzas hay que añadir:

```ts
// api/src/common/features.ts
{ key: "finance", label: "Finanzas", group: "application", path: "/finance", default: false }
// y en API_FEATURE_PATHS
["/finance", "finance"]

// web/lib/features.ts
{ key: "finance", label: "Finanzas", group: "application", path: "/finance", default: false }
```

Con `default: false`, la API responde 403 y la web bloquea `/finance` hasta que
el superadmin active `finance` para la organización desde
`/platform/features` (`Organization.featureOverrides`).
