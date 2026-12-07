import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { JwtUser } from '../auth/auth.service';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentBranch } from '../common/decorators/current-branch.decorator';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import {
  ApproveFinanceReceiptDto,
  CreateFinanceAccountDto,
  CreateFinanceCategoryDto,
  CreateFinanceEntryDto,
  CreateFinanceReceiptDto,
  CreateFinanceTransferDto,
  ListFinanceEntriesQueryDto,
  PresignFinanceReceiptDto,
  UpdateFinanceAccountDto,
  UpdateFinanceAiConfigDto,
  UpdateFinanceCategoryDto,
  UpdateFinanceEntryDto,
} from './dto/finance.dto';
import { FinanceReceiptService } from './finance-receipt.service';
import { FinanceService } from './finance.service';

@ApiTags('finance')
@Controller('finance')
@UseGuards(JwtAuthGuard, RolesGuard)
export class FinanceController {
  constructor(
    private readonly finance: FinanceService,
    private readonly receipts: FinanceReceiptService,
  ) {}

  @ApiOperation({ summary: 'Cuentas de caja y banco' })
  @RequirePermissions('finance:read')
  @Get('accounts')
  accounts(@CurrentUser() user: JwtUser, @CurrentBranch() branchId: string | null) {
    return this.finance.listAccounts({ organizationId: organizationId(user), branchId });
  }

  @ApiOperation({ summary: 'Crear una cuenta de caja o banco' })
  @RequirePermissions('finance:manage')
  @Post('accounts')
  createAccount(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Body() dto: CreateFinanceAccountDto,
  ) {
    return this.finance.createAccount(
      { organizationId: organizationId(user), branchId },
      dto,
    );
  }

  @ApiOperation({ summary: 'Editar una cuenta' })
  @RequirePermissions('finance:manage')
  @Patch('accounts/:id')
  updateAccount(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
    @Body() dto: UpdateFinanceAccountDto,
  ) {
    return this.finance.updateAccount(
      { organizationId: organizationId(user), branchId },
      id,
      dto,
    );
  }

  @ApiOperation({ summary: 'Categorías de gasto e ingreso' })
  @RequirePermissions('finance:read')
  @Get('categories')
  categories(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
  ) {
    return this.finance.listCategories({
      organizationId: organizationId(user),
      branchId,
    });
  }

  @ApiOperation({ summary: 'Crear una categoría' })
  @RequirePermissions('finance:manage')
  @Post('categories')
  createCategory(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Body() dto: CreateFinanceCategoryDto,
  ) {
    return this.finance.createCategory(
      { organizationId: organizationId(user), branchId },
      dto,
    );
  }

  @ApiOperation({ summary: 'Editar una categoría' })
  @RequirePermissions('finance:manage')
  @Patch('categories/:id')
  updateCategory(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
    @Body() dto: UpdateFinanceCategoryDto,
  ) {
    return this.finance.updateCategory(
      { organizationId: organizationId(user), branchId },
      id,
      dto,
    );
  }

  @ApiOperation({ summary: 'Configuración de IA de tickets' })
  @RequirePermissions('finance:config')
  @Get('ai-config')
  aiConfig(@CurrentUser() user: JwtUser) {
    return this.finance.getAiConfig(organizationId(user));
  }

  @ApiOperation({ summary: 'Guardar configuración de IA de tickets' })
  @RequirePermissions('finance:config')
  @Patch('ai-config')
  updateAiConfig(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Body() dto: UpdateFinanceAiConfigDto,
  ) {
    return this.finance.updateAiConfig(
      { organizationId: organizationId(user), branchId },
      user.sub,
      dto,
    );
  }

  @ApiOperation({ summary: 'Gastos, otros ingresos y movimientos' })
  @RequirePermissions('finance:read')
  @Get('entries')
  entries(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Query() query: ListFinanceEntriesQueryDto,
  ) {
    return this.finance.listEntries(
      { organizationId: organizationId(user), branchId },
      query,
    );
  }

  @ApiOperation({ summary: 'Registrar un gasto u otro ingreso' })
  @RequirePermissions('finance:manage')
  @Post('entries')
  createEntry(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Body() dto: CreateFinanceEntryDto,
  ) {
    return this.finance.createEntry(
      { organizationId: organizationId(user), branchId },
      user.sub,
      dto,
    );
  }

  @ApiOperation({ summary: 'Editar un gasto o ingreso' })
  @RequirePermissions('finance:manage')
  @Patch('entries/:id')
  updateEntry(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
    @Body() dto: UpdateFinanceEntryDto,
  ) {
    return this.finance.updateEntry(
      { organizationId: organizationId(user), branchId },
      user.sub,
      id,
      dto,
    );
  }

  @ApiOperation({ summary: 'Confirmar un movimiento' })
  @RequirePermissions('finance:approve')
  @Post('entries/:id/confirm')
  confirmEntry(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
  ) {
    return this.finance.confirmEntry(
      { organizationId: organizationId(user), branchId },
      user.sub,
      id,
    );
  }

  @ApiOperation({ summary: 'Anular un movimiento' })
  @RequirePermissions('finance:approve')
  @Post('entries/:id/void')
  voidEntry(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
  ) {
    return this.finance.voidEntry(
      { organizationId: organizationId(user), branchId },
      user.sub,
      id,
    );
  }

  @ApiOperation({ summary: 'Transferencia entre caja y banco' })
  @RequirePermissions('finance:manage')
  @Post('transfers')
  createTransfer(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Body() dto: CreateFinanceTransferDto,
  ) {
    return this.finance.createTransfer(
      { organizationId: organizationId(user), branchId },
      user.sub,
      dto,
    );
  }

  @ApiOperation({ summary: 'Resumen de utilidad, caja e IVA' })
  @RequirePermissions('finance:read')
  @Get('summary')
  summary(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.finance.summary(
      { organizationId: organizationId(user), branchId },
      from,
      to,
    );
  }

  @ApiOperation({ summary: 'Estado de resultados' })
  @RequirePermissions('finance:reports')
  @Get('reports/pnl')
  pnl(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.finance.pnl(
      { organizationId: organizationId(user), branchId },
      from,
      to,
    );
  }

  @ApiOperation({ summary: 'Flujo de caja' })
  @RequirePermissions('finance:read')
  @Get('reports/cash-flow')
  cashFlow(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.finance.cashFlow(
      { organizationId: organizationId(user), branchId },
      from,
      to,
    );
  }

  @ApiOperation({ summary: 'Resumen de IVA' })
  @RequirePermissions('finance:reports')
  @Get('reports/iva')
  iva(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.finance.iva(
      { organizationId: organizationId(user), branchId },
      from,
      to,
    );
  }

  @ApiOperation({ summary: 'Gasto por proveedor' })
  @RequirePermissions('finance:reports')
  @Get('reports/suppliers')
  suppliers(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.finance.supplierSpend(
      { organizationId: organizationId(user), branchId },
      from,
      to,
    );
  }

  @ApiOperation({ summary: 'Firmar la subida de un ticket de gasto' })
  @RequirePermissions('finance:receipts')
  @Post('receipts/presign')
  presign(
    @CurrentUser() user: JwtUser,
    @Body() dto: PresignFinanceReceiptDto,
  ) {
    return this.receipts.presignForOrganization(organizationId(user), dto);
  }

  @ApiOperation({ summary: 'Tickets de gasto recientes' })
  @RequirePermissions('finance:receipts')
  @Get('receipts')
  listReceipts(@CurrentUser() user: JwtUser) {
    return this.receipts.listReceipts(organizationId(user));
  }

  @ApiOperation({ summary: 'Registrar un ticket de gasto' })
  @RequirePermissions('finance:receipts')
  @Post('receipts')
  createReceipt(
    @CurrentUser() user: JwtUser,
    @Body() dto: CreateFinanceReceiptDto,
  ) {
    return this.receipts.createReceipt(organizationId(user), user.sub, dto);
  }

  @ApiOperation({ summary: 'Leer un ticket de gasto con IA' })
  @RequirePermissions('finance:receipts')
  @Get('receipts/:id')
  getReceipt(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    return this.receipts.getReceipt(organizationId(user), id);
  }

  @ApiOperation({ summary: 'Extraer los datos de un ticket de gasto' })
  @RequirePermissions('finance:receipts')
  @Post('receipts/:id/extract')
  extractReceipt(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    return this.receipts.extract(organizationId(user), user.sub, id);
  }

  @ApiOperation({ summary: 'Aprobar un ticket y crear el gasto' })
  @RequirePermissions('finance:approve')
  @Post('receipts/:id/approve')
  approveReceipt(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
    @Body() dto: ApproveFinanceReceiptDto,
  ) {
    return this.receipts.approve(
      organizationId(user),
      branchId,
      user.sub,
      id,
      dto,
    );
  }
}

function organizationId(user: JwtUser): string {
  if (!user.organizationId) {
    throw new BadRequestException('La sesión no tiene organización');
  }

  return user.organizationId;
}
