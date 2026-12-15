import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { KitchenItemStatus } from '@prisma/client';
import type { Request, Response } from 'express';
import { EMPTY, filter, map } from 'rxjs';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CurrentBranch } from '../common/decorators/current-branch.decorator';
import { openSseStream } from '../common/sse';
import { JwtUser } from '../auth/auth.service';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { OrdersService } from './orders.service';
import { OrdersEventsService, type OrderEvent } from './orders.events';
import { KitchenService } from '../kitchen/kitchen.service';
import { UpdateKitchenSettingsDto } from '../kitchen/dto/update-kitchen-settings.dto';
import {
  ReleaseKitchenItemDto,
  TransitionKitchenItemDto,
} from '../kitchen/dto/kitchen-item.dto';
import { RequireFeature } from '../features/require-feature.decorator';

@ApiTags('kitchen')
@Controller('kitchen')
@RequireFeature('kitchen')
@UseGuards(JwtAuthGuard, RolesGuard)
export class KitchenController {
  constructor(
    private readonly orders: OrdersService,
    private readonly events: OrdersEventsService,
    private readonly kitchen: KitchenService,
  ) {}

  @ApiOperation({ summary: 'Rondas activas para el tablero de cocina' })
  @Get('rounds')
  rounds(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Query('summary') summary?: string,
  ) {
    if (summary === '1' || summary === 'true') {
      return this.orders.kitchenRoundsSummary(user.organizationId, branchId);
    }

    return this.orders.kitchenRounds(user.organizationId, branchId);
  }

  @ApiOperation({ summary: 'Artículos activos de cocina' })
  @Get('items')
  items(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Query('status') status?: string,
    @Query('stationId') stationId?: string,
    @Query('delivery') delivery?: string,
    @Query('history') history?: string,
  ) {
    let parsedStatus: KitchenItemStatus | undefined;

    if (status) {
      if (
        !Object.values(KitchenItemStatus).includes(
          status as KitchenItemStatus,
        )
      ) {
        throw new BadRequestException('Estado de artículo inválido');
      }

      parsedStatus = status as KitchenItemStatus;
    }

    return this.orders.kitchenItems(user.organizationId, branchId, {
      status: parsedStatus,
      stationId: stationId?.trim() || undefined,
      deliveryOnly: delivery === '1' || delivery === 'true',
      history: history === '1' || history === 'true',
    });
  }

  @ApiOperation({ summary: 'Cambiar el estado de un artículo en cocina' })
  @RequirePermissions('kitchen:transition')
  @Patch('items/:id/status')
  transitionItem(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
    @Body() dto: TransitionKitchenItemDto,
  ) {
    return this.orders.transitionKitchenItem(
      user,
      branchId,
      id,
      dto.status,
      dto.reason,
    );
  }

  @ApiOperation({ summary: 'Entregar un artículo listo' })
  @RequirePermissions('kitchen:deliver')
  @Post('items/:id/deliver')
  deliverItem(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
  ) {
    return this.orders.transitionKitchenItem(
      user,
      branchId,
      id,
      KitchenItemStatus.DELIVERED,
    );
  }

  @ApiOperation({ summary: 'Adelantar un artículo retenido' })
  @RequirePermissions('kitchen:transition')
  @Post('items/:id/release')
  releaseItem(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
    @Body() dto: ReleaseKitchenItemDto,
  ) {
    return this.orders.releaseKitchenItem(user, branchId, id, dto.reason);
  }

  @ApiOperation({ summary: 'Configuración de tiempos y prioridad de cocina' })
  @Get('settings')
  settings(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
  ) {
    return this.kitchen.settings(user.organizationId, branchId);
  }

  @ApiOperation({ summary: 'Actualizar la configuración de cocina (ADMIN)' })
  @RequirePermissions('organization:manage')
  @Patch('settings')
  updateSettings(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Body() dto: UpdateKitchenSettingsDto,
  ) {
    return this.kitchen.updateSettings(user.organizationId, dto, branchId);
  }

  @ApiOperation({ summary: 'Promedio real de preparación y calibración' })
  @Get('prep-stats')
  prepStats(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
  ) {
    return this.kitchen.prepStats(user.organizationId, branchId);
  }

  /**
   * Flujo SSE con los cambios de pedidos.
   *
   * El cliente abre un `EventSource` con credenciales y refresca el tablero
   * cuando llega un evento. Si el navegador no soporta SSE o la conexión se
   * cae, el tablero sigue actualizándose por sondeo periódico.
   *
   * El canal de eventos es único para todo el proceso, así que aquí se filtra
   * por la organización (y la sucursal activa) del usuario autenticado: sin
   * esto, la cocina de un negocio recibiría identificadores de pedidos de otro.
   * Los campos de filtrado no se envían al navegador.
   */
  @ApiOperation({ summary: 'Cambios de pedidos en tiempo real (SSE)' })
  @Get('stream')
  stream(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Req() req: Request,
    @Res() res: Response,
  ): void {
    const source = !user.organizationId
      ? EMPTY
      : this.events.stream.pipe(
          filter(
            (event: OrderEvent) =>
              event.organizationId === user.organizationId &&
              (!branchId || event.branchId === branchId),
          ),
          map(({ organizationId: _org, branchId: _branch, ...event }) => ({
            data: event,
          })),
        );

    openSseStream(req, res, source);
  }
}
