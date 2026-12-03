import { TableReservationStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import {
  SALON_DEFAULT_CANVAS,
  SALON_MAX_CANVAS,
  SALON_MIN_CANVAS,
} from './dining-table.dto';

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

  @IsOptional()
  @IsInt()
  @Min(SALON_MIN_CANVAS.width)
  @Max(SALON_MAX_CANVAS.width)
  canvasWidth?: number;

  @IsOptional()
  @IsInt()
  @Min(SALON_MIN_CANVAS.height)
  @Max(SALON_MAX_CANVAS.height)
  canvasHeight?: number;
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
  @IsInt()
  @Min(SALON_MIN_CANVAS.width)
  @Max(SALON_MAX_CANVAS.width)
  canvasWidth?: number;

  @IsOptional()
  @IsInt()
  @Min(SALON_MIN_CANVAS.height)
  @Max(SALON_MAX_CANVAS.height)
  canvasHeight?: number;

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

export class OnboardingSalonZoneDto {
  /** Id de una zona existente; ausente en zonas nuevas. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  id?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(40)
  name!: string;

  @IsInt()
  @Min(1)
  @Max(100)
  tables!: number;
}

export class UpdateOnboardingSalonDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => OnboardingSalonZoneDto)
  zones!: OnboardingSalonZoneDto[];
}

export class DiningLayoutItemDto {
  @IsString()
  id!: string;

  @IsInt()
  @Min(0)
  @Max(SALON_MAX_CANVAS.width)
  posX!: number;

  @IsInt()
  @Min(0)
  @Max(SALON_MAX_CANVAS.height)
  posY!: number;
}

export class UpdateDiningLayoutDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(300)
  @ValidateNested({ each: true })
  @Type(() => DiningLayoutItemDto)
  tables!: DiningLayoutItemDto[];
}

export class CreateTableReservationDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  customerName!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  partySize?: number;

  @IsDateString()
  reservedFor!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

export class UpdateTableReservationDto {
  @IsOptional()
  @IsEnum(TableReservationStatus)
  status?: TableReservationStatus;
}

export const DEFAULT_ZONE_CANVAS = SALON_DEFAULT_CANVAS;
