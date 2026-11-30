// Deshace los merges de cuentas anteriores a los grupos de mesas.
//
// Uso:
//   node scripts/unmerge-active-merges.mjs
//
// Requiere las variables normales de la API (DATABASE_URL, API_URL, EMAIL,
// PASSWORD y, si aplica, TENANT_SLUG). Solo procesa merges cuyo destino siga
// OPEN; los históricos de cuentas cerradas se marcan como UNDONE sin mover
// artículos.

import { config } from 'dotenv';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

config();

const API_URL = (process.env.API_URL ?? 'http://localhost:3001/v1').replace(
  /\/$/,
  '',
);
const WEB_ORIGIN = process.env.WEB_ORIGIN ?? 'http://localhost:3000';
const EMAIL = process.env.EMAIL ?? process.env.E2E_EMAIL;
const PASSWORD = process.env.PASSWORD ?? process.env.E2E_PASSWORD;
const TENANT_SLUG = process.env.TENANT_SLUG?.trim();

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

async function login() {
  if (!EMAIL || !PASSWORD) {
    throw new Error('Define EMAIL y PASSWORD para autenticar contra la API');
  }

  const response = await fetch(`${API_URL}/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: WEB_ORIGIN,
      ...(TENANT_SLUG ? { 'x-tenant-slug': TENANT_SLUG } : {}),
    },
    body: JSON.stringify({ identifier: EMAIL, password: PASSWORD }),
  });
  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(
      `No se pudo iniciar sesión: ${payload?.message ?? response.status}`,
    );
  }

  const cookies = response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');

  return cookies;
}

async function unmerge(cookie, targetOrderId) {
  const response = await fetch(
    `${API_URL}/orders/${encodeURIComponent(targetOrderId)}/unmerge`,
    {
      method: 'POST',
      headers: {
        origin: WEB_ORIGIN,
        cookie,
      },
    },
  );
  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(payload?.message ?? `HTTP ${response.status}`);
  }

  return payload;
}

async function main() {
  const merges = await prisma.orderMerge.findMany({
    where: { status: 'ACTIVE' },
    orderBy: { createdAt: 'asc' },
    include: {
      targetOrder: { select: { id: true, status: true, tableNumber: true } },
      sourceOrder: { select: { id: true, status: true, tableNumber: true } },
    },
  });

  if (merges.length === 0) {
    console.log('No hay merges activos.');
    return;
  }

  const cookie = await login();
  let undone = 0;
  let skipped = 0;
  let failed = 0;

  for (const merge of merges) {
    const label = `Mesa ${merge.targetOrder.tableNumber ?? '?'} ← Mesa ${
      merge.sourceOrder.tableNumber ?? '?'
    }`;

    if (merge.targetOrder.status !== 'OPEN') {
      await prisma.orderMerge.update({
        where: { id: merge.id },
        data: { status: 'UNDONE', undoneAt: new Date() },
      });
      skipped += 1;
      console.log(`SKIP  ${label}: la cuenta destino está ${merge.targetOrder.status}`);
      continue;
    }

    try {
      await unmerge(cookie, merge.targetOrder.id);
      undone += 1;
      console.log(`OK    ${label}`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL  ${label}: ${error.message}`);
    }
  }

  console.log(
    `\nResumen: ${undone} deshechos, ${skipped} históricos marcados, ${failed} fallidos.`,
  );

  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
