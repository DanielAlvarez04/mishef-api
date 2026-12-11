import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtUser } from '../auth/auth.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { RequireFeature } from '../features/require-feature.decorator';
import { CustomersService } from './customers.service';
import { UpdateCustomerDto } from './dto/update-customer.dto';

@ApiTags('customers')
@Controller('customers')
@RequireFeature('customers')
@UseGuards(JwtAuthGuard, RolesGuard)
export class CustomersController {
  constructor(private readonly customers: CustomersService) {}

  @ApiOperation({ summary: 'Clientes del negocio' })
  @RequirePermissions('customers:read')
  @Get()
  list(
    @CurrentUser() user: JwtUser,
    @Query('query') query?: string,
  ) {
    return this.customers.list(user.organizationId!, query);
  }

  @ApiOperation({ summary: 'Resumen de clientes' })
  @RequirePermissions('customers:read')
  @Get('stats')
  stats(@CurrentUser() user: JwtUser) {
    return this.customers.stats(user.organizationId!);
  }

  @ApiOperation({ summary: 'Detalle de un cliente' })
  @RequirePermissions('customers:read')
  @Get(':id')
  get(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    return this.customers.get(user.organizationId!, id);
  }

  @ApiOperation({ summary: 'Actualizar un cliente' })
  @RequirePermissions('customers:manage')
  @Patch(':id')
  update(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Body() dto: UpdateCustomerDto,
  ) {
    return this.customers.update(user.organizationId!, id, dto);
  }

  @ApiOperation({ summary: 'Anonimizar un cliente (derecho de cancelación)' })
  @RequirePermissions('customers:manage')
  @Post(':id/anonymize')
  @HttpCode(HttpStatus.OK)
  anonymize(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    return this.customers.anonymize(user.organizationId!, id, user.sub);
  }
}
