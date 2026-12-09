import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { PaymentStatus } from '../../infrastructure/persistence/payment-order.entity';

export class QueryMyPaymentOrdersDto {
  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number = 20;

  @ApiPropertyOptional({ enum: PaymentStatus })
  @IsOptional()
  @IsEnum(PaymentStatus)
  status?: PaymentStatus;

  @ApiPropertyOptional({ example: 'MOMO' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  gateway?: string;
}

export class QueryTopupPackagesDto {
  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number = 20;

  @ApiPropertyOptional({
    description: 'Filter by active flag (true, false, all)',
    enum: ['true', 'false', 'all'],
    default: 'all',
  })
  @IsOptional()
  @IsIn(['true', 'false', 'all'])
  isActive?: 'true' | 'false' | 'all';

  @ApiPropertyOptional({ description: 'Search by package name' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({
    description: 'Exclude ad-hoc auto-created "Custom <n> credits" packages',
    enum: ['true', 'false'],
  })
  @IsOptional()
  @IsIn(['true', 'false'])
  excludeCustom?: 'true' | 'false';

  @ApiPropertyOptional({
    enum: ['id', 'packageName', 'priceVnd', 'creditAmount'],
    default: 'id',
  })
  @IsOptional()
  @IsIn(['id', 'packageName', 'priceVnd', 'creditAmount'])
  sortBy?: 'id' | 'packageName' | 'priceVnd' | 'creditAmount' = 'id';

  @ApiPropertyOptional({ enum: ['ASC', 'DESC'], default: 'ASC' })
  @IsOptional()
  @IsIn(['ASC', 'DESC', 'asc', 'desc'])
  sortOrder?: 'ASC' | 'DESC' | 'asc' | 'desc' = 'ASC';
}

export class CreateTopupPackageDto {
  @ApiProperty({ example: 'Gói Nâng cao (Plus)', maxLength: 100 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  packageName: string;

  @ApiProperty({ example: 150000, minimum: 1000 })
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(1000)
  @Max(999999999)
  priceVnd: number;

  @ApiProperty({ example: 750, minimum: 1, maximum: 1000000 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000000)
  creditAmount: number;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateTopupPackageDto {
  @ApiPropertyOptional({ example: 'Gói Tiêu chuẩn (Standard)', maxLength: 100 })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  packageName?: string;

  @ApiPropertyOptional({ example: 120000, minimum: 1000 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(1000)
  @Max(999999999)
  priceVnd?: number;

  @ApiPropertyOptional({ example: 600, minimum: 1, maximum: 1000000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000000)
  creditAmount?: number;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class DeleteTopupPackageQueryDto {
  @ApiPropertyOptional({
    description: 'Set to "true" to permanently delete an unreferenced non-primary package',
    enum: ['true', 'false'],
  })
  @IsOptional()
  @IsIn(['true', 'false'])
  hard?: 'true' | 'false';
}

export class QueryAdminPaymentOrdersDto {
  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number = 20;

  @ApiPropertyOptional({ enum: PaymentStatus })
  @IsOptional()
  @IsEnum(PaymentStatus)
  status?: PaymentStatus;

  @ApiPropertyOptional({ example: 'MOMO' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  gateway?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  userId?: string;

  @ApiPropertyOptional({ minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  packageId?: number;

  @ApiPropertyOptional({ description: 'ISO start timestamp (inclusive)' })
  @IsOptional()
  @IsString()
  from?: string;

  @ApiPropertyOptional({ description: 'ISO end timestamp (inclusive)' })
  @IsOptional()
  @IsString()
  to?: string;

  @ApiPropertyOptional({ description: 'Search by orderCode, user email, or user fullName' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({
    enum: ['createdAt', 'updatedAt', 'amountVnd', 'status'],
    default: 'createdAt',
  })
  @IsOptional()
  @IsIn(['createdAt', 'updatedAt', 'amountVnd', 'status'])
  sortBy?: 'createdAt' | 'updatedAt' | 'amountVnd' | 'status' = 'createdAt';

  @ApiPropertyOptional({ enum: ['ASC', 'DESC'], default: 'DESC' })
  @IsOptional()
  @IsIn(['ASC', 'DESC', 'asc', 'desc'])
  sortOrder?: 'ASC' | 'DESC' | 'asc' | 'desc' = 'DESC';
}

export class QueryPaymentOrderSummaryDto {
  @ApiPropertyOptional({ description: 'ISO start timestamp (inclusive)' })
  @IsOptional()
  @IsString()
  from?: string;

  @ApiPropertyOptional({ description: 'ISO end timestamp (inclusive)' })
  @IsOptional()
  @IsString()
  to?: string;
}

export class UpdatePaymentOrderStatusDto {
  @ApiProperty({
    enum: [PaymentStatus.SUCCESS, PaymentStatus.FAILED, PaymentStatus.EXPIRED],
    description: 'Target terminal status for the payment order',
  })
  @IsIn([PaymentStatus.SUCCESS, PaymentStatus.FAILED, PaymentStatus.EXPIRED])
  status: PaymentStatus.SUCCESS | PaymentStatus.FAILED | PaymentStatus.EXPIRED;

  @ApiProperty({
    example: 'Verified bank transfer receipt for VietQR order',
    maxLength: 500,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason: string;
}

export class ExpireStalePaymentOrdersDto {
  @ApiPropertyOptional({
    description: 'Expire PENDING orders created more than N minutes ago',
    default: 60,
    minimum: 1,
    maximum: 43200,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(43200)
  olderThanMinutes?: number = 60;
}
