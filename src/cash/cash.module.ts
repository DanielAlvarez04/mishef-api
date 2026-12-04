import { Module } from '@nestjs/common';

import { MercadoPagoModule } from '../mercadopago/mercadopago.module';
import { CashController } from './cash.controller';
import { CashService } from './cash.service';

@Module({
  imports: [MercadoPagoModule],
  controllers: [CashController],
  providers: [CashService],
  exports: [CashService],
})
export class CashModule {}
