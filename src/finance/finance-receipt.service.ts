import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AiDocumentStatus, FinanceEntryKind, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';

import { readIntelSettings } from '../intel/intel.config';
import { OpenAiCompatibleClient } from '../intel/providers/openai-compatible.client';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import {
  buildTicketObjectKey,
  getR2Object,
  presignGetUrl,
  presignPrivatePutUrl,
  type ImageContentType,
} from '../uploads/r2';
import {
  ApproveFinanceReceiptDto,
  ClassifyFinanceReceiptDto,
  CreateFinanceReceiptDto,
  PresignFinanceReceiptDto,
} from './dto/finance.dto';
import { suggestFinanceCategory } from './finance-mapping';
import { FinanceService } from './finance.service';

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const PDF_TYPE = 'application/pdf';
const MAX_BYTES = 10 * 1024 * 1024;

const optionalText = z.preprocess(
  (value) =>
    typeof value === 'string'
      ? value.trim() || undefined
      : value === null
        ? undefined
        : value,
  z.string().optional(),
);

const optionalNumber = z.preprocess(
  (value) => (value === null || value === '' ? undefined : value),
  z.coerce.number().nonnegative().optional(),
);

/** Para líneas de descuento: el IVA puede venir negativo. */
const optionalSignedNumber = z.preprocess(
  (value) => (value === null || value === '' ? undefined : value),
  z.coerce.number().optional(),
);

const optionalConfidence = z.preprocess(
  (value) => (value === null || value === '' ? undefined : value),
  z.coerce.number().min(0).max(1).optional(),
);

const lineSchema = z.object({
  description: z.string().trim().min(1),
  quantity: z.coerce.number().optional(),
  unit: optionalText,
  unitPrice: optionalSignedNumber,
  lineTotal: z.coerce.number(),
  taxRate: optionalSignedNumber,
  tax: optionalSignedNumber,
});

const taxLineSchema = z.object({
  label: z.string().trim().min(1),
  amount: z.coerce.number(),
});

const receiptSchema = z.object({
  documentType: optionalText,
  merchantName: optionalText,
  rfc: optionalText,
  folio: optionalText,
  issuedAt: optionalText,
  issuedAtRaw: optionalText,
  currency: optionalText,
  lines: z.array(lineSchema).default([]),
  subtotal: optionalNumber,
  subtotalPrinted: optionalNumber,
  discounts: optionalNumber,
  tax: optionalNumber,
  ivaPrinted: optionalNumber,
  iepsPrinted: optionalNumber,
  taxLabel: optionalText,
  taxLines: z.array(taxLineSchema).default([]),
  total: optionalNumber,
  totalPrinted: optionalNumber,
  paymentMethod: optionalText,
  confidence: optionalConfidence,
});

const MONTHS: Record<string, number> = {
  enero: 1,
  febrero: 2,
  marzo: 3,
  abril: 4,
  mayo: 5,
  junio: 6,
  julio: 7,
  agosto: 8,
  septiembre: 9,
  setiembre: 9,
  octubre: 10,
  noviembre: 11,
  diciembre: 12,
};

const round2 = (value: number) =>
  Math.round((value + Number.EPSILON) * 100) / 100;

function isoDate(year: number, month: number, day: number): string | null {
  if (!year || !month || !day) return null;

  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Corrige la fecha con el texto impreso.
 *
 * El modelo de visión a veces convierte mal `06/05/22`; si copiamos la fecha
 * literal, aquí la interpretamos siempre con el día primero.
 */
function parsePrintedDate(raw: string | undefined): string | null {
  if (!raw) return null;

  const text = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

  const iso = text.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (iso) {
    return isoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }

  const numeric = text.match(/\b(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})\b/);
  if (numeric) {
    const day = Number(numeric[1]);
    const month = Number(numeric[2]);
    let year = Number(numeric[3]);
    if (year < 100) year += 2000;
    return isoDate(year, month, day);
  }

  const named = text.match(
    /\b(\d{1,2})\s+de\s+([a-z]+)\s+(?:del?\s+)?(\d{4})\b/,
  );
  if (named) {
    const day = Number(named[1]);
    const month = MONTHS[named[2]];
    if (month) return isoDate(Number(named[3]), month, day);
  }

  return null;
}

const HEADER_LINE =
  /^(tda\s*[:#]|op#|te#|tr#|tc#|ticket\s*#|folio|cajero|caja|fecha|hora|rfc|tel[eé]fono|direcci[oó]n|art[ií]culos\s+vendidos|total\b|subtotal\b|iva\b|ieps\b|cambio\b|efectivo\b|propina\b|pago\b|tarjeta\b)/i;

function isHeaderLine(description: string): boolean {
  return HEADER_LINE.test(description.trim());
}

function stripJson(content: string): string {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');

  return start >= 0 && end > start
    ? content.slice(start, end + 1)
    : content.trim();
}

function dayKey(date = new Date()): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

@Injectable()
export class FinanceReceiptService {
  private readonly logger = new Logger(FinanceReceiptService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly client: OpenAiCompatibleClient,
    private readonly finance: FinanceService,
  ) {}

  async presignForOrganization(
    organizationId: string,
    dto: PresignFinanceReceiptDto,
  ) {
    const contentType = dto.contentType.trim().toLowerCase();
    const isImage = IMAGE_TYPES.has(contentType);
    const isPdf = contentType === PDF_TYPE;

    if (!isImage && !isPdf) {
      throw new BadRequestException('Usa una imagen JPG/PNG/WebP o un PDF');
    }

    if ((dto.size ?? 0) > MAX_BYTES) {
      throw new BadRequestException('El archivo supera el máximo de 10 MB');
    }

    await this.storage.assertWithinLimit(organizationId, dto.size ?? 0);

    const key = isImage
      ? buildTicketObjectKey(
          organizationId,
          contentType as ImageContentType,
        )
      : `${organizationId}/tickets/${randomUUID()}.pdf`;

    return {
      key,
      contentType,
      uploadUrl: await presignPrivatePutUrl(key, contentType),
    };
  }

  async createReceipt(
    organizationId: string,
    userId: string,
    dto: CreateFinanceReceiptDto,
  ) {
    if (!dto.documentKey.startsWith(`${organizationId}/tickets/`)) {
      throw new BadRequestException('El archivo no pertenece a este negocio');
    }

    const mimeType =
      dto.mimeType?.trim().toLowerCase() ||
      (dto.documentKey.endsWith('.pdf') ? PDF_TYPE : 'image/jpeg');

    if (!IMAGE_TYPES.has(mimeType) && mimeType !== PDF_TYPE) {
      throw new BadRequestException('Formato de archivo no soportado');
    }

    const document = await this.prisma.aiDocument.create({
      data: {
        organizationId,
        r2Key: dto.documentKey,
        mimeType,
        documentType: 'FINANCE_RECEIPT',
        status: AiDocumentStatus.UPLOADED,
      },
    });

    await this.prisma.auditLog.create({
      data: {
        organizationId,
        userId,
        action: 'FINANCE_RECEIPT_UPLOADED',
        entity: 'AiDocument',
        entityId: document.id,
        newValues: { r2Key: dto.documentKey, mimeType },
      },
    });

    return this.getReceipt(organizationId, document.id);
  }

  async listReceipts(organizationId: string) {
    const documents = await this.prisma.aiDocument.findMany({
      where: {
        organizationId,
        documentType: 'FINANCE_RECEIPT',
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return Promise.all(
      documents.map(async (document) => ({
        ...document,
        documentUrl: await presignGetUrl(document.r2Key).catch(() => null),
      })),
    );
  }

  async getReceipt(organizationId: string, id: string) {
    const document = await this.prisma.aiDocument.findFirst({
      where: { id, organizationId, documentType: 'FINANCE_RECEIPT' },
    });

    if (!document) throw new NotFoundException('Ticket no encontrado');

    return {
      ...document,
      documentUrl: await presignGetUrl(document.r2Key).catch(() => null),
    };
  }

  async classify(
    organizationId: string,
    dto: ClassifyFinanceReceiptDto,
  ) {
    if (!dto.documentKey.startsWith(`${organizationId}/tickets/`)) {
      throw new BadRequestException('El archivo no pertenece a este negocio');
    }

    const mimeType =
      dto.mimeType?.trim().toLowerCase() ||
      (dto.documentKey.endsWith('.pdf') ? PDF_TYPE : 'image/jpeg');
    const isPdf = mimeType === PDF_TYPE;
    const resolved = await this.resolveAiTarget(isPdf);

    if (!resolved) {
      throw new ServiceUnavailableException(
        'La organización no tiene un modelo de IA configurado',
      );
    }

    await this.assertQuota(organizationId);

    try {
      const original = await getR2Object(dto.documentKey, 'private');

      if (!original) {
        throw new BadRequestException('No se pudo leer el archivo de R2');
      }

      let dataUri: string;

      if (isPdf) {
        dataUri = `data:application/pdf;base64,${original.toString('base64')}`;
      } else {
        const image = await sharp(original)
          .rotate()
          .resize({ width: 1400, withoutEnlargement: true })
          .jpeg({ quality: 78 })
          .toBuffer();
        dataUri = `data:image/jpeg;base64,${image.toString('base64')}`;
      }

      const completion = await this.client.completeDocument({
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
        model: resolved.model,
        dataUri,
        maxTokens: 220,
        prompt: [
          'Clasifica este ticket para un restaurante mexicano.',
          'Devuelve SOLO JSON: {"kind":"purchase|expense","confidence":0.0,"reason":"..."}',
          'Usa "purchase" si es un ticket de supermercado, mayorista o proveedor con líneas de productos/insumos que entran al inventario (Bodega Aurrera, Walmart, La Comer, HEB, Soriana, proveedor local).',
          'Usa "expense" si es un gasto operativo sin inventario: renta, luz, agua, internet, mantenimiento, publicidad, servicios, comidas, papelería, etc.',
          'Si hay duda, usa "expense" y baja la confianza por debajo de 0.5.',
        ].join(' '),
      });

      if (!completion.content) {
        return {
          kind: 'expense' as const,
          confidence: 0,
          reason: 'El modelo no devolvió una clasificación',
        };
      }

      const parsed = JSON.parse(stripJson(completion.content)) as {
        kind?: string;
        confidence?: number;
        reason?: string;
      };
      const kind = parsed.kind === 'purchase' ? 'purchase' : 'expense';
      const confidence =
        typeof parsed.confidence === 'number' &&
        parsed.confidence >= 0 &&
        parsed.confidence <= 1
          ? parsed.confidence
          : 0.5;

      return {
        kind,
        confidence,
        reason: parsed.reason?.trim() || null,
      };
    } catch (error) {
      this.logger.warn(
        `No se pudo clasificar el ticket: ${
          error instanceof Error ? error.message : 'error desconocido'
        }`,
      );

      return {
        kind: 'expense' as const,
        confidence: 0,
        reason: 'No se pudo clasificar; se tratará como gasto',
      };
    }
  }

  async extract(organizationId: string, userId: string, id: string) {
    const document = await this.prisma.aiDocument.findFirst({
      where: { id, organizationId, documentType: 'FINANCE_RECEIPT' },
    });

    if (!document) throw new NotFoundException('Ticket no encontrado');

    if (document.financeEntryId) {
      throw new ConflictException('El ticket ya fue aprobado');
    }

    if (
      document.status === AiDocumentStatus.EXTRACTED &&
      document.extractedJson
    ) {
      return this.getReceipt(organizationId, id);
    }

    const isPdf = document.mimeType === PDF_TYPE;
    const resolved = await this.resolveAiTarget(isPdf);

    if (!resolved) {
      throw new ServiceUnavailableException(
        'La organización no tiene un modelo de IA configurado',
      );
    }

    await this.assertQuota(organizationId);

    await this.prisma.aiDocument.update({
      where: { id },
      data: { status: AiDocumentStatus.PROCESSING, error: null },
    });

    try {
      const original = await getR2Object(document.r2Key, 'private');

      if (!original) {
        throw new BadRequestException('No se pudo leer el archivo de R2');
      }

      let dataUri: string;

      if (isPdf) {
        dataUri = `data:application/pdf;base64,${original.toString('base64')}`;
      } else {
        const image = await sharp(original)
          .rotate()
          .resize({ width: 1800, withoutEnlargement: true })
          .jpeg({ quality: 82 })
          .toBuffer();
        dataUri = `data:image/jpeg;base64,${image.toString('base64')}`;
      }

      const completion = await (async () => {
        let lastError: unknown = null;

        for (let attempt = 1; attempt <= 2; attempt += 1) {
          try {
            return await this.client.completeDocument({
              baseUrl: resolved.baseUrl,
              apiKey: resolved.apiKey,
              model: resolved.model,
              dataUri,
              maxTokens: 6000,
              prompt: [
                'Eres un extractor de tickets y facturas de gastos de un restaurante mexicano.',
                'Devuelve SOLO un objeto JSON válido, sin Markdown ni explicaciones.',
                'Forma:',
                '{"documentType":"receipt|invoice|ticket","merchantName":"...","rfc":"...","folio":"...","issuedAt":"YYYY-MM-DD","currency":"MXN","lines":[{"description":"...","quantity":1,"unit":"PZA|KG|G|L|ML","unitPrice":0,"lineTotal":0,"taxRate":0.16,"tax":0}],"subtotal":0,"subtotalPrinted":0,"discounts":0,"tax":0,"ivaPrinted":0,"iepsPrinted":0,"taxLabel":"IVA|IEPS|BOTH|NONE","taxLines":[{"label":"IVA","amount":0}],"total":0,"totalPrinted":0,"paymentMethod":"CASH|CARD|TRANSFER|OTHER","confidence":0.9}',
                'El ticket puede ser una nota de venta o una factura. No inventes datos: usa null cuando no aparezcan.',
                'issuedAt: usa solo la fecha de compra impresa. El formato es AAAA-MM-DD. Si dice "6 DE MAYO DEL 2022" o "06/05/22", issuedAt = "2022-05-06": año 2022, mes 05, día 06. El número antes de "DE" es el día; no uses el mes como día. Si ves "06/05/22", no pongas 2022-05-05.',
                'issuedAtRaw: siempre incluye la fecha impresa literal, por ejemplo "06/05/22" o "6 DE MAYO DEL 2022". Si no hay fecha, usa null. No la conviertas; solo cópiala.',
                'No uses direcciones, vencimientos de tarjeta, folios ni números de autorización como fecha.',
                'total: usa el TOTAL impreso en el ticket, no la suma de las líneas. Si no aparece, usa la suma y baja confidence.',
                'tax: es SOLO el IVA impreso. Busca la línea "IVA" y copia su importe. Si hay "IEPS", no lo sumes. Ejemplo exacto: "IVA 16.0% $ 33.62 $ 5.38" e "IEPS 8.0% $ 83.80 $ 6.70" => tax = 5.38, nunca 12.08. El IEPS no es IVA. Si no hay IVA impreso, tax = 0. No calcules 16%.',
                'ivaPrinted: copia el importe de IVA impreso; si no hay, null. iepsPrinted: copia el importe de IEPS impreso; si no hay, null. tax debe ser igual a ivaPrinted cuando exista.',
                'taxLines: copia SOLO las líneas de impuestos impresas, con su etiqueta exacta. Ejemplo: "IVA 16.0% $ 33.62 $ 5.38" e "IEPS 8.0% $ 83.80 $ 6.70" => taxLines [{"label":"IVA","amount":5.38},{"label":"IEPS","amount":6.70}]. Nunca pongas la suma en el IVA.',
                'subtotalPrinted: copia el SUBTOTAL impreso; si no hay, null. totalPrinted: copia el TOTAL impreso; si no hay, null.',
                'taxLabel: "IVA" si el ticket solo muestra IVA; "IEPS" si solo muestra IEPS; "BOTH" si muestra IVA e IEPS; "NONE" si no muestra impuestos. Si taxLabel es IEPS o NONE, tax = 0 e ivaPrinted = null. No pongas el IEPS en ivaPrinted.',
                'subtotal: solo si el ticket imprime "SUBTOTAL". Si no aparece, omítelo; no pongas el total como subtotal.',
                'Los importes son los del ticket; si el ticket ya incluye IVA, lineTotal es el importe pagado por la línea.',
                'Incluye TODAS las líneas de producto, incluso las de importe 0 y las de descuento. No omitas descuentos ni promociones. No agrupes productos repetidos: cada renglón es una línea.',
                'No incluyas encabezados ni datos de control como líneas: TDA, OP#, TE#, TR#, TC#, cajero, caja, fecha, hora, folio, RFC, dirección, teléfono, "ARTICULOS VENDIDOS", "TOTAL", "IVA", "IEPS", "CAMBIO", "EFECTIVO", "PROPINA" ni "PAGO". Si una línea no tiene un producto y un precio, no la incluyas.',
                'Si un renglón tiene descuento, usa el importe neto en lineTotal. Si el ticket muestra un descuento global (p. ej. "Compra 2/3 gratis 1/2 @ -87.50"), ponlo en discounts como 87.50 y no agregues además una línea negativa por ese descuento.',
                'paymentMethod: efectivo = CASH; débito/crédito/tarjeta = CARD; transferencia = TRANSFER.',
                'rfc: solo el RFC de 12-13 caracteres; no pongas el nombre del negocio ni la dirección.',
                'Si la suma de lineTotal no coincide con total, conserva el total impreso y baja confidence a 0.3 o menos. Si el ticket dice "ARTICULOS VENDIDOS N" y extraes menos de N líneas, baja confidence a 0.4 o menos.',
              ].join(' '),
            });
          } catch (error) {
            lastError = error;

            if (attempt === 2) break;

            this.logger.warn(
              `Lectura de ticket falló (intento ${attempt}); se reintenta una vez.`,
            );

            await new Promise((resolve) => setTimeout(resolve, 400));
          }
        }

        throw lastError;
      })();

      if (!completion.content) {
        throw new BadRequestException('El modelo no devolvió contenido');
      }

      const parsed = receiptSchema.parse(
        JSON.parse(stripJson(completion.content)),
      );

      const printedDate = parsePrintedDate(parsed.issuedAtRaw);
      if (printedDate) parsed.issuedAt = printedDate;

      const ivaLine = parsed.taxLines.find(
        (line) => /iva/i.test(line.label) && !/ieps/i.test(line.label),
      );
      const iepsLine = parsed.taxLines.find((line) =>
        /ieps/i.test(line.label),
      );

      // Si el modelo devolvió líneas de impuestos, son la fuente de verdad:
      // nunca arrastramos un ivaPrinted que incluya IEPS. El IVA y el IEPS se
      // toman de su propia etiqueta y no se suman entre sí.
      if (parsed.taxLines.length > 0) {
        parsed.ivaPrinted = ivaLine?.amount;
        parsed.iepsPrinted = iepsLine?.amount;
      }

      const taxLabel = parsed.taxLabel?.trim().toUpperCase();
      if (parsed.ivaPrinted !== undefined) {
        // Hay una línea de IVA explícita: manda sobre la etiqueta global.
        parsed.tax = parsed.ivaPrinted;
      } else if (taxLabel === 'IEPS' || taxLabel === 'NONE') {
        parsed.tax = 0;
        parsed.ivaPrinted = undefined;
      } else if (parsed.taxLines.length > 0) {
        parsed.tax = 0;
      }

      if (parsed.totalPrinted !== undefined) {
        parsed.total = parsed.totalPrinted;
      }

      const total = parsed.total;
      let tax = parsed.tax ?? 0;
      const ieps = parsed.iepsPrinted ?? 0;
      let subtotal = parsed.subtotalPrinted ?? parsed.subtotal;

      // El modelo suele poner el total como subtotal. Si hay impuestos y ambos
      // coinciden, el subtotal real es total − IVA − IEPS.
      if (
        subtotal === undefined ||
        (total !== undefined &&
          Math.abs(subtotal - total) < 0.01 &&
          tax + ieps > 0)
      ) {
        if (total !== undefined) subtotal = total - tax - ieps;
      }

      if (subtotal !== undefined) parsed.subtotal = round2(subtotal);

      // Si el modelo sumó IVA + IEPS dentro de `tax`, el subtotal + tax ya
      // cuadra con el total y el IEPS quedaría contado dos veces. En ese caso
      // el IVA real es tax − IEPS.
      if (
        parsed.taxLines.length === 0 &&
        total !== undefined &&
        parsed.subtotal !== undefined &&
        ieps > 0 &&
        Math.abs(parsed.subtotal + tax - total) < 0.05 &&
        Math.abs(parsed.subtotal + tax + ieps - total) > 0.05
      ) {
        const corrected = round2(tax - ieps);
        if (corrected >= 0) {
          tax = corrected;
          parsed.tax = corrected;
        }
      }

      // Si subtotal + IVA + IEPS no cuadra con el total impreso, bajamos la
      // confianza para que el formulario pida revisión.
      if (
        total !== undefined &&
        parsed.subtotal !== undefined &&
        tax + ieps > 0 &&
        Math.abs(parsed.subtotal + tax + ieps - total) > 0.05
      ) {
        parsed.confidence = Math.min(parsed.confidence ?? 0.5, 0.5);
      }

      parsed.lines = parsed.lines.filter(
        (line) => !isHeaderLine(line.description),
      );

      const confidence =
        parsed.confidence ??
        (parsed.total !== undefined ? 0.6 : 0.3);

      const [supplier, categories] = await Promise.all([
        this.suggestSupplier(organizationId, parsed),
        this.prisma.financeCategory.findMany({
          where: { organizationId, isActive: true },
          select: { id: true, name: true, group: true },
        }),
      ]);

      const mapping = {
        supplierId: supplier?.id ?? null,
        supplierName: supplier?.name ?? null,
        ...suggestFinanceCategory(
          [
            parsed.merchantName ?? '',
            ...parsed.lines.map((line) => line.description),
          ].join(' '),
          categories,
        ),
      };

      const updated = await this.prisma.aiDocument.update({
        where: { id },
        data: {
          status: AiDocumentStatus.EXTRACTED,
          extractedJson: parsed as Prisma.InputJsonValue,
          model: resolved.model,
          tokensIn: completion.tokensIn ?? null,
          tokensOut: completion.tokensOut ?? null,
          confidence: new Prisma.Decimal(confidence),
          error: null,
        },
      });

      await this.prisma.aiUsage.upsert({
        where: {
          organizationId_day_feature_model: {
            organizationId,
            day: dayKey(),
            feature: 'FINANCE_TICKET',
            model: resolved.model,
          },
        },
        create: {
          organizationId,
          day: dayKey(),
          feature: 'FINANCE_TICKET',
          model: resolved.model,
          requests: 1,
          tokensIn: completion.tokensIn ?? 0,
          tokensOut: completion.tokensOut ?? 0,
        },
        update: {
          requests: { increment: 1 },
          tokensIn: { increment: completion.tokensIn ?? 0 },
          tokensOut: { increment: completion.tokensOut ?? 0 },
        },
      });

      await this.prisma.auditLog.create({
        data: {
          organizationId,
          userId,
          action: 'FINANCE_RECEIPT_EXTRACTED',
          entity: 'AiDocument',
          entityId: id,
          newValues: {
            model: resolved.model,
            confidence,
            total: parsed.total ?? null,
          },
        },
      });

      return {
        ...updated,
        documentUrl: await presignGetUrl(updated.r2Key).catch(() => null),
        extraction: parsed,
        mapping,
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Error desconocido';

      await this.prisma.aiDocument.update({
        where: { id },
        data: {
          status: AiDocumentStatus.FAILED,
          error: message.slice(0, 500),
        },
      });

      this.logger.warn(`No se pudo leer el ticket ${id}: ${message}`);

      if (/respondió\s+(401|403|429|5\d\d)/i.test(message)) {
        throw new ServiceUnavailableException(
          'La IA no está disponible en este momento. Intenta más tarde o captura el gasto manualmente.',
        );
      }

      throw new BadRequestException(
        'No se pudo leer el ticket. Revisa la imagen o captúralo manualmente.',
      );
    }
  }

  private async suggestSupplier(
    organizationId: string,
    parsed: { merchantName?: string; rfc?: string },
  ) {
    const conditions: Prisma.SupplierWhereInput[] = [];

    if (parsed.merchantName) {
      conditions.push(
        { name: { equals: parsed.merchantName, mode: 'insensitive' } },
        { aliases: { has: parsed.merchantName } },
      );
    }

    if (parsed.rfc) {
      conditions.push({
        rfc: { equals: parsed.rfc, mode: 'insensitive' },
      });
    }

    if (conditions.length === 0) return null;

    return this.prisma.supplier.findFirst({
      where: {
        organizationId,
        isActive: true,
        OR: conditions,
      },
      select: { id: true, name: true },
    });
  }

  private async resolveAiTarget(
    isPdf: boolean,
  ): Promise<{ baseUrl: string; apiKey: string; model: string } | null> {
    const env = readIntelSettings();
    const envTarget = env.targets[0];

    if (!envTarget) return null;

    const model = isPdf
      ? process.env.INTEL_PDF_MODEL?.trim() || envTarget.model
      : process.env.INTEL_VISION_MODEL?.trim() || envTarget.model;

    return {
      baseUrl: envTarget.baseUrl,
      apiKey: envTarget.apiKey,
      model,
    };
  }

  private async assertQuota(organizationId: string) {
    const limit = readIntelSettings().monthlyTokenLimit;

    if (!limit) return;

    const start = new Date();
    start.setDate(1);
    start.setHours(0, 0, 0, 0);

    const usage = await this.prisma.aiUsage.aggregate({
      where: { organizationId, day: { gte: start } },
      _sum: { tokensIn: true, tokensOut: true },
    });

    const used =
      (usage._sum.tokensIn ?? 0) + (usage._sum.tokensOut ?? 0);

    if (used >= limit) {
      throw new ServiceUnavailableException(
        'La cuota mensual de IA de la organización está agotada',
      );
    }
  }

  async approve(
    organizationId: string,
    branchId: string | null,
    userId: string,
    id: string,
    dto: ApproveFinanceReceiptDto,
  ) {
    const document = await this.prisma.aiDocument.findFirst({
      where: { id, organizationId, documentType: 'FINANCE_RECEIPT' },
    });

    if (!document) throw new NotFoundException('Ticket no encontrado');
    if (document.financeEntryId) {
      throw new ConflictException('El ticket ya fue aprobado');
    }

    if (dto.reference) {
      const duplicate = await this.prisma.financeEntry.findFirst({
        where: {
          organizationId,
          kind: dto.kind ?? FinanceEntryKind.EXPENSE,
          reference: dto.reference.trim(),
          issueDate: new Date(dto.issueDate),
          total: new Prisma.Decimal(dto.total ?? 0),
          status: { not: 'VOID' },
        },
        select: { id: true },
      });

      if (duplicate) {
        throw new ConflictException(
          'Ya existe un gasto con el mismo folio, fecha y total',
        );
      }
    }

    const entry = await this.finance.createEntry(
      { organizationId, branchId },
      userId,
      {
        ...dto,
        kind: dto.kind ?? FinanceEntryKind.EXPENSE,
        documentKey: document.r2Key,
        documentMime: document.mimeType,
      },
    );

    await this.prisma.financeEntry.update({
      where: { id: entry.id },
      data: { source: 'AI_RECEIPT' },
    });

    await this.prisma.aiDocument.update({
      where: { id },
      data: { financeEntryId: entry.id },
    });

    await this.prisma.auditLog.create({
      data: {
        organizationId,
        userId,
        action: 'FINANCE_RECEIPT_APPROVED',
        entity: 'AiDocument',
        entityId: id,
        newValues: { financeEntryId: entry.id },
      },
    });

    return entry;
  }
}
