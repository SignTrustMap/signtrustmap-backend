import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Matches,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { VEHICLE_TYPES, VehicleType } from '../../../common/vehicle-types';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class CreateSignCategoryDto {
  @ApiProperty({ description: 'Category code', pattern: '^[A-Za-z0-9_-]+$', example: 'REGULATORY' })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  @Matches(/^[A-Za-z0-9_-]+$/)
  code: string;

  @ApiProperty({ description: 'Vietnamese category name', minLength: 1, maxLength: 100, example: 'Biển báo cấm' })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  nameVi: string;

  @ApiProperty({ description: 'English category name', minLength: 1, maxLength: 100, example: 'Regulatory' })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  nameEn: string;

  @ApiPropertyOptional({ description: 'Optional description', maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @ApiPropertyOptional({ description: 'Icon URL', maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  iconUrl?: string;

  @ApiPropertyOptional({ description: 'Sort order index', example: 1 })
  @IsOptional()
  @IsInt()
  sortOrder?: number;
}

export class UpdateSignCategoryDto {
  @ApiPropertyOptional({ description: 'Category code', pattern: '^[A-Za-z0-9_-]+$', example: 'REGULATORY' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  @Matches(/^[A-Za-z0-9_-]+$/)
  code?: string;

  @ApiPropertyOptional({ description: 'Vietnamese category name', minLength: 1, maxLength: 100, example: 'Biển báo cấm' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  nameVi?: string;

  @ApiPropertyOptional({ description: 'English category name', minLength: 1, maxLength: 100, example: 'Regulatory' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  nameEn?: string;

  @ApiPropertyOptional({ description: 'Optional description', maxLength: 1000 })
  @IsOptional()
  @IsString()
  description?: string | null;

  @ApiPropertyOptional({ description: 'Icon URL', maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  iconUrl?: string | null;

  @ApiPropertyOptional({ description: 'Sort order index', example: 1 })
  @IsOptional()
  @IsInt()
  sortOrder?: number;
}

export class CreateSignTypeDto {
  @ApiProperty({ description: 'Category ID', minimum: 1, example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  categoryId: number;

  @ApiProperty({ description: 'Traffic sign code (e.g. W.201a)', pattern: '^[A-Za-z0-9._-]+$', example: 'W.201a' })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  @Matches(/^[A-Za-z0-9._-]+$/)
  signCode: string;

  @ApiPropertyOptional({ description: 'Slug', maxLength: 100 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  slug?: string;

  @ApiProperty({ description: 'Vietnamese sign name', minLength: 1, maxLength: 255, example: 'Chỗ ngoặt nguy hiểm' })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  nameVi: string;

  @ApiProperty({ description: 'English sign name', minLength: 1, maxLength: 255, example: 'Dangerous bend' })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  nameEn: string;

  @ApiPropertyOptional({ description: 'Sign description', maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @ApiPropertyOptional({ description: 'Labeling guidelines for annotation', maxLength: 4000 })
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  labelingGuidelines?: string;

  @ApiPropertyOptional({ description: 'AI prompt instructions for sign detection', maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  aiLabelPrompt?: string;

  @ApiPropertyOptional({ description: 'OpenStreetMap tag mapping', maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  osmMapping?: string;

  @ApiPropertyOptional({ description: 'Representative image key or URL', maxLength: 500 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  representativeImageKey?: string;

  @ApiPropertyOptional({ description: 'Physical shape (e.g. TRIANGLE, CIRCLE, RECTANGLE)', maxLength: 30 })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  shape?: string;

  @ApiPropertyOptional({ description: 'Color scheme (e.g. RED_WHITE, BLUE_WHITE)', maxLength: 30 })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  colorScheme?: string;

  @ApiPropertyOptional({ description: 'Whether the sign type is active', default: true })
  @IsOptional()
  @Transform(({ value }) => {
    if (value === 'true' || value === true) return true;
    if (value === 'false' || value === false) return false;
    return value;
  })
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ description: 'Applicable vehicle types', type: [String], enum: Object.values(VEHICLE_TYPES) })
  @IsOptional()
  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // ignore JSON parse error
    }
    return value.split(',').map((v) => v.trim()).filter(Boolean);
  })
  @IsArray()
  @IsIn(Object.values(VEHICLE_TYPES), { each: true })
  allowedVehicles?: VehicleType[];
}

export class UpdateSignTypeDto {
  @ApiPropertyOptional({ description: 'Category ID', minimum: 1, example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  categoryId?: number;

  @ApiPropertyOptional({ description: 'Traffic sign code (e.g. W.201a)', pattern: '^[A-Za-z0-9._-]+$', example: 'W.201a' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  @Matches(/^[A-Za-z0-9._-]+$/)
  signCode?: string;

  @ApiPropertyOptional({ description: 'Slug', maxLength: 100 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  slug?: string | null;

  @ApiPropertyOptional({ description: 'Vietnamese sign name', minLength: 1, maxLength: 255, example: 'Chỗ ngoặt nguy hiểm' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  nameVi?: string;

  @ApiPropertyOptional({ description: 'English sign name', minLength: 1, maxLength: 255, example: 'Dangerous bend' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  nameEn?: string;

  @ApiPropertyOptional({ description: 'Sign description', maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string | null;

  @ApiPropertyOptional({ description: 'Labeling guidelines for annotation', maxLength: 4000 })
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  labelingGuidelines?: string | null;

  @ApiPropertyOptional({ description: 'AI prompt instructions for sign detection', maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  aiLabelPrompt?: string | null;

  @ApiPropertyOptional({ description: 'OpenStreetMap tag mapping', maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  osmMapping?: string | null;

  @ApiPropertyOptional({ description: 'Representative image key or URL', maxLength: 500 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  representativeImageKey?: string;

  @ApiPropertyOptional({ description: 'Physical shape (e.g. TRIANGLE, CIRCLE, RECTANGLE)', maxLength: 30 })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  shape?: string | null;

  @ApiPropertyOptional({ description: 'Color scheme (e.g. RED_WHITE, BLUE_WHITE)', maxLength: 30 })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  colorScheme?: string | null;

  @ApiPropertyOptional({ description: 'Whether the sign type is active' })
  @IsOptional()
  @Transform(({ value }) => {
    if (value === 'true' || value === true) return true;
    if (value === 'false' || value === false) return false;
    return value;
  })
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ description: 'Applicable vehicle types', type: [String], enum: Object.values(VEHICLE_TYPES) })
  @IsOptional()
  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // ignore JSON parse error
    }
    return value.split(',').map((v) => v.trim()).filter(Boolean);
  })
  @IsArray()
  @IsIn(Object.values(VEHICLE_TYPES), { each: true })
  allowedVehicles?: VehicleType[];
}

export class UpsertSystemParameterDto {
  @ApiProperty({ description: 'System parameter value', example: '10' })
  @IsString()
  value: string;

  @ApiPropertyOptional({ description: 'Parameter description', example: 'Review consensus quorum threshold' })
  @IsOptional()
  @IsString()
  description?: string;
}

export class ListSignTypesQueryDto {
  @ApiPropertyOptional({ description: 'Filter by category ID', example: 1, maximum: 2147483647 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  categoryId?: number;

  @ApiPropertyOptional({ description: 'Filter by active status', enum: ['true', 'false'] })
  @IsOptional()
  @IsIn(['true', 'false'])
  isActive?: string;

  @ApiPropertyOptional({ description: 'Search term by name or code' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(255)
  search?: string;

  @ApiPropertyOptional({ description: 'Alias for search query' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(255)
  q?: string;

  @ApiPropertyOptional({ description: 'Page number (0-based)', default: 0, maximum: 100000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100000)
  page?: number;

  @ApiPropertyOptional({ description: 'Page size limit', default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  size?: number;

  @ApiPropertyOptional({ description: 'Page size limit (alias)', default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;
}

export class CreateSupportShotDto {
  @ApiPropertyOptional({ description: 'Support shot image URL (required if file not uploaded)', maxLength: 500 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  imageUrl?: string;

  @ApiPropertyOptional({ description: 'Support shot role', enum: ['ANCHOR', 'MEDOID', 'REPRESENTATIVE'] })
  @IsOptional()
  @IsString()
  @IsIn(['ANCHOR', 'MEDOID', 'REPRESENTATIVE'])
  role?: string;

  @ApiPropertyOptional({ description: 'Whether the support shot is pinned' })
  @IsOptional()
  @Transform(({ obj, key, value }) => {
    const raw = obj && key in obj ? obj[key] : value;
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (raw === true || raw === 'true' || raw === 1 || raw === '1') return true;
    if (raw === false || raw === 'false' || raw === 0 || raw === '0') return false;
    return raw;
  })
  @IsBoolean()
  isPinned?: boolean;

  @ApiPropertyOptional({ description: 'Whether the support shot is primary' })
  @IsOptional()
  @Transform(({ obj, key, value }) => {
    const raw = obj && key in obj ? obj[key] : value;
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (raw === true || raw === 'true' || raw === 1 || raw === '1') return true;
    if (raw === false || raw === 'false' || raw === 0 || raw === '0') return false;
    return raw;
  })
  @IsBoolean()
  isPrimary?: boolean;

  @ApiPropertyOptional({ description: 'Sharpness score' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  sharpness?: number;
}

export class SetSupportShotPinDto {
  @ApiProperty({ description: 'Pin status' })
  @IsBoolean()
  isPinned: boolean;
}

export class ReprocessCandidatesDto {
  @ApiPropertyOptional({ description: 'Cosine similarity threshold (0.0 to 1.0)', minimum: 0, maximum: 1, example: 0.85 })
  @IsOptional()
  @Type(() => Number)
  @Max(1)
  @Min(0)
  similarityThreshold?: number;
}

export class SyncSupportShotItemDto {
  @ApiProperty({ description: 'Public image URL of support shot', maxLength: 500 })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  imageUrl: string;

  @ApiProperty({ description: 'Support shot role', enum: ['ANCHOR', 'MEDOID'] })
  @IsString()
  @IsIn(['ANCHOR', 'MEDOID'])
  role: 'ANCHOR' | 'MEDOID';

  @ApiPropertyOptional({ description: 'Optional Laplacian sharpness score', nullable: true })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  sharpness?: number | null;
}

export class SyncClassSupportShotsDto {
  @ApiProperty({ description: 'Traffic sign code', maxLength: 50, example: 'P.102' })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  signCode: string;

  @ApiProperty({ description: 'Support shots selected by AI for this sign class', type: [SyncSupportShotItemDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SyncSupportShotItemDto)
  shots: SyncSupportShotItemDto[];
}

export class SyncSupportShotsFromAiDto {
  @ApiProperty({ description: 'Classifier model version ID', minimum: 1, example: 42 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  versionId: number;

  @ApiProperty({ description: 'Classifier model version tag', maxLength: 100, example: 'classifier-v2.2' })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  versionTag: string;

  @ApiPropertyOptional({ description: 'Replace unpinned REAL_PHOTO shots not present in AI payload', default: true })
  @IsOptional()
  @Transform(({ value }) => {
    if (value === 'true' || value === true) return true;
    if (value === 'false' || value === false) return false;
    return value;
  })
  @IsBoolean()
  replaceUnpinned?: boolean;

  @ApiProperty({ description: 'Class support shot groups from AI', type: [SyncClassSupportShotsDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SyncClassSupportShotsDto)
  classes: SyncClassSupportShotsDto[];
}


