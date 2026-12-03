import { Module } from '@nestjs/common';

import { ImageServiceController } from './image-service.controller';
import { ImageServiceService } from './image-service.service';

@Module({
  controllers: [ImageServiceController],
  providers: [ImageServiceService],
})
export class ImageServiceModule {}
