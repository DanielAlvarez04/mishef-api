import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class UpdateLoyaltyProgramDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  earnPercent?: number;

  /** Monto mínimo de compra en pesos. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  minPurchase?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  maxRedemptionPercent?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  expirationDays?: number | null;

  @IsOptional()
  @IsIn(['TOTAL', 'SUBTOTAL'])
  earnBase?: 'TOTAL' | 'SUBTOTAL';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  terms?: string | null;
}

export class AdjustLoyaltyDto {
  /** Positivo para abonar, negativo para descontar. En pesos. */
  @IsNumber({ maxDecimalPlaces: 2 })
  amount!: number;

  @IsString()
  @MaxLength(240)
  note!: string;
}

export class RedeemLoyaltyDto {
  /** Monto a canjear en pesos. */
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount!: number;
}
