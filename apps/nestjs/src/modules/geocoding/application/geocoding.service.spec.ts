import { GeocodingService } from './geocoding.service';

describe('GeocodingService', () => {
  const createService = (reverseResult: any, shouldThrow = false) => {
    const photon = {
      search: jest.fn(),
      reverse: shouldThrow
        ? jest.fn().mockRejectedValue(new Error('photon unavailable'))
        : jest.fn().mockResolvedValue(reverseResult),
    } as any;
    const nominatim = {
      search: jest.fn(),
      reverse: jest.fn(),
    } as any;
    return { service: new GeocodingService(photon, nominatim), photon, nominatim };
  };

  it('formats road, suburb, city_district, and city into displayAddress', async () => {
    const { service, photon } = createService({
      providerPlaceId: 123,
      osmType: 'way',
      osmId: 123,
      name: 'Lê Lợi',
      displayName: 'Lê Lợi, Phường Bến Nghé, Quận 1, Thành phố Hồ Chí Minh, Việt Nam',
      latitude: 10.7731,
      longitude: 106.7009,
      category: 'highway',
      type: 'primary',
      importance: null,
      boundingBox: null,
      address: {
        road: 'Lê Lợi',
        suburb: 'Phường Bến Nghé',
        city_district: 'Quận 1',
        city: 'Thành phố Hồ Chí Minh',
      },
    });

    const result = await service.reverseAddress(10.7731, 106.7009);

    expect(photon.reverse).toHaveBeenCalledWith(10.7731, 106.7009);
    expect(result).toEqual({
      displayAddress: 'Lê Lợi, Phường Bến Nghé, Quận 1, Thành phố Hồ Chí Minh',
      roadName: 'Lê Lợi',
      displayName: 'Lê Lợi, Phường Bến Nghé, Quận 1, Thành phố Hồ Chí Minh, Việt Nam',
      address: {
        road: 'Lê Lợi',
        suburb: 'Phường Bến Nghé',
        city_district: 'Quận 1',
        city: 'Thành phố Hồ Chí Minh',
      },
    });
  });

  it('returns null without throwing when provider fails or coordinates are invalid', async () => {
    const { service } = createService(null, true);

    await expect(service.reverseAddress(10.7731, 106.7009)).resolves.toBeNull();
    await expect(service.reverseAddress(999, 106.7009)).resolves.toBeNull();
  });
});
