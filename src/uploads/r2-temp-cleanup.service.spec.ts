import {
  deleteR2Object,
  listR2Objects,
  listR2TopLevelPrefixes,
} from './r2';
import { R2TempCleanupService } from './r2-temp-cleanup.service';

jest.mock('./r2', () => ({
  deleteR2Object: jest.fn().mockResolvedValue(undefined),
  listR2Objects: jest.fn(),
  listR2TopLevelPrefixes: jest.fn(),
}));

const prefixesMock = listR2TopLevelPrefixes as jest.Mock;
const objectsMock = listR2Objects as jest.Mock;
const deleteMock = deleteR2Object as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('R2TempCleanupService', () => {
  const now = new Date('2026-12-14T12:00:00.000Z');

  it('borra solo temporales antiguos de ambos buckets', async () => {
    prefixesMock.mockImplementation((bucket: string) =>
      Promise.resolve(bucket === 'public' ? ['org1/'] : ['org2/']),
    );
    objectsMock.mockImplementation((prefix: string, bucket: string) => {
      if (prefix === 'org1/tmp/' && bucket === 'public') {
        return Promise.resolve([
          {
            key: 'org1/tmp/viejo.jpg',
            size: 10,
            lastModified: new Date('2026-12-13T00:00:00.000Z'),
          },
          {
            key: 'org1/tmp/nuevo.jpg',
            size: 10,
            lastModified: new Date('2026-12-14T11:00:00.000Z'),
          },
        ]);
      }

      if (prefix === 'org2/tmp/' && bucket === 'private') {
        return Promise.resolve([
          {
            key: 'org2/tmp/viejo.pdf',
            size: 10,
            lastModified: new Date('2026-12-12T00:00:00.000Z'),
          },
          { key: 'org2/tmp/sin-fecha', size: 10, lastModified: null },
        ]);
      }

      return Promise.resolve([]);
    });

    const service = new R2TempCleanupService();
    const deleted = await service.cleanup(now);

    expect(deleted).toBe(2);
    expect(objectsMock).toHaveBeenCalledWith('org1/tmp/', 'public');
    expect(objectsMock).toHaveBeenCalledWith('org2/tmp/', 'private');
    expect(deleteMock).toHaveBeenCalledTimes(2);
    expect(deleteMock).toHaveBeenCalledWith('org1/tmp/viejo.jpg', 'public');
    expect(deleteMock).toHaveBeenCalledWith('org2/tmp/viejo.pdf', 'private');
  });

  it('sigue con el bucket privado si falla listar el público', async () => {
    prefixesMock.mockImplementation((bucket: string) =>
      bucket === 'public'
        ? Promise.reject(new Error('R2 caído'))
        : Promise.resolve(['org1/']),
    );
    objectsMock.mockResolvedValue([
      {
        key: 'org1/tmp/viejo.jpg',
        size: 10,
        lastModified: new Date('2026-12-01T00:00:00.000Z'),
      },
    ]);

    const service = new R2TempCleanupService();
    const deleted = await service.cleanup(now);

    expect(deleted).toBe(1);
    expect(deleteMock).toHaveBeenCalledWith('org1/tmp/viejo.jpg', 'private');
  });

  it('no borra nada si no hay prefijos', async () => {
    prefixesMock.mockResolvedValue([]);

    const service = new R2TempCleanupService();
    const deleted = await service.cleanup(now);

    expect(deleted).toBe(0);
    expect(objectsMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });
});
