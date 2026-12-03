import {
  CanActivate,
  ExecutionContext,
  Injectable,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

/**
 * Autenticación machine-to-machine del servicio de imágenes.
 *
 * Acepta `Authorization: Bearer <token>` o `x-service-token`. La comparación
 * es en tiempo constante para no filtrar el token por temporización. Si la
 * variable no está configurada, la ruta responde 503 en vez de quedar abierta.
 */
@Injectable()
export class ImageServiceGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const expected = process.env.IMAGE_SERVICE_TOKEN?.trim();

    if (!expected) {
      throw new ServiceUnavailableException(
        'El servicio de imágenes no está configurado (falta IMAGE_SERVICE_TOKEN).',
      );
    }

    const request = context.switchToHttp().getRequest<Request>();
    const authorization = request.get('authorization') ?? '';
    const bearer = authorization.toLowerCase().startsWith('bearer ')
      ? authorization.slice(7).trim()
      : '';
    const provided = bearer || (request.get('x-service-token') ?? '').trim();

    if (!provided || !sameToken(provided, expected)) {
      throw new UnauthorizedException('Token de servicio inválido');
    }

    // El guard corre antes de multer: si el cliente declara un cuerpo mayor
    // que el límite, se rechaza sin buffearlo en memoria.
    const configured = Number(process.env.IMAGE_SERVICE_MAX_BYTES);
    const maxBytes =
      Number.isFinite(configured) && configured > 0
        ? configured
        : 50 * 1024 * 1024;
    const declared = Number(request.get('content-length') ?? '0');

    if (Number.isFinite(declared) && declared > maxBytes + 1024 * 1024) {
      throw new PayloadTooLargeException(
        'La imagen supera el máximo permitido',
      );
    }

    return true;
  }
}

function sameToken(provided: string, expected: string): boolean {
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);

  return left.length === right.length && timingSafeEqual(left, right);
}
