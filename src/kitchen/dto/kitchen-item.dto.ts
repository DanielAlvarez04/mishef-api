import {
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { KitchenItemStatus } from '@prisma/client';

/** Cambio de estado de un artículo desde la cocina. */
export class TransitionKitchenItemDto {
  @IsEnum(KitchenItemStatus)
  status!: KitchenItemStatus;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  reason?: string;
}

/** Libera un artículo retenido para entregarlo antes. */
export class ReleaseKitchenItemDto {
  @IsOptional()
  @IsString()
  @MaxLength(240)
  reason?: string;
}
