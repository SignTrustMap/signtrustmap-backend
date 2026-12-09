import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class VoteDto {
  @IsIn([1, -1], { message: 'vote must be 1 (approve) or -1 (reject)' })
  vote: number;

  @IsOptional()
  @IsInt({ message: 'suggestedSignTypeId must be an integer' })
  suggestedSignTypeId?: number;

  /** Reason category when vote = -1  (maps to Decline Reason sheet) */
  @IsOptional()
  @IsString()
  @MaxLength(50)
  declineReason?: string;

  /** Free-text note when declineReason = 'Other' */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  declineNote?: string;

  @ApiPropertyOptional({ description: 'Reviewer physical latitude at time of on-site verification', example: 21.0285 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @ApiPropertyOptional({ description: 'Reviewer physical longitude at time of on-site verification', example: 105.8542 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;

  @ApiPropertyOptional({ description: 'GPS accuracy in meters reported by device', example: 5.0 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  accuracyMeters?: number;

  @ApiPropertyOptional({ description: 'Optional associated Bounty Quest Claim ID', format: 'uuid' })
  @IsOptional()
  @IsUUID()
  questClaimId?: string;
}

export class ReportDto {
  @IsString()
  @MaxLength(500)
  reason: string;
}

export class RequestRecaptureDto {
  @IsString()
  @MaxLength(100)
  reason: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  idempotencyKey?: string;

  @IsOptional()
  @IsUUID()
  assignedSurveyorId?: string;
}

export class SubmitRecaptureDto {
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(-90)
  @Max(90)
  latitude: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(-180)
  @Max(180)
  longitude: number;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  idempotencyKey?: string;
}

export class SelectSignRemedyDto {
  @Type(() => Number)
  @IsInt({ message: 'signTypeId must be an integer' })
  signTypeId: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class TestReviewDto {
  @ApiProperty({ description: 'Candidate UUID', example: '123e4567-e89b-12d3-a456-426614174000', format: 'uuid' })
  @IsUUID()
  candidateId: string;

  @ApiPropertyOptional({ description: 'Optional Reviewer UUID (defaults to current authenticated user)', format: 'uuid' })
  @IsOptional()
  @IsUUID()
  reviewerId?: string;

  @ApiProperty({ description: 'Vote value: 1 for approve, -1 for reject', example: 1 })
  @IsIn([1, -1], { message: 'vote must be 1 (approve) or -1 (reject)' })
  vote: number;

  @ApiPropertyOptional({ description: 'Suggested Sign Type ID' })
  @IsOptional()
  @IsInt({ message: 'suggestedSignTypeId must be an integer' })
  suggestedSignTypeId?: number;

  @ApiPropertyOptional({ description: 'Decline reason' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  declineReason?: string;

  @ApiPropertyOptional({ description: 'Decline note' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  declineNote?: string;
}

export class TestAssignDto {
  @ApiPropertyOptional({ description: 'Reviewer UUID (defaults to current authenticated user)', format: 'uuid' })
  @IsOptional()
  @IsUUID()
  reviewerId?: string;

  @ApiPropertyOptional({ description: 'Optional list of Candidate UUIDs to assign', type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID(undefined, { each: true })
  candidateIds?: string[];
}

export class SetActiveLearningPriorityDto {
  @ApiProperty({ description: 'Active learning priority score (0.0 to 1.0)', example: 0.85 })
  @Type(() => Number)
  @IsNumber()
  priority: number;
}

export class BulkPriorityItemDto {
  @ApiProperty({ description: 'Candidate UUID', example: '123e4567-e89b-12d3-a456-426614174000' })
  @IsUUID()
  candidateId: string;

  @ApiProperty({ description: 'Active learning priority score (0.0 to 1.0)', example: 0.85 })
  @Type(() => Number)
  @IsNumber()
  priority: number;
}

export class SetBulkActiveLearningPrioritiesDto {
  @ApiProperty({ type: [BulkPriorityItemDto], description: 'List of candidate priorities to update' })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BulkPriorityItemDto)
  items: BulkPriorityItemDto[];
}

export class ReviewQueueQueryDto {
  @ApiProperty({ required: false, default: 1, description: 'Page number (1-based)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiProperty({ required: false, default: 20, description: 'Page size (1-100)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number = 20;

  @ApiProperty({ required: false, default: false, description: 'Whether to include own submitted candidates' })
  @IsOptional()
  includeOwnSubmissions?: string | boolean;
}

export class CanNotIdentifyDto {
  @ApiPropertyOptional({
    description: 'Optional explanation of why the sign is unidentifiable',
    example: 'Image is heavily obscured by tree branch',
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ReviewerCandidatesQueryDto {
  @ApiPropertyOptional({ required: false, default: 1, description: 'Page number (1-based)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ required: false, default: 20, description: 'Page size (1-100)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number = 20;

  @ApiPropertyOptional({
    required: false,
    default: 'ALL',
    enum: ['ALL', 'PENDING_REVIEW', 'IN_CONSENSUS', 'WAITING_FOR_GPS', 'RESOLVED'],
    description:
      'Filter by consensus lifecycle status: ALL, PENDING_REVIEW (Chưa xử lý), IN_CONSENSUS (Đang xem xét), WAITING_FOR_GPS (Chờ GPS), RESOLVED (Đã giải quyết). Also accepts aliases: unprocessed, in_review, waiting_for_gps, cho_gps, reviewed and Vietnamese labels.',
  })
  @IsOptional()
  @IsString()
  status?: string;

  @ApiPropertyOptional({
    required: false,
    description: 'Alias for status',
  })
  @IsOptional()
  @IsString()
  tag?: string;

  @ApiPropertyOptional({
    required: false,
    default: 'reviewedAt',
    description: 'Field to sort by: reviewedAt, createdAt, confidence, status',
  })
  @IsOptional()
  @IsString()
  sortBy?: string = 'reviewedAt';

  @ApiPropertyOptional({
    required: false,
    default: 'DESC',
    enum: ['ASC', 'DESC', 'asc', 'desc'],
    description: 'Sort order: ASC or DESC',
  })
  @IsOptional()
  @IsString()
  sortOrder?: 'ASC' | 'DESC' | 'asc' | 'desc' = 'DESC';

  @ApiPropertyOptional({
    required: false,
    description: 'Search by sign name (Vi/En) or standard code',
  })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({
    required: false,
    description: 'Filter by surveyor ID',
  })
  @IsOptional()
  @IsString()
  surveyorId?: string;

  @ApiPropertyOptional({
    required: false,
    description: 'Filter by specific reviewer ID (Admin/Staff only, omit or set to "all" to view all history across all reviewers regardless of the person involved)',
  })
  @IsOptional()
  @IsString()
  reviewerId?: string;
}


