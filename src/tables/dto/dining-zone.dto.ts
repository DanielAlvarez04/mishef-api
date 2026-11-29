import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { SALON_CANVAS } from './dining-table.dto';

export class CreateDiningZoneDto {
  /** Nombre visible de la zona: «Salón», «Terraza», «Barra». */
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  name!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(999)
  sortOrder?: number;
}

export class UpdateDiningZoneDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  name?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(999)
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class ReorderDiningZonesDto {
  /** Ids de todas las zonas en el orden deseado. */
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  ids!: string[];
}

export class DiningLayoutItemDto {
  @IsString()
  id!: string;

  @IsInt()
  @Min(0)
  @Max(SALON_CANVAS.width)
  posX!: number;

  @IsInt()
  @Min(0)
  @Max(SALON_CANVAS.height)
  posY!: number;
}

export class UpdateDiningLayoutDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => DiningLayoutItemDto)
  tables!: DiningLayoutItemDto[];
}
