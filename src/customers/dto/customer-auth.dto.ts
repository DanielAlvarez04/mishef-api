import {
  IsBoolean,
  IsDateString,
  IsEmail,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

/** Único punto de resolución del negocio para el canal público. */
export class CustomerTenantDto {
  /** Subdominio (`mi-cafe`) cuando la petición viene de `*.mishef.co`. */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  slug?: string;

  /** Host propio verificado (`app.mi-negocio.com`). */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  host?: string;
}

export class RegisterCustomerDto extends CustomerTenantDto {
  @IsEmail()
  @MaxLength(180)
  email!: string;

  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsDateString()
  birthday?: string;

  @IsOptional()
  @IsBoolean()
  marketingOptIn?: boolean;

  /** Aceptación explícita del aviso de privacidad y los términos. */
  @IsBoolean()
  acceptPrivacy!: boolean;

  @IsString()
  @MinLength(1)
  @MaxLength(20)
  consentVersion!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  turnstileToken?: string;
}

export class LoginCustomerDto extends CustomerTenantDto {
  @IsEmail()
  @MaxLength(180)
  email!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  turnstileToken?: string;
}

/** Código temporal que entrega el callback de Google al BFF del subdominio. */
export class ExchangeCustomerGoogleDto {
  @IsString()
  @MinLength(20)
  @MaxLength(4096)
  code!: string;
}

export class UpdateCustomerDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string | null;

  @IsOptional()
  @IsDateString()
  birthday?: string | null;

  @IsOptional()
  @IsBoolean()
  marketingOptIn?: boolean;
}

export class ForgotCustomerPasswordDto extends CustomerTenantDto {
  @IsEmail()
  @MaxLength(180)
  email!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  turnstileToken?: string;
}

export class ResetCustomerPasswordDto {
  @IsString()
  @MaxLength(600)
  token!: string;

  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password!: string;
}

export class VerifyCustomerEmailDto {
  @IsString()
  @MaxLength(600)
  token!: string;
}
