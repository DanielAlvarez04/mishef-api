import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CurrentBranch } from '../common/decorators/current-branch.decorator';
import { JwtUser } from '../auth/auth.service';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { RequireFeature } from '../features/require-feature.decorator';
import { OrderGroupsService } from './order-groups.service';
import {
  AddOrderGroupTablesDto,
  JoinOrderGroupDto,
} from './dto/order-groups.dto';

@ApiTags('order-groups')
@Controller('order-groups')
@RequireFeature('pos')
@UseGuards(JwtAuthGuard, RolesGuard)
export class OrderGroupsController {
  constructor(private readonly groups: OrderGroupsService) {}

  @ApiOperation({ summary: 'Juntar mesas en un grupo operativo' })
  @RequirePermissions('orders:draft')
  @Post('join')
  join(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Body() dto: JoinOrderGroupDto,
  ) {
    return this.groups.join(
      user,
      branchId,
      dto.tableIds,
      dto.orderId,
    );
  }

  @ApiOperation({ summary: 'Grupos de mesas abiertos' })
  @RequirePermissions('orders:draft')
  @Get()
  list(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Query('status') status?: string,
  ) {
    if (status === 'OPEN' || status === undefined) {
      return this.groups.listOpen(user, branchId);
    }

    return [];
  }

  @ApiOperation({ summary: 'Detalle de un grupo de mesas' })
  @RequirePermissions('orders:draft')
  @Get(':id')
  get(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    return this.groups.get(user, id);
  }

  @ApiOperation({ summary: 'Resumen de cobro del grupo' })
  @RequirePermissions('orders:draft')
  @Get(':id/charge-summary')
  chargeSummary(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    return this.groups.chargeSummary(user, id);
  }

  @ApiOperation({ summary: 'Agregar mesas a un grupo' })
  @RequirePermissions('orders:draft')
  @Post(':id/tables')
  addTables(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
    @Body() dto: AddOrderGroupTablesDto,
  ) {
    return this.groups.addTables(user, id, branchId, dto.tableIds);
  }

  @ApiOperation({ summary: 'Quitar una mesa del grupo' })
  @RequirePermissions('orders:draft')
  @Delete(':id/tables/:tableId')
  removeTable(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Param('tableId') tableId: string,
  ) {
    return this.groups.removeTable(user, id, tableId);
  }
}
