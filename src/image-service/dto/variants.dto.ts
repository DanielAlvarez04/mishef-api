import { IsIn, IsOptional } from 'class-validator';

import {
  IMAGE_SERVICE_PROFILE,
  type ImageServiceProfile,
} from '../image-service.service';

/** Campos de texto que acompañan al archivo en el multipart. */
export class VariantsDto {
  @IsOptional()
  @IsIn([IMAGE_SERVICE_PROFILE], {
    message: `El perfil debe ser ${IMAGE_SERVICE_PROFILE}`,
  })
  profile?: ImageServiceProfile;
}
