import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
} from 'class-validator';

export class GeocodingSearchQueryDto {
  @ApiProperty({
    description: 'Search query address or location',
    example: 'Ben Thanh Market',
    // Clean pattern without JS RegExp literal slashes (Schemathesis / OpenAPI).
    pattern: '\\S',
    minLength: 2,
    maxLength: 200,
  })
  @IsString()
  @Length(2, 200)
  @Matches(/\S/, { message: 'q must not be blank' })
  q: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10)
  limit = 5;

  @ApiPropertyOptional({ description: 'ISO 2-letter country code', pattern: '^[A-Za-z]{2}$', example: 'vn' })
  @IsOptional()
  @Matches(/^[A-Za-z]{2}$/)
  countryCode?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  minLat?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  minLon?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  maxLat?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  maxLon?: number;
}

export class GeocodingReverseQueryDto {
  @ApiProperty({
    description: 'Latitude coordinate (-90 to 90)',
    example: 10.7769,
    minimum: -90,
    maximum: 90,
  })
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat: number;

  @ApiProperty({
    description: 'Longitude coordinate (-180 to 180)',
    example: 106.7009,
    minimum: -180,
    maximum: 180,
  })
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lon: number;
}
