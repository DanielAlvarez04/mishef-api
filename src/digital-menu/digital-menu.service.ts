import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'node:crypto';

import { menuIsAvailableNow } from '../catalog/menus.service';
import { PrismaService } from '../prisma/prisma.service';
import { PublicMenuEventsService } from '../public/public-events.service';
import { StorageService } from '../storage/storage.service';
import { PresignImageDto } from '../uploads/dto/presign-image.dto';
import { imageAssetObjectKeys, imageFallbackUrl } from '../uploads/image-assets';
import { storeOptimizedImage } from '../uploads/image-storage';
import {
  IMAGE_CONTENT_TYPES,
  UPLOAD_URL_EXPIRES_IN,
  buildTempObjectKey,
  deleteR2Object,
  getR2Object,
  isTempObjectKey,
  maxUploadBytes,
  presignPutUrl,
} from '../uploads/r2';
import {
  SetMenuPublicationDto,
  UpdateDigitalMenuSettingsDto,
} from './dto/digital-menu.dto';

@Injectable()
export class DigitalMenuService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly publicEvents: PublicMenuEventsService,
  ) {}

  async overview(organizationId: string, branchId: string | null) {
    const [settings, menus, tables] = await Promise.all([
      this.getSettings(organizationId),
      this.listMenus(organizationId),
      this.listTables(organizationId, branchId),
    ]);

    return { settings, menus, tables };
  }

  async getSettings(organizationId: string) {
    const row = await this.prisma.digitalMenuSettings.findUnique({
      where: { organizationId },
    });

    return {
      enabled: row?.enabled ?? true,
      orderingEnabled: row?.orderingEnabled ?? false,
      tableOrderingEnabled: row?.tableOrderingEnabled ?? false,
      pickupEnabled: row?.pickupEnabled ?? false,
      deliveryEnabled: row?.deliveryEnabled ?? false,
      deliveryFee: (row?.deliveryFeeCents ?? 0) / 100,
      minOrder: (row?.minOrderCents ?? 0) / 100,
      pickupInstructions: row?.pickupInstructions ?? null,
      deliveryInstructions: row?.deliveryInstructions ?? null,
      registrationEnabled: row?.registrationEnabled ?? false,
      guestCheckout: row?.guestCheckout ?? true,
      welcomeMessage: row?.welcomeMessage ?? null,
      footerMessage: row?.footerMessage ?? null,
      showAddress: row?.showAddress ?? true,
      bannerUrl: row?.bannerUrl ?? null,
    };
  }

  async updateSettings(
    organizationId: string,
    dto: UpdateDigitalMenuSettingsDto,
    userId: string,
  ) {
    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const current = await this.prisma.digitalMenuSettings.findUnique({
      where: { organizationId },
    });

    const data: Record<string, unknown> = {};

    for (const key of [
      'enabled',
      'orderingEnabled',
      'tableOrderingEnabled',
      'pickupEnabled',
      'deliveryEnabled',
      'registrationEnabled',
      'guestCheckout',
      'showAddress',
    ] as const) {
      if (dto[key] !== undefined && dto[key] !== current?.[key]) {
        data[key] = dto[key];
      }
    }

    for (const key of [
      'pickupInstructions',
      'deliveryInstructions',
    ] as const) {
      if (dto[key] !== undefined) {
        const next = dto[key]?.trim() || null;
        if (next !== (current?.[key] ?? null)) data[key] = next;
      }
    }

    for (const [key, column] of [
      ['deliveryFee', 'deliveryFeeCents'],
      ['minOrder', 'minOrderCents'],
    ] as const) {
      if (dto[key] !== undefined) {
        const next = Math.round(dto[key] * 100);
        if (next !== (current?.[column] ?? 0)) data[column] = next;
      }
    }

    for (const key of ['welcomeMessage', 'footerMessage'] as const) {
      if (dto[key] !== undefined) {
        const next = dto[key]?.trim() || null;
        if (next !== (current?.[key] ?? null)) data[key] = next;
      }
    }

    if (Object.keys(data).length === 0 && current) {
      return this.getSettings(organizationId);
    }

    const saved = await this.prisma.digitalMenuSettings.upsert({
      where: { organizationId },
      create: {
        organizationId,
        enabled: dto.enabled ?? true,
        orderingEnabled: dto.orderingEnabled ?? false,
        tableOrderingEnabled: dto.tableOrderingEnabled ?? false,
        pickupEnabled: dto.pickupEnabled ?? false,
        deliveryEnabled: dto.deliveryEnabled ?? false,
        deliveryFeeCents: Math.round((dto.deliveryFee ?? 0) * 100),
        minOrderCents: Math.round((dto.minOrder ?? 0) * 100),
        pickupInstructions: dto.pickupInstructions?.trim() || null,
        deliveryInstructions: dto.deliveryInstructions?.trim() || null,
        registrationEnabled: dto.registrationEnabled ?? false,
        guestCheckout: dto.guestCheckout ?? true,
        welcomeMessage: dto.welcomeMessage?.trim() || null,
        footerMessage: dto.footerMessage?.trim() || null,
        showAddress: dto.showAddress ?? true,
      },
      update: data,
    });

    await this.prisma.auditLog.create({
      data: {
        organizationId,
        userId,
        action: 'digital_menu.settings.updated',
        entity: 'DigitalMenuSettings',
        entityId: saved.id,
        newValues: data as Prisma.InputJsonValue,
      },
    });

    this.publicEvents.publish(organizationId);

    return this.getSettings(organizationId);
  }

  async listMenus(organizationId: string) {
    const now = new Date();
    const menus = await this.prisma.menu.findMany({
      where: { organizationId },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        description: true,
        isActive: true,
        isPublic: true,
        isGlobal: true,
        daysOfWeek: true,
        startTime: true,
        endTime: true,
        startsAt: true,
        endsAt: true,
        sortOrder: true,
        _count: { select: { items: true } },
      },
    });

    return menus.map((menu) => ({
      id: menu.id,
      name: menu.name,
      description: menu.description,
      isActive: menu.isActive,
      isPublic: menu.isPublic,
      isGlobal: menu.isGlobal,
      isAvailableNow: menuIsAvailableNow(menu, now),
      items: menu._count.items,
    }));
  }

  async setMenuPublication(
    organizationId: string,
    menuId: string,
    dto: SetMenuPublicationDto,
    userId: string,
  ) {
    const menu = await this.prisma.menu.findFirst({
      where: { id: menuId, organizationId },
      select: { id: true, isPublic: true },
    });

    if (!menu) throw new NotFoundException('Menú no encontrado');
    if (menu.isPublic === dto.isPublic && !dto.isPublic) {
      return this.listMenus(organizationId);
    }

    // La carta digital usa un único menú. Al elegirlo se apagan los demás;
    // así `isPublic` funciona como selector y no como una bandera múltiple.
    await this.prisma.$transaction(async (tx) => {
      if (dto.isPublic) {
        await tx.menu.updateMany({
          where: {
            organizationId,
            isPublic: true,
            id: { not: menu.id },
          },
          data: { isPublic: false },
        });
      }

      await tx.menu.update({
        where: { id: menu.id },
        data: { isPublic: dto.isPublic },
      });
    });

    await this.prisma.auditLog.create({
      data: {
        organizationId,
        userId,
        action: 'digital_menu.menu.published',
        entity: 'Menu',
        entityId: menu.id,
        oldValues: { isPublic: menu.isPublic },
        newValues: { isPublic: dto.isPublic },
      },
    });

    this.publicEvents.publish(organizationId);

    return this.listMenus(organizationId);
  }

  /** Firma la subida directa del banner 2:1 de la carta. */
  async presignBanner(organizationId: string, dto: PresignImageDto) {
    if (!(dto.contentType in IMAGE_CONTENT_TYPES)) {
      throw new BadRequestException('Formato no admitido. Usa JPG, PNG o WebP');
    }

    const maxBytes = maxUploadBytes();

    if (dto.size > maxBytes) {
      throw new BadRequestException(
        `La imagen supera el máximo de ${Math.round(maxBytes / 1024 / 1024)} MB`,
      );
    }

    await this.storage.assertWithinLimit(organizationId, dto.size);

    const key = buildTempObjectKey(organizationId, dto.contentType);

    return {
      key,
      uploadUrl: await presignPutUrl(key, dto.contentType),
      method: 'PUT' as const,
      headers: { 'Content-Type': dto.contentType },
      expiresIn: UPLOAD_URL_EXPIRES_IN,
      maxBytes,
    };
  }

  /**
   * Optimiza el banner subido y lo guarda en la configuración de la carta.
   *
   * Reemplaza la imagen anterior en la misma operación: primero se guarda la
   * nueva, después se liberan las variantes de la vieja.
   */
  async finalizeBanner(
    organizationId: string,
    key: string,
    userId: string,
  ) {
    if (!isTempObjectKey(organizationId, key)) {
      throw new BadRequestException('La subida no pertenece a este negocio');
    }

    const current = await this.prisma.digitalMenuSettings.findUnique({
      where: { organizationId },
      select: { bannerKey: true },
    });

    const buffer = await getR2Object(key);

    if (!buffer) {
      throw new NotFoundException('El archivo no se subió a R2');
    }

    const maxBytes = maxUploadBytes();

    if (buffer.length > maxBytes) {
      throw new BadRequestException(
        `La imagen supera el máximo de ${Math.round(maxBytes / 1024 / 1024)} MB`,
      );
    }

    await this.storage.assertWithinLimit(organizationId, buffer.length);

    let stored: Awaited<ReturnType<typeof storeOptimizedImage>> | null = null;

    try {
      stored = await storeOptimizedImage(
        `${organizationId}/digital-menu/banner`,
        buffer,
      );

      const bannerUrl = imageFallbackUrl(stored.assets);

      await this.prisma.digitalMenuSettings.upsert({
        where: { organizationId },
        create: {
          organizationId,
          // `getSettings` trata la ausencia de fila como carta publicada.
          // Al crear la fila solo por el banner hay que conservar ese default;
          // el default del modelo es `false` y apagaría el menú público.
          enabled: true,
          bannerUrl,
          bannerKey: stored.key,
        },
        update: {
          bannerUrl,
          bannerKey: stored.key,
        },
      });

      await this.prisma.auditLog.create({
        data: {
          organizationId,
          userId,
          action: 'digital_menu.banner.updated',
          entity: 'DigitalMenuSettings',
          entityId: organizationId,
          newValues: { bannerKey: stored.key },
        },
      });
    } catch (error) {
      if (stored) {
        for (const objectKey of imageAssetObjectKeys(stored.key)) {
          await deleteR2Object(objectKey);
        }
      }

      throw error;
    } finally {
      await deleteR2Object(key);
    }

    if (!stored) {
      throw new Error('No se generaron las variantes del banner');
    }

    await this.storage.add(organizationId, stored.bytes);

    if (current?.bannerKey) {
      await this.storage.releaseImage(organizationId, current.bannerKey);
    }

    this.publicEvents.publish(organizationId);

    return { bannerUrl: imageFallbackUrl(stored.assets) };
  }

  /** Quita el banner y libera sus archivos. */
  async removeBanner(organizationId: string, userId: string) {
    const current = await this.prisma.digitalMenuSettings.findUnique({
      where: { organizationId },
      select: { bannerKey: true },
    });

    if (!current?.bannerKey) return { ok: true };

    await this.prisma.digitalMenuSettings.update({
      where: { organizationId },
      data: { bannerUrl: null, bannerKey: null },
    });

    await this.prisma.auditLog.create({
      data: {
        organizationId,
        userId,
        action: 'digital_menu.banner.removed',
        entity: 'DigitalMenuSettings',
        entityId: organizationId,
        oldValues: { bannerKey: current.bannerKey },
      },
    });

    await this.storage.releaseImage(organizationId, current.bannerKey);

    this.publicEvents.publish(organizationId);

    return { ok: true };
  }

  async listTables(organizationId: string, branchId: string | null) {
    const tables = await this.prisma.diningTable.findMany({
      where: {
        organizationId,
        ...(branchId ? { branchId } : {}),
      },
      orderBy: [{ sortOrder: 'asc' }, { number: 'asc' }],
      select: {
        id: true,
        number: true,
        branchId: true,
        isActive: true,
        qrToken: true,
        qrEnabled: true,
        branch: { select: { name: true } },
      },
    });

    return tables.map((table) => ({
      id: table.id,
      number: table.number,
      branchId: table.branchId,
      branchName: table.branch.name,
      isActive: table.isActive,
      qrEnabled: table.qrEnabled,
      qrToken: table.qrToken,
      path: table.qrToken ? `/m/${table.qrToken}` : null,
    }));
  }

  async ensureTableQr(
    organizationId: string,
    branchId: string | null,
    tableId: string,
    rotate: boolean,
    userId: string,
  ) {
    const table = await this.prisma.diningTable.findFirst({
      where: {
        id: tableId,
        organizationId,
        ...(branchId ? { branchId } : {}),
      },
      select: { id: true, number: true, qrToken: true, branchId: true },
    });

    if (!table) throw new NotFoundException('Mesa no encontrada');

    if (table.qrToken && !rotate) {
      return {
        id: table.id,
        number: table.number,
        qrToken: table.qrToken,
        path: `/m/${table.qrToken}`,
      };
    }

    const qrToken = randomBytes(24).toString('base64url');

    await this.prisma.diningTable.update({
      where: { id: table.id },
      data: { qrToken, qrEnabled: true },
    });

    await this.prisma.auditLog.create({
      data: {
        organizationId,
        userId,
        action: rotate ? 'digital_menu.table_qr.rotated' : 'digital_menu.table_qr.created',
        entity: 'DiningTable',
        entityId: table.id,
        newValues: { qrToken: qrToken.slice(0, 6) + '…' },
      },
    });

    return {
      id: table.id,
      number: table.number,
      qrToken,
      path: `/m/${qrToken}`,
    };
  }
}
