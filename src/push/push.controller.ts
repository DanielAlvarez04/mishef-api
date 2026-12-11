import {
  Body,
  Controller,
  Delete,
  Get,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtUser } from '../auth/auth.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RequireFeature } from '../features/require-feature.decorator';
import {
  PushSubscriptionDto,
  UnsubscribePushDto,
} from './dto/push.dto';
import { PushService } from './push.service';

@ApiTags('push')
@Controller('push')
@RequireFeature('pos')
@UseGuards(JwtAuthGuard)
export class PushController {
  constructor(private readonly push: PushService) {}

  @ApiOperation({ summary: 'Llave pública VAPID para Web Push' })
  @Get('public-key')
  publicKey() {
    return this.push.getPublicKey();
  }

  @ApiOperation({ summary: 'Registrar la suscripción push de este dispositivo' })
  @Post('subscriptions')
  subscribe(
    @CurrentUser() user: JwtUser,
    @Body() dto: PushSubscriptionDto,
    @Req() request: Request,
  ) {
    return this.push.subscribe(user, dto, request.get('user-agent') ?? undefined);
  }

  @ApiOperation({ summary: 'Eliminar la suscripción push de este dispositivo' })
  @Delete('subscriptions')
  unsubscribe(
    @CurrentUser() user: JwtUser,
    @Body() dto: UnsubscribePushDto,
  ) {
    return this.push.unsubscribe(user.sub, dto);
  }

  @ApiOperation({ summary: 'Enviar una notificación push de prueba' })
  @Post('test')
  test(@CurrentUser() user: JwtUser) {
    return this.push.sendTest(user);
  }
}
