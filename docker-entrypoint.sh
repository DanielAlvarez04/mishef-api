#!/bin/sh
set -eu

# `migrate deploy` es idempotente y toma un advisory lock de Postgres, así que
# es seguro aunque el contenedor se reinicie o se levanten varias réplicas.
echo "[entrypoint] Aplicando migraciones de Prisma..."
if ! output=$(./node_modules/.bin/prisma migrate deploy 2>&1); then
  echo "$output"

  # Recuperación puntual: en producción la migración de compras de Intel falló
  # porque `Category.color` ya existía por una migración de master. El SQL ya
  # es idempotente; marcamos el intento fallido como revertido y reintentamos.
  if echo "$output" | grep -q "20261123005609_purchases_tickets_supervisor"; then
    echo "[entrypoint] Resolviendo el intento fallido de la migración de compras..."
    ./node_modules/.bin/prisma migrate resolve --rolled-back 20261123005609_purchases_tickets_supervisor || true
    ./node_modules/.bin/prisma migrate deploy
  else
    exit 1
  fi
fi

echo "[entrypoint] Iniciando API en :${PORT:-3001}"
exec node dist/src/main
