# Finanzas (v1)

Módulo de gastos, otros ingresos, caja y utilidad. **No duplica ventas ni
compras**: las ventas se leen de `Order`/`Payment` y las compras de `Purchase`
(rama `intel`). El ledger nuevo guarda `FinanceEntry` para gastos, otros
ingresos y transferencias.

## Reglas de cálculo

### Utilidad operativa

```
Ventas netas (sin IVA, sin propinas)
− COGS teórico (recetas de lo vendido)
− Gastos operativos (sin IVA acreditable)
− Nómina manual
− Impuestos (categorías TAX)
= Utilidad operativa
```

- Las compras **no** se restan del P&L; se muestran como memo y van al flujo de
  caja. Restarlas junto con el COGS duplicaría el costo.
- Si un artículo no tiene receta o le falta costo, se marca
  `cogs.incompleteLines` para que la UI advierta que la utilidad puede estar
  inflada.
- Las propinas no son ingreso del restaurante: se excluyen de ventas netas.
- El IVA es pass-through: no se resta como gasto.

### Flujo de caja

```
Cobros de ventas + otros ingresos cobrados
− gastos pagados − compras aprobadas sin gasto financiero vinculado
= variación de efectivo
```

Las transferencias entre cuentas no afectan la utilidad ni el neto del flujo;
solo mueven saldo.

### IVA estimado

```
IVA trasladado (ventas) − IVA acreditable (compras + gastos deducibles)
= IVA estimado a pagar
```

Es informativo. El IVA acreditable requiere CFDI válidos y revisión del
contador; no sustituye la declaración.

## Permisos

| Permiso | Roles |
|---|---|
| `finance:read` | ADMIN, SUPERVISOR, CASHIER, INVENTORY_MANAGER |
| `finance:manage` | ADMIN, SUPERVISOR, CASHIER |
| `finance:approve` | ADMIN, SUPERVISOR |
| `finance:receipts` | ADMIN, SUPERVISOR, CASHIER |
| `finance:reports` | ADMIN, SUPERVISOR, INVENTORY_MANAGER |
| `finance:config` | ADMIN |

`finance:reports` cubre P&L, IVA y gasto por proveedor. El cajero conserva
movimientos, gastos, ingresos y caja, pero no ve utilidad ni reportes fiscales.
`INVENTORY_MANAGER` funciona como perfil de contador: lee reportes y no edita.

## Caja

Un gasto con cuenta tipo `CASH` crea/actualiza un `CashMovement` en el turno
abierto de la sucursal. Si no hay turno abierto, el gasto queda solo en
Finanzas. Anular el gasto elimina el movimiento de caja enlazado.

## IA de tickets

- Imagen (JPG/PNG/WebP/HEIC): `INTEL_VISION_MODEL` (DeepSeek V4.1 Flash en
  OpenCode Go; NVIDIA en el entorno actual).
- PDF: `INTEL_PDF_MODEL` (Claude Haiku 5.5 en OpenCode Go).
- La extracción es síncrona para la v1 y siempre pasa por revisión humana.
- `AiProviderConfig` por organización define `baseUrl`, `model`, `visionModel` y
  `monthlyTokenLimit`. Si tiene `apiKeyEncrypted`, se descifra con
  `AI_TOKEN_ENCRYPTION_KEY` (o `MP_TOKEN_ENCRYPTION_KEY` como respaldo); si no,
  se usa la clave de plataforma.
- `AiUsage` registra tokens por organización, día, feature y modelo.
- Duplicados: mismo folio + fecha + total en un gasto no anulado se rechazan al
  aprobar.

## Endpoints

```
GET/POST/PATCH /v1/finance/accounts
GET/POST/PATCH /v1/finance/categories
GET/POST/PATCH /v1/finance/entries
POST           /v1/finance/entries/:id/confirm
POST           /v1/finance/entries/:id/void
POST           /v1/finance/transfers
GET            /v1/finance/summary
GET            /v1/finance/reports/pnl
GET            /v1/finance/reports/cash-flow
GET            /v1/finance/reports/iva
GET            /v1/finance/reports/suppliers
POST           /v1/finance/receipts/presign
GET/POST       /v1/finance/receipts
GET            /v1/finance/receipts/:id
POST           /v1/finance/receipts/:id/extract
POST           /v1/finance/receipts/:id/approve
```

## Integración con la base principal

La rama `intel` está detrás de `master` en historial de migraciones. La
migración `20261207130000_finance_module` se validó en una base separada
(`np_finance`). **No ejecutes `prisma migrate reset` sobre `np_db`**: perderías
los datos. Antes de llevar Finanzas a la base principal, reconcilia el historial
(crea una rama de migraciones desde `master` y aplica solo el diff de Finanzas,
o usa `prisma migrate diff` contra una copia) y prueba en staging.

## Validación y demo

```bash
npm run finance:demo       # cuentas, categorías y 3 movimientos de ejemplo
npm run finance:validate   # P&L, flujo, IVA y sucursal con un periodo conocido
npm run finance:e2e        # gasto manual, caja, imagen, P&L e IVA
```

`finance:validate` y `finance:e2e` levantan sus propios datos y los limpian al
terminar. El E2E admite un PDF real con
`FINANCE_PDF_FIXTURE=C:\ruta\ticket.pdf`; sin ese archivo omite la prueba PDF.

## Fuera de v1

Presupuestos, cuentas por pagar/cobrar, conciliación bancaria, nómina
calculada, CFDI/DIOT/SAT, balance general, embeddings y copiloto financiero.
