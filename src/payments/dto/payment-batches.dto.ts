import {
  IsBoolean,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { PaymentMethod, TipSource } from '@prisma/client';

/** Cobro conjunto de todas las cuentas abiertas de un grupo de mesas. */
export class CreateGroupPaymentDto {
  @IsEnum(PaymentMethod)
  method!: PaymentMethod;

  /**
   * Importe de la venta. Si se omite, se cobra el saldo completo del grupo.
   * Por ahora “Todo junto” exige cubrir todo el saldo.
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  tipAmount?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  tipPercent?: number | null;

  @IsOptional()
  @IsEnum(TipSource)
  tipSource?: TipSource;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  tipBaseAmount?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  tipRecipientId?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  cashReceived?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  changeGiven?: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  reference?: string;

  @IsOptional()
  @IsBoolean()
  confirm?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  idempotencyKey?: string;

  /** Parte de “Todo junto” que se está pagando, si está dividido. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  groupSplitId?: string;
}

export class CancelPaymentBatchDto {
  @IsOptional()
  @IsString()
  @MaxLength(160)
  reason?: string;
}
