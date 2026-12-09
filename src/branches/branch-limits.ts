/**
 * Límites de uso justo para sucursales.
 *
 * Los planes pagados por sucursal no usan este tope: cada sucursal se cobra y
 * se controla con cupos pagados. Este límite aplica a organizaciones sin
 * suscripción y evita que una sola cuenta consuma recursos de todas las demás.
 */
export const BRANCH_LIMITS = {
  /** Sucursales activas por organización sin suscripción. */
  maxActiveBranches: 5,
  /** Usuarios activos sugeridos por sucursal (aviso en la UI, no bloquea). */
  recommendedUsersPerBranch: 15,
} as const;
