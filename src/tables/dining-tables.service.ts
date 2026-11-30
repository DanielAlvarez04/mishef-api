import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  DiningTableShape,
  OrderGroupStatus,
  OrderRoundStatus,
  OrderStatus,
  TableReservationStatus,
} from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { isEmptyPatch } from '../common/patch';
import {
  CreateDiningTableDto,
  SALON_DEFAULT_CANVAS,
  SALON_MIN_TABLE,
  UpdateDiningTableDto,
} from './dto/dining-table.dto';
import {
  CreateDiningZoneDto,
  CreateTableReservationDto,
  ReorderDiningZonesDto,
  UpdateDiningLayoutDto,
  UpdateDiningZoneDto,
} from './dto/dining-zone.dto';

/** Estados de cocina que mantienen una mesa «en preparación». */
const KITCHEN_ACTIVE_ROUNDS = [
  OrderRoundStatus.FIRED,
  OrderRoundStatus.PREPARING,
  OrderRoundStatus.READY,
];

const DEFAULT_CANVAS = {
  width: SALON_DEFAULT_CANVAS.width,
  height: SALON_DEFAULT_CANVAS.height,
};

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

  /** Include que se evalúa por petición para que la reserva sea la próxima. */
  private tableInclude() {
    return {
      zone: {
        select: {
          id: true,
          name: true,
          canvasWidth: true,
          canvasHeight: true,
        },
      },
      reservations: {
        where: {
          status: TableReservationStatus.PENDING,
          reservedFor: { gte: new Date(Date.now() - 15 * 60 * 1000) },
        },
        orderBy: { reservedFor: 'asc' as const },
        take: 1,
        select: {
          id: true,
          customerName: true,
          partySize: true,
          reservedFor: true,
          notes: true,
          status: true,
        },
      },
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
              rounds: {
                where: { status: { in: KITCHEN_ACTIVE_ROUNDS } },
                select: { id: true },
              },
            },
          },
        },
      },
      groupTables: {
        where: {
          leftAt: null,
          group: { status: OrderGroupStatus.OPEN },
        },
        select: {
          group: {
            select: {
              id: true,
              label: true,
              status: true,
              tables: {
                where: { leftAt: null },
                select: {
                  table: { select: { id: true, number: true } },
                },
              },
              orders: {
                where: { status: OrderStatus.OPEN },
                select: { id: true },
              },
            },
          },
        },
      },
    };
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
      include: this.tableInclude(),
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
      canvasWidth: zone.canvasWidth,
      canvasHeight: zone.canvasHeight,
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
        canvasWidth: dto.canvasWidth ?? DEFAULT_CANVAS.width,
        canvasHeight: dto.canvasHeight ?? DEFAULT_CANVAS.height,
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
      canvasWidth?: number;
      canvasHeight?: number;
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

    if (dto.canvasWidth !== undefined && dto.canvasWidth !== zone.canvasWidth) {
      data.canvasWidth = dto.canvasWidth;
    }

    if (
      dto.canvasHeight !== undefined &&
      dto.canvasHeight !== zone.canvasHeight
    ) {
      data.canvasHeight = dto.canvasHeight;
    }

    if (dto.isActive !== undefined && dto.isActive !== zone.isActive) {
      data.isActive = dto.isActive;
    }

    if (isEmptyPatch(data)) return zone;

    const width = data.canvasWidth ?? zone.canvasWidth;
    const height = data.canvasHeight ?? zone.canvasHeight;
    const canvasChanged =
      data.canvasWidth !== undefined || data.canvasHeight !== undefined;

    if (!canvasChanged) {
      return this.prisma.diningZone.update({ where: { id }, data });
    }

    const tables = await this.prisma.diningTable.findMany({
      where: { zoneId: id },
      select: {
        id: true,
        shape: true,
        width: true,
        height: true,
        posX: true,
        posY: true,
      },
    });

    const updates = tables.flatMap((table) => {
      const dimensions = this.fitDimensions(
        table.shape,
        table.width,
        table.height,
        { width, height },
      );
      const position = this.clampPosition(
        table.posX,
        table.posY,
        dimensions.width,
        dimensions.height,
        { width, height },
      );

      if (
        dimensions.width === table.width &&
        dimensions.height === table.height &&
        position.posX === table.posX &&
        position.posY === table.posY
      ) {
        return [];
      }

      return [
        {
          id: table.id,
          width: dimensions.width,
          height: dimensions.height,
          ...position,
        },
      ];
    });

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.diningZone.update({ where: { id }, data });

      for (const update of updates) {
        await tx.diningTable.update({
          where: { id: update.id },
          data: {
            width: update.width,
            height: update.height,
            posX: update.posX,
            posY: update.posY,
          },
        });
      }

      return updated;
    });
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

    const zone = await this.resolveZone(
      organizationId,
      scopedBranchId,
      dto.zoneId,
    );
    const canvas = zone
      ? { width: zone.canvasWidth, height: zone.canvasHeight }
      : DEFAULT_CANVAS;

    const shape = dto.shape ?? DiningTableShape.SQUARE;
    const base = this.dimensionsFor(shape, dto.width, dto.height);
    const dimensions = this.fitDimensions(
      shape,
      base.width,
      base.height,
      canvas,
    );
    const position = this.clampPosition(
      dto.posX ?? 40,
      dto.posY ?? 40,
      dimensions.width,
      dimensions.height,
      canvas,
    );

    const created = await this.prisma.diningTable.create({
      data: {
        organizationId,
        branchId: scopedBranchId,
        number,
        zoneId: zone?.id ?? null,
        shape,
        ...dimensions,
        ...position,
        seats: dto.seats ?? 4,
        rotation: dto.rotation ?? 0,
        sortOrder: dto.sortOrder ?? 0,
      },
      include: this.tableInclude(),
    });

    return this.serialize(created);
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
      include: {
        zone: {
          select: { id: true, canvasWidth: true, canvasHeight: true },
        },
      },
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

    let zone = table.zone;

    if (dto.zoneId !== undefined) {
      zone = await this.resolveZone(
        organizationId,
        scopedBranchId,
        dto.zoneId,
      );

      if ((zone?.id ?? null) !== table.zoneId) {
        data.zoneId = zone?.id ?? null;
      }
    }

    if (dto.seats !== undefined && dto.seats !== table.seats) {
      data.seats = dto.seats;
    }

    if (dto.rotation !== undefined && dto.rotation !== table.rotation) {
      data.rotation = dto.rotation;
    }

    if (dto.sortOrder !== undefined && dto.sortOrder !== table.sortOrder) {
      data.sortOrder = dto.sortOrder;
    }

    if (dto.isActive !== undefined && dto.isActive !== table.isActive) {
      data.isActive = dto.isActive;
    }

    const canvas = zone
      ? { width: zone.canvasWidth, height: zone.canvasHeight }
      : DEFAULT_CANVAS;
    const shape = dto.shape ?? table.shape;
    const base = this.dimensionsForUpdate(table, shape, dto);
    const dimensions = this.fitDimensions(
      shape,
      base.width,
      base.height,
      canvas,
    );

    if (shape !== table.shape) data.shape = shape;
    if (dimensions.width !== table.width) data.width = dimensions.width;
    if (dimensions.height !== table.height) data.height = dimensions.height;

    if (dto.posX !== undefined || dto.posY !== undefined) {
      const position = this.clampPosition(
        dto.posX ?? table.posX,
        dto.posY ?? table.posY,
        dimensions.width,
        dimensions.height,
        canvas,
      );

      if (position.posX !== table.posX) data.posX = position.posX;
      if (position.posY !== table.posY) data.posY = position.posY;
    } else if (
      dimensions.width !== table.width ||
      dimensions.height !== table.height
    ) {
      const position = this.clampPosition(
        table.posX,
        table.posY,
        dimensions.width,
        dimensions.height,
        canvas,
      );

      if (position.posX !== table.posX) data.posX = position.posX;
      if (position.posY !== table.posY) data.posY = position.posY;
    }

    if (isEmptyPatch(data)) {
      const current = await this.prisma.diningTable.findUniqueOrThrow({
        where: { id },
        include: this.tableInclude(),
      });

      return this.serialize(current);
    }

    const updated = await this.prisma.diningTable.update({
      where: { id },
      data,
      include: this.tableInclude(),
    });

    return this.serialize(updated);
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
      select: {
        id: true,
        posX: true,
        posY: true,
        width: true,
        height: true,
        zone: {
          select: { canvasWidth: true, canvasHeight: true },
        },
      },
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

      const canvas = table.zone
        ? {
            width: table.zone.canvasWidth,
            height: table.zone.canvasHeight,
          }
        : DEFAULT_CANVAS;
      const position = this.clampPosition(
        item.posX,
        item.posY,
        table.width,
        table.height,
        canvas,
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

  async createReservation(
    organizationId: string | null,
    branchId: string | null,
    tableId: string,
    dto: CreateTableReservationDto,
  ) {
    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const scopedBranchId = this.requireBranch(branchId);
    const table = await this.prisma.diningTable.findFirst({
      where: { id: tableId, organizationId, branchId: scopedBranchId },
      select: { id: true },
    });

    if (!table) throw new NotFoundException('Mesa no encontrada');

    const reservedFor = new Date(dto.reservedFor);

    if (Number.isNaN(reservedFor.getTime())) {
      throw new BadRequestException('La fecha de la reserva no es válida');
    }

    const customerName = dto.customerName.trim();

    if (!customerName) {
      throw new BadRequestException('Escribe el nombre de la reserva');
    }

    return this.prisma.tableReservation.create({
      data: {
        organizationId,
        branchId: scopedBranchId,
        tableId,
        customerName,
        partySize: dto.partySize ?? 2,
        reservedFor,
        notes: dto.notes?.trim() || null,
      },
    });
  }

  async cancelReservation(
    organizationId: string | null,
    branchId: string | null,
    id: string,
  ) {
    if (!organizationId) {
      throw new BadRequestException('La sesión no tiene un negocio activo');
    }

    const scopedBranchId = this.requireBranch(branchId);
    const reservation = await this.prisma.tableReservation.findFirst({
      where: { id, organizationId, branchId: scopedBranchId },
      select: { id: true },
    });

    if (!reservation) throw new NotFoundException('Reserva no encontrada');

    await this.prisma.tableReservation.update({
      where: { id },
      data: { status: TableReservationStatus.CANCELLED },
    });

    return { ok: true };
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
      select: { id: true },
    });

    if (!table) throw new NotFoundException('Mesa no encontrada');

    // Solo las cuentas abiertas bloquean el borrado. Las cuentas históricas
    // conservan su tableNumber; sus vínculos OrderTable se eliminan para poder
    // borrar la mesa sin perder el historial de la venta.
    const openOrders = await this.prisma.orderTable.count({
      where: {
        tableId: id,
        order: { status: OrderStatus.OPEN },
      },
    });

    if (openOrders > 0) {
      throw new ConflictException(
        'La mesa tiene cuentas abiertas; ciérralas antes de eliminarla',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.orderTable.deleteMany({ where: { tableId: id } });
      await tx.diningTable.delete({ where: { id } });
    });

    return { ok: true };
  }

  private serialize(table: {
    orders: Array<{ order: unknown }>;
    reservations: Array<unknown>;
    groupTables?: Array<{ group: unknown }>;
    zone?: {
      id: string;
      name: string;
      canvasWidth: number;
      canvasHeight: number;
    } | null;
  } & Record<string, unknown>) {
    const { orders, reservations, groupTables, ...rest } = table;

    return {
      ...rest,
      activeOrders: orders.map((row) => row.order),
      reservation: reservations[0] ?? null,
      activeGroup: groupTables?.[0]?.group ?? null,
    };
  }

  private async resolveZone(
    organizationId: string,
    branchId: string,
    zoneId: string | null | undefined,
  ): Promise<{
    id: string;
    canvasWidth: number;
    canvasHeight: number;
  } | null> {
    if (!zoneId) return null;

    const zone = await this.prisma.diningZone.findFirst({
      where: { id: zoneId, organizationId, branchId },
      select: { id: true, canvasWidth: true, canvasHeight: true },
    });

    if (!zone) {
      throw new BadRequestException(
        'La zona no pertenece a la sucursal activa',
      );
    }

    return zone;
  }

  private dimensionsFor(
    shape: DiningTableShape,
    width?: number,
    height?: number,
  ) {
    return this.baseDimensions(shape, width, height);
  }

  private dimensionsForUpdate(
    table: { shape: DiningTableShape; width: number; height: number },
    shape: DiningTableShape,
    dto: { width?: number; height?: number },
  ) {
    const sameShape = table.shape === shape;

    return this.baseDimensions(
      shape,
      dto.width ?? (sameShape ? table.width : undefined),
      dto.height ?? (sameShape ? table.height : undefined),
    );
  }

  private baseDimensions(
    shape: DiningTableShape,
    width?: number,
    height?: number,
  ) {
    if (shape === DiningTableShape.BAR) {
      return {
        width: clamp(width ?? 180, SALON_MIN_TABLE, 600),
        height: clamp(height ?? 60, SALON_MIN_TABLE, 400),
      };
    }

    if (shape === DiningTableShape.RECT) {
      return {
        width: clamp(width ?? 90, SALON_MIN_TABLE, 600),
        height: clamp(height ?? 64, SALON_MIN_TABLE, 400),
      };
    }

    const size = clamp(width ?? height ?? 64, SALON_MIN_TABLE, 600);

    return { width: size, height: size };
  }

  private fitDimensions(
    shape: DiningTableShape,
    width: number,
    height: number,
    canvas: { width: number; height: number },
  ) {
    if (shape === DiningTableShape.ROUND || shape === DiningTableShape.SQUARE) {
      const size = Math.min(width, height, canvas.width, canvas.height);

      return { width: size, height: size };
    }

    return {
      width: Math.min(width, canvas.width),
      height: Math.min(height, canvas.height),
    };
  }

  private clampPosition(
    posX: number,
    posY: number,
    width: number,
    height: number,
    canvas: { width: number; height: number },
  ) {
    return {
      posX: clamp(posX, 0, Math.max(0, canvas.width - width)),
      posY: clamp(posY, 0, Math.max(0, canvas.height - height)),
    };
  }
}
