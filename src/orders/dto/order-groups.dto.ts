import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

/** Mesas que se juntan o se agregan a un grupo. */
export class JoinOrderGroupDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(30)
  @IsString({ each: true })
  tableIds!: string[];

  /**
   * Cuenta desde la que se inicia la unión. Sirve para conservar su grupo
   * actual y validar que la mesa pertenezca a la selección.
   */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  orderId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  label?: string;
}

/** Mesas que se agregan a un grupo ya creado. */
export class AddOrderGroupTablesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(30)
  @IsString({ each: true })
  tableIds!: string[];
}
