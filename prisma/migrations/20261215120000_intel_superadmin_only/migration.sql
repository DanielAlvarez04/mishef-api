-- Intel y sus subfunciones (incluido Catálogo IA) dejan de activarse por
-- onboarding o por el propio negocio. Solo el superadmin puede habilitarlas
-- por negocio; el negocio demo conserva todo activo.
UPDATE "Organization"
SET "featureOverrides" = "featureOverrides"
  - 'intel'
  - 'intel.notifications'
  - 'intel.anomalies'
  - 'catalog.ai'
WHERE "featureOverrides" ?| ARRAY[
  'intel',
  'intel.notifications',
  'intel.anomalies',
  'catalog.ai'
];

UPDATE "Organization"
SET "intelEnabled" = false
WHERE "slug" <> 'demo' AND "intelEnabled" = true;

UPDATE "Organization"
SET "intelEnabled" = true
WHERE "slug" = 'demo';
