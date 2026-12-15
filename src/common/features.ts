/**
 * Catálogo de funciones visibles/contratables por organización.
 *
 * Todos los negocios empiezan con los mismos defaults. Las excepciones se
 * guardan por organización en `Organization.featureOverrides`.
 *
 * Los defaults de páginas que ya existen en producción son `true`; las
 * funciones que todavía no se promueven a `master` quedan en `false` hasta
 * que su código y sus endpoints estén disponibles.
 */
export type FeatureGroup = "service" | "application" | "settings";

export interface FeatureDefinition {
  key: string;
  label: string;
  description?: string;
  group: FeatureGroup;
  /** Ruta de la página principal; se usa para bloquear accesos directos. */
  path?: string;
  default: boolean;
}

export const FEATURE_CATALOG: FeatureDefinition[] = [
  {
    key: "dashboard",
    label: "Dashboard",
    group: "service",
    path: "/dashboard",
    default: true,
  },
  {
    key: "menus",
    label: "Menús",
    group: "service",
    path: "/menus",
    default: true,
  },
  {
    key: "menu.digital",
    label: "Menú digital",
    description: "Carta pública, QR general y QR por mesa.",
    group: "service",
    path: "/settings/menu-digital",
    default: true,
  },
  {
    key: "pos",
    label: "Punto de venta",
    group: "service",
    path: "/pos",
    default: true,
  },
  {
    key: "pos.payments",
    label: "Cobros del POS",
    description: "Botón para cobrar cuentas y registrar pagos.",
    group: "service",
    default: true,
  },
  {
    key: "kitchen",
    label: "Cocina",
    group: "service",
    path: "/kitchen",
    default: true,
  },
  {
    key: "catalog",
    label: "Catálogo",
    group: "application",
    path: "/catalog",
    default: true,
  },
  {
    key: "catalog.ai",
    label: "Catálogo IA",
    group: "application",
    path: "/catalog/ai",
    default: false,
  },
  {
    key: "inventory",
    label: "Inventario",
    group: "application",
    path: "/inventory",
    default: true,
  },
  {
    key: "reports",
    label: "Reportes",
    group: "application",
    path: "/reports",
    default: true,
  },
  {
    key: "finance",
    label: "Finanzas",
    group: "application",
    path: "/finance",
    default: true,
  },
  {
    key: "attendance",
    label: "Asistencia",
    group: "application",
    path: "/attendance",
    default: true,
  },
  {
    key: "waste",
    label: "Merma",
    group: "application",
    path: "/waste",
    default: true,
  },
  {
    key: "purchases",
    label: "Compras",
    group: "application",
    path: "/purchases",
    default: false,
  },
  {
    key: "suppliers",
    label: "Proveedores",
    group: "application",
    path: "/suppliers",
    default: true,
  },
  {
    key: "intel",
    label: "Intel",
    group: "application",
    path: "/intel",
    default: false,
  },
  {
    key: "intel.notifications",
    label: "Bandeja Intel",
    group: "application",
    path: "/intel/notifications",
    default: false,
  },
  {
    key: "intel.anomalies",
    label: "Anomalías Intel",
    group: "application",
    path: "/intel/anomalies",
    default: false,
  },
  {
    key: "settings",
    label: "Configuración",
    group: "settings",
    path: "/settings",
    default: true,
  },
  {
    key: "customers",
    label: "Clientes",
    description: "Cuentas de comensales, registro público e historial.",
    group: "application",
    path: "/customers",
    default: false,
  },
  {
    key: "loyalty",
    label: "Fidelización",
    description: "Cashback, tarjeta digital y canje.",
    group: "application",
    path: "/loyalty",
    default: false,
  },
  {
    key: "users",
    label: "Usuarios",
    group: "settings",
    path: "/users",
    default: true,
  },
];

export const DEFAULT_FEATURES: Record<string, boolean> = Object.fromEntries(
  FEATURE_CATALOG.map((feature) => [feature.key, feature.default]),
);

export const ALL_FEATURES: Record<string, boolean> = Object.fromEntries(
  FEATURE_CATALOG.map((feature) => [feature.key, true]),
);

export const FEATURE_KEYS = new Set(FEATURE_CATALOG.map((feature) => feature.key));

/**
 * Funciones que no se exponen como módulos activables/desactivables por el
 * negocio: apagarlas dejaría sin acceso al panel, a Configuración o a la
 * gestión de usuarios.
 */
export const PROTECTED_FEATURE_KEYS: ReadonlySet<string> = new Set([
  'dashboard',
  'settings',
  'users',
]);

/**
 * Funciones de Intel y sus subfunciones. Solo el superadmin puede activarlas
 * por negocio; los negocios no las ven como módulos configurables y el
 * onboarding nunca las enciende.
 */
export const SUPERADMIN_ONLY_FEATURE_KEYS: ReadonlySet<string> = new Set([
  'intel',
  'intel.notifications',
  'intel.anomalies',
  'catalog.ai',
]);

/** Módulos que el negocio puede activar o desactivar después del onboarding. */
export const MODULE_FEATURE_KEYS: readonly string[] = FEATURE_CATALOG
  .map((feature) => feature.key)
  .filter(
    (key) =>
      !PROTECTED_FEATURE_KEYS.has(key) &&
      !SUPERADMIN_ONLY_FEATURE_KEYS.has(key),
  );

export const MODULE_FEATURE_KEY_SET = new Set(MODULE_FEATURE_KEYS);

/**
 * Funciones que activa cada objetivo del onboarding.
 *
 * Los objetivos son la respuesta a «¿Qué uso le darás a la app?». Las claves
 * que no existen en el catálogo se ignoran. Los overrides explícitos del
 * superadmin (`featureOverrides`) tienen prioridad sobre esto.
 */
export const GOAL_FEATURES: Record<string, readonly string[]> = {
  'control de inventario': ['inventory', 'waste'],
  'cálculo de costos y rentabilidad': ['finance'],
  'compras y proveedores': ['suppliers', 'purchases'],
  'control de ventas y caja': ['pos', 'pos.payments', 'reports'],
  'control de gastos': ['finance'],
  'administración de recetas y producción': ['catalog', 'inventory'],
  'reducción de mermas y desperdicios': ['waste'],
  'administración de sucursales': [],
  'organización del personal': ['attendance'],
  'reportes y análisis del negocio': ['reports'],
  otro: [],
};

/** Funciones cuyo estado controlan los objetivos del onboarding. */
export const GOAL_MANAGED_FEATURE_KEYS: readonly string[] = [
  ...new Set(Object.values(GOAL_FEATURES).flat()),
].filter((key) => FEATURE_KEYS.has(key));

/** Funciones adicionales que activan los objetivos seleccionados. */
export function featuresForGoals(
  goals: readonly string[] | null | undefined,
): Record<string, boolean> {
  const result: Record<string, boolean> = {};

  for (const raw of goals ?? []) {
    const goal = raw.trim().toLocaleLowerCase('es');
    for (const feature of GOAL_FEATURES[goal] ?? []) {
      if (FEATURE_KEYS.has(feature)) result[feature] = true;
    }
  }

  return result;
}

/** Si el padre está apagado, la función hija también. */
export const FEATURE_PARENTS: Record<string, string> = {
  'pos.payments': 'pos',
  'catalog.ai': 'catalog',
  'intel.notifications': 'intel',
  'intel.anomalies': 'intel',
  loyalty: 'customers',
};

export function isFeatureEnabled(
  features: Record<string, boolean>,
  key: string,
): boolean {
  if (features[key] === false) return false;

  const parent = FEATURE_PARENTS[key];
  return parent ? isFeatureEnabled(features, parent) : true;
}

/** Ruta pública → función, eligiendo el prefijo más específico. */
export function featureForPath(path: string): string | null {
  const normalized = path.split("?")[0].replace(/\/+$/, "") || "/";
  const match = [...FEATURE_CATALOG]
    .filter((feature) => feature.path)
    .sort((left, right) => (right.path?.length ?? 0) - (left.path?.length ?? 0))
    .find(
      (feature) =>
        normalized === feature.path ||
        normalized.startsWith(`${feature.path}/`),
    );

  return match?.key ?? null;
}

/**
 * Rutas de la API que pertenecen a una sola función.
 *
 * No se incluyen `/catalog`, `/inventory`, `/cash`, `/orders`, `/analytics` ni
 * `/branches`: los comparten POS, cocina, reportes y configuración, y apagarlos
 * desde la matriz rompería esas pantallas. Esas funciones se ocultan en la UI y
 * sus acciones siguen protegidas por roles/permisos. Los cobros del POS se
 * declaran aparte con `@RequireFeature('pos.payments')` porque viven en
 * `/orders/:id/payments`.
 */
const API_FEATURE_PATHS: Array<[string, string]> = [
  ["/reports", "reports"],
  ["/finance", "finance"],
  ["/purchases", "purchases"],
  ["/suppliers", "suppliers"],
  ["/intel", "intel"],
  ["/attendance", "attendance"],
  ["/waste", "waste"],
  ["/kitchen", "kitchen"],
  ["/users", "users"],
  ["/customers", "customers"],
  ["/loyalty", "loyalty"],
  ["/dashboard", "dashboard"],
];

/** Ruta de la API (sin `/v1`) → función que la protege. */
export function featureForApiPath(path: string): string | null {
  const normalized = path.split("?")[0].replace(/\/+$/, "") || "/";

  return (
    API_FEATURE_PATHS.find(
      ([prefix]) =>
        normalized === prefix || normalized.startsWith(`${prefix}/`),
    )?.[1] ?? null
  );
}

/** Normaliza los overrides guardados, descartando claves/valores inválidos. */
export function normalizeFeatureOverrides(
  input: unknown,
): Record<string, boolean> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};

  const result: Record<string, boolean> = {};

  for (const [key, value] of Object.entries(
    input as Record<string, unknown>,
  )) {
    if (FEATURE_KEYS.has(key) && typeof value === "boolean") {
      result[key] = value;
    }
  }

  return result;
}

/**
 * Calcula los overrides que deben quedar tras hacer el onboarding.
 *
 * Cada ejecución del onboarding vuelve a aplicar las opciones elegidas:
 * - Los módulos ligados a algún objetivo quedan activos solo si el objetivo
 *   correspondiente está seleccionado (los no seleccionados se desactivan
 *   aunque estuvieran activos por default o por una edición manual previa).
 * - Si no se eligió ningún objetivo que mapee módulos (p. ej. se omitió el
 *   paso o solo se marcó «otro»), esos módulos vuelven a su default.
 * - Los overrides de funciones ajenas a los objetivos se conservan.
 */
export function onboardingModuleOverrides(
  goals: readonly string[] | null | undefined,
  existingOverrides: unknown,
): Record<string, boolean> {
  const next = { ...normalizeFeatureOverrides(existingOverrides) };
  const goalFeatures = featuresForGoals(goals);
  const hasModuleGoals = Object.keys(goalFeatures).length > 0;

  for (const key of GOAL_MANAGED_FEATURE_KEYS) {
    const defaultValue = DEFAULT_FEATURES[key] ?? false;
    const enabled = hasModuleGoals ? goalFeatures[key] === true : defaultValue;

    if (enabled === defaultValue) {
      delete next[key];
    } else {
      next[key] = enabled;
    }
  }

  return next;
}
