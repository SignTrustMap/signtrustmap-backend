import {
  axisAngularDifference,
  canonicalizeRoadAxisBearing,
  extractRoadContextFromRows,
} from './road-axis';

describe('road-axis domain helpers', () => {
  describe('canonicalizeRoadAxisBearing', () => {
    it('keeps bearings in [0, 179] as primary and adds 180 for opposite', () => {
      expect(canonicalizeRoadAxisBearing(42.4)).toEqual([42, 222]);
      expect(canonicalizeRoadAxisBearing(0)).toEqual([0, 180]);
      expect(canonicalizeRoadAxisBearing(179.4)).toEqual([179, 359]);
    });

    it('folds bearings in [180, 359] back to [0, 179] deterministically', () => {
      expect(canonicalizeRoadAxisBearing(222.2)).toEqual([42, 222]);
      expect(canonicalizeRoadAxisBearing(180)).toEqual([0, 180]);
      expect(canonicalizeRoadAxisBearing(359.7)).toEqual([0, 180]);
      expect(canonicalizeRoadAxisBearing(-45)).toEqual([135, 315]);
    });
  });

  describe('axisAngularDifference', () => {
    it('computes smallest undirected axis difference modulo 180', () => {
      expect(axisAngularDifference(10, 190)).toBe(0);
      expect(axisAngularDifference(5, 175)).toBe(10);
      expect(axisAngularDifference(0, 90)).toBe(90);
      expect(axisAngularDifference(42, 132)).toBe(90);
    });
  });

  describe('extractRoadContextFromRows', () => {
    it('extracts road name and up to 2 distinct road axes near an intersection', () => {
      const ctx = extractRoadContextFromRows([
        {
          name: 'Đường Võ Văn Ngân',
          highway: 'primary',
          distance_meters: 4.2,
          bearing_degrees: 222.3,
        },
        {
          // Same road (opposite carriageway / parallel segment within 20 degrees) -> deduplicated
          name: 'Đường Võ Văn Ngân',
          highway: 'primary',
          distance_meters: 9.8,
          bearing_degrees: 45.1,
        },
        {
          // Intersecting cross street -> kept as second axis option
          name: 'Đường Đặng Văn Bi',
          highway: 'secondary',
          distance_meters: 14.6,
          bearing_degrees: 131.8,
        },
        {
          // Third distinct road -> capped at 2 options
          name: 'Hẻm 12',
          highway: 'residential',
          distance_meters: 22.0,
          bearing_degrees: 88.0,
        },
      ]);

      expect(ctx.roadName).toBe('Đường Võ Văn Ngân');
      expect(ctx.roadBearingDegrees).toBe(42);
      expect(ctx.roadAxisBearings).toEqual([42, 222]);
      expect(ctx.nearbyRoadAxes).toEqual([
        {
          roadName: 'Đường Võ Văn Ngân',
          highway: 'primary',
          bearingDegrees: 42,
          oppositeBearingDegrees: 222,
          distanceMeters: 4.2,
        },
        {
          roadName: 'Đường Đặng Văn Bi',
          highway: 'secondary',
          bearingDegrees: 132,
          oppositeBearingDegrees: 312,
          distanceMeters: 14.6,
        },
      ]);
    });

    it('still computes road axis for unnamed roads while keeping roadName null', () => {
      const ctx = extractRoadContextFromRows([
        {
          name: null,
          highway: 'service',
          distance_meters: 6.5,
          bearing_degrees: 270.4,
        },
      ]);

      expect(ctx.roadName).toBeNull();
      expect(ctx.roadBearingDegrees).toBe(90);
      expect(ctx.roadAxisBearings).toEqual([90, 270]);
      expect(ctx.nearbyRoadAxes).toHaveLength(1);
    });

    it('ignores road axes beyond 45m while still resolving roadName within 0.002 deg', () => {
      const ctx = extractRoadContextFromRows([
        {
          name: 'Xa lộ Hà Nội',
          highway: 'trunk',
          distance_meters: 82.5,
          bearing_degrees: 60.0,
        },
      ]);

      expect(ctx.roadName).toBe('Xa lộ Hà Nội');
      expect(ctx.roadBearingDegrees).toBeNull();
      expect(ctx.roadAxisBearings).toBeNull();
      expect(ctx.nearbyRoadAxes).toEqual([]);
    });

    it('prefers vehicular roads over footways when both are nearby', () => {
      const ctx = extractRoadContextFromRows([
        {
          name: null,
          highway: 'footway',
          distance_meters: 2.1,
          bearing_degrees: 15.0,
        },
        {
          name: 'Đường D1',
          highway: 'secondary',
          distance_meters: 7.4,
          bearing_degrees: 105.0,
        },
      ]);

      expect(ctx.roadName).toBe('Đường D1');
      expect(ctx.roadBearingDegrees).toBe(105);
      expect(ctx.roadAxisBearings).toEqual([105, 285]);
      expect(ctx.nearbyRoadAxes).toHaveLength(1);
    });
  });
});
