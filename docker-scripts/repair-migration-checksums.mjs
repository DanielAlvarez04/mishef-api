#!/usr/bin/env node
/**
 * Repara los checksums de dos migraciones que se editaron después de aplicarse.
 *
 * Prisma hashea los bytes crudos del archivo. Estas migraciones cambiaron para
 * volverse idempotentes/quitar el BOM y en Windows además se sirvieron con CRLF,
 * así que una base que las aplicó antes conserva el checksum viejo y
 * `prisma migrate dev` se niega a continuar.
 *
 * Uso local:
 *   node docker-scripts/repair-migration-checksums.mjs           # solo muestra el estado
 *   node docker-scripts/repair-migration-checksums.mjs --apply   # actualiza checksums
 *
 * Uso dentro del contenedor de producción (docker-scripts se copia a scripts):
 *   node scripts/repair-migration-checksums.mjs --apply
 *
 * Es idempotente. No toca filas fallidas/revertidas, solo la aplicación exitosa.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import 'dotenv/config';
import pg from 'pg';

const APPLY = process.argv.includes('--apply');

const MIGRATIONS = [
  {
    name: '20261123005609_purchases_tickets_supervisor',
    file: 'prisma/migrations/20261123005609_purchases_tickets_supervisor/migration.sql',
    checksum:
      '541dec92db2859de64fbd6ebfd52d2fcc4e3f30201a1993d5c43a5329ec499c0',
  },
  {
    name: '20261123140000_category_color',
    file: 'prisma/migrations/20261123140000_category_color/migration.sql',
    checksum:
      '0005fdb00158106ec018bcb20948a86734655ab6859ad18ba16ddcd3356a3a6c',
  },
];

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  console.error('Falta DATABASE_URL');
  process.exit(1);
}

const client = new pg.Client({ connectionString });

try {
  await client.connect();

  const table = await client.query(
    `select to_regclass('_prisma_migrations') as table`,
  );

  if (!table.rows[0]?.table) {
    console.log('Base nueva: todavía no hay historial de migraciones.');
    await client.end();
    process.exit(0);
  }

  for (const migration of MIGRATIONS) {
    const file = await readFile(join(process.cwd(), migration.file));
    const fileChecksum = createHash('sha256').update(file).digest('hex');

    if (fileChecksum !== migration.checksum) {
      throw new Error(
        `${migration.name}: el archivo actual no coincide con el checksum esperado. ` +
          `Despliega el código de esta versión antes de reparar. ` +
          `Archivo: ${fileChecksum}; esperado: ${migration.checksum}`,
      );
    }

    const rows = await client.query(
      `select id, checksum, finished_at, rolled_back_at
         from _prisma_migrations
        where migration_name = $1
        order by started_at`,
      [migration.name],
    );

    if (rows.rowCount === 0) {
      console.log(`${migration.name}: no está registrada en esta base; nada que hacer.`);
      continue;
    }

    console.log(`\n${migration.name}`);
    for (const row of rows.rows) {
      const state =
        row.rolled_back_at !== null
          ? 'revertida (ignorada)'
          : row.finished_at !== null
            ? 'aplicada'
            : 'sin terminar';
      const stale =
        row.finished_at !== null &&
        row.rolled_back_at === null &&
        row.checksum !== migration.checksum;
      console.log(`  ${state}: ${row.checksum}${stale ? ' (desactualizado)' : ''}`);
    }

    if (!APPLY) continue;

    const result = await client.query(
      `update _prisma_migrations
          set checksum = $2
        where migration_name = $1
          and finished_at is not null
          and rolled_back_at is null
          and checksum <> $2`,
      [migration.name, migration.checksum],
    );

    console.log(`  filas actualizadas: ${result.rowCount}`);
  }

  if (!APPLY) {
    console.log('\nModo diagnóstico. Ejecuta con --apply para actualizar.');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
