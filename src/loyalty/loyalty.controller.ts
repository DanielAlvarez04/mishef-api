import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentCustomer } from '../auth/decorators/current-customer.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtUser } from '../auth/auth.service';
import type { JwtCustomer } from '../auth/customer.types';
import { CustomerGuard } from '../auth/guards/customer.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { RequireFeature } from '../features/require-feature.decorator';
import {
  AdjustLoyaltyDto,
  RedeemLoyaltyDto,
  UpdateLoyaltyProgramDto,
} from './dto/loyalty.dto';
import { LoyaltyService } from './loyalty.service';

@ApiTags('loyalty')
@Controller('loyalty')
@RequireFeature('loyalty')
@UseGuards(JwtAuthGuard, RolesGuard)
export class LoyaltyController {
  constructor(private readonly loyalty: LoyaltyService) {}

  @ApiOperation({ summary: 'Configuración del programa de fidelización' })
  @RequirePermissions('loyalty:read')
  @Get('program')
  program(@CurrentUser() user: JwtUser) {
    return this.loyalty.getProgram(user.organizationId!);
  }

  @ApiOperation({ summary: 'Actualizar el programa de fidelización' })
  @RequirePermissions('loyalty:manage')
  @Patch('program')
  updateProgram(
    @CurrentUser() user: JwtUser,
    @Body() dto: UpdateLoyaltyProgramDto,
  ) {
    return this.loyalty.updateProgram(user.organizationId!, dto, user.sub);
  }

  @ApiOperation({ summary: 'Métricas del cashback' })
  @RequirePermissions('loyalty:read')
  @Get('stats')
  stats(@CurrentUser() user: JwtUser) {
    return this.loyalty.stats(user.organizationId!);
  }

  @ApiOperation({ summary: 'Buscar cliente por código, correo o teléfono' })
  @RequirePermissions('loyalty:read')
  @Get('lookup')
  lookup(@CurrentUser() user: JwtUser, @Query('query') query?: string) {
    return this.loyalty.lookup(user.organizationId!, query ?? '');
  }

  @ApiOperation({ summary: 'Ajustar manualmente el saldo de un cliente' })
  @RequirePermissions('loyalty:adjust')
  @Post('customers/:id/adjust')
  adjust(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Body() dto: AdjustLoyaltyDto,
  ) {
    return this.loyalty.adjust(user.organizationId!, user.sub, id, dto);
  }

  @ApiOperation({ summary: 'Canjear cashback en una cuenta' })
  @RequirePermissions('loyalty:redeem')
  @Post('orders/:orderId/redeem')
  redeem(
    @CurrentUser() user: JwtUser,
    @Param('orderId') orderId: string,
    @Body() dto: RedeemLoyaltyDto,
  ) {
    return this.loyalty.redeem(
      user.organizationId!,
      user.sub,
      orderId,
      dto,
    );
  }

  @ApiOperation({ summary: 'Anular el canje de cashback de una cuenta' })
  @RequirePermissions('loyalty:redeem')
  @Delete('orders/:orderId/redeem')
  undoRedeem(
    @CurrentUser() user: JwtUser,
    @Param('orderId') orderId: string,
  ) {
    return this.loyalty.undoRedemption(
      user.organizationId!,
      user.sub,
      orderId,
    );
  }
}

@ApiTags('public')
@Controller('public')
export class PublicLoyaltyController {
  constructor(private readonly loyalty: LoyaltyService) {}

  @ApiOperation({ summary: 'Saldo y tarjeta del comensal autenticado' })
  @UseGuards(CustomerGuard)
  @Get('customer/loyalty')
  customer(@CurrentCustomer() customer: JwtCustomer) {
    return this.loyalty.customerLoyalty(
      customer.organizationId,
      customer.sub,
    );
  }

  @ApiOperation({ summary: 'Tarjeta pública por token' })
  @Get('card/:token')
  card(@Param('token') token: string) {
    return this.loyalty.cardByToken(token);
  }
}
