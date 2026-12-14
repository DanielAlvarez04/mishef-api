import { Global, Module } from '@nestjs/common';

import { PublicMenuEventsService } from './public-events.service';

@Global()
@Module({
  providers: [PublicMenuEventsService],
  exports: [PublicMenuEventsService],
})
export class PublicEventsModule {}
