import {
  BadRequestException,
  Body,
  Controller,
  Delete,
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
import { OrderStatus } from '@prisma/client';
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
import { PendingOrdersService } from './pending-orders.service';
import { RequireFeature } from '../features/require-feature.decorator';
import {
  AttachOrderCustomerDto,
  CancelOrderDto,
  CreateOrderDto,
  MergeOrdersDto,
  OrderGuestDto,
  SendRoundDto,
  SetPartySizeDto,
  TransitionRoundDto,
  UpdateOrderTablesDto,
} from './dto/orders.dto';

@ApiTags('orders')
@Controller('orders')
@RequireFeature('pos')
@UseGuards(JwtAuthGuard, RolesGuard)
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly events: OrdersEventsService,
    private readonly pendingOrders: PendingOrdersService,
  ) {}

  /**
   * Avisos de pedidos listos para el mesero.
   *
   * Reutiliza el mismo canal SSE de la cocina, pero solo emite los cambios que
   * le importan al POS (rondas o artículos listos) y filtra por organización y
   * sucursal. El cliente decide si el aviso es suyo comparando `userId` o los
   * identificadores de las rondas que envió desde ese dispositivo.
   */
  @ApiOperation({ summary: 'Avisos de pedidos listos en tiempo real (SSE)' })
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
              (!branchId || !event.branchId || event.branchId === branchId) &&
              event.type === 'ROUND_UPDATED' &&
              event.notifyReady === true,
          ),
          map(({ organizationId: _org, branchId: _branch, ...event }) => ({
            data: event,
          })),
        );

    openSseStream(req, res, source);
  }

  @ApiOperation({ summary: 'Listar cuentas (pedidos) de la organización' })
  @Get()
  list(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.orders.list(
      user.organizationId,
      {
        status: parseStatus(status),
        limit: parseInteger(limit, 50),
        offset: parseInteger(offset, 0),
      },
      branchId,
    );
  }

  @ApiOperation({ summary: 'Abrir una cuenta (borrador)' })
  @RequirePermissions('orders:draft')
  @Post()
  create(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Body() dto: CreateOrderDto,
  ) {
    return this.orders.create(user.organizationId, user.sub, dto, branchId);
  }

  @ApiOperation({ summary: 'Cuentas cerradas recientes pendientes de propina' })
  @Get('pending-tips')
  pendingTips(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
  ) {
    return this.orders.pendingTips(user.organizationId, branchId);
  }

  @ApiOperation({ summary: 'Comandas del QR pendientes de confirmar' })
  @RequirePermissions('orders:draft')
  @Get('pending-confirmations')
  pendingConfirmations(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
  ) {
    return this.pendingOrders.list(user.organizationId!, branchId);
  }

  @ApiOperation({ summary: 'Transferencias pendientes de verificar' })
  @RequirePermissions('payments:confirm')
  @Get('pending-transfers')
  pendingTransfers(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
  ) {
    return this.pendingOrders.pendingTransfers(user.organizationId!, branchId);
  }

  @ApiOperation({ summary: 'Rechazar un pedido con transferencia pendiente' })
  @RequirePermissions('payments:confirm')
  @Post(':id/rounds/:roundId/reject-transfer')
  rejectTransfer(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Param('roundId') roundId: string,
    @Body() body: { reason?: string },
  ) {
    return this.pendingOrders.rejectTransfer(
      user.organizationId!,
      user.sub,
      id,
      roundId,
      body.reason ?? '',
    );
  }

  @ApiOperation({ summary: 'Confirmar una comanda del QR y enviarla a cocina' })
  @RequirePermissions('orders:send')
  @Post(':id/rounds/:roundId/confirm')
  confirmPendingRound(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Param('roundId') roundId: string,
  ) {
    return this.pendingOrders.confirm(
      user.organizationId!,
      user.sub,
      id,
      roundId,
    );
  }

  @ApiOperation({ summary: 'Rechazar una comanda del QR' })
  @RequirePermissions('orders:send')
  @Post(':id/rounds/:roundId/reject')
  rejectPendingRound(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Param('roundId') roundId: string,
    @Body() body: { reason?: string },
  ) {
    return this.pendingOrders.reject(
      user.organizationId!,
      user.sub,
      id,
      roundId,
      body.reason ?? '',
    );
  }

  @ApiOperation({ summary: 'Detalle de una cuenta con rondas e historial' })
  @Get(':id')
  get(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    return this.orders.get(user.organizationId, id);
  }

  @ApiOperation({ summary: 'Vincular la cuenta a un cliente del negocio' })
  @RequirePermissions('orders:draft', 'customers:read')
  @Patch(':id/customer')
  attachCustomer(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Body() dto: AttachOrderCustomerDto,
  ) {
    return this.orders.attachCustomer(user.organizationId, user.sub, id, dto);
  }

  @ApiOperation({ summary: 'Detalle ligero de la comanda' })
  @Get(':id/comanda')
  comanda(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    return this.orders.comandaDetail(user.organizationId, id);
  }

  @ApiOperation({ summary: 'Resumen ligero para el diálogo de cobro' })
  @Get(':id/charge-summary')
  chargeSummary(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    return this.orders.chargeSummary(user.organizationId, id);
  }

  @ApiOperation({ summary: 'Enviar una ronda (comanda) a cocina' })
  @RequirePermissions('orders:send')
  @Post(':id/rounds')
  sendRound(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Body() dto: SendRoundDto,
  ) {
    return this.orders.sendRound(user.organizationId, user.sub, id, dto);
  }

  @ApiOperation({
    summary: 'Liberar a cocina una ronda de mostrador ya pagada',
  })
  @RequirePermissions('payments:confirm')
  @Post(':id/rounds/:roundId/release')
  releasePaymentRound(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Param('roundId') roundId: string,
  ) {
    return this.orders.releasePaymentRound(user, id, roundId);
  }

  @ApiOperation({
    summary: 'Cambiar o juntar mesas libres de una cuenta',
  })
  @RequirePermissions('orders:draft')
  @Patch(':id/tables')
  setTables(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Body() dto: UpdateOrderTablesDto,
  ) {
    return this.orders.setOrderTables(user, id, dto.tableIds);
  }

  @ApiOperation({ summary: 'Juntar dos cuentas abiertas de mesa' })
  @RequirePermissions('orders:draft')
  @Post(':id/merge')
  merge(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Body() dto: MergeOrdersDto,
  ) {
    return this.orders.mergeOrders(user, id, dto.sourceOrderId);
  }

  @ApiOperation({ summary: 'Deshacer la última unión de cuentas de mesa' })
  @RequirePermissions('orders:draft')
  @Post(':id/unmerge')
  unmerge(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    return this.orders.unmergeOrders(user, id);
  }

  @ApiOperation({
    summary: 'Cambiar el estado de una ronda (inicia consumo de inventario)',
  })
  @RequirePermissions('kitchen:transition')
  @Patch(':id/rounds/:roundId/status')
  transition(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Param('roundId') roundId: string,
    @Body() dto: TransitionRoundDto,
  ) {
    return this.orders.transitionRound(
      user.organizationId,
      user.sub,
      id,
      roundId,
      dto,
    );
  }

  @ApiOperation({ summary: 'Priorizar una ronda en cocina' })
  @RequirePermissions('orders:send')
  @Post(':id/rounds/:roundId/prioritize')
  prioritize(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Param('roundId') roundId: string,
  ) {
    return this.orders.prioritizeRound(user, id, roundId);
  }

  @ApiOperation({ summary: 'Marcar una ronda recogida desde el POS' })
  @RequirePermissions('orders:send')
  @Post(':id/rounds/:roundId/pickup')
  pickupRound(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Param('roundId') roundId: string,
  ) {
    return this.orders.pickupRoundFromPos(user, id, roundId);
  }

  @ApiOperation({ summary: 'Entregar una ronda desde el POS' })
  @RequirePermissions('orders:send')
  @Post(':id/rounds/:roundId/deliver')
  deliverRound(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Param('roundId') roundId: string,
  ) {
    return this.orders.deliverRoundFromPos(user, id, roundId);
  }

  @ApiOperation({ summary: 'Cancelar una ronda desde el POS' })
  @RequirePermissions('orders:send')
  @Post(':id/rounds/:roundId/cancel-round')
  cancelRound(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Param('roundId') roundId: string,
  ) {
    return this.orders.cancelRoundFromPos(user, id, roundId);
  }

  @ApiOperation({ summary: 'Ajustar el número de comensales' })
  @RequirePermissions('orders:draft')
  @Patch(':id/party-size')
  setPartySize(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Body() dto: SetPartySizeDto,
  ) {
    return this.orders.setPartySize(user.organizationId, id, dto.partySize);
  }

  @ApiOperation({ summary: 'Añadir una persona a la cuenta' })
  @RequirePermissions('orders:draft')
  @Post(':id/guests')
  addGuest(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Body() dto: OrderGuestDto,
  ) {
    return this.orders.addGuest(user.organizationId, id, dto);
  }

  @ApiOperation({ summary: 'Editar una persona de la cuenta' })
  @RequirePermissions('orders:draft')
  @Patch(':id/guests/:guestId')
  renameGuest(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Param('guestId') guestId: string,
    @Body() dto: OrderGuestDto,
  ) {
    return this.orders.renameGuest(user.organizationId, id, guestId, dto);
  }

  @ApiOperation({ summary: 'Quitar una persona de la cuenta' })
  @RequirePermissions('orders:draft')
  @Delete(':id/guests/:guestId')
  removeGuest(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Param('guestId') guestId: string,
  ) {
    return this.orders.removeGuest(user.organizationId, id, guestId);
  }

  @ApiOperation({ summary: 'Cancelar una cuenta abierta' })
  @RequirePermissions('orders:draft')
  @Patch(':id/cancel')
  cancel(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Body() dto: CancelOrderDto,
  ) {
    return this.orders.cancelOrder(user.organizationId, user.sub, id, dto);
  }
}

function parseStatus(value?: string): OrderStatus | undefined {
  if (!value) {
    return undefined;
  }

  if (!Object.values(OrderStatus).includes(value as OrderStatus)) {
    throw new BadRequestException('Estado de pedido inválido');
  }

  return value as OrderStatus;
}

function parseInteger(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }

  const parsed = Number(value);

  if (!Number.isInteger(parsed)) {
    throw new BadRequestException('Se esperaba un número entero');
  }

  return parsed;
}
