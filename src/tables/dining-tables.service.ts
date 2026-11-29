import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DiningTableShape, OrderStatus } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { isEmptyPatch } from '../common/patch';
import {
  CreateDiningTableDto,
  SALON_CANVAS,
  UpdateDiningTableDto,
} from './dto/dining-table.dto';
import {
  CreateDiningZoneDto,
  ReorderDiningZonesDto,
  UpdateDiningLayoutDto,
  UpdateDiningZoneDto,
} from './dto/dining-zone.dto';

const tableInclude = {
  zone: { select: { id: true, name: true } },
  orders: {
    where: { order: { status: OrderStatus.OPEN } },
    orderBy: { createdAt: 'asc' as const },
    select: {
      isPrimary: true,
      order: {
        select: {
          id: true,
          status: true,
          channel: true,
          tableNumber: true,
          customerName: true,
          partySize: true,
          total: true,
          createdAt: true,
        },
      },
    },
  },
};

const MIN_SIZE = 40;

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

@Injectable()
export class DiningTablesService {
  constructor(private readonly prisma: PrismaService) {}

  private requireBranch(branchId: string | null) {
    if (!branchId) {
      throw new BadRequestException('Selecciona una sucursal');
    }

    return branchId;
  }

  async list(organizationId: string | null, branchId: string | null) {
    if (!organizationId || !branchId) return [];

    const tables = await this.prisma.diningTable.findMany({
      where: { organizationId, branchId },
      orderBy: [
        { zone: { sortOrder: 'asc' } },
        { sortOrder: 'asc' },
        { number: 'asc' },
      ],
      include: tableInclude,
    });

    return tables.map((table) => this.serialize(table));
  }

  async listZones(organizationId: string | null, branchId: string | null) {
    if (!organizationId || !branchId) return [];

    const zones = await this.prisma.diningZone.findMany({
      where: { organizationId, branchId },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: { _count: { select: { tables: true } } },
    });

    return zones.map((zone) => ({
      id: zone.id,
      name: zone.name,
      sortOrder: zone.sortOrder,
      isActive: zone.isActive,
      tableCount: zone._count.tables,
    }));
  }

  async createZone(
    organizationId: string | null,
    branchId: string | null,
    dto: CreateDiningZoneDto,
  ) {
    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const scopedBranchId = this.requireBranch(branchId);
    const name = dto.name.trim();

    const duplicate = await this.prisma.diningZone.findFirst({
      where: { organizationId, branchId: scopedBranchId, name },
      select: { id: true },
    });

    if (duplicate) {
      throw new ConflictException('Ya existe una zona con ese nombre');
    }

    const last = await this.prisma.diningZone.aggregate({
      where: { organizationId, branchId: scopedBranchId },
      _max: { sortOrder: true },
    });

    return this.prisma.diningZone.create({
      data: {
        organizationId,
        branchId: scopedBranchId,
        name,
        sortOrder: dto.sortOrder ?? (last._max.sortOrder ?? -1) + 1,
      },
    });
  }

  async updateZone(
    organizationId: string | null,
    branchId: string | null,
    id: string,
    dto: UpdateDiningZoneDto,
  ) {
    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const scopedBranchId = this.requireBranch(branchId);
    const zone = await this.prisma.diningZone.findFirst({
      where: { id, organizationId, branchId: scopedBranchId },
    });

    if (!zone) throw new NotFoundException('Zona no encontrada');

    const data: {
      name?: string;
      sortOrder?: number;
      isActive?: boolean;
    } = {};

    if (dto.name !== undefined) {
      const name = dto.name.trim();

      if (name !== zone.name) {
        const duplicate = await this.prisma.diningZone.findFirst({
          where: {
            organizationId,
            branchId: scopedBranchId,
            name,
            NOT: { id },
          },
          select: { id: true },
        });

        if (duplicate) {
          throw new ConflictException('Ya existe una zona con ese nombre');
        }

        data.name = name;
      }
    }

    if (dto.sortOrder !== undefined && dto.sortOrder !== zone.sortOrder) {
      data.sortOrder = dto.sortOrder;
    }

    if (dto.isActive !== undefined && dto.isActive !== zone.isActive) {
      data.isActive = dto.isActive;
    }

    if (isEmptyPatch(data)) return zone;

    return this.prisma.diningZone.update({ where: { id }, data });
  }

  async reorderZones(
    organizationId: string | null,
    branchId: string | null,
    dto: ReorderDiningZonesDto,
  ) {
    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const scopedBranchId = this.requireBranch(branchId);
    const zones = await this.prisma.diningZone.findMany({
      where: { organizationId, branchId: scopedBranchId },
      select: { id: true, sortOrder: true },
    });

    if (zones.length !== dto.ids.length) {
      throw new BadRequestException('Envía todas las zonas de la sucursal');
    }

    const known = new Set(zones.map((zone) => zone.id));

    if (dto.ids.some((id) => !known.has(id))) {
      throw new BadRequestException('Alguna zona no pertenece a la sucursal');
    }

    const current = new Map(zones.map((zone) => [zone.id, zone.sortOrder]));
    const updates = dto.ids
      .map((id, index) => ({ id, sortOrder: index }))
      .filter((zone) => current.get(zone.id) !== zone.sortOrder);

    if (updates.length === 0) return { updated: 0 };

    await this.prisma.$transaction(
      updates.map((zone) =>
        this.prisma.diningZone.update({
          where: { id: zone.id },
          data: { sortOrder: zone.sortOrder },
        }),
      ),
    );

    return { updated: updates.length };
  }

  async removeZone(
    organizationId: string | null,
    branchId: string | null,
    id: string,
  ) {
    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const scopedBranchId = this.requireBranch(branchId);
    const zone = await this.prisma.diningZone.findFirst({
      where: { id, organizationId, branchId: scopedBranchId },
      include: { _count: { select: { tables: true } } },
    });

    if (!zone) throw new NotFoundException('Zona no encontrada');

    if (zone._count.tables > 0) {
      throw new ConflictException(
        'La zona tiene mesas; muévelas a otra zona antes de eliminarla',
      );
    }

    await this.prisma.diningZone.delete({ where: { id } });

    return { ok: true };
  }

  async create(
    organizationId: string | null,
    branchId: string | null,
    dto: CreateDiningTableDto,
  ) {
    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const scopedBranchId = this.requireBranch(branchId);
    const number = dto.number.trim();

    const duplicate = await this.prisma.diningTable.findFirst({
      where: { organizationId, branchId: scopedBranchId, number },
      select: { id: true },
    });

    if (duplicate) {
      throw new ConflictException('Ya existe una mesa con ese número');
    }

    const zoneId = await this.resolveZone(
      organizationId,
      scopedBranchId,
      dto.zoneId,
    );

    const shape = dto.shape ?? DiningTableShape.SQUARE;
    const dimensions = this.dimensionsFor(shape, dto.width, dto.height);
    const position = this.clampPosition(
      dto.posX ?? 60,
      dto.posY ?? 60,
      dimensions.width,
      dimensions.height,
    );

    return this.prisma.diningTable.create({
      data: {
        organizationId,
        branchId: scopedBranchId,
        number,
        zoneId,
        shape,
        ...dimensions,
        ...position,
        seats: dto.seats ?? 4,
        sortOrder: dto.sortOrder ?? 0,
      },
      include: tableInclude,
    });
  }

  async update(
    organizationId: string | null,
    branchId: string | null,
    id: string,
    dto: UpdateDiningTableDto,
  ) {
    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const scopedBranchId = this.requireBranch(branchId);
    const table = await this.prisma.diningTable.findFirst({
      where: { id, organizationId, branchId: scopedBranchId },
    });

    if (!table) throw new NotFoundException('Mesa no encontrada');

    const data: Record<string, unknown> = {};
    const number = dto.number?.trim();

    if (number !== undefined && number !== table.number) {
      const duplicate = await this.prisma.diningTable.findFirst({
        where: {
          organizationId,
          branchId: scopedBranchId,
          number,
          NOT: { id },
        },
        select: { id: true },
      });

      if (duplicate) {
        throw new ConflictException('Ya existe una mesa con ese número');
      }

      data.number = number;
    }

    if (dto.zoneId !== undefined) {
      const zoneId = await this.resolveZone(
        organizationId,
        scopedBranchId,
        dto.zoneId,
      );

      if (zoneId !== table.zoneId) data.zoneId = zoneId;
    }

    if (dto.seats !== undefined && dto.seats !== table.seats) {
      data.seats = dto.seats;
    }

    if (dto.sortOrder !== undefined && dto.sortOrder !== table.sortOrder) {
      data.sortOrder = dto.sortOrder;
    }

    if (dto.isActive !== undefined && dto.isActive !== table.isActive) {
      data.isActive = dto.isActive;
    }

    const shape = dto.shape ?? table.shape;
    const dimensions = this.dimensionsForUpdate(table, shape, dto);

    if (shape !== table.shape) data.shape = shape;
    if (dimensions.width !== table.width) data.width = dimensions.width;
    if (dimensions.height !== table.height) data.height = dimensions.height;

    if (dto.posX !== undefined || dto.posY !== undefined) {
      const position = this.clampPosition(
        dto.posX ?? table.posX,
        dto.posY ?? table.posY,
        dimensions.width,
        dimensions.height,
      );

      if (position.posX !== table.posX) data.posX = position.posX;
      if (position.posY !== table.posY) data.posY = position.posY;
    } else if (
      dimensions.width !== table.width ||
      dimensions.height !== table.height
    ) {
      // Al crecer, la mesa podría salirse del lienzo aunque no se haya movido.
      const position = this.clampPosition(
        table.posX,
        table.posY,
        dimensions.width,
        dimensions.height,
      );

      if (position.posX !== table.posX) data.posX = position.posX;
      if (position.posY !== table.posY) data.posY = position.posY;
    }

    if (isEmptyPatch(data)) {
      return this.prisma.diningTable.findUniqueOrThrow({
        where: { id },
        include: tableInclude,
      });
    }

    return this.prisma.diningTable.update({
      where: { id },
      data,
      include: tableInclude,
    });
  }

  /**
   * Guarda solo las posiciones que cambiaron. El editor manda únicamente las
   * mesas movidas, así que un arrastre sin desplazamiento no toca la base.
   */
  async saveLayout(
    organizationId: string | null,
    branchId: string | null,
    dto: UpdateDiningLayoutDto,
  ) {
    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const scopedBranchId = this.requireBranch(branchId);
    const ids = [...new Set(dto.tables.map((table) => table.id))];

    const tables = await this.prisma.diningTable.findMany({
      where: {
        id: { in: ids },
        organizationId,
        branchId: scopedBranchId,
      },
      select: { id: true, posX: true, posY: true, width: true, height: true },
    });

    if (tables.length !== ids.length) {
      throw new BadRequestException(
        'Alguna de las mesas no pertenece a la sucursal activa',
      );
    }

    const byId = new Map(tables.map((table) => [table.id, table]));
    const updates: Array<{
      id: string;
      posX: number;
      posY: number;
    }> = [];

    for (const item of dto.tables) {
      const table = byId.get(item.id);
      if (!table) continue;

      const position = this.clampPosition(
        item.posX,
        item.posY,
        table.width,
        table.height,
      );

      if (position.posX !== table.posX || position.posY !== table.posY) {
        updates.push({ id: table.id, ...position });
      }
    }

    if (updates.length === 0) return { updated: 0 };

    await this.prisma.$transaction(
      updates.map((update) =>
        this.prisma.diningTable.update({
          where: { id: update.id },
          data: { posX: update.posX, posY: update.posY },
        }),
      ),
    );

    return { updated: updates.length };
  }

  async remove(
    organizationId: string | null,
    branchId: string | null,
    id: string,
  ) {
    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const scopedBranchId = this.requireBranch(branchId);
    const table = await this.prisma.diningTable.findFirst({
      where: { id, organizationId, branchId: scopedBranchId },
      include: { _count: { select: { orders: true } } },
    });

    if (!table) throw new NotFoundException('Mesa no encontrada');

    if (table._count.orders > 0) {
      throw new ConflictException(
        'La mesa tiene cuentas asociadas; desactívala en lugar de eliminarla',
      );
    }

    await this.prisma.diningTable.delete({ where: { id } });

    return { ok: true };
  }

  private serialize(table: {
    orders: Array<{ order: unknown }>;
    zone?: { id: string; name: string } | null;
  } & Record<string, unknown>) {
    return {
      ...table,
      activeOrders: table.orders.map((row) => row.order),
      orders: undefined,
    };
  }

  private async resolveZone(
    organizationId: string,
    branchId: string,
    zoneId: string | null | undefined,
  ): Promise<string | null> {
    if (!zoneId) return null;

    const zone = await this.prisma.diningZone.findFirst({
      where: { id: zoneId, organizationId, branchId },
      select: { id: true },
    });

    if (!zone) {
      throw new BadRequestException(
        'La zona no pertenece a la sucursal activa',
      );
    }

    return zone.id;
  }

  private dimensionsForUpdate(
    table: { shape: DiningTableShape; width: number; height: number },
    shape: DiningTableShape,
    dto: { width?: number; height?: number },
  ) {
    if (shape === DiningTableShape.BAR) {
      return {
        width: clamp(
          dto.width ?? (table.shape === shape ? table.width : 240),
          MIN_SIZE,
          600,
        ),
        height: clamp(
          dto.height ?? (table.shape === shape ? table.height : 70),
          MIN_SIZE,
          400,
        ),
      };
    }

    const size = clamp(
      dto.width ??
        dto.height ??
        (table.shape === shape ? table.width : 120),
      MIN_SIZE,
      600,
    );

    return { width: size, height: size };
  }

  private dimensionsFor(
    shape: DiningTableShape,
    width?: number,
    height?: number,
  ) {
    if (shape === DiningTableShape.BAR) {
      return {
        width: clamp(width ?? 240, MIN_SIZE, 600),
        height: clamp(height ?? 70, MIN_SIZE, 400),
      };
    }

    const size = clamp(width ?? height ?? 120, MIN_SIZE, 600);

    return { width: size, height: size };
  }

  private clampPosition(
    posX: number,
    posY: number,
    width: number,
    height: number,
  ) {
    return {
      posX: clamp(posX, 0, Math.max(0, SALON_CANVAS.width - width)),
      posY: clamp(posY, 0, Math.max(0, SALON_CANVAS.height - height)),
    };
  }
}
