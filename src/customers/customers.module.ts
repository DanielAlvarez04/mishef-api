import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';

import { CustomerJwtStrategy } from '../auth/strategies/customer-jwt.strategy';
import { CustomerGuard } from '../auth/guards/customer.guard';
import { FeaturesModule } from '../features/features.module';
import { PrismaModule } from '../prisma/prisma.module';
import { CustomerAuthController } from './customer-auth.controller';
import { CustomerAuthService } from './customer-auth.service';
import { CustomersController } from './customers.controller';
import { CustomersService } from './customers.service';

@Module({
  imports: [
    PrismaModule,
    FeaturesModule,
    PassportModule,
    JwtModule.register({}),
  ],
  controllers: [CustomerAuthController, CustomersController],
  providers: [
    CustomerAuthService,
    CustomersService,
    CustomerJwtStrategy,
    CustomerGuard,
  ],
  exports: [CustomerAuthService, CustomersService],
})
export class CustomersModule {}
