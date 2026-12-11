import { Module } from '@nestjs/common';

import { OptionalCustomerGuard } from '../auth/guards/optional-customer.guard';
import { MercadoPagoModule } from '../mercadopago/mercadopago.module';
import { OrdersModule } from '../orders/orders.module';
import { PrismaModule } from '../prisma/prisma.module';
import { TicketSequenceModule } from '../tickets/ticket-sequence.module';
import { PublicMenuController } from './public-menu.controller';
import { PublicMenuService } from './public-menu.service';
import { PublicOrderController } from './public-order.controller';
import { PublicOrderService } from './public-order.service';

@Module({
  imports: [
    PrismaModule,
    OrdersModule,
    TicketSequenceModule,
    MercadoPagoModule,
  ],
  controllers: [PublicMenuController, PublicOrderController],
  providers: [PublicMenuService, PublicOrderService, OptionalCustomerGuard],
  exports: [PublicMenuService, PublicOrderService],
})
export class PublicModule {}
