import { BadRequestException, ForbiddenException } from '@nestjs/common';

import { CustomerAuthService } from './customer-auth.service';

describe('CustomerAuthService.register · consentimiento', () => {
  it('exige aceptar el aviso antes de tocar la base o el negocio', async () => {
    const prisma = { customer: { create: jest.fn() } } as never;
    const service = new CustomerAuthService(
      prisma,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(
      service.register({
        email: 'comensal@example.com',
        password: 'secreto123',
        name: 'Comensal',
        acceptPrivacy: false,
        consentVersion: '2026-12',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('CustomerAuthService.loginWithGoogle', () => {
  const organization = {
    id: 'org-1',
    name: 'Eggsy',
    slug: 'eggsy',
    domain: null,
    domainVerifiedAt: null,
    brandColor: null,
    logoUrl: null,
    currency: 'MXN',
    isActive: true,
  };

  const profile = {
    sub: 'google-sub',
    email: 'Cliente@Gmail.com',
    emailVerified: true,
    name: 'Cliente',
  };

  function setup(options: { existing?: unknown } = {}) {
    const prisma = {
      organization: {
        findUnique: jest.fn().mockResolvedValue(organization),
      },
      customer: {
        findUnique: jest.fn().mockResolvedValue(options.existing ?? null),
        create: jest.fn().mockResolvedValue({
          id: 'customer-1',
          organizationId: 'org-1',
          email: 'cliente@gmail.com',
          name: 'Cliente',
          phone: null,
          birthday: null,
          emailVerified: true,
          marketingOptIn: false,
          status: 'ACTIVE',
          createdAt: new Date(),
          lastLoginAt: null,
        }),
        update: jest.fn().mockResolvedValue({
          id: 'customer-1',
          organizationId: 'org-1',
          email: 'cliente@gmail.com',
          name: 'Cliente',
          phone: null,
          birthday: null,
          emailVerified: true,
          marketingOptIn: false,
          status: 'ACTIVE',
          createdAt: new Date(),
          lastLoginAt: new Date(),
        }),
      },
      loyaltyAccount: { upsert: jest.fn().mockResolvedValue({}) },
      customerSession: { create: jest.fn().mockResolvedValue({}) },
    };
    const jwt = {
      signAsync: jest
        .fn()
        .mockResolvedValueOnce('refresh-token')
        .mockResolvedValueOnce('access-token'),
    };
    const config = {
      get: jest.fn().mockReturnValue('test-secret'),
    };
    const service = new CustomerAuthService(
      prisma as never,
      jwt as never,
      config as never,
      {} as never,
      {} as never,
    );

    return { service, prisma, jwt };
  }

  it('crea una cuenta de comensal con el correo verificado por Google', async () => {
    const { service, prisma } = setup();

    const result = await service.loginWithGoogle(profile, { slug: 'eggsy' });

    expect(prisma.customer.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'org-1',
        email: 'cliente@gmail.com',
        name: 'Cliente',
        emailVerified: true,
        consentVersion: 'google-oauth',
      }),
      select: expect.any(Object),
    });
    expect(prisma.loyaltyAccount.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.customerSession.create).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      created: true,
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
    });
  });

  it('reutiliza la cuenta existente y verifica el correo si faltaba', async () => {
    const existing = {
      id: 'customer-1',
      organizationId: 'org-1',
      email: 'cliente@gmail.com',
      name: 'Cliente',
      phone: null,
      birthday: null,
      emailVerified: false,
      marketingOptIn: false,
      status: 'ACTIVE',
      createdAt: new Date(),
      lastLoginAt: null,
    };
    const { service, prisma } = setup({ existing });

    const result = await service.loginWithGoogle(profile, { slug: 'eggsy' });

    expect(prisma.customer.create).not.toHaveBeenCalled();
    expect(prisma.customer.update).toHaveBeenCalledWith({
      where: { id: 'customer-1' },
      data: expect.objectContaining({ emailVerified: true }),
      select: expect.any(Object),
    });
    expect(result.created).toBe(false);
  });

  it('rechaza una cuenta de comensal bloqueada', async () => {
    const { service } = setup({
      existing: { id: 'customer-1', status: 'BLOCKED' },
    });

    await expect(
      service.loginWithGoogle(profile, { slug: 'eggsy' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rechaza un correo de Google sin verificar', async () => {
    const { service, prisma } = setup();

    await expect(
      service.loginWithGoogle(
        { ...profile, emailVerified: false },
        { slug: 'eggsy' },
      ),
    ).rejects.toMatchObject({ status: 401 });
    expect(prisma.customer.create).not.toHaveBeenCalled();
  });
});
