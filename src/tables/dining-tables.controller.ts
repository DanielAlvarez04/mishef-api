import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtUser } from '../auth/auth.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentBranch } from '../common/decorators/current-branch.decorator';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { RequireFeature } from '../features/require-feature.decorator';
import {
  CreateDiningTableDto,
  UpdateDiningTableDto,
} from './dto/dining-table.dto';
import {
  CreateDiningZoneDto,
  CreateTableReservationDto,
  ReorderDiningZonesDto,
  UpdateDiningLayoutDto,
  UpdateDiningZoneDto,
  UpdateOnboardingSalonDto,
} from './dto/dining-zone.dto';
import { DiningTablesService } from './dining-tables.service';

@ApiTags('tables')
@Controller('tables')
@RequireFeature('pos')
@UseGuards(JwtAuthGuard, RolesGuard)
export class DiningTablesController {
  constructor(private readonly tables: DiningTablesService) {}

  @ApiOperation({ summary: 'Mesas de la sucursal con sus cuentas abiertas' })
  @RequirePermissions('orders:draft')
  @Get()
  list(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
  ) {
    return this.tables.list(user.organizationId, branchId);
  }

  @ApiOperation({ summary: 'Zonas del salón de la sucursal' })
  @RequirePermissions('orders:draft')
  @Get('zones')
  listZones(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
  ) {
    return this.tables.listZones(user.organizationId, branchId);
  }

  @ApiOperation({ summary: 'Crear una zona del salón' })
  @RequirePermissions('organization:manage')
  @Post('zones')
  createZone(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Body() dto: CreateDiningZoneDto,
  ) {
    return this.tables.createZone(user.organizationId, branchId, dto);
  }

  @ApiOperation({ summary: 'Reordenar las zonas del salón' })
  @RequirePermissions('organization:manage')
  @Patch('zones/reorder')
  reorderZones(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Body() dto: ReorderDiningZonesDto,
  ) {
    return this.tables.reorderZones(user.organizationId, branchId, dto);
  }

  @ApiOperation({ summary: 'Editar una zona del salón' })
  @RequirePermissions('organization:manage')
  @Patch('zones/:id')
  updateZone(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
    @Body() dto: UpdateDiningZoneDto,
  ) {
    return this.tables.updateZone(user.organizationId, branchId, id, dto);
  }

  @ApiOperation({ summary: 'Eliminar una zona sin mesas' })
  @RequirePermissions('organization:manage')
  @Delete('zones/:id')
  removeZone(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
  ) {
    return this.tables.removeZone(user.organizationId, branchId, id);
  }

  @ApiOperation({ summary: 'Guardar la posición de las mesas en el salón' })
  @RequirePermissions('organization:manage')
  @Patch('layout')
  saveLayout(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Body() dto: UpdateDiningLayoutDto,
  ) {
    return this.tables.saveLayout(user.organizationId, branchId, dto);
  }

  @ApiOperation({ summary: 'Sincronizar el salón del onboarding' })
  @RequirePermissions('organization:manage')
  @Post('onboarding')
  syncOnboarding(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Body() dto: UpdateOnboardingSalonDto,
  ) {
    return this.tables.syncOnboardingSalon(
      user.organizationId,
      branchId,
      dto,
    );
  }

  @ApiOperation({ summary: 'Crear una mesa' })
  @RequirePermissions('organization:manage')
  @Post()
  create(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Body() dto: CreateDiningTableDto,
  ) {
    return this.tables.create(user.organizationId, branchId, dto);
  }

  @ApiOperation({ summary: 'Reservar una mesa' })
  @RequirePermissions('organization:manage')
  @Post(':id/reservations')
  createReservation(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
    @Body() dto: CreateTableReservationDto,
  ) {
    return this.tables.createReservation(
      user.organizationId,
      branchId,
      id,
      dto,
    );
  }

  @ApiOperation({ summary: 'Cancelar una reserva' })
  @RequirePermissions('organization:manage')
  @Delete('reservations/:id')
  cancelReservation(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
  ) {
    return this.tables.cancelReservation(user.organizationId, branchId, id);
  }

  @ApiOperation({ summary: 'Editar una mesa' })
  @RequirePermissions('organization:manage')
  @Patch(':id')
  update(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
    @Body() dto: UpdateDiningTableDto,
  ) {
    return this.tables.update(user.organizationId, branchId, id, dto);
  }

  @ApiOperation({ summary: 'Eliminar una mesa sin cuentas asociadas' })
  @RequirePermissions('organization:manage')
  @Delete(':id')
  remove(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
  ) {
    return this.tables.remove(user.organizationId, branchId, id);
  }
}
