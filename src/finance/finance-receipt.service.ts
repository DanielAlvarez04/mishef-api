import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AiDocumentStatus, FinanceEntryKind, Prisma } from '@prisma/client';
import { createDecipheriv, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';

import { readIntelSettings } from '../intel/intel.config';
import { OpenAiCompatibleClient } from '../intel/providers/openai-compatible.client';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import {
  getR2Object,
  presignGetUrl,
  presignPutUrl,
  buildTicketObjectKey,
  type ImageContentType,
} from '../uploads/r2';
import {
  ApproveFinanceReceiptDto,
  CreateFinanceReceiptDto,
  PresignFinanceReceiptDto,
} from './dto/finance.dto';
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

const optionalConfidence = z.preprocess(
  (value) => (value === null || value === '' ? undefined : value),
  z.coerce.number().min(0).max(1).optional(),
);

const lineSchema = z.object({
  description: z.string().trim().min(1),
  quantity: z.coerce.number().optional(),
  unit: optionalText,
  unitPrice: optionalNumber,
  lineTotal: z.coerce.number(),
  taxRate: optionalNumber,
  tax: optionalNumber,
});

const receiptSchema = z.object({
  documentType: optionalText,
  merchantName: optionalText,
  rfc: optionalText,
  folio: optionalText,
  issuedAt: optionalText,
  currency: optionalText,
  lines: z.array(lineSchema).default([]),
  subtotal: optionalNumber,
  discounts: optionalNumber,
  tax: optionalNumber,
  total: optionalNumber,
  paymentMethod: optionalText,
  confidence: optionalConfidence,
});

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
      uploadUrl: await presignPutUrl(key, contentType),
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
    const resolved = await this.resolveAiTarget(organizationId, isPdf);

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
      const original = await getR2Object(document.r2Key);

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
              maxTokens: 3500,
              prompt: [
                'Eres un extractor de tickets y facturas de gastos de un restaurante mexicano.',
                'Devuelve SOLO un objeto JSON válido, sin Markdown ni explicaciones.',
                'Forma:',
                '{"documentType":"receipt|invoice|ticket","merchantName":"...","rfc":"...","folio":"...","issuedAt":"YYYY-MM-DD","currency":"MXN","lines":[{"description":"...","quantity":1,"unit":"PZA|KG|G|L|ML","unitPrice":0,"lineTotal":0,"taxRate":0.16,"tax":0}],"subtotal":0,"discounts":0,"tax":0,"total":0,"paymentMethod":"CASH|CARD|TRANSFER|OTHER","confidence":0.9}',
                'El ticket puede ser una nota de venta o una factura. No inventes datos: usa null cuando no aparezcan.',
                'issuedAt: usa solo la fecha de compra impresa. DD/MM/AA se interpreta con el día primero: 04/02/22 = 2022-02-04.',
                'No uses direcciones, vencimientos de tarjeta, folios ni números de autorización como fecha.',
                'Los importes son los del ticket; si el ticket ya incluye IVA, lineTotal es el importe pagado por la línea.',
                'Incluye todas las líneas de producto. No incluyas IVA, subtotal, total, cambio, propina ni encabezados como productos.',
                'La suma de lineTotal debe coincidir con total; si no coincide, baja confidence.',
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

      const confidence =
        parsed.confidence ??
        (parsed.total !== undefined ? 0.6 : 0.3);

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

      throw new BadRequestException(
        'No se pudo leer el ticket. Revisa la imagen o captúralo manualmente.',
      );
    }
  }

  private async resolveAiTarget(
    organizationId: string,
    isPdf: boolean,
  ): Promise<{ baseUrl: string; apiKey: string; model: string } | null> {
    const env = readIntelSettings();
    const envTarget = env.targets[0];
    const config = await this.prisma.aiProviderConfig.findUnique({
      where: { organizationId },
    });

    if (config?.isEnabled && config.baseUrl && config.model) {
      const apiKey =
        (config.apiKeyEncrypted
          ? this.decryptKey(config.apiKeyEncrypted)
          : null) ?? envTarget?.apiKey;

      if (apiKey) {
        const model = isPdf
          ? process.env.INTEL_PDF_MODEL?.trim() ||
            config.visionModel ||
            config.model
          : config.visionModel || config.model;

        return { baseUrl: config.baseUrl, apiKey, model };
      }
    }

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

  /**
   * Descifra la clave BYOK de la organización.
   *
   * Formato `v1:{iv}:{tag}:{ciphertext}` (AES-256-GCM). La clave vive en
   * `AI_TOKEN_ENCRYPTION_KEY`; si no existe, se reutiliza la de Mercado Pago
   * para no duplicar secretos en despliegues existentes. Si no se puede
   * descifrar, se cae a la clave de plataforma.
   */
  private decryptKey(payload: string): string | null {
    const raw =
      process.env.AI_TOKEN_ENCRYPTION_KEY ??
      process.env.MP_TOKEN_ENCRYPTION_KEY;

    if (!raw) return null;

    const key = Buffer.from(raw, 'base64');
    if (key.length !== 32) return null;

    const [version, ivB64, tagB64, ciphertextB64] = payload.split(':');
    if (version !== 'v1' || !ivB64 || !tagB64 || !ciphertextB64) return null;

    try {
      const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(ivB64, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));

      return Buffer.concat([
        decipher.update(Buffer.from(ciphertextB64, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      return null;
    }
  }

  private async assertQuota(organizationId: string) {
    const config = await this.prisma.aiProviderConfig.findUnique({
      where: { organizationId },
      select: { monthlyTokenLimit: true },
    });

    if (!config?.monthlyTokenLimit) return;

    const start = new Date();
    start.setDate(1);
    start.setHours(0, 0, 0, 0);

    const usage = await this.prisma.aiUsage.aggregate({
      where: { organizationId, day: { gte: start } },
      _sum: { tokensIn: true, tokensOut: true },
    });

    const used =
      (usage._sum.tokensIn ?? 0) + (usage._sum.tokensOut ?? 0);

    if (used >= config.monthlyTokenLimit) {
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
