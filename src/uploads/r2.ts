import { createHash, randomUUID } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/** Límite por defecto de una imagen de catálogo (5 MB). */
export const DEFAULT_MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

/**
 * Tipos aceptados y extensión con la que se guarda el objeto.
 *
 * La extensión se deriva del `content-type` validado, nunca del nombre que
 * manda el cliente.
 */
export const IMAGE_CONTENT_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
} as const;

export type ImageContentType = keyof typeof IMAGE_CONTENT_TYPES;

/**
 * Módulos de carga. El valor coincide con la página/ruta de la app, no con el
 * tipo de contenido: así una receta y un artículo viven bajo `catalog/`.
 */
export type UploadModule =
  | 'catalog'
  | 'inventory'
  | 'users'
  | 'menus'
  | 'kitchen'
  | 'reports'
  | 'settings';

/**
 * Las variables se leen en cada llamada: `dotenv` corre después de los imports.
 *
 * Si falta alguna se responde 503 con una explicación accionable en vez de un
 * 500 genérico: casi siempre es que se editó `.env` con la API ya arrancada
 * (`nest start --watch` no recarga ese archivo) o que falta el bloque R2.
 */
function requiredEnv(name: string): string {
  const value = process.env[name];

  if (!value) {
    throw new ServiceUnavailableException(
      `Falta la variable de entorno ${name} (Cloudflare R2). Configúrala en api/.env y reinicia la API.`,
    );
  }

  return value;
}

/**
 * Bucket lógico. `public` se sirve por `img.mishef.co`; `private` no tiene
 * dominio público y solo se accede con URLs firmadas o desde la API.
 */
export type R2BucketKind = 'public' | 'private';

export function r2Bucket(): string {
  return process.env.R2_BUCKET || 'mishef-public';
}

/** Bucket privado: tickets de compras/finanzas, fotos de merma, etc. */
export function r2PrivateBucket(): string {
  return process.env.R2_PRIVATE_BUCKET || 'mishef-private';
}

function bucketName(kind: R2BucketKind): string {
  return kind === 'private' ? r2PrivateBucket() : r2Bucket();
}

/** URL pública del bucket, sin barra final. */
export function r2PublicBaseUrl(): string {
  return requiredEnv('R2_PUBLIC_BASE_URL').replace(/\/+$/, '');
}

export function maxUploadBytes(): number {
  const configured = Number(process.env.R2_MAX_UPLOAD_BYTES);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_MAX_UPLOAD_BYTES;
}

let cachedClient: S3Client | null = null;

/** Cliente S3 apuntando a la API S3 de R2. Se crea una sola vez. */
export function r2Client(): S3Client {
  if (cachedClient) return cachedClient;

  cachedClient = new S3Client({
    region: 'auto',
    endpoint:
      process.env.R2_ENDPOINT ||
      `https://${requiredEnv('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: requiredEnv('R2_ACCESS_KEY_ID'),
      secretAccessKey: requiredEnv('R2_SECRET_ACCESS_KEY'),
    },
  });

  return cachedClient;
}

/** Hash opaco para el nombre del objeto (no expone el nombre del artículo). */
function objectHash(): string {
  return createHash('sha256')
    .update(randomUUID())
    .digest('hex')
    .slice(0, 32);
}

/**
 * Clave base de una imagen optimizada: `{carpeta}/{hash}-{ancho}x{alto}`.
 *
 * No lleva extensión porque no existe un "original": las variantes se guardan
 * al lado (`-640.avif`, `-1280.jpg`…). Las medidas permiten reconstruir todas
 * las URLs sin consultar nada más.
 */
export function buildImageKey(
  folder: string,
  width: number,
  height: number,
): string {
  return `${folder}/${objectHash()}-${width}x${height}`;
}

/**
 * Clave temporal donde el navegador sube el original.
 *
 * Vive fuera de la carpeta de la entidad y se borra en cuanto se procesa. Una
 * regla de ciclo de vida sobre `{org}/tmp/` limpia las subidas abandonadas.
 */
export function buildTempObjectKey(
  organizationId: string,
  contentType: ImageContentType,
): string {
  return `${organizationId}/tmp/${objectHash()}.${IMAGE_CONTENT_TYPES[contentType]}`;
}

/**
 * Clave permanente de un ticket de compra o gasto (se conserva para auditoría).
 *
 * Vive en el bucket privado: nunca se publica en `img.mishef.co`.
 */
export function buildTicketObjectKey(
  organizationId: string,
  contentType: ImageContentType,
): string {
  return `${organizationId}/tickets/${objectHash()}.${IMAGE_CONTENT_TYPES[contentType]}`;
}

/** `true` si la clave es una subida temporal de esa organización. */
export function isTempObjectKey(
  organizationId: string,
  key: string,
): boolean {
  return key.startsWith(`${organizationId}/tmp/`);
}

/** Carpeta de una presentación: `{org}/catalog/{entryId}/variants/{variantId}`. */
export function variantFolder(
  organizationId: string,
  catalogEntryId: string,
  variantId: string,
): string {
  return `${catalogFolder(organizationId, catalogEntryId)}/variants/${variantId}`;
}

/** Carpeta de un módulo/entidad: `{org}/{página}/{entityId}`. */
export function assetFolder(
  organizationId: string,
  module: UploadModule,
  entityId: string,
): string {
  return `${organizationId}/${module}/${entityId}`;
}

/** Carpeta de un elemento del catálogo: `{org}/catalog/{entryId}`. */
export function catalogFolder(
  organizationId: string,
  catalogEntryId: string,
): string {
  return assetFolder(organizationId, 'catalog', catalogEntryId);
}

/**
 * Nombre normalizado del artículo para usarlo en la base.
 *
 * Minúsculas, sin acentos y solo `a-z0-9`. Ej.: "Café Americano" →
 * "cafeamericano".
 */
export function normalizeName(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 60);

  return slug || 'articulo';
}

/**
 * Nombre legible que se guarda en la base: `snap{nombre}{DDMMYYHHMM}`.
 *
 * Todo corrido, sin guiones ni extensión. La hora va en local (no UTC) porque
 * el nombre es para leerlo, no para ordenar. Ej.: `snapcafeamericano3010261005`.
 */
export function imageSnapshotName(name: string, date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const stamp =
    `${pad(date.getDate())}${pad(date.getMonth() + 1)}` +
    `${String(date.getFullYear()).slice(-2)}` +
    `${pad(date.getHours())}${pad(date.getMinutes())}`;

  return `snap${normalizeName(name)}${stamp}`;
}

export function publicUrlForKey(key: string): string {
  return `${r2PublicBaseUrl()}/${key}`;
}

/** Segundos de validez de la URL firmada de subida. */
export const UPLOAD_URL_EXPIRES_IN = 300;

/** Segundos de validez de una URL firmada de lectura (tickets privados). */
export const DOWNLOAD_URL_EXPIRES_IN = 3600;

/**
 * Firma una lectura temporal de un objeto privado.
 *
 * Los tickets de compra no se publican en el dominio de R2: la API entrega una
 * URL firmada solo a la sesión que puede ver la compra. Por defecto lee del
 * bucket privado; pasa `'public'` explícitamente si algún día hace falta.
 */
export function presignGetUrl(
  key: string,
  expiresIn = DOWNLOAD_URL_EXPIRES_IN,
  bucket: R2BucketKind = 'private',
) {
  return getSignedUrl(
    r2Client(),
    new GetObjectCommand({ Bucket: bucketName(bucket), Key: key }),
    { expiresIn },
  );
}

/**
 * Firma una subida directa del navegador a R2.
 *
 * Se usa **PUT** con `Content-Type` firmado: R2 todavía no implementa los
 * POST con política (`Presigned post requests are not yet implemented`), y el
 * navegador puede enviar el `Content-Type` sin problemas porque el CORS del
 * bucket lo permite. El tamaño se valida en el cliente y, al guardar, con
 * `objectSize`.
 */
export function presignPutUrl(
  key: string,
  contentType: string,
  cacheControl?: string,
  bucket: R2BucketKind = 'public',
) {
  return getSignedUrl(
    r2Client(),
    new PutObjectCommand({
      Bucket: bucketName(bucket),
      Key: key,
      ContentType: contentType,
      ...(cacheControl ? { CacheControl: cacheControl } : {}),
    }),
    { expiresIn: UPLOAD_URL_EXPIRES_IN },
  );
}

/** Firma una subida directa del navegador al bucket privado. */
export function presignPrivatePutUrl(key: string, contentType: string) {
  return presignPutUrl(key, contentType, undefined, 'private');
}

/**
 * Sube un objeto desde el servidor (imágenes ya optimizadas).
 *
 * `cacheControl` se fija con la subida: las claves optimizadas llevan hash y
 * nunca se reescriben, así que el navegador y el borde de Cloudflare pueden
 * conservarlas un año sin revalidar.
 */
export async function putR2Object(
  key: string,
  body: Buffer,
  contentType: 'image/avif' | 'image/jpeg',
  cacheControl: string,
  bucket: R2BucketKind = 'public',
): Promise<void> {
  await r2Client().send(
    new PutObjectCommand({
      Bucket: bucketName(bucket),
      Key: key,
      Body: body,
      ContentType: contentType,
      CacheControl: cacheControl,
    }),
  );
}

/** Descarga un objeto completo. Devuelve `null` si no existe o falla. */
export async function getR2Object(
  key: string,
  bucket: R2BucketKind = 'public',
): Promise<Buffer | null> {
  try {
    const result = await r2Client().send(
      new GetObjectCommand({ Bucket: bucketName(bucket), Key: key }),
    );

    if (!result.Body) return null;

    return Buffer.from(await result.Body.transformToByteArray());
  } catch {
    return null;
  }
}

/**
 * Tamaño del objeto en bytes, o `null` si no se pudo consultar.
 *
 * Es una comprobación best-effort: si R2 no responde, la subida ya validada en
 * el navegador se acepta igual.
 */
export async function objectSize(
  key: string,
  bucket: R2BucketKind = 'public',
): Promise<number | null> {
  try {
    const head = await r2Client().send(
      new HeadObjectCommand({ Bucket: bucketName(bucket), Key: key }),
    );

    return typeof head.ContentLength === 'number' ? head.ContentLength : null;
  } catch {
    return null;
  }
}

/** Borra un objeto. Un fallo aquí nunca debe romper el guardado del artículo. */
export async function deleteR2Object(
  key: string,
  bucket: R2BucketKind = 'public',
): Promise<void> {
  try {
    await r2Client().send(
      new DeleteObjectCommand({ Bucket: bucketName(bucket), Key: key }),
    );
  } catch {
    // Se ignora: el objeto huérfano se puede limpiar con una regla de ciclo de vida.
  }
}

export interface R2ListedObject {
  key: string;
  size: number;
  lastModified: Date | null;
}

/** Prefijos de primer nivel de un bucket (normalmente `{org}/`). */
export async function listR2TopLevelPrefixes(
  bucket: R2BucketKind = 'public',
): Promise<string[]> {
  const prefixes: string[] = [];
  let continuationToken: string | undefined;

  do {
    const page = await r2Client().send(
      new ListObjectsV2Command({
        Bucket: bucketName(bucket),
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

  return prefixes;
}

/** Lista todos los objetos bajo un prefijo, paginando hasta el final. */
export async function listR2Objects(
  prefix: string,
  bucket: R2BucketKind = 'public',
): Promise<R2ListedObject[]> {
  const objects: R2ListedObject[] = [];
  let continuationToken: string | undefined;

  do {
    const page = await r2Client().send(
      new ListObjectsV2Command({
        Bucket: bucketName(bucket),
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }),
    );

    for (const item of page.Contents ?? []) {
      if (!item.Key) continue;

      objects.push({
        key: item.Key,
        size: item.Size ?? 0,
        lastModified: item.LastModified ?? null,
      });
    }

    continuationToken = page.IsTruncated
      ? page.NextContinuationToken
      : undefined;
  } while (continuationToken);

  return objects;
}

/**
 * Copia un objeto dentro del bucket (server-side, sin descargarlo).
 *
 * Se usa en migraciones de rutas: primero se copia, luego se actualiza la base
 * y al final se borra el original.
 */
export async function copyR2Object(
  sourceKey: string,
  targetKey: string,
  bucket: R2BucketKind = 'public',
): Promise<void> {
  const name = bucketName(bucket);

  await r2Client().send(
    new CopyObjectCommand({
      Bucket: name,
      CopySource: `${name}/${sourceKey}`,
      Key: targetKey,
    }),
  );
}
