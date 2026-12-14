import { Module } from '@nestjs/common';
import { AnalyticsModule } from '../analytics/analytics.module';
import { TicketSequenceModule } from '../tickets/ticket-sequence.module';
import { KitchenService } from '../kitchen/kitchen.service';
import { KitchenConfigController } from '../kitchen/kitchen-config.controller';
import { KitchenConfigService } from '../kitchen/kitchen-config.service';
import { KitchenTicketsController } from '../kitchen/kitchen-tickets.controller';
import { KitchenTicketingService } from '../kitchen/kitchen-ticketing.service';
import { OrdersController } from './orders.controller';
import { OrderSplitsController } from './order-splits.controller';
import { OrderGroupsController } from './order-groups.controller';
import { OrderGroupSplitsController } from './order-group-splits.controller';
import { KitchenController } from './kitchen.controller';
import { OrdersService } from './orders.service';
import { OrderSplitsService } from './order-splits.service';
import { OrderGroupsService } from './order-groups.service';
import { OrderGroupSplitsService } from './order-group-splits.service';
import { OrdersEventsService } from './orders.events';
import { PendingOrdersService } from './pending-orders.service';

@Module({
  imports: [AnalyticsModule, TicketSequenceModule],
  controllers: [
    OrdersController,
    OrderSplitsController,
    OrderGroupsController,
    OrderGroupSplitsController,
    KitchenController,
    KitchenConfigController,
    KitchenTicketsController,
  ],
  providers: [
    OrdersService,
    OrderSplitsService,
    OrderGroupsService,
    OrderGroupSplitsService,
    OrdersEventsService,
    PendingOrdersService,
    KitchenService,
    KitchenConfigService,
    KitchenTicketingService,
  ],
  exports: [
    OrdersService,
    OrdersEventsService,
    PendingOrdersService,
    KitchenService,
    KitchenTicketingService,
    OrderSplitsService,
    OrderGroupsService,
    OrderGroupSplitsService,
  ],
})
export class OrdersModule {}
