import {
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';

import { ImageServiceGuard } from './image-service.guard';

function context(headers: Record<string, string>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ get: (name: string) => headers[name] }),
    }),
  } as unknown as ExecutionContext;
}

const TOKEN = 'a'.repeat(32);

describe('ImageServiceGuard', () => {
  afterEach(() => {
    delete process.env.IMAGE_SERVICE_TOKEN;
  });

  it('responde 503 si el token no está configurado', () => {
    expect(() =>
      new ImageServiceGuard().canActivate(context({})),
    ).toThrow(ServiceUnavailableException);
  });

  it('rechaza un token inválido', () => {
    process.env.IMAGE_SERVICE_TOKEN = TOKEN;

    expect(() =>
      new ImageServiceGuard().canActivate(
        context({ authorization: 'Bearer token-equivocado' }),
      ),
    ).toThrow(UnauthorizedException);
  });

  it('acepta el bearer correcto', () => {
    process.env.IMAGE_SERVICE_TOKEN = TOKEN;

    expect(
      new ImageServiceGuard().canActivate(
        context({ authorization: `Bearer ${TOKEN}` }),
      ),
    ).toBe(true);
  });

  it('acepta x-service-token como alternativa', () => {
    process.env.IMAGE_SERVICE_TOKEN = TOKEN;

    expect(
      new ImageServiceGuard().canActivate(
        context({ 'x-service-token': TOKEN }),
      ),
    ).toBe(true);
  });
});
