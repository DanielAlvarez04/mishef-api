import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UnitCode, WasteReason, type Waste } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  sameDimension,
  toCanonicalQuantity,
  toMoney,
} from '../common/units';
import {
  DOWNLOAD_URL_EXPIRES_IN,
  IMAGE_CONTENT_TYPES,
  buildTempObjectKey,
  deleteR2Object,
  getR2Object,
  isTempObjectKey,
  maxUploadBytes,
  presignGetUrl,
  presignPrivatePutUrl,
  type ImageContentType,
} from '../uploads/r2';
import { imageMainObjectKey } from '../uploads/image-assets';
import {
  storeOptimizedImage,
  type StoredImage,
} from '../uploads/image-storage';
import { StorageService } from '../storage/storage.service';
import { CreateWasteDto } from './dto/waste.dto';

const round2 = (value: number) =>
  Math.round((value + Number.EPSILON) * 100) / 100;

@Injectable()
export class WasteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  /**
   * Firma la subida de la foto de la merma.
   *
   * El original va a `{org}/tmp/` y al registrar la merma se optimiza igual
   * que el resto de imágenes (AVIF/JPEG 640 y 1280): en el bucket nunca queda
   * la foto original. La cuota se comprueba aquí con el tamaño que manda el
   * navegador y otra vez al guardar, con los bytes reales de las variantes.
   */
  async presignPhoto(
    organizationId: string | null,
    contentType: string,
    size = 0,
  ) {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }

    await this.storage.assertWithinLimit(organizationId, size);

    const type = contentType as ImageContentType;

    if (!IMAGE_CONTENT_TYPES[type]) {
      throw new BadRequestException('La foto debe ser JPEG, PNG o WebP');
    }

    const key = buildTempObjectKey(organizationId, type);

    return {
      key,
      uploadUrl: await presignPrivatePutUrl(key, type),
    };
  }

  async create(
    organizationId: string | null,
    userId: string,
    branchId: string | null,
    dto: CreateWasteDto,
  ) {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }

    const rawQuantity = new Prisma.Decimal(dto.quantity);

    if (rawQuantity.isNegative() || rawQuantity.isZero()) {
      throw new BadRequestException('La cantidad debe ser mayor que cero');
    }

    if (!dto.ingredientId && !dto.itemId) {
      throw new BadRequestException('Selecciona un insumo o un producto');
    }

    if (dto.ingredientId && dto.itemId) {
      throw new BadRequestException(
        'La merma debe ser de un insumo o de un producto, no de ambos',
      );
    }

    let ingredientId: string | null = null;
    let presentationId: string | null = null;
    let ingredientName: string;
    let presentationName: string | null = null;
    let quantity: Prisma.Decimal;
    let displayUnit: UnitCode;
    let cost: Prisma.Decimal;

    if (dto.itemId) {
      const item = await this.prisma.item.findFirst({
        where: { id: dto.itemId, organizationId, isActive: true },
        select: {
          id: true,
          name: true,
          manualCost: true,
          recipes: {
            where: { isActive: true, variantId: null },
            orderBy: { createdAt: 'asc' },
            take: 1,
            select: {
              ingredients: {
                where: { variantId: null },
                select: {
                  quantity: true,
                  ingredient: { select: { unitCost: true } },
                },
              },
            },
          },
        },
      });

      if (!item) throw new NotFoundException('Producto no encontrado');

      const recipe = item.recipes[0];
      let recipeCost: Prisma.Decimal | null = null;

      if (recipe && recipe.ingredients.length > 0) {
        let total = new Prisma.Decimal(0);
        let complete = true;

        for (const line of recipe.ingredients) {
          if (line.ingredient.unitCost === null) {
            complete = false;
            break;
          }

          total = total.plus(line.quantity.times(line.ingredient.unitCost));
        }

        recipeCost = complete ? total : null;
      }

      const unitCost =
        recipeCost ?? item.manualCost ?? new Prisma.Decimal(0);

      ingredientName = item.name;
      quantity = rawQuantity;
      displayUnit = UnitCode.UNIT;
      cost = toMoney(quantity.times(unitCost));
    } else {
      const ingredient = await this.prisma.ingredient.findFirst({
        where: { id: dto.ingredientId, organizationId },
        select: {
          id: true,
          name: true,
          displayUnit: true,
          unitCost: true,
        },
      });

      if (!ingredient) {
        throw new NotFoundException('Insumo no encontrado');
      }

      const presentation = dto.presentationId
        ? await this.prisma.ingredientPresentation.findFirst({
            where: {
              id: dto.presentationId,
              ingredientId: ingredient.id,
              organizationId,
              isActive: true,
            },
            select: { id: true, name: true, unitCost: true },
          })
        : await this.prisma.ingredientPresentation.findFirst({
            where: {
              ingredientId: ingredient.id,
              organizationId,
              isDefault: true,
              isActive: true,
            },
            select: { id: true, name: true, unitCost: true },
          });

      if (!presentation) {
        throw new BadRequestException('La presentación del insumo no existe');
      }

      const unit = dto.unit ?? ingredient.displayUnit;

      if (!sameDimension(unit, ingredient.displayUnit)) {
        throw new BadRequestException(
          'La unidad no corresponde al insumo (peso, volumen o pieza)',
        );
      }

      const unitCost =
        presentation.unitCost ??
        ingredient.unitCost ??
        new Prisma.Decimal(0);

      ingredientId = ingredient.id;
      presentationId = presentation.id;
      ingredientName = ingredient.name;
      presentationName = presentation.name;
      quantity = toCanonicalQuantity(rawQuantity, unit);
      displayUnit = ingredient.displayUnit;
      cost = toMoney(quantity.times(unitCost));
    }

    const photoInputKey = dto.photoKey?.trim() || null;
    let photo: StoredImage | null = null;
    let photoBytes = 0;

    if (photoInputKey) {
      if (!isTempObjectKey(organizationId, photoInputKey)) {
        throw new BadRequestException('La foto no pertenece a este negocio');
      }

      const buffer = await getR2Object(photoInputKey, 'private');

      if (!buffer) {
        throw new BadRequestException(
          'La foto no se subió o ya no está disponible. Vuelve a intentarlo.',
        );
      }

      const maxBytes = maxUploadBytes();

      if (buffer.length > maxBytes) {
        await deleteR2Object(photoInputKey, 'private');
        throw new BadRequestException(
          `La foto supera el máximo de ${Math.round(maxBytes / 1024 / 1024)} MB`,
        );
      }

      try {
        // Igual que el catálogo: se generan AVIF/JPEG 640 y 1280, pero en el
        // bucket privado. El original temporal se borra siempre.
        photo = await storeOptimizedImage(
          `${organizationId}/waste`,
          buffer,
          'private',
        );
      } finally {
        await deleteR2Object(photoInputKey, 'private');
      }

      try {
        await this.storage.assertWithinLimit(organizationId, photo.bytes);
      } catch (error) {
        // La imagen recién escrita no se ha contado: se borra sin descontar.
        await this.storage.releaseImage(null, photo.key, 'private');
        throw error;
      }

      photoBytes = photo.bytes;
    }

    let waste: Waste;

    try {
      waste = await this.prisma.waste.create({
        data: {
          organizationId,
          branchId,
          ingredientId,
          presentationId,
          ingredientName,
          presentationName,
          quantity,
          displayUnit,
          reason: dto.reason,
          note: dto.note?.trim() || null,
          cost,
          photoKey: photo?.key ?? null,
          // La foto es privada: la URL firmada se calcula al leer, nunca se
          // persiste un enlace público.
          photoUrl: null,
          userId,
        },
      });
    } catch (error) {
      // Sin registro no hay quien referencie la imagen: se borra.
      if (photo) await this.storage.releaseImage(null, photo.key, 'private');
      throw error;
    }

    await this.storage.add(organizationId, photoBytes);

    return {
      ...waste,
      photoUrl: await this.privatePhotoUrl(photo?.key ?? null),
      quantity: waste.quantity.toString(),
      cost: waste.cost.toString(),
    };
  }

  /** URL firmada de la variante JPEG más grande de una foto de merma. */
  private async privatePhotoUrl(key: string | null): Promise<string | null> {
    if (!key) return null;

    const mainKey = imageMainObjectKey(key) ?? key;

    return presignGetUrl(mainKey, DOWNLOAD_URL_EXPIRES_IN, 'private').catch(
      () => null,
    );
  }

  /**
   * Mermas del periodo con totales por motivo.
   *
   * El costo se congeló al registrar: si el insumo cambia de precio, el
   * histórico no se altera.
   */
  async list(
    organizationId: string | null,
    branchId: string | null,
    from?: string,
    to?: string,
  ) {
    if (!organizationId) {
      return { items: [], total: 0, byReason: [] };
    }

    const start = from ? new Date(from) : null;
    const end = to ? new Date(to) : null;

    if (end) end.setHours(23, 59, 59, 999);

    const wastes = await this.prisma.waste.findMany({
      where: {
        organizationId,
        ...(branchId ? { branchId } : {}),
        ...(start || end
          ? {
              createdAt: {
                ...(start ? { gte: start } : {}),
                ...(end ? { lte: end } : {}),
              },
            }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        id: true,
        ingredientName: true,
        presentationName: true,
        quantity: true,
        displayUnit: true,
        reason: true,
        note: true,
        cost: true,
        photoKey: true,
        photoUrl: true,
        createdAt: true,
        user: { select: { id: true, name: true, username: true } },
      },
    });

    const byReason = new Map<WasteReason, { count: number; cost: number }>();
    let total = 0;

    const items = await Promise.all(
      wastes.map(async (waste) => {
        const cost = Number(waste.cost);
        total += cost;

        const row = byReason.get(waste.reason) ?? { count: 0, cost: 0 };
        row.count += 1;
        row.cost += cost;
        byReason.set(waste.reason, row);

        const { photoKey, ...rowData } = waste;

        return {
          ...rowData,
          photoUrl: photoKey
            ? await this.privatePhotoUrl(photoKey)
            : waste.photoUrl,
          quantity: waste.quantity.toString(),
          cost: round2(cost),
          createdAt: waste.createdAt.toISOString(),
        };
      }),
    );

    return {
      items,
      total: round2(total),
      byReason: [...byReason.entries()].map(([reason, row]) => ({
        reason,
        count: row.count,
        cost: round2(row.cost),
      })),
    };
  }
}
