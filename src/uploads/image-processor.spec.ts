import sharp from 'sharp';

import { processImageSet, type ProcessImageSetOptions } from './image-processor';

const PROFILE: ProcessImageSetOptions = {
  sizes: [640, 1280],
  side: 'shorter',
  avif: { quality: 80, effort: 4 },
  jpeg: { quality: 85 },
  webp: { quality: 85, effort: 5 },
};

async function source(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: '#c96a2b' },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
}

describe('processImageSet', () => {
  it('mide los tamaños sobre el lado menor en horizontal', async () => {
    const result = await processImageSet(await source(6000, 4000), PROFILE);

    expect(result.width).toBe(6000);
    expect(result.height).toBe(4000);
    expect(result.variants.map((variant) => [variant.width, variant.height]))
      .toEqual([
        [960, 640],
        [1920, 1280],
      ]);

    for (const variant of result.variants) {
      expect(variant.avif.length).toBeGreaterThan(0);
      expect(variant.webp?.length).toBeGreaterThan(0);
      expect(variant.jpeg.length).toBeGreaterThan(0);
    }
  });

  it('mide los tamaños sobre el lado menor en vertical', async () => {
    const result = await processImageSet(await source(3000, 4000), PROFILE);

    expect(result.variants.map((variant) => [variant.width, variant.height]))
      .toEqual([
        [640, 853],
        [1280, 1707],
      ]);
  });

  it('no amplía imágenes más pequeñas que el objetivo', async () => {
    const result = await processImageSet(await source(500, 400), PROFILE);

    expect(result.variants).toHaveLength(1);
    expect([result.variants[0].width, result.variants[0].height]).toEqual([
      500, 400,
    ]);
  });

  it('rechaza formatos no admitidos', async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
    );

    await expect(processImageSet(svg, PROFILE)).rejects.toThrow(
      'Formato no admitido',
    );
  });
});
