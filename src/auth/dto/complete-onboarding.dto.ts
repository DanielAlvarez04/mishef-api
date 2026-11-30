import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class OnboardingZoneDto {
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  name!: string;

  @IsInt()
  @Min(1)
  @Max(100)
  tables!: number;
}

export class CompleteOnboardingDto {
  /**
   * Dirección definitiva del negocio. Se guarda al terminar el asistente,
   * cuando el nombre del negocio ya es el correcto.
   */
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(32)
  slug?: string;

  /** Nombre de la primera sucursal; se crea si aún no existe. */
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  branchName?: string;

  /** Zonas o pisos del salón con la cantidad de mesas de cada uno. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => OnboardingZoneDto)
  zones?: OnboardingZoneDto[];
}
