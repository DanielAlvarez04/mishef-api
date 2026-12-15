import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';

import { CurrentCustomer } from '../auth/decorators/current-customer.decorator';
import { CustomerGuard } from '../auth/guards/customer.guard';
import type { CustomerSessionMeta, JwtCustomer } from '../auth/customer.types';
import { TurnstileService } from '../common/turnstile.service';
import { CustomerAuthService } from './customer-auth.service';
import {
  ExchangeCustomerGoogleDto,
  ForgotCustomerPasswordDto,
  LoginCustomerDto,
  RegisterCustomerDto,
  ResetCustomerPasswordDto,
  UpdateCustomerDto,
  VerifyCustomerEmailDto,
} from './dto/customer-auth.dto';

const REFRESH_COOKIE = 'np_cr';

/**
 * Autenticación pública de comensales.
 *
 * Vive fuera de `/auth` a propósito: no comparte cookies, secreto JWT ni
 * membresía con el personal. El BFF de la web es quien copia los tokens a
 * cookies del host del negocio (necesario para dominios propios).
 */
@ApiTags('public')
@Controller('public/customer')
export class CustomerAuthController {
  constructor(
    private readonly auth: CustomerAuthService,
    private readonly turnstile: TurnstileService,
  ) {}

  @ApiOperation({ summary: 'Registrar un comensal en el negocio' })
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('register')
  async register(@Body() dto: RegisterCustomerDto, @Req() req: Request) {
    await this.verifyTurnstile(dto.turnstileToken, req);
    return this.auth.register(dto, this.meta(req));
  }

  @ApiOperation({ summary: 'Iniciar sesión como comensal' })
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('login')
  async login(@Body() dto: LoginCustomerDto, @Req() req: Request) {
    await this.verifyTurnstile(dto.turnstileToken, req);
    return this.auth.login(dto, this.meta(req));
  }

  @ApiOperation({
    summary: 'Canjear el código temporal del inicio de sesión con Google',
  })
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('google/exchange')
  exchangeGoogleHandoff(@Body() dto: ExchangeCustomerGoogleDto) {
    return this.auth.exchangeGoogleHandoff(dto.code);
  }

  @ApiOperation({ summary: 'Renovar la sesión de comensal' })
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('refresh')
  async refresh(@Req() req: Request) {
    const refreshToken = this.refreshToken(req);
    return this.auth.refresh(refreshToken, this.meta(req));
  }

  @ApiOperation({ summary: 'Cerrar la sesión de comensal' })
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('logout')
  async logout(@Req() req: Request) {
    return this.auth.logout(this.refreshToken(req));
  }

  @ApiOperation({ summary: 'Perfil del comensal autenticado' })
  @UseGuards(CustomerGuard)
  @Get('me')
  me(@CurrentCustomer() customer: JwtCustomer) {
    return this.auth.me(customer.sub);
  }

  @ApiOperation({ summary: 'Pedidos del comensal autenticado' })
  @UseGuards(CustomerGuard)
  @Get('orders')
  orders(@CurrentCustomer() customer: JwtCustomer) {
    return this.auth.orders(customer.sub);
  }

  @ApiOperation({ summary: 'Actualizar datos del comensal' })
  @UseGuards(CustomerGuard)
  @Patch('me')
  update(
    @CurrentCustomer() customer: JwtCustomer,
    @Body() dto: UpdateCustomerDto,
  ) {
    return this.auth.update(customer.sub, dto);
  }

  @ApiOperation({ summary: 'Solicitar recuperación de contraseña' })
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('forgot-password')
  async forgotPassword(
    @Body() dto: ForgotCustomerPasswordDto,
    @Req() req: Request,
  ) {
    await this.verifyTurnstile(dto.turnstileToken, req);
    return this.auth.forgotPassword(dto);
  }

  @ApiOperation({ summary: 'Restablecer contraseña con token' })
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('reset-password')
  resetPassword(@Body() dto: ResetCustomerPasswordDto) {
    return this.auth.resetPassword(dto);
  }

  @ApiOperation({ summary: 'Verificar el correo del comensal' })
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('verify-email')
  verifyEmail(@Body() dto: VerifyCustomerEmailDto) {
    return this.auth.verifyEmail(dto);
  }

  private async verifyTurnstile(token: string | undefined, req: Request) {
    const ok = await this.turnstile.verify(token, req.ip);
    if (!ok) {
      throw new UnauthorizedException(
        'No pudimos verificar que seas una persona. Inténtalo de nuevo.',
      );
    }
  }

  private meta(req: Request): CustomerSessionMeta {
    return {
      ip: req.ip ?? null,
      userAgent: req.get('user-agent') ?? null,
    };
  }

  private refreshToken(req: Request) {
    const cookie = req.cookies?.[REFRESH_COOKIE];
    return typeof cookie === 'string' && cookie.length > 0 ? cookie : undefined;
  }
}
