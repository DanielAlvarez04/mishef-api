import { IsBoolean, IsIn, IsString } from 'class-validator';

import { MODULE_FEATURE_KEYS } from '../../common/features';

export class SetModuleDto {
  @IsString()
  @IsIn(MODULE_FEATURE_KEYS)
  key!: string;

  @IsBoolean()
  enabled!: boolean;
}
