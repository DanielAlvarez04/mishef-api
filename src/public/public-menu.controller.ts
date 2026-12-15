import { Controller, Get, Param, Query, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { openSseStream } from '../common/sse';
import { PublicMenuService } from './public-menu.service';

/**
 * Carta digital pública y contexto de mesa.
 *
 * Solo expone datos publicables: nombre, descripción, precio, imagen,
 * alérgenos y disponibilidad. Nunca costos, recetas, stock ni ventas.
 */
@ApiTags('public')
@Controller('public')
export class PublicMenuController {
  constructor(private readonly menu: PublicMenuService) {}

  @ApiOperation({ summary: 'Menú público del negocio' })
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Get('menu')
  getMenu(
    @Query('host') host?: string,
    @Query('slug') slug?: string,
    @Query('branch') branch?: string,
  ) {
    return this.menu.menu({ host, slug, branch });
  }

  @ApiOperation({ summary: 'Cambios del menú público en tiempo real (SSE)' })
  @Get('menu/stream')
  stream(
    @Req() req: Request,
    @Res() res: Response,
    @Query('host') host?: string,
    @Query('slug') slug?: string,
  ): void {
    openSseStream(req, res, this.menu.stream({ host, slug }));
  }

  @ApiOperation({ summary: 'Detalle pedible de un artículo público' })
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Get('menu/items/:itemId')
  getItem(
    @Param('itemId') itemId: string,
    @Query('host') host?: string,
    @Query('slug') slug?: string,
  ) {
    return this.menu.item({ itemId, host, slug });
  }

  @ApiOperation({ summary: 'Contexto público de una mesa por token QR' })
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('table/:token')
  getTable(@Param('token') token: string) {
    return this.menu.table(token);
  }
}
