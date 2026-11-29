import { DiningTableShape } from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/** Límites del lienzo lógico del salón (1000 × 625). */
export const SALON_CANVAS = { width: 1000, height: 625 } as const;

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
  @IsInt()
  @Min(0)
  @Max(999)
  sortOrder?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(SALON_CANVAS.width)
  posX?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(SALON_CANVAS.height)
  posY?: number;

  @IsOptional()
  @IsInt()
  @Min(40)
  @Max(600)
  width?: number;

  @IsOptional()
  @IsInt()
  @Min(40)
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
  @IsInt()
  @Min(0)
  @Max(999)
  sortOrder?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(SALON_CANVAS.width)
  posX?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(SALON_CANVAS.height)
  posY?: number;

  @IsOptional()
  @IsInt()
  @Min(40)
  @Max(600)
  width?: number;

  @IsOptional()
  @IsInt()
  @Min(40)
  @Max(400)
  height?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
