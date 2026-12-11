/**
 * Validación de variables de entorno al arranque (plan.md §12).
 * Falla rápido si falta algo imprescindible; en producción exige secretos fuertes.
 */
const REQUIRED = [
  'DATABASE_URL',
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
] as const;
const INSECURE_SECRETS = new Set([
  'cambiar-en-produccion',
  'default-secret',
  'secret',
  'changeme',
]);

export function validateEnv(
  config: Record<string, unknown>,
): Record<string, unknown> {
  for (const key of REQUIRED) {
    const value = config[key];
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`Falta la variable de entorno obligatoria ${key}`);
    }
  }

  const isProduction = config.NODE_ENV === 'production';

  // Secreto de las sesiones de comensal. Es opcional: si no existe, el
  // CustomerJwtStrategy usa JWT_ACCESS_SECRET y valida además `typ: customer`.
  // En producción conviene un secreto distinto.
  if (
    config.JWT_CUSTOMER_SECRET !== undefined &&
    (typeof config.JWT_CUSTOMER_SECRET !== 'string' ||
      config.JWT_CUSTOMER_SECRET.trim().length === 0)
  ) {
    throw new Error('JWT_CUSTOMER_SECRET no puede estar vacío');
  }

  if (
    isProduction &&
    config.JWT_CUSTOMER_SECRET &&
    String(config.JWT_CUSTOMER_SECRET).length < 32
  ) {
    throw new Error(
      'JWT_CUSTOMER_SECRET debe tener al menos 32 caracteres en producción',
    );
  }

  const hasGoogleId = Boolean(config.GOOGLE_CLIENT_ID);
  const hasGoogleSecret = Boolean(config.GOOGLE_CLIENT_SECRET);

  if (hasGoogleId !== hasGoogleSecret) {
    throw new Error(
      'GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET deben configurarse juntas (o ninguna)',
    );
  }

  // Mercado Pago es opcional: la app de marketplace se considera configurada
  // cuando están sus tres datos de OAuth. La clave de cifrado puede existir
  // aunque la app todavía no tenga credenciales productivas.
  const mercadoPagoOAuthKeys = [
    'MP_CLIENT_ID',
    'MP_CLIENT_SECRET',
    'MP_REDIRECT_URI',
  ] as const;

  const hasMercadoPago = mercadoPagoOAuthKeys.some((key) => Boolean(config[key]));

  if (hasMercadoPago) {
    for (const key of [
      ...mercadoPagoOAuthKeys,
      'MP_WEBHOOK_SECRET',
      'MP_TOKEN_ENCRYPTION_KEY',
    ] as const) {
      const value = config[key];

      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(
          `Falta la variable de entorno ${key} para la integración con Mercado Pago`,
        );
      }
    }
  }

  if (config.MP_TOKEN_ENCRYPTION_KEY) {
    const encryptionKey = Buffer.from(
      String(config.MP_TOKEN_ENCRYPTION_KEY),
      'base64',
    );

    if (encryptionKey.length !== 32) {
      throw new Error(
        'MP_TOKEN_ENCRYPTION_KEY debe ser una clave base64 de 32 bytes (AES-256)',
      );
    }
  }

  // Servicio interno de imágenes (Museum of Moments). Es opcional: si no está
  // configurado, la ruta responde 503 en vez de quedar abierta. Cuando existe,
  // se exige un token largo para que no se pueda adivinar.
  if (config.IMAGE_SERVICE_TOKEN) {
    const token = String(config.IMAGE_SERVICE_TOKEN).trim();

    if (token.length < 32) {
      throw new Error(
        'IMAGE_SERVICE_TOKEN debe tener al menos 32 caracteres',
      );
    }
  }

  // Web Push es opcional. Si se configura una llave, deben estar las dos.
  const hasVapidPublic = Boolean(config.VAPID_PUBLIC_KEY);
  const hasVapidPrivate = Boolean(config.VAPID_PRIVATE_KEY);

  if (hasVapidPublic !== hasVapidPrivate) {
    throw new Error(
      'VAPID_PUBLIC_KEY y VAPID_PRIVATE_KEY deben configurarse juntas (o ninguna)',
    );
  }

  // Intel es opcional. Si se declara una clave o un modelo, la configuración
  // debe ser coherente.
  const hasIntelKey = Boolean(config.INTEL_API_KEY || config.INTEL_API_KEY_ENV);
  const hasIntelModel = Boolean(config.INTEL_MODEL);
  const hasIntelFallbackKey = Boolean(
    config.INTEL_FALLBACK_API_KEY || config.INTEL_FALLBACK_API_KEY_ENV,
  );
  const hasIntelFallbackModel = Boolean(config.INTEL_FALLBACK_MODEL);

  if (hasIntelKey && !hasIntelModel) {
    throw new Error(
      'INTEL_MODEL es obligatoria cuando hay una clave de Intel configurada',
    );
  }

  if (hasIntelFallbackKey && !hasIntelFallbackModel) {
    throw new Error(
      'INTEL_FALLBACK_MODEL es obligatoria cuando hay una clave de respaldo',
    );
  }

  for (const [name, value] of [
    ['INTEL_BASE_URL', config.INTEL_BASE_URL],
    ['INTEL_FALLBACK_BASE_URL', config.INTEL_FALLBACK_BASE_URL],
  ] as const) {
    if (!value) continue;

    try {
      new URL(String(value));
    } catch {
      throw new Error(`${name} debe ser una URL válida`);
    }
  }

  if (
    config.INTEL_MONTHLY_TOKEN_LIMIT !== undefined &&
    config.INTEL_MONTHLY_TOKEN_LIMIT !== ''
  ) {
    const limit = Number(config.INTEL_MONTHLY_TOKEN_LIMIT);

    if (!Number.isFinite(limit) || limit <= 0) {
      throw new Error(
        'INTEL_MONTHLY_TOKEN_LIMIT debe ser un número positivo',
      );
    }
  }

  if (isProduction) {
    for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'] as const) {
      const value = String(config[key]);

      if (INSECURE_SECRETS.has(value) || value.length < 32) {
        throw new Error(
          `La variable ${key} debe ser un secreto de al menos 32 caracteres en producción`,
        );
      }
    }

    if (!config.RESEND_API_KEY) {
      throw new Error(
        'RESEND_API_KEY es obligatoria en producción para verificación, recuperación y 2FA',
      );
    }

    if (!config.WEB_ORIGIN) {
      throw new Error('WEB_ORIGIN es obligatoria en producción');
    }

    // Swagger solo debe quedar expuesto detrás de basic auth. Se exige en
    // producción para que un despliegue sin credenciales falle al arrancar en
    // lugar de publicar `/docs` abierto.
    for (const key of ['SWAGGER_USER', 'SWAGGER_PASSWORD'] as const) {
      const value = config[key];

      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(
          `${key} es obligatoria en producción para proteger /docs`,
        );
      }
    }
  }

  return config;
}
