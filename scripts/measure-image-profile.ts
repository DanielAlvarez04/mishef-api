/**
 * Mide el peso real del perfil `mom-v1` frente al perfil anterior de MOM.
 *
 * Uso:
 *   npx ts-node --transpile-only scripts/measure-image-profile.ts [n] [carpeta]
 *
 * Por defecto toma 20 fotos de `images-models` del repo de Museum of Moments.
 * No sube nada a R2 ni toca la base: solo procesa y suma tamaños.
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';

import {
  processImageSet,
  type ProcessImageSetOptions,
} from '../src/uploads/image-processor';

const DEFAULT_DIR = 'C:\\projects\\museum-of-moments\\images-models';
const LIMIT = Number(process.argv[2] ?? 20);
const ROOT = process.argv[3] ?? DEFAULT_DIR;

/** Perfil nuevo: AVIF 80/4 + WebP 85/5 + JPEG 85, lado menor. */
const NEW_PROFILE: ProcessImageSetOptions = {
  sizes: [640, 1280],
  side: 'shorter',
  avif: { quality: 80, effort: 4 },
  jpeg: { quality: 85 },
  webp: { quality: 85, effort: 5 },
};

/** Perfil anterior: AVIF 85 + JPEG 85, lado ancho (4 archivos). */
const LEGACY_PROFILE: ProcessImageSetOptions = {
  sizes: [640, 1280],
  side: 'width',
  avif: { quality: 85, effort: 3 },
  jpeg: { quality: 85 },
};

type Result = Awaited<ReturnType<typeof processImageSet>>;

function bytesOf(result: Result): number {
  return result.variants.reduce(
    (sum, variant) =>
      sum + variant.avif.length + variant.jpeg.length + (variant.webp?.length ?? 0),
    0,
  );
}

function fmt(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(2)} MB`
    : `${(bytes / 1024).toFixed(0)} KB`;
}

async function walk(dir: string, out: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, out);
    else if (/\.(jpe?g|png|webp)$/i.test(entry.name)) out.push(full);
  }
  return out;
}

async function main(): Promise<void> {
  const all = await walk(ROOT);
  const files = all.slice(0, LIMIT);

  if (files.length === 0) {
    throw new Error(`No hay fotos en ${ROOT}`);
  }

  console.log(`Fotos: ${files.length} de ${all.length} en ${ROOT}\n`);
  console.log(
    ['#', 'archivo', 'entrada', 'medidas', 'nuevo', 'legacy', 'ratio', 'ms'].join('\t'),
  );

  let inputTotal = 0;
  let newTotal = 0;
  let legacyTotal = 0;
  let newMs = 0;

  for (const [index, file] of files.entries()) {
    const buffer = await readFile(file);
    const metadata = await sharp(buffer).metadata();

    const started = Date.now();
    const next = await processImageSet(buffer, NEW_PROFILE);
    const elapsed = Date.now() - started;
    const legacy = await processImageSet(buffer, LEGACY_PROFILE);

    const nextBytes = bytesOf(next);
    const legacyBytes = bytesOf(legacy);

    inputTotal += buffer.length;
    newTotal += nextBytes;
    legacyTotal += legacyBytes;
    newMs += elapsed;

    console.log(
      [
        index + 1,
        file.split('\\').pop(),
        fmt(buffer.length),
        `${metadata.width}x${metadata.height}`,
        fmt(nextBytes),
        fmt(legacyBytes),
        `${(nextBytes / legacyBytes).toFixed(2)}x`,
        `${elapsed}`,
      ].join('\t'),
    );
  }

  const count = files.length;

  console.log('\n---');
  console.log(`Entrada total:  ${fmt(inputTotal)}`);
  console.log(
    `Nuevo total:    ${fmt(newTotal)}  (${(newTotal / count / 1024 / 1024).toFixed(2)} MB/foto)`,
  );
  console.log(
    `Legacy total:   ${fmt(legacyTotal)}  (${(legacyTotal / count / 1024 / 1024).toFixed(2)} MB/foto)`,
  );
  console.log(`Ratio:          ${(newTotal / legacyTotal).toFixed(2)}x`);
  console.log(
    `Proyección 1,000 fotos: ${((newTotal / count) * 1000 / 1024 / 1024 / 1024).toFixed(2)} GB`,
  );
  console.log(`Tiempo medio nuevo perfil: ${(newMs / count / 1000).toFixed(2)} s/foto`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
