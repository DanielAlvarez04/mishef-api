import { CashMode, TablePickerView } from '@prisma/client';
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

export class CreateBranchDto {
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  /** Porcentaje de propina sugerido en el POS (0 = sin sugerencia). */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  defaultTipPercent?: number;

  /** Modo de caja: compartida por sucursal o una caja por cajero. */
  @IsOptional()
  @IsEnum(CashMode)
  cashMode?: CashMode;
}

export class UpdateBranchDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  defaultTipPercent?: number;

  /** Vista que abre el selector de mesas en el POS. */
  @IsOptional()
  @IsEnum(TablePickerView)
  tablePickerView?: TablePickerView;

  /** Modo de caja: compartida por sucursal o una caja por cajero. */
  @IsOptional()
  @IsEnum(CashMode)
  cashMode?: CashMode;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
