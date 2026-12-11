import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class UpdateDigitalMenuSettingsDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsBoolean()
  orderingEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  tableOrderingEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  pickupEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  deliveryEnabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000)
  deliveryFee?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000000)
  minOrder?: number;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  pickupInstructions?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  deliveryInstructions?: string | null;

  @IsOptional()
  @IsBoolean()
  registrationEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  guestCheckout?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  welcomeMessage?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  footerMessage?: string | null;

  @IsOptional()
  @IsBoolean()
  showAddress?: boolean;
}

export class SetMenuPublicationDto {
  @IsBoolean()
  isPublic!: boolean;
}
