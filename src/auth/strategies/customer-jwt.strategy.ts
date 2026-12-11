import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { Request } from 'express';

import { PrismaService } from '../../prisma/prisma.service';
import type { JwtCustomer } from '../customer.types';

const CUSTOMER_ACCESS_COOKIE = 'np_ct';

function fromCookieOrHeader(req: Request): string | null {
  const cookieToken = req?.cookies?.[CUSTOMER_ACCESS_COOKIE];
  if (typeof cookieToken === 'string' && cookieToken.length > 0) {
    return cookieToken;
  }

  return ExtractJwt.fromAuthHeaderAsBearerToken()(req);
}

/**
 * Estrategia de sesión de comensal.
 *
 * Usa un secreto propio (o `JWT_ACCESS_SECRET` como respaldo en desarrollo) y
 * exige `typ: "customer"`, de modo que un token de personal no pueda abrir el
 * portal del comensal ni al revés.
 */
@Injectable()
export class CustomerJwtStrategy extends PassportStrategy(
  Strategy,
  'customer-jwt',
) {
  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    const secret =
      config.get<string>('JWT_CUSTOMER_SECRET')?.trim() ||
      config.get<string>('JWT_ACCESS_SECRET');

    if (!secret) {
      throw new Error('JWT_CUSTOMER_SECRET / JWT_ACCESS_SECRET no definido');
    }

    super({
      jwtFromRequest: fromCookieOrHeader,
      ignoreExpiration: false,
      secretOrKey: secret,
    });
  }

  async validate(payload: JwtCustomer): Promise<JwtCustomer> {
    if (
      payload.typ !== 'customer' ||
      !payload.sid ||
      !payload.organizationId ||
      !payload.sub
    ) {
      throw new UnauthorizedException('Sesión de comensal inválida');
    }

    const now = new Date();
    const session = await this.prisma.customerSession.findUnique({
      where: { id: payload.sid },
      include: {
        customer: {
          include: {
            organization: { select: { isActive: true } },
          },
        },
      },
    });

    if (
      !session ||
      session.revokedAt ||
      session.expiresAt <= now ||
      session.absoluteExpiresAt <= now ||
      session.customer.status !== 'ACTIVE' ||
      session.customer.organizationId !== payload.organizationId ||
      !session.customer.organization.isActive
    ) {
      throw new UnauthorizedException('Sesión de comensal inválida');
    }

    return payload;
  }
}
