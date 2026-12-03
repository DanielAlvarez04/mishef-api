import { BadRequestException } from '@nestjs/common';
import sharp from 'sharp';

/**
 * Calidad de AVIF. 70 conserva el detalle de fotografía de comida sin inflar
 * el archivo; por debajo de 60 aparecen artefactos en texturas (pan, granos).
 */
export const AVIF_QUALITY = 70;

/** Calidad del JPEG de respaldo (solo lo descargan navegadores sin AVIF). */
export const JPEG_QUALITY = 82;

/** Esfuerzo de compresión AVIF (0-9). 3 es el equilibrio velocidad/tamaño. */
export const AVIF_EFFORT = 3;

/**
 * Tope de píxeles de la imagen de entrada (~50 MP).
 *
 * El límite de 5 MB no protege de una bomba de descompresión (un PNG de 1 MB
 * puede declarar 20 000x20 000). Sharp rechaza lo que supere este tope.
 */
export const MAX_INPUT_PIXELS = 50_000_000;

/** Formatos que aceptamos decodificar (la API ya valida el MIME al firmar). */
const ALLOWED_FORMATS = new Set(['jpeg', 'png', 'webp']);

/** Anchos del catálogo de Mishef, medidos sobre el lado más largo. */
const CATALOG_SIZES = [640, 1280] as const;

export interface ProcessedImageVariant {
  width: number;
  height: number;
  avif: Buffer;
  jpeg: Buffer;
}

export interface ProcessedImage {
  /** Medidas de origen después de aplicar la orientación EXIF. */
  width: number;
  height: number;
  /** Variantes ordenadas de menor a mayor ancho. */
  variants: ProcessedImageVariant[];
}

/** Lado de la imagen sobre el que se miden los tamaños objetivo. */
export type VariantSide = 'longer' | 'shorter' | 'width';

export interface EncodeSettings {
  avif: { quality: number; effort: number };
  jpeg: { quality: number };
  /** Si se omite, no se genera WebP. */
  webp?: { quality: number; effort: number };
}

export interface ProcessImageSetOptions extends EncodeSettings {
  /** Tamaños objetivo en píxeles. */
  sizes: readonly number[];
  /** Lado de la imagen al que se refieren los tamaños. */
  side: VariantSide;
  /** Tope de píxeles de entrada; por defecto `MAX_INPUT_PIXELS`. */
  maxInputPixels?: number;
}

export interface ProcessedImageFormat {
  width: number;
  height: number;
  avif: Buffer;
  jpeg: Buffer;
  webp?: Buffer;
}

export interface ProcessedImageSet {
  width: number;
  height: number;
  /** Formato de entrada detectado (`jpeg`, `png` o `webp`). */
  format: string;
  variants: ProcessedImageFormat[];
}

/**
 * Procesa una imagen con el perfil del catálogo de Mishef.
 *
 * Se mantiene como envoltorio del procesador configurable para que el
 * catálogo, las recetas y los insumos no cambien de comportamiento.
 */
export async function processImage(input: Buffer): Promise<ProcessedImage> {
  const set = await processImageSet(input, {
    sizes: CATALOG_SIZES,
    side: 'longer',
    avif: { quality: AVIF_QUALITY, effort: AVIF_EFFORT },
    jpeg: { quality: JPEG_QUALITY },
  });

  return {
    width: set.width,
    height: set.height,
    variants: set.variants.map((variant) => ({
      width: variant.width,
      height: variant.height,
      avif: variant.avif,
      jpeg: variant.jpeg,
    })),
  };
}

/**
 * Decodifica, corrige la orientación y genera las variantes pedidas.
 *
 * `side` decide qué dimensión se lleva a los tamaños objetivo: `longer` (como
 * el catálogo), `shorter` (garantiza un mínimo en ambos lados) o `width`.
 * Nunca devuelve el archivo original: sharp elimina los metadatos, incluida
 * la geolocalización.
 */
export async function processImageSet(
  input: Buffer,
  options: ProcessImageSetOptions,
): Promise<ProcessedImageSet> {
  const limitInputPixels = options.maxInputPixels ?? MAX_INPUT_PIXELS;
  const metadata = await readMetadata(input, limitInputPixels);
  const orientation = metadata.orientation ?? 1;
  // Las orientaciones 5-8 giran 90°: ancho y alto quedan intercambiados.
  const rotated = orientation >= 5 && orientation <= 8;
  const width = rotated ? metadata.height! : metadata.width!;
  const height = rotated ? metadata.width! : metadata.height!;
  const reference =
    options.side === 'width'
      ? width
      : options.side === 'shorter'
        ? Math.min(width, height)
        : Math.max(width, height);

  // Sin duplicados y sin ampliar: un tamaño mayor que la referencia no crea
  // una variante distinta.
  const targets = [
    ...new Set(options.sizes.map((size) => Math.min(size, reference))),
  ].sort((a, b) => a - b);

  const pipeline = sharp(input, {
    limitInputPixels,
    failOn: 'error',
  }).rotate();

  const variants: ProcessedImageFormat[] = [];

  for (const target of targets) {
    const scale = target / reference;
    const resizedWidth = Math.max(1, Math.round(width * scale));
    const resizedHeight = Math.max(1, Math.round(height * scale));

    const resized = pipeline.clone().resize({
      width: resizedWidth,
      height: resizedHeight,
      fit: 'fill',
    });

    const avifPromise = resized
      .clone()
      .avif({ quality: options.avif.quality, effort: options.avif.effort })
      .toBuffer();
    const jpegPromise = resized
      .clone()
      .flatten({ background: '#ffffff' })
      .jpeg({
        quality: options.jpeg.quality,
        mozjpeg: true,
        progressive: true,
      })
      .toBuffer();
    const webpPromise = options.webp
      ? resized
          .clone()
          .webp({
            quality: options.webp.quality,
            effort: options.webp.effort,
          })
          .toBuffer()
      : null;

    const [avif, jpeg] = await Promise.all([avifPromise, jpegPromise]);
    const webp = webpPromise ? await webpPromise : undefined;

    variants.push({
      width: resizedWidth,
      height: resizedHeight,
      avif,
      jpeg,
      webp,
    });
  }

  return { width, height, format: metadata.format!, variants };
}

/** Formato de los metadatos que devuelve sharp (sin importar el namespace). */
type SharpMetadata = Awaited<ReturnType<ReturnType<typeof sharp>['metadata']>>;

async function readMetadata(
  input: Buffer,
  limitInputPixels: number,
): Promise<SharpMetadata> {
  let metadata: SharpMetadata;

  try {
    metadata = await sharp(input, { limitInputPixels }).metadata();
  } catch {
    throw new BadRequestException(
      'La imagen no se pudo leer. Usa un JPG, PNG o WebP válido.',
    );
  }

  if (!metadata.format || !ALLOWED_FORMATS.has(metadata.format)) {
    throw new BadRequestException(
      'Formato no admitido. Usa JPG, PNG o WebP.',
    );
  }

  if (!metadata.width || !metadata.height) {
    throw new BadRequestException('La imagen no tiene medidas válidas.');
  }

  return metadata;
}
