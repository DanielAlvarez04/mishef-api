import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  Max,
  Min,
} from 'class-validator';
import { OrderGroupSplitMode } from '@prisma/client';

/** División de “Todo junto” por cliente o en partes iguales. */
export class CreateOrderGroupSplitDto {
  @IsEnum(OrderGroupSplitMode)
  mode!: OrderGroupSplitMode;

  /** Número de partes cuando el modo es EQUAL (2–20). */
  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(20)
  parts?: number;

  /** Reemplaza una división activa sin pagos. */
  @IsOptional()
  @IsBoolean()
  replace?: boolean;
}
