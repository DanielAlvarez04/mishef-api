import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import sharp from 'sharp';

import { ImageServiceModule } from './image-service.module';

const TOKEN = 'b'.repeat(32);

async function photo(): Promise<Buffer> {
  return sharp({
    create: { width: 800, height: 600, channels: 3, background: '#abcdef' },
  })
    .jpeg()
    .toBuffer();
}

/** `Buffer` es válido en tiempo de ejecución, pero el tipo de Node no encaja en `BlobPart`. */
function asBlob(buffer: Buffer): Blob {
  return new Blob([buffer as unknown as BlobPart], { type: 'image/jpeg' });
}

describe('ImageService HTTP', () => {
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    process.env.IMAGE_SERVICE_TOKEN = TOKEN;

    const moduleRef = await Test.createTestingModule({
      imports: [ImageServiceModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );

    const server = await app.listen(0, '127.0.0.1');
    const address = server.address();
    const port =
      typeof address === 'object' && address ? address.port : 0;

    base = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    delete process.env.IMAGE_SERVICE_TOKEN;
    await app?.close();
  });

  it('genera las variantes con el token correcto', async () => {
    const form = new FormData();
    form.append('file', asBlob(await photo()), 'test.jpg');

    const response = await fetch(`${base}/v1/service/images/variants`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: form,
    });

    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      profile: string;
      variants: Array<{ width: number; height: number; avif: string }>;
    };

    expect(body.profile).toBe('mom-v1');
    expect(body.variants).toHaveLength(1);
    expect([body.variants[0].width, body.variants[0].height]).toEqual([
      800, 600,
    ]);
    expect(body.variants[0].avif.length).toBeGreaterThan(0);
  });

  it('rechaza la petición sin token', async () => {
    const form = new FormData();
    form.append('file', asBlob(await photo()), 'test.jpg');

    const response = await fetch(`${base}/v1/service/images/variants`, {
      method: 'POST',
      body: form,
    });

    expect(response.status).toBe(401);
  });

  it('rechaza el multipart sin archivo', async () => {
    const response = await fetch(`${base}/v1/service/images/variants`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: new FormData(),
    });

    expect(response.status).toBe(400);
  });
});
