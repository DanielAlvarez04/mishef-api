/**
 * Identidad autenticada de un comensal.
 *
 * Es deliberadamente distinta de `JwtUser`: no tiene roles de personal ni
 * `isPlatformAdmin`, y además lleva `typ: "customer"` para que un token de
 * cliente nunca pueda usarse en un endpoint de staff.
 */
export interface JwtCustomer {
  sub: string;
  organizationId: string;
  sid: string;
  email: string;
  typ: 'customer';
}

export interface CustomerSessionMeta {
  ip?: string | null;
  userAgent?: string | null;
}
