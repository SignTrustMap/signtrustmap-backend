import { Test } from '@nestjs/testing';
import { IS_PUBLIC_KEY } from '../../../common/decorators/public.decorator';
import { GeocodingService } from '../application/geocoding.service';
import { GeocodingController } from './geocoding.controller';

describe('GeocodingController', () => {
  let controller: GeocodingController;
  let geocodingService: jest.Mocked<Pick<GeocodingService, 'search' | 'reverse'>>;

  beforeEach(async () => {
    geocodingService = {
      search: jest.fn().mockResolvedValue([{ displayName: 'Ho Chi Minh City', lat: 10.77, lon: 106.7 }]),
      reverse: jest.fn().mockResolvedValue({
        providerPlaceId: 1,
        osmType: 'node',
        osmId: 1,
        name: 'Chợ Bến Thành',
        displayName: 'Chợ Bến Thành, Quận 1, Thành phố Hồ Chí Minh, Vietnam',
        latitude: 10.7725,
        longitude: 106.698,
        category: 'amenity',
        type: 'marketplace',
        importance: null,
        boundingBox: null,
        address: { road: 'Lê Lợi', city: 'Thành phố Hồ Chí Minh' },
      }),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [GeocodingController],
      providers: [{ provide: GeocodingService, useValue: geocodingService }],
    }).compile();

    controller = moduleRef.get(GeocodingController);
  });

  it('is marked @Public()', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, GeocodingController)).toBe(true);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, GeocodingController.prototype.reverse)).toBe(true);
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

  it('maps reverse DTO fields to GeocodingService.reverse', async () => {
    const res = await controller.reverse({
      lat: 10.7769,
      lon: 106.7009,
    });

    expect(geocodingService.reverse).toHaveBeenCalledWith(10.7769, 106.7009);
    expect(res).toMatchObject({
      name: 'Chợ Bến Thành',
      address: { road: 'Lê Lợi' },
    });
  });
});
