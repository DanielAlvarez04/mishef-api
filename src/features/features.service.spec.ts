import { BadRequestException } from '@nestjs/common';

import {
  DEFAULT_FEATURES,
  featuresForGoals,
  onboardingModuleOverrides,
} from '../common/features';
import { FeaturesService } from './features.service';

describe('featuresForGoals', () => {
  it('activa compras al elegir compras y proveedores', () => {
    const features = featuresForGoals(['compras y proveedores']);

    expect(features).toMatchObject({ suppliers: true, purchases: true });
  });

  it('activa reportes sin activar Intel al elegir análisis del negocio', () => {
    const features = featuresForGoals(['reportes y análisis del negocio']);

    expect(features).toEqual({ reports: true });
    expect(features).not.toHaveProperty('intel');
    expect(features).not.toHaveProperty('intel.notifications');
    expect(features).not.toHaveProperty('intel.anomalies');
  });

  it('ignora objetivos desconocidos', () => {
    expect(featuresForGoals(['inventar algo'])).toEqual({});
  });
});

describe('FeaturesService — objetivos y overrides', () => {
  it('los módulos de proveedores, finanzas, asistencia y merma están activos por defecto', () => {
    expect(DEFAULT_FEATURES).toMatchObject({
      suppliers: true,
      finance: true,
      attendance: true,
      waste: true,
    });
  });

  it('los objetivos activan módulos sin activar Intel', async () => {
    const prisma = {
      organization: {
        findUnique: jest.fn().mockResolvedValue({
          slug: 'negocio',
          featureOverrides: {},
          goals: ['compras y proveedores', 'reportes y análisis del negocio'],
        }),
      },
    };
    const service = new FeaturesService(prisma as never);

    const features = await service.getEffective('org-1');

    expect(features.purchases).toBe(true);
    expect(features.suppliers).toBe(true);
    expect(features.reports).toBe(true);
    expect(features.finance).toBe(true);
    expect(features.intel).toBe(false);
    expect(features['intel.notifications']).toBe(false);
    expect(features['intel.anomalies']).toBe(false);
    expect(features['catalog.ai']).toBe(false);
  });

  it('un override explícito del superadmin puede activar Intel', async () => {
    const prisma = {
      organization: {
        findUnique: jest.fn().mockResolvedValue({
          slug: 'negocio',
          featureOverrides: { intel: true, 'intel.anomalies': true },
          goals: ['reportes y análisis del negocio'],
        }),
      },
    };
    const service = new FeaturesService(prisma as never);

    const features = await service.getEffective('org-1');

    expect(features.intel).toBe(true);
    expect(features['intel.anomalies']).toBe(true);
    expect(features['intel.notifications']).toBe(false);
  });

  it('el negocio demo tiene todas las funciones activas', async () => {
    const prisma = {
      organization: {
        findUnique: jest.fn().mockResolvedValue({
          slug: 'demo',
          featureOverrides: { intel: false },
          goals: [],
        }),
      },
    };
    const service = new FeaturesService(prisma as never);

    const features = await service.getEffective('org-demo');

    expect(features.intel).toBe(true);
    expect(features['intel.notifications']).toBe(true);
    expect(features['intel.anomalies']).toBe(true);
    expect(features['catalog.ai']).toBe(true);
    expect(Object.values(features).every(Boolean)).toBe(true);
  });

  it('el onboarding nunca activa Intel', () => {
    const overrides = onboardingModuleOverrides(
      ['reportes y análisis del negocio'],
      {},
    );

    expect(overrides).not.toHaveProperty('intel');
    expect(overrides).not.toHaveProperty('intel.notifications');
    expect(overrides).not.toHaveProperty('intel.anomalies');
    expect(overrides).not.toHaveProperty('catalog.ai');
  });

  it('el onboarding desactiva módulos no elegidos y respeta los ajenos a objetivos', () => {
    const overrides = onboardingModuleOverrides(
      ['control de inventario'],
      { purchases: true, inventory: false, customers: true },
    );

    expect(overrides).toMatchObject({
      finance: false,
      suppliers: false,
      attendance: false,
      reports: false,
      pos: false,
      'pos.payments': false,
      catalog: false,
      customers: true,
    });
    expect(overrides).not.toHaveProperty('inventory');
    expect(overrides).not.toHaveProperty('waste');
    expect(overrides).not.toHaveProperty('purchases');
  });

  it('sin objetivos con módulos vuelve a los defaults', () => {
    const overrides = onboardingModuleOverrides(['otro'], {
      finance: false,
      purchases: true,
      customers: true,
    });

    expect(overrides).toEqual({ customers: true });
  });

  it('reatribuye los módulos cada vez que se repite el onboarding', async () => {
    const state: {
      goals: string[];
      featureOverrides: Record<string, boolean>;
    } = {
      goals: ['control de inventario'],
      featureOverrides: {},
    };
    const prisma = {
      organization: {
        findUnique: jest.fn(async () => ({
          id: 'org-1',
          goals: state.goals,
          featureOverrides: state.featureOverrides,
        })),
        update: jest.fn(async ({ data }: { data: { featureOverrides?: Record<string, boolean> } }) => {
          if (data.featureOverrides) state.featureOverrides = data.featureOverrides;
          return {};
        }),
      },
      auditLog: { create: jest.fn() },
    };
    const service = new FeaturesService(prisma as never);

    await service.applyOnboardingModules('org-1');
    expect(await service.isEnabled('org-1', 'finance')).toBe(false);
    expect(await service.isEnabled('org-1', 'inventory')).toBe(true);

    // Se edita a mano desde Configuración...
    await service.setModuleEnabled('org-1', 'finance', true, 'user-1');
    expect(await service.isEnabled('org-1', 'finance')).toBe(true);

    // ...pero al repetir el onboarding con otros objetivos se vuelven a aplicar.
    state.goals = ['compras y proveedores'];
    await service.applyOnboardingModules('org-1', state.goals);
    expect(await service.isEnabled('org-1', 'finance')).toBe(false);
    expect(await service.isEnabled('org-1', 'purchases')).toBe(true);
    expect(await service.isEnabled('org-1', 'suppliers')).toBe(true);
    expect(await service.isEnabled('org-1', 'inventory')).toBe(false);
  });

  it('setModuleEnabled actualiza el override, audita y rechaza claves protegidas', async () => {
    const state: { featureOverrides: Record<string, boolean> } = {
      featureOverrides: {},
    };
    const prisma = {
      organization: {
        findUnique: jest.fn(async () => ({
          id: 'org-1',
          goals: [],
          featureOverrides: state.featureOverrides,
        })),
        update: jest.fn(async ({ data }: { data: { featureOverrides?: Record<string, boolean> } }) => {
          if (data.featureOverrides) state.featureOverrides = data.featureOverrides;
          return {};
        }),
      },
      auditLog: { create: jest.fn() },
    };
    const service = new FeaturesService(prisma as never);

    const features = await service.setModuleEnabled(
      'org-1',
      'customers',
      true,
      'user-1',
    );

    expect(features.customers).toBe(true);
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'organization.module.updated',
        newValues: { customers: true },
      }),
    });

    await expect(
      service.setModuleEnabled('org-1', 'dashboard', false, 'user-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('setModuleEnabled rechaza funciones exclusivas del superadmin', async () => {
    const service = new FeaturesService({} as never);

    for (const key of [
      'intel',
      'intel.notifications',
      'intel.anomalies',
      'catalog.ai',
    ]) {
      await expect(
        service.setModuleEnabled('org-1', key, true, 'user-1'),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('invalidate descarta la caché de la organización', async () => {
    const prisma = {
      organization: {
        findUnique: jest.fn().mockResolvedValue({
          slug: 'negocio',
          featureOverrides: {},
          goals: [],
        }),
      },
    };
    const service = new FeaturesService(prisma as never);

    await service.getEffective('org-1');
    await service.getEffective('org-1');
    expect(prisma.organization.findUnique).toHaveBeenCalledTimes(1);

    service.invalidate('org-1');
    await service.getEffective('org-1');
    expect(prisma.organization.findUnique).toHaveBeenCalledTimes(2);
  });
});
