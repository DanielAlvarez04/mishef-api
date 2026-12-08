// Prueba local de extracción de tickets con imágenes reales.
//
// Uso:
//   FINANCE_IMAGE_DIR=C:\Users\porta\Downloads npm run finance:images
//
// Levanta la API en un puerto efímero, sube cada imagen a R2, pide la
// extracción con el modelo de visión configurado y muestra el JSON resultante.
// No aprueba los tickets ni crea gastos.
import 'dotenv/config';
import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import cookieParser from 'cookie-parser';

import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

const WEB_ORIGIN = process.env.WEB_ORIGIN ?? 'http://localhost:3000';
const TENANT = process.env.FINANCE_E2E_TENANT ?? 'naranja-pimienta';
const ADMIN = {
  identifier: process.env.FINANCE_E2E_USER ?? 'admin@naranjapimienta.local',
  password: process.env.FINANCE_E2E_PASSWORD ?? 'Naranja123!',
};

const FILES = [
  'ticket-bodega-aurrera.webp',
  'BodegaAurrera_A_captura_400900.webp',
  'laComer-2025A-captura-400900.webp',
  'Walmart_A_plantilla_captura_400900.webp',
];

class Client {
  cookies = new Map<string, string>();

  store(response: Response) {
    for (const raw of response.headers.getSetCookie?.() ?? []) {
      const pair = raw.split(';')[0];
      const index = pair.indexOf('=');
      const name = pair.slice(0, index);
      const value = pair.slice(index + 1);
      if (!value) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async request(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.cookies.size) {
      headers.Cookie = [...this.cookies]
        .map(([key, value]) => `${key}=${value}`)
        .join('; ');
    }
    headers.Origin = WEB_ORIGIN;
    headers['x-tenant-slug'] = TENANT;

    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    this.store(response);

    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }

    return { status: response.status, body: parsed as any };
  }

  get(path: string) {
    return this.request('GET', path);
  }
  post(path: string, body?: unknown) {
    return this.request('POST', path, body);
  }
}

let baseUrl = '';

async function main() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: false,
  });
  app.use(cookieParser());
  app.setGlobalPrefix('v1');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  if (!address || typeof address === 'string') {
    throw new Error('No se pudo resolver el puerto HTTP');
  }
  baseUrl = `http://127.0.0.1:${address.port}/v1`;

  const prisma = app.get(PrismaService);
  const client = new Client();
  const documents: string[] = [];
  const dir = process.env.FINANCE_IMAGE_DIR ?? 'C:\\Users\\porta\\Downloads';

  try {
    console.log(`\n[imagen] ${baseUrl}`);
    const health = await client.get('/health');
    console.log('health', health.status);

    const login = await client.post('/auth/login', ADMIN);
    console.log('login', login.status);
    if (login.status >= 400) throw new Error(JSON.stringify(login.body));

    for (const file of FILES) {
      const path = join(dir, file);
      const buffer = await readFile(path);
      console.log(`\n=== ${file} (${buffer.length} bytes) ===`);

      const presign = await client.post('/finance/receipts/presign', {
        contentType: 'image/webp',
        size: buffer.length,
      });
      if (presign.status >= 300) {
        console.log('presign ERROR', presign.status, presign.body);
        continue;
      }

      const upload = await fetch(presign.body.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'image/webp' },
        body: buffer,
      });
      if (!upload.ok) {
        console.log('upload ERROR', upload.status);
        continue;
      }

      const created = await client.post('/finance/receipts', {
        documentKey: presign.body.key,
        mimeType: 'image/webp',
      });
      if (created.status >= 300 || !created.body?.id) {
        console.log('create ERROR', created.status, created.body);
        continue;
      }
      documents.push(created.body.id);

      const started = Date.now();
      const extracted = await client.post(
        `/finance/receipts/${created.body.id}/extract`,
      );
      const elapsed = Date.now() - started;

      console.log('status', extracted.status, 'ms', elapsed);
      if (extracted.status >= 300) {
        const detail = await client.get(
          `/finance/receipts/${created.body.id}`,
        );
        console.log('error', extracted.body, 'detail', detail.body?.error);
        continue;
      }

      const data = extracted.body?.extraction ?? {};
      const lines = Array.isArray(data.lines) ? data.lines : [];
      console.log(
        JSON.stringify(
          {
            merchantName: data.merchantName,
            rfc: data.rfc,
            issuedAt: data.issuedAt,
            issuedAtRaw: data.issuedAtRaw,
            total: data.total,
            subtotal: data.subtotal,
            subtotalPrinted: data.subtotalPrinted,
            tax: data.tax,
            ivaPrinted: data.ivaPrinted,
            iepsPrinted: data.iepsPrinted,
            taxLabel: data.taxLabel,
            taxLines: data.taxLines,
            discounts: data.discounts,
            paymentMethod: data.paymentMethod,
            confidence: data.confidence,
            lines: lines.length,
            model: extracted.body?.model,
            mapping: extracted.body?.mapping,
          },
          null,
          2,
        ),
      );
      if (lines.length) {
        console.log(
          'lineas',
          lines.map((line: any) => ({
            d: line.description,
            q: line.quantity,
            total: line.lineTotal,
            tax: line.tax,
          })),
        );
      }
    }
  } finally {
    if (documents.length) {
      await prisma.aiDocument.deleteMany({
        where: { id: { in: documents } },
      });
    }
    await app.close();
  }
}

main().catch((error) => {
  console.error('Error inesperado:', error);
  process.exitCode = 1;
});
