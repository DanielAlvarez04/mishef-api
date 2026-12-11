import { Module } from '@nestjs/common';

import { PrismaModule } from '../prisma/prisma.module';
import { DigitalMenuController } from './digital-menu.controller';
import { DigitalMenuService } from './digital-menu.service';

@Module({
  imports: [PrismaModule],
  controllers: [DigitalMenuController],
  providers: [DigitalMenuService],
  exports: [DigitalMenuService],
})
export class DigitalMenuModule {}
