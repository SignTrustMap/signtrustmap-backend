import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PhotonGeocodingClient } from './photon-geocoding.client';

describe('PhotonGeocodingClient', () => {
  afterEach(() => jest.restoreAllMocks());

  function client(overrides: Record<string, unknown> = {}) {
    return new PhotonGeocodingClient(
      new ConfigService({
        geocoding: {
          photon: {
            baseUrl: 'http://photon.test:2322',
            timeoutMs: 1_000,
            cacheTtlMs: 60_000,
            maximumCacheEntries: 10,
            defaultBbox: '102.14,8.18,109.46,23.39',
            ...overrides,
          },
        },
      }),
    );
  }

  it('parses Photon GeoJSON features into GeocodingResultResponse', () => {
    const response = client().parseResponse(
      'Chợ Bến Thành',
      JSON.stringify({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: {
              type: 'Point',
              coordinates: [106.6980203, 10.7725167],
            },
            properties: {
              osm_id: 98765,
              osm_type: 'W',
              osm_key: 'amenity',
              osm_value: 'marketplace',
              name: 'Chợ Bến Thành',
              housenumber: '1',
              street: 'Lê Lợi',
              locality: 'Phường Bến Thành',
              district: 'Quận 1',
              city: 'Thành phố Hồ Chí Minh',
              state: 'Thành phố Hồ Chí Minh',
              postcode: '700000',
              country: 'Vietnam',
              countrycode: 'VN',
              extent: [106.6974, 10.7731, 106.6986, 10.7719],
            },
          },
        ],
      }),
      'vn',
    );

    expect(response.query).toBe('Chợ Bến Thành');
    expect(response.attribution).toBe('Data © OpenStreetMap contributors');
    expect(response.results).toHaveLength(1);
    expect(response.results[0]).toMatchObject({
      providerPlaceId: 98765,
      osmType: 'way',
      osmId: 98765,
      name: 'Chợ Bến Thành',
      latitude: 10.7725167,
      longitude: 106.6980203,
      category: 'amenity',
      type: 'marketplace',
      boundingBox: {
        minLatitude: 10.7719,
        minLongitude: 106.6974,
        maxLatitude: 10.7731,
        maxLongitude: 106.6986,
      },
      address: {
        house_number: '1',
        road: 'Lê Lợi',
        suburb: 'Phường Bến Thành',
        city_district: 'Quận 1',
        city: 'Thành phố Hồ Chí Minh',
        state: 'Thành phố Hồ Chí Minh',
        postcode: '700000',
        country: 'Vietnam',
        country_code: 'vn',
      },
    });
    expect(response.results[0].displayName).toContain('Chợ Bến Thành');
    expect(response.results[0].displayName).toContain('1 Lê Lợi');
  });

  it('uses feature name as road when street feature lacks properties.street', () => {
    const response = client().parseResponse(
      'Phan Anh',
      JSON.stringify({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [106.6236, 10.7651] },
            properties: {
              osm_id: 555,
              osm_type: 'W',
              osm_key: 'highway',
              osm_value: 'residential',
              type: 'street',
              name: 'Phan Anh',
              locality: 'Phường Phú Thạnh',
              city: 'Thành phố Hồ Chí Minh',
              countrycode: 'VN',
            },
          },
        ],
      }),
    );

    expect(response.results[0].address).toMatchObject({
      road: 'Phan Anh',
      suburb: 'Phường Phú Thạnh',
      city: 'Thành phố Hồ Chí Minh',
    });
  });

  it('filters out non-matching countryCode results', () => {
    const response = client().parseResponse(
      'Border',
      JSON.stringify({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [106.0, 11.0] },
            properties: { name: 'VN Place', countrycode: 'VN' },
          },
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [105.9, 11.0] },
            properties: { name: 'KH Place', countrycode: 'KH' },
          },
        ],
      }),
      'vn',
    );

    expect(response.results).toHaveLength(1);
    expect(response.results[0].name).toBe('VN Place');
  });

  it('applies default Vietnam bbox when viewport is omitted and caches identical searches', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ type: 'FeatureCollection', features: [] }),
    } as Response);
    const service = client();
    const request = {
      query: '  Ben Thanh  ',
      limit: 3,
      countryCode: 'VN',
    };

    await service.search(request);
    await service.search(request);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('http://photon.test:2322/api?');
    expect(String(url)).toContain('q=Ben+Thanh');
    expect(String(url)).toContain('limit=3');
    expect(String(url)).toContain('bbox=102.14%2C8.18%2C109.46%2C23.39');
  });

  it('uses explicit viewport bbox when provided', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ type: 'FeatureCollection', features: [] }),
    } as Response);

    await client().search({
      query: 'Ben Thanh',
      limit: 5,
      minLatitude: 10.7,
      minLongitude: 106.6,
      maxLatitude: 10.9,
      maxLongitude: 106.8,
    });

    const [url] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('bbox=106.600000%2C10.700000%2C106.800000%2C10.900000');
  });

  it('validates search and reverse inputs before calling upstream', async () => {
    const fetchMock = jest.spyOn(global, 'fetch');
    const service = client();

    await expect(service.search({ query: 'a', limit: 5 })).rejects.toThrow(BadRequestException);
    await expect(service.search({ query: 'Hanoi', limit: 15 })).rejects.toThrow(BadRequestException);
    await expect(
      service.search({ query: 'Hanoi', limit: 5, countryCode: 'VNM' }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.search({
        query: 'Hanoi',
        limit: 5,
        minLatitude: 10.7,
        minLongitude: 106.6,
      }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.search({
        query: 'Hanoi',
        limit: 5,
        minLatitude: 11.0,
        minLongitude: 106.6,
        maxLatitude: 10.7,
        maxLongitude: 106.8,
      }),
    ).rejects.toThrow(BadRequestException);
    await expect(service.reverse(95, 106.7)).rejects.toThrow(BadRequestException);
    await expect(service.reverse(10.7, 200)).rejects.toThrow(BadRequestException);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reverse geocodes coordinates and caches identical lookups', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: { type: 'Point', coordinates: [106.6236012, 10.76505] },
              properties: {
                osm_id: 6736753319,
                osm_type: 'N',
                osm_key: 'place',
                osm_value: 'house',
                housenumber: '186',
                street: 'Phan Anh',
                locality: 'Phường Phú Thạnh',
                city: 'Thành phố Hồ Chí Minh',
                country: 'Việt Nam',
                countrycode: 'VN',
              },
            },
          ],
        }),
    } as Response);

    const service = client();
    const first = await service.reverse(10.765122, 106.6236);
    const second = await service.reverse(10.765122, 106.6236);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'http://photon.test:2322/reverse?lat=10.765122&lon=106.623600',
    );
    expect(first).toMatchObject({
      providerPlaceId: 6736753319,
      osmType: 'node',
      address: {
        house_number: '186',
        road: 'Phan Anh',
        suburb: 'Phường Phú Thạnh',
        city: 'Thành phố Hồ Chí Minh',
      },
    });
    expect(second).toEqual(first);
  });

  it('returns null when reverse geocoding yields zero features', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ type: 'FeatureCollection', features: [] }),
    } as Response);

    await expect(client().reverse(10.7769, 106.7009)).resolves.toBeNull();
  });

  it('throws BadGatewayException on upstream HTTP, network, or malformed JSON errors', async () => {
    const service = client();

    expect(() => service.parseResponse('test', '{')).toThrow(BadGatewayException);
    expect(() => service.parseResponse('test', '{"bad":true}')).toThrow(BadGatewayException);
    expect(() =>
      service.parseResponse(
        'test',
        JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {} }] }),
      ),
    ).toThrow(BadGatewayException);

    jest.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 503,
    } as Response);
    await expect(service.search({ query: 'Hanoi', limit: 5 })).rejects.toThrow(BadGatewayException);

    jest.spyOn(global, 'fetch').mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(service.reverse(10.7769, 106.7009)).rejects.toThrow(BadGatewayException);
  });
});
