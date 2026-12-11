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
import { FinalizeImageDto } from '../uploads/dto/finalize-image.dto';
import { PresignImageDto } from '../uploads/dto/presign-image.dto';
import { DigitalMenuService } from './digital-menu.service';
import {
  SetMenuPublicationDto,
  UpdateDigitalMenuSettingsDto,
} from './dto/digital-menu.dto';

@ApiTags('digital-menu')
@Controller('digital-menu')
@RequireFeature('menu.digital')
@UseGuards(JwtAuthGuard, RolesGuard)
export class DigitalMenuController {
  constructor(private readonly digitalMenu: DigitalMenuService) {}

  @ApiOperation({ summary: 'Configuración, menús y mesas del menú digital' })
  @RequirePermissions('organization:manage')
  @Get()
  overview(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
  ) {
    return this.digitalMenu.overview(user.organizationId!, branchId);
  }

  @ApiOperation({ summary: 'Actualizar la configuración del menú digital' })
  @RequirePermissions('organization:manage')
  @Patch('settings')
  updateSettings(
    @CurrentUser() user: JwtUser,
    @Body() dto: UpdateDigitalMenuSettingsDto,
  ) {
    return this.digitalMenu.updateSettings(user.organizationId!, dto, user.sub);
  }

  @ApiOperation({ summary: 'Firmar la subida del banner de la carta' })
  @RequirePermissions('organization:manage')
  @Post('banner')
  presignBanner(
    @CurrentUser() user: JwtUser,
    @Body() dto: PresignImageDto,
  ) {
    return this.digitalMenu.presignBanner(user.organizationId!, dto);
  }

  @ApiOperation({ summary: 'Optimizar y guardar el banner de la carta' })
  @RequirePermissions('organization:manage')
  @Post('banner/finalize')
  finalizeBanner(
    @CurrentUser() user: JwtUser,
    @Body() dto: FinalizeImageDto,
  ) {
    return this.digitalMenu.finalizeBanner(
      user.organizationId!,
      dto.key,
      user.sub,
    );
  }

  @ApiOperation({ summary: 'Quitar el banner de la carta' })
  @RequirePermissions('organization:manage')
  @Delete('banner')
  removeBanner(@CurrentUser() user: JwtUser) {
    return this.digitalMenu.removeBanner(user.organizationId!, user.sub);
  }

  @ApiOperation({ summary: 'Elegir el menú de la carta pública' })
  @RequirePermissions('organization:manage')
  @Patch('menus/:id')
  setMenuPublication(
    @CurrentUser() user: JwtUser,
    @Param('id') id: string,
    @Body() dto: SetMenuPublicationDto,
  ) {
    return this.digitalMenu.setMenuPublication(
      user.organizationId!,
      id,
      dto,
      user.sub,
    );
  }

  @ApiOperation({ summary: 'Generar el QR estable de una mesa' })
  @RequirePermissions('organization:manage')
  @Post('tables/:id/qr')
  ensureTableQr(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
  ) {
    return this.digitalMenu.ensureTableQr(
      user.organizationId!,
      branchId,
      id,
      false,
      user.sub,
    );
  }

  @ApiOperation({ summary: 'Rotar el QR de una mesa (invalida el anterior)' })
  @RequirePermissions('organization:manage')
  @Post('tables/:id/qr/rotate')
  rotateTableQr(
    @CurrentUser() user: JwtUser,
    @CurrentBranch() branchId: string | null,
    @Param('id') id: string,
  ) {
    return this.digitalMenu.ensureTableQr(
      user.organizationId!,
      branchId,
      id,
      true,
      user.sub,
    );
  }
}
