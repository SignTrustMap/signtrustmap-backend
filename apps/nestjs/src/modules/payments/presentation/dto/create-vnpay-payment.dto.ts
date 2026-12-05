import {
  IsIn,
  IsInt,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
} from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

export class CreateVnpayPaymentDto {
  @ApiPropertyOptional({
    description: 'Predefined top-up package ID to purchase',
    example: 1,
    minimum: 1,
    maximum: 2147483647,
  })
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Max(2147483647)
  packageId?: number;

  @ApiPropertyOptional({
    description:
      'Custom amount of credits to purchase (10 - 10000) when not selecting a package',
    example: 100,
    minimum: 10,
    maximum: 10000,
  })
  @IsOptional()
  @IsInt()
  @IsPositive()
  customAmount?: number;

  @ApiPropertyOptional({
    description: 'Override URL user is redirected to after completing VNPay payment',
    example: 'http://localhost:3979/wallet',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  returnUrl?: string;

  @ApiPropertyOptional({
    description:
      'Optional VNPay payment channel / bank code (e.g. VNPAYQR, VNBANK, INTCARD, NCB)',
    example: 'NCB',
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  bankCode?: string;

  @ApiPropertyOptional({
    description: 'VNPay checkout page language',
    enum: ['vn', 'en'],
    example: 'vn',
  })
  @IsOptional()
  @IsIn(['vn', 'en'])
  locale?: 'vn' | 'en';

  @ApiPropertyOptional({
    description: 'Client retry key for idempotent payment creation',
    maxLength: 128,
  })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  idempotencyKey?: string;
}
