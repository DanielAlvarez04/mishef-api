import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  AiDocumentStatus,
  InventoryMovementType,
  Prisma,
  PurchaseStatus,
  UnitCode,
} from '@prisma/client';

import { QuantityConverter } from '../common/quantity-converter.service';
import { canonicalUnit, toCanonicalCost } from '../common/units';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import {
  IMAGE_CONTENT_TYPES,
  buildTicketObjectKey,
  normalizeName,
  presignGetUrl,
  presignPrivatePutUrl,
  type ImageContentType,
} from '../uploads/r2';
import {
  ApprovePurchaseDto,
  CreateManualPurchaseDto,
  CreatePurchaseIngredientDto,
  CreateTicketDto,
  PresignTicketDto,
  RejectPurchaseDto,
  ReviewPurchaseDto,
} from './dto/purchases.dto';
import { duplicateOf, purchaseFingerprint } from './purchase-fingerprint';
import { TicketExtractionService } from './ticket-extraction.service';
import { TicketQueueService } from './ticket-queue.service';

interface PurchaseFilters {
  status?: PurchaseStatus;
  supplierId?: string;
  from?: string;
  to?: string;
  search?: string;
}

const CLOSED = new Set<PurchaseStatus>([
  PurchaseStatus.APPROVED,
  PurchaseStatus.REJECTED,
]);

interface PreparedPurchaseItem {
  rawDescription: string;
  ingredientId: string | null;
  quantity: Prisma.Decimal;
  unit: UnitCode;
  sourceQuantity: Prisma.Decimal;
  sourceUnit: UnitCode;
  aliasQuantity: Prisma.Decimal;
  aliasUnit: UnitCode;
  unitCostGross: Prisma.Decimal;
  lineTotalGross: Prisma.Decimal;
  confidence: Prisma.Decimal | null;
  mappingSource: string;
  taxRate: Prisma.Decimal | null;
  taxAmount: Prisma.Decimal | null;
}

interface PurchaseReview {
  data: Prisma.PurchaseUpdateInput;
  preparedItems: PreparedPurchaseItem[] | null;
  hasData: boolean;
  hasItems: boolean;
}

function metaObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

@Injectable()
export class PurchasesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PurchasesService.name);
  private sweepTimer: NodeJS.Timeout | null = null;
  private sweepKickoff: NodeJS.Timeout | null = null;
  private readonly sweeping = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly quantities: QuantityConverter,
    private readonly extraction: TicketExtractionService,
    private readonly queue: TicketQueueService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;

    // Respaldo para tickets que quedaron en PROCESSING porque el worker no
    // estaba disponible. Corre cada minuto y toma los que llevan 5+ minutos.
    this.sweepKickoff = setTimeout(() => {
      void this.recoverStuckPurchases();
    }, 10_000);
    this.sweepTimer = setInterval(() => {
      void this.recoverStuckPurchases();
    }, 60_000);
  }

  onModuleDestroy() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.sweepKickoff) clearTimeout(this.sweepKickoff);
  }

  private runExtraction(organizationId: string, purchaseId: string) {
    if (this.sweeping.has(purchaseId)) return;

    this.sweeping.add(purchaseId);

    void this.extraction
      .extract(organizationId, purchaseId)
      .catch((error) => {
        this.logger.warn(
          `Extracción de respaldo falló para ${purchaseId}: ${
            error instanceof Error ? error.message : 'error desconocido'
          }`,
        );
      })
      .finally(() => {
        this.sweeping.delete(purchaseId);
      });
  }

  private async recoverStuckPurchases() {
    const cutoff = new Date(Date.now() - 5 * 60 * 1000);

    try {
      const stuck = await this.prisma.purchase.findMany({
        where: {
          status: PurchaseStatus.PROCESSING,
          updatedAt: { lt: cutoff },
        },
        select: { id: true, organizationId: true },
        orderBy: { updatedAt: 'asc' },
        take: 10,
      });

      for (const purchase of stuck) {
        this.logger.warn(
          `Ticket ${purchase.id} llevaba 5+ minutos en PROCESSING; reintentando lectura.`,
        );
        this.runExtraction(purchase.organizationId, purchase.id);
      }
    } catch (error) {
      this.logger.warn(
        `No se pudo barrer tickets atascados: ${
          error instanceof Error ? error.message : 'error desconocido'
        }`,
      );
    }
  }

  async presignTicket(organizationId: string, dto: PresignTicketDto) {
    const type = dto.contentType as ImageContentType;

    if (!IMAGE_CONTENT_TYPES[type]) {
      throw new BadRequestException('El ticket debe ser JPEG, PNG o WebP');
    }

    await this.storage.assertWithinLimit(organizationId, dto.size ?? 0);

    const key = buildTicketObjectKey(organizationId, type);

    return {
      key,
      contentType: type,
      uploadUrl: await presignPrivatePutUrl(key, type),
    };
  }

  async createTicket(
    organizationId: string,
    userId: string,
    branchId: string | null,
    dto: CreateTicketDto,
  ) {
    if (!dto.documentKey.startsWith(`${organizationId}/tickets/`)) {
      throw new BadRequestException('El ticket no pertenece a este negocio');
    }

    if (dto.supplierId) {
      await this.assertSupplier(organizationId, dto.supplierId);
    }

    const purchasedAt = dto.purchasedAt
      ? new Date(dto.purchasedAt)
      : new Date();

    if (Number.isNaN(purchasedAt.getTime())) {
      throw new BadRequestException('La fecha del ticket no es válida');
    }

    const purchase = await this.prisma.purchase.create({
      data: {
        organizationId,
        branchId,
        supplierId: dto.supplierId ?? null,
        purchasedAt,
        total:
          dto.total === undefined
            ? new Prisma.Decimal(0)
            : new Prisma.Decimal(dto.total),
        status: PurchaseStatus.PROCESSING,
        documentKey: dto.documentKey,
        documentMime: dto.documentMime ?? 'image/jpeg',
        createdBy: userId,
      },
    });

    await this.prisma.aiDocument.create({
      data: {
        organizationId,
        purchaseId: purchase.id,
        r2Key: dto.documentKey,
        mimeType: dto.documentMime ?? 'image/jpeg',
        status: AiDocumentStatus.UPLOADED,
      },
    });

    await this.audit(organizationId, userId, 'PURCHASE_TICKET_CREATED', purchase.id, {
      documentKey: dto.documentKey,
    });

    const inline =
      process.env.NODE_ENV !== 'production' ||
      process.env.TICKET_EXTRACTION_INLINE === '1';

    if (!inline) {
      const queued = await this.queue.enqueue(purchase.id, organizationId);

      if (!queued) {
        // Si pg-boss no está disponible, no dejamos el ticket colgado en
        // PROCESSING: la extracción de respaldo corre en este proceso.
        this.runExtraction(organizationId, purchase.id);
      }
    } else {
      // En desarrollo (o con TICKET_EXTRACTION_INLINE=1) no hay worker:
      // procesamos aquí para que el ticket no se quede atascado.
      this.runExtraction(organizationId, purchase.id);
    }

    return this.get(organizationId, purchase.id);
  }

  async listIngredients(organizationId: string) {
    return this.prisma.ingredient.findMany({
      where: { organizationId, isActive: true },
      select: { id: true, name: true, displayUnit: true },
      orderBy: { name: 'asc' },
    });
  }

  async createIngredient(
    organizationId: string,
    dto: CreatePurchaseIngredientDto,
  ) {
    const name = dto.name.trim();

    const existing = await this.prisma.ingredient.findFirst({
      where: { organizationId, name },
      select: { id: true },
    });

    if (existing) {
      throw new ConflictException('Ya existe un insumo con ese nombre');
    }

    return this.prisma.ingredient.create({
      data: {
        organizationId,
        name,
        baseUnit: canonicalUnit(dto.displayUnit),
        displayUnit: dto.displayUnit,
        unitCost:
          dto.unitCost === undefined
            ? null
            : new Prisma.Decimal(dto.unitCost),
        currentStock: new Prisma.Decimal(dto.currentStock ?? 0),
        minStock: new Prisma.Decimal(0),
      },
      select: { id: true, name: true, displayUnit: true },
    });
  }

  async createManual(
    organizationId: string,
    userId: string,
    branchId: string | null,
    dto: CreateManualPurchaseDto,
  ) {
    if (dto.supplierId) {
      await this.assertSupplier(organizationId, dto.supplierId);
    }

    const purchasedAt = new Date(dto.purchasedAt);
    if (Number.isNaN(purchasedAt.getTime())) {
      throw new BadRequestException('La fecha de la compra no es válida');
    }

    const items = await this.prepareItems(organizationId, dto.items);
    const total = new Prisma.Decimal(dto.total);
    const linesTotal = items.reduce(
      (sum, item) => sum.plus(item.lineTotalGross),
      new Prisma.Decimal(0),
    );

    if (linesTotal.minus(total).abs().greaterThan(0.5)) {
      throw new BadRequestException(
        `La suma de las líneas ($${linesTotal.toFixed(2)}) no coincide con el total ($${total.toFixed(2)}).`,
      );
    }

    const purchase = await this.prisma.$transaction(async (tx) => {
      const created = await tx.purchase.create({
        data: {
          organizationId,
          branchId,
          supplierId: dto.supplierId ?? null,
          folio: dto.folio?.trim() || null,
          purchasedAt,
          subtotal:
            dto.subtotal === undefined
              ? null
              : new Prisma.Decimal(dto.subtotal),
          tax: dto.tax === undefined ? null : new Prisma.Decimal(dto.tax),
          total,
          status: PurchaseStatus.NEEDS_REVIEW,
          notes: dto.notes?.trim() || null,
          createdBy: userId,
        },
      });

      for (const item of items) {
        await tx.purchaseItem.create({
          data: {
            purchaseId: created.id,
            ...item,
          },
        });
      }

      await tx.auditLog.create({
        data: {
          organizationId,
          userId,
          action: 'PURCHASE_MANUAL_CREATED',
          entity: 'Purchase',
          entityId: created.id,
          newValues: {
            items: items.length,
            total: Number(total),
          },
        },
      });

      return created;
    });

    return this.get(organizationId, purchase.id);
  }

  async list(
    organizationId: string,
    branchId: string | null,
    filters: PurchaseFilters,
  ) {
    const from = filters.from ? new Date(filters.from) : null;
    const to = filters.to ? new Date(filters.to) : null;
    const search = filters.search?.trim();

    if (to) to.setHours(23, 59, 59, 999);

    return this.prisma.purchase.findMany({
      where: {
        organizationId,
        ...(branchId ? { branchId } : {}),
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.supplierId ? { supplierId: filters.supplierId } : {}),
        ...(from || to
          ? {
              purchasedAt: {
                ...(from ? { gte: from } : {}),
                ...(to ? { lte: to } : {}),
              },
            }
          : {}),
        ...(search
          ? {
              OR: [
                { folio: { contains: search, mode: 'insensitive' } },
                {
                  supplier: {
                    name: { contains: search, mode: 'insensitive' },
                  },
                },
              ],
            }
          : {}),
      },
      orderBy: [{ purchasedAt: 'desc' }, { createdAt: 'desc' }],
      take: 100,
      include: {
        supplier: { select: { id: true, name: true } },
        branch: { select: { id: true, name: true } },
        _count: { select: { items: true } },
      },
    });
  }

  /**
   * Métricas de auto-mapeo y estado de compras.
   *
   * Sirve para vigilar la calidad de la extracción sin abrir ticket por ticket:
   * cuántas líneas se mapearon por alias exacto, por similitud o quedaron para
   * revisión humana.
   */
  async metrics(organizationId: string, branchId: string | null) {
    const scope = {
      organizationId,
      ...(branchId ? { branchId } : {}),
    };

    const [byStatus, byMappingSource, approved] = await Promise.all([
      this.prisma.purchase.groupBy({
        by: ['status'],
        where: scope,
        _count: { _all: true },
      }),
      this.prisma.purchaseItem.groupBy({
        by: ['mappingSource'],
        where: { purchase: scope },
        _count: { _all: true },
      }),
      this.prisma.purchase.aggregate({
        where: { ...scope, status: PurchaseStatus.APPROVED },
        _count: { _all: true },
        _sum: { total: true },
      }),
    ]);

    return {
      byStatus: Object.fromEntries(
        byStatus.map((row) => [row.status, row._count._all]),
      ),
      byMappingSource: Object.fromEntries(
        byMappingSource.map((row) => [
          row.mappingSource ?? 'UNKNOWN',
          row._count._all,
        ]),
      ),
      approved: {
        count: approved._count._all,
        total: approved._sum.total ?? 0,
      },
    };
  }

  async get(organizationId: string, id: string) {
    const purchase = await this.prisma.purchase.findFirst({
      where: { id, organizationId },
      include: {
        supplier: true,
        branch: { select: { id: true, name: true } },
        items: { orderBy: { rawDescription: 'asc' } },
      },
    });

    if (!purchase) {
      throw new NotFoundException('Compra no encontrada');
    }

    return {
      ...purchase,
      documentUrl: purchase.documentKey
        ? await presignGetUrl(purchase.documentKey)
        : null,
    };
  }

  /**
   * Normaliza y valida las líneas antes de guardarlas.
   *
   * Separa la cantidad impresa en el ticket (`source*`) de la cantidad que entra
   * al inventario (`quantity/unit`) usando el factor del alias (`alias*`).
   */
  private async prepareItems(
    organizationId: string,
    items: ReviewPurchaseDto['items'],
  ): Promise<PreparedPurchaseItem[]> {
    const list = items ?? [];
    const ingredientIds = [
      ...new Set(
        list
          .map((item) => item.ingredientId)
          .filter((value): value is string => Boolean(value)),
      ),
    ];

    const ingredients = ingredientIds.length
      ? await this.prisma.ingredient.findMany({
          where: {
            id: { in: ingredientIds },
            organizationId,
            isActive: true,
          },
          select: {
            id: true,
            name: true,
            baseUnit: true,
            displayUnit: true,
          },
        })
      : [];

    if (ingredients.length !== ingredientIds.length) {
      throw new BadRequestException(
        'Hay ingredientes inactivos o que no pertenecen al negocio',
      );
    }

    const byId = new Map(ingredients.map((ingredient) => [ingredient.id, ingredient]));
    const prepared = [];

    for (const item of list) {
      const sourceQuantity = new Prisma.Decimal(
        item.sourceQuantity ?? item.quantity,
      );
      const sourceUnit = item.sourceUnit ?? item.unit;
      const aliasQuantity = new Prisma.Decimal(item.aliasQuantity ?? 1);
      const aliasUnit = item.aliasUnit ?? item.unit;
      const quantity = new Prisma.Decimal(item.quantity);

      if (
        !quantity.gt(0) ||
        sourceQuantity.lte(0) ||
        aliasQuantity.lte(0)
      ) {
        throw new BadRequestException(
          `La cantidad de "${item.rawDescription}" debe ser mayor a cero`,
        );
      }

      const ingredient = item.ingredientId
        ? byId.get(item.ingredientId)
        : null;

      if (item.ingredientId && !ingredient) {
        throw new BadRequestException(
          `El ingrediente de "${item.rawDescription}" no está activo`,
        );
      }

      if (ingredient) {
        try {
          await this.quantities.toBaseUnit(ingredient, quantity, item.unit);
        } catch (error) {
          throw new BadRequestException(
            `Línea "${item.rawDescription}": ${
              error instanceof Error ? error.message : 'unidad no válida'
            }`,
          );
        }
      }

      prepared.push({
        rawDescription: item.rawDescription.trim(),
        ingredientId: item.ingredientId ?? null,
        quantity,
        unit: item.unit,
        sourceQuantity,
        sourceUnit,
        aliasQuantity,
        aliasUnit,
        unitCostGross: new Prisma.Decimal(item.unitCostGross),
        lineTotalGross: new Prisma.Decimal(item.lineTotalGross),
        confidence:
          item.confidence === undefined
            ? null
            : new Prisma.Decimal(item.confidence),
        mappingSource: item.mappingSource ?? 'MANUAL',
        taxRate:
          item.taxRate === undefined
            ? null
            : new Prisma.Decimal(item.taxRate),
        taxAmount:
          item.taxAmount === undefined
            ? null
            : new Prisma.Decimal(item.taxAmount),
      });
    }

    return prepared;
  }

  /**
   * Normaliza la revisión de una compra y calcula solo los campos que cambian.
   * Lo usan tanto el guardado de borrador como la aprobación transaccional.
   */
  private async resolveReview(
    organizationId: string,
    current: {
      supplierId: string | null;
      folio: string | null;
      purchasedAt: Date;
      total: Prisma.Decimal;
      notes: string | null;
    },
    dto: ReviewPurchaseDto,
  ): Promise<PurchaseReview> {
    if (dto.supplierId) {
      await this.assertSupplier(organizationId, dto.supplierId);
    }

    const preparedItems = dto.items?.length
      ? await this.prepareItems(organizationId, dto.items)
      : null;

    if (preparedItems) {
      const linesTotal = preparedItems.reduce(
        (sum, item) => sum.plus(item.lineTotalGross),
        new Prisma.Decimal(0),
      );
      const total =
        dto.total !== undefined
          ? new Prisma.Decimal(dto.total)
          : current.total;

      if (linesTotal.minus(total).abs().greaterThan(0.5)) {
        throw new BadRequestException(
          `La suma de las líneas ($${linesTotal.toFixed(2)}) no coincide con el total ($${total.toFixed(2)}).`,
        );
      }
    }

    const data: Prisma.PurchaseUpdateInput = {};

    if (dto.supplierId !== undefined) {
      const supplierId = dto.supplierId || null;
      if (supplierId !== current.supplierId) {
        data.supplier = supplierId
          ? { connect: { id: supplierId } }
          : { disconnect: true };
      }
    }

    if (dto.folio !== undefined) {
      const folio = dto.folio?.trim() || null;
      if (folio !== current.folio) data.folio = folio;
    }

    if (dto.purchasedAt !== undefined) {
      const purchasedAt = new Date(dto.purchasedAt);
      if (Number.isNaN(purchasedAt.getTime())) {
        throw new BadRequestException('La fecha del ticket no es válida');
      }
      if (purchasedAt.getTime() !== current.purchasedAt.getTime()) {
        data.purchasedAt = purchasedAt;
      }
    }

    if (dto.total !== undefined) {
      const total = new Prisma.Decimal(dto.total);
      if (!total.equals(current.total)) data.total = total;
    }

    if (dto.notes !== undefined) {
      const notes = dto.notes?.trim() || null;
      if (notes !== current.notes) data.notes = notes;
    }

    return {
      data,
      preparedItems,
      hasData: Object.keys(data).length > 0,
      hasItems: Boolean(preparedItems),
    };
  }

  async updateDraft(
    organizationId: string,
    userId: string,
    id: string,
    dto: ReviewPurchaseDto,
  ) {
    const current = await this.get(organizationId, id);

    if (CLOSED.has(current.status)) {
      throw new ConflictException('La compra ya está cerrada');
    }

    const { data, preparedItems, hasData, hasItems } =
      await this.resolveReview(organizationId, current, dto);

    if (!hasData && !hasItems) {
      return current;
    }

    await this.prisma.$transaction(async (tx) => {
      if (hasData) {
        await tx.purchase.update({
          where: { id: current.id },
          data: {
            ...data,
            status: PurchaseStatus.NEEDS_REVIEW,
          },
        });
      }

      if (preparedItems) {
        await tx.purchaseItem.deleteMany({ where: { purchaseId: current.id } });

        for (const item of preparedItems) {
          await tx.purchaseItem.create({
            data: {
              purchaseId: current.id,
              ...item,
            },
          });
        }

        if (!hasData) {
          await tx.purchase.update({
            where: { id: current.id },
            data: { status: PurchaseStatus.NEEDS_REVIEW },
          });
        }
      }

      await this.syncDuplicateState(tx, organizationId, {
        id: current.id,
        supplierId:
          dto.supplierId !== undefined
            ? dto.supplierId || null
            : current.supplierId,
        folio: dto.folio !== undefined ? dto.folio?.trim() || null : current.folio,
        extractedJson: current.extractedJson,
      });

      await tx.auditLog.create({
        data: {
          organizationId,
          userId,
          action: 'PURCHASE_REVIEWED',
          entity: 'Purchase',
          entityId: current.id,
          newValues: {
            ...(dto.items ? { items: dto.items.length } : {}),
            ...(dto.total !== undefined ? { total: dto.total } : {}),
          },
        },
      });
    });

    return this.get(organizationId, current.id);
  }

  async extract(organizationId: string, userId: string, id: string) {
    const purchase = await this.get(organizationId, id);

    if (CLOSED.has(purchase.status)) {
      throw new ConflictException('La compra ya está cerrada');
    }

    const result = await this.extraction.extract(organizationId, id);

    await this.audit(organizationId, userId, 'PURCHASE_EXTRACTED', id, {
      items: result.items.length,
      status: result.status,
    });

    return result;
  }

  async approve(
    organizationId: string,
    userId: string,
    id: string,
    dto: ApprovePurchaseDto = {},
  ) {
    const current = await this.get(organizationId, id);

    if (current.status === PurchaseStatus.APPROVED) {
      return current;
    }

    if (current.status !== PurchaseStatus.NEEDS_REVIEW) {
      throw new ConflictException('El ticket aún no está listo para aprobar');
    }

    // La revisión y la aprobación comparten transacción: si algo falla no se
    // guarda el mapeo ni se mueve el inventario.
    const review = await this.resolveReview(organizationId, current, dto);

    await this.prisma.$transaction((tx) =>
      this.applyApproval(tx, organizationId, userId, current, dto, review),
    );

    return this.get(organizationId, current.id);
  }

  private async applyApproval(
    tx: Prisma.TransactionClient,
    organizationId: string,
    userId: string,
    current: {
      id: string;
      supplierId: string | null;
      folio: string | null;
      extractedJson: unknown;
    },
    dto: ReviewPurchaseDto,
    review: PurchaseReview,
  ) {
    if (review.hasData) {
      await tx.purchase.update({
        where: { id: current.id },
        data: { ...review.data, status: PurchaseStatus.NEEDS_REVIEW },
      });
    }

    if (review.preparedItems) {
      await tx.purchaseItem.deleteMany({ where: { purchaseId: current.id } });

      for (const item of review.preparedItems) {
        await tx.purchaseItem.create({
          data: { purchaseId: current.id, ...item },
        });
      }
    }

    if (review.hasData || review.hasItems) {
      await this.syncDuplicateState(tx, organizationId, {
        id: current.id,
        supplierId:
          dto.supplierId !== undefined
            ? dto.supplierId || null
            : current.supplierId,
        folio:
          dto.folio !== undefined ? dto.folio?.trim() || null : current.folio,
        extractedJson: current.extractedJson,
      });

      await tx.auditLog.create({
        data: {
          organizationId,
          userId,
          action: 'PURCHASE_REVIEWED',
          entity: 'Purchase',
          entityId: current.id,
          newValues: {
            ...(review.preparedItems
              ? { items: review.preparedItems.length }
              : {}),
            ...(dto.total !== undefined ? { total: dto.total } : {}),
            ...(dto.supplierId !== undefined
              ? { supplierId: dto.supplierId || null }
              : {}),
          },
        },
      });
    }

    const purchase = await tx.purchase.findFirst({
      where: { id: current.id, organizationId },
      include: { items: true },
    });

    if (!purchase) {
      throw new NotFoundException('Compra no encontrada');
    }

    if (purchase.items.length === 0) {
      throw new BadRequestException('El ticket no tiene líneas');
    }

    const inventoryItems = purchase.items.filter(
      (item) => Number(item.lineTotalGross) > 0,
    );

    if (inventoryItems.length === 0) {
      throw new BadRequestException('El ticket no tiene líneas de inventario');
    }

    if (duplicateOf(purchase)) {
      throw new ConflictException(
        'Este ticket está marcado como duplicado de otra compra. Corrige el folio o el proveedor, o recházalo.',
      );
    }

    const linesTotal = purchase.items.reduce(
      (sum, item) => sum.plus(item.lineTotalGross),
      new Prisma.Decimal(0),
    );

    if (purchase.total.lessThanOrEqualTo(0)) {
      throw new BadRequestException('El total del ticket debe ser mayor a cero');
    }

    if (linesTotal.minus(purchase.total).abs().greaterThan(0.5)) {
      throw new BadRequestException(
        `La suma de las líneas ($${linesTotal.toFixed(2)}) no coincide con el total del ticket ($${purchase.total.toFixed(2)}). Ajusta las líneas o el total antes de aprobar.`,
      );
    }

    const prepared: Array<{
      item: (typeof purchase.items)[number];
      ingredient: {
        id: string;
        name: string;
        baseUnit: string;
        displayUnit: string;
      };
      quantityBase: Prisma.Decimal;
      unitCostBase: Prisma.Decimal;
    }> = [];

    for (const item of inventoryItems) {
      if (!item.ingredientId) {
        throw new BadRequestException(
          `Mapea el ingrediente de la línea "${item.rawDescription}" antes de aprobar`,
        );
      }

      const ingredient = await this.prisma.ingredient.findFirst({
        where: {
          id: item.ingredientId,
          organizationId,
          isActive: true,
        },
      });

      if (!ingredient) {
        throw new BadRequestException(
          `El ingrediente de "${item.rawDescription}" no está activo`,
        );
      }

      const quantityBase = await this.quantities.toBaseUnit(
        ingredient,
        item.quantity,
        item.unit,
      );

      prepared.push({
        item,
        ingredient,
        quantityBase,
        unitCostBase: toCanonicalCost(item.unitCostGross, item.unit),
      });
    }

    for (const row of prepared) {
      const cost = row.unitCostBase.greaterThan(0)
        ? { unitCost: row.unitCostBase }
        : {};
      let stockAfter: Prisma.Decimal;

      if (purchase.branchId) {
        const branchStock = await tx.branchStock.upsert({
          where: {
            branchId_ingredientId: {
              branchId: purchase.branchId,
              ingredientId: row.ingredient.id,
            },
          },
          create: {
            branchId: purchase.branchId,
            ingredientId: row.ingredient.id,
            quantity: row.quantityBase,
          },
          update: { quantity: { increment: row.quantityBase } },
        });

        stockAfter = branchStock.quantity;

        await tx.ingredient.update({
          where: { id: row.ingredient.id },
          data: {
            currentStock: { increment: row.quantityBase },
            ...cost,
          },
        });
      } else {
        const updated = await tx.ingredient.update({
          where: { id: row.ingredient.id },
          data: {
            currentStock: { increment: row.quantityBase },
            ...cost,
          },
        });

        stockAfter = updated.currentStock;
      }

      await tx.inventoryMovement.create({
        data: {
          organizationId,
          branchId: purchase.branchId,
          ingredientId: row.ingredient.id,
          ingredientName: row.ingredient.name,
          displayUnit: row.ingredient.displayUnit as never,
          userId,
          type: InventoryMovementType.PURCHASE,
          quantity: row.quantityBase,
          stockAfter,
          unitCost: row.unitCostBase,
          reason: `Compra ${purchase.folio ?? purchase.id}`,
          referenceId: purchase.id,
          referenceType: 'PURCHASE',
          dedupeKey: `${purchase.id}:${row.item.id}`,
        },
      });
    }

    if (purchase.supplierId) {
      for (const row of prepared) {
        // Las compras viejas no tienen el factor separado; no las usamos
        // para aprender un alias con una cantidad incorrecta.
        if (
          !row.item.aliasQuantity ||
          !row.item.aliasUnit ||
          !row.item.sourceQuantity
        ) {
          continue;
        }

        const normalizedName = normalizeName(row.item.rawDescription);

        if (!normalizedName) continue;

        const aliasQuantity = row.item.aliasQuantity ?? row.item.quantity;
        const aliasUnit = row.item.aliasUnit ?? row.item.unit;
        const sourceQuantity =
          row.item.sourceQuantity ?? row.item.quantity;
        const ticketUnitCost = sourceQuantity.gt(0)
          ? row.item.lineTotalGross.div(sourceQuantity)
          : row.item.unitCostGross;

        await tx.supplierProduct.upsert({
          where: {
            supplierId_normalizedName: {
              supplierId: purchase.supplierId,
              normalizedName,
            },
          },
          create: {
            supplierId: purchase.supplierId,
            rawName: row.item.rawDescription,
            normalizedName,
            ingredientId: row.ingredient.id,
            quantity: aliasQuantity,
            unit: aliasUnit,
            lastUnitCostGross: ticketUnitCost,
            timesSeen: 1,
            lastSeenAt: new Date(),
          },
          update: {
            rawName: row.item.rawDescription,
            ingredientId: row.ingredient.id,
            quantity: aliasQuantity,
            unit: aliasUnit,
            lastUnitCostGross: ticketUnitCost,
            timesSeen: { increment: 1 },
            lastSeenAt: new Date(),
          },
        });
      }
    }

    await tx.purchase.update({
      where: { id: purchase.id },
      data: {
        status: PurchaseStatus.APPROVED,
        approvedBy: userId,
        approvedAt: new Date(),
      },
    });

    await tx.auditLog.create({
      data: {
        organizationId,
        userId,
        action: 'PURCHASE_APPROVED',
        entity: 'Purchase',
        entityId: purchase.id,
        newValues: {
          items: prepared.length,
          total: Number(purchase.total),
        },
      },
    });
  }

  async reject(
    organizationId: string,
    userId: string,
    id: string,
    dto: RejectPurchaseDto,
  ) {
    const purchase = await this.get(organizationId, id);

    if (purchase.status === PurchaseStatus.APPROVED) {
      throw new ConflictException('Una compra aprobada no se puede rechazar');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.purchase.update({
        where: { id: purchase.id },
        data: {
          status: PurchaseStatus.REJECTED,
          notes: dto.reason?.trim() || purchase.notes,
        },
      });

      await tx.auditLog.create({
        data: {
          organizationId,
          userId,
          action: 'PURCHASE_REJECTED',
          entity: 'Purchase',
          entityId: purchase.id,
          newValues: { reason: dto.reason ?? null },
        },
      });
    });

    return this.get(organizationId, purchase.id);
  }

  private async assertSupplier(organizationId: string, supplierId: string) {
    const supplier = await this.prisma.supplier.findFirst({
      where: { id: supplierId, organizationId, isActive: true },
      select: { id: true },
    });

    if (!supplier) {
      throw new NotFoundException('Proveedor no encontrado');
    }
  }

  /**
   * Recalcula la huella del ticket y marca si ya existe otra compra con el
   * mismo proveedor y folio. Solo la primera conserva `dedupeKey` (columna
   * única); las siguientes quedan con `duplicateOf` para que la revisión lo
   * muestre y la aprobación lo bloquee.
   */
  private async syncDuplicateState(
    tx: Prisma.TransactionClient,
    organizationId: string,
    purchase: {
      id: string;
      supplierId: string | null;
      folio: string | null;
      extractedJson: unknown;
    },
  ) {
    const fingerprint = purchaseFingerprint(purchase);

    const existing = fingerprint
      ? await tx.purchase.findFirst({
          where: {
            organizationId,
            dedupeKey: fingerprint,
            id: { not: purchase.id },
          },
          select: { id: true },
        })
      : null;

    const meta = metaObject(purchase.extractedJson);

    if (existing) {
      meta.duplicateOf = existing.id;
    } else {
      delete meta.duplicateOf;
    }

    await tx.purchase.update({
      where: { id: purchase.id },
      data: {
        dedupeKey: existing ? null : fingerprint,
        extractedJson: meta as Prisma.InputJsonValue,
      },
    });
  }

  private async audit(
    organizationId: string,
    userId: string,
    action: string,
    entityId: string,
    newValues: Prisma.InputJsonValue,
  ) {
    await this.prisma.auditLog.create({
      data: {
        organizationId,
        userId,
        action,
        entity: 'Purchase',
        entityId,
        newValues,
      },
    });
  }
}
