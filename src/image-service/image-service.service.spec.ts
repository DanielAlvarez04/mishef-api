import sharp from 'sharp';

import { ImageServiceService } from './image-service.service';

async function source(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: '#123456' },
  })
    .jpeg()
    .toBuffer();
}

describe('ImageServiceService', () => {
  afterEach(() => {
    delete process.env.IMAGE_SERVICE_MAX_BYTES;
  });

  it('devuelve las variantes en base64 y el tamaño real', async () => {
    const buffer = await source(800, 600);
    const result = await new ImageServiceService().render({
      buffer,
      size: buffer.length,
    });

    expect(result.profile).toBe('mom-v1');
    expect([result.width, result.height]).toEqual([800, 600]);
    expect(result.variants).toHaveLength(1);

    const [variant] = result.variants;
    expect([variant.width, variant.height]).toEqual([800, 600]);
    expect(variant.avif.length).toBeGreaterThan(0);
    expect(variant.webp.length).toBeGreaterThan(0);
    expect(variant.jpg.length).toBeGreaterThan(0);
    expect(variant.bytes.avif).toBe(
      Buffer.from(variant.avif, 'base64').length,
    );
    expect(variant.bytes.webp).toBe(
      Buffer.from(variant.webp, 'base64').length,
    );
    expect(variant.bytes.jpg).toBe(Buffer.from(variant.jpg, 'base64').length);
  });

  it('rechaza archivos por encima del máximo configurado', async () => {
    process.env.IMAGE_SERVICE_MAX_BYTES = '10';

    await expect(
      new ImageServiceService().render({
        buffer: Buffer.alloc(20),
        size: 20,
      }),
    ).rejects.toThrow('supera el máximo');
  });
});
