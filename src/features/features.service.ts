import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';

import {
  ALL_FEATURES,
  DEFAULT_FEATURES,
  FEATURE_KEYS,
  MODULE_FEATURE_KEY_SET,
  SUPERADMIN_ONLY_FEATURE_KEYS,
  featuresForGoals,
  isFeatureEnabled,
  normalizeFeatureOverrides,
  onboardingModuleOverrides,
} from '../common/features';
import { isDemoTenantSlug } from '../common/slug';
import { PrismaService } from '../prisma/prisma.service';

/** Vigencia corta: el interceptor consulta en cada petición autenticada. */
const CACHE_TTL_MS = 30_000;

interface FeatureCacheEntry {
  at: number;
  features: Record<string, boolean>;
}

/** Los overrides son un mapa: el orden de las claves no cuenta como cambio. */
function sameOverrides(
  current: Record<string, boolean>,
  next: Record<string, boolean>,
): boolean {
  const keys = new Set([...Object.keys(current), ...Object.keys(next)]);
  return [...keys].every((key) => current[key] === next[key]);
}

@Injectable()
export class FeaturesService {
  private readonly cache = new Map<string, FeatureCacheEntry>();

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Funciones efectivas de una organización.
   *
   * Precedencia: override de la organización > default global.
   */
  async getEffective(organizationId: string): Promise<Record<string, boolean>> {
    const cached = this.cache.get(organizationId);

    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return cached.features;
    }

    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { slug: true, featureOverrides: true, goals: true },
    });

    if (!organization) return { ...DEFAULT_FEATURES };

    // El negocio de demostración siempre tiene todas las funciones activas.
    if (isDemoTenantSlug(organization.slug)) {
      const features = { ...ALL_FEATURES };
      this.cache.set(organizationId, { at: Date.now(), features });
      return features;
    }

    const overrides = normalizeFeatureOverrides(organization.featureOverrides);
    const features = {
      ...DEFAULT_FEATURES,
      ...featuresForGoals(organization.goals),
      ...overrides,
    };

    this.cache.set(organizationId, { at: Date.now(), features });

    return features;
  }

  /** Descarta la caché de una organización tras cambiar sus objetivos. */
  invalidate(organizationId: string) {
    this.cache.delete(organizationId);
  }

  /**
   * Vuelve a aplicar los módulos derivados de los objetivos del onboarding.
   *
   * Se llama al completar el onboarding (también cuando se repite) y cuando
   * cambian los objetivos, para que las respuestas elegidas tengan prioridad
   * sobre activaciones/desactivaciones manuales previas.
   */
  async applyOnboardingModules(
    organizationId: string,
    goals?: readonly string[] | null,
  ): Promise<Record<string, boolean> | null> {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { goals: true, featureOverrides: true },
    });

    if (!organization) return null;

    const current = normalizeFeatureOverrides(organization.featureOverrides);
    const next = onboardingModuleOverrides(
      goals ?? organization.goals,
      current,
    );

    if (!sameOverrides(current, next)) {
      await this.prisma.organization.update({
        where: { id: organizationId },
        data: { featureOverrides: next as Prisma.InputJsonValue },
      });
    }

    this.cache.delete(organizationId);
    return this.getEffective(organizationId);
  }

  /** Activa o desactiva un módulo del negocio desde Configuración. */
  async setModuleEnabled(
    organizationId: string,
    key: string,
    enabled: boolean,
    actorUserId: string,
  ): Promise<Record<string, boolean>> {
    if (SUPERADMIN_ONLY_FEATURE_KEYS.has(key)) {
      throw new BadRequestException(
        'Esta función solo puede activarla el superadmin',
      );
    }

    if (!MODULE_FEATURE_KEY_SET.has(key)) {
      throw new BadRequestException(`Módulo desconocido: ${key}`);
    }

    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, featureOverrides: true },
    });

    if (!organization) {
      throw new NotFoundException('Organización no encontrada');
    }

    const current = normalizeFeatureOverrides(organization.featureOverrides);

    if (current[key] === enabled) {
      return this.getEffective(organizationId);
    }

    const next = { ...current, [key]: enabled };

    await this.prisma.organization.update({
      where: { id: organizationId },
      data: { featureOverrides: next as Prisma.InputJsonValue },
    });

    this.cache.delete(organizationId);

    await this.prisma.auditLog.create({
      data: {
        organizationId,
        userId: actorUserId,
        action: 'organization.module.updated',
        entity: 'Organization',
        entityId: organizationId,
        oldValues: current as Prisma.InputJsonValue,
        newValues: next as Prisma.InputJsonValue,
      },
    });

    return this.getEffective(organizationId);
  }

  async isEnabled(
    organizationId: string,
    feature: string,
  ): Promise<boolean> {
    if (!FEATURE_KEYS.has(feature)) return true;

    const features = await this.getEffective(organizationId);
    return isFeatureEnabled(features, feature);
  }

  async getOverrides(organizationId: string): Promise<Record<string, boolean>> {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { featureOverrides: true },
    });

    return normalizeFeatureOverrides(organization?.featureOverrides);
  }

  async listOrganizations() {
    const organizations = await this.prisma.organization.findMany({
      select: {
        id: true,
        name: true,
        slug: true,
        featureOverrides: true,
        goals: true,
      },
      orderBy: { name: 'asc' },
      take: 500,
    });

    return organizations.map((organization) => ({
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      isDemo: isDemoTenantSlug(organization.slug),
      overrides: normalizeFeatureOverrides(organization.featureOverrides),
      goalFeatures: featuresForGoals(organization.goals),
    }));
  }

  async setOverrides(
    organizationId: string,
    input: unknown,
    actorUserId: string,
  ): Promise<Record<string, boolean>> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new BadRequestException('Los overrides deben ser un objeto');
    }

    for (const [key, value] of Object.entries(
      input as Record<string, unknown>,
    )) {
      if (!FEATURE_KEYS.has(key)) {
        throw new BadRequestException(`Función desconocida: ${key}`);
      }

      if (typeof value !== 'boolean') {
        throw new BadRequestException(`El valor de ${key} debe ser booleano`);
      }
    }

    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, featureOverrides: true },
    });

    if (!organization) {
      throw new BadRequestException('Organización no encontrada');
    }

    const overrides = normalizeFeatureOverrides(input);
    const current = normalizeFeatureOverrides(organization.featureOverrides);

    // Sin cambios reales no se toca `updatedAt` ni se ensucia la auditoría.
    if (sameOverrides(current, overrides)) {
      return this.getEffective(organizationId);
    }

    await this.prisma.organization.update({
      where: { id: organizationId },
      data: {
        featureOverrides: overrides as Prisma.InputJsonValue,
      },
    });

    this.cache.delete(organizationId);

    await this.prisma.auditLog.create({
      data: {
        organizationId,
        userId: actorUserId,
        action: 'organization.features.updated',
        entity: 'Organization',
        entityId: organizationId,
        oldValues: current as Prisma.InputJsonValue,
        newValues: overrides as Prisma.InputJsonValue,
      },
    });

    return this.getEffective(organizationId);
  }
}
