import { BadRequestException, Controller, Get, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Public } from '../../../common/decorators/public.decorator';
import { SpatialAdminService } from '../application/spatial-admin.service';
import { SpatialAdminBackfillService } from '../application/spatial-admin-backfill.service';

@ApiTags('Spatial Admin')
@Public()
@Controller(['spatial', 'addresses'])
export class SpatialAdminController {
  constructor(
    private readonly spatialService: SpatialAdminService,
    private readonly backfillService: SpatialAdminBackfillService,
  ) {}

  @ApiOperation({
    summary: 'Resolve GPS point to 2-tier administrative address, road name, and road axis bearings',
    description:
      'Performs Point-in-Polygon against current Vietnamese 2-tier administrative boundary (QD 19/2025/QD-TTg), snaps nearest OSM road segment(s), and computes local road axis tangent bearings (0-179° and opposite 180-359°).',
  })
  @ApiQuery({ name: 'lat', type: Number, required: true, example: 10.8505 })
  @ApiQuery({ name: 'lon', type: Number, required: true, example: 106.7719 })
  @Get('resolve')
  async resolve(@Query('lat') lat: string, @Query('lon') lon: string) {
    const latitude = Number(lat);
    const longitude = Number(lon);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new BadRequestException('Valid lat and lon numeric query parameters are required');
    }
    return this.spatialService.resolveLocation(latitude, longitude);
  }

  @ApiOperation({
    summary: 'Search administrative units (supports legacy district names)',
    description:
      'Search for communes/wards by modern name or legacy district name (e.g. "Quận 1", "TP. Thủ Đức", "Bến Nghé").',
  })
  @ApiQuery({ name: 'q', type: String, required: true, example: 'Quận 1' })
  @ApiQuery({ name: 'limit', type: Number, required: false, example: 10 })
  @Get('search')
  async search(@Query('q') query: string, @Query('limit') limit?: string) {
    const parsedLimit = Math.min(Math.max(1, Number(limit) || 10), 100);
    return this.spatialService.search(query, parsedLimit);
  }

  @ApiOperation({
    summary: 'Trigger spatial address backfill',
    description:
      'Runs batch backfill on verified signs missing display address or commune code using internal PostGIS.',
  })
  @ApiQuery({ name: 'batchSize', schema: { type: 'integer', minimum: 1, maximum: 500 }, required: false, example: 50 })
  @ApiQuery({ name: 'maxTotal', schema: { type: 'integer', minimum: 1, maximum: 5000 }, required: false, example: 5000 })
  @Post('backfill')
  async backfill(@Query('batchSize') batchSize?: string, @Query('maxTotal') maxTotal?: string) {
    const rawBatch = batchSize !== undefined ? Number(batchSize) : 50;
    const rawTotal = maxTotal !== undefined ? Number(maxTotal) : 5000;
    const parsedBatch = Math.min(
      Math.max(1, !Number.isFinite(rawBatch) || rawBatch <= 0 ? 50 : Math.floor(rawBatch)),
      1000,
    );
    const parsedTotal = Math.min(
      Math.max(1, !Number.isFinite(rawTotal) || rawTotal <= 0 ? 5000 : Math.floor(rawTotal)),
      5000,
    );
    return this.backfillService.runBackfill(parsedBatch, parsedTotal);
  }
}
