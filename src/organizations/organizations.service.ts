import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { resolveCname, resolveTxt } from 'node:dns/promises';
import { PrismaService } from '../prisma/prisma.service';
import { isEmptyPatch, sameDecimal, sameStringSet } from '../common/patch';
import {
  isValidDomain,
  normalizeDomain,
} from '../common/usernames';
import {
  MAX_SLUG_LENGTH,
  RESERVED_SLUGS,
  isResolvableTenantSlug,
  isValidSlug,
  normalizeSlug,
} from '../common/slug';
import { UpdateOrganizationDto } from './dto/update-organization.dto';
import { CloudflareHostnamesService } from './cloudflare-hostnames.service';
import { StorageService } from '../storage/storage.service';
import { FeaturesService } from '../features/features.service';
import { imageAssetObjectKeys, imageFallbackUrl, imageMainObjectKey } from '../uploads/image-assets';
import {
  storeOptimizedImage,
  storeReceiptLogo,
} from '../uploads/image-storage';
import { PresignImageDto } from '../uploads/dto/presign-image.dto';
import {
  IMAGE_CONTENT_TYPES,
  UPLOAD_URL_EXPIRES_IN,
  buildTempObjectKey,
  deleteR2Object,
  getR2Object,
  isTempObjectKey,
  maxUploadBytes,
  presignPutUrl,
  publicUrlForKey,
  r2PublicBaseUrl,
} from '../uploads/r2';

/** Resultado de una búsqueda de dirección (Nominatim/OpenStreetMap). */
export interface LocationSearchResult {
  label: string;
  latitude: number;
  longitude: number;
  type: string | null;
}

const LOCATION_CACHE_TTL_MS = 5 * 60 * 1000;
const locationCache = new Map<
  string,
  { expires: number; data: LocationSearchResult[] }
>();
let lastNominatimRequest = 0;

@Injectable()
export class OrganizationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hostnames: CloudflareHostnamesService,
    private readonly storage: StorageService,
    private readonly features: FeaturesService,
  ) {}

  async current(organizationId: string | null) {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
    });

    if (!organization) {
      throw new NotFoundException('Organización no encontrada');
    }

    return {
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      domain: organization.domain,
      domainToken: organization.domainToken ?? null,
      domainVerifiedAt: organization.domainVerifiedAt?.toISOString() ?? null,
      customDomainEnabled: organization.customDomainEnabled ?? false,
      slugChanges: organization.slugChanges ?? 0,
      storage: await this.storage.usage(organizationId),
      taxRate: organization.taxRate?.toString() ?? '0.16',
      pricesIncludeTax: organization.pricesIncludeTax ?? true,
      currency: organization.currency ?? 'MXN',
      brandColor: organization.brandColor ?? null,
      theme: organization.theme ?? 'default',
      logoUrl: organization.logoUrl ?? null,
      logoReceiptUrl: organization.logoReceiptKey
        ? publicUrlForKey(organization.logoReceiptKey)
        : null,
      address: organization.address ?? null,
      transferEnabled: organization.transferEnabled,
      transferClabe: organization.transferClabe ?? null,
      transferBank: organization.transferBank ?? null,
      transferAccountHolder: organization.transferAccountHolder ?? null,
      transferInstructions: organization.transferInstructions ?? null,
      latitude: organization.latitude?.toString() ?? null,
      longitude: organization.longitude?.toString() ?? null,
      isActive: organization.isActive,
      businessType: organization.businessType,
      serviceTypes: organization.serviceTypes,
      goals: organization.goals,
      useCoreSuggestions: organization.useCoreSuggestions ?? false,
      practiceMode: organization.practiceMode,
      practiceUntil: organization.practiceUntil?.toISOString() ?? null,
      practiceActive: organization.practiceMode,
    };
  }

  /**
   * Firma la subida directa del logo a R2.
   *
   * Se usa el mismo flujo que las imágenes del catálogo: el navegador sube a
   * `{org}/tmp/` y `finalizeLogo` procesa las variantes.
   */
  async presignLogo(organizationId: string | null, dto: PresignImageDto) {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }

    if (!(dto.contentType in IMAGE_CONTENT_TYPES)) {
      throw new BadRequestException('Formato no admitido. Usa JPG, PNG o WebP');
    }

    const maxBytes = maxUploadBytes();

    if (dto.size > maxBytes) {
      throw new BadRequestException(
        `La imagen supera el máximo de ${Math.round(maxBytes / 1024 / 1024)} MB`,
      );
    }

    await this.storage.assertWithinLimit(organizationId, dto.size);

    const key = buildTempObjectKey(organizationId, dto.contentType);

    return {
      key,
      uploadUrl: await presignPutUrl(key, dto.contentType),
      method: 'PUT' as const,
      headers: { 'Content-Type': dto.contentType },
      expiresIn: UPLOAD_URL_EXPIRES_IN,
      maxBytes,
    };
  }

  /**
   * Procesa el logo subido, genera las variantes del panel y el JPEG de recibo.
   *
   * El JPEG de recibo (384 px de ancho, fondo blanco) es el que se manda a la
   * terminal Point. Las variantes AVIF/JPEG se usan en el panel y los correos.
   */
  async finalizeLogo(organizationId: string | null, key: string) {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }

    if (!isTempObjectKey(organizationId, key)) {
      throw new BadRequestException('La subida no pertenece a este negocio');
    }

    const current = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { logoKey: true, logoReceiptKey: true },
    });

    if (!current) {
      throw new NotFoundException('Organización no encontrada');
    }

    const buffer = await getR2Object(key);

    if (!buffer) {
      throw new NotFoundException('El archivo no se subió a R2');
    }

    const maxBytes = maxUploadBytes();

    if (buffer.length > maxBytes) {
      throw new BadRequestException(
        `La imagen supera el máximo de ${Math.round(maxBytes / 1024 / 1024)} MB`,
      );
    }

    await this.storage.assertWithinLimit(organizationId, buffer.length);

    let stored: Awaited<ReturnType<typeof storeOptimizedImage>> | null = null;
    let receipt: Awaited<ReturnType<typeof storeReceiptLogo>> | null = null;

    try {
      stored = await storeOptimizedImage(
        `${organizationId}/branding/logo`,
        buffer,
      );

      receipt = await storeReceiptLogo(
        `${organizationId}/branding/receipt`,
        buffer,
      );

      const logoUrl = imageFallbackUrl(stored.assets);

      await this.prisma.organization.update({
        where: { id: organizationId },
        data: {
          logoUrl,
          logoKey: stored.key,
          logoReceiptKey: receipt.key,
        },
      });
    } catch (error) {
      if (stored) {
        for (const objectKey of imageAssetObjectKeys(stored.key)) {
          await deleteR2Object(objectKey);
        }
      }

      if (receipt) {
        await deleteR2Object(receipt.key);
      }

      throw error;
    } finally {
      await deleteR2Object(key);
    }

    if (!stored || !receipt) {
      throw new Error('No se generaron las variantes del logo');
    }

    // El logo ya quedó guardado en la organización. Si el contador de
    // almacenamiento falla, no se borran los archivos recién creados.
    await this.storage.add(organizationId, stored.bytes + receipt.bytes);

    if (current.logoKey) {
      await this.storage.releaseImage(organizationId, current.logoKey);
    }

    if (current.logoReceiptKey) {
      await this.storage.releaseImage(organizationId, current.logoReceiptKey);
    }

    return {
      logoUrl: imageFallbackUrl(stored.assets),
      logoReceiptKey: receipt.key,
      logoReceiptUrl: receipt.url,
    };
  }

  /** Quita el logo del negocio y libera sus archivos. */
  async removeLogo(organizationId: string | null) {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }

    const current = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { logoKey: true, logoReceiptKey: true },
    });

    if (!current) {
      throw new NotFoundException('Organización no encontrada');
    }

    await this.prisma.organization.update({
      where: { id: organizationId },
      data: { logoUrl: null, logoKey: null, logoReceiptKey: null },
    });

    if (current.logoKey) {
      await this.storage.releaseImage(organizationId, current.logoKey);
    }

    if (current.logoReceiptKey) {
      await this.storage.releaseImage(organizationId, current.logoReceiptKey);
    }

    return { ok: true };
  }

  /**
   * Genera el JPEG de recibo a partir de un logo existente.
   *
   * Sirve para negocios que tenían el logo como URL antes del nuevo upload.
   * Solo funciona si el archivo está en nuestro R2 (`img.mishef.co`); si es
   * una URL externa, hay que volver a subir el logo.
   */
  async generateReceiptLogo(organizationId: string | null) {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }

    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { logoUrl: true, logoKey: true, logoReceiptKey: true },
    });

    if (!organization) {
      throw new NotFoundException('Organización no encontrada');
    }

    if (organization.logoReceiptKey) {
      return {
        logoReceiptKey: organization.logoReceiptKey,
        logoReceiptUrl: publicUrlForKey(organization.logoReceiptKey),
      };
    }

    const baseUrl = r2PublicBaseUrl();
    let sourceKey: string | null = null;

    if (organization.logoKey) {
      sourceKey = imageMainObjectKey(organization.logoKey);
    } else if (organization.logoUrl?.startsWith(`${baseUrl}/`)) {
      sourceKey = organization.logoUrl.slice(baseUrl.length + 1);
    }

    if (!sourceKey) {
      throw new BadRequestException(
        'El logo actual no está en R2. Vuelve a subirlo con el formulario.',
      );
    }

    const buffer = await getR2Object(sourceKey);

    if (!buffer) {
      throw new NotFoundException('No se encontró el archivo del logo.');
    }

    const receipt = await storeReceiptLogo(
      `${organizationId}/branding/receipt`,
      buffer,
    );

    await this.prisma.organization.update({
      where: { id: organizationId },
      data: { logoReceiptKey: receipt.key },
    });

    await this.storage.add(organizationId, receipt.bytes);

    return {
      logoReceiptKey: receipt.key,
      logoReceiptUrl: receipt.url,
    };
  }

  /**
   * Busca direcciones reales con OpenStreetMap (Nominatim).
   *
   * Se usa para que el dueño elija su local en un mapa en vez de teclear
   * coordenadas. Se limita a México, se cachea 5 minutos y se respeta el
   * límite de 1 petición por segundo de Nominatim. Si el servicio falla, la
   * búsqueda devuelve una lista vacía: nunca bloquea el guardado manual.
   */
  async searchLocation(rawQuery: string): Promise<LocationSearchResult[]> {
    const query = (rawQuery ?? '').trim().slice(0, 120);

    if (query.length < 3) return [];

    const cacheKey = query.toLowerCase();
    const cached = locationCache.get(cacheKey);

    if (cached && cached.expires > Date.now()) {
      return cached.data;
    }

    const wait = Math.max(0, 1000 - (Date.now() - lastNominatimRequest));
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    lastNominatimRequest = Date.now();

    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('q', query);
    url.searchParams.set('limit', '5');
    url.searchParams.set('countrycodes', 'mx');
    url.searchParams.set('addressdetails', '1');

    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': 'Mishef/1.0 (https://mishef.co)',
          'Accept-Language': 'es',
        },
        signal: AbortSignal.timeout(8000),
      });

      if (!response.ok) return [];

      const rows = (await response.json()) as Array<{
        display_name?: string;
        lat?: string;
        lon?: string;
        type?: string;
      }>;

      const data = rows
        .map((row) => ({
          label: row.display_name?.trim() ?? '',
          latitude: Number(row.lat),
          longitude: Number(row.lon),
          type: row.type ?? null,
        }))
        .filter(
          (row) =>
            row.label.length > 0 &&
            Number.isFinite(row.latitude) &&
            Number.isFinite(row.longitude),
        );

      if (locationCache.size > 200) locationCache.clear();
      locationCache.set(cacheKey, {
        expires: Date.now() + LOCATION_CACHE_TTL_MS,
        data,
      });

      return data;
    } catch {
      return [];
    }
  }

  /** Comprueba si un dominio puede usarlo la organización (es único global). */
  async domainAvailable(rawDomain: string) {    const domain = normalizeDomain(rawDomain ?? '');

    if (!isValidDomain(domain)) {
      return { domain, available: false, reason: 'invalid' as const };
    }

    const existing = await this.prisma.organization.findUnique({
      where: { domain },
    });

    if (existing) {
      return { domain, available: false, reason: 'taken' as const };
    }

    return { domain, available: true };
  }

  /**
   * Comprueba si una dirección (`micafeteria`) puede usarse como subdominio.
   *
   * Es única global porque se resuelve por host: dos negocios con el mismo
   * slug harían imposible saber a cuál pertenece la petición.
   */
  async slugAvailable(rawSlug: string) {
    const slug = normalizeSlug(rawSlug ?? '');

    if (!isValidSlug(slug)) {
      return {
        slug,
        available: false,
        reason: RESERVED_SLUGS.has(slug) ? ('reserved' as const) : ('invalid' as const),
      };
    }

    const [existing, alias] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { slug },
        select: { id: true },
      }),
      this.prisma.slugAlias.findUnique({
        where: { slug },
        select: { organizationId: true },
      }),
    ]);

    if (existing || alias) {
      return { slug, available: false, reason: 'taken' as const };
    }

    return { slug, available: true };
  }

  /**
   * Sugiere una dirección a partir del nombre del negocio.
   *
   * Si la ideal está ocupada, prueba sufijos cortos (`-2`, `-3`…) para que el
   * usuario no tenga que inventar. Devuelve siempre un slug válido.
   */
  async slugSuggestion(rawName: string) {
    const base = normalizeSlug(rawName ?? '') || 'mi-negocio';

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const candidate =
        attempt === 0 ? base : `${base.slice(0, MAX_SLUG_LENGTH - 4)}-${attempt + 1}`;

      if (!isValidSlug(candidate)) continue;

      const [existing, alias] = await Promise.all([
        this.prisma.organization.findUnique({
          where: { slug: candidate },
          select: { id: true },
        }),
        this.prisma.slugAlias.findUnique({
          where: { slug: candidate },
          select: { slug: true },
        }),
      ]);

      if (!existing && !alias) {
        return { slug: candidate, available: true as const };
      }
    }

    return { slug: base, available: false as const };
  }

  /**
   * Datos públicos de un negocio a partir de su dirección.
   *
   * Lo usa el middleware del frontend para resolver `micafeteria.mishef.co`
   * antes de que exista una sesión. Nunca devuelve datos internos.
   */
  async tenant(rawSlug: string) {
    const slug = normalizeSlug(rawSlug ?? '');

    if (!isResolvableTenantSlug(slug)) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const select = {
      id: true,
      name: true,
      slug: true,
      isActive: true,
      brandColor: true,
      logoUrl: true,
      address: true,
      latitude: true,
      longitude: true,
    } as const;

    let organization = await this.prisma.organization.findUnique({
      where: { slug },
      select,
    });

    // Dirección anterior: se resuelve igual y la web redirige 301 a la nueva.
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

    if (!organization || !organization.isActive) {
      throw new NotFoundException('Negocio no encontrado');
    }

    return {
      name: organization.name,
      slug: organization.slug,
      /** Dirección usada en la petición; si difiere, hay que redirigir. */
      requestedSlug: slug,
      brandColor: organization.brandColor ?? null,
      logoUrl: organization.logoUrl ?? null,
      address: organization.address ?? null,
      latitude: organization.latitude?.toString() ?? null,
      longitude: organization.longitude?.toString() ?? null,
    };
  }

  /** Nombre del TXT donde el negocio publica el token de verificación. */
  private domainTxtName(domain: string): string {
    return `_mishef.${domain}`;
  }

  /** Hostname público del fallback origin de Cloudflare for SaaS. */
  private get saasOrigin(): string {
    return (process.env.SAAS_FALLBACK_ORIGIN ?? 'saas.mishef.co')
      .trim()
      .toLowerCase();
  }

  private get tenantBaseDomain(): string {
    return (process.env.TENANT_DOMAIN ?? 'mishef.co').trim().toLowerCase();
  }

  private domainInstructions(
    slug: string,
    domain: string,
    token: string,
    verifiedAt: Date | null,
  ) {
    return {
      domain,
      status: verifiedAt ? ('verified' as const) : ('pending' as const),
      verifiedAt: verifiedAt?.toISOString() ?? null,
      /** Registro CNAME que apunta al subdominio del negocio. */
      cname: { name: domain, value: this.saasOrigin },
      /** Registro TXT que demuestra el control del dominio. */
      txt: { name: this.domainTxtName(domain), value: token },
    };
  }

  /**
   * Conecta un dominio propio. Queda **pendiente** hasta que el DNS responda:
   * un dominio escrito a mano sin verificar no debe servir tráfico, porque
   * cualquiera podría reclamar el de otro.
   */
  async setDomain(organizationId: string | null, rawDomain: string) {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }

    const current = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        id: true,
        slug: true,
        domain: true,
        domainToken: true,
        domainVerifiedAt: true,
        customDomainEnabled: true,
        subscription: { include: { plan: true } },
      },
    });

    if (!current) {
      throw new NotFoundException('Organización no encontrada');
    }

    if (
      !current.customDomainEnabled &&
      !current.subscription?.plan.customDomain
    ) {
      throw new ForbiddenException(
        'Tu plan no incluye dominio propio. Actualiza el plan para conectarlo.',
      );
    }

    const domain = normalizeDomain(rawDomain ?? '');

    if (!isValidDomain(domain)) {
      throw new BadRequestException('El dominio no es válido');
    }

    // Volver a enviar el mismo dominio no rota el token: si el DNS ya estaba
    // publicado, el negocio no tiene que volver a tocar su proveedor.
    if (domain === current.domain && current.domainToken) {
      return this.domainInstructions(
        current.slug,
        domain,
        current.domainToken,
        current.domainVerifiedAt,
      );
    }

    const taken = await this.prisma.organization.findUnique({
      where: { domain },
      select: { id: true },
    });

    if (taken && taken.id !== organizationId) {
      throw new ConflictException('Ese dominio ya está en uso');
    }

    const token = `mishef-verify=${randomBytes(16).toString('hex')}`;

    await this.prisma.organization.update({
      where: { id: organizationId },
      data: { domain, domainToken: token, domainVerifiedAt: null },
    });

    return this.domainInstructions(current.slug, domain, token, null);
  }

  /**
   * Comprueba el CNAME y el TXT contra el DNS real.
   *
   * Devuelve qué falló en lugar de lanzar: el panel muestra dos palomitas y el
   * usuario entiende qué registro le falta.
   */
  async verifyDomain(organizationId: string | null) {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }

    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        slug: true,
        domain: true,
        domainToken: true,
        domainVerifiedAt: true,
      },
    });

    if (!organization?.domain || !organization.domainToken) {
      throw new BadRequestException('Primero conecta un dominio');
    }

    const expectedCname = this.saasOrigin;
    let txt = false;
    let cname = false;

    try {
      const records = await resolveTxt(
        this.domainTxtName(organization.domain),
      );
      txt = records
        .map((parts) => parts.join(''))
        .some((value) => value.trim() === organization.domainToken);
    } catch {
      txt = false;
    }

    try {
      const records = await resolveCname(organization.domain);
      cname = records.some(
        (value) => value.replace(/\.$/, '').toLowerCase() === expectedCname,
      );
    } catch {
      cname = false;
    }

    if (txt && cname) {
      const verifiedAt = new Date();

      // Cloudflare for SaaS: al verificar, se registra el hostname para que el
      // certificado del dominio del cliente se emita solo.
      const providerId = await this.hostnames.create(organization.domain);

      await this.prisma.organization.update({
        where: { id: organizationId },
        data: {
          domainVerifiedAt: verifiedAt,
          ...(providerId ? { domainProviderId: providerId } : {}),
        },
      });

      return {
        verified: true as const,
        checks: { txt: true, cname: true },
        provider: providerId ? ('cloudflare' as const) : null,
        ...this.domainInstructions(
          organization.slug,
          organization.domain,
          organization.domainToken,
          verifiedAt,
        ),
      };
    }

    return {
      verified: false as const,
      checks: { txt, cname },
      ...this.domainInstructions(
        organization.slug,
        organization.domain,
        organization.domainToken,
        null,
      ),
    };
  }

  /** Desconecta el dominio y borra el token. */
  async removeDomain(organizationId: string | null) {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }

    const current = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { domainProviderId: true },
    });

    if (current?.domainProviderId) {
      await this.hostnames.remove(current.domainProviderId);
    }

    await this.prisma.organization.update({
      where: { id: organizationId },
      data: {
        domain: null,
        domainToken: null,
        domainVerifiedAt: null,
        domainProviderId: null,
      },
    });

    return { ok: true };
  }

  /**
   * Resuelve un negocio por su dominio propio **verificado**.
   *
   * Solo devuelve datos públicos. Un dominio pendiente no resuelve: si no, se
   * podría reclamar el de otra persona y recibir su tráfico.
   */
  async tenantByDomain(rawHost: string) {
    const host = (rawHost ?? '')
      .trim()
      .toLowerCase()
      .replace(/:\d+$/, '')
      .replace(/\.$/, '');

    if (!isValidDomain(host)) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const organization = await this.prisma.organization.findFirst({
      where: {
        domain: host,
        domainVerifiedAt: { not: null },
        isActive: true,
      },
      select: {
        name: true,
        slug: true,
        brandColor: true,
        logoUrl: true,
        address: true,
        latitude: true,
        longitude: true,
      },
    });

    if (!organization) {
      throw new NotFoundException('Negocio no encontrado');
    }

    return {
      name: organization.name,
      slug: organization.slug,
      brandColor: organization.brandColor ?? null,
      logoUrl: organization.logoUrl ?? null,
      address: organization.address ?? null,
      latitude: organization.latitude?.toString() ?? null,
      longitude: organization.longitude?.toString() ?? null,
    };
  }

  /**
   * Cambia la dirección del negocio.
   *
   * Durante el onboarding (primera configuración) es libre; después solo se
   * permite **un** cambio. El slug anterior queda como alias para que los
   * enlaces y QR ya impresos sigan funcionando con un 301.
   */
  async changeSlug(
    organizationId: string | null,
    userId: string,
    rawSlug: string,
  ) {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }

    const [current, user] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { id: organizationId },
        select: {
          id: true,
          slug: true,
          slugChanges: true,
        },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { onboardedAt: true },
      }),
    ]);

    if (!current) {
      throw new NotFoundException('Organización no encontrada');
    }

    const slug = normalizeSlug(rawSlug ?? '');

    if (!isValidSlug(slug)) {
      throw new BadRequestException(
        'La dirección no es válida o está reservada',
      );
    }

    if (slug === current.slug) {
      throw new BadRequestException('Es la misma dirección que ya tienes');
    }

    // Primera configuración: el onboarding puede fijarla sin gastar el cambio.
    const isInitialSetup = !user?.onboardedAt;

    if (!isInitialSetup && current.slugChanges >= 1) {
      throw new ForbiddenException('Ya usaste tu cambio de dirección');
    }

    const [takenOrg, takenAlias] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { slug },
        select: { id: true },
      }),
      this.prisma.slugAlias.findUnique({
        where: { slug },
        select: { organizationId: true },
      }),
    ]);

    if (takenOrg && takenOrg.id !== organizationId) {
      throw new ConflictException('Esa dirección ya está en uso');
    }

    if (takenAlias && takenAlias.organizationId !== organizationId) {
      throw new ConflictException('Esa dirección ya está en uso');
    }

    return this.prisma.$transaction(async (tx) => {
      // Volver a una dirección propia anterior: se borra el alias para no
      // crear un bucle de redirecciones.
      if (takenAlias?.organizationId === organizationId) {
        await tx.slugAlias.delete({ where: { slug } });
      }

      await tx.slugAlias.upsert({
        where: { slug: current.slug },
        create: { slug: current.slug, organizationId },
        update: {},
      });

      const updated = await tx.organization.update({
        where: { id: organizationId },
        data: {
          slug,
          ...(isInitialSetup ? {} : { slugChanges: { increment: 1 } }),
        },
        select: { slug: true, slugChanges: true },
      });

      await tx.auditLog.create({
        data: {
          organizationId,
          action: 'organization.slug_changed',
          entity: 'Organization',
          entityId: organizationId,
          oldValues: { slug: current.slug },
          newValues: { slug },
        },
      });

      return updated;
    });
  }

  async update(organizationId: string | null, dto: UpdateOrganizationDto) {    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }

    const current = await this.prisma.organization.findUnique({
      where: { id: organizationId },
    });

    if (!current) {
      throw new NotFoundException('Organización no encontrada');
    }

    const data: {
      name?: string;
      taxRate?: Prisma.Decimal;
      pricesIncludeTax?: boolean;
      currency?: string;
      brandColor?: string | null;
      theme?: string;
      logoUrl?: string | null;
      address?: string | null;
      transferEnabled?: boolean;
      transferClabe?: string | null;
      transferBank?: string | null;
      transferAccountHolder?: string | null;
      transferInstructions?: string | null;
      latitude?: Prisma.Decimal | null;
      longitude?: Prisma.Decimal | null;
      businessType?: string;
      serviceTypes?: string[];
      goals?: string[];
      hasBranches?: boolean;
      useCoreSuggestions?: boolean;
      practiceMode?: boolean;
      practiceUntil?: Date | null;
    } = {};

    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (name !== current.name) data.name = name;
    }

    if (dto.taxRate !== undefined) {
      if (dto.taxRate < 0 || dto.taxRate > 1) {
        throw new BadRequestException(
          'La tasa de IVA debe estar entre 0 y 1 (0.16 = 16 %)',
        );
      }

      const taxRate = new Prisma.Decimal(dto.taxRate);
      if (!sameDecimal(taxRate, current.taxRate)) data.taxRate = taxRate;
    }

    if (
      dto.pricesIncludeTax !== undefined &&
      dto.pricesIncludeTax !== current.pricesIncludeTax
    ) {
      data.pricesIncludeTax = dto.pricesIncludeTax;
    }

    if (dto.currency !== undefined && dto.currency !== current.currency) {
      data.currency = dto.currency;
    }

    if (dto.businessType !== undefined && dto.businessType !== current.businessType) {
      data.businessType = dto.businessType;
    }

    if (dto.brandColor !== undefined) {
      const brandColor = dto.brandColor?.trim().toLowerCase() || null;
      if (brandColor !== (current.brandColor ?? null)) {
        data.brandColor = brandColor;
      }
    }

    if (dto.theme !== undefined && dto.theme !== current.theme) {
      data.theme = dto.theme;
    }

    if (dto.logoUrl !== undefined) {
      const logoUrl = dto.logoUrl?.trim() || null;
      if (logoUrl !== (current.logoUrl ?? null)) {
        data.logoUrl = logoUrl;
      }
    }

    if (dto.address !== undefined) {
      const address = dto.address?.trim() || null;
      if (address !== (current.address ?? null)) {
        data.address = address;
      }
    }

    const transferClabe =
      dto.transferClabe !== undefined
        ? dto.transferClabe?.trim() || null
        : current.transferClabe;
    const transferAccountHolder =
      dto.transferAccountHolder !== undefined
        ? dto.transferAccountHolder?.trim() || null
        : current.transferAccountHolder;
    const transferEnabled =
      dto.transferEnabled !== undefined
        ? dto.transferEnabled
        : current.transferEnabled;

    if (transferEnabled && (!transferClabe || !transferAccountHolder)) {
      throw new BadRequestException(
        'Para activar transferencias indica la CLABE y el titular de la cuenta',
      );
    }

    if (
      dto.transferEnabled !== undefined &&
      dto.transferEnabled !== current.transferEnabled
    ) {
      data.transferEnabled = dto.transferEnabled;
    }

    if (
      dto.transferClabe !== undefined &&
      transferClabe !== (current.transferClabe ?? null)
    ) {
      data.transferClabe = transferClabe;
    }

    if (dto.transferBank !== undefined) {
      const transferBank = dto.transferBank?.trim() || null;
      if (transferBank !== (current.transferBank ?? null)) {
        data.transferBank = transferBank;
      }
    }

    if (
      dto.transferAccountHolder !== undefined &&
      transferAccountHolder !== (current.transferAccountHolder ?? null)
    ) {
      data.transferAccountHolder = transferAccountHolder;
    }

    if (dto.transferInstructions !== undefined) {
      const transferInstructions = dto.transferInstructions?.trim() || null;
      if (transferInstructions !== (current.transferInstructions ?? null)) {
        data.transferInstructions = transferInstructions;
      }
    }

    if (dto.latitude !== undefined) {
      if (dto.latitude === null) {
        if (current.latitude !== null) data.latitude = null;
      } else {
        const latitude = new Prisma.Decimal(dto.latitude);
        if (!sameDecimal(latitude, current.latitude)) {
          data.latitude = latitude;
        }
      }
    }

    if (dto.longitude !== undefined) {
      if (dto.longitude === null) {
        if (current.longitude !== null) data.longitude = null;
      } else {
        const longitude = new Prisma.Decimal(dto.longitude);
        if (!sameDecimal(longitude, current.longitude)) {
          data.longitude = longitude;
        }
      }
    }

    if (
      dto.serviceTypes !== undefined &&
      !sameStringSet(current.serviceTypes, dto.serviceTypes)
    ) {
      data.serviceTypes = dto.serviceTypes;
    }

    if (dto.goals !== undefined && !sameStringSet(current.goals, dto.goals)) {
      data.goals = dto.goals;
    }

    if (
      dto.hasBranches !== undefined &&
      dto.hasBranches !== current.hasBranches
    ) {
      data.hasBranches = dto.hasBranches;
    }

    if (
      dto.useCoreSuggestions !== undefined &&
      dto.useCoreSuggestions !== (current.useCoreSuggestions ?? false)
    ) {
      data.useCoreSuggestions = dto.useCoreSuggestions;
    }

    if (dto.practiceMode !== undefined) {
      if (!dto.practiceMode) {
        if (current.practiceMode || current.practiceUntil) {
          data.practiceMode = false
          data.practiceUntil = null
        }
      } else if (!current.practiceMode) {
        // El modo práctica ahora es manual: no hay ventana automática.
        data.practiceMode = true
        data.practiceUntil = null
      }
    }

    const organization = isEmptyPatch(data)
      ? current
      : await this.prisma.organization.update({
          where: { id: organizationId },
          data,
        });

    if (data.goals !== undefined) {
      await this.features.applyOnboardingModules(organizationId, data.goals);
    }

    return {
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      domain: organization.domain,
      domainToken: organization.domainToken ?? null,
      domainVerifiedAt: organization.domainVerifiedAt?.toISOString() ?? null,
      customDomainEnabled: organization.customDomainEnabled ?? false,
      slugChanges: organization.slugChanges ?? 0,
      taxRate: organization.taxRate?.toString() ?? '0.16',
      pricesIncludeTax: organization.pricesIncludeTax ?? true,
      currency: organization.currency ?? 'MXN',
      brandColor: organization.brandColor ?? null,
      theme: organization.theme ?? 'default',
      logoUrl: organization.logoUrl ?? null,
      address: organization.address ?? null,
      transferEnabled: organization.transferEnabled,
      transferClabe: organization.transferClabe ?? null,
      transferBank: organization.transferBank ?? null,
      transferAccountHolder: organization.transferAccountHolder ?? null,
      transferInstructions: organization.transferInstructions ?? null,
      latitude: organization.latitude?.toString() ?? null,
      longitude: organization.longitude?.toString() ?? null,
      isActive: organization.isActive,
      businessType: organization.businessType,
      serviceTypes: organization.serviceTypes,
      goals: organization.goals,
      hasBranches: organization.hasBranches,
      useCoreSuggestions: organization.useCoreSuggestions ?? false,
      practiceMode: organization.practiceMode,
      practiceUntil: organization.practiceUntil?.toISOString() ?? null,
      practiceActive: organization.practiceMode,
    };
  }

  /**
   * Cierra el modo práctica (idempotente).
   *
   * Lo puede llamar cualquier miembro autenticado: solo apaga la medición de
   * operación de la organización, no toca ventas ni inventario.
   */
  async endPractice(organizationId: string | null) {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }

    await this.prisma.organization.updateMany({
      where: { id: organizationId },
      data: { practiceMode: false, practiceUntil: null },
    });

    return { practiceMode: false, practiceUntil: null };
  }
}
