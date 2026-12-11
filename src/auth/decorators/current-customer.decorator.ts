import { createParamDecorator, ExecutionContext } from '@nestjs/common';

import type { JwtCustomer } from '../customer.types';

/** Comensal autenticado por `CustomerGuard`. */
export const CurrentCustomer = createParamDecorator(
  (_data: unknown, context: ExecutionContext): JwtCustomer => {
    const request = context
      .switchToHttp()
      .getRequest<{ customer?: JwtCustomer; user?: JwtCustomer }>();
    return (request.customer ?? request.user) as JwtCustomer;
  },
);
