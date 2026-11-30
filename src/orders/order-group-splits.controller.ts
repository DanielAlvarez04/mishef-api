import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtUser } from '../auth/auth.service';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { RequireFeature } from '../features/require-feature.decorator';
import { CreateOrderGroupSplitDto } from './dto/order-group-splits.dto';
import { OrderGroupSplitsService } from './order-group-splits.service';

@ApiTags('order-groups')
@Controller('order-groups')
@RequireFeature('pos')
@UseGuards(JwtAuthGuard, RolesGuard)
export class OrderGroupSplitsController {
  constructor(private readonly splits: OrderGroupSplitsService) {}

  @ApiOperation({ summary: 'Partes de un cobro conjunto' })
  @RequirePermissions('payments:register')
  @Get(':id/splits')
  list(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    return this.splits.list(user.organizationId, id);
  }

  @ApiOperation({
    summary: 'Dividir “Todo junto” por cliente o en partes iguales',
  })
  @RequirePermissions('payments:register')
  @Post(':id/splits')
  create(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Body() dto: CreateOrderGroupSplitDto,
  ) {
    return this.splits.create(user, id, dto);
  }

  @ApiOperation({ summary: 'Cancelar la división de un cobro conjunto' })
  @RequirePermissions('payments:register')
  @Delete(':id/splits')
  cancel(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    return this.splits.cancel(user.organizationId, id);
  }
}
