import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEnum, IsIn, IsISO8601, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import {
  CARDINAL_DIRECTIONS,
  type CardinalDirection,
} from '../../../sign-map/domain/cardinal-direction';
import { CoordinateSource, SubmissionType } from '../../domain/submission-contract';

export class CreateSubmissionDto {
  @IsEnum(SubmissionType)
  submissionType: SubmissionType;

  @IsISO8601({ strict: true })
  capturedAt: string;

  @IsEnum(CoordinateSource)
  coordinateSource: CoordinateSource;

  @IsOptional()
  @IsString()
  cameraProfileId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  idempotencyKey?: string;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;

  @ApiPropertyOptional({
    enum: CARDINAL_DIRECTIONS,
    description: '8-point cardinal direction of traffic governed by the sign (N, NE, E, SE, S, SW, W, NW)',
    example: 'N',
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsIn(CARDINAL_DIRECTIONS)
  cardinalDirection?: CardinalDirection;
}
