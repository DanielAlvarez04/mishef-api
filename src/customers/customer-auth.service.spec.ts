import { BadRequestException } from '@nestjs/common';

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
