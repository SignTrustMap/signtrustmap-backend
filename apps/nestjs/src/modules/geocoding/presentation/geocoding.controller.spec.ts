import { Test } from '@nestjs/testing';
import { IS_PUBLIC_KEY } from '../../../common/decorators/public.decorator';
import { GeocodingService } from '../application/geocoding.service';
import { GeocodingController } from './geocoding.controller';

describe('GeocodingController', () => {
  let controller: GeocodingController;
  let geocodingService: jest.Mocked<Pick<GeocodingService, 'search'>>;

  beforeEach(async () => {
    geocodingService = {
      search: jest.fn().mockResolvedValue([{ displayName: 'Ho Chi Minh City', lat: 10.77, lon: 106.7 }]),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [GeocodingController],
      providers: [{ provide: GeocodingService, useValue: geocodingService }],
    }).compile();

    controller = moduleRef.get(GeocodingController);
  });

  it('is marked @Public()', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, GeocodingController)).toBe(true);
  });

  it('maps query DTO fields to GeocodingService.search', async () => {
    const res = await controller.search({
      q: 'Ben Thanh',
      limit: 5,
      countryCode: 'vn',
      minLat: 10.7,
      minLon: 106.6,
      maxLat: 10.8,
      maxLon: 106.75,
    });

    expect(geocodingService.search).toHaveBeenCalledWith({
      query: 'Ben Thanh',
      limit: 5,
      countryCode: 'vn',
      minLatitude: 10.7,
      minLongitude: 106.6,
      maxLatitude: 10.8,
      maxLongitude: 106.75,
    });
    expect(res).toHaveLength(1);
  });
});
