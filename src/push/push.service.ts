import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as webpush from 'web-push';

import type { JwtUser } from '../auth/auth.service';
import { OrdersEventsService, type OrderEvent } from '../orders/orders.events';
import { PrismaService } from '../prisma/prisma.service';
import {
  PushSubscriptionDto,
  UnsubscribePushDto,
} from './dto/push.dto';

interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  /** La prueba debe mostrarse aunque la app tenga el foco. */
  force?: boolean;
}

@Injectable()
export class PushService implements OnModuleInit {
  private readonly logger = new Logger(PushService.name);
  private publicKey: string | null = null;
  private ready = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: OrdersEventsService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    const publicKey = this.config.get<string>('VAPID_PUBLIC_KEY')?.trim();
    const privateKey = this.config.get<string>('VAPID_PRIVATE_KEY')?.trim();
    const subject =
      this.config.get<string>('VAPID_SUBJECT')?.trim() ||
      'mailto:soporte@mishef.co';

    if (!publicKey || !privateKey) {
      this.logger.warn(
        'Push deshabilitado: faltan VAPID_PUBLIC_KEY y VAPID_PRIVATE_KEY',
      );
    } else {
      try {
        webpush.setVapidDetails(subject, publicKey, privateKey);
        this.publicKey = publicKey;
        this.ready = true;
      } catch (error) {
        this.logger.error(
          `No se pudieron configurar las llaves VAPID: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    // El canal de pedidos ya existe para el POS; aquí se reutiliza para enviar
    // el push aunque la pestaña esté cerrada.
    this.events.stream.subscribe((event) => {
      if (!event.notifyReady || !event.userId || !event.organizationId) return;

      void this.sendReady(event);
    });
  }

  getPublicKey() {
    return {
      enabled: this.ready,
      publicKey: this.publicKey,
    };
  }

  async subscribe(
    user: JwtUser,
    dto: PushSubscriptionDto,
    userAgent?: string,
  ) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene organización');
    }

    await this.prisma.pushSubscription.upsert({
      where: { endpoint: dto.endpoint },
      create: {
        userId: user.sub,
        organizationId: user.organizationId,
        endpoint: dto.endpoint,
        p256dh: dto.keys.p256dh,
        auth: dto.keys.auth,
        userAgent: userAgent?.slice(0, 500),
      },
      update: {
        userId: user.sub,
        organizationId: user.organizationId,
        p256dh: dto.keys.p256dh,
        auth: dto.keys.auth,
        userAgent: userAgent?.slice(0, 500),
      },
    });

    return { ok: true };
  }

  async unsubscribe(userId: string, dto: UnsubscribePushDto) {
    await this.prisma.pushSubscription.deleteMany({
      where: { userId, endpoint: dto.endpoint },
    });

    return { ok: true };
  }

  async sendTest(user: JwtUser) {
    if (!user.organizationId) {
      throw new BadRequestException('La sesión no tiene organización');
    }

    return this.sendToUser(user.sub, user.organizationId, {
      title: 'Notificaciones activas',
      body: 'Este es un aviso de prueba de Mishef.',
      url: '/pos',
      tag: 'push-test',
      force: true,
    });
  }

  private async sendReady(event: OrderEvent) {
    if (!event.userId || !event.organizationId) return;

    const target = event.tableNumber
      ? `Mesa ${event.tableNumber}`
      : 'Pedido';
    const title = event.itemName
      ? `${target} · ${event.itemName} listo`
      : `${target} · Pedido listo`;

    await this.sendToUser(event.userId, event.organizationId, {
      title,
      body: 'Cocina terminó la comanda.',
      url: '/pos',
      tag: `order-ready-${event.roundId ?? event.orderId ?? 'order'}`,
    });
  }

  private async sendToUser(
    userId: string,
    organizationId: string,
    payload: PushPayload,
  ) {
    const subscriptions = await this.prisma.pushSubscription.findMany({
      where: { userId, organizationId },
    });

    if (subscriptions.length === 0) {
      return { sent: 0, failed: 0 };
    }

    if (!this.ready) {
      return { sent: 0, failed: subscriptions.length, disabled: true };
    }

    const body = JSON.stringify(payload);
    let sent = 0;
    let failed = 0;

    await Promise.all(
      subscriptions.map(async (subscription) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: subscription.endpoint,
              keys: {
                p256dh: subscription.p256dh,
                auth: subscription.auth,
              },
            },
            body,
            { TTL: 120 },
          );

          sent += 1;

          await this.prisma.pushSubscription
            .update({
              where: { id: subscription.id },
              data: { lastUsedAt: new Date() },
            })
            .catch(() => undefined);
        } catch (error) {
          failed += 1;

          const status = (error as { statusCode?: number }).statusCode;

          // El navegador revocó el permiso o el endpoint ya no existe.
          if (status === 404 || status === 410) {
            await this.prisma.pushSubscription
              .delete({ where: { id: subscription.id } })
              .catch(() => undefined);
          } else {
            this.logger.warn(
              `No se pudo enviar push a ${subscription.id}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      }),
    );

    return { sent, failed };
  }
}
