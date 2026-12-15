import { IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class QuickSwitchDto {
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  userId!: string;

  @IsString()
  @Matches(/^\d{4,8}$/, { message: 'El PIN debe tener entre 4 y 8 dígitos' })
  pin!: string;
}

export class SetQuickSwitchPinDto {
  @IsString()
  @Matches(/^\d{4,8}$/, { message: 'El PIN debe tener entre 4 y 8 dígitos' })
  pin!: string;
}
