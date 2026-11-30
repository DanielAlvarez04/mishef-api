import { DiningTableShape } from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/** Límites del lienzo lógico de una zona. */
export const SALON_MIN_CANVAS = { width: 400, height: 240 } as const;
export const SALON_MAX_CANVAS = { width: 2000, height: 1500 } as const;
export const SALON_DEFAULT_CANVAS = { width: 1000, height: 600 } as const;
export const SALON_MIN_TABLE = 24;

export class CreateDiningTableDto {
  /** Número o nombre corto de la mesa: «4», «Terraza 2». */
  @IsString()
  @MinLength(1)
  @MaxLength(20)
  number!: string;

  /** Zona del salón. `null` = sin zona. */
  @IsOptional()
  @IsString()
  zoneId?: string | null;

  @IsOptional()
  @IsEnum(DiningTableShape)
  shape?: DiningTableShape;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  seats?: number;

  @IsOptional()
  @IsIn([0, 90, 180, 270])
  rotation?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(999)
  sortOrder?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(SALON_MAX_CANVAS.width)
  posX?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(SALON_MAX_CANVAS.height)
  posY?: number;

  @IsOptional()
  @IsInt()
  @Min(SALON_MIN_TABLE)
  @Max(600)
  width?: number;

  @IsOptional()
  @IsInt()
  @Min(SALON_MIN_TABLE)
  @Max(400)
  height?: number;
}

export class UpdateDiningTableDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(20)
  number?: string;

  @IsOptional()
  @IsString()
  zoneId?: string | null;

  @IsOptional()
  @IsEnum(DiningTableShape)
  shape?: DiningTableShape;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  seats?: number;

  @IsOptional()
  @IsIn([0, 90, 180, 270])
  rotation?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(999)
  sortOrder?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(SALON_MAX_CANVAS.width)
  posX?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(SALON_MAX_CANVAS.height)
  posY?: number;

  @IsOptional()
  @IsInt()
  @Min(SALON_MIN_TABLE)
  @Max(600)
  width?: number;

  @IsOptional()
  @IsInt()
  @Min(SALON_MIN_TABLE)
  @Max(400)
  height?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
