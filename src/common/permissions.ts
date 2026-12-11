import { Role } from '@prisma/client';

/**
 * Matriz de permisos (plan.md §5).
 *
 * Celdas ambiguas del plan ("Según permiso") resueltas de forma conservadora:
 * - `payments:register`: el mesero puede registrar pagos, pero no confirmarlos.
 * - `payments:confirm`: solo ADMIN y CASHIER (implica responsabilidad sobre el dinero).
 * - `payments:refund`: solo ADMIN. Las reglas de anulación/devolución requieren
 *   aprobación explícita antes de implementarse (plan.md §5 y §6.8).
 * - `reports:read`: ADMIN y CASHIER (reportes de ventas).
 * - `reports:read:operations`: ADMIN, WAITER, KITCHEN e INVENTORY_MANAGER
 *   (solo métricas operativas: pedidos, tiempos, stock).
 */
export const PERMISSIONS = {
  'users:manage': ['ADMIN'],
  'customers:read': ['ADMIN', 'SUPERVISOR', 'CASHIER', 'WAITER'],
  'customers:manage': ['ADMIN', 'SUPERVISOR'],
  'loyalty:read': ['ADMIN', 'SUPERVISOR', 'CASHIER', 'WAITER'],
  'loyalty:manage': ['ADMIN'],
  'loyalty:adjust': ['ADMIN', 'SUPERVISOR'],
  'loyalty:redeem': ['ADMIN', 'SUPERVISOR', 'CASHIER', 'WAITER'],
  'organization:manage': ['ADMIN'],
  'catalog:manage': ['ADMIN', 'INVENTORY_MANAGER'],
  'orders:draft': ['ADMIN', 'WAITER', 'CASHIER'],
  'orders:send': ['ADMIN', 'WAITER', 'CASHIER'],
  'kitchen:transition': ['ADMIN', 'KITCHEN'],
  'kitchen:read': ['ADMIN', 'KITCHEN', 'WAITER'],
  'kitchen:pickup': ['ADMIN', 'WAITER'],
  'kitchen:deliver': ['ADMIN', 'WAITER'],
  'payments:register': ['ADMIN', 'CASHIER', 'WAITER'],
  'payments:confirm': ['ADMIN', 'CASHIER'],
  'payments:refund': ['ADMIN'],
  'cash:read': ['ADMIN', 'CASHIER', 'WAITER'],
  'cash:manage': ['ADMIN', 'CASHIER'],
  'inventory:manage': ['ADMIN', 'INVENTORY_MANAGER'],
  'inventory:adjust': ['ADMIN', 'INVENTORY_MANAGER'],
  'suppliers:manage': ['ADMIN', 'SUPERVISOR', 'INVENTORY_MANAGER'],
  'purchases:read': ['ADMIN', 'SUPERVISOR', 'INVENTORY_MANAGER'],
  'purchases:manage': ['ADMIN', 'SUPERVISOR', 'INVENTORY_MANAGER'],
  'purchases:review': ['ADMIN', 'SUPERVISOR', 'INVENTORY_MANAGER'],
  'finance:read': ['ADMIN', 'SUPERVISOR', 'CASHIER', 'INVENTORY_MANAGER'],
  'finance:manage': ['ADMIN', 'SUPERVISOR', 'CASHIER'],
  'finance:approve': ['ADMIN', 'SUPERVISOR'],
  'finance:receipts': ['ADMIN', 'SUPERVISOR', 'CASHIER'],
  /**
   * Estado de resultados y reportes fiscales (P&L, IVA y gasto por
   * proveedor). Caja no lo necesita: el cajero ve movimientos y caja, pero no
   * utilidad ni margen. ADMIN y SUPERVISOR lo ven; INVENTORY_MANAGER actúa
   * como perfil de contador en solo lectura.
   */
  'finance:reports': ['ADMIN', 'SUPERVISOR', 'INVENTORY_MANAGER'],
  'reports:read': ['ADMIN', 'CASHIER'],
  'reports:read:operations': [
    'ADMIN',
    'WAITER',
    'KITCHEN',
    'INVENTORY_MANAGER',
    'SUPERVISOR',
  ],
  /** Costos y márgenes: ADMIN, CASHIER, INVENTORY_MANAGER y SUPERVISOR. */
  'costs:read': ['ADMIN', 'CASHIER', 'INVENTORY_MANAGER', 'SUPERVISOR'],
  /** Copiloto y capa Intel. */
  'intel:use': ['ADMIN', 'INVENTORY_MANAGER', 'SUPERVISOR'],
  /** Checador: cualquier miembro activo puede marcar su entrada y salida. */
  'attendance:clock': [
    'ADMIN',
    'WAITER',
    'KITCHEN',
    'CASHIER',
    'INVENTORY_MANAGER',
    'SUPERVISOR',
  ],
  /** Ver turnos del equipo y reparto de propinas. */
  'attendance:read': ['ADMIN', 'CASHIER'],
  /** Corregir turnos (entrada/salida olvidada). */
  'attendance:manage': ['ADMIN'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function rolesHavePermission(
  roles: readonly Role[],
  permission: Permission,
): boolean {
  const allowed = PERMISSIONS[permission] as readonly Role[];
  return roles.some((role) => allowed.includes(role));
}

export function permissionsForRoles(roles: readonly Role[]): Permission[] {
  return (Object.keys(PERMISSIONS) as Permission[]).filter((permission) =>
    rolesHavePermission(roles, permission),
  );
}
