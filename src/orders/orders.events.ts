import { Injectable } from '@nestjs/common';
import { Subject, type Observable } from 'rxjs';

export type OrderEventType =
  | 'ORDER_CREATED'
  | 'ORDER_CLOSED'
  | 'ORDER_CANCELLED'
  | 'ORDER_UPDATED'
  | 'ROUND_CREATED'
  | 'ROUND_PENDING_CONFIRMATION'
  | 'ROUND_CONFIRMED'
  | 'ROUND_REJECTED'
  | 'ROUND_UPDATED';

export interface OrderEvent {
  type: OrderEventType;
  /**
   * Organización dueña del pedido. Nunca se envía al cliente: el controlador la
   * usa para filtrar el flujo y la elimina antes de emitir.
   */
  organizationId: string | null;
  /** Sucursal del pedido; `null` = pedido sin sucursal (datos anteriores). */
  branchId?: string | null;
  orderId: string;
  roundId?: string;
  status?: string;
  /**
   * Usuario que debe recibir el aviso de "listo": quien envió la ronda.
   * En rondas antiguas sin `sentById` se usa el dueño de la cuenta.
   */
  userId?: string | null;
  /** Mesa del pedido, para redactar el aviso sin consultar la cuenta. */
  tableNumber?: string | null;
  /** Artículo que quedó listo (modo de entrega por artículo). */
  orderItemId?: string;
  itemName?: string;
  /** Solo los eventos que deben avisar al mesero en el POS. */
  notifyReady?: boolean;
  at: string;
}

/**
 * Difusión de cambios de pedidos para el tablero de cocina y los avisos del POS.
 *
 * El canal es único para todo el proceso, así que cada evento viaja con su
 * organización y sucursal: cada controlador SSE filtra antes de enviarlo, para
 * que una cocina nunca reciba identificadores de otro negocio.
 *
 * En memoria: suficiente para una sola instancia de la API (el entorno actual).
 * Si algún día se despliegan varias instancias, habría que sustituirlo por
 * Redis/pub-sub manteniendo el mismo contrato del flujo SSE.
 */
@Injectable()
export class OrdersEventsService {
  private readonly subject = new Subject<OrderEvent>();

  get stream(): Observable<OrderEvent> {
    return this.subject.asObservable();
  }

  publish(event: Omit<OrderEvent, 'at'>): void {
    this.subject.next({ ...event, at: new Date().toISOString() });
  }
}
