// E2E de los flujos críticos de Finanzas, sin depender de un servidor externo.
//
// Uso:
//   npm run finance:e2e
//
// Levanta la app Nest en un puerto efímero, inicia sesión como ADMIN y recorre
// gasto manual, gasto desde caja, ticket con imagen, PDF (si se entrega un
// archivo real), P&L e IVA. Limpia los movimientos que crea.
//
// PDF real:
//   FINANCE_PDF_FIXTURE=C:\ruta\ticket.pdf npm run finance:e2e
//
// La prueba de imagen se omite si no hay proveedor de IA configurado.
import 'dotenv/config';
import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';

import { AppModule } from '../src/app.module';
import { readIntelSettings } from '../src/intel/intel.config';
import { PrismaService } from '../src/prisma/prisma.service';

const MARKER = '[E2E FINANZAS]';
const WEB_ORIGIN = process.env.WEB_ORIGIN ?? 'http://localhost:3000';
const TENANT = process.env.FINANCE_E2E_TENANT ?? 'naranja-pimienta';
const ADMIN = {
  identifier: process.env.FINANCE_E2E_USER ?? 'admin@naranjapimienta.local',
  password: process.env.FINANCE_E2E_PASSWORD ?? 'Naranja123!',
};

let failures = 0;
let passes = 0;
let skips = 0;

function check(name: string, condition: boolean, detail = '') {
  if (condition) {
    passes += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${name}${detail ? ` → ${detail}` : ''}`);
  }
}

function skip(name: string, reason: string) {
  skips += 1;
  console.log(`  SKIP  ${name} → ${reason}`);
}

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

  async request(
    method: string,
    path: string,
    body?: unknown,
    options: { origin?: boolean } = {},
  ) {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.cookies.size) {
      headers.Cookie = [...this.cookies]
        .map(([key, value]) => `${key}=${value}`)
        .join('; ');
    }
    if (options.origin !== false) headers.Origin = WEB_ORIGIN;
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
    throw new Error('No se pudo resolver el puerto HTTP de la app');
  }
  baseUrl = `http://127.0.0.1:${address.port}/v1`;

  const prisma = app.get(PrismaService);
  const client = new Client();
  const createdEntryIds: string[] = [];
  const createdReceiptIds: string[] = [];

  try {
    console.log(`\n[e2e] ${baseUrl}`);

    const health = await client.get('/health');
    check('health responde ok', health.status === 200, String(health.status));

    const login = await client.post('/auth/login', ADMIN);
    check(
      'login ADMIN',
      login.status === 201 || login.status === 200,
      JSON.stringify(login.body),
    );

    const accounts = await client.get('/finance/accounts');
    const categories = await client.get('/finance/categories');
    check('cuentas disponibles', accounts.status === 200 && accounts.body.length > 0);
    check('categorías disponibles', categories.status === 200 && categories.body.length > 0);

    const cash = accounts.body.find((row: any) => row.type === 'CASH');
    const bank = accounts.body.find((row: any) => row.type === 'BANK');
    const rent = categories.body.find((row: any) => row.name === 'Renta');
    const cogs = categories.body.find((row: any) => row.name === 'Insumos y mercancía');

    if (!cash || !bank || !rent || !cogs) {
      throw new Error('Faltan cuentas o categorías por defecto');
    }

    const period = { from: '2024-03-01', to: '2024-03-31' };

    // -----------------------------------------------------------------------
    // Gasto manual
    // -----------------------------------------------------------------------
    console.log('\n[gasto manual]');
    const manual = await client.post('/finance/entries', {
      kind: 'EXPENSE',
      issueDate: '2024-03-10',
      description: `${MARKER} gasto manual`,
      total: 123.45,
      tax: 17.03,
      ieps: 5,
      accountId: bank.id,
      categoryId: rent.id,
    });
    check(
      'registra el gasto manual',
      manual.status === 201 && manual.body?.id,
      JSON.stringify(manual.body),
    );
    if (manual.body?.id) createdEntryIds.push(manual.body.id);
    check(
      'calcula subtotal sin IVA ni IEPS',
      Number(manual.body?.subtotal) === 101.42,
      String(manual.body?.subtotal),
    );
    check(
      'guarda el IEPS',
      Number(manual.body?.ieps) === 5,
      String(manual.body?.ieps),
    );

    const listed = await client.get(
      `/finance/entries?from=${period.from}&to=${period.to}&limit=200`,
    );
    check(
      'aparece en movimientos',
      listed.status === 200 &&
        listed.body.some((row: any) => row.id === manual.body?.id),
    );

    const voided = await client.post(`/finance/entries/${manual.body?.id}/void`);
    check(
      'anula el gasto manual',
      voided.status === 201 || voided.status === 200,
      String(voided.status),
    );

    // -----------------------------------------------------------------------
    // Gasto desde caja
    // -----------------------------------------------------------------------
    console.log('\n[gasto desde caja]');
    const cashExpense = await client.post('/finance/entries', {
      kind: 'EXPENSE',
      issueDate: '2024-03-11',
      description: `${MARKER} gasto de caja`,
      total: 58,
      tax: 0,
      accountId: cash.id,
      categoryId: cogs.id,
    });
    check(
      'registra el gasto con cuenta Caja',
      cashExpense.status === 201 && cashExpense.body?.id,
      JSON.stringify(cashExpense.body),
    );
    if (cashExpense.body?.id) createdEntryIds.push(cashExpense.body.id);

    if (cashExpense.body?.cashMovement) {
      check(
        'enlaza el movimiento de caja al turno abierto',
        Boolean(cashExpense.body.cashMovement.sessionId),
      );
    } else {
      skip(
        'enlaza el movimiento de caja',
        'no hay turno de caja abierto en este entorno',
      );
    }

    // -----------------------------------------------------------------------
    // Ticket con imagen
    // -----------------------------------------------------------------------
    console.log('\n[ticket con imagen]');
    const aiConfig = await client.get('/finance/ai-config');
    const envTarget = readIntelSettings().targets[0];
    const aiReady =
      (aiConfig.status === 200 &&
        aiConfig.body?.isEnabled === true &&
        aiConfig.body?.hasKey === true) ||
      Boolean(envTarget?.apiKey);

    if (!aiReady) {
      skip('lee un ticket con imagen', 'no hay proveedor de IA configurado');
    } else {
      const png = await sharp(
        Buffer.from(
          `<svg width="720" height="480" xmlns="http://www.w3.org/2000/svg">
            <rect width="720" height="480" fill="white"/>
            <text x="40" y="70" font-size="34" font-family="Arial">TIENDA DEMO</text>
            <text x="40" y="130" font-size="24" font-family="Arial">Ticket de prueba</text>
            <text x="40" y="180" font-size="24" font-family="Arial">Cafe molido 1 kg</text>
            <text x="520" y="180" font-size="24" font-family="Arial">$ 250.00</text>
            <text x="40" y="230" font-size="24" font-family="Arial">Leche 12 pzas</text>
            <text x="520" y="230" font-size="24" font-family="Arial">$ 300.00</text>
            <text x="40" y="300" font-size="26" font-family="Arial">Subtotal: $ 550.00</text>
            <text x="40" y="340" font-size="26" font-family="Arial">IVA: $ 88.00</text>
            <text x="40" y="380" font-size="30" font-family="Arial">TOTAL: $ 638.00</text>
            <text x="40" y="430" font-size="22" font-family="Arial">Muchas gracias</text>
          </svg>`,
        ),
      )
        .png()
        .toBuffer();

      const presign = await client.post('/finance/receipts/presign', {
        contentType: 'image/png',
        size: png.length,
      });
      check('firma la subida a R2', presign.status === 201 && presign.body?.uploadUrl);

      const upload = await fetch(presign.body.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'image/png' },
        body: png,
      });
      check('sube la imagen a R2', upload.ok, String(upload.status));

      const receipt = await client.post('/finance/receipts', {
        documentKey: presign.body.key,
        mimeType: 'image/png',
      });
      check('registra el ticket', receipt.status === 201 && receipt.body?.id);
      if (receipt.body?.id) createdReceiptIds.push(receipt.body.id);

      const extracted = await client.post(
        `/finance/receipts/${receipt.body?.id}/extract`,
      );
      check(
        'la IA extrae los datos del ticket',
        extracted.status === 201 || extracted.status === 200,
        JSON.stringify(extracted.body),
      );

      if (extracted.status < 300 && extracted.body?.extraction) {
        const data = extracted.body.extraction;
        const total = Number(data.total ?? 0);
        check('extrae un total mayor a cero', total > 0, String(data.total));

        const approved = await client.post(
          `/finance/receipts/${receipt.body.id}/approve`,
          {
            kind: 'EXPENSE',
            issueDate: data.issuedAt ?? '2024-03-12',
            description: `${MARKER} ticket imagen`,
            total,
            tax: Number(data.tax ?? 0),
            ieps: Number(data.iepsPrinted ?? 0),
            categoryId: extracted.body.mapping?.categoryId ?? cogs.id,
            accountId: bank.id,
          },
        );
        check(
          'aprueba el ticket y crea el gasto',
          (approved.status === 201 || approved.status === 200) &&
            Boolean(approved.body?.id),
          JSON.stringify(approved.body),
        );
        check(
          'guarda el IEPS del ticket',
          Number(approved.body?.ieps ?? 0) ===
            Number(data.iepsPrinted ?? 0),
          String(approved.body?.ieps),
        );
        if (approved.body?.id) createdEntryIds.push(approved.body.id);
      }
    }

    // -----------------------------------------------------------------------
    // Ticket PDF
    // -----------------------------------------------------------------------
    console.log('\n[ticket PDF]');
    const pdfPath = process.env.FINANCE_PDF_FIXTURE;
    if (!pdfPath) {
      skip('lee un ticket PDF real', 'define FINANCE_PDF_FIXTURE con un PDF');
    } else {
      const pdf = await readFile(pdfPath);
      const presign = await client.post('/finance/receipts/presign', {
        contentType: 'application/pdf',
        size: pdf.length,
      });
      const upload = await fetch(presign.body.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/pdf' },
        body: pdf,
      });
      const receipt = await client.post('/finance/receipts', {
        documentKey: presign.body.key,
        mimeType: 'application/pdf',
      });
      if (receipt.body?.id) createdReceiptIds.push(receipt.body.id);

      const extracted = await client.post(
        `/finance/receipts/${receipt.body?.id}/extract`,
      );
      check(
        'la IA extrae los datos del PDF',
        extracted.status < 300 && Boolean(extracted.body?.extraction),
        JSON.stringify(extracted.body),
      );
    }

    // -----------------------------------------------------------------------
    // P&L e IVA
    // -----------------------------------------------------------------------
    console.log('\n[P&L e IVA]');
    const pnl = await client.get(
      `/finance/reports/pnl?from=${period.from}&to=${period.to}`,
    );
    const iva = await client.get(
      `/finance/reports/iva?from=${period.from}&to=${period.to}`,
    );

    check('P&L responde', pnl.status === 200, String(pnl.status));
    if (pnl.status === 200) {
      const expected =
        pnl.body.revenue.net +
        pnl.body.revenue.otherIncome -
        pnl.body.cogs.total -
        pnl.body.opex -
        pnl.body.payroll -
        pnl.body.taxes;
      check(
        'la utilidad cuadra con el P&L',
        Math.abs(pnl.body.utility - expected) < 0.02,
        `${pnl.body.utility} vs ${expected}`,
      );
    }

    check('IVA responde', iva.status === 200, String(iva.status));
    if (iva.status === 200) {
      check(
        'IVA a pagar = trasladado − acreditable',
        Math.abs(iva.body.payable - (iva.body.transferred - iva.body.creditable)) <
          0.02,
        `${iva.body.payable}`,
      );
    }
  } finally {
    // Limpieza: anula los movimientos y borra los tickets creados.
    for (const id of createdEntryIds) {
      await prisma.financeEntry
        .update({ where: { id }, data: { status: 'VOID' } })
        .catch(() => undefined);
    }
    if (createdReceiptIds.length) {
      await prisma.aiDocument.deleteMany({
        where: { id: { in: createdReceiptIds } },
      });
    }
    await prisma.financeEntry.deleteMany({
      where: { description: { startsWith: MARKER } },
    });

    await app.close();
  }

  console.log(
    `\n${passes + failures + skips} comprobaciones · ${passes} PASS · ${failures} FAIL · ${skips} SKIP`,
  );
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error('Error inesperado:', error);
  process.exitCode = 1;
});
