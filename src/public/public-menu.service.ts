import {
  Injectable,
  NotFoundException,
  type MessageEvent,
} from '@nestjs/common';
import { OrderRoundStatus, Prisma, PromotionType } from '@prisma/client';
import {
  filter,
  from,
  interval,
  map,
  merge,
  switchMap,
  type Observable,
} from 'rxjs';

import { PrismaService } from '../prisma/prisma.service';
import { menuIsAvailableNow } from '../catalog/menus.service';
import { imageMainObjectKey } from '../uploads/image-assets';
import { publicUrlForKey } from '../uploads/r2';
import { PublicMenuEventsService } from './public-events.service';

export interface PublicOrganization {
  id: string;
  name: string;
  slug: string;
  brandColor: string | null;
  logoUrl: string | null;
  address: string | null;
  currency: string;
  pricesIncludeTax: boolean;
}

export interface PublicSettings {
  enabled: boolean;
  orderingEnabled: boolean;
  tableOrderingEnabled: boolean;
  pickupEnabled: boolean;
  deliveryEnabled: boolean;
  deliveryFee: number;
  minOrder: number;
  pickupInstructions: string | null;
  deliveryInstructions: string | null;
  registrationEnabled: boolean;
  guestCheckout: boolean;
  welcomeMessage: string | null;
  footerMessage: string | null;
  showAddress: boolean;
  bannerUrl: string | null;
  /** Datos para pagar por transferencia bancaria. */
  transferEnabled: boolean;
  transferClabe: string | null;
  transferBank: string | null;
  transferAccountHolder: string | null;
  transferInstructions: string | null;
}

const DEFAULT_SETTINGS: PublicSettings = {
  // Sin fila de configuración se conserva el comportamiento histórico:
  // el menú público que ya existía sigue visible.
  enabled: true,
  orderingEnabled: false,
  tableOrderingEnabled: false,
  pickupEnabled: false,
  deliveryEnabled: false,
  deliveryFee: 0,
  minOrder: 0,
  pickupInstructions: null,
  deliveryInstructions: null,
  registrationEnabled: false,
  guestCheckout: true,
  welcomeMessage: null,
  footerMessage: null,
  showAddress: true,
  bannerUrl: null,
  transferEnabled: false,
  transferClabe: null,
  transferBank: null,
  transferAccountHolder: null,
  transferInstructions: null,
};

@Injectable()
export class PublicMenuService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: PublicMenuEventsService,
  ) {}

  /** Cambios de precio, disponibilidad, secciones o banner en tiempo real. */
  stream(input: { host?: string; slug?: string }): Observable<MessageEvent> {
    return from(this.resolveOrganization(input)).pipe(
      switchMap((organization) =>
        merge(
          this.events.stream.pipe(
            filter((event) => event.organizationId === organization.id),
            map(() => ({ data: { type: 'menu.updated' } }) as MessageEvent),
          ),
          interval(25_000).pipe(
            map(() => ({ data: { type: 'ping' } }) as MessageEvent),
          ),
        ),
      ),
    );
  }

  async menu(input: { slug?: string; host?: string; branch?: string }) {
    const organization = await this.resolveOrganization(input);
    const settings = await this.settings(organization.id);

    if (!settings.enabled) {
      return {
        organization: this.organizationView(organization),
        settings,
        menus: [],
        featured: [],
        offers: [],
        onlinePaymentEnabled: false,
        menuAvailableNow: false,
        branches: [],
        message: 'El menú digital todavía no está publicado.',
      };
    }

    const now = new Date();
    const menus = await this.prisma.menu.findMany({
      where: {
        organizationId: organization.id,
        // El menú elegido para la carta se consulta aunque esté inactivo para
        // poder mostrar un aviso claro en lugar de una carta vacía.
        OR: [{ isActive: true }, { isPublic: true }],
      },
      orderBy: [{ isGlobal: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        description: true,
        groups: true,
        groupColors: true,
        daysOfWeek: true,
        startTime: true,
        endTime: true,
        startsAt: true,
        endsAt: true,
        isActive: true,
        isPublic: true,
        items: {
          orderBy: { sortOrder: 'asc' },
          select: {
            group: true,
            item: {
              select: {
                id: true,
                name: true,
                description: true,
                price: true,
                isActive: true,
                isSoldOut: true,
                isCombo: true,
                allergens: true,
                prepMinutes: true,
                promotions: {
                  where: { isActive: true },
                  take: 1,
                  select: {
                    id: true,
                    name: true,
                    type: true,
                    value: true,
                    payQuantity: true,
                    getQuantity: true,
                    specialPrice: true,
                    freeItemId: true,
                    freeVariantId: true,
                    discountedItemId: true,
                    discountedVariantId: true,
                    startsAt: true,
                    endsAt: true,
                    daysOfWeek: true,
                    startTime: true,
                    endTime: true,
                  },
                },
                comboComponents: {
                  select: {
                    componentItemId: true,
                    componentVariantId: true,
                    componentItem: { select: { price: true } },
                    variant: { select: { priceAdjust: true } },
                  },
                },
                catalogEntry: {
                  select: { imageKey: true, imageUrl: true },
                },
                variants: {
                  where: { isActive: true },
                  orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
                  select: {
                    id: true,
                    name: true,
                    priceAdjust: true,
                    description: true,
                    prepMinutes: true,
                    imageKey: true,
                    imageUrl: true,
                  },
                },
                optionGroups: { select: { id: true } },
                extras: { where: { isActive: true }, select: { id: true } },
              },
            },
          },
        },
      },
    });

    // La carta digital muestra un solo menú: el elegido en `/menus`. Si aún no
    // hay selección, se usa el primer menú activo disponible (o el primero
    // activo) como respaldo para no dejar la carta vacía.
    const selected = menus.find((menu) => menu.isPublic) ?? null;
    const source =
      selected ??
      menus.find((menu) => menu.isActive && menuIsAvailableNow(menu, now)) ??
      menus.find((menu) => menu.isActive) ??
      null;
    const menuAvailableNow =
      source !== null && menuIsAvailableNow(source, now);

    const visible = (source ? [source] : [])
      .map((menu) => {
        const groups = new Map<string, PublicMenuItem[]>();

        for (const row of menu.items) {
          if (!row.item.isActive) continue;

          const group = row.group?.trim() || 'Sin grupo';
          const list = groups.get(group) ?? [];
          const hasOptions =
            row.item.optionGroups.length > 0 ||
            row.item.extras.length > 0;
          const baseImage = this.imageUrl(row.item.catalogEntry);

          if (row.item.variants.length === 0) {
            const offer = this.offerFor(row.item, now);
            list.push({
              id: row.item.id,
              variantId: null,
              name: row.item.name,
              description: row.item.description,
              price: offer?.price ?? Number(row.item.price),
              originalPrice: offer?.originalPrice,
              discountPercent: offer?.discountPercent,
              offerLabel: offer?.offerLabel,
              imageUrl: baseImage,
              isSoldOut: row.item.isSoldOut,
              isCombo: row.item.isCombo,
              allergens: row.item.allergens,
              prepMinutes: row.item.prepMinutes,
              hasOptions,
            });
          } else {
            for (const variant of row.item.variants) {
              const priceAdjust = Number(variant.priceAdjust);
              const offer = this.offerFor(row.item, now, priceAdjust);
              const variantImage = this.imageUrl({
                imageKey: variant.imageKey,
                imageUrl: variant.imageUrl,
              });

              list.push({
                id: row.item.id,
                variantId: variant.id,
                name: `${row.item.name} ${variant.name}`.trim(),
                description: variant.description ?? row.item.description,
                price: offer?.price ?? Number(row.item.price) + priceAdjust,
                originalPrice: offer?.originalPrice,
                discountPercent: offer?.discountPercent,
                offerLabel: offer?.offerLabel,
                imageUrl: variantImage ?? baseImage,
                isSoldOut: row.item.isSoldOut,
                isCombo: row.item.isCombo,
                allergens: row.item.allergens,
                prepMinutes: variant.prepMinutes ?? row.item.prepMinutes,
                hasOptions,
              });
            }
          }

          groups.set(group, list);
        }

        const ordered = [
          ...menu.groups.filter((group) => groups.has(group)),
          ...[...groups.keys()]
            .filter((group) => !menu.groups.includes(group))
            .sort((left, right) => left.localeCompare(right, 'es')),
        ];

        return {
          id: menu.id,
          name: menu.name,
          description: menu.description,
          groups: ordered.map((group) => ({
            name: group,
            items: groups.get(group) ?? [],
          })),
        };
      })
      .filter((menu) => menu.groups.length > 0);

    const allItems = visible.flatMap((menu) =>
      menu.groups.flatMap((group) => group.items),
    );
    const offers = allItems.filter((item) => item.offerLabel).slice(0, 6);
    const featured = await this.featured(organization.id, allItems);
    const onlinePaymentEnabled = await this.onlinePaymentEnabled(
      organization.id,
    );

    const branches = await this.prisma.branch.findMany({
      where: { organizationId: organization.id, isActive: true },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, address: true },
    });

    const message = !source
      ? 'Este negocio todavía no publicó su menú digital.'
      : visible.length === 0
        ? 'La carta no tiene artículos disponibles en este momento.'
        : null;

    return {
      organization: this.organizationView(organization),
      settings,
      menus: visible,
      featured,
      offers,
      onlinePaymentEnabled,
      menuAvailableNow,
      branches,
      ...(message ? { message } : {}),
      ...(input.branch ? { branch: await this.branchView(organization.id, input.branch) } : {}),
    };
  }

  async item(input: {
    slug?: string;
    host?: string;
    itemId: string;
  }) {
    const organization = await this.resolveOrganization(input);
    const settings = await this.settings(organization.id);

    if (!settings.enabled) {
      throw new NotFoundException('Artículo no encontrado');
    }

    const now = new Date();
    const menuSelect = {
      id: true,
      name: true,
      daysOfWeek: true,
      startTime: true,
      endTime: true,
      startsAt: true,
      endsAt: true,
      isActive: true,
      items: { select: { itemId: true, group: true } },
    } as const;

    // El menú elegido manda: un artículo fuera de esa carta no se puede pedir
    // aunque pertenezca a otro menú activo de la organización.
    const [selected, menus] = await Promise.all([
      this.prisma.menu.findFirst({
        where: { organizationId: organization.id, isPublic: true },
        select: menuSelect,
      }),
      this.prisma.menu.findMany({
        where: {
          organizationId: organization.id,
          isActive: true,
          items: { some: { itemId: input.itemId } },
        },
        select: menuSelect,
      }),
    ]);

    const publicMenus = selected ? [selected] : menus;
    const available = selected
      ? selected.items.some((row) => row.itemId === input.itemId)
      : menus.some((menu) => menuIsAvailableNow(menu, now));

    if (!available) {
      throw new NotFoundException('Artículo no disponible');
    }

    const item = await this.prisma.item.findFirst({
      where: {
        id: input.itemId,
        organizationId: organization.id,
        isActive: true,
      },
      select: {
        id: true,
        name: true,
        description: true,
        price: true,
        isSoldOut: true,
        isCombo: true,
        allergens: true,
        prepMinutes: true,
        promotions: {
          where: { isActive: true },
          take: 1,
          select: {
            id: true,
            name: true,
            type: true,
            value: true,
            payQuantity: true,
            getQuantity: true,
            specialPrice: true,
            freeItemId: true,
            freeVariantId: true,
            discountedItemId: true,
            discountedVariantId: true,
            startsAt: true,
            endsAt: true,
            daysOfWeek: true,
            startTime: true,
            endTime: true,
          },
        },
        comboComponents: {
          select: {
            componentItemId: true,
            componentVariantId: true,
            componentItem: { select: { price: true } },
            variant: { select: { priceAdjust: true } },
          },
        },
        catalogEntry: { select: { imageKey: true, imageUrl: true } },
        variants: {
          where: { isActive: true },
          orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }],
          select: {
            id: true,
            name: true,
            priceAdjust: true,
            isPrimary: true,
            description: true,
            prepMinutes: true,
            imageKey: true,
            imageUrl: true,
          },
        },
        extras: {
          where: { isActive: true },
          orderBy: { name: 'asc' },
          select: { id: true, name: true, price: true },
        },
        optionGroups: {
          orderBy: { sortOrder: 'asc' },
          select: {
            id: true,
            isRequired: true,
            selection: true,
            minSelect: true,
            maxSelect: true,
            group: { select: { name: true, description: true } },
            values: {
              where: { isActive: true },
              orderBy: { sortOrder: 'asc' },
              select: {
                id: true,
                customName: true,
                priceDelta: true,
                isDefault: true,
                value: { select: { name: true } },
              },
            },
          },
        },
      },
    });

    if (!item) throw new NotFoundException('Artículo no encontrado');

    const offer = this.offerFor(item, now);
    const suggestions = await this.suggestionsFor(
      organization.id,
      input.itemId,
      publicMenus,
      now,
    );

    return {
      organization: this.organizationView(organization),
      settings,
      item: {
        id: item.id,
        name: item.name,
        description: item.description,
        price: offer?.price ?? Number(item.price),
        originalPrice: offer?.originalPrice,
        discountPercent: offer?.discountPercent,
        offerLabel: offer?.offerLabel,
        imageUrl: this.imageUrl(item.catalogEntry),
        isSoldOut: item.isSoldOut,
        isCombo: item.isCombo,
        allergens: item.allergens,
        prepMinutes: item.prepMinutes,
        variants: item.variants.map((variant) => ({
          id: variant.id,
          name: variant.name,
          priceAdjust: Number(variant.priceAdjust),
          isPrimary: variant.isPrimary,
          description: variant.description,
          prepMinutes: variant.prepMinutes,
          imageUrl: this.imageUrl({
            imageKey: variant.imageKey,
            imageUrl: variant.imageUrl,
          }),
        })),
        extras: item.extras.map((extra) => ({
          id: extra.id,
          name: extra.name,
          price: Number(extra.price),
        })),
        optionGroups: item.optionGroups.map((group) => ({
          id: group.id,
          name: group.group.name,
          description: group.group.description,
          isRequired: group.isRequired,
          selection: group.selection,
          minSelect: group.minSelect,
          maxSelect: group.maxSelect,
          values: group.values.map((value) => ({
            id: value.id,
            name: value.customName ?? value.value?.name ?? 'Opción',
            priceDelta: Number(value.priceDelta),
            isDefault: value.isDefault,
          })),
        })),
        suggestions,
      },
    };
  }

  async table(token: string) {
    const table = await this.prisma.diningTable.findFirst({
      where: {
        qrToken: token,
        isActive: true,
        organization: { isActive: true },
      },
      select: {
        id: true,
        number: true,
        seats: true,
        qrEnabled: true,
        branchId: true,
        organization: {
          select: {
            id: true,
            name: true,
            slug: true,
            brandColor: true,
            logoUrl: true,
            address: true,
            currency: true,
            pricesIncludeTax: true,
          },
        },
        branch: { select: { id: true, name: true, address: true } },
      },
    });

    if (!table || !table.qrEnabled) {
      throw new NotFoundException('Mesa no encontrada');
    }

    const settings = await this.settings(table.organization.id);

    return {
      organization: this.organizationView(table.organization),
      settings,
      table: {
        id: table.id,
        number: table.number,
        seats: table.seats,
      },
      branch: table.branch,
    };
  }

  async resolveOrganization(input: { slug?: string; host?: string }) {
    const slug = input.slug?.trim().toLowerCase();
    const host = input.host
      ?.trim()
      .toLowerCase()
      .replace(/:\d+$/, '')
      .replace(/\.$/, '');

    const select = {
      id: true,
      name: true,
      slug: true,
      brandColor: true,
      logoUrl: true,
      address: true,
      currency: true,
      pricesIncludeTax: true,
      isActive: true,
    } as const;

    let organization = null;

    if (slug) {
      organization = await this.prisma.organization.findUnique({
        where: { slug },
        select,
      });

      if (!organization) {
        const alias = await this.prisma.slugAlias.findUnique({
          where: { slug },
          select: { organizationId: true },
        });
        if (alias) {
          organization = await this.prisma.organization.findUnique({
            where: { id: alias.organizationId },
            select,
          });
        }
      }
    } else if (host) {
      organization = await this.prisma.organization.findFirst({
        where: {
          domain: host,
          domainVerifiedAt: { not: null },
          isActive: true,
        },
        select,
      });
    }

    if (!organization || !organization.isActive) {
      throw new NotFoundException('Negocio no encontrado');
    }

    return organization;
  }

  private async settings(organizationId: string): Promise<PublicSettings> {
    const [settings, organization] = await Promise.all([
      this.prisma.digitalMenuSettings.findUnique({
        where: { organizationId },
      }),
      this.prisma.organization.findUnique({
        where: { id: organizationId },
        select: {
          transferEnabled: true,
          transferClabe: true,
          transferBank: true,
          transferAccountHolder: true,
          transferInstructions: true,
        },
      }),
    ]);

    const transferEnabled = Boolean(
      organization?.transferEnabled &&
        organization.transferClabe &&
        organization.transferAccountHolder,
    );

    const base: PublicSettings = settings
      ? {
          enabled: settings.enabled,
          orderingEnabled: settings.orderingEnabled,
          tableOrderingEnabled: settings.tableOrderingEnabled,
          pickupEnabled: settings.pickupEnabled,
          deliveryEnabled: settings.deliveryEnabled,
          deliveryFee: settings.deliveryFeeCents / 100,
          minOrder: settings.minOrderCents / 100,
          pickupInstructions: settings.pickupInstructions,
          deliveryInstructions: settings.deliveryInstructions,
          registrationEnabled: settings.registrationEnabled,
          guestCheckout: settings.guestCheckout,
          welcomeMessage: settings.welcomeMessage,
          footerMessage: settings.footerMessage,
          showAddress: settings.showAddress,
          bannerUrl: settings.bannerUrl,
          transferEnabled: false,
          transferClabe: null,
          transferBank: null,
          transferAccountHolder: null,
          transferInstructions: null,
        }
      : { ...DEFAULT_SETTINGS };

    return {
      ...base,
      transferEnabled,
      transferClabe: transferEnabled ? organization?.transferClabe ?? null : null,
      transferBank: transferEnabled ? organization?.transferBank ?? null : null,
      transferAccountHolder: transferEnabled
        ? organization?.transferAccountHolder ?? null
        : null,
      transferInstructions: transferEnabled
        ? organization?.transferInstructions ?? null
        : null,
    };
  }

  /** Artículos que suelen comprarse con el producto (90 días). */
  private async suggestionsFor(
    organizationId: string,
    itemId: string,
    menus: Array<{
      id: string;
      daysOfWeek: number[];
      startTime: string | null;
      endTime: string | null;
      startsAt: Date | null;
      endsAt: Date | null;
      isActive: boolean;
      items: Array<{ itemId: string; group: string | null }>;
    }>,
    now: Date,
  ): Promise<PublicMenuItem[]> {
    const visibleRows = menus
      .filter((menu) => menuIsAvailableNow(menu, now))
      .flatMap((menu) => menu.items);
    const visibleIds = new Set(visibleRows.map((row) => row.itemId));

    const since = new Date(Date.now() - 90 * 86_400_000);
    const rounds = await this.prisma.orderItem.findMany({
      where: {
        itemId,
        orderRound: {
          order: {
            organizationId,
            status: 'CLOSED',
            closedAt: { gte: since },
          },
        },
      },
      select: {
        orderRoundId: true,
        orderRound: { select: { orderId: true } },
      },
      distinct: ['orderRoundId'],
      take: 100,
    });
    const orderIds = [
      ...new Set(rounds.map((row) => row.orderRound.orderId)),
    ];

    let suggestionIds: string[] = [];

    if (orderIds.length > 0) {
      const rows = await this.prisma.orderItem.groupBy({
        by: ['itemId'],
        where: {
          orderRound: { orderId: { in: orderIds } },
          itemId: { not: itemId, in: [...visibleIds] },
        },
        _sum: { quantity: true },
        orderBy: { _sum: { quantity: 'desc' } },
        take: 4,
      });

      suggestionIds = rows.map((row) => row.itemId);
    }

    if (suggestionIds.length < 4) {
      const group =
        visibleRows.find((row) => row.itemId === itemId)?.group ?? null;
      const sameGroup = visibleRows
        .filter((row) => row.itemId !== itemId && row.group === group)
        .map((row) => row.itemId);
      const rest = visibleRows
        .map((row) => row.itemId)
        .filter((id) => id !== itemId && !sameGroup.includes(id));

      for (const id of [...sameGroup, ...rest]) {
        if (suggestionIds.length >= 4) break;
        if (!suggestionIds.includes(id)) suggestionIds.push(id);
      }
    }

    if (suggestionIds.length === 0) return [];

    const suggestionItems = await this.prisma.item.findMany({
      where: {
        id: { in: suggestionIds },
        organizationId,
        isActive: true,
      },
      select: {
        id: true,
        name: true,
        description: true,
        price: true,
        isSoldOut: true,
        isCombo: true,
        allergens: true,
        prepMinutes: true,
        catalogEntry: { select: { imageKey: true, imageUrl: true } },
        variants: { where: { isActive: true }, select: { id: true } },
        optionGroups: { select: { id: true } },
        extras: { where: { isActive: true }, select: { id: true } },
        promotions: {
          where: { isActive: true },
          take: 1,
          select: {
            id: true,
            name: true,
            type: true,
            value: true,
            payQuantity: true,
            getQuantity: true,
            specialPrice: true,
            freeItemId: true,
            freeVariantId: true,
            discountedItemId: true,
            discountedVariantId: true,
            startsAt: true,
            endsAt: true,
            daysOfWeek: true,
            startTime: true,
            endTime: true,
          },
        },
        comboComponents: {
          select: {
            componentItemId: true,
            componentVariantId: true,
            componentItem: { select: { price: true } },
            variant: { select: { priceAdjust: true } },
          },
        },
      },
    });

    const byId = new Map(suggestionItems.map((item) => [item.id, item]));

    return suggestionIds.flatMap((id) => {
      const item = byId.get(id);
      if (!item) return [];

      const offer = this.offerFor(item, now);

      return [
        {
          id: item.id,
          name: item.name,
          description: item.description,
          price: offer?.price ?? Number(item.price),
          originalPrice: offer?.originalPrice,
          discountPercent: offer?.discountPercent,
          offerLabel: offer?.offerLabel,
          imageUrl: this.imageUrl(item.catalogEntry),
          isSoldOut: item.isSoldOut,
          isCombo: item.isCombo,
          allergens: item.allergens,
          prepMinutes: item.prepMinutes,
          hasOptions:
            item.variants.length > 0 ||
            item.optionGroups.length > 0 ||
            item.extras.length > 0,
        },
      ];
    });
  }

  /**
   * Precio público de un combo con su oferta activa.
   *
   * Replica la regla del pedido para el precio unitario base. Los tipos 2x1 y
   * 3x2 se anuncian con etiqueta, pero no descuentan una sola unidad.
   */
  private offerFor(
    item: {
      price: Prisma.Decimal;
      promotions: Array<{
        id: string;
        name: string;
        type: PromotionType;
        value: Prisma.Decimal;
        payQuantity: number | null;
        getQuantity: number | null;
        specialPrice: Prisma.Decimal | null;
        freeItemId: string | null;
        freeVariantId: string | null;
        discountedItemId: string | null;
        discountedVariantId: string | null;
        startsAt: Date | null;
        endsAt: Date | null;
        daysOfWeek: number[];
        startTime: string | null;
        endTime: string | null;
      }>;
      comboComponents: Array<{
        componentItemId: string;
        componentVariantId: string | null;
        componentItem: { price: Prisma.Decimal };
        variant: { priceAdjust: Prisma.Decimal } | null;
      }>;
    },
    now: Date,
    variantAdjust = 0,
  ) {
    const promotion = item.promotions.find((candidate) =>
      this.promotionIsActiveNow(candidate, now),
    );
    if (!promotion) return null;

    const basePrice = Number(item.price);
    const price = basePrice + variantAdjust;
    if (!Number.isFinite(price) || price <= 0) return null;

    const componentPrice = (itemId: string | null, variantId: string | null) => {
      if (!itemId) return null;

      const component = item.comboComponents.find(
        (candidate) =>
          candidate.componentItemId === itemId &&
          (candidate.componentVariantId ?? null) === (variantId ?? null),
      );

      if (!component) return null;

      return (
        Number(component.componentItem.price) +
        Number(component.variant?.priceAdjust ?? 0)
      );
    };

    let effective = price;
    let label = promotion.name;

    switch (promotion.type) {
      case PromotionType.PERCENT:
        effective = price * (1 - Number(promotion.value) / 100);
        break;
      case PromotionType.FIXED:
        effective = price - Number(promotion.value);
        break;
      case PromotionType.SPECIAL_PRICE:
        effective =
          Number(promotion.specialPrice ?? basePrice) + variantAdjust;
        break;
      case PromotionType.BOGO:
        label = '2x1';
        break;
      case PromotionType.PAY_X_GET_Y:
        label = `${promotion.payQuantity ?? 1}x${promotion.getQuantity ?? 2}`;
        break;
      case PromotionType.FREE_ITEM: {
        const free = componentPrice(
          promotion.freeItemId,
          promotion.freeVariantId,
        );
        if (free === null) return null;
        effective = price - free;
        break;
      }
      case PromotionType.SECOND_HALF_PRICE: {
        const half = componentPrice(
          promotion.discountedItemId,
          promotion.discountedVariantId,
        );
        if (half === null) return null;
        effective = price - half / 2;
        break;
      }
    }

    effective = Math.min(price, Math.max(0, Number(effective.toFixed(2))));
    const discount = Math.max(0, price - effective);

    if (discount <= 0 && promotion.type !== PromotionType.BOGO && promotion.type !== PromotionType.PAY_X_GET_Y) {
      return null;
    }

    let discountPercent =
      price > 0 ? Math.round((discount / price) * 100) : null;

    // En 2x1 y «paga X lleva Y» el precio unitario no cambia, pero la
    // promoción sí representa un descuento sobre el conjunto. Se calcula para
    // que la carta muestre un badge claro (-50%, -60%, etc.).
    if (promotion.type === PromotionType.BOGO) {
      discountPercent = 50;
    } else if (promotion.type === PromotionType.PAY_X_GET_Y) {
      const pay = Math.max(1, promotion.payQuantity ?? 1);
      const get = Math.max(1, promotion.getQuantity ?? 2);
      discountPercent = Math.round((get / (pay + get)) * 100);
    }

    return {
      price: effective,
      originalPrice: price,
      discountPercent,
      offerLabel: label,
    };
  }

  private promotionIsActiveNow(
    promotion: {
      startsAt: Date | null;
      endsAt: Date | null;
      daysOfWeek: number[];
      startTime: string | null;
      endTime: string | null;
    },
    now: Date,
  ) {
    if (promotion.startsAt && promotion.startsAt > now) return false;
    if (promotion.endsAt && promotion.endsAt < now) return false;
    if (
      promotion.daysOfWeek.length > 0 &&
      !promotion.daysOfWeek.includes(now.getDay())
    ) {
      return false;
    }

    if (promotion.startTime && promotion.endTime) {
      const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(
        now.getMinutes(),
      ).padStart(2, '0')}`;
      const within =
        promotion.startTime <= promotion.endTime
          ? hhmm >= promotion.startTime && hhmm <= promotion.endTime
          : hhmm >= promotion.startTime || hhmm <= promotion.endTime;

      if (!within) return false;
    }

    return true;
  }

  /**
   * Más vendidos de los últimos 30 días, la misma fuente que «Tendencia» del
   * POS. Si el negocio aún no tiene ventas, cae a artículos con imagen.
   */
  private async featured(organizationId: string, items: PublicMenuItem[]) {
    if (items.length === 0) return [];

    const since = new Date(Date.now() - 30 * 86_400_000);
    const rows = await this.prisma.orderItem.groupBy({
      by: ['itemId', 'itemVariantId'],
      where: {
        itemId: { in: items.map((item) => item.id) },
        orderRound: {
          status: { not: OrderRoundStatus.CANCELLED },
          order: {
            organizationId,
            status: 'CLOSED',
            closedAt: { gte: since },
          },
        },
      },
      _sum: { quantity: true },
      orderBy: { _sum: { quantity: 'desc' } },
      take: 10,
    });

    // Cada tarjeta es artículo + presentación. Las ventas sin presentación
    // (`itemVariantId` nulo) solo cuentan para artículos sin presentaciones;
    // las de artículos que hoy tienen presentaciones se ignoran.
    const byKey = new Map<string, PublicMenuItem>();

    for (const item of items) {
      byKey.set(`${item.id}:${item.variantId ?? ""}`, item);
    }

    const result = rows
      .flatMap((row) => {
        const item = byKey.get(`${row.itemId}:${row.itemVariantId ?? ""}`);
        return item ? [item] : [];
      })
      .slice(0, 10);

    if (result.length > 0) return result;

    return items.filter((item) => item.imageUrl).slice(0, 10);
  }

  private async onlinePaymentEnabled(organizationId: string) {
    const connection = await this.prisma.mercadoPagoConnection.findUnique({
      where: { organizationId },
      select: { status: true, expiresAt: true },
    });

    return Boolean(
      connection &&
        connection.status === 'ACTIVE' &&
        connection.expiresAt.getTime() > Date.now(),
    );
  }

  private async branchView(organizationId: string, branchId: string) {
    const branch = await this.prisma.branch.findFirst({
      where: { id: branchId, organizationId, isActive: true },
      select: { id: true, name: true, address: true },
    });

    return branch;
  }

  private organizationView(organization: {
    id: string;
    name: string;
    slug: string;
    brandColor: string | null;
    logoUrl: string | null;
    address: string | null;
    currency: string;
    pricesIncludeTax: boolean;
  }): PublicOrganization {
    return {
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      brandColor: organization.brandColor,
      logoUrl: organization.logoUrl,
      address: organization.address,
      currency: organization.currency,
      pricesIncludeTax: organization.pricesIncludeTax,
    };
  }

  private imageUrl(entry: {
    imageKey?: string | null;
    imageUrl?: string | null;
  } | null) {
    if (!entry) return null;

    // `imageUrl` es la variante optimizada que guarda el catálogo al
    // actualizar la imagen. Es la fuente correcta: `imageKey` es la clave base
    // y el objeto original no se conserva, solo sus variantes.
    if (entry.imageUrl) return entry.imageUrl;

    if (entry.imageKey) {
      try {
        const mainKey = imageMainObjectKey(entry.imageKey) ?? entry.imageKey;
        return publicUrlForKey(mainKey);
      } catch {
        // R2 mal configurado: degradar a null.
      }
    }

    return null;
  }
}

export interface PublicMenuItem {
  id: string;
  /** Presentación concreta; `null`/ausente = artículo sin presentaciones. */
  variantId?: string | null;
  name: string;
  description: string | null;
  price: number;
  originalPrice?: number;
  discountPercent?: number | null;
  offerLabel?: string | null;
  imageUrl: string | null;
  isSoldOut: boolean;
  isCombo: boolean;
  allergens: string[];
  prepMinutes: number | null;
  hasOptions: boolean;
}
