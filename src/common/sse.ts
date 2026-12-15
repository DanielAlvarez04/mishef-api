import { Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Observable, Subscription } from 'rxjs';

const logger = new Logger('Sse');

export interface SseMessage {
  data?: unknown;
  id?: string | number;
  type?: string;
  retry?: number;
  comment?: string;
}

export interface SseOptions {
  /** Intervalo del comentario de latido (`: ping`). 0 lo desactiva. */
  heartbeatMs?: number;
  /** Comentario inicial para abrir el stream de inmediato. */
  initialComment?: string;
}

function sanitize(value: unknown): string {
  return String(value).replace(/[\r\n]/g, '');
}

function serializeLines(value: string, prefix: string): string {
  return value
    .split(/\r\n|\r|\n/)
    .map((line) => `${prefix}${line}\n`)
    .join('');
}

function isSseMessage(value: unknown): value is SseMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;

  return (
    'data' in value ||
    'comment' in value ||
    'type' in value ||
    'id' in value ||
    'retry' in value
  );
}

/** Convierte un mensaje SSE al formato de texto del protocolo. */
export function serializeSseMessage(raw: unknown): string {
  const message: SseMessage = isSseMessage(raw) ? raw : { data: raw };
  let output = '';

  if (message.type) output += `event: ${sanitize(message.type)}\n`;
  if (message.id !== undefined && message.id !== null) {
    output += `id: ${sanitize(message.id)}\n`;
  }
  if (message.retry !== undefined && message.retry !== null) {
    output += `retry: ${sanitize(message.retry)}\n`;
  }
  if (message.comment !== undefined && message.comment !== null) {
    output += serializeLines(String(message.comment), ': ');
  }
  if (message.data !== undefined && message.data !== null) {
    const data =
      typeof message.data === 'string'
        ? message.data
        : JSON.stringify(message.data);
    output += serializeLines(data, 'data: ');
  }

  return `${output}\n`;
}

/**
 * Escribe las cabeceras de una respuesta SSE y las envía de inmediato.
 *
 * No se envía `Connection: keep-alive`: es una cabecera hop-by-hop prohibida
 * en HTTP/2. NestJS `@Sse()` la incluía siempre y Cloudflare cortaba el stream
 * con `ERR_HTTP2_PROTOCOL_ERROR` en cuanto el navegador lo recibía por HTTP/2.
 */
export function writeSseHeaders(res: Response): void {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  // Evita que `compression` y proxies intermedios buffericen o compriman el stream.
  res.setHeader('Content-Encoding', 'identity');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
}

/**
 * Sirve un `Observable` como stream SSE sobre una respuesta Express.
 *
 * - Abre el stream con un comentario inicial (sin esperar al primer evento).
 * - Omite cabeceras hop-by-hop incompatibles con HTTP/2.
 * - Envía un latido periódico para que Cloudflare/Traefik no corten la
 *   conexión por inactividad (~100 s en Cloudflare).
 * - Limpia la suscripción y el intervalo cuando el cliente se desconecta.
 */
export function openSseStream(
  req: Request,
  res: Response,
  source: Observable<unknown>,
  options: SseOptions = {},
): void {
  writeSseHeaders(res);

  const heartbeatMs = options.heartbeatMs ?? 20_000;
  const initialComment = options.initialComment ?? 'connected';
  let closed = false;
  let subscription: Subscription | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;

  const write = (chunk: string) => {
    if (closed || res.writableEnded || res.destroyed) return;

    try {
      res.write(chunk);
    } catch {
      // El cliente se desconectó entre la comprobación y el write.
      cleanup();
    }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;

    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }

    subscription?.unsubscribe();
    subscription = null;
  };

  req.socket?.setNoDelay(true);
  req.socket?.setTimeout(0);
  res.once('close', cleanup);
  res.once('error', cleanup);
  req.once('aborted', cleanup);

  write(`: ${initialComment}\n\n`);

  if (heartbeatMs > 0) {
    heartbeat = setInterval(() => write(': ping\n\n'), heartbeatMs);
    heartbeat.unref?.();
  }

  subscription = source.subscribe({
    next: (event) => write(serializeSseMessage(event)),
    error: (error: unknown) => {
      if (closed) return;

      logger.error(
        error instanceof Error ? (error.stack ?? error.message) : String(error),
      );
      write(
        `event: error\ndata: ${JSON.stringify({
          type: 'error',
          message: 'stream_error',
        })}\n\n`,
      );
      cleanup();
      if (!res.writableEnded) res.end();
    },
    complete: () => {
      cleanup();
      if (!res.writableEnded) res.end();
    },
  });
}
