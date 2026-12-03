import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';

import {
  processImageSet,
  type ProcessImageSetOptions,
  type ProcessedImageSet,
} from '../uploads/image-processor';

/** Perfil único que consume Museum of Moments. */
export const IMAGE_SERVICE_PROFILE = 'mom-v1' as const;

export type ImageServiceProfile = typeof IMAGE_SERVICE_PROFILE;

/**
 * Perfiles de salida del servicio.
 *
 * Son valores fijos del servidor (no parámetros del cliente) para que la ruta
 * no se pueda usar como un transcodificador abierto. Un cliente nuevo añade
 * su perfil aquí, no en la petición.
 */
const PROFILES: Record<
  ImageServiceProfile,
  Omit<ProcessImageSetOptions, 'maxInputPixels'>
> = {
  'mom-v1': {
    // Galería fotográfica: el mínimo garantizado se mide sobre el lado corto.
    sizes: [640, 1280],
    side: 'shorter',
    avif: { quality: 80, effort: 4 },
    jpeg: { quality: 85 },
    webp: { quality: 85, effort: 5 },
  },
};

const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_PIXELS = 80_000_000;
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_QUEUE = 8;

export interface RenderedVariantView {
  width: number;
  height: number;
  /** AVIF en base64. */
  avif: string;
  /** WebP en base64. */
  webp: string;
  /** JPEG en base64 (respaldo universal). */
  jpg: string;
  bytes: { avif: number; webp: number; jpg: number };
}

export interface RenderedImageView {
  /** Medidas de origen después de aplicar la orientación EXIF. */
  width: number;
  height: number;
  format: string;
  profile: ImageServiceProfile;
  variants: RenderedVariantView[];
}

/**
 * Servicio de render para otras aplicaciones.
 *
 * Es stateless: no toca la base ni R2. Solo mantiene una cola en memoria para
 * que un lote de fotos no sature la CPU del VPS que también atiende el POS.
 */
@Injectable()
export class ImageServiceService {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  async render(
    file: { buffer: Buffer; size: number },
    profile: ImageServiceProfile = IMAGE_SERVICE_PROFILE,
  ): Promise<RenderedImageView> {
    const maxBytes = this.envNumber('IMAGE_SERVICE_MAX_BYTES', DEFAULT_MAX_BYTES);
    const maxPixels = this.envNumber(
      'IMAGE_SERVICE_MAX_PIXELS',
      DEFAULT_MAX_PIXELS,
    );

    if (!file.buffer?.length) {
      throw new BadRequestException('Falta el archivo de imagen');
    }

    const size = Math.max(file.size, file.buffer.length);

    if (size > maxBytes) {
      throw new PayloadTooLargeException(
        `La imagen supera el máximo de ${formatMb(maxBytes)}`,
      );
    }

    await this.acquire();

    try {
      const processed = await processImageSet(file.buffer, {
        ...PROFILES[profile],
        maxInputPixels: maxPixels,
      });

      return this.toView(processed, profile);
    } finally {
      this.release();
    }
  }

  /**
   * Toma un turno de la cola o responde 429 si ya hay demasiadas esperas.
   *
   * El turno se transfiere en `release`: cuando hay un waiter, `active` no
   * baja y el siguiente empieza sin volver a incrementar el contador.
   */
  private async acquire(): Promise<void> {
    if (this.active < this.maxConcurrent()) {
      this.active += 1;
      return;
    }

    if (this.waiters.length >= this.maxQueue()) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message:
            'El servicio de imágenes está ocupado. Reintenta en unos segundos.',
          error: 'Too Many Requests',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  private release(): void {
    const next = this.waiters.shift();

    if (next) {
      next();
      return;
    }

    this.active = Math.max(0, this.active - 1);
  }

  private toView(
    processed: ProcessedImageSet,
    profile: ImageServiceProfile,
  ): RenderedImageView {
    return {
      width: processed.width,
      height: processed.height,
      format: processed.format,
      profile,
      variants: processed.variants.map((variant) => {
        if (!variant.webp) {
          throw new ServiceUnavailableException(
            'El perfil no generó la variante WebP',
          );
        }

        return {
          width: variant.width,
          height: variant.height,
          avif: variant.avif.toString('base64'),
          webp: variant.webp.toString('base64'),
          jpg: variant.jpeg.toString('base64'),
          bytes: {
            avif: variant.avif.length,
            webp: variant.webp.length,
            jpg: variant.jpeg.length,
          },
        };
      }),
    };
  }

  private maxConcurrent(): number {
    return Math.max(
      1,
      Math.floor(this.envNumber('IMAGE_SERVICE_CONCURRENCY', DEFAULT_CONCURRENCY)),
    );
  }

  private maxQueue(): number {
    return Math.max(
      0,
      Math.floor(this.envNumber('IMAGE_SERVICE_QUEUE', DEFAULT_QUEUE)),
    );
  }

  /** Las variables se leen en cada llamada: `dotenv` corre tras los imports. */
  private envNumber(name: string, fallback: number): number {
    const value = Number(process.env[name]);

    return Number.isFinite(value) && value > 0 ? value : fallback;
  }
}

function formatMb(bytes: number): string {
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}
