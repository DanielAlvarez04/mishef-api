import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentMethod, PaymentStatus, Prisma } from '@prisma/client';

import { PaymentsService, type PaymentActor } from '../payments/payments.service';
import { PaymentBatchesService } from '../payments/payment-batches.service';
import { PrismaService } from '../prisma/prisma.service';
import { MercadoPagoClient } from './mercadopago.client';
import { MercadoPagoTokenService } from './mercadopago-token.service';
import { CreatePointChargeDto } from './dto/create-point-charge.dto';
import {
  MercadoPagoApiError,
  MpPayment,
  isAmbiguousProviderError,
} from './mercadopago.types';

const PROVIDER = 'MERCADO_PAGO';
const LINK_TTL_MS = 30 * 60 * 1000;

/**
 * Links de pago de Checkout Pro.
 *
 * El negocio cobra en su propia cuenta de Mercado Pago; el cliente paga en una
 * página hospedada y el webhook `payment` confirma el pago local.
 */
@Injectable()
export class MercadoPagoLinkService {
  private readonly logger = new Logger(MercadoPagoLinkService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly client: MercadoPagoClient,
    private readonly tokens: MercadoPagoTokenService,
    private readonly payments: PaymentsService,
    private readonly batches: PaymentBatchesService,
    private readonly config: ConfigService,
  ) {}

  async createLink(
    organizationId: string,
    userId: string,
    orderId: string,
    dto: CreatePointChargeDto,
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, organizationId },
      select: {
        id: true,
        status: true,
        tableNumber: true,
        isTakeaway: true,
        branchId: true,
      },
    });

    if (!order) throw new NotFoundException('Cuenta no encontrada');
    if (order.status !== 'OPEN') {
      throw new BadRequestException('La cuenta ya no está abierta');
    }

    await this.expireStaleLinks(organizationId, orderId);

    const registered = await this.payments.register(
      organizationId,
      userId,
      orderId,
      {
        method: PaymentMethod.MERCADO_PAGO_LINK,
        amount: dto.amount,
        tipAmount: dto.tipAmount,
        tipPercent: dto.tipPercent,
        tipSource: dto.tipSource,
        tipBaseAmount: dto.tipBaseAmount,
        splitId: dto.splitId,
        idempotencyKey: dto.idempotencyKey,
      },
      { paidAt: null },
    );

    const payment = registered as typeof registered & {
      duplicated?: boolean;
    };

    if (payment.duplicated) {
      if (payment.providerCheckoutUrl || payment.status !== PaymentStatus.PENDING) {
        return this.prisma.payment.findUniqueOrThrow({
          where: { id: payment.id },
        });
      }
    }

    const [organization, accessToken] = await Promise.all([
      this.prisma.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: { currency: true, name: true },
      }),
      this.tokens.getAccessToken(organizationId),
    ]);

    const total = Number(payment.amount) + Number(payment.tipAmount ?? 0);
    const expiresAt = new Date(Date.now() + LINK_TTL_MS);
    const webOrigin = (
      this.config.get<string>('WEB_ORIGIN') ?? 'http://localhost:3000'
    ).replace(/\/$/, '');
    const notificationUrl = this.notificationUrl();

    const label = order.tableNumber
      ? `Mesa ${order.tableNumber}`
      : order.isTakeaway
        ? 'Para llevar'
        : `Cuenta ${order.id.slice(-6)}`;

    try {
      const preference = await this.client.createPreference(
        accessToken,
        {
          items: [
            {
              id: payment.id,
              title: `${organization.name} · ${label}`.slice(0, 120),
              description: 'Consumo en Mishef',
              quantity: 1,
              currency_id: organization.currency,
              unit_price: Number(total.toFixed(2)),
            },
          ],
          external_reference: payment.id,
          statement_descriptor: 'MISHEF',
          expires: true,
          expiration_date_to: expiresAt.toISOString(),
          back_urls: {
            success: `${webOrigin}/pos`,
            pending: `${webOrigin}/pos`,
            failure: `${webOrigin}/pos`,
          },
          auto_return: 'approved',
          ...(notificationUrl ? { notification_url: notificationUrl } : {}),
          metadata: {
            organizationId,
            orderId,
            paymentId: payment.id,
          },
        },
        payment.id,
      );

      const checkoutUrl = this.client.isTestMode
        ? preference.sandbox_init_point ?? preference.init_point
        : preference.init_point;

      if (!checkoutUrl) {
        throw new BadRequestException(
          'Mercado Pago no devolvió el link de pago',
        );
      }

      return this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          provider: PROVIDER,
          providerPreferenceId: preference.id,
          providerCheckoutUrl: checkoutUrl,
          providerStatus: 'pending',
          providerStatusDetail: 'link_created',
          expiresAt,
          providerData: toJson(preference),
        },
      });
    } catch (error) {
      const message = providerMessage(error);

      // Timeout o 5xx: la preferencia pudo crearse. No se cancela el pago
      // local; el reintento con la misma idempotency key devuelve la misma
      // preferencia y el webhook la concilia.
      if (isAmbiguousProviderError(error)) {
        await this.prisma.payment.update({
          where: { id: payment.id },
          data: {
            provider: PROVIDER,
            providerStatus: 'create_unknown',
            providerStatusDetail: message.slice(0, 200),
            expiresAt,
          },
        });

        throw new ServiceUnavailableException(
          'No sabemos si Mercado Pago creó el link. Vuelve a intentarlo con el mismo cobro: si ya existe, se reutiliza.',
        );
      }

      await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: PaymentStatus.CANCELLED,
          provider: PROVIDER,
          providerStatus: 'create_failed',
          providerStatusDetail: message.slice(0, 200),
        },
      });

      throw new BadRequestException(
        `No se pudo crear el link de pago: ${message}`,
      );
    }
  }

  /**
   * Link de pago de Checkout Pro para una comanda pública.
   *
   * No pasa por `PaymentsService.register` porque ese flujo exige caja abierta
   * y espera a que la comanda esté confirmada. El pago electrónico se registra
   * aparte y el webhook lo concilia; la comanda sigue pendiente de confirmación.
   */
  async createPublicLink(input: {
    organizationId: string;
    orderId: string;
    publicToken: string;
    amount: number;
    label: string;
  }) {
    const order = await this.prisma.order.findFirst({
      where: { id: input.orderId, organizationId: input.organizationId },
      select: { id: true, total: true, branchId: true, status: true },
    });

    if (!order) throw new NotFoundException('Pedido no encontrado');
    if (order.status !== 'OPEN') {
      throw new BadRequestException('El pedido ya no está abierto');
    }

    const paid = await this.prisma.payment.aggregate({
      where: {
        orderId: order.id,
        status: PaymentStatus.CONFIRMED,
      },
      _sum: { amount: true },
    });
    const remaining = Number(order.total) - Number(paid._sum.amount ?? 0);

    if (remaining <= 0) {
      return { paid: true, paymentId: null, checkoutUrl: null };
    }

    const key = `public:${input.publicToken}`;
    let payment = await this.prisma.payment.findFirst({
      where: {
        organizationId: input.organizationId,
        orderId: order.id,
        method: PaymentMethod.MERCADO_PAGO_LINK,
        status: PaymentStatus.PENDING,
      },
      orderBy: { createdAt: 'desc' },
    });

    // Un intento vencido se cancela y se genera uno nuevo: el guest puede
    // reintentar el pago desde el seguimiento.
    if (payment?.expiresAt && payment.expiresAt.getTime() <= Date.now()) {
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: PaymentStatus.CANCELLED,
          providerStatus: 'expired',
        },
      });
      payment = null;
    }

    if (
      payment &&
      Number(payment.amount) !== Number(remaining.toFixed(2))
    ) {
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: PaymentStatus.CANCELLED,
          providerStatus: 'amount_changed',
        },
      });
      payment = null;
    }

    if (payment?.providerCheckoutUrl) {
      return {
        paid: false,
        paymentId: payment.id,
        checkoutUrl: payment.providerCheckoutUrl,
      };
    }

    if (!payment) {
      payment = await this.prisma.payment.create({
        data: {
          organizationId: input.organizationId,
          branchId: order.branchId,
          orderId: order.id,
          method: PaymentMethod.MERCADO_PAGO_LINK,
          amount: new Prisma.Decimal(remaining.toFixed(2)),
          status: PaymentStatus.PENDING,
          idempotencyKey: `${key}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
          provider: PROVIDER,
          providerStatus: 'pending',
          providerStatusDetail: 'public_link_pending',
        },
      });
    }

    const [organization, accessToken] = await Promise.all([
      this.prisma.organization.findUniqueOrThrow({
        where: { id: input.organizationId },
        select: {
          currency: true,
          name: true,
          slug: true,
          domain: true,
          domainVerifiedAt: true,
        },
      }),
      this.tokens.getAccessToken(input.organizationId),
    ]);

    const expiresAt = new Date(Date.now() + LINK_TTL_MS);
    const returnUrl = `${this.publicBaseUrl(organization)}/mi/order/${input.publicToken}`;
    const notificationUrl = this.notificationUrl();

    try {
      const preference = await this.client.createPreference(
        accessToken,
        {
          items: [
            {
              id: payment.id,
              title: `${organization.name} · ${input.label}`.slice(0, 120),
              description: 'Pedido en línea',
              quantity: 1,
              currency_id: organization.currency,
              unit_price: Number(remaining.toFixed(2)),
            },
          ],
          external_reference: payment.id,
          statement_descriptor: 'MISHEF',
          expires: true,
          expiration_date_to: expiresAt.toISOString(),
          back_urls: {
            success: returnUrl,
            pending: returnUrl,
            failure: returnUrl,
          },
          auto_return: 'approved',
          ...(notificationUrl ? { notification_url: notificationUrl } : {}),
          metadata: {
            organizationId: input.organizationId,
            orderId: order.id,
            paymentId: payment.id,
            publicToken: input.publicToken,
            source: 'public_order',
          },
        },
        payment.id,
      );

      const checkoutUrl = this.client.isTestMode
        ? preference.sandbox_init_point ?? preference.init_point
        : preference.init_point;

      if (!checkoutUrl) {
        throw new BadRequestException(
          'Mercado Pago no devolvió el link de pago',
        );
      }

      const updated = await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          provider: PROVIDER,
          providerPreferenceId: preference.id,
          providerCheckoutUrl: checkoutUrl,
          providerStatus: 'pending',
          providerStatusDetail: 'public_link_created',
          expiresAt,
          providerData: toJson(preference),
        },
      });

      return {
        paid: false,
        paymentId: updated.id,
        checkoutUrl,
      };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;

      const message = providerMessage(error);
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          providerStatus: 'create_failed',
          providerStatusDetail: message.slice(0, 200),
        },
      });

      throw new BadRequestException(
        `No se pudo crear el link de pago: ${message}`,
      );
    }
  }

  /**
   * Crea un solo link de pago por el total del grupo.
   */
  async createGroupLink(
    organizationId: string,
    userId: string,
    groupId: string,
    dto: CreatePointChargeDto,
  ) {
    const group = await this.prisma.orderGroup.findFirst({
      where: { id: groupId, organizationId },
      include: {
        tables: {
          where: { leftAt: null },
          include: { table: { select: { number: true } } },
        },
      },
    });

    if (!group) throw new NotFoundException('Grupo de mesas no encontrado');
    if (group.status !== 'OPEN') {
      throw new BadRequestException('El grupo de mesas ya está cerrado');
    }

    const created = await this.batches.create(
      { sub: userId, organizationId },
      groupId,
      {
        method: PaymentMethod.MERCADO_PAGO_LINK,
        amount: dto.amount,
        tipAmount: dto.tipAmount,
        tipPercent: dto.tipPercent,
        tipSource: dto.tipSource,
        tipBaseAmount: dto.tipBaseAmount,
        idempotencyKey: dto.idempotencyKey,
        groupSplitId: dto.groupSplitId,
        confirm: false,
      },
      { provider: true },
    );

    if (
      created.providerCheckoutUrl ||
      created.status !== PaymentStatus.PENDING
    ) {
      return created;
    }

    const [organization, accessToken] = await Promise.all([
      this.prisma.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: { currency: true, name: true },
      }),
      this.tokens.getAccessToken(organizationId),
    ]);

    const total = Number(created.amount) + Number(created.tipAmount ?? 0);
    const expiresAt = new Date(Date.now() + LINK_TTL_MS);
    const webOrigin = (
      this.config.get<string>('WEB_ORIGIN') ?? 'http://localhost:3000'
    ).replace(/\/$/, '');
    const notificationUrl = this.notificationUrl();
    const label = group.tables.length
      ? `Mesas ${group.tables
          .map((row) => row.table.number)
          .join(' + ')}`
      : `Grupo ${group.id.slice(-6)}`;

    try {
      const preference = await this.client.createPreference(
        accessToken,
        {
          items: [
            {
              id: created.id,
              title: `${organization.name} · ${label}`.slice(0, 120),
              description: 'Consumo en Mishef',
              quantity: 1,
              currency_id: organization.currency,
              unit_price: Number(total.toFixed(2)),
            },
          ],
          external_reference: created.id,
          statement_descriptor: 'MISHEF',
          expires: true,
          expiration_date_to: expiresAt.toISOString(),
          back_urls: {
            success: `${webOrigin}/pos`,
            pending: `${webOrigin}/pos`,
            failure: `${webOrigin}/pos`,
          },
          auto_return: 'approved',
          ...(notificationUrl ? { notification_url: notificationUrl } : {}),
          metadata: {
            organizationId,
            groupId,
            batchId: created.id,
          },
        },
        created.id,
      );

      const checkoutUrl = this.client.isTestMode
        ? preference.sandbox_init_point ?? preference.init_point
        : preference.init_point;

      if (!checkoutUrl) {
        throw new BadRequestException(
          'Mercado Pago no devolvió el link de pago',
        );
      }

      return this.prisma.paymentBatch.update({
        where: { id: created.id },
        data: {
          provider: PROVIDER,
          providerPreferenceId: preference.id,
          providerCheckoutUrl: checkoutUrl,
          providerStatus: 'pending',
          providerStatusDetail: 'link_created',
          expiresAt,
          providerData: toJson(preference),
        },
      });
    } catch (error) {
      const message = providerMessage(error);

      if (isAmbiguousProviderError(error)) {
        await this.prisma.paymentBatch.update({
          where: { id: created.id },
          data: {
            provider: PROVIDER,
            providerStatus: 'create_unknown',
            providerStatusDetail: message.slice(0, 200),
            expiresAt,
          },
        });

        throw new ServiceUnavailableException(
          'No sabemos si Mercado Pago creó el link. Vuelve a intentarlo con el mismo cobro: si ya existe, se reutiliza.',
        );
      }

      await this.batches.cancel(organizationId, created.id, message);

      throw new BadRequestException(
        `No se pudo crear el link de pago: ${message}`,
      );
    }
  }

  /** Consulta MP y aplica el estado a un link de grupo. */
  async syncGroupLink(organizationId: string, batchId: string) {
    const batch = await this.prisma.paymentBatch.findFirst({
      where: { id: batchId, organizationId },
    });

    if (!batch) throw new NotFoundException('Cobro conjunto no encontrado');
    if (batch.provider !== PROVIDER) {
      throw new BadRequestException('El pago no es de Mercado Pago');
    }

    const accessToken = await this.tokens.getAccessToken(organizationId);

    if (batch.providerPaymentId) {
      const providerPayment = await this.client.getPayment(
        accessToken,
        batch.providerPaymentId,
      );
      await this.reconcileGroupPayment(
        organizationId,
        batch.id,
        providerPayment,
      );
    } else {
      const search = await this.client.searchPayments(accessToken, batch.id);
      const latest = search.results?.[0];

      if (latest) {
        await this.reconcileGroupPayment(
          organizationId,
          batch.id,
          latest,
        );
      }
    }

    return this.prisma.paymentBatch.findUniqueOrThrow({
      where: { id: batch.id },
    });
  }

  async cancelGroupLink(organizationId: string, batchId: string) {
    return this.batches.cancel(
      organizationId,
      batchId,
      'Link de pago cancelado desde el POS',
    );
  }

  /** Aplica el estado de un pago de Checkout Pro al batch del grupo. */
  async reconcileGroupPayment(
    organizationId: string,
    batchId: string,
    providerPayment: MpPayment,
  ) {
    const batch = await this.prisma.paymentBatch.findFirst({
      where: { id: batchId, organizationId },
    });

    if (!batch) return;
    if (batch.provider !== PROVIDER) return;

    await this.prisma.paymentBatch.update({
      where: { id: batch.id },
      data: {
        providerPaymentId: String(providerPayment.id),
        providerStatus: providerPayment.status,
        providerStatusDetail: providerPayment.status_detail ?? null,
        providerData: toJson(providerPayment),
      },
    });

    if (providerPayment.status === 'approved') {
      await this.batches.confirmByProvider(organizationId, batch.id, {
        paidAt: providerPayment.date_approved
          ? new Date(providerPayment.date_approved)
          : undefined,
        providerStatus: providerPayment.status_detail ?? undefined,
      });

      const partial =
        providerPayment.status_detail === 'partially_refunded' ||
        (providerPayment.transaction_amount_refunded ?? 0) > 0;

      if (
        partial &&
        batch.providerStatusDetail !== 'partially_refunded'
      ) {
        await this.prisma.auditLog.create({
          data: {
            organizationId,
            userId: null,
            action: 'payment_batch.partial_refund',
            entity: 'PaymentBatch',
            entityId: batch.id,
            newValues: {
              source: 'mercado_pago_link',
              providerStatus: providerPayment.status,
              providerStatusDetail: providerPayment.status_detail ?? null,
              refundedAmount: providerPayment.transaction_amount_refunded ?? null,
            },
          },
        });

        const refundedCents = Math.round(
          (providerPayment.transaction_amount_refunded ?? 0) * 100,
        );
        if (refundedCents > 0) {
          await this.batches.handlePartialRefund(batch.id, refundedCents);
        }
      }

      return;
    }

    if (providerPayment.status === 'refunded' || providerPayment.status === 'charged_back') {
      await this.batches.markRefunded(
        batch.id,
        providerPayment.status_detail ?? providerPayment.status,
      );
      return;
    }

    if (
      ['rejected', 'cancelled'].includes(providerPayment.status)
    ) {
      await this.batches.cancel(
        organizationId,
        batch.id,
        providerPayment.status_detail ?? providerPayment.status,
      );
    }
  }

  async syncPayment(organizationId: string, paymentId: string) {
    const payment = await this.prisma.payment.findFirst({
      where: { id: paymentId, organizationId },
    });

    if (!payment) throw new NotFoundException('Pago no encontrado');
    if (payment.provider !== PROVIDER) {
      throw new BadRequestException('El pago no es de Mercado Pago');
    }

    const accessToken = await this.tokens.getAccessToken(organizationId);

    if (payment.providerPaymentId) {
      const providerPayment = await this.client.getPayment(
        accessToken,
        payment.providerPaymentId,
      );
      await this.reconcilePayment(organizationId, payment.id, providerPayment);
    } else {
      const search = await this.client.searchPayments(accessToken, payment.id);
      const latest = search.results?.[0];

      if (latest) {
        await this.reconcilePayment(organizationId, payment.id, latest);
      }
    }

    return this.prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
    });
  }

  async cancelLink(
    organizationId: string,
    actor: PaymentActor,
    paymentId: string,
  ) {
    const payment = await this.prisma.payment.findFirst({
      where: { id: paymentId, organizationId },
    });

    if (!payment) throw new NotFoundException('Pago no encontrado');
    if (payment.status !== PaymentStatus.PENDING) {
      throw new BadRequestException('Solo se puede cancelar un link pendiente');
    }

    return this.payments.voidPayment(organizationId, actor, paymentId, {
      reason: 'Link de pago cancelado desde el POS',
    });
  }

  /** Aplica el estado de un pago de Checkout Pro al pago local. */
  async reconcilePayment(
    organizationId: string,
    paymentId: string,
    providerPayment: MpPayment,
  ) {
    const payment = await this.prisma.payment.findFirst({
      where: { id: paymentId, organizationId },
    });

    if (!payment) return;
    if (payment.provider !== PROVIDER) return;

    await this.prisma.payment.update({
      where: { id: payment.id },
      data: {
        providerPaymentId: String(providerPayment.id),
        providerStatus: providerPayment.status,
        providerStatusDetail: providerPayment.status_detail ?? null,
        providerData: toJson(providerPayment),
      },
    });

    if (providerPayment.status === 'approved') {
      await this.payments.confirmByProvider(organizationId, payment.id, {
        paidAt: providerPayment.date_approved
          ? new Date(providerPayment.date_approved)
          : undefined,
        providerStatus: providerPayment.status_detail ?? undefined,
      });

      // Reembolso parcial: el cobro sigue confirmado por el resto, pero se
      // deja auditoría la primera vez que se detecta.
      const partial =
        providerPayment.status_detail === 'partially_refunded' ||
        (providerPayment.transaction_amount_refunded ?? 0) > 0;

      if (
        partial &&
        payment.providerStatusDetail !== 'partially_refunded'
      ) {
        await this.prisma.auditLog.create({
          data: {
            organizationId,
            userId: null,
            action: 'payment.partial_refund',
            entity: 'Payment',
            entityId: payment.id,
            newValues: {
              source: 'mercado_pago_link',
              providerStatus: providerPayment.status,
              providerStatusDetail: providerPayment.status_detail ?? null,
              refundedAmount: providerPayment.transaction_amount_refunded ?? null,
            },
          },
        });

        if (partial) {
          const refundedCents = Math.round(
            (providerPayment.transaction_amount_refunded ?? 0) * 100,
          );
          if (refundedCents > 0) {
            await this.payments.handleExternalPartialRefund(
              payment.id,
              refundedCents,
            );
          }
        }
      }

      return;
    }

    if (
      ['rejected', 'cancelled', 'refunded', 'charged_back'].includes(
        providerPayment.status,
      )
    ) {
      if (
        providerPayment.status === 'refunded' ||
        providerPayment.status === 'charged_back'
      ) {
        const updated = await this.prisma.payment.updateMany({
          where: { id: payment.id, status: PaymentStatus.CONFIRMED },
          data: { status: PaymentStatus.REFUNDED },
        });

        if (updated.count > 0) {
          await this.prisma.auditLog.create({
            data: {
              organizationId,
              userId: null,
              action:
                providerPayment.status === 'charged_back'
                  ? 'payment.chargeback'
                  : 'payment.refunded',
              entity: 'Payment',
              entityId: payment.id,
              newValues: {
                source: 'mercado_pago_link',
                providerStatus: providerPayment.status,
                providerStatusDetail:
                  providerPayment.status_detail ?? null,
                refundedAmount: providerPayment.transaction_amount_refunded ?? null,
              },
            },
          });

          await this.payments.handleExternalRefund(payment.id);
        }

        return;
      }

      const updated = await this.prisma.payment.updateMany({
        where: { id: payment.id, status: PaymentStatus.PENDING },
        data: {
          status: PaymentStatus.CANCELLED,
          providerStatus: providerPayment.status,
          providerStatusDetail: providerPayment.status_detail ?? null,
        },
      });

      if (updated.count > 0) {
        await this.prisma.auditLog.create({
          data: {
            organizationId,
            userId: null,
            action: 'payment.cancelled',
            entity: 'Payment',
            entityId: payment.id,
            newValues: {
              source: 'mercado_pago_link',
              providerStatus: providerPayment.status,
              providerStatusDetail: providerPayment.status_detail ?? null,
            },
          },
        });
      }
    }
  }

  /**
   * URL pública que recibe las notificaciones de pago de Checkout Pro.
   *
   * Mercado Pago exige HTTPS en producción, así que en local no se envía
   * `notification_url` y se usa el webhook configurado en el panel de la
   * aplicación. `MP_NOTIFICATION_URL` permite apuntar a un túnel durante las
   * pruebas del desafío.
   */
  private notificationUrl(): string | null {
    const configured = this.config.get<string>('MP_NOTIFICATION_URL')?.trim();
    if (configured) return configured;

    const apiOrigin = this.config.get<string>('API_PUBLIC_ORIGIN')?.trim();
    if (!apiOrigin || !/^https:\/\//i.test(apiOrigin)) return null;

    return `${apiOrigin.replace(/\/$/, '')}/v1/webhooks/mercadopago`;
  }

  /**
   * Un pedido público pagado pasa de `PENDING_PAYMENT` a la bandeja de
   * confirmación del POS. Hasta que MP no confirma, no es visible para cocina.
   */
  private publicBaseUrl(organization: {
    slug: string;
    domain: string | null;
    domainVerifiedAt: Date | null;
  }) {
    if (organization.domain && organization.domainVerifiedAt) {
      return `https://${organization.domain}`;
    }

    const webOrigin = this.config.get<string>('WEB_ORIGIN');
    if (this.config.get('NODE_ENV') !== 'production') {
      return (webOrigin ?? 'http://localhost:3000').replace(/\/$/, '');
    }

    const tenantDomain =
      this.config.get<string>('TENANT_DOMAIN')?.trim() || 'mishef.co';
    return `https://${organization.slug}.${tenantDomain}`;
  }

  private async expireStaleLinks(organizationId: string, orderId: string) {
    const stale = await this.prisma.payment.findMany({
      where: {
        organizationId,
        orderId,
        status: PaymentStatus.PENDING,
        provider: PROVIDER,
        expiresAt: { lt: new Date() },
        OR: [
          { providerPreferenceId: { not: null } },
          // La preferencia pudo crearse aunque la respuesta se perdiera.
          { providerStatus: 'create_unknown' },
        ],
      },
      select: { id: true },
    });

    if (stale.length === 0) return;

    for (const payment of stale) {
      try {
        await this.syncPayment(organizationId, payment.id);
      } catch {
        // Si MP no responde, se libera localmente: el link ya expiró.
      }

      await this.prisma.payment.updateMany({
        where: { id: payment.id, status: PaymentStatus.PENDING },
        data: {
          status: PaymentStatus.CANCELLED,
          providerStatusDetail: 'link_expired',
        },
      });
    }
  }
}

function toJson(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

function providerMessage(error: unknown): string {
  if (error instanceof MercadoPagoApiError) return error.message;
  return error instanceof Error
    ? error.message
    : 'error desconocido de Mercado Pago';
}
