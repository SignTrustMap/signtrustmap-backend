import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GeocodingSearchRequest } from '../domain/geocoding.types';
import { NominatimGeocodingClient } from '../infrastructure/nominatim-geocoding.client';
import { PhotonGeocodingClient } from '../infrastructure/photon-geocoding.client';

@Injectable()
export class GeocodingService {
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
}
