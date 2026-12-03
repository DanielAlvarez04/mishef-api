import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBody,
  ApiConsumes,
  ApiHeader,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';

import { VariantsDto } from './dto/variants.dto';
import { ImageServiceGuard } from './image-service.guard';
import {
  IMAGE_SERVICE_PROFILE,
  ImageServiceService,
} from './image-service.service';

/** Tope de multer; el servicio vuelve a comprobarlo con el tamaño real. */
const MULTER_MAX_BYTES = 50 * 1024 * 1024;

/** Subconjunto de `Express.Multer.File` que usa el servicio. */
interface UploadedImage {
  buffer: Buffer;
  size: number;
  mimetype: string;
  originalname: string;
}

/**
 * Endpoint interno para que otras aplicaciones del mismo dueño generen
 * variantes optimizadas con el `sharp` del VPS.
 *
 * No usa JWT ni organización: se autentica con un token de servicio y no toca
 * la base de datos ni R2. `@SkipThrottle` evita el límite global por IP, que no
 * sirve para llamadas server-to-server (las IPs de salida de Cloudflare
 * cambian); la protección real es el token y la cola del servicio.
 */
@ApiTags('service')
@ApiHeader({
  name: 'Authorization',
  description: 'Bearer <IMAGE_SERVICE_TOKEN>',
  required: true,
})
@Controller('service/images')
@UseGuards(ImageServiceGuard)
@SkipThrottle()
export class ImageServiceController {
  constructor(private readonly images: ImageServiceService) {}

  @ApiOperation({
    summary: 'Genera las variantes optimizadas de una imagen (servicio interno)',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: { type: 'string', format: 'binary' },
        profile: {
          type: 'string',
          enum: [IMAGE_SERVICE_PROFILE],
          default: IMAGE_SERVICE_PROFILE,
        },
      },
    },
  })
  @Post('variants')
  @HttpCode(200)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MULTER_MAX_BYTES, files: 1 },
    }),
  )
  variants(
    @UploadedFile() file: UploadedImage | undefined,
    @Body() dto: VariantsDto,
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Falta el archivo de imagen');
    }

    return this.images.render(file, dto.profile ?? IMAGE_SERVICE_PROFILE);
  }
}
