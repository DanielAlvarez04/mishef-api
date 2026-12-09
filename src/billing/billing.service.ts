import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BillingInterval,
  BranchCreditStatus,
  OrganizationSubscription,
  Plan,
  PlanChange,
  PlanChangeStatus,
  Prisma,
  Role,
  SubscriptionCheckoutMode,
  SubscriptionProvider,
  SubscriptionPurchase,
  SubscriptionPurchaseKind,
  SubscriptionPurchaseStatus,
  SubscriptionStatus,
} from '@prisma/client';

import { verifyMercadoPagoSignature } from '../common/webhook-signature';
import { PrismaService } from '../prisma/prisma.service';
import {
  BillingClient,
  BillingProviderError,
  MpAuthorizedPayment,
  MpPayment,
  MpPreapproval,
  MpPreference,
  isTransientBillingError,
} from './billing.client';
import {
  addInterval,
  centsToAmount,
  daysUntil,
  planAmountCents,
  quoteProratedDifference,
  quoteUpgrade,
  UpgradeQuote,
} from './billing.calculator';
import {
  BranchCheckoutDto,
  ChangePlanDto,
  ConfirmPurchaseDto,
  CreatePlanDto,
  ManualSubscriptionDto,
  PlatformOrganizationsQueryDto,
  SubscribeDto,
  UpdatePlanDto,
} from './dto/billing.dto';

const DAY_MS = 24 * 60 * 60 * 1000;
const GRACE_DAYS = 5;
/** Una compra pendiente sin pagar deja de mostrarse/reutilizarse tras 24 h. */
const PURCHASE_PENDING_TTL_MS = 24 * 60 * 60 * 1000;
/** Primera conciliación tras arrancar: deja pasar el pico de inicio. */
const RECONCILE_INITIAL_DELAY_MS = 2 * 60 * 1000;
/** Respaldo del webhook: concilia suscripciones cada 6 horas. */
const RECONCILE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const RECONCILE_BATCH = 200;

export interface PlanView {
  id: string;
  code: string;
  name: string;
  description: string | null;
  priceMonthly: number;
  priceYearly: number;
  currency: string;
  perBranch: boolean;
  trialDays: number;
  maxBranches: number | null;
  maxUsersPerBranch: number | null;
  maxImagesPerItem: number;
  maxVideosPerItem: number;
  maxStorageBytes: number | null;
  maxInventoryItems: number | null;
  customDomain: boolean;
  isActive: boolean;
  isPublic: boolean;
  sortOrder: number;
  features: unknown;
}

export interface BillingUsage {
  branches: number;
  users: number;
  storageBytes: number;
}

interface EntitlementQuote {
  subscription: OrganizationSubscription & { plan: Plan };
  fromPlan: Plan;
  toPlan: Plan;
  kind: SubscriptionPurchaseKind;
  checkoutMode: SubscriptionCheckoutMode;
  interval: BillingInterval;
  fromQuantity: number;
  toQuantity: number;
  creditCents: number;
  chargeCents: number;
  recurringAmountCents: number;
  periodStart: Date | null;
  periodEnd: Date | null;
  daysRemaining: number;
  currentTotalCents: number;
}

export interface BranchCreditView {
  id: string;
  status: BranchCreditStatus;
  expiresAt: string | null;
  createdAt: string;
}

export interface SubscriptionView {
  id: string;
  status: SubscriptionStatus;
  provider: SubscriptionProvider;
  interval: BillingInterval;
  quantity: number;
  unitAmount: number;
  currency: string;
  providerPreapprovalId: string | null;
  payerEmail: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  trialEndsAt: string | null;
  graceEndsAt: string | null;
  canceledAt: string | null;
  pausedAt: string | null;
  creditBalanceCents: number;
  plan: PlanView;
  usage: BillingUsage;
  branchCredits: BranchCreditView[];
  pendingPurchase: SubscriptionPurchaseView | null;
  daysLeft: number;
  canWrite: boolean;
  isLegacy: boolean;
  nextChargeAt: string | null;
}

export interface EntitlementQuoteView {
  kind: SubscriptionPurchaseKind;
  checkoutMode: SubscriptionCheckoutMode;
  fromPlan: PlanView;
  toPlan: PlanView;
  interval: BillingInterval;
  fromQuantity: number;
  toQuantity: number;
  creditCents: number;
  chargeCents: number;
  recurringAmountCents: number;
  periodStart: string | null;
  periodEnd: string | null;
  daysRemaining: number;
  currentTotalCents: number;
}

export interface SubscriptionPurchaseView extends EntitlementQuoteView {
  id: string;
  status: SubscriptionPurchaseStatus;
  initPoint: string | null;
  applied: boolean;
  createdAt: string;
}

export interface PurchaseCheckoutView {
  purchaseId: string;
  initPoint: string | null;
  preapprovalId: string | null;
  applied: boolean;
  quote: EntitlementQuoteView;
}

export interface UpgradeQuoteView extends UpgradeQuote {
  currentPlan: PlanView;
  targetPlan: PlanView;
  currentTotalCents: number;
  checkoutMode: SubscriptionCheckoutMode;
  /** Compra creada para este cambio, si aplica. */
  purchaseId?: string;
}

export interface PlatformOrganizationRow {
  id: string;
  name: string;
  slug: string;
  domain: string | null;
  isActive: boolean;
  createdAt: Date;
  plan: PlanView | null;
  status: SubscriptionStatus | null;
  provider: SubscriptionProvider | null;
  interval: BillingInterval | null;
  quantity: number;
  currentPeriodEnd: Date | null;
  trialEndsAt: Date | null;
  graceEndsAt: Date | null;
  branches: number;
  users: number;
  storageBytes: number;
}

interface WebhookRequest {
  body: unknown;
  headers: {
    signature?: string | string[];
    requestId?: string | string[];
  };
  query: {
    dataId?: string | string[];
    dataIdAlt?: string | string[];
    type?: string | string[];
  };
}

interface WebhookBody {
  action?: string;
  type?: string;
  user_id?: string | number;
  data?: { id?: string | number };
}

@Injectable()
export class BillingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BillingService.name);
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private reconcileInterval: ReturnType<typeof setInterval> | null = null;
  private reconcileRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly client: BillingClient,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    if (!this.client.isConfigured) return;

    this.reconcileTimer = setTimeout(() => {
      void this.reconcileSubscriptions();

      this.reconcileInterval = setInterval(
        () => void this.reconcileSubscriptions(),
        RECONCILE_INTERVAL_MS,
      );
      this.reconcileInterval.unref?.();
    }, RECONCILE_INITIAL_DELAY_MS);

    this.reconcileTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    if (this.reconcileInterval) clearInterval(this.reconcileInterval);

    this.reconcileTimer = null;
    this.reconcileInterval = null;
  }

  // --------------------------------------------------------------------------
  // Planes
  // --------------------------------------------------------------------------

  async listPlans(includeHidden = false): Promise<PlanView[]> {
    const plans = await this.prisma.plan.findMany({
      where: includeHidden ? {} : { isActive: true, isPublic: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });

    return plans.map(toPlanView);
  }

  async createPlan(dto: CreatePlanDto, actorUserId: string): Promise<PlanView> {
    const existing = await this.prisma.plan.findUnique({
      where: { code: dto.code },
      select: { id: true },
    });

    if (existing) {
      throw new BadRequestException('Ya existe un plan con ese código');
    }

    const plan = await this.prisma.plan.create({
      data: {
        code: dto.code,
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        priceMonthly: new Prisma.Decimal(dto.priceMonthly),
        priceYearly: new Prisma.Decimal(dto.priceYearly),
        currency: dto.currency?.toUpperCase() || 'MXN',
        perBranch: dto.perBranch ?? false,
        trialDays: dto.trialDays ?? 14,
        maxBranches: dto.maxBranches ?? null,
        maxUsersPerBranch: dto.maxUsersPerBranch ?? null,
        maxImagesPerItem: dto.maxImagesPerItem ?? 1,
        maxVideosPerItem: dto.maxVideosPerItem ?? 0,
        maxStorageBytes:
          dto.maxStorageBytes === undefined || dto.maxStorageBytes === null
            ? null
            : BigInt(dto.maxStorageBytes),
        maxInventoryItems: dto.maxInventoryItems ?? null,
        customDomain: dto.customDomain ?? false,
        isActive: dto.isActive ?? true,
        isPublic: dto.isPublic ?? true,
        sortOrder: dto.sortOrder ?? 0,
        features:
          dto.features === undefined
            ? undefined
            : dto.features === null
              ? Prisma.JsonNull
              : (dto.features as Prisma.InputJsonValue),
      },
    });

    await this.audit(actorUserId, 'billing.plan_created', plan.id, null, plan);
    return toPlanView(plan);
  }

  async updatePlan(
    planId: string,
    dto: UpdatePlanDto,
    actorUserId: string,
  ): Promise<PlanView> {
    const current = await this.prisma.plan.findUnique({ where: { id: planId } });

    if (!current) throw new NotFoundException('Plan no encontrado');

    if (dto.code && dto.code !== current.code) {
      const taken = await this.prisma.plan.findUnique({
        where: { code: dto.code },
        select: { id: true },
      });
      if (taken) throw new BadRequestException('Ese código de plan ya existe');
    }

    const data: Prisma.PlanUpdateInput = {};

    if (dto.code !== undefined && dto.code !== current.code) data.code = dto.code;
    if (dto.name !== undefined && dto.name.trim() !== current.name) data.name = dto.name.trim();
    if (dto.description !== undefined) {
      const description = dto.description?.trim() || null;
      if (description !== current.description) data.description = description;
    }
    if (dto.priceMonthly !== undefined && Number(current.priceMonthly) !== dto.priceMonthly) {
      data.priceMonthly = new Prisma.Decimal(dto.priceMonthly);
    }
    if (dto.priceYearly !== undefined && Number(current.priceYearly) !== dto.priceYearly) {
      data.priceYearly = new Prisma.Decimal(dto.priceYearly);
    }
    if (dto.currency !== undefined && dto.currency.toUpperCase() !== current.currency) {
      data.currency = dto.currency.toUpperCase();
    }
    if (dto.perBranch !== undefined && dto.perBranch !== current.perBranch) data.perBranch = dto.perBranch;
    if (dto.trialDays !== undefined && dto.trialDays !== current.trialDays) data.trialDays = dto.trialDays;
    if (dto.maxBranches !== undefined && dto.maxBranches !== current.maxBranches) data.maxBranches = dto.maxBranches;
    if (dto.maxUsersPerBranch !== undefined && dto.maxUsersPerBranch !== current.maxUsersPerBranch) {
      data.maxUsersPerBranch = dto.maxUsersPerBranch;
    }
    if (dto.maxImagesPerItem !== undefined && dto.maxImagesPerItem !== current.maxImagesPerItem) {
      data.maxImagesPerItem = dto.maxImagesPerItem;
    }
    if (dto.maxVideosPerItem !== undefined && dto.maxVideosPerItem !== current.maxVideosPerItem) {
      data.maxVideosPerItem = dto.maxVideosPerItem;
    }
    if (dto.maxStorageBytes !== undefined) {
      const next =
        dto.maxStorageBytes === null ? null : BigInt(dto.maxStorageBytes);
      if (next !== current.maxStorageBytes) data.maxStorageBytes = next;
    }
    if (dto.maxInventoryItems !== undefined && dto.maxInventoryItems !== current.maxInventoryItems) {
      data.maxInventoryItems = dto.maxInventoryItems;
    }
    if (dto.customDomain !== undefined && dto.customDomain !== current.customDomain) data.customDomain = dto.customDomain;
    if (dto.isActive !== undefined && dto.isActive !== current.isActive) data.isActive = dto.isActive;
    if (dto.isPublic !== undefined && dto.isPublic !== current.isPublic) data.isPublic = dto.isPublic;
    if (dto.sortOrder !== undefined && dto.sortOrder !== current.sortOrder) data.sortOrder = dto.sortOrder;
    if (dto.features !== undefined) {
      data.features =
        dto.features === null
          ? Prisma.JsonNull
          : (dto.features as Prisma.InputJsonValue);
    }

    if (Object.keys(data).length === 0) return toPlanView(current);

    const updated = await this.prisma.plan.update({
      where: { id: planId },
      data,
    });

    await this.audit(actorUserId, 'billing.plan_updated', planId, current, updated);
    return toPlanView(updated);
  }

  // --------------------------------------------------------------------------
  // Suscripción del negocio
  // --------------------------------------------------------------------------

  async ensureSubscription(organizationId: string): Promise<OrganizationSubscription> {
    const existing = await this.prisma.organizationSubscription.findUnique({
      where: { organizationId },
    });

    if (existing) return existing;

    const plan =
      (await this.prisma.plan.findUnique({ where: { code: 'esencial' } })) ??
      (await this.prisma.plan.findFirst({
        where: { isActive: true, isPublic: true },
        orderBy: { sortOrder: 'asc' },
      }));

    if (!plan) {
      throw new ServiceUnavailableException(
        'No hay planes configurados para iniciar la prueba',
      );
    }

    const now = new Date();
    return this.prisma.organizationSubscription.create({
      data: {
        organizationId,
        planId: plan.id,
        status: SubscriptionStatus.TRIALING,
        provider: SubscriptionProvider.MANUAL,
        interval: BillingInterval.MONTH,
        quantity: 1,
        unitAmount: plan.priceMonthly,
        currency: plan.currency,
        trialEndsAt: new Date(now.getTime() + plan.trialDays * DAY_MS),
      },
    });
  }

  async startTrial(organizationId: string, planCode = 'esencial') {
    const existing = await this.prisma.organizationSubscription.findUnique({
      where: { organizationId },
    });

    if (existing) return this.getSubscription(organizationId);

    const plan = await this.prisma.plan.findUnique({ where: { code: planCode } });

    if (!plan) throw new NotFoundException('Plan no encontrado');

    const now = new Date();

    await this.prisma.organizationSubscription.create({
      data: {
        organizationId,
        planId: plan.id,
        status: SubscriptionStatus.TRIALING,
        provider: SubscriptionProvider.MANUAL,
        interval: BillingInterval.MONTH,
        quantity: 1,
        unitAmount: plan.priceMonthly,
        currency: plan.currency,
        trialEndsAt: new Date(now.getTime() + plan.trialDays * DAY_MS),
      },
    });

    return this.getSubscription(organizationId);
  }

  async getSubscription(organizationId: string): Promise<SubscriptionView> {
    await this.ensureSubscription(organizationId);
    await this.expireBranchCredits(organizationId);

    const subscription = await this.prisma.organizationSubscription.findUniqueOrThrow({
      where: { organizationId },
      include: { plan: true },
    });

    const extras = await this.subscriptionExtras(organizationId);

    if (
      subscription.status === SubscriptionStatus.TRIALING &&
      subscription.trialEndsAt &&
      subscription.trialEndsAt <= new Date()
    ) {
      const hasPreapproval = Boolean(subscription.providerPreapprovalId);
      const updated = await this.prisma.organizationSubscription.update({
        where: { id: subscription.id },
        data: hasPreapproval
          ? {
              status: SubscriptionStatus.PAST_DUE,
              graceEndsAt:
                subscription.graceEndsAt ??
                new Date(Date.now() + GRACE_DAYS * DAY_MS),
            }
          : { status: SubscriptionStatus.EXPIRED },
        include: { plan: true },
      });

      const [branches, users, organization] = await Promise.all([
        this.prisma.branch.count({ where: { organizationId, isActive: true } }),
        this.prisma.membership.count({
          where: { organizationId, isActive: true, user: { isActive: true } },
        }),
        this.prisma.organization.findUniqueOrThrow({
          where: { id: organizationId },
          select: { storageBytes: true },
        }),
      ]);

      return this.toSubscriptionView(
        updated,
        {
          branches,
          users,
          storageBytes: Number(organization.storageBytes ?? 0n),
        },
        extras,
      );
    }

    const [branches, users, organization] = await Promise.all([
      this.prisma.branch.count({ where: { organizationId, isActive: true } }),
      this.prisma.membership.count({
        where: { organizationId, isActive: true, user: { isActive: true } },
      }),
      this.prisma.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: { storageBytes: true },
      }),
    ]);

    return this.toSubscriptionView(
      subscription,
      {
        branches,
        users,
        storageBytes: Number(organization.storageBytes ?? 0n),
      },
      extras,
    );
  }

  async getBranchQuote(
    organizationId: string,
    interval?: BillingInterval,
  ): Promise<EntitlementQuoteView> {
    const quote = await this.buildEntitlementQuote(organizationId, {
      intent: 'add-branch',
      interval,
    });

    return this.toEntitlementQuoteView(quote);
  }

  async getUpgradeQuote(
    organizationId: string,
    planCode: string,
    interval: BillingInterval,
  ): Promise<UpgradeQuoteView> {
    const quote = await this.buildEntitlementQuote(organizationId, {
      intent: 'plan-change',
      targetPlanCode: planCode,
      interval,
    });

    return this.toUpgradeQuoteView(quote);
  }

  private async buildEntitlementQuote(
    organizationId: string,
    params: {
      intent: 'add-branch' | 'plan-change';
      targetPlanCode?: string;
      interval?: BillingInterval;
    },
  ): Promise<EntitlementQuote> {
    await this.expireBranchCredits(organizationId);

    const subscription = await this.prisma.organizationSubscription.findUnique({
      where: { organizationId },
      include: { plan: true },
    });

    if (!subscription) {
      throw new NotFoundException('Suscripción no encontrada');
    }

    if (subscription.status === SubscriptionStatus.PAUSED) {
      throw new BadRequestException(
        'Reactiva la suscripción antes de hacer cambios.',
      );
    }

    if (subscription.status === SubscriptionStatus.PAST_DUE) {
      throw new BadRequestException(
        'Regulariza el pago pendiente antes de hacer cambios.',
      );
    }

    const activeBranches = await this.prisma.branch.count({
      where: { organizationId, isActive: true },
    });
    const fromQuantity = Math.max(1, subscription.quantity);
    const interval = params.interval ?? subscription.interval;

    let toPlan: Plan;
    let toQuantity: number;
    let kind: SubscriptionPurchaseKind;

    if (params.intent === 'add-branch') {
      if (activeBranches < fromQuantity) {
        throw new BadRequestException(
          'Ya tienes un cupo pagado disponible. Crea la sucursal desde Configuración.',
        );
      }

      toQuantity = Math.max(fromQuantity, activeBranches) + 1;

      if (subscription.plan.code === 'legacy') {
        toPlan = subscription.plan;
      } else if (
        subscription.plan.perBranch &&
        (subscription.plan.maxBranches === null ||
          subscription.plan.maxBranches >= toQuantity)
      ) {
        toPlan = subscription.plan;
      } else {
        const candidates = await this.prisma.plan.findMany({
          where: { isActive: true, isPublic: true, perBranch: true },
          orderBy: [{ sortOrder: 'asc' }, { priceMonthly: 'asc' }],
        });
        const match = candidates.find(
          (plan) =>
            plan.maxBranches === null || plan.maxBranches >= toQuantity,
        );

        if (!match) {
          throw new BadRequestException(
            'No hay un plan disponible para esa cantidad de sucursales.',
          );
        }

        toPlan = match;
      }

      kind =
        toPlan.id === subscription.planId
          ? SubscriptionPurchaseKind.ADD_BRANCH
          : SubscriptionPurchaseKind.PLAN_AND_BRANCH;
    } else {
      const targetPlan = params.targetPlanCode
        ? await this.prisma.plan.findUnique({
            where: { code: params.targetPlanCode },
          })
        : null;

      if (!targetPlan || !targetPlan.isActive) {
        throw new NotFoundException('Plan no encontrado o inactivo');
      }

      if (targetPlan.id === subscription.planId) {
        throw new BadRequestException('Ya tienes ese plan');
      }

      toPlan = targetPlan;
      toQuantity = fromQuantity;
      kind = SubscriptionPurchaseKind.PLAN_CHANGE;

      if (toPlan.maxBranches !== null && toQuantity > toPlan.maxBranches) {
        throw new BadRequestException(
          `El plan ${toPlan.name} permite hasta ${toPlan.maxBranches} sucursal(es).`,
        );
      }
    }

    const checkoutMode = this.resolveCheckoutMode(
      subscription,
      toPlan,
      interval,
    );
    const currentTotalCents =
      Math.round(Number(subscription.unitAmount) * 100) *
      Math.max(1, fromQuantity);
    const targetTotalCents = planAmountCents(toPlan, interval, toQuantity);

    if (
      kind === SubscriptionPurchaseKind.PLAN_CHANGE &&
      targetTotalCents <= currentTotalCents
    ) {
      throw new BadRequestException(
        'Para cambiar a un plan menor, espera al final del periodo actual.',
      );
    }

    if (checkoutMode === SubscriptionCheckoutMode.ONE_TIME) {
      const prorated = quoteProratedDifference({
        currentTotalCents,
        targetTotalCents,
        periodStart: subscription.currentPeriodStart,
        periodEnd: subscription.currentPeriodEnd,
      });

      if (prorated.chargeCents <= 0) {
        throw new BadRequestException(
          'No hay una diferencia por cobrar para este cambio.',
        );
      }

      return {
        subscription,
        fromPlan: subscription.plan,
        toPlan,
        kind,
        checkoutMode,
        interval,
        fromQuantity,
        toQuantity,
        creditCents: prorated.creditCents,
        chargeCents: prorated.chargeCents,
        recurringAmountCents: prorated.recurringAmountCents,
        periodStart: subscription.currentPeriodStart,
        periodEnd: subscription.currentPeriodEnd,
        daysRemaining: prorated.daysRemaining,
        currentTotalCents,
      };
    }

    if (checkoutMode === SubscriptionCheckoutMode.NEW_PREAPPROVAL) {
      const upgraded = quoteUpgrade({
        current: {
          interval: subscription.interval,
          quantity: fromQuantity,
          unitAmount: subscription.unitAmount,
          currentPeriodStart: subscription.currentPeriodStart,
          currentPeriodEnd: subscription.currentPeriodEnd,
        },
        targetPlan: toPlan,
        targetInterval: interval,
        activeBranches: toQuantity,
      });

      return {
        subscription,
        fromPlan: subscription.plan,
        toPlan,
        kind,
        checkoutMode,
        interval,
        fromQuantity,
        toQuantity,
        creditCents: upgraded.creditCents,
        chargeCents: upgraded.amountDueCents,
        recurringAmountCents: upgraded.targetAmountCents,
        periodStart: upgraded.newPeriodStart,
        periodEnd: upgraded.newPeriodEnd,
        daysRemaining: upgraded.daysRemaining,
        currentTotalCents,
      };
    }

    const start = subscription.currentPeriodStart ?? new Date();
    const end =
      subscription.currentPeriodEnd ?? addInterval(start, interval);

    return {
      subscription,
      fromPlan: subscription.plan,
      toPlan,
      kind,
      checkoutMode,
      interval,
      fromQuantity,
      toQuantity,
      creditCents: 0,
      chargeCents: 0,
      recurringAmountCents: targetTotalCents,
      periodStart: start,
      periodEnd: end,
      daysRemaining: daysUntil(end),
      currentTotalCents,
    };
  }

  private resolveCheckoutMode(
    subscription: OrganizationSubscription & { plan: Plan },
    toPlan: Plan,
    interval: BillingInterval,
  ): SubscriptionCheckoutMode {
    const isFree =
      Number(toPlan.priceMonthly) === 0 && Number(toPlan.priceYearly) === 0;

    if (
      subscription.provider === SubscriptionProvider.MANUAL ||
      !subscription.providerPreapprovalId ||
      isFree
    ) {
      return SubscriptionCheckoutMode.MANUAL;
    }

    if (
      subscription.status === SubscriptionStatus.TRIALING ||
      subscription.status === SubscriptionStatus.EXPIRED ||
      subscription.status === SubscriptionStatus.CANCELED
    ) {
      return SubscriptionCheckoutMode.NEW_PREAPPROVAL;
    }

    if (interval !== subscription.interval) {
      return SubscriptionCheckoutMode.NEW_PREAPPROVAL;
    }

    return SubscriptionCheckoutMode.ONE_TIME;
  }

  async subscribe(
    organizationId: string,
    dto: SubscribeDto,
  ): Promise<{ initPoint: string; preapprovalId: string; quote: UpgradeQuoteView }> {
    await this.ensureSubscription(organizationId);

    const subscription = await this.prisma.organizationSubscription.findUniqueOrThrow({
      where: { organizationId },
      include: { plan: true },
    });
    const targetPlan = await this.prisma.plan.findUnique({
      where: { code: dto.planCode },
    });

    if (!targetPlan || !targetPlan.isActive) {
      throw new NotFoundException('Plan no encontrado o inactivo');
    }

    if (
      subscription.providerPreapprovalId &&
      (subscription.status === SubscriptionStatus.ACTIVE ||
        subscription.status === SubscriptionStatus.PAST_DUE)
    ) {
      throw new BadRequestException(
        'Ya tienes una suscripción activa. Usa el cambio de plan.',
      );
    }

    // Doble clic o reintento: se reutiliza el checkout pendiente en lugar de
    // crear otra preapproval (que cobraría dos veces).
    const reusable = await this.findReusableChange(
      subscription.id,
      targetPlan.id,
      dto.interval,
    );

    if (reusable) {
      const initPoint = await this.resumeChangeCheckout(reusable);

      if (initPoint) {
        const startAt = reusable.effectiveAt ?? new Date();

        return {
          initPoint,
          preapprovalId: reusable.providerPreapprovalId!,
          quote: {
            creditCents: reusable.creditCents,
            amountDueCents: reusable.amountDueCents,
            carryOverCents: 0,
            targetAmountCents: reusable.amountDueCents,
            quantity: reusable.quantity,
            daysRemaining: 0,
            newPeriodStart: startAt,
            newPeriodEnd: addInterval(startAt, reusable.interval),
            currentPlan: toPlanView(subscription.plan),
            targetPlan: toPlanView(targetPlan),
            currentTotalCents: planAmountCents(
              subscription.plan,
              subscription.interval,
              subscription.quantity,
            ),
            checkoutMode: SubscriptionCheckoutMode.NEW_PREAPPROVAL,
          },
        };
      }
    }

    // Si había un cambio pendiente hacia otro plan, se cancela antes de crear
    // el nuevo: no deben quedar dos preapprovals vivas.
    await this.cancelPendingChanges(subscription.id);

    const activeBranches = await this.prisma.branch.count({
      where: { organizationId, isActive: true },
    });

    const quantity = targetPlan.perBranch ? Math.max(1, activeBranches) : 1;
    const amountCents = planAmountCents(targetPlan, dto.interval, quantity);
    const currentTotalCents = planAmountCents(
      subscription.plan,
      subscription.interval,
      subscription.quantity,
    );
    const now = new Date();
    const startAt =
      subscription.status === SubscriptionStatus.TRIALING &&
      subscription.trialEndsAt &&
      subscription.trialEndsAt > now
        ? subscription.trialEndsAt
        : now;

    const change = await this.prisma.planChange.create({
      data: {
        subscriptionId: subscription.id,
        fromPlanId: subscription.planId,
        toPlanId: targetPlan.id,
        interval: dto.interval,
        quantity,
        creditCents: 0,
        amountDueCents: amountCents,
        status: PlanChangeStatus.PENDING,
        effectiveAt: startAt,
      },
    });

    const preapproval = await this.createPreapproval({
      organizationId,
      plan: targetPlan,
      interval: dto.interval,
      amountCents,
      payerEmail: dto.payerEmail,
      startAt,
      metadata: { kind: 'subscribe', planChangeId: change.id },
      idempotencyKey: change.id,
    });

    await this.prisma.$transaction([
      this.prisma.planChange.update({
        where: { id: change.id },
        data: { providerPreapprovalId: preapproval.id },
      }),
      this.prisma.organizationSubscription.update({
        where: { id: subscription.id },
        data: {
          payerEmail: dto.payerEmail,
          provider: SubscriptionProvider.MERCADO_PAGO,
        },
      }),
      this.prisma.organization.update({
        where: { id: organizationId },
        data: { billingEmail: dto.payerEmail },
      }),
    ]);

    return {
      initPoint: this.initPoint(preapproval),
      preapprovalId: preapproval.id,
      quote: {
        creditCents: 0,
        amountDueCents: amountCents,
        carryOverCents: 0,
        targetAmountCents: amountCents,
        quantity,
        daysRemaining: 0,
        newPeriodStart: startAt,
        newPeriodEnd: addInterval(startAt, dto.interval),
        currentPlan: toPlanView(subscription.plan),
        targetPlan: toPlanView(targetPlan),
        currentTotalCents,
        checkoutMode: SubscriptionCheckoutMode.NEW_PREAPPROVAL,
      },
    };
  }

  async startBranchCheckout(
    organizationId: string,
    dto: BranchCheckoutDto,
  ): Promise<PurchaseCheckoutView> {
    const quote = await this.buildEntitlementQuote(organizationId, {
      intent: 'add-branch',
      interval: dto.interval,
    });

    return this.startPurchase(quote, dto.payerEmail);
  }

  async changePlan(
    organizationId: string,
    dto: ChangePlanDto,
  ): Promise<{
    initPoint: string | null;
    preapprovalId: string | null;
    quote: UpgradeQuoteView;
    applied: boolean;
    purchaseId: string;
  }> {
    const quote = await this.buildEntitlementQuote(organizationId, {
      intent: 'plan-change',
      targetPlanCode: dto.planCode,
      interval: dto.interval,
    });
    const checkout = await this.startPurchase(quote);

    return {
      initPoint: checkout.initPoint,
      preapprovalId: checkout.preapprovalId,
      quote: this.toUpgradeQuoteView(quote),
      applied: checkout.applied,
      purchaseId: checkout.purchaseId,
    };
  }

  async getPurchase(
    organizationId: string,
    purchaseId: string,
  ): Promise<SubscriptionPurchaseView> {
    const purchase = await this.prisma.subscriptionPurchase.findFirst({
      where: { id: purchaseId, organizationId },
      include: { fromPlan: true, toPlan: true },
    });

    if (!purchase) {
      throw new NotFoundException('Compra no encontrada');
    }

    return this.toPurchaseView(purchase);
  }

  async confirmPurchase(
    organizationId: string,
    purchaseId: string,
    dto: ConfirmPurchaseDto = {},
  ): Promise<SubscriptionPurchaseView> {
    const purchase = await this.prisma.subscriptionPurchase.findFirst({
      where: { id: purchaseId, organizationId },
      include: { fromPlan: true, toPlan: true },
    });

    if (!purchase) {
      throw new NotFoundException('Compra no encontrada');
    }

    if (purchase.status !== SubscriptionPurchaseStatus.APPLIED) {
      if (purchase.checkoutMode === SubscriptionCheckoutMode.NEW_PREAPPROVAL) {
        await this.sync(organizationId);
      } else if (purchase.checkoutMode === SubscriptionCheckoutMode.ONE_TIME) {
        const payment = await this.findPurchasePayment(purchase, dto.paymentId);

        if (payment) {
          await this.applyCheckoutPayment(payment);
        }
      }
    }

    const updated = await this.prisma.subscriptionPurchase.findUniqueOrThrow({
      where: { id: purchase.id },
      include: { fromPlan: true, toPlan: true },
    });

    return this.toPurchaseView(updated);
  }

  async cancelPurchase(
    organizationId: string,
    purchaseId: string,
  ): Promise<SubscriptionPurchaseView> {
    const purchase = await this.prisma.subscriptionPurchase.findFirst({
      where: { id: purchaseId, organizationId },
      include: { fromPlan: true, toPlan: true },
    });

    if (!purchase) {
      throw new NotFoundException('Compra no encontrada');
    }

    if (purchase.status === SubscriptionPurchaseStatus.APPLIED) {
      throw new ConflictException('La compra ya se aplicó');
    }

    if (purchase.providerPreapprovalId) {
      await this.client
        .cancelPreapproval(purchase.providerPreapprovalId)
        .catch((error) =>
          this.logger.warn(
            `No se pudo cancelar la preapproval ${purchase.providerPreapprovalId}: ${
              (error as Error).message
            }`,
          ),
        );
    }

    const canceled = await this.prisma.subscriptionPurchase.update({
      where: { id: purchase.id },
      data: { status: SubscriptionPurchaseStatus.CANCELED },
      include: { fromPlan: true, toPlan: true },
    });

    return this.toPurchaseView(canceled);
  }

  private async startPurchase(
    quote: EntitlementQuote,
    payerEmailInput?: string,
  ): Promise<PurchaseCheckoutView> {
    const subscription = quote.subscription;
    const pending = await this.prisma.subscriptionPurchase.findFirst({
      where: {
        subscriptionId: subscription.id,
        status: SubscriptionPurchaseStatus.PENDING,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (pending) {
      if (pending.createdAt.getTime() < Date.now() - PURCHASE_PENDING_TTL_MS) {
        if (pending.providerPreapprovalId) {
          await this.client
            .cancelPreapproval(pending.providerPreapprovalId)
            .catch(() => undefined);
        }

        await this.prisma.subscriptionPurchase.update({
          where: { id: pending.id },
          data: { status: SubscriptionPurchaseStatus.CANCELED },
        });
      } else {
        const sameTarget =
          pending.toPlanId === quote.toPlan.id &&
          pending.interval === quote.interval &&
          pending.toQuantity === quote.toQuantity &&
          pending.kind === quote.kind;

        if (!sameTarget) {
          throw new ConflictException(
            'Tienes un pago pendiente con otro plan o cantidad. Termínalo o cancélalo antes de continuar.',
          );
        }

        const initPoint = await this.resumePurchaseCheckout(pending);

        if (initPoint) {
          return {
            purchaseId: pending.id,
            initPoint,
            preapprovalId: pending.providerPreapprovalId,
            applied: false,
            quote: this.toEntitlementQuoteView(quote),
          };
        }

        await this.prisma.subscriptionPurchase.update({
          where: { id: pending.id },
          data: { status: SubscriptionPurchaseStatus.CANCELED },
        });
      }
    }

    const payerEmail =
      payerEmailInput?.trim() ||
      subscription.payerEmail ||
      (await this.billingEmail(subscription.organizationId)) ||
      null;

    if (quote.checkoutMode !== SubscriptionCheckoutMode.MANUAL && !payerEmail) {
      throw new BadRequestException(
        'Agrega un correo de facturación antes de continuar.',
      );
    }

    const purchase = await this.prisma.subscriptionPurchase.create({
      data: {
        organizationId: subscription.organizationId,
        subscriptionId: subscription.id,
        kind: quote.kind,
        checkoutMode: quote.checkoutMode,
        fromPlanId: quote.fromPlan.id,
        toPlanId: quote.toPlan.id,
        interval: quote.interval,
        fromQuantity: quote.fromQuantity,
        toQuantity: quote.toQuantity,
        creditCents: quote.creditCents,
        chargeCents: quote.chargeCents,
        recurringAmountCents: quote.recurringAmountCents,
        periodStart: quote.periodStart,
        periodEnd: quote.periodEnd,
        payerEmail,
        status: SubscriptionPurchaseStatus.PENDING,
      },
    });

    if (quote.checkoutMode === SubscriptionCheckoutMode.MANUAL) {
      await this.applyManualPurchase(purchase.id);

      return {
        purchaseId: purchase.id,
        initPoint: null,
        preapprovalId: null,
        applied: true,
        quote: this.toEntitlementQuoteView(quote),
      };
    }

    if (quote.checkoutMode === SubscriptionCheckoutMode.ONE_TIME) {
      const preference = await this.createOneTimePreference(
        purchase,
        quote,
        payerEmail!,
      );
      const initPoint = this.preferenceInitPoint(preference);

      await this.prisma.subscriptionPurchase.update({
        where: { id: purchase.id },
        data: {
          providerPreferenceId: preference.id,
          providerInitPoint: initPoint,
        },
      });

      await this.prisma.$transaction([
        this.prisma.organizationSubscription.update({
          where: { id: subscription.id },
          data: { payerEmail },
        }),
        this.prisma.organization.update({
          where: { id: subscription.organizationId },
          data: { billingEmail: payerEmail },
        }),
      ]);

      return {
        purchaseId: purchase.id,
        initPoint,
        preapprovalId: null,
        applied: false,
        quote: this.toEntitlementQuoteView(quote),
      };
    }

    const preapproval = await this.createPreapproval({
      organizationId: subscription.organizationId,
      plan: quote.toPlan,
      interval: quote.interval,
      amountCents: quote.chargeCents,
      payerEmail: payerEmail!,
      startAt: quote.periodStart ?? new Date(),
      reason: `Mishef ${quote.toPlan.name} · ${quote.toQuantity} sucursal(es)`,
      backUrl: `${this.webOrigin()}/billing?purchaseId=${purchase.id}&checkout=success${
        quote.kind === SubscriptionPurchaseKind.PLAN_CHANGE
          ? ''
          : '&intent=add-branch'
      }`,
      metadata: { kind: 'purchase', purchaseId: purchase.id },
      idempotencyKey: purchase.id,
    });
    const initPoint = this.initPoint(preapproval);

    await this.prisma.$transaction([
      this.prisma.subscriptionPurchase.update({
        where: { id: purchase.id },
        data: {
          providerPreapprovalId: preapproval.id,
          providerInitPoint: initPoint,
        },
      }),
      this.prisma.organizationSubscription.update({
        where: { id: subscription.id },
        data: {
          payerEmail,
          provider: SubscriptionProvider.MERCADO_PAGO,
        },
      }),
      this.prisma.organization.update({
        where: { id: subscription.organizationId },
        data: { billingEmail: payerEmail },
      }),
    ]);

    return {
      purchaseId: purchase.id,
      initPoint,
      preapprovalId: preapproval.id,
      applied: false,
      quote: this.toEntitlementQuoteView(quote),
    };
  }

  private async resumePurchaseCheckout(
    purchase: SubscriptionPurchase,
  ): Promise<string | null> {
    if (purchase.checkoutMode === SubscriptionCheckoutMode.ONE_TIME) {
      return purchase.providerInitPoint;
    }

    if (
      purchase.checkoutMode !== SubscriptionCheckoutMode.NEW_PREAPPROVAL ||
      !purchase.providerPreapprovalId
    ) {
      return null;
    }

    const preapproval = await this.client.getPreapproval(
      purchase.providerPreapprovalId,
    );

    if (preapproval.status === 'pending') {
      return this.initPoint(preapproval);
    }

    if (preapproval.status === 'authorized') {
      // La tarjeta ya se autorizó; el primer cobro puede estar en proceso.
      // Se manda a la pantalla de confirmación, que consulta el pago.
      return `${this.webOrigin()}/billing?purchaseId=${purchase.id}&checkout=success`;
    }

    if (
      preapproval.status === 'canceled' ||
      preapproval.status === 'cancelled' ||
      preapproval.status === 'rejected'
    ) {
      await this.prisma.subscriptionPurchase.update({
        where: { id: purchase.id },
        data: { status: SubscriptionPurchaseStatus.CANCELED },
      });
    }

    return null;
  }

  async cancel(organizationId: string): Promise<SubscriptionView> {
    const subscription = await this.prisma.organizationSubscription.findUniqueOrThrow({
      where: { organizationId },
      include: { plan: true },
    });

    // También hay que apagar un checkout pendiente (aún no es la preapproval
    // principal): si no, el usuario cancelaría aquí pero Mercado Pago podría
    // cobrar y aplicar el plan igualmente.
    await this.cancelPendingChanges(subscription.id);

    if (subscription.providerPreapprovalId) {
      try {
        await this.client.cancelPreapproval(
          subscription.providerPreapprovalId,
        );
      } catch (error) {
        // 400/404: Mercado Pago ya no tiene una preapproval viva; se puede
        // cerrar localmente. Un timeout o 5xx significa que podría seguir
        // cobrando: se aborta para no dejarla activa "invisible".
        if (
          error instanceof BillingProviderError &&
          (error.status === 400 || error.status === 404)
        ) {
          this.logger.warn(
            `Mercado Pago ya no tenía la preapproval ${subscription.providerPreapprovalId}: ${error.message}`,
          );
        } else {
          throw new ServiceUnavailableException(
            'No se pudo cancelar el cobro automático en Mercado Pago. La suscripción no cambió; vuelve a intentarlo.',
          );
        }
      }
    }

    await this.prisma.organizationSubscription.update({
      where: { id: subscription.id },
      data: { status: SubscriptionStatus.CANCELED, canceledAt: new Date() },
    });

    return this.getSubscription(organizationId);
  }

  async pause(organizationId: string): Promise<SubscriptionView> {
    const subscription = await this.prisma.organizationSubscription.findUniqueOrThrow({
      where: { organizationId },
    });

    if (!subscription.providerPreapprovalId) {
      throw new BadRequestException('La suscripción no tiene cobro automático');
    }

    await this.client.pausePreapproval(subscription.providerPreapprovalId);
    await this.prisma.organizationSubscription.update({
      where: { id: subscription.id },
      data: { status: SubscriptionStatus.PAUSED, pausedAt: new Date() },
    });

    return this.getSubscription(organizationId);
  }

  async resume(organizationId: string): Promise<SubscriptionView> {
    const subscription = await this.prisma.organizationSubscription.findUniqueOrThrow({
      where: { organizationId },
    });

    if (!subscription.providerPreapprovalId) {
      throw new BadRequestException('La suscripción no tiene cobro automático');
    }

    await this.client.resumePreapproval(subscription.providerPreapprovalId);
    await this.prisma.organizationSubscription.update({
      where: { id: subscription.id },
      data: { status: SubscriptionStatus.ACTIVE, pausedAt: null },
    });

    return this.getSubscription(organizationId);
  }

  /**
   * Respaldo del webhook: revisa suscripciones con cobro automático y aplica
   * los pagos autorizados que Mercado Pago tenga registrados.
   *
   * Es idempotente y corre cada 6 horas; si el webhook se pierde, el estado
   * local se corrige en la siguiente pasada.
   */
  private async reconcileSubscriptions() {
    if (this.reconcileRunning || !this.client.isConfigured) return;

    this.reconcileRunning = true;

    try {
      const subscriptions = await this.prisma.organizationSubscription.findMany({
        where: {
          status: {
            in: [
              SubscriptionStatus.ACTIVE,
              SubscriptionStatus.PAST_DUE,
              SubscriptionStatus.TRIALING,
              SubscriptionStatus.EXPIRED,
            ],
          },
          OR: [
            { providerPreapprovalId: { not: null } },
            {
              changes: {
                some: {
                  status: PlanChangeStatus.PENDING,
                  providerPreapprovalId: { not: null },
                },
              },
            },
            {
              purchases: {
                some: {
                  status: SubscriptionPurchaseStatus.PENDING,
                },
              },
            },
          ],
        },
        select: { organizationId: true },
        orderBy: { lastSyncedAt: 'asc' },
        take: RECONCILE_BATCH,
      });

      for (const subscription of subscriptions) {
        try {
          await this.sync(subscription.organizationId);
        } catch (error) {
          this.logger.warn(
            `No se pudo conciliar la suscripción de ${subscription.organizationId}: ${
              (error as Error).message
            }`,
          );
        }
      }
    } catch (error) {
      this.logger.error(
        `Error al conciliar suscripciones: ${(error as Error).message}`,
      );
    } finally {
      this.reconcileRunning = false;
    }
  }

  async sync(organizationId: string): Promise<SubscriptionView> {
    const subscription = await this.prisma.organizationSubscription.findUnique({
      where: { organizationId },
      include: { plan: true },
    });

    if (!subscription) throw new NotFoundException('Suscripción no encontrada');

    const pendingPurchase = await this.prisma.subscriptionPurchase.findFirst({
      where: {
        subscriptionId: subscription.id,
        status: SubscriptionPurchaseStatus.PENDING,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (pendingPurchase?.checkoutMode === SubscriptionCheckoutMode.ONE_TIME) {
      await this.confirmPurchase(organizationId, pendingPurchase.id);
      return this.getSubscription(organizationId);
    }

    const pendingChange = await this.prisma.planChange.findFirst({
      where: {
        subscriptionId: subscription.id,
        status: PlanChangeStatus.PENDING,
        providerPreapprovalId: { not: null },
      },
      orderBy: { createdAt: 'desc' },
    });

    const preapprovalId =
      pendingPurchase?.providerPreapprovalId ??
      pendingChange?.providerPreapprovalId ??
      subscription.providerPreapprovalId;

    if (!preapprovalId) return this.getSubscription(organizationId);

    const preapproval = await this.client.getPreapproval(preapprovalId);
    await this.applyPreapproval(organizationId, preapproval);

    // Los webhooks son la vía principal; esto recupera pagos autorizados si
    // una notificación se perdió. Se aplican del más antiguo al más reciente
    // para que el último estado sea el que quede.
    if (preapproval.status === 'authorized') {
      const page = await this.client.searchAuthorizedPayments(preapprovalId);
      const payments = [...(page.results ?? [])].sort(
        (left, right) => paymentTime(left) - paymentTime(right),
      );

      for (const payment of payments) {
        const paidAt = paymentTime(payment);

        // Un cobro viejo descubierto tarde no debe retroceder el periodo
        // actual ni reabrir una gracia ya consumida. El primer cobro de una
        // compra pendiente sí se procesa aunque el periodo local sea anterior.
        if (
          !pendingPurchase &&
          subscription.currentPeriodStart &&
          paidAt > 0 &&
          paidAt < subscription.currentPeriodStart.getTime()
        ) {
          continue;
        }

        if (payment.id !== undefined) {
          const { status } = authorizedPaymentState(payment);
          const existing = await this.prisma.subscriptionPayment.findUnique({
            where: { providerPaymentId: String(payment.id) },
            select: { status: true },
          });

          // Ya procesado con el mismo estado: no se reaplica (evita mover el
          // periodo o reiniciar la gracia en cada conciliación).
          if (existing?.status === status) continue;
        }

        await this.applyAuthorizedPayment(payment);
      }
    }

    // Marca el intento aunque no haya cambios: evita que la conciliación
    // vuelva a tomar siempre las mismas suscripciones.
    await this.prisma.organizationSubscription.update({
      where: { id: subscription.id },
      data: { lastSyncedAt: new Date() },
    });

    return this.getSubscription(organizationId);
  }

  async listPayments(organizationId: string) {
    return this.prisma.subscriptionPayment.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  /**
   * Ajusta la cantidad de sucursales de un plan por sucursal.
   *
   * Solo baja la cantidad (al desactivar una sucursal). Nunca la sube: comprar
   * una sucursal nueva siempre pasa por `SubscriptionPurchase` y un crédito.
   * Se llama al crear/desactivar una sucursal.
   */
  async refreshQuantity(organizationId: string): Promise<void> {
    const subscription = await this.prisma.organizationSubscription.findUnique({
      where: { organizationId },
      include: { plan: true },
    });

    if (!subscription || !subscription.plan.perBranch) return;

    const now = new Date();
    const [branches, availableCredits] = await Promise.all([
      this.prisma.branch.count({
        where: { organizationId, isActive: true },
      }),
      this.prisma.branchCredit.count({
        where: {
          organizationId,
          status: BranchCreditStatus.AVAILABLE,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
      }),
    ]);
    const quantity = Math.max(1, branches + availableCredits);

    if (quantity >= subscription.quantity) return;

    await this.prisma.organizationSubscription.update({
      where: { id: subscription.id },
      data: { quantity },
    });

    if (
      subscription.providerPreapprovalId &&
      (subscription.status === SubscriptionStatus.ACTIVE ||
        subscription.status === SubscriptionStatus.PAST_DUE)
    ) {
      const amount = planAmountCents(
        subscription.plan,
        subscription.interval,
        quantity,
      );

      await this.syncPreapprovalAmount(
        subscription.providerPreapprovalId,
        amount,
        subscription.plan.currency,
      );
    }
  }

  async getEntitlements(organizationId: string) {
    const subscription = await this.prisma.organizationSubscription.findUnique({
      where: { organizationId },
      include: { plan: true },
    });

    if (!subscription) return null;

    return {
      plan: toPlanView(subscription.plan),
      status: subscription.status,
      canWrite: canWrite(subscription),
      currentPeriodEnd: subscription.currentPeriodEnd,
      trialEndsAt: subscription.trialEndsAt,
      graceEndsAt: subscription.graceEndsAt,
      isLegacy: subscription.plan.code === 'legacy',
    };
  }

  async canWrite(organizationId: string): Promise<boolean> {
    const entitlements = await this.getEntitlements(organizationId);
    return entitlements?.canWrite ?? true;
  }

  // --------------------------------------------------------------------------
  // Webhook de suscripciones
  // --------------------------------------------------------------------------

  async handleWebhook(request: WebhookRequest) {
    const secret = this.client.webhookSecret;

    if (!secret) {
      throw new ServiceUnavailableException(
        'El webhook de suscripciones no está configurado',
      );
    }

    const body = (request.body ?? {}) as WebhookBody;
    const dataId =
      first(request.query.dataId) ??
      first(request.query.dataIdAlt) ??
      (body.data?.id !== undefined ? String(body.data.id) : undefined);
    const topic = first(request.query.type) ?? body.type ?? 'unknown';

    if (!dataId) return { ok: true, ignored: 'missing_data_id' };

    const signature = verifyMercadoPagoSignature({
      secret,
      signature: first(request.headers.signature),
      requestId: first(request.headers.requestId),
      dataId,
      maxSkewSeconds: this.client.webhookMaxSkewSeconds,
    });

    if (!signature.valid) {
      this.logger.warn(
        `Firma de webhook de suscripción inválida (${signature.reason}) para ${topic} ${dataId}`,
      );
      throw new UnauthorizedException(
        'Firma de notificación de suscripción inválida',
      );
    }

    if (
      ![
        'subscription_preapproval',
        'subscription_authorized_payment',
        'subscription_preapproval_plan',
        'payment',
      ].includes(topic)
    ) {
      return { ok: true, ignored: `topic_${topic}` };
    }

    const registered = await this.registerEvent({
      requestId: first(request.headers.requestId),
      topic,
      providerId: dataId,
      payload: body,
    });

    if (registered.duplicate) return { ok: true, duplicated: true };

    const event = registered.event;

    try {
      if (topic === 'subscription_preapproval') {
        const preapproval = await this.client.getPreapproval(dataId);
        await this.applyPreapproval(
          preapproval.external_reference ?? '',
          preapproval,
        );
      } else if (topic === 'subscription_authorized_payment') {
        const payment = await this.client.getAuthorizedPayment(dataId);
        await this.applyAuthorizedPayment(payment);
      } else if (topic === 'payment') {
        const payment = await this.client.getPayment(dataId);
        await this.applyCheckoutPayment(payment);
      }

      await this.markEvent(event.id, null);
      return { ok: true };
    } catch (error) {
      if (isTransientBillingError(error)) {
        // Se deja `processedAt` vacío para que el reintento de Mercado Pago
        // vuelva a procesar el evento; el 5xx es lo que dispara el reintento.
        await this.markEvent(event.id, (error as Error).message, false);

        this.logger.warn(
          `Webhook de suscripción transitorio (${dataId}), se reintentará: ${
            (error as Error).message
          }`,
        );

        throw new ServiceUnavailableException(
          'Mercado Pago no pudo procesar la notificación en este momento',
        );
      }

      await this.markEvent(event.id, (error as Error).message, true);

      this.logger.warn(
        `Webhook de suscripción procesado con error (${dataId}): ${
          (error as Error).message
        }`,
      );

      return { ok: false };
    }
  }

  // --------------------------------------------------------------------------
  // Panel de plataforma
  // --------------------------------------------------------------------------

  async listPlatformOrganizations(
    query: PlatformOrganizationsQueryDto,
  ): Promise<PlatformOrganizationRow[]> {
    const search = query.search?.trim();
    const where: Prisma.OrganizationWhereInput = {
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { slug: { contains: search, mode: 'insensitive' } },
              { domain: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
      ...(query.status
        ? { subscription: { is: { status: query.status } } }
        : {}),
      ...(query.planCode
        ? { subscription: { is: { plan: { is: { code: query.planCode } } } } }
        : {}),
    };

    const organizations = await this.prisma.organization.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        subscription: { include: { plan: true } },
        _count: {
          select: {
            branches: true,
            memberships: true,
          },
        },
      },
      take: 500,
    });

    return organizations.map((organization) => ({
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      domain: organization.domain,
      isActive: organization.isActive,
      createdAt: organization.createdAt,
      plan: organization.subscription
        ? toPlanView(organization.subscription.plan)
        : null,
      status: organization.subscription?.status ?? null,
      provider: organization.subscription?.provider ?? null,
      interval: organization.subscription?.interval ?? null,
      quantity: organization.subscription?.quantity ?? 1,
      currentPeriodEnd: organization.subscription?.currentPeriodEnd ?? null,
      trialEndsAt: organization.subscription?.trialEndsAt ?? null,
      graceEndsAt: organization.subscription?.graceEndsAt ?? null,
      branches: organization._count.branches,
      users: organization._count.memberships,
      storageBytes: Number(organization.storageBytes ?? 0n),
    }));
  }

  async updateOrganizationSubscription(
    organizationId: string,
    dto: ManualSubscriptionDto,
    actorUserId: string,
  ) {
    const subscription = await this.prisma.organizationSubscription.findUnique({
      where: { organizationId },
      include: { plan: true },
    });

    if (!subscription) throw new NotFoundException('Suscripción no encontrada');

    const data: Prisma.OrganizationSubscriptionUpdateInput = {};
    let providerChanged = false;

    if (dto.planCode !== undefined) {
      const plan = await this.prisma.plan.findUnique({
        where: { code: dto.planCode },
      });
      if (!plan) throw new NotFoundException('Plan no encontrado');

      const interval = dto.interval ?? subscription.interval;
      const quantity = plan.perBranch
        ? Math.max(
            1,
            await this.prisma.branch.count({
              where: { organizationId, isActive: true },
            }),
          )
        : 1;
      const planChanged = plan.id !== subscription.planId;
      const intervalChanged = interval !== subscription.interval;
      const quantityChanged =
        (dto.quantity ?? quantity) !== subscription.quantity;

      if (planChanged) {
        data.plan = { connect: { id: plan.id } };
        data.currency = plan.currency;
        providerChanged = true;
      }

      if (planChanged || intervalChanged) {
        data.interval = interval;
        data.unitAmount =
          interval === BillingInterval.YEAR
            ? plan.priceYearly
            : plan.priceMonthly;
        providerChanged = true;
      }

      if (planChanged || quantityChanged) {
        data.quantity = dto.quantity ?? quantity;
        providerChanged = true;
      }
    }

    if (dto.status !== undefined && dto.status !== subscription.status) {
      data.status = dto.status;
      providerChanged = true;
    }

    if (
      dto.interval !== undefined &&
      dto.interval !== subscription.interval &&
      dto.planCode === undefined
    ) {
      data.interval = dto.interval;
      data.unitAmount =
        dto.interval === BillingInterval.YEAR
          ? subscription.plan.priceYearly
          : subscription.plan.priceMonthly;
      providerChanged = true;
    }

    if (
      dto.quantity !== undefined &&
      dto.quantity !== subscription.quantity &&
      dto.planCode === undefined
    ) {
      data.quantity = dto.quantity;
      providerChanged = true;
    }
    if (dto.payerEmail !== undefined) data.payerEmail = dto.payerEmail;
    if (dto.currentPeriodEnd !== undefined) {
      data.currentPeriodEnd = dto.currentPeriodEnd
        ? new Date(dto.currentPeriodEnd)
        : null;
    }
    if (dto.trialEndsAt !== undefined) {
      data.trialEndsAt = dto.trialEndsAt ? new Date(dto.trialEndsAt) : null;
    }
    if (dto.graceEndsAt !== undefined) {
      data.graceEndsAt = dto.graceEndsAt ? new Date(dto.graceEndsAt) : null;
    }

    if (providerChanged && subscription.providerPreapprovalId) {
      try {
        await this.client.cancelPreapproval(
          subscription.providerPreapprovalId,
        );
      } catch (error) {
        if (
          error instanceof BillingProviderError &&
          (error.status === 400 || error.status === 404)
        ) {
          this.logger.warn(
            `Mercado Pago ya no tenía la preapproval ${subscription.providerPreapprovalId}: ${error.message}`,
          );
        } else {
          throw new ServiceUnavailableException(
            'No se pudo cancelar el cobro anterior en Mercado Pago. La suscripción no cambió; vuelve a intentarlo.',
          );
        }
      }

      data.providerPreapprovalId = null;
      data.provider = SubscriptionProvider.MANUAL;
    }

    const updated = await this.prisma.organizationSubscription.update({
      where: { id: subscription.id },
      data,
      include: { plan: true },
    });

    await this.audit(
      actorUserId,
      'billing.subscription_overridden',
      subscription.id,
      subscription,
      updated,
      organizationId,
    );

    return this.getSubscription(organizationId);
  }

  async listPlatformPayments() {
    return this.prisma.subscriptionPayment.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        subscription: {
          include: {
            organization: { select: { id: true, name: true, slug: true } },
            plan: { select: { name: true, code: true } },
          },
        },
      },
    });
  }

  // --------------------------------------------------------------------------
  // Internos
  // --------------------------------------------------------------------------

  private async createPreapproval(params: {
    organizationId: string;
    plan: Plan;
    interval: BillingInterval;
    amountCents: number;
    payerEmail: string;
    startAt: Date;
    metadata: Record<string, unknown>;
    idempotencyKey: string;
    reason?: string;
    backUrl?: string;
  }) {
    if (!this.client.isConfigured) {
      throw new ServiceUnavailableException(
        'La facturación con Mercado Pago no está configurada',
      );
    }

    const backUrl =
      params.backUrl ??
      this.config.get<string>('MP_BILLING_BACK_URL') ??
      `${this.webOrigin()}/billing`;
    const notificationUrl = this.billingNotificationUrl();
    const startAt =
      params.startAt.getTime() > Date.now() + 60_000
        ? params.startAt
        : new Date(Date.now() + 60_000);

    return this.client.createPreapproval(
      {
        reason: params.reason ?? `Mishef ${params.plan.name}`,
        external_reference: params.organizationId,
        payer_email: params.payerEmail,
        back_url: backUrl,
        notification_url: notificationUrl,
        status: 'pending',
        metadata: params.metadata,
        auto_recurring: {
          frequency: params.interval === BillingInterval.YEAR ? 12 : 1,
          frequency_type: 'months',
          transaction_amount: centsToAmount(params.amountCents),
          currency_id: params.plan.currency,
          start_date: startAt.toISOString(),
        },
      },
      params.idempotencyKey,
    );
  }

  private async createOneTimePreference(
    purchase: SubscriptionPurchase,
    quote: EntitlementQuote,
    payerEmail: string,
  ): Promise<MpPreference> {
    if (!this.client.isConfigured) {
      throw new ServiceUnavailableException(
        'La facturación con Mercado Pago no está configurada',
      );
    }

    const webOrigin = this.webOrigin();
    const intentQuery =
      quote.kind === SubscriptionPurchaseKind.PLAN_CHANGE
        ? ''
        : '&intent=add-branch';
    const backUrl = `${webOrigin}/billing?purchaseId=${purchase.id}${intentQuery}`;
    const title =
      quote.kind === SubscriptionPurchaseKind.ADD_BRANCH
        ? `Sucursal adicional — ${quote.toPlan.name}`
        : quote.kind === SubscriptionPurchaseKind.PLAN_AND_BRANCH
          ? `Plan ${quote.toPlan.name} + sucursal`
          : `Cambio a ${quote.toPlan.name}`;
    const description =
      quote.fromQuantity === quote.toQuantity
        ? `${quote.toQuantity} sucursal(es) · ${
            quote.interval === BillingInterval.YEAR ? 'anual' : 'mensual'
          }`
        : `${quote.fromQuantity} → ${quote.toQuantity} sucursal(es) · ${
            quote.interval === BillingInterval.YEAR ? 'anual' : 'mensual'
          }`;

    return this.client.createPreference(
      {
        items: [
          {
            id: purchase.id,
            title,
            description,
            quantity: 1,
            currency_id: quote.toPlan.currency,
            unit_price: centsToAmount(quote.chargeCents),
          },
        ],
        payer: { email: payerEmail },
        external_reference: purchase.id,
        notification_url: this.billingNotificationUrl(),
        back_urls: {
          success: `${backUrl}&checkout=success`,
          pending: `${backUrl}&checkout=pending`,
          failure: `${backUrl}&checkout=failure`,
        },
        auto_return: 'approved',
        binary_mode: true,
        payment_methods: {
          installments: 1,
          excluded_payment_types: [
            { id: 'ticket' },
            { id: 'atm' },
            { id: 'bank_transfer' },
          ],
        },
        metadata: {
          purchaseId: purchase.id,
          organizationId: purchase.organizationId,
        },
      },
      purchase.id,
    );
  }

  private webOrigin(): string {
    return (
      this.config.get<string>('WEB_ORIGIN') ?? 'http://localhost:3000'
    ).replace(/\/$/, '');
  }

  private preferenceInitPoint(preference: MpPreference): string {    const point = this.client.isTestMode
      ? preference.sandbox_init_point ?? preference.init_point
      : preference.init_point;

    if (!point) {
      throw new ServiceUnavailableException(
        'Mercado Pago no devolvió un link de pago para la compra',
      );
    }

    return point;
  }

  private async findPurchasePayment(
    purchase: SubscriptionPurchase,
    paymentId?: string,
  ): Promise<MpPayment | null> {
    if (paymentId?.trim()) {
      try {
        return await this.client.getPayment(paymentId.trim());
      } catch (error) {
        if (error instanceof BillingProviderError && error.status === 404) {
          return null;
        }

        throw error;
      }
    }

    const result = await this.client.searchPayments({
      externalReference: purchase.id,
    });

    return (
      result.results.find((payment) => payment.status === 'approved') ??
      result.results[0] ??
      null
    );
  }

  private async syncPreapprovalAmount(
    preapprovalId: string,
    amountCents: number,
    currency: string,
  ): Promise<void> {
    await this.client
      .updatePreapproval(preapprovalId, {
        auto_recurring: {
          transaction_amount: centsToAmount(amountCents),
          currency_id: currency,
        },
      })
      .catch((error) =>
        this.logger.warn(
          `No se pudo actualizar el importe de la preapproval ${preapprovalId}: ${
            (error as Error).message
          }`,
        ),
      );
  }

  /**
   * Un cambio pendiente con el mismo plan e intervalo se reutiliza: el
   * usuario vuelve al mismo checkout en lugar de generar otra preapproval.
   */
  private findReusableChange(
    subscriptionId: string,
    toPlanId: string,
    interval: BillingInterval,
  ): Promise<PlanChange | null> {
    return this.prisma.planChange.findFirst({
      where: {
        subscriptionId,
        toPlanId,
        interval,
        status: PlanChangeStatus.PENDING,
        providerPreapprovalId: { not: null },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Devuelve el link de pago del cambio pendiente, o `null` si Mercado Pago ya
   * lo canceló/rechazó (en ese caso el cambio local se marca como cancelado).
   */
  private async resumeChangeCheckout(
    change: PlanChange,
  ): Promise<string | null> {
    if (!change.providerPreapprovalId) return null;

    let preapproval: MpPreapproval;

    try {
      preapproval = await this.client.getPreapproval(
        change.providerPreapprovalId,
      );
    } catch (error) {
      if (error instanceof BillingProviderError && error.status === 404) {
        await this.prisma.planChange.update({
          where: { id: change.id },
          data: { status: PlanChangeStatus.CANCELED },
        });
        return null;
      }

      throw error;
    }

    if (
      preapproval.status === 'pending' ||
      preapproval.status === 'authorized'
    ) {
      return this.initPoint(preapproval);
    }

    if (
      preapproval.status === 'canceled' ||
      preapproval.status === 'cancelled' ||
      preapproval.status === 'rejected'
    ) {
      await this.prisma.planChange.update({
        where: { id: change.id },
        data: { status: PlanChangeStatus.CANCELED },
      });
      return null;
    }

    return null;
  }

  /**
   * Cancela en Mercado Pago los cambios pendientes que quedaron huérfanos
   * antes de crear uno nuevo. Best-effort: si MP falla, se registra y se
   * continúa para no bloquear al usuario.
   */
  private async cancelPendingChanges(subscriptionId: string): Promise<void> {
    const pending = await this.prisma.planChange.findMany({
      where: {
        subscriptionId,
        status: PlanChangeStatus.PENDING,
      },
      select: { id: true, providerPreapprovalId: true },
    });

    for (const change of pending) {
      if (change.providerPreapprovalId) {
        try {
          await this.client.cancelPreapproval(change.providerPreapprovalId);
        } catch (error) {
          if (
            error instanceof BillingProviderError &&
            (error.status === 400 || error.status === 404)
          ) {
            this.logger.warn(
              `Mercado Pago ya no tenía la preapproval ${change.providerPreapprovalId}: ${error.message}`,
            );
          } else {
            // No se crea otro intento si el anterior podría seguir cobrando.
            throw new ServiceUnavailableException(
              'No se pudo cancelar un intento de pago anterior en Mercado Pago. Vuelve a intentarlo en unos segundos.',
            );
          }
        }
      }
    }

    if (pending.length > 0) {
      await this.prisma.planChange.updateMany({
        where: {
          id: { in: pending.map((change) => change.id) },
          status: PlanChangeStatus.PENDING,
        },
        data: { status: PlanChangeStatus.CANCELED },
      });
    }
  }

  private initPoint(preapproval: MpPreapproval): string {
    const point = this.client.isTestMode
      ? preapproval.sandbox_init_point ?? preapproval.init_point
      : preapproval.init_point;

    if (!point) {
      throw new ServiceUnavailableException(
        'Mercado Pago no devolvió un link de pago para la suscripción',
      );
    }

    return point;
  }

  /**
   * URL que recibe los webhooks de suscripciones.
   *
   * Mercado Pago para Suscripciones requiere indicar `notification_url` al
   * crear el preapproval; no basta la configuración general de la aplicación.
   */
  private billingNotificationUrl(): string {
    const configured = this.config
      .get<string>('MP_BILLING_NOTIFICATION_URL')
      ?.trim();

    if (configured) return configured.replace(/\/+$/, '');

    const apiOrigin = (
      this.config.get<string>('API_PUBLIC_ORIGIN') ?? 'http://localhost:3001'
    ).replace(/\/+$/, '');

    return `${apiOrigin}/v1/webhooks/mercadopago-billing`;
  }

  private async applyPreapproval(
    organizationId: string,
    preapproval: MpPreapproval,
  ) {
    const orgId =
      preapproval.external_reference?.trim() || organizationId.trim();

    if (!orgId) return;

    const pendingChange = await this.prisma.planChange.findFirst({
      where: {
        providerPreapprovalId: preapproval.id,
        status: PlanChangeStatus.PENDING,
      },
      include: { subscription: true, toPlan: true },
      orderBy: { createdAt: 'desc' },
    });
    const pendingPurchase = await this.prisma.subscriptionPurchase.findFirst({
      where: {
        providerPreapprovalId: preapproval.id,
        status: SubscriptionPurchaseStatus.PENDING,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (
      preapproval.status === 'authorized' &&
      (pendingChange || pendingPurchase)
    ) {
      // El plan se aplica cuando el primer pago de la suscripción queda
      // aprobado, no solo cuando se autoriza la tarjeta.
      return;
    }

    if (
      (preapproval.status === 'canceled' ||
        preapproval.status === 'cancelled') &&
      pendingPurchase
    ) {
      await this.prisma.subscriptionPurchase.update({
        where: { id: pendingPurchase.id },
        data: { status: SubscriptionPurchaseStatus.CANCELED },
      });
      return;
    }

    if (
      (preapproval.status === 'canceled' ||
        preapproval.status === 'cancelled') &&
      pendingChange
    ) {
      await this.prisma.planChange.update({
        where: { id: pendingChange.id },
        data: { status: PlanChangeStatus.CANCELED },
      });
      return;
    }

    const subscription = await this.prisma.organizationSubscription.findFirst({
      where: {
        OR: [
          { providerPreapprovalId: preapproval.id },
          ...(pendingChange
            ? [{ id: pendingChange.subscriptionId }]
            : []),
          ...(pendingPurchase
            ? [{ id: pendingPurchase.subscriptionId }]
            : []),
        ],
      },
    });

    if (!subscription) return;

    const status = mapPreapprovalStatus(preapproval.status);

    if (!status) return;

    const data: Prisma.OrganizationSubscriptionUpdateInput = {
      status,
      lastSyncedAt: new Date(),
    };

    if (status === SubscriptionStatus.ACTIVE) {
      if (!subscription.currentPeriodStart || !subscription.currentPeriodEnd) {
        const start = preapproval.auto_recurring?.start_date
          ? new Date(preapproval.auto_recurring.start_date)
          : new Date();
        data.currentPeriodStart = start;
        data.currentPeriodEnd = addInterval(start, subscription.interval);
      }
      data.graceEndsAt = null;
      data.canceledAt = null;
      data.pausedAt = null;
    }

    if (status === SubscriptionStatus.PAUSED) {
      data.pausedAt = new Date();
    }

    if (status === SubscriptionStatus.CANCELED) {
      data.canceledAt = new Date();
    }

    await this.prisma.organizationSubscription.update({
      where: { id: subscription.id },
      data,
    });
  }

  private async applyManualPurchase(purchaseId: string) {
    const purchase = await this.prisma.subscriptionPurchase.findUniqueOrThrow({
      where: { id: purchaseId },
      include: { toPlan: true },
    });
    const subscription = await this.prisma.organizationSubscription.findUniqueOrThrow({
      where: { id: purchase.subscriptionId },
    });
    const start =
      purchase.periodStart ?? subscription.currentPeriodStart ?? new Date();
    const end =
      purchase.periodEnd ??
      subscription.currentPeriodEnd ??
      addInterval(start, purchase.interval);

    await this.applyPurchaseActivation(purchase, {
      periodStart: start,
      periodEnd: end,
      providerPaymentId: null,
      amountCents: 0,
      paymentKind: 'MANUAL',
      updatePeriod: false,
      provider: subscription.provider,
      preapprovalId: null,
    });
  }

  private async applyPurchaseActivation(
    purchase: SubscriptionPurchase & { toPlan: Plan },
    options: {
      periodStart: Date;
      periodEnd: Date;
      providerPaymentId: string | null;
      amountCents: number;
      paymentKind: string;
      updatePeriod: boolean;
      provider: SubscriptionProvider;
      preapprovalId: string | null;
    },
  ) {
    const now = new Date();
    let previousPreapprovalId: string | null = null;

    await this.prisma.$transaction(async (tx) => {
      const subscription = await tx.organizationSubscription.findUniqueOrThrow({
        where: { id: purchase.subscriptionId },
      });
      previousPreapprovalId = subscription.providerPreapprovalId;

      const unitAmount =
        purchase.interval === BillingInterval.YEAR
          ? purchase.toPlan.priceYearly
          : purchase.toPlan.priceMonthly;

      await tx.organizationSubscription.update({
        where: { id: subscription.id },
        data: {
          planId: purchase.toPlanId,
          interval: purchase.interval,
          quantity: purchase.toQuantity,
          unitAmount,
          currency: purchase.toPlan.currency,
          status: SubscriptionStatus.ACTIVE,
          provider: options.provider,
          ...(options.preapprovalId
            ? { providerPreapprovalId: options.preapprovalId }
            : {}),
          ...(options.updatePeriod || !subscription.currentPeriodStart
            ? { currentPeriodStart: options.periodStart }
            : {}),
          ...(options.updatePeriod || !subscription.currentPeriodEnd
            ? { currentPeriodEnd: options.periodEnd }
            : {}),
          trialEndsAt: null,
          graceEndsAt: null,
          canceledAt: null,
          pausedAt: null,
          lastSyncedAt: now,
        },
      });

      await tx.subscriptionPurchase.update({
        where: { id: purchase.id },
        data: {
          status: SubscriptionPurchaseStatus.APPLIED,
          appliedAt: now,
          providerPaymentId: options.providerPaymentId,
          ...(options.preapprovalId
            ? { providerPreapprovalId: options.preapprovalId }
            : {}),
        },
      });

      if (purchase.kind !== SubscriptionPurchaseKind.PLAN_CHANGE) {
        await tx.branchCredit.upsert({
          where: { purchaseId: purchase.id },
          create: {
            organizationId: purchase.organizationId,
            purchaseId: purchase.id,
            status: BranchCreditStatus.AVAILABLE,
            expiresAt: options.periodEnd,
          },
          update: {},
        });
      }

      if (options.providerPaymentId) {
        await tx.subscriptionPayment.upsert({
          where: { providerPaymentId: options.providerPaymentId },
          create: {
            subscriptionId: purchase.subscriptionId,
            organizationId: purchase.organizationId,
            kind: options.paymentKind,
            status: 'approved',
            amountCents: options.amountCents,
            currency: purchase.toPlan.currency,
            providerPaymentId: options.providerPaymentId,
            periodStart: options.periodStart,
            periodEnd: options.periodEnd,
            paidAt: now,
          },
          update: {
            kind: options.paymentKind,
            status: 'approved',
            amountCents: options.amountCents,
            periodStart: options.periodStart,
            periodEnd: options.periodEnd,
            paidAt: now,
          },
        });
      }

      await tx.auditLog.create({
        data: {
          organizationId: purchase.organizationId,
          userId: null,
          action: 'SUBSCRIPTION_PURCHASED',
          entity: 'SubscriptionPurchase',
          entityId: purchase.id,
          newValues: {
            kind: purchase.kind,
            plan: purchase.toPlan.code,
            quantity: purchase.toQuantity,
            chargeCents: purchase.chargeCents,
            recurringAmountCents: purchase.recurringAmountCents,
          },
        },
      });
    });

    const preapprovalId = options.preapprovalId ?? previousPreapprovalId;

    if (preapprovalId) {
      await this.syncPreapprovalAmount(
        preapprovalId,
        purchase.recurringAmountCents,
        purchase.toPlan.currency,
      );
    }

    if (
      previousPreapprovalId &&
      options.preapprovalId &&
      previousPreapprovalId !== options.preapprovalId
    ) {
      await this.client
        .cancelPreapproval(previousPreapprovalId)
        .catch((error) =>
          this.logger.warn(
            `No se pudo cancelar el cobro anterior: ${
              (error as Error).message
            }`,
          ),
        );
    }
  }

  private async applyCheckoutPayment(payment: MpPayment) {
    const purchaseId =
      typeof payment.external_reference === 'string'
        ? payment.external_reference
        : '';

    if (!purchaseId) return;

    const purchase = await this.prisma.subscriptionPurchase.findUnique({
      where: { id: purchaseId },
      include: { toPlan: true },
    });

    if (
      !purchase ||
      purchase.checkoutMode !== SubscriptionCheckoutMode.ONE_TIME
    ) {
      return;
    }

    if (purchase.status === SubscriptionPurchaseStatus.APPLIED) return;

    if (purchase.status === SubscriptionPurchaseStatus.CANCELED) {
      this.logger.warn(
        `Pago aprobado para una compra cancelada ${purchase.id}; requiere revisión manual`,
      );
      return;
    }

    const status = payment.status ?? '';
    const approved = status === 'approved';
    const failed = [
      'rejected',
      'cancelled',
      'canceled',
      'refunded',
      'charged_back',
    ].includes(status);

    if (approved) {
      const amountCents = Math.round(
        Number(payment.transaction_amount ?? 0) * 100,
      );

      if (amountCents !== purchase.chargeCents) {
        this.logger.warn(
          `Pago ${payment.id} con importe ${amountCents} no coincide con la compra ${purchase.id} (${purchase.chargeCents})`,
        );
        return;
      }

      const start = purchase.periodStart ?? new Date();
      const end = purchase.periodEnd ?? addInterval(start, purchase.interval);

      await this.applyPurchaseActivation(purchase, {
        periodStart: start,
        periodEnd: end,
        providerPaymentId: payment.id ? String(payment.id) : null,
        amountCents,
        paymentKind:
          purchase.kind === SubscriptionPurchaseKind.ADD_BRANCH
            ? 'BRANCH_PURCHASE'
            : purchase.kind === SubscriptionPurchaseKind.PLAN_AND_BRANCH
              ? 'PLAN_AND_BRANCH'
              : 'PLAN_CHANGE',
        updatePeriod: false,
        provider: SubscriptionProvider.MERCADO_PAGO,
        preapprovalId: null,
      });
      return;
    }

    if (failed) {
      await this.prisma.subscriptionPurchase
        .update({
          where: { id: purchase.id },
          data: { status: SubscriptionPurchaseStatus.FAILED },
        })
        .catch((error) =>
          this.logger.warn(
            `No se pudo marcar la compra ${purchase.id} como fallida: ${
              (error as Error).message
            }`,
          ),
        );
    }
  }

  private async applyPlanChange(change: PlanChange & { toPlan: Plan }) {
    const now = new Date();
    const interval = change.interval;
    const periodEnd = addInterval(now, interval);

    await this.prisma.$transaction(async (tx) => {
      const subscription = await tx.organizationSubscription.findUniqueOrThrow({
        where: { id: change.subscriptionId },
      });

      await tx.organizationSubscription.update({
        where: { id: subscription.id },
        data: {
          planId: change.toPlanId,
          interval,
          quantity: change.quantity,
          unitAmount:
            interval === BillingInterval.YEAR
              ? change.toPlan.priceYearly
              : change.toPlan.priceMonthly,
          currency: change.toPlan.currency,
          status: SubscriptionStatus.ACTIVE,
          provider: SubscriptionProvider.MERCADO_PAGO,
          providerPreapprovalId: change.providerPreapprovalId,
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          trialEndsAt: null,
          graceEndsAt: null,
          canceledAt: null,
          pausedAt: null,
          lastSyncedAt: now,
        },
      });

      await tx.planChange.update({
        where: { id: change.id },
        data: {
          status: PlanChangeStatus.PAID,
          appliedAt: now,
          effectiveAt: now,
        },
      });
    });

    if (
      change.previousPreapprovalId &&
      change.previousPreapprovalId !== change.providerPreapprovalId
    ) {
      await this.client
        .cancelPreapproval(change.previousPreapprovalId)
        .catch((error) =>
          this.logger.warn(
            `No se pudo cancelar el cobro anterior: ${
              (error as Error).message
            }`,
          ),
        );
    }
  }

  private async applyAuthorizedPayment(payment: MpAuthorizedPayment) {
    const preapprovalId = payment.preapproval_id;
    if (!preapprovalId) return;

    if (payment.id !== undefined) {
      const appliedPurchase = await this.prisma.subscriptionPurchase.findFirst({
        where: {
          providerPaymentId: String(payment.id),
          status: SubscriptionPurchaseStatus.APPLIED,
        },
        select: { id: true },
      });

      if (appliedPurchase) return;
    }

    const pendingChange = await this.prisma.planChange.findFirst({
      where: {
        providerPreapprovalId: preapprovalId,
        status: PlanChangeStatus.PENDING,
      },
      include: { toPlan: true },
      orderBy: { createdAt: 'desc' },
    });

    const pendingPurchase = await this.prisma.subscriptionPurchase.findFirst({
      where: {
        providerPreapprovalId: preapprovalId,
        status: SubscriptionPurchaseStatus.PENDING,
      },
      include: { toPlan: true },
      orderBy: { createdAt: 'desc' },
    });

    const subscription = await this.prisma.organizationSubscription.findFirst({
      where: {
        OR: [
          { providerPreapprovalId: preapprovalId },
          ...(pendingChange
            ? [{ id: pendingChange.subscriptionId }]
            : []),
          ...(pendingPurchase
            ? [{ id: pendingPurchase.subscriptionId }]
            : []),
        ],
      },
      include: { plan: true },
    });

    if (!subscription) return;

    const { approved, rejected, status } = authorizedPaymentState(payment);

    const now = new Date();
    const interval =
      pendingPurchase?.interval ?? pendingChange?.interval ?? subscription.interval;
    const periodStart = payment.debit_date
      ? new Date(payment.debit_date)
      : payment.date_created
        ? new Date(payment.date_created)
        : now;
    const periodEnd = addInterval(periodStart, interval);
    const amountCents = Math.round(Number(payment.transaction_amount ?? 0) * 100);

    if (pendingPurchase) {
      if (approved) {
        await this.applyPurchaseActivation(pendingPurchase, {
          periodStart,
          periodEnd,
          providerPaymentId:
            payment.id !== undefined ? String(payment.id) : null,
          amountCents,
          paymentKind:
            pendingPurchase.kind === SubscriptionPurchaseKind.ADD_BRANCH
              ? 'BRANCH_PURCHASE'
              : pendingPurchase.kind ===
                  SubscriptionPurchaseKind.PLAN_AND_BRANCH
                ? 'PLAN_AND_BRANCH'
                : 'PLAN_CHANGE',
          updatePeriod: true,
          provider: SubscriptionProvider.MERCADO_PAGO,
          preapprovalId,
        });
      } else if (rejected) {
        await this.prisma.subscriptionPurchase.update({
          where: { id: pendingPurchase.id },
          data: { status: SubscriptionPurchaseStatus.FAILED },
        });
      }

      return;
    }

    if (approved && pendingChange) {
      await this.applyPlanChange(pendingChange);
    }

    if (approved) {
      await this.prisma.organizationSubscription.update({
        where: { id: subscription.id },
        data: {
          status: SubscriptionStatus.ACTIVE,
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          graceEndsAt: null,
          canceledAt: null,
          pausedAt: null,
          lastSyncedAt: now,
        },
      });
    }

    if (rejected) {
      await this.prisma.organizationSubscription.update({
        where: { id: subscription.id },
        data: {
          status: SubscriptionStatus.PAST_DUE,
          // La gracia corre desde el intento de cobro, no desde la
          // conciliación: una notificación recuperada tarde no la extiende.
          graceEndsAt: new Date(periodStart.getTime() + GRACE_DAYS * DAY_MS),
          lastSyncedAt: now,
        },
      });
    }

    if (payment.id !== undefined) {
      await this.prisma.subscriptionPayment.upsert({
        where: { providerPaymentId: String(payment.id) },
        create: {
          subscriptionId: subscription.id,
          organizationId: subscription.organizationId,
          kind: pendingChange ? 'PLAN_CHANGE' : 'SUBSCRIPTION',
          status,
          amountCents,
          currency: payment.currency_id ?? subscription.currency,
          providerPaymentId: String(payment.id),
          periodStart,
          periodEnd,
          // Fecha real del cobro, no la de la conciliación: así el historial
          // no cambia cada vez que se sincroniza.
          paidAt: approved ? periodStart : null,
          raw: payment as unknown as Prisma.InputJsonValue,
        },
        update: {
          status,
          amountCents,
          periodStart,
          periodEnd,
          paidAt: approved ? periodStart : null,
          raw: payment as unknown as Prisma.InputJsonValue,
        },
      });
    }

    // El primer cargo de un cambio puede ser la diferencia prorrateada.
    // Después de cobrarlo, el cobro recurrente vuelve al precio completo.
    if (approved && pendingChange?.providerPreapprovalId) {
      const targetTotal = planAmountCents(
        pendingChange.toPlan,
        pendingChange.interval,
        pendingChange.quantity,
      );

      await this.client
        .updatePreapproval(pendingChange.providerPreapprovalId, {
          auto_recurring: {
            transaction_amount: centsToAmount(targetTotal),
            currency_id: pendingChange.toPlan.currency,
          },
        })
        .catch((error) =>
          this.logger.warn(
            `No se pudo restaurar el importe recurrente: ${
              (error as Error).message
            }`,
          ),
        );
    }
  }

  private toSubscriptionView(
    subscription: OrganizationSubscription & { plan: Plan },
    usage: BillingUsage,
    extras: {
      branchCredits: BranchCreditView[];
      pendingPurchase: SubscriptionPurchaseView | null;
    },
  ): SubscriptionView {
    const daysLeft =
      subscription.status === SubscriptionStatus.TRIALING
        ? daysUntil(subscription.trialEndsAt)
        : subscription.status === SubscriptionStatus.PAST_DUE
          ? daysUntil(subscription.graceEndsAt)
          : daysUntil(subscription.currentPeriodEnd);

    return {
      id: subscription.id,
      status: subscription.status,
      provider: subscription.provider,
      interval: subscription.interval,
      quantity: subscription.quantity,
      unitAmount: Number(subscription.unitAmount),
      currency: subscription.currency,
      providerPreapprovalId: subscription.providerPreapprovalId,
      payerEmail: subscription.payerEmail,
      currentPeriodStart: subscription.currentPeriodStart?.toISOString() ?? null,
      currentPeriodEnd: subscription.currentPeriodEnd?.toISOString() ?? null,
      trialEndsAt: subscription.trialEndsAt?.toISOString() ?? null,
      graceEndsAt: subscription.graceEndsAt?.toISOString() ?? null,
      canceledAt: subscription.canceledAt?.toISOString() ?? null,
      pausedAt: subscription.pausedAt?.toISOString() ?? null,
      creditBalanceCents: subscription.creditBalanceCents,
      plan: toPlanView(subscription.plan),
      usage,
      branchCredits: extras.branchCredits,
      pendingPurchase: extras.pendingPurchase,
      daysLeft,
      canWrite: canWrite(subscription),
      isLegacy: subscription.plan.code === 'legacy',
      nextChargeAt:
        subscription.status === SubscriptionStatus.TRIALING
          ? subscription.trialEndsAt?.toISOString() ?? null
          : subscription.currentPeriodEnd?.toISOString() ?? null,
    };
  }

  private toEntitlementQuoteView(quote: EntitlementQuote): EntitlementQuoteView {
    return {
      kind: quote.kind,
      checkoutMode: quote.checkoutMode,
      fromPlan: toPlanView(quote.fromPlan),
      toPlan: toPlanView(quote.toPlan),
      interval: quote.interval,
      fromQuantity: quote.fromQuantity,
      toQuantity: quote.toQuantity,
      creditCents: quote.creditCents,
      chargeCents: quote.chargeCents,
      recurringAmountCents: quote.recurringAmountCents,
      periodStart: quote.periodStart?.toISOString() ?? null,
      periodEnd: quote.periodEnd?.toISOString() ?? null,
      daysRemaining: quote.daysRemaining,
      currentTotalCents: quote.currentTotalCents,
    };
  }

  private toUpgradeQuoteView(quote: EntitlementQuote): UpgradeQuoteView {
    const now = new Date();

    return {
      creditCents: quote.creditCents,
      amountDueCents: quote.chargeCents,
      carryOverCents: 0,
      targetAmountCents: quote.recurringAmountCents,
      quantity: quote.toQuantity,
      daysRemaining: quote.daysRemaining,
      newPeriodStart: quote.periodStart ?? now,
      newPeriodEnd: quote.periodEnd ?? addInterval(now, quote.interval),
      currentPlan: toPlanView(quote.fromPlan),
      targetPlan: toPlanView(quote.toPlan),
      currentTotalCents: quote.currentTotalCents,
      checkoutMode: quote.checkoutMode,
    };
  }

  private toPurchaseView(
    purchase: SubscriptionPurchase & { fromPlan: Plan; toPlan: Plan },
  ): SubscriptionPurchaseView {
    return {
      ...this.toEntitlementQuoteView({
        subscription: {} as OrganizationSubscription & { plan: Plan },
        fromPlan: purchase.fromPlan,
        toPlan: purchase.toPlan,
        kind: purchase.kind,
        checkoutMode: purchase.checkoutMode,
        interval: purchase.interval,
        fromQuantity: purchase.fromQuantity,
        toQuantity: purchase.toQuantity,
        creditCents: purchase.creditCents,
        chargeCents: purchase.chargeCents,
        recurringAmountCents: purchase.recurringAmountCents,
        periodStart: purchase.periodStart,
        periodEnd: purchase.periodEnd,
        daysRemaining: purchase.periodEnd
          ? daysUntil(purchase.periodEnd)
          : 0,
        currentTotalCents: 0,
      }),
      id: purchase.id,
      status: purchase.status,
      initPoint: purchase.providerInitPoint,
      applied: purchase.status === SubscriptionPurchaseStatus.APPLIED,
      createdAt: purchase.createdAt.toISOString(),
    };
  }

  private toBranchCreditView(credit: {
    id: string;
    status: BranchCreditStatus;
    expiresAt: Date | null;
    createdAt: Date;
  }): BranchCreditView {
    return {
      id: credit.id,
      status: credit.status,
      expiresAt: credit.expiresAt?.toISOString() ?? null,
      createdAt: credit.createdAt.toISOString(),
    };
  }

  private async subscriptionExtras(organizationId: string): Promise<{
    branchCredits: BranchCreditView[];
    pendingPurchase: SubscriptionPurchaseView | null;
  }> {
    const now = new Date();
    const [credits, pending] = await Promise.all([
      this.prisma.branchCredit.findMany({
        where: {
          organizationId,
          status: BranchCreditStatus.AVAILABLE,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.subscriptionPurchase.findFirst({
        where: {
          organizationId,
          status: SubscriptionPurchaseStatus.PENDING,
          createdAt: { gte: new Date(Date.now() - PURCHASE_PENDING_TTL_MS) },
        },
        include: { fromPlan: true, toPlan: true },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return {
      branchCredits: credits.map((credit) => this.toBranchCreditView(credit)),
      pendingPurchase: pending ? this.toPurchaseView(pending) : null,
    };
  }

  private async expireBranchCredits(organizationId: string): Promise<void> {
    const now = new Date();
    const expired = await this.prisma.branchCredit.findMany({
      where: {
        organizationId,
        status: BranchCreditStatus.AVAILABLE,
        expiresAt: { lte: now },
      },
      select: { id: true },
    });

    if (expired.length === 0) return;

    await this.prisma.branchCredit.updateMany({
      where: {
        id: { in: expired.map((credit) => credit.id) },
        status: BranchCreditStatus.AVAILABLE,
      },
      data: { status: BranchCreditStatus.EXPIRED },
    });

    const subscription = await this.prisma.organizationSubscription.findUnique({
      where: { organizationId },
      include: { plan: true },
    });

    if (!subscription || !subscription.plan.perBranch) return;

    const [active, available] = await Promise.all([
      this.prisma.branch.count({
        where: { organizationId, isActive: true },
      }),
      this.prisma.branchCredit.count({
        where: {
          organizationId,
          status: BranchCreditStatus.AVAILABLE,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
      }),
    ]);
    const quantity = Math.max(1, active + available);

    if (quantity === subscription.quantity) return;

    await this.prisma.organizationSubscription.update({
      where: { id: subscription.id },
      data: { quantity },
    });

    if (subscription.providerPreapprovalId) {
      const amount = planAmountCents(
        subscription.plan,
        subscription.interval,
        quantity,
      );

      await this.syncPreapprovalAmount(
        subscription.providerPreapprovalId,
        amount,
        subscription.plan.currency,
      );
    }
  }

  private async billingEmail(organizationId: string): Promise<string | null> {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { billingEmail: true, memberships: {
        where: { roles: { has: Role.ADMIN }, isActive: true },
        select: { user: { select: { email: true } } },
        take: 1,
      } },
    });

    return (
      organization?.billingEmail ??
      organization?.memberships[0]?.user.email ??
      null
    );
  }

  private async registerEvent(params: {
    requestId: string | undefined;
    topic: string;
    providerId: string;
    payload: WebhookBody;
  }): Promise<{
    event: { id: string; processedAt: Date | null };
    duplicate: boolean;
  }> {
    if (params.requestId) {
      const existing = await this.prisma.billingWebhookEvent.findUnique({
        where: { requestId: params.requestId },
        select: { id: true, processedAt: true },
      });

      if (existing) {
        // Sin `processedAt` el intento anterior fue transitorio: se reprocesa.
        return { event: existing, duplicate: existing.processedAt !== null };
      }
    }

    try {
      const created = await this.prisma.billingWebhookEvent.create({
        data: {
          requestId: params.requestId ?? null,
          topic: params.topic,
          providerId: params.providerId,
          payload: params.payload as Prisma.InputJsonValue,
        },
        select: { id: true, processedAt: true },
      });

      return { event: created, duplicate: false };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002' &&
        params.requestId
      ) {
        const existing = await this.prisma.billingWebhookEvent.findUnique({
          where: { requestId: params.requestId },
          select: { id: true, processedAt: true },
        });

        if (existing) {
          return {
            event: existing,
            duplicate: existing.processedAt !== null,
          };
        }
      }

      throw error;
    }
  }

  private async markEvent(
    id: string,
    error: string | null,
    processed = true,
  ): Promise<void> {
    await this.prisma.billingWebhookEvent.update({
      where: { id },
      data: {
        processedAt: processed ? new Date() : null,
        error: error?.slice(0, 500) ?? null,
      },
    });
  }

  private async audit(
    userId: string | null,
    action: string,
    entityId: string,
    oldValues: unknown,
    newValues: unknown,
    organizationId: string | null = null,
  ) {
    await this.prisma.auditLog.create({
      data: {
        organizationId,
        userId,
        action,
        entity: 'Plan',
        entityId,
        oldValues: jsonSafe(oldValues),
        newValues: jsonSafe(newValues),
      },
    });
  }
}

function toPlanView(plan: Plan): PlanView {
  return {
    id: plan.id,
    code: plan.code,
    name: plan.name,
    description: plan.description,
    priceMonthly: Number(plan.priceMonthly),
    priceYearly: Number(plan.priceYearly),
    currency: plan.currency,
    perBranch: plan.perBranch,
    trialDays: plan.trialDays,
    maxBranches: plan.maxBranches,
    maxUsersPerBranch: plan.maxUsersPerBranch,
    maxImagesPerItem: plan.maxImagesPerItem,
    maxVideosPerItem: plan.maxVideosPerItem,
    maxStorageBytes:
      plan.maxStorageBytes === null ? null : Number(plan.maxStorageBytes),
    maxInventoryItems: plan.maxInventoryItems,
    customDomain: plan.customDomain,
    isActive: plan.isActive,
    isPublic: plan.isPublic,
    sortOrder: plan.sortOrder,
    features: plan.features,
  };
}

function paymentTime(payment: MpAuthorizedPayment): number {
  const value = payment.debit_date ?? payment.date_created;
  const time = value ? new Date(value).getTime() : 0;

  return Number.isFinite(time) ? time : 0;
}

/**
 * Estado de un cobro autorizado de Mercado Pago.
 *
 * La API puede reportar el estado en la factura o en el pago subyacente.
 * Se normaliza una sola vez para que el webhook y la conciliación usen el
 * mismo criterio.
 */
function authorizedPaymentState(payment: MpAuthorizedPayment) {
  const rejected =
    payment.payment?.status === 'rejected' ||
    payment.status === 'rejected' ||
    payment.status === 'recycling';
  const approved =
    !rejected &&
    (payment.payment?.status === 'approved' ||
      payment.status === 'processed' ||
      payment.status === 'approved');
  const status =
    payment.payment?.status ??
    payment.status ??
    (approved ? 'approved' : 'unknown');

  return { approved, rejected, status };
}

function canWrite(
  subscription: OrganizationSubscription,
  now = new Date(),
): boolean {
  if (subscription.status === SubscriptionStatus.ACTIVE) {
    return (
      !subscription.currentPeriodEnd ||
      subscription.currentPeriodEnd > now ||
      (subscription.graceEndsAt !== null && subscription.graceEndsAt > now)
    );
  }

  if (subscription.status === SubscriptionStatus.TRIALING) {
    if (!subscription.trialEndsAt || subscription.trialEndsAt > now) {
      return true;
    }

    if (
      subscription.providerPreapprovalId &&
      subscription.trialEndsAt.getTime() + GRACE_DAYS * 24 * 60 * 60 * 1000 >
        now.getTime()
    ) {
      return true;
    }

    return subscription.graceEndsAt !== null && subscription.graceEndsAt > now;
  }

  if (subscription.status === SubscriptionStatus.PAST_DUE) {
    return subscription.graceEndsAt !== null && subscription.graceEndsAt > now;
  }

  if (subscription.status === SubscriptionStatus.CANCELED) {
    return (
      subscription.currentPeriodEnd !== null &&
      subscription.currentPeriodEnd > now
    );
  }

  return false;
}

function mapPreapprovalStatus(
  status: string | undefined,
): SubscriptionStatus | null {
  switch (status) {
    case 'authorized':
      return SubscriptionStatus.ACTIVE;
    case 'paused':
      return SubscriptionStatus.PAUSED;
    case 'canceled':
    case 'cancelled':
      return SubscriptionStatus.CANCELED;
    case 'pending':
      return null;
    default:
      return null;
  }
}

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Convierte BigInt/Date/Decimal a algo aceptado por un campo JSON. */
function jsonSafe(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(
    JSON.stringify(value, (_key, item) =>
      typeof item === 'bigint' ? item.toString() : item,
    ),
  ) as Prisma.InputJsonValue;
}
