import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  deleteR2Object,
  listR2Objects,
  listR2TopLevelPrefixes,
  type R2BucketKind,
} from './r2';

/** Un temporal abandonado en `{org}/tmp/` se borra a las 24 h. */
export const R2_TMP_TTL_MS = 24 * 60 * 60 * 1000;

/** Frecuencia del barrido (una vez por hora). */
export const R2_TMP_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

const BUCKETS: R2BucketKind[] = ['public', 'private'];

/**
 * Limpia los originales temporales que el navegador sube a `{org}/tmp/` y que
 * nunca llegan a finalizar (por ejemplo, si se cierra la pestaña a mitad de la
 * subida).
 *
 * Las reglas de ciclo de vida de R2 solo aceptan un prefijo literal, así que no
 * existe una regla con comodín que cubra a todas las organizaciones. Este
 * barrido recorre los prefijos de cada bucket, por lo que también cubre a las
 * orgs nuevas sin configurar nada por negocio.
 */
@Injectable()
export class R2TempCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(R2TempCleanupService.name);
  private timer: ReturnType<typeof setInterval> | null = null;

  onModuleInit() {
    if (!this.isConfigured()) return;

    void this.runSafely();

    this.timer = setInterval(() => {
      void this.runSafely();
    }, R2_TMP_CLEANUP_INTERVAL_MS);

    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Ejecuta una pasada de limpieza.
   *
   * Recorre ambos buckets y borra los objetos de `{org}/tmp/` más antiguos que
   * la retención. Devuelve cuántos objetos intentó borrar.
   */
  async cleanup(now = new Date()): Promise<number> {
    let deleted = 0;

    for (const bucket of BUCKETS) {
      let prefixes: string[];

      try {
        prefixes = await listR2TopLevelPrefixes(bucket);
      } catch (error) {
        this.logger.warn(
          `No se pudieron listar los prefijos de R2 (${bucket}): ${messageOf(error)}`,
        );
        continue;
      }

      for (const prefix of prefixes) {
        try {
          const objects = await listR2Objects(`${prefix}tmp/`, bucket);

          for (const object of objects) {
            if (!object.lastModified) continue;
            if (now.getTime() - object.lastModified.getTime() < R2_TMP_TTL_MS) {
              continue;
            }

            await deleteR2Object(object.key, bucket);
            deleted += 1;
          }
        } catch (error) {
          this.logger.warn(
            `No se pudieron limpiar temporales de R2 (${bucket}, ${prefix}): ${messageOf(error)}`,
          );
        }
      }
    }

    if (deleted > 0) {
      this.logger.log(`Temporales de R2 eliminados: ${deleted}`);
    }

    return deleted;
  }

  private async runSafely() {
    try {
      await this.cleanup();
    } catch (error) {
      this.logger.warn(
        `No se pudo completar la limpieza de temporales de R2: ${messageOf(error)}`,
      );
    }
  }

  private isConfigured(): boolean {
    const hasEndpoint =
      Boolean(process.env.R2_ENDPOINT) || Boolean(process.env.R2_ACCOUNT_ID);

    return (
      hasEndpoint &&
      Boolean(process.env.R2_ACCESS_KEY_ID) &&
      Boolean(process.env.R2_SECRET_ACCESS_KEY)
    );
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
