import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  GeocodingResultResponse,
  GeocodingSearchRequest,
  ResolvedReverseAddress,
} from '../domain/geocoding.types';
import { NominatimGeocodingClient } from '../infrastructure/nominatim-geocoding.client';
import { PhotonGeocodingClient } from '../infrastructure/photon-geocoding.client';

@Injectable()
export class GeocodingService {
  private readonly logger = new Logger(GeocodingService.name);
  private readonly provider: 'photon' | 'nominatim';

  constructor(
    private readonly photon: PhotonGeocodingClient,
    private readonly nominatim: NominatimGeocodingClient,
    @Optional() config?: ConfigService,
  ) {
    const configured = config?.get<string>('geocoding.provider')?.trim().toLowerCase();
    this.provider = configured === 'nominatim' ? 'nominatim' : 'photon';
  }

  search(request: GeocodingSearchRequest) {
    return this.provider === 'nominatim'
      ? this.nominatim.search(request)
      : this.photon.search(request);
  }

  reverse(latitude: number, longitude: number) {
    return this.provider === 'nominatim'
      ? this.nominatim.reverse(latitude, longitude)
      : this.photon.reverse(latitude, longitude);
  }

  async reverseAddress(
    latitude: number,
    longitude: number,
  ): Promise<ResolvedReverseAddress | null> {
    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180
    ) {
      return null;
    }

    try {
      const result = await this.reverse(latitude, longitude);
      return this.formatReverseAddress(result);
    } catch (err: any) {
      this.logger.warn(
        `Reverse geocoding failed for (${latitude.toFixed(5)}, ${longitude.toFixed(5)}): ${err?.message ?? err}`,
      );
      return null;
    }
  }

  formatReverseAddress(
    place: GeocodingResultResponse | null,
  ): ResolvedReverseAddress | null {
    if (!place) {
      return null;
    }

    const addr = place.address ?? {};
    const houseNumber = addr.house_number?.trim() || '';
    const road =
      addr.road?.trim() ||
      addr.pedestrian?.trim() ||
      addr.footway?.trim() ||
      addr.path?.trim() ||
      addr.residential?.trim() ||
      '';
    const roadName = road || place.name?.trim() || null;
    const streetPart = houseNumber && road ? `${houseNumber} ${road}` : road;

    const ward =
      addr.suburb?.trim() ||
      addr.quarter?.trim() ||
      addr.village?.trim() ||
      addr.town?.trim() ||
      '';
    const district = addr.city_district?.trim() || '';
    const city =
      addr.city?.trim() ||
      addr.state?.trim() ||
      addr.province?.trim() ||
      addr.county?.trim() ||
      '';

    const parts: string[] = [];
    const pushUnique = (val: string) => {
      const trimmed = val.trim();
      if (!trimmed) return;
      const lower = trimmed.toLowerCase();
      if (!parts.some((existing) => existing.toLowerCase() === lower)) {
        parts.push(trimmed);
      }
    };

    pushUnique(streetPart);
    pushUnique(ward);
    pushUnique(district);
    pushUnique(city);

    const displayAddress =
      parts.length > 0 ? parts.join(', ') : place.displayName?.trim() || null;

    return {
      displayAddress,
      roadName,
      displayName: place.displayName?.trim() || displayAddress,
      address: addr,
    };
  }
}
