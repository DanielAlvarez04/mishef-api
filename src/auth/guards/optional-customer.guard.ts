import { Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

/**
 * Intenta autenticar al comensal sin exigir sesión.
 *
 * Se usa en el pedido público: un invitado puede pedir, pero si trae `np_ct`
 * válido la comanda queda vinculada a su cuenta para el historial/cashback.
 */
@Injectable()
export class OptionalCustomerGuard extends AuthGuard('customer-jwt') {
  handleRequest<TUser = unknown>(
    _err: unknown,
    user: TUser | false,
  ): TUser | null {
    return user || null;
  }
}
