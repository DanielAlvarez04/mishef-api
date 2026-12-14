import {
  IsArray,
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { SUPPORTED_CURRENCIES } from '../../common/currency';

export class UpdateOrganizationDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string;

  /** Color primario de la marca, `#rrggbb`. `null` restablece el tema. */
  @IsOptional()
  @IsString()
  @Matches(/^#[0-9a-fA-F]{6}$/, {
    message: 'El color debe tener el formato #rrggbb',
  })
  brandColor?: string | null;

  /** Tema visual del panel (`default`, `sky`, …). */
  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9-]{1,32}$/, {
    message: 'El tema no es válido',
  })
  theme?: string;

  /** URL pública del logo (normalmente en R2). `null` la borra. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(/^https:\/\/\S+$/, {
    message: 'El logo debe ser una URL https',
  })
  logoUrl?: string | null;

  /** Dirección escrita del negocio. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  address?: string | null;

  /** Habilita pagos por transferencia bancaria en el menú público. */
  @IsOptional()
  @IsBoolean()
  transferEnabled?: boolean;

  /** CLABE interbancaria de 18 dígitos. */
  @IsOptional()
  @IsString()
  @Matches(/^\d{18}$/, {
    message: 'La CLABE debe tener exactamente 18 dígitos',
  })
  transferClabe?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  transferBank?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  transferAccountHolder?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  transferInstructions?: string | null;

  /** Latitud en grados decimales (-90 a 90). */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 7 })
  @Min(-90)
  @Max(90)
  latitude?: number | null;

  /** Longitud en grados decimales (-180 a 180). */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 7 })
  @Min(-180)
  @Max(180)
  longitude?: number | null;

  /** IVA por defecto del negocio, como fracción (0.16 = 16 %). */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(1)
  taxRate?: number;

  /** `true`: los precios del catálogo incluyen impuesto. */
  @IsOptional()
  @IsBoolean()
  pricesIncludeTax?: boolean;

  /** Moneda del negocio (código ISO 4217). */
  @IsOptional()
  @IsString()
  @IsIn(SUPPORTED_CURRENCIES)
  currency?: string;

  // Onboarding fields
  @IsOptional()
  @IsString()
  businessType?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  serviceTypes?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  goals?: string[];

  @IsOptional()
  @IsBoolean()
  hasBranches?: boolean;

  /** Activa/desactiva la sección de insumos core sugeridos. */
  @IsOptional()
  @IsBoolean()
  useCoreSuggestions?: boolean;

  /** Activa/desactiva el modo práctica (no registra analítica de operación). */
  @IsOptional()
  @IsBoolean()
  practiceMode?: boolean;
}
