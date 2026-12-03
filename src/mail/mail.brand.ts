import { ConfigService } from '@nestjs/config';

export interface MailBrand {
  name: string;
  color: string;
}

const DEFAULT_NAME = 'Mishef';
const DEFAULT_COLOR = '#085C81';

function clean(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Acepta `#RRGGBB` o `RRGGBB`; cualquier otra cosa devuelve `undefined`. */
export function normalizeHexColor(value: string | null | undefined): string | undefined {
  if (!value) return undefined;

  const candidate = value.trim();
  const match = /^#?([0-9a-fA-F]{6})$/.exec(candidate);

  return match ? `#${match[1].toUpperCase()}` : undefined;
}

/**
 * Color de texto legible sobre un fondo hexadecimal.
 *
 * Usa luminancia perceptual (0.299R + 0.587G + 0.114B): los colores claros
 * llevan texto oscuro y los oscuros texto blanco.
 */
export function readableForeground(hex: string): string {
  const value = hex.replace('#', '');

  if (!/^[0-9a-fA-F]{6}$/.test(value)) return '#ffffff';

  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

  return luminance > 0.62 ? '#1a1a1a' : '#ffffff';
}

/**
 * Marca de la plataforma para los correos transaccionales.
 *
 * Nombre y color viven en variables de entorno para que un cambio de marca no
 * obligue a tocar las plantillas. Si no están configuradas se usa Mishef con su
 * azul actual.
 */
export function resolveMailBrand(config: ConfigService): MailBrand {
  return {
    name: clean(config.get<string>('BRAND_NAME')) ?? DEFAULT_NAME,
    color:
      normalizeHexColor(config.get<string>('BRAND_COLOR')) ?? DEFAULT_COLOR,
  };
}
