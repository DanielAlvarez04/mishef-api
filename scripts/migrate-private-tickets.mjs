/**
 * Mueve los tickets existentes (compras y gastos de Finanzas) del bucket
 * público `mishef-public` al bucket privado `mishef-private`.
 *
 * Uso:
 *   node scripts/migrate-private-tickets.mjs            (dry run)
 *   node scripts/migrate-private-tickets.mjs --apply    (copia, verifica y borra el original)
 *   node scripts/migrate-private-tickets.mjs --apply --keep-source
 *
 * Requisitos:
 *   - El token de R2 debe tener permiso de lectura/escritura en ambos buckets.
 *   - `R2_BUCKET` (público) y `R2_PRIVATE_BUCKET` (privado) en `api/.env`.
 *
 * Es idempotente: si la clave ya existe en el bucket privado, no la vuelve a
 * copiar y solo borra el original si se pidió `--apply`.
 */
import 'dotenv/config';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';

const args = new Set(process.argv.slice(2));
const dryRun = !args.has('--apply');
const keepSource = args.has('--keep-source');

const publicBucket = process.env.R2_BUCKET || 'mishef-public';
const privateBucket = process.env.R2_PRIVATE_BUCKET || 'mishef-private';

const s3 = new S3Client({
  region: 'auto',
  endpoint:
    process.env.R2_ENDPOINT ||
    `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

async function head(bucket, key) {
  try {
    const result = await s3.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key }),
    );
    return result.ContentLength ?? 0;
  } catch (error) {
    if (error?.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

async function listAll(bucket, prefix) {
  const keys = [];
  let continuationToken;

  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }),
    );

    for (const item of page.Contents ?? []) {
      if (item.Key) keys.push(item.Key);
    }

    continuationToken = page.IsTruncated
      ? page.NextContinuationToken
      : undefined;
  } while (continuationToken);

  return keys;
}

async function orgPrefixes() {
  const prefixes = [];
  let continuationToken;

  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: publicBucket,
        Delimiter: '/',
        ContinuationToken: continuationToken,
      }),
    );

    for (const prefix of page.CommonPrefixes ?? []) {
      if (prefix.Prefix) prefixes.push(prefix.Prefix);
    }

    continuationToken = page.IsTruncated
      ? page.NextContinuationToken
      : undefined;
  } while (continuationToken);

  return prefixes.sort();
}

async function main() {
  // Falla temprano y con un mensaje claro si el token no ve el bucket privado.
  try {
    await listAll(privateBucket, undefined);
  } catch (error) {
    if (error?.$metadata?.httpStatusCode === 403 || error?.name === 'AccessDenied') {
      console.error(
        `Sin acceso a «${privateBucket}». Edita el token de R2 en Cloudflare para incluir ese bucket (o «All buckets») y vuelve a intentarlo.`,
      );
      process.exit(1);
    }
    throw error;
  }

  const keys = [];
  for (const prefix of await orgPrefixes()) {
    keys.push(...(await listAll(publicBucket, `${prefix}tickets/`)));
  }

  console.log(
    `${dryRun ? '[dry run] ' : ''}${keys.length} tickets en «${publicBucket}» → «${privateBucket}»`,
  );

  let copied = 0;
  let skipped = 0;
  let removed = 0;

  for (const key of keys) {
    const sourceSize = await head(publicBucket, key);
    if (sourceSize === null) continue;

    const existingSize = await head(privateBucket, key);

    if (existingSize === null) {
      if (dryRun) {
        console.log(`  copiar ${key} (${sourceSize} bytes)`);
        copied += 1;
      } else {
        await s3.send(
          new CopyObjectCommand({
            Bucket: privateBucket,
            CopySource: `${publicBucket}/${key}`,
            Key: key,
          }),
        );

        const copiedSize = await head(privateBucket, key);
        if (copiedSize !== sourceSize) {
          throw new Error(
            `Copia incompleta de ${key}: origen ${sourceSize} bytes, destino ${copiedSize} bytes`,
          );
        }
        copied += 1;
      }
    } else {
      if (existingSize !== sourceSize) {
        console.warn(
          `  aviso: ${key} ya existe en el privado con otro tamaño (${existingSize} vs ${sourceSize}); se conserva el privado`,
        );
      }
      skipped += 1;
    }

    if (!dryRun && !keepSource) {
      await s3.send(
        new DeleteObjectCommand({ Bucket: publicBucket, Key: key }),
      );
      removed += 1;
    }
  }

  console.log(
    dryRun
      ? `[dry run] ${copied} por copiar, ${skipped} ya en el privado. Usa --apply para ejecutar.`
      : `Listo: ${copied} copiados, ${skipped} ya existían, ${removed} originales borrados del público.`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
