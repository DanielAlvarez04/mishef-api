import { DEFAULT_FEATURES, featuresForGoals } from '../common/features';
import { FeaturesService } from './features.service';

describe('featuresForGoals', () => {
  it('activa compras al elegir compras y proveedores', () => {
    const features = featuresForGoals(['compras y proveedores']);

    expect(features).toMatchObject({ suppliers: true, purchases: true });
  });

  it('activa Intel y sus funciones al elegir análisis del negocio', () => {
    const features = featuresForGoals(['reportes y análisis del negocio']);

    expect(features).toMatchObject({
      reports: true,
      intel: true,
      'intel.notifications': true,
      'intel.anomalies': true,
    });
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

  it('los objetivos activan módulos y los overrides del superadmin tienen prioridad', async () => {
    const prisma = {
      organization: {
        findUnique: jest.fn().mockResolvedValue({
          featureOverrides: { intel: false },
          goals: ['compras y proveedores', 'reportes y análisis del negocio'],
        }),
      },
    };
    const service = new FeaturesService(prisma as never);

    const features = await service.getEffective('org-1');

    expect(features.purchases).toBe(true);
    expect(features.suppliers).toBe(true);
    expect(features.intel).toBe(false);
    expect(features['intel.anomalies']).toBe(true);
    expect(features.finance).toBe(true);
  });

  it('invalidate descarta la caché de la organización', async () => {
    const prisma = {
      organization: {
        findUnique: jest.fn().mockResolvedValue({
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
