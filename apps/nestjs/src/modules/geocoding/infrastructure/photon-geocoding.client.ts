import { BadGatewayException, BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  GeocodingBoundingBoxResponse,
  GeocodingResultResponse,
  GeocodingSearchRequest,
  GeocodingSearchResponse,
} from '../domain/geocoding.types';

interface NormalizedSearch extends GeocodingSearchRequest {
  countryCode?: string;
}

interface CacheEntry {
  response: GeocodingSearchResponse;
  expiresAt: number;
}

interface ReverseCacheEntry {
  response: GeocodingResultResponse | null;
  expiresAt: number;
}

type JsonObject = Record<string, unknown>;

@Injectable()
export class PhotonGeocodingClient {
  private static readonly ATTRIBUTION = 'Data © OpenStreetMap contributors';
  private static readonly DEFAULT_VIETNAM_BBOX = '102.14,8.18,109.46,23.39';

  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly maximumCacheEntries: number;
  private readonly defaultBbox: string;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly reverseCache = new Map<string, ReverseCacheEntry>();

  constructor(config: ConfigService) {
    this.baseUrl = config.get<string>('geocoding.photon.baseUrl') ?? 'http://photon:2322';
    this.timeoutMs = config.get<number>('geocoding.photon.timeoutMs') ?? 5_000;
    this.cacheTtlMs = config.get<number>('geocoding.photon.cacheTtlMs') ?? 10 * 60_000;
    this.maximumCacheEntries =
      config.get<number>('geocoding.photon.maximumCacheEntries') ?? 1_000;
    this.defaultBbox =
      config.get<string>('geocoding.photon.defaultBbox') ??
      PhotonGeocodingClient.DEFAULT_VIETNAM_BBOX;
  }

  async search(request: GeocodingSearchRequest): Promise<GeocodingSearchResponse> {
    const search = this.normalize(request);
    const cacheKey = this.cacheKey(search);
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.response;
    }

    const response = await this.fetchResponse(this.searchUrl(search));
    const parsed = this.parseResponse(search.query, response, search.countryCode);
    this.putCache(cacheKey, parsed);
    return parsed;
  }

  async reverse(latitude: number, longitude: number): Promise<GeocodingResultResponse | null> {
    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180
    ) {
      throw new BadRequestException('Valid latitude and longitude are required');
    }

    const cacheKey = `${latitude.toFixed(5)},${longitude.toFixed(5)}`;
    const cached = this.reverseCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.response;
    }

    const response = await this.fetchResponse(this.reverseUrl(latitude, longitude));
    const parsed = this.parseReverseResponse(response);
    this.putReverseCache(cacheKey, parsed);
    return parsed;
  }

  parseReverseResponse(body: string): GeocodingResultResponse | null {
    const features = this.extractFeatures(body);
    if (features.length === 0) {
      return null;
    }
    return this.parseFeature(features[0]);
  }

  parseResponse(
    query: string,
    body: string,
    countryCode?: string,
  ): GeocodingSearchResponse {
    const features = this.extractFeatures(body);
    const normalizedCountry = countryCode?.trim().toLowerCase();
    const results = features
      .map((feature) => this.parseFeature(feature))
      .filter((item) => {
        if (!normalizedCountry) return true;
        const itemCountry = item.address.country_code?.toLowerCase();
        return !itemCountry || itemCountry === normalizedCountry;
      });

    return {
      query,
      attribution: PhotonGeocodingClient.ATTRIBUTION,
      results,
    };
  }

  private extractFeatures(body: string): unknown[] {
    let root: unknown;
    try {
      root = JSON.parse(body);
    } catch {
      throw new BadGatewayException('Photon geocoding service returned invalid JSON');
    }

    if (!this.isObject(root) || !Array.isArray(root.features)) {
      throw new BadGatewayException('Photon geocoding service returned an invalid response');
    }
    return root.features;
  }

  private async fetchResponse(url: URL): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(url, {
        headers: {
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new BadGatewayException(
          `Photon geocoding service returned HTTP ${response.status}`,
        );
      }
      return await response.text();
    } catch (error) {
      if (error instanceof BadGatewayException) throw error;
      if (controller.signal.aborted) {
        throw new BadGatewayException('Photon geocoding request was interrupted');
      }
      throw new BadGatewayException('Photon geocoding service is unavailable');
    } finally {
      clearTimeout(timeout);
    }
  }

  private parseFeature(value: unknown): GeocodingResultResponse {
    if (!this.isObject(value)) {
      throw new BadGatewayException('Photon geocoding service returned an invalid response');
    }

    const geometry = value.geometry;
    if (!this.isObject(geometry) || !Array.isArray(geometry.coordinates) || geometry.coordinates.length < 2) {
      throw new BadGatewayException('Photon feature is missing coordinates');
    }

    const longitude = this.requiredNumber(geometry.coordinates[0], 'geometry.coordinates[0]');
    const latitude = this.requiredNumber(geometry.coordinates[1], 'geometry.coordinates[1]');
    const props = this.isObject(value.properties) ? value.properties : {};

    const osmId = props.osm_id == null ? null : this.optionalNumber(props.osm_id);
    const name = this.textOrNull(props.name);
    const address = this.normalizeAddress(props, name);
    const displayName = this.buildDisplayName(name, address);

    return {
      providerPlaceId: osmId ?? 0,
      osmType: this.normalizeOsmType(props.osm_type),
      osmId,
      name,
      displayName,
      latitude,
      longitude,
      category: this.textOrNull(props.osm_key),
      type: this.textOrNull(props.osm_value) ?? this.textOrNull(props.type),
      importance: props.importance == null ? null : this.optionalNumber(props.importance),
      boundingBox: this.boundingBox(props.extent),
      address,
    };
  }

  private normalizeOsmType(value: unknown): string | null {
    const raw = this.textOrNull(value);
    if (!raw) return null;
    const upper = raw.toUpperCase();
    if (upper === 'N') return 'node';
    if (upper === 'W') return 'way';
    if (upper === 'R') return 'relation';
    return raw.toLowerCase();
  }

  private normalizeAddress(
    props: JsonObject,
    name: string | null,
  ): Readonly<Record<string, string>> {
    const address: Record<string, string> = {};

    const houseNumber = this.textOrNull(props.housenumber);
    const street =
      this.textOrNull(props.street) ??
      ((this.textOrNull(props.type) === 'street' || this.textOrNull(props.osm_key) === 'highway')
        ? name
        : null);
    const suburb = this.textOrNull(props.locality) ?? this.textOrNull(props.suburb);
    const cityDistrict = this.textOrNull(props.district);
    const city = this.textOrNull(props.city);
    const county = this.textOrNull(props.county);
    const state = this.textOrNull(props.state);
    const postcode = this.textOrNull(props.postcode);
    const country = this.textOrNull(props.country);
    const countryCode = this.textOrNull(props.countrycode)?.toLowerCase() ?? null;

    if (houseNumber) address.house_number = houseNumber;
    if (street) address.road = street;
    if (suburb) address.suburb = suburb;
    if (cityDistrict) address.city_district = cityDistrict;
    if (city) address.city = city;
    if (county) address.county = county;
    if (state) address.state = state;
    if (postcode) address.postcode = postcode;
    if (country) address.country = country;
    if (countryCode) address.country_code = countryCode;

    return address;
  }

  private buildDisplayName(
    name: string | null,
    address: Readonly<Record<string, string>>,
  ): string | null {
    const parts: string[] = [];
    const pushUnique = (val: string | undefined | null) => {
      const trimmed = val?.trim();
      if (!trimmed) return;
      const lower = trimmed.toLowerCase();
      if (!parts.some((existing) => existing.toLowerCase() === lower)) {
        parts.push(trimmed);
      }
    };

    const streetPart =
      address.house_number && address.road
        ? `${address.house_number} ${address.road}`
        : address.road;

    if (
      name &&
      name.toLowerCase() !== address.road?.toLowerCase() &&
      name.toLowerCase() !== streetPart?.toLowerCase()
    ) {
      pushUnique(name);
    }

    pushUnique(streetPart);
    pushUnique(address.suburb);
    pushUnique(address.city_district);
    pushUnique(address.city ?? address.county);
    pushUnique(address.state);
    pushUnique(address.country);

    return parts.length > 0 ? parts.join(', ') : null;
  }

  private boundingBox(value: unknown): GeocodingBoundingBoxResponse | null {
    if (!Array.isArray(value) || value.length < 4) return null;
    const nums = value.slice(0, 4).map((coord) => this.optionalNumber(coord));
    if (nums.some((n) => n === null)) return null;
    const [lon1, lat1, lon2, lat2] = nums as number[];
    return {
      minLatitude: Math.min(lat1, lat2),
      minLongitude: Math.min(lon1, lon2),
      maxLatitude: Math.max(lat1, lat2),
      maxLongitude: Math.max(lon1, lon2),
    };
  }

  private normalize(request: GeocodingSearchRequest): NormalizedSearch {
    const query = request.query?.trim() ?? '';
    if (query.length < 2 || query.length > 200) {
      throw new BadRequestException('Geocoding query must contain between 2 and 200 characters');
    }
    if (!Number.isInteger(request.limit) || request.limit < 1 || request.limit > 10) {
      throw new BadRequestException('Geocoding result limit must be between 1 and 10');
    }

    const countryCode = request.countryCode?.trim().toLowerCase();
    if (countryCode && !/^[a-z]{2}$/.test(countryCode)) {
      throw new BadRequestException('Country code must contain exactly two letters');
    }

    const viewport = [
      request.minLatitude,
      request.minLongitude,
      request.maxLatitude,
      request.maxLongitude,
    ];
    const suppliedViewportValues = viewport.filter((value) => value != null).length;
    if (suppliedViewportValues !== 0 && suppliedViewportValues !== 4) {
      throw new BadRequestException('Provide all four viewport values or omit all of them');
    }
    if (
      suppliedViewportValues === 4 &&
      (request.minLatitude! >= request.maxLatitude! ||
        request.minLongitude! >= request.maxLongitude!)
    ) {
      throw new BadRequestException('Viewport minimum values must be less than maximum values');
    }

    return { ...request, query, countryCode: countryCode || undefined };
  }

  private searchUrl(search: NormalizedSearch): URL {
    const url = new URL(`${this.baseUrl.replace(/\/$/, '')}/api`);
    url.searchParams.set('q', search.query);
    url.searchParams.set('limit', String(search.limit));

    if (search.minLatitude != null) {
      url.searchParams.set(
        'bbox',
        [search.minLongitude, search.minLatitude, search.maxLongitude, search.maxLatitude]
          .map((coordinate) => coordinate!.toFixed(6))
          .join(','),
      );
    } else if ((!search.countryCode || search.countryCode === 'vn') && this.defaultBbox.trim()) {
      url.searchParams.set('bbox', this.defaultBbox.trim());
    }

    return url;
  }

  private reverseUrl(latitude: number, longitude: number): URL {
    const url = new URL(`${this.baseUrl.replace(/\/$/, '')}/reverse`);
    url.searchParams.set('lat', latitude.toFixed(6));
    url.searchParams.set('lon', longitude.toFixed(6));
    return url;
  }

  private putCache(key: string, response: GeocodingSearchResponse): void {
    const now = Date.now();
    for (const [cacheKey, entry] of this.cache) {
      if (entry.expiresAt <= now) this.cache.delete(cacheKey);
    }
    if (this.cache.size >= this.maximumCacheEntries) {
      const oldestKey = this.cache.keys().next().value as string | undefined;
      if (oldestKey) this.cache.delete(oldestKey);
    }
    this.cache.set(key, { response, expiresAt: now + this.cacheTtlMs });
  }

  private putReverseCache(key: string, response: GeocodingResultResponse | null): void {
    const now = Date.now();
    for (const [cacheKey, entry] of this.reverseCache) {
      if (entry.expiresAt <= now) this.reverseCache.delete(cacheKey);
    }
    if (this.reverseCache.size >= this.maximumCacheEntries) {
      const oldestKey = this.reverseCache.keys().next().value as string | undefined;
      if (oldestKey) this.reverseCache.delete(oldestKey);
    }
    this.reverseCache.set(key, { response, expiresAt: now + this.cacheTtlMs });
  }

  private cacheKey(search: NormalizedSearch): string {
    return JSON.stringify([
      search.query.toLowerCase(),
      search.limit,
      search.countryCode ?? null,
      search.minLatitude ?? null,
      search.minLongitude ?? null,
      search.maxLatitude ?? null,
      search.maxLongitude ?? null,
    ]);
  }

  private requiredNumber(value: unknown, field: string): number {
    if (value == null || (typeof value === 'string' && !value.trim())) {
      throw new BadGatewayException(`Photon result is missing ${field}`);
    }
    if (!['string', 'number'].includes(typeof value)) {
      throw new BadGatewayException(`Photon result has invalid ${field}`);
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
      throw new BadGatewayException(`Photon result has invalid ${field}`);
    }
    return parsed;
  }

  private optionalNumber(value: unknown): number | null {
    if (
      value == null ||
      !['string', 'number'].includes(typeof value) ||
      (typeof value === 'string' && !value.trim())
    ) {
      return null;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  private textOrNull(value: unknown): string | null {
    if (value == null || !['string', 'number', 'boolean'].includes(typeof value)) return null;
    const text = String(value).trim();
    return text || null;
  }

  private isObject(value: unknown): value is JsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}
