import { Module } from '@nestjs/common';
import { CatalogModule } from '../catalog/catalog.module';
import { ImageJobsService } from './image-jobs.service';
import { R2TempCleanupService } from './r2-temp-cleanup.service';
import { UploadsController } from './uploads.controller';
import { UploadsService } from './uploads.service';

@Module({
  imports: [CatalogModule],
  controllers: [UploadsController],
  providers: [UploadsService, ImageJobsService, R2TempCleanupService],
  exports: [UploadsService],
})
export class UploadsModule {}
