import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { RoundItemDto } from '../../orders/dto/orders.dto';

export class TrackPublicOrdersDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  tokens!: string[];
}

export class CreatePublicOrderDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  tableToken?: string;

  /** TABLE se deduce del token; PICKUP y DELIVERY usan branchId. */
  @IsOptional()
  @IsIn(['TABLE', 'PICKUP', 'DELIVERY'])
  mode?: 'TABLE' | 'PICKUP' | 'DELIVERY';

  @IsOptional()
  @IsString()
  @MaxLength(40)
  branchId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  deliveryAddress?: string;

  /** Forma de pago para pickup/domicilio. */
  @IsOptional()
  @IsIn(['ONLINE', 'TRANSFER'])
  paymentMethod?: 'ONLINE' | 'TRANSFER';

  @IsOptional()
  @IsString()
  @MaxLength(240)
  notes?: string;

  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => RoundItemDto)
  items!: RoundItemDto[];

  @IsOptional()
  @IsString()
  @MaxLength(120)
  customerName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  customerPhone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  idempotencyKey?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  turnstileToken?: string;
}
