import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import type { JwtCustomer } from '../auth/customer.types';
import { OptionalCustomerGuard } from '../auth/guards/optional-customer.guard';
import { openSseStream } from '../common/sse';
import { TurnstileService } from '../common/turnstile.service';
import {
  CreatePublicOrderDto,
  TrackPublicOrdersDto,
} from './dto/public-order.dto';
import { PublicOrderService } from './public-order.service';

@ApiTags('public')
@Controller('public/orders')
export class PublicOrderController {
  constructor(
    private readonly orders: PublicOrderService,
    private readonly turnstile: TurnstileService,
  ) {}

  @ApiOperation({ summary: 'Enviar una comanda desde el QR de mesa' })
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseGuards(OptionalCustomerGuard)
  @Post()
  async create(@Body() dto: CreatePublicOrderDto, @Req() req: Request) {
    const ok = await this.turnstile.verify(dto.turnstileToken, req.ip);
    if (!ok) {
      throw new UnauthorizedException(
        'No pudimos verificar que seas una persona. Inténtalo de nuevo.',
      );
    }

    const customer = (req as Request & { user?: JwtCustomer }).user;

    return this.orders.create(dto, customer?.sub ?? null);
  }

  @ApiOperation({ summary: 'Seguimiento de varias comandas públicas' })
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('track')
  track(@Body() dto: TrackPublicOrdersDto) {
    return this.orders.trackMany(dto.tokens);
  }

  @ApiOperation({ summary: 'Seguimiento en tiempo real de una comanda (SSE)' })
  @Get(':token/stream')
  stream(
    @Param('token') token: string,
    @Req() req: Request,
    @Res() res: Response,
  ): void {
    openSseStream(req, res, this.orders.stream(token));
  }

  @ApiOperation({ summary: 'Seguimiento de una comanda pública' })
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get(':token')
  tracking(@Param('token') token: string) {
    return this.orders.tracking(token);
  }

  @ApiOperation({ summary: 'Cancelar una comanda mientras espera confirmación' })
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':token/cancel')
  cancel(@Param('token') token: string) {
    return this.orders.cancel(token);
  }

  @ApiOperation({ summary: 'Generar el link de pago de una comanda pública' })
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':token/payment-link')
  paymentLink(@Param('token') token: string) {
    return this.orders.createPaymentLink(token);
  }
}
