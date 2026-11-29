import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateTopupPackageDto {
  @ApiProperty({ description: 'Display name of the top-up package', example: 'Goi Tieu Chuan', maxLength: 100 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  packageName: string;

  @ApiProperty({ description: 'Package price in VND', example: 50000 })
  @IsNumber()
  @IsPositive()
  @Max(1000000000)
  priceVnd: number;

  @ApiProperty({ description: 'Number of credits granted upon purchase', example: 100 })
  @IsInt()
  @IsPositive()
  @Max(10000000)
  creditAmount: number;

  @ApiPropertyOptional({ description: 'Whether the package is active for purchase', default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateTopupPackageDto {
  @ApiPropertyOptional({ description: 'Display name of the top-up package', example: 'Goi Tieu Chuan', maxLength: 100 })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  packageName?: string;

  @ApiPropertyOptional({ description: 'Package price in VND', example: 50000 })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(1000000000)
  priceVnd?: number;

  @ApiPropertyOptional({ description: 'Number of credits granted upon purchase', example: 100 })
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Max(10000000)
  creditAmount?: number;

  @ApiPropertyOptional({ description: 'Whether the package is active for purchase' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
