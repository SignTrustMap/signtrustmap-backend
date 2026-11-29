import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEnum, IsIn, IsISO8601, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import {
  CARDINAL_DIRECTIONS,
  type CardinalDirection,
} from '../../../sign-map/domain/cardinal-direction';
import { CoordinateSource } from '../../domain/submission-contract';

export class UpdateSubmissionDto {
  @IsOptional()
  @IsISO8601({ strict: true })
  capturedAt?: string;

  @IsOptional()
  @IsEnum(CoordinateSource)
  coordinateSource?: CoordinateSource;

  @IsOptional()
  @IsString()
  cameraProfileId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;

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
    nullable: true,
    description: '8-point cardinal direction of traffic governed by the sign (N, NE, E, SE, S, SW, W, NW)',
    example: 'NE',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsIn(CARDINAL_DIRECTIONS)
  cardinalDirection?: CardinalDirection | null;
}
