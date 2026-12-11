/**
 * Anonimiza comensales inactivos según la política de retención.
 *
 * Uso:
 *   node scripts/anonymize-customers.mjs --dry-run
 *   node scripts/anonymize-customers.mjs                 (730 días)
 *   node scripts/anonymize-customers.mjs --days=365
 *   node scripts/anonymize-customers.mjs --org=demo --dry-run
 *
 * Requisitos:
 *   - `DATABASE_URL` en `api/.env`.
 *   - Ejecutar desde `api/`.
 *
 * No borra pedidos: conserva la fila `Customer` y sus snapshots por
 * obligaciones fiscales. Si el cliente tiene cashback distinto de cero se
 * omite y se reporta para resolverlo antes.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { hash } from 'argon2';
import { randomUUID } from 'node:crypto';

if (!process.env.DATABASE_URL) {
  console.error('Falta DATABASE_URL en api/.env');
  process.exit(1);
}

const args = process.argv.slice(2);

function flag(name) {
  return args.includes(`--${name}`);
}

function value(name, fallback) {
  const entry = args.find((arg) => arg.startsWith(`--${name}=`));
  return entry ? entry.slice(name.length + 3) : fallback;
}

const days = Number(value('days', '730'));
const orgSlug = value('org', '').trim().toLowerCase();
const dryRun = flag('dry-run');

if (!Number.isInteger(days) || days <= 0) {
  console.error('--days debe ser un entero mayor a cero.');
  process.exit(1);
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

const cutoff = new Date(Date.now() - days * 86_400_000);

function lastActivity(customer) {
  const dates = [
    customer.createdAt,
    customer.lastLoginAt,
    customer.orders[0]?.createdAt,
  ].filter(Boolean);

  return new Date(Math.max(...dates.map((date) => date.getTime())));
}

async function anonymize(customer) {
  const now = new Date();
  const anonymizedEmail = `anonimizado+${customer.id}@privacidad.invalid`;
  const passwordHash = await hash(randomUUID());

  await prisma.$transaction(async (tx) => {
    await tx.customerSession.updateMany({
      where: { customerId: customer.id, revokedAt: null },
      data: { revokedAt: now, revokedReason: 'ANONYMIZED' },
    });

    await tx.customerToken.deleteMany({ where: { customerId: customer.id } });

    const loyalty = await tx.loyaltyAccount.findUnique({
      where: { customerId: customer.id },
      select: { balanceCents: true },
    });

    if ((loyalty?.balanceCents ?? 0) !== 0) {
      throw new Error('cashback distinto de cero');
    }

    await tx.loyaltyCard.deleteMany({ where: { customerId: customer.id } });
    await tx.loyaltyAccount.deleteMany({ where: { customerId: customer.id } });

    await tx.customer.update({
      where: { id: customer.id },
      data: {
        email: anonymizedEmail,
        name: 'Cliente anonimizado',
        phone: null,
        birthday: null,
        passwordHash,
        status: 'BLOCKED',
        emailVerified: false,
        marketingOptIn: false,
        lastLoginAt: null,
        anonymizedAt: now,
      },
    });

    await tx.auditLog.create({
      data: {
        organizationId: customer.organizationId,
        action: 'ANONYMIZE_RETENTION',
        entity: 'Customer',
        entityId: customer.id,
        oldValues: { status: customer.status, days },
        newValues: { anonymizedAt: now.toISOString() },
      },
    });
  });
}

try {
  const organization = orgSlug
    ? await prisma.organization.findUnique({
        where: { slug: orgSlug },
        select: { id: true, name: true },
      })
    : null;

  if (orgSlug && !organization) {
    console.error(`No existe el negocio con slug "${orgSlug}".`);
    process.exit(1);
  }

  const customers = await prisma.customer.findMany({
    where: {
      anonymizedAt: null,
      ...(organization ? { organizationId: organization.id } : {}),
    },
    select: {
      id: true,
      organizationId: true,
      status: true,
      createdAt: true,
      lastLoginAt: true,
      loyaltyAccount: { select: { balanceCents: true } },
      orders: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { createdAt: true },
      },
      organization: { select: { slug: true, name: true } },
    },
  });

  const candidates = customers.filter(
    (customer) => lastActivity(customer) < cutoff,
  );
  const withBalance = candidates.filter(
    (customer) => (customer.loyaltyAccount?.balanceCents ?? 0) !== 0,
  );
  const eligible = candidates.filter(
    (customer) => (customer.loyaltyAccount?.balanceCents ?? 0) === 0,
  );

  console.log(
    `Corte: ${cutoff.toISOString()} (${days} días de inactividad)${
      organization ? ` · negocio: ${organization.name}` : ''
    }`,
  );
  console.log(
    `Revisados: ${customers.length} · candidatos: ${candidates.length} · a anonimizar: ${eligible.length} · con cashback (omitidos): ${withBalance.length}`,
  );

  for (const customer of eligible) {
    console.log(
      `- ${customer.organization.slug} · ${customer.id} · última actividad ${lastActivity(customer).toISOString()}`,
    );
  }

  for (const customer of withBalance) {
    console.warn(
      `! ${customer.organization.slug} · ${customer.id} · cashback ${(customer.loyaltyAccount?.balanceCents ?? 0) / 100} · omitido`,
    );
  }

  if (dryRun) {
    console.log('Dry-run: no se modificó ningún cliente.');
  } else {
    let anonymized = 0;

    for (const customer of eligible) {
      try {
        await anonymize(customer);
        anonymized += 1;
      } catch (error) {
        console.warn(
          `! ${customer.organization.slug} · ${customer.id} · no se pudo anonimizar: ${error.message}`,
        );
      }
    }

    console.log(`Anonimizados: ${anonymized}`);
  }
} catch (error) {
  console.error('No se pudo completar la anonimización:', error);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
