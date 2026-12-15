import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import { hash, verify } from 'argon2';
import { randomBytes, randomUUID } from 'node:crypto';

import { FeaturesService } from '../features/features.service';
import { MailService } from '../mail/mail.service';
import { verificationEmail, passwordResetEmail } from '../mail/mail.templates';
import { PrismaService } from '../prisma/prisma.service';
import type { JwtCustomer, CustomerSessionMeta } from '../auth/customer.types';
import type { GoogleProfile } from '../auth/google-oauth.service';
import {
  ForgotCustomerPasswordDto,
  LoginCustomerDto,
  RegisterCustomerDto,
  ResetCustomerPasswordDto,
  UpdateCustomerDto,
  VerifyCustomerEmailDto,
} from './dto/customer-auth.dto';

const ACCESS_TTL = '15m';
const REFRESH_TTL = '30d';
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const EMAIL_TTL_MS = 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000;

interface CustomerRefreshPayload {
  sub: string;
  organizationId: string;
  sid: string;
  email: string;
  typ: 'customer_refresh';
}

interface OrganizationContext {
  id: string;
  name: string;
  slug: string;
  domain: string | null;
  domainVerifiedAt: Date | null;
  brandColor: string | null;
  logoUrl: string | null;
  currency: string;
  isActive: boolean;
}

const PUBLIC_CUSTOMER_SELECT = {
  id: true,
  organizationId: true,
  email: true,
  name: true,
  phone: true,
  birthday: true,
  emailVerified: true,
  marketingOptIn: true,
  status: true,
  createdAt: true,
  lastLoginAt: true,
} as const;

@Injectable()
export class CustomerAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly features: FeaturesService,
    private readonly mail: MailService,
  ) {}

  // --------------------------------------------------------------------------
  // Registro y login
  // --------------------------------------------------------------------------

  async register(dto: RegisterCustomerDto, meta: CustomerSessionMeta = {}) {
    if (dto.acceptPrivacy !== true) {
      throw new BadRequestException(
        'Debes aceptar el aviso de privacidad y los términos',
      );
    }

    const organization = await this.resolveOrganization(dto);
    await this.assertCustomersEnabled(organization.id);

    const settings = await this.prisma.digitalMenuSettings.findUnique({
      where: { organizationId: organization.id },
      select: { registrationEnabled: true },
    });

    if (!settings?.registrationEnabled) {
      throw new ForbiddenException(
        'El registro de clientes no está habilitado en este negocio',
      );
    }

    const email = dto.email.trim().toLowerCase();
    const passwordHash = await hash(dto.password);
    let customer;

    try {
      customer = await this.prisma.customer.create({
        data: {
          organizationId: organization.id,
          email,
          passwordHash,
          name: dto.name.trim(),
          phone: dto.phone?.trim() || null,
          birthday: dto.birthday ? new Date(dto.birthday) : null,
          marketingOptIn: dto.marketingOptIn ?? false,
          consentAt: new Date(),
          consentVersion: dto.consentVersion.trim(),
          emailVerified: false,
        },
        select: PUBLIC_CUSTOMER_SELECT,
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'Ya existe una cuenta con ese correo en este negocio',
        );
      }
      throw error;
    }

    await this.sendVerificationEmail(customer, organization).catch(
      () => undefined,
    );

    await this.prisma.loyaltyAccount
      .upsert({
        where: { customerId: customer.id },
        create: {
          organizationId: organization.id,
          customerId: customer.id,
        },
        update: {},
      })
      .catch(() => undefined);

    const session = await this.issueSession(customer, meta);
    return { customer, ...session };
  }

  async login(dto: LoginCustomerDto, meta: CustomerSessionMeta = {}) {
    const organization = await this.resolveOrganization(dto);
    await this.assertCustomersEnabled(organization.id);

    const email = dto.email.trim().toLowerCase();
    const customer = await this.prisma.customer.findUnique({
      where: {
        organizationId_email: {
          organizationId: organization.id,
          email,
        },
      },
    });

    if (!customer || customer.status !== 'ACTIVE') {
      throw new UnauthorizedException('Correo o contraseña incorrectos');
    }

    const valid = await verify(customer.passwordHash, dto.password);
    if (!valid) {
      throw new UnauthorizedException('Correo o contraseña incorrectos');
    }

    await this.prisma.customer.update({
      where: { id: customer.id },
      data: { lastLoginAt: new Date() },
    });

    const session = await this.issueSession(customer, meta);
    const publicCustomer = await this.prisma.customer.findUniqueOrThrow({
      where: { id: customer.id },
      select: PUBLIC_CUSTOMER_SELECT,
    });

    return { customer: publicCustomer, ...session };
  }

  /**
   * Inicia sesión o registra como comensal con una cuenta de Google verificada.
   *
   * Se usa cuando la cuenta de Google no corresponde a un usuario del personal
   * del negocio. Si el correo ya existe como cliente del negocio se reutiliza
   * esa cuenta; si no, se crea una cuenta de comensal con el correo verificado
   * por Google.
   */
  async loginWithGoogle(
    profile: GoogleProfile,
    input: { slug?: string; host?: string },
    meta: CustomerSessionMeta = {},
  ) {
    if (!profile.emailVerified) {
      throw new UnauthorizedException(
        'Google no ha verificado ese correo, así que no podemos iniciar sesión.',
      );
    }

    const organization = await this.resolveOrganization(input);
    if (!organization.isActive) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const email = profile.email.trim().toLowerCase();
    const existing = await this.prisma.customer.findUnique({
      where: {
        organizationId_email: {
          organizationId: organization.id,
          email,
        },
      },
    });

    let customer;
    let created = false;

    if (existing) {
      if (existing.status !== 'ACTIVE') {
        throw new ForbiddenException('Tu cuenta de cliente está bloqueada');
      }

      customer = await this.prisma.customer.update({
        where: { id: existing.id },
        data: {
          lastLoginAt: new Date(),
          ...(existing.emailVerified ? {} : { emailVerified: true }),
        },
        select: PUBLIC_CUSTOMER_SELECT,
      });
    } else {
      // La cuenta se creó con Google: la contraseña es aleatoria e inservible;
      // el comensal puede definir una con "Olvidé mi contraseña" si la quiere.
      const passwordHash = await hash(randomBytes(32).toString('hex'));
      const name =
        profile.name?.trim() || email.split('@')[0]?.trim() || 'Cliente';

      try {
        customer = await this.prisma.customer.create({
          data: {
            organizationId: organization.id,
            email,
            passwordHash,
            name,
            emailVerified: true,
            consentAt: new Date(),
            consentVersion: 'google-oauth',
          },
          select: PUBLIC_CUSTOMER_SELECT,
        });
        created = true;
      } catch (error) {
        // Otra petición simultánea pudo crear la cuenta con el mismo correo.
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          const raced = await this.prisma.customer.findUnique({
            where: {
              organizationId_email: {
                organizationId: organization.id,
                email,
              },
            },
            select: PUBLIC_CUSTOMER_SELECT,
          });

          if (!raced) throw error;
          if (raced.status !== 'ACTIVE') {
            throw new ForbiddenException('Tu cuenta de cliente está bloqueada');
          }

          customer = await this.prisma.customer.update({
            where: { id: raced.id },
            data: { lastLoginAt: new Date() },
            select: PUBLIC_CUSTOMER_SELECT,
          });
        } else {
          throw error;
        }
      }

      if (created) {
        await this.prisma.loyaltyAccount
          .upsert({
            where: { customerId: customer.id },
            create: {
              organizationId: organization.id,
              customerId: customer.id,
            },
            update: {},
          })
          .catch(() => undefined);
      }
    }

    const session = await this.issueSession(customer, meta);
    return { customer, ...session, created };
  }

  /** Firma un código temporal para entregar la sesión al BFF del subdominio. */
  async createGoogleHandoff(input: {
    accessToken: string;
    refreshToken: string;
  }): Promise<string> {
    return this.jwt.signAsync(
      {
        typ: 'customer_google_handoff',
        accessToken: input.accessToken,
        refreshToken: input.refreshToken,
      },
      { secret: this.accessSecret(), expiresIn: '2m' },
    );
  }

  /** Canjea el código temporal del login con Google por la sesión del comensal. */
  async exchangeGoogleHandoff(code: string) {
    let payload: {
      typ?: string;
      accessToken?: string;
      refreshToken?: string;
    };

    try {
      payload = await this.jwt.verifyAsync(code, {
        secret: this.accessSecret(),
      });
    } catch {
      throw new UnauthorizedException('Código de Google inválido o expirado');
    }

    if (
      payload.typ !== 'customer_google_handoff' ||
      !payload.accessToken ||
      !payload.refreshToken
    ) {
      throw new UnauthorizedException('Código de Google inválido o expirado');
    }

    return {
      accessToken: payload.accessToken,
      refreshToken: payload.refreshToken,
    };
  }

  // --------------------------------------------------------------------------
  // Sesión
  // --------------------------------------------------------------------------

  async refresh(refreshToken: string | undefined, meta: CustomerSessionMeta = {}) {
    if (!refreshToken) {
      throw new UnauthorizedException('Sesión inválida');
    }

    let payload: CustomerRefreshPayload;
    try {
      payload = await this.jwt.verifyAsync<CustomerRefreshPayload>(
        refreshToken,
        { secret: this.refreshSecret() },
      );
    } catch {
      throw new UnauthorizedException('Sesión inválida');
    }

    if (payload.typ !== 'customer_refresh' || !payload.sid) {
      throw new UnauthorizedException('Sesión inválida');
    }

    const session = await this.prisma.customerSession.findUnique({
      where: { id: payload.sid },
      include: { customer: true },
    });

    if (
      !session ||
      session.customerId !== payload.sub ||
      session.customer.status !== 'ACTIVE'
    ) {
      throw new UnauthorizedException('Sesión inválida');
    }

    if (session.revokedAt || session.expiresAt <= new Date()) {
      // Reutilización de un refresh ya rotado: se cierran todas las sesiones.
      await this.prisma.customerSession.updateMany({
        where: { customerId: session.customerId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'REUSE_DETECTED' },
      });
      throw new UnauthorizedException('Sesión inválida');
    }

    const valid = await verify(session.refreshTokenHash, refreshToken);
    if (!valid) {
      await this.prisma.customerSession.updateMany({
        where: { customerId: session.customerId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'REUSE_DETECTED' },
      });
      throw new UnauthorizedException('Sesión inválida');
    }

    const customer = await this.prisma.customer.findUniqueOrThrow({
      where: { id: session.customerId },
      select: PUBLIC_CUSTOMER_SELECT,
    });
    const issued = await this.issueSession(customer, meta);

    await this.prisma.customerSession.update({
      where: { id: session.id },
      data: {
        revokedAt: new Date(),
        revokedReason: 'ROTATED',
        replacedBySessionId: issued.sessionId,
      },
    });

    return { customer, ...issued };
  }

  async logout(refreshToken: string | undefined) {
    if (!refreshToken) return { ok: true };

    try {
      const payload = await this.jwt.verifyAsync<CustomerRefreshPayload>(
        refreshToken,
        { secret: this.refreshSecret() },
      );

      if (payload.typ === 'customer_refresh' && payload.sid) {
        await this.prisma.customerSession.updateMany({
          where: { id: payload.sid, revokedAt: null },
          data: { revokedAt: new Date(), revokedReason: 'LOGOUT' },
        });
      }
    } catch {
      // Logout idempotente: un token vencido no es un error.
    }

    return { ok: true };
  }

  async orders(customerId: string) {
    const orders = await this.prisma.order.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: {
        id: true,
        ticketUid: true,
        tableNumber: true,
        status: true,
        total: true,
        channel: true,
        isTakeaway: true,
        deliveryAddress: true,
        createdAt: true,
        closedAt: true,
        rounds: {
          select: {
            id: true,
            status: true,
            publicToken: true,
            createdAt: true,
            items: {
              select: {
                itemName: true,
                quantity: true,
              },
            },
          },
        },
      },
    });

    return orders.map((order) => ({
      id: order.id,
      ticketUid: order.ticketUid,
      tableNumber: order.tableNumber,
      status: order.status,
      total: Number(order.total),
      channel: order.channel,
      isTakeaway: order.isTakeaway,
      deliveryAddress: order.deliveryAddress,
      createdAt: order.createdAt,
      closedAt: order.closedAt,
      rounds: order.rounds.map((round) => ({
        id: round.id,
        status: round.status,
        publicToken: round.publicToken,
        createdAt: round.createdAt,
        items: round.items.map((item) => ({
          name: item.itemName,
          quantity: item.quantity,
        })),
      })),
    }));
  }

  async me(customerId: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: {
        ...PUBLIC_CUSTOMER_SELECT,
        organization: {
          select: {
            id: true,
            name: true,
            slug: true,
            brandColor: true,
            logoUrl: true,
            currency: true,
          },
        },
      },
    });

    if (!customer) throw new NotFoundException('Cliente no encontrado');
    return customer;
  }

  async update(customerId: string, dto: UpdateCustomerDto) {
    const current = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: {
        name: true,
        phone: true,
        birthday: true,
        marketingOptIn: true,
      },
    });

    if (!current) throw new NotFoundException('Cliente no encontrado');

    const data: Prisma.CustomerUpdateInput = {};

    if (dto.name !== undefined && dto.name.trim() !== current.name) {
      data.name = dto.name.trim();
    }
    if (dto.phone !== undefined && (dto.phone?.trim() || null) !== current.phone) {
      data.phone = dto.phone?.trim() || null;
    }
    if (dto.birthday !== undefined) {
      const next = dto.birthday ? new Date(dto.birthday) : null;
      const currentValue = current.birthday?.toISOString().slice(0, 10) ?? null;
      const nextValue = next?.toISOString().slice(0, 10) ?? null;
      if (currentValue !== nextValue) data.birthday = next;
    }
    if (
      dto.marketingOptIn !== undefined &&
      dto.marketingOptIn !== current.marketingOptIn
    ) {
      data.marketingOptIn = dto.marketingOptIn;
    }

    if (Object.keys(data).length === 0) {
      return this.me(customerId);
    }

    return this.prisma.customer.update({
      where: { id: customerId },
      data,
      select: PUBLIC_CUSTOMER_SELECT,
    });
  }

  // --------------------------------------------------------------------------
  // Recuperación y verificación
  // --------------------------------------------------------------------------

  async forgotPassword(dto: ForgotCustomerPasswordDto) {
    const organization = await this.resolveOrganization(dto);
    const email = dto.email.trim().toLowerCase();
    const customer = await this.prisma.customer.findUnique({
      where: {
        organizationId_email: {
          organizationId: organization.id,
          email,
        },
      },
      select: { id: true, email: true, name: true },
    });

    // Respuesta genérica: no revela si el correo existe.
    if (!customer) return { ok: true };

    const secret = randomBytes(32).toString('hex');
    const id = randomUUID();
    const tokenHash = await hash(secret);

    await this.prisma.customerToken.deleteMany({
      where: { customerId: customer.id, purpose: 'PASSWORD_RESET' },
    });
    await this.prisma.customerToken.create({
      data: {
        id,
        customerId: customer.id,
        purpose: 'PASSWORD_RESET',
        tokenHash,
        expiresAt: new Date(Date.now() + RESET_TTL_MS),
      },
    });

    const url = `${this.publicBaseUrl(organization)}/mi/reset?token=${encodeURIComponent(`${id}.${secret}`)}`;
    const emailBody = passwordResetEmail(this.mail.brand, 60, url);

    await this.mail
      .send({
        to: customer.email ?? email,
        subject: emailBody.subject,
        html: emailBody.html,
        text: emailBody.text,
      })
      .catch(() => undefined);

    return { ok: true };
  }

  async resetPassword(dto: ResetCustomerPasswordDto) {
    const parsed = this.parseToken(dto.token);
    if (!parsed) {
      throw new BadRequestException('Código inválido o expirado');
    }

    const record = await this.prisma.customerToken.findUnique({
      where: { id: parsed.id },
    });

    if (
      !record ||
      record.purpose !== 'PASSWORD_RESET' ||
      record.usedAt ||
      record.expiresAt <= new Date()
    ) {
      throw new BadRequestException('Código inválido o expirado');
    }

    const valid = await verify(record.tokenHash, parsed.secret);
    if (!valid) {
      throw new BadRequestException('Código inválido o expirado');
    }

    const passwordHash = await hash(dto.password);

    await this.prisma.$transaction([
      this.prisma.customerToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      }),
      this.prisma.customer.update({
        where: { id: record.customerId },
        data: { passwordHash },
      }),
      this.prisma.customerSession.updateMany({
        where: { customerId: record.customerId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'PASSWORD_CHANGED' },
      }),
    ]);

    return { ok: true };
  }

  async verifyEmail(dto: VerifyCustomerEmailDto) {
    const parsed = this.parseToken(dto.token);
    if (!parsed) {
      throw new BadRequestException('Código inválido o expirado');
    }

    const record = await this.prisma.customerToken.findUnique({
      where: { id: parsed.id },
    });

    if (
      !record ||
      record.purpose !== 'EMAIL_VERIFY' ||
      record.usedAt ||
      record.expiresAt <= new Date()
    ) {
      throw new BadRequestException('Código inválido o expirado');
    }

    const valid = await verify(record.tokenHash, parsed.secret);
    if (!valid) {
      throw new BadRequestException('Código inválido o expirado');
    }

    await this.prisma.$transaction([
      this.prisma.customerToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      }),
      this.prisma.customer.update({
        where: { id: record.customerId },
        data: { emailVerified: true },
      }),
    ]);

    return { ok: true };
  }

  // --------------------------------------------------------------------------
  // Internos
  // --------------------------------------------------------------------------

  private async resolveOrganization(input: {
    slug?: string;
    host?: string;
  }): Promise<OrganizationContext> {
    const select = {
      id: true,
      name: true,
      slug: true,
      domain: true,
      domainVerifiedAt: true,
      brandColor: true,
      logoUrl: true,
      currency: true,
      isActive: true,
    } as const;

    const slug = input.slug?.trim().toLowerCase();
    const host = input.host
      ?.trim()
      .toLowerCase()
      .replace(/:\d+$/, '')
      .replace(/\.$/, '');

    let organization: OrganizationContext | null = null;

    if (slug) {
      organization = await this.prisma.organization.findUnique({
        where: { slug },
        select,
      });

      if (!organization) {
        const alias = await this.prisma.slugAlias.findUnique({
          where: { slug },
          select: { organizationId: true },
        });
        if (alias) {
          organization = await this.prisma.organization.findUnique({
            where: { id: alias.organizationId },
            select,
          });
        }
      }
    } else if (host) {
      organization = await this.prisma.organization.findFirst({
        where: {
          domain: host,
          domainVerifiedAt: { not: null },
          isActive: true,
        },
        select,
      });
    }

    if (!organization || !organization.isActive) {
      throw new NotFoundException('Negocio no encontrado');
    }

    return organization;
  }

  private async assertCustomersEnabled(organizationId: string) {
    const enabled = await this.features.isEnabled(organizationId, 'customers');
    if (!enabled) {
      throw new ForbiddenException(
        'El registro de clientes no está habilitado en este negocio',
      );
    }
  }

  private async issueSession(
    customer: { id: string; email: string; organizationId: string },
    meta: CustomerSessionMeta,
  ) {
    const sessionId = randomUUID();
    const refreshToken = await this.jwt.signAsync(
      {
        sub: customer.id,
        organizationId: customer.organizationId,
        sid: sessionId,
        email: customer.email,
        typ: 'customer_refresh',
      } satisfies CustomerRefreshPayload,
      { secret: this.refreshSecret(), expiresIn: REFRESH_TTL },
    );

    const refreshTokenHash = await hash(refreshToken);
    const now = new Date();

    await this.prisma.customerSession.create({
      data: {
        id: sessionId,
        customerId: customer.id,
        refreshTokenHash,
        expiresAt: new Date(now.getTime() + REFRESH_TTL_MS),
        absoluteExpiresAt: new Date(now.getTime() + REFRESH_TTL_MS),
        userAgent: meta.userAgent ?? null,
        ip: meta.ip ?? null,
      },
    });

    const accessToken = await this.jwt.signAsync(
      {
        sub: customer.id,
        organizationId: customer.organizationId,
        sid: sessionId,
        email: customer.email,
        typ: 'customer',
      } satisfies JwtCustomer,
      { secret: this.accessSecret(), expiresIn: ACCESS_TTL },
    );

    return { accessToken, refreshToken, sessionId };
  }

  private async sendVerificationEmail(
    customer: { id: string; email: string; name: string },
    organization: OrganizationContext,
  ) {
    const secret = randomBytes(32).toString('hex');
    const id = randomUUID();
    const tokenHash = await hash(secret);

    await this.prisma.customerToken.deleteMany({
      where: { customerId: customer.id, purpose: 'EMAIL_VERIFY' },
    });
    await this.prisma.customerToken.create({
      data: {
        id,
        customerId: customer.id,
        purpose: 'EMAIL_VERIFY',
        tokenHash,
        expiresAt: new Date(Date.now() + EMAIL_TTL_MS),
      },
    });

    const url = `${this.publicBaseUrl(organization)}/mi/verify?token=${encodeURIComponent(`${id}.${secret}`)}`;
    const emailBody = verificationEmail(this.mail.brand, url);

    await this.mail.send({
      to: customer.email,
      subject: emailBody.subject,
      html: emailBody.html,
      text: emailBody.text,
    });
  }

  private publicBaseUrl(organization: OrganizationContext) {
    if (organization.domain && organization.domainVerifiedAt) {
      return `https://${organization.domain}`;
    }

    const webOrigin = this.config.get<string>('WEB_ORIGIN');
    if (this.config.get('NODE_ENV') !== 'production' && webOrigin) {
      return webOrigin.replace(/\/$/, '');
    }

    const tenantDomain =
      this.config.get<string>('TENANT_DOMAIN')?.trim() || 'mishef.co';
    return `https://${organization.slug}.${tenantDomain}`;
  }

  private accessSecret() {
    return (
      this.config.get<string>('JWT_CUSTOMER_SECRET')?.trim() ||
      this.config.get<string>('JWT_ACCESS_SECRET') ||
      ''
    );
  }

  private refreshSecret() {
    return (
      this.config.get<string>('JWT_CUSTOMER_REFRESH_SECRET')?.trim() ||
      this.config.get<string>('JWT_CUSTOMER_SECRET')?.trim() ||
      this.config.get<string>('JWT_REFRESH_SECRET') ||
      ''
    );
  }

  private parseToken(raw: string): { id: string; secret: string } | null {
    const index = raw.indexOf('.');
    if (index <= 0 || index === raw.length - 1) return null;
    return { id: raw.slice(0, index), secret: raw.slice(index + 1) };
  }
}
