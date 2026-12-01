import { Injectable, NotFoundException } from '@nestjs/common';
import { KitchenDeliveryPolicy, PrepTimeSource } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  HISTORICAL_MIN_DAYS,
  HISTORICAL_MIN_ROUNDS,
  HISTORICAL_WINDOW_DAYS,
  median,
} from '../common/prep';
import { UpdateKitchenSettingsDto } from './dto/update-kitchen-settings.dto';

export interface KitchenHistoricalStats {
  /** Mediana de minutos reales de preparación; `null` sin muestras. */
  averageMinutes: number | null;
  /** Mediana de minutos entre listo y entregado; `null` sin muestras. */
  averageDeliveryMinutes: number | null;
  /** Mediana de minutos entre listo y recogido por el mesero. */
  averagePickupMinutes: number | null;
  /** Mediana de minutos retenido después de listo; `null` sin muestras. */
  averageHoldMinutes: number | null;
  /** Muestras usadas para la mediana de preparación. */
  samples: number;
  /** Muestras de artículos con tiempos completos. */
  itemSamples: number;
  /** Días desde la primera muestra. */
  days: number;
  minRounds: number;
  minDays: number;
  windowDays: number;
  /** Ya se puede usar el promedio real. */
  available: boolean;
}

/** El histórico no cambia segundo a segundo; evita escanearlo en cada envío. */
const FALLBACK_CACHE_TTL_MS = 60_000;

@Injectable()
export class KitchenService {
  private readonly fallbackCache = new Map<
    string,
    { value: number; expiresAt: number }
  >();
  private readonly fallbackInFlight = new Map<string, Promise<number>>();

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Configuración de cocina + estadísticas históricas.
   *
   * El histórico se calcula por sucursal cuando hay una activa; en la vista
   * consolidada usa toda la organización.
   */
  async settings(organizationId: string | null, branchId: string | null = null) {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }

    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        kitchenPrepMinutes: true,
        kitchenPrepSource: true,
        kitchenQueueMinutes: true,
        kitchenSuggestOrder: true,
      },
    });

    if (!organization) {
      throw new NotFoundException('Organización no encontrada');
    }

    const branch = branchId
      ? await this.prisma.branch.findFirst({
          where: { id: branchId, organizationId },
          select: { kitchenDeliveryPolicy: true },
        })
      : null;

    const historical = await this.prepStats(organizationId, branchId);
    const useHistorical =
      organization.kitchenPrepSource === PrepTimeSource.HISTORICAL &&
      historical.available &&
      historical.averageMinutes !== null;

    return {
      prepMinutes: organization.kitchenPrepMinutes,
      queueMinutes: organization.kitchenQueueMinutes,
      source: organization.kitchenPrepSource,
      suggestOrder: organization.kitchenSuggestOrder,
      deliveryPolicy:
        branch?.kitchenDeliveryPolicy ?? KitchenDeliveryPolicy.TOGETHER,
      historical,
      /** Tiempo base que se está usando de verdad en este momento. */
      effectiveMinutes:
        useHistorical && historical.averageMinutes !== null
          ? historical.averageMinutes
          : organization.kitchenPrepMinutes,
      usingHistorical: useHistorical && historical.averageMinutes !== null,
    };
  }

  /**
   * Aplica cambios parciales a la configuración de cocina.
   *
   * Nunca escribe columnas idénticas: si el payload no cambia nada, no hay
   * `update` y `updatedAt` se queda quieto.
   */
  async updateSettings(
    organizationId: string | null,
    dto: UpdateKitchenSettingsDto,
    branchId: string | null = null,
  ) {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }

    const current = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        kitchenPrepMinutes: true,
        kitchenPrepSource: true,
        kitchenQueueMinutes: true,
        kitchenSuggestOrder: true,
      },
    });

    if (!current) {
      throw new NotFoundException('Organización no encontrada');
    }

    const data: {
      kitchenPrepMinutes?: number;
      kitchenPrepSource?: PrepTimeSource;
      kitchenQueueMinutes?: number;
      kitchenSuggestOrder?: boolean;
    } = {};

    if (
      dto.prepMinutes !== undefined &&
      dto.prepMinutes !== current.kitchenPrepMinutes
    ) {
      data.kitchenPrepMinutes = dto.prepMinutes;
    }

    if (
      dto.queueMinutes !== undefined &&
      dto.queueMinutes !== current.kitchenQueueMinutes
    ) {
      data.kitchenQueueMinutes = dto.queueMinutes;
    }

    if (
      dto.source !== undefined &&
      dto.source !== current.kitchenPrepSource
    ) {
      data.kitchenPrepSource = dto.source;
    }

    if (
      dto.suggestOrder !== undefined &&
      dto.suggestOrder !== current.kitchenSuggestOrder
    ) {
      data.kitchenSuggestOrder = dto.suggestOrder;
    }

    if (Object.keys(data).length > 0) {
      await this.prisma.organization.update({
        where: { id: organizationId },
        data,
      });

      // El respaldo de tiempos pudo cambiar; se descarta el caché de la org.
      for (const key of this.fallbackCache.keys()) {
        if (key.startsWith(`${organizationId}:`)) {
          this.fallbackCache.delete(key);
        }
      }
    }

    return this.settings(organizationId, branchId);
  }

  /**
   * Promedio real de preparación y entrega por artículo.
   *
   * La preparación se mide `kitchenStartedAt → kitchenReadyAt`; la entrega,
   * `kitchenReadyAt → kitchenDeliveredAt`; la retención, `ready → released`.
   * Se usa la mediana para que un pedido atípico no mueva el número. Si aún no
   * hay artículos con tiempos completos, cae al histórico por ronda.
   */
  async prepStats(
    organizationId: string | null,
    branchId: string | null = null,
  ): Promise<KitchenHistoricalStats> {
    if (!organizationId) {
      return {
        averageMinutes: null,
        averageDeliveryMinutes: null,
        averagePickupMinutes: null,
        averageHoldMinutes: null,
        samples: 0,
        itemSamples: 0,
        days: 0,
        minRounds: HISTORICAL_MIN_ROUNDS,
        minDays: HISTORICAL_MIN_DAYS,
        windowDays: HISTORICAL_WINDOW_DAYS,
        available: false,
      };
    }

    const scope = {
      order: {
        organizationId,
        ...(branchId ? { branchId } : {}),
      },
    };
    const since = new Date(
      Date.now() - HISTORICAL_WINDOW_DAYS * 86_400_000,
    );

    const [items, rounds, firstItem, firstRound] = await Promise.all([
      this.prisma.orderItem.findMany({
        where: {
          orderRound: scope,
          kitchenStartedAt: { not: null, gte: since },
          kitchenReadyAt: { not: null },
        },
        select: {
          kitchenStartedAt: true,
          kitchenReadyAt: true,
          kitchenPickedUpAt: true,
          kitchenHeldAt: true,
          kitchenReleasedAt: true,
          kitchenDeliveredAt: true,
        },
        orderBy: { kitchenStartedAt: 'desc' },
        take: 10_000,
      }),
      this.prisma.orderRound.findMany({
        where: {
          ...scope,
          startedAt: { not: null, gte: since },
          readyAt: { not: null },
        },
        select: { startedAt: true, readyAt: true },
        orderBy: { startedAt: 'desc' },
        take: 5_000,
      }),
      this.prisma.orderItem.findFirst({
        where: {
          orderRound: scope,
          kitchenStartedAt: { not: null },
          kitchenReadyAt: { not: null },
        },
        orderBy: { kitchenStartedAt: 'asc' },
        select: { kitchenStartedAt: true },
      }),
      this.prisma.orderRound.findFirst({
        where: {
          ...scope,
          startedAt: { not: null },
          readyAt: { not: null },
        },
        orderBy: { startedAt: 'asc' },
        select: { startedAt: true },
      }),
    ]);

    const validMinutes = (value: number) => value > 0 && value <= 24 * 60;
    const itemDurations = items
      .filter(
        (
          item,
        ): item is typeof item & {
          kitchenStartedAt: Date;
          kitchenReadyAt: Date;
        } =>
          item.kitchenStartedAt !== null && item.kitchenReadyAt !== null,
      )
      .map(
        (item) =>
          (item.kitchenReadyAt.getTime() - item.kitchenStartedAt.getTime()) /
          60_000,
      )
      .filter(validMinutes);
    const roundDurations = rounds
      .filter(
        (round): round is { startedAt: Date; readyAt: Date } =>
          round.startedAt !== null && round.readyAt !== null,
      )
      .map(
        (round) =>
          (round.readyAt.getTime() - round.startedAt.getTime()) / 60_000,
      )
      .filter(validMinutes);
    const deliveryDurations = items
      .filter(
        (
          item,
        ): item is typeof item & {
          kitchenReadyAt: Date;
          kitchenDeliveredAt: Date;
        } =>
          item.kitchenReadyAt !== null &&
          item.kitchenDeliveredAt !== null,
      )
      .map(
        (item) =>
          (item.kitchenDeliveredAt.getTime() -
            item.kitchenReadyAt.getTime()) /
          60_000,
      )
      .filter(validMinutes);
    const pickupDurations = items
      .filter(
        (
          item,
        ): item is typeof item & {
          kitchenReadyAt: Date;
          kitchenPickedUpAt: Date;
        } =>
          item.kitchenReadyAt !== null &&
          item.kitchenPickedUpAt !== null,
      )
      .map(
        (item) =>
          (item.kitchenPickedUpAt.getTime() -
            item.kitchenReadyAt.getTime()) /
          60_000,
      )
      .filter(validMinutes);
    const holdDurations = items
      .filter(
        (
          item,
        ): item is typeof item & {
          kitchenReadyAt: Date;
          kitchenReleasedAt: Date;
        } =>
          item.kitchenHeldAt !== null &&
          item.kitchenReadyAt !== null &&
          item.kitchenReleasedAt !== null,
      )
      .map(
        (item) =>
          (item.kitchenReleasedAt.getTime() -
            item.kitchenReadyAt.getTime()) /
          60_000,
      )
      .filter(validMinutes);

    const useItems = itemDurations.length > 0;
    const durations = useItems ? itemDurations : roundDurations;
    const firstStarted = useItems
      ? firstItem?.kitchenStartedAt
      : firstRound?.startedAt;
    const days = firstStarted
      ? Math.floor((Date.now() - firstStarted.getTime()) / 86_400_000) + 1
      : 0;
    const average = median(durations);
    const available =
      durations.length >= HISTORICAL_MIN_ROUNDS || days >= HISTORICAL_MIN_DAYS;

    const toMinutes = (value: number | null) =>
      value === null ? null : Math.max(0, Math.round(value * 10) / 10);

    return {
      averageMinutes:
        average === null ? null : Math.max(1, Math.round(average)),
      averageDeliveryMinutes: toMinutes(median(deliveryDurations)),
      averagePickupMinutes: toMinutes(median(pickupDurations)),
      averageHoldMinutes: toMinutes(median(holdDurations)),
      samples: durations.length,
      itemSamples: itemDurations.length,
      days,
      minRounds: HISTORICAL_MIN_ROUNDS,
      minDays: HISTORICAL_MIN_DAYS,
      windowDays: HISTORICAL_WINDOW_DAYS,
      available,
    };
  }

  /**
   * Minutos de respaldo para artículos sin tiempo propio.
   *
   * Si el negocio eligió el histórico pero todavía no hay datos suficientes,
   * se usa el manual: un promedio con dos muestras sería peor que 15 min.
   */
  async fallbackMinutes(
    organizationId: string | null,
    branchId: string | null = null,
  ): Promise<number> {
    if (!organizationId) return 15;

    const key = `${organizationId}:${branchId ?? ""}`;
    const cached = this.fallbackCache.get(key);

    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    const inFlight = this.fallbackInFlight.get(key);
    if (inFlight) return inFlight;

    const pending = this.computeFallbackMinutes(organizationId, branchId)
      .then((value) => {
        this.fallbackCache.set(key, {
          value,
          expiresAt: Date.now() + FALLBACK_CACHE_TTL_MS,
        });
        return value;
      })
      .finally(() => {
        this.fallbackInFlight.delete(key);
      });

    this.fallbackInFlight.set(key, pending);

    return pending;
  }

  private async computeFallbackMinutes(
    organizationId: string,
    branchId: string | null,
  ): Promise<number> {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { kitchenPrepMinutes: true, kitchenPrepSource: true },
    });

    if (!organization) return 15;

    if (organization.kitchenPrepSource === PrepTimeSource.MANUAL) {
      return organization.kitchenPrepMinutes;
    }

    const stats = await this.prepStats(organizationId, branchId);
    const usable =
      stats.available && stats.averageMinutes !== null
        ? stats.averageMinutes
        : null;

    return usable ?? organization.kitchenPrepMinutes;
  }
}
