import { Module } from '@nestjs/common';

import { PrismaModule } from '../prisma/prisma.module';
import { RolesGuard } from '../common/guards/roles.guard';
import { FeaturesController } from './features.controller';
import { FeaturesService } from './features.service';

@Module({
  imports: [PrismaModule],
  controllers: [FeaturesController],
  providers: [FeaturesService, RolesGuard],
  exports: [FeaturesService],
})
export class FeaturesModule {}
