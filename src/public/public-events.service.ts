import { Injectable } from '@nestjs/common';
import { Subject, type Observable } from 'rxjs';

export interface PublicMenuEvent {
  organizationId: string;
  type: 'menu.updated';
  at: string;
}

/**
 * Cambios que afectan la carta pública (precios, disponibilidad, menús,
 * banner). Vive en memoria: la API corre en un solo contenedor.
 */
@Injectable()
export class PublicMenuEventsService {
  private readonly subject = new Subject<PublicMenuEvent>();

  get stream(): Observable<PublicMenuEvent> {
    return this.subject.asObservable();
  }

  publish(organizationId: string | null): void {
    if (!organizationId) return;

    this.subject.next({
      organizationId,
      type: 'menu.updated',
      at: new Date().toISOString(),
    });
  }
}
