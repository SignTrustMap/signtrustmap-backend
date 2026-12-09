import { formatCanonicalRoadName, isCleanVietnameseRoadName } from './road-name-formatter';
import { RoadAxisOption } from './spatial-admin.types';

export interface RawNearbyRoadRow {
  name?: string | null;
  ref?: string | null;
  highway?: string | null;
  distance_meters?: number | string | null;
  bearing_degrees?: number | string | null;
}

export interface ResolvedRoadContext {
  roadName: string | null;
  roadBearingDegrees: number | null;
  roadAxisBearings: [number, number] | null;
  nearbyRoadAxes: RoadAxisOption[];
}

export const ROAD_AXIS_MAX_DISTANCE_METERS = 45;
export const ROAD_AXIS_DISTINCT_ANGLE_DEGREES = 20;
export const ROAD_AXIS_MAX_OPTIONS = 2;

const NON_VEHICULAR_HIGHWAYS = new Set([
  'footway',
  'steps',
  'path',
  'cycleway',
  'pedestrian',
  'bridleway',
  'corridor',
]);

/**
 * Canonicalizes a road axis bearing into [0, 179] and its opposite [180, 359]
 * so the two directions along a road are deterministic regardless of OSM way digitization order.
 */
export function canonicalizeRoadAxisBearing(rawBearingDegrees: number): [number, number] {
  const normalized = ((Math.round(rawBearingDegrees) % 360) + 360) % 360;
  const primary = normalized % 180;
  return [primary, primary + 180];
}

/**
 * Returns the smallest angular difference between two undirected road axes (0..90 degrees).
 */
export function axisAngularDifference(firstBearing: number, secondBearing: number): number {
  const a = ((firstBearing % 180) + 180) % 180;
  const b = ((secondBearing % 180) + 180) % 180;
  const diff = Math.abs(a - b);
  return Math.min(diff, 180 - diff);
}

function parseFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveCleanRoadName(name?: string | null): string | null {
  if (!name) return null;
  const canonical = formatCanonicalRoadName(name);
  if (canonical && isCleanVietnameseRoadName(canonical)) {
    return canonical;
  }
  return null;
}

function isVehicularHighway(highway?: string | null): boolean {
  if (!highway) return true;
  return !NON_VEHICULAR_HIGHWAYS.has(highway.trim().toLowerCase());
}

/**
 * Extracts the nearest clean road name and up to 2 distinct nearby road axes
 * from PostGIS osm_roads rows ordered by proximity.
 */
export function extractRoadContextFromRows(rows: RawNearbyRoadRow[]): ResolvedRoadContext {
  let roadName: string | null = null;

  for (const row of rows) {
    const clean = resolveCleanRoadName(row.name);
    if (clean) {
      roadName = clean;
      break;
    }
  }

  const eligibleRows = rows.filter((row) => {
    const bearing = parseFiniteNumber(row.bearing_degrees);
    if (bearing === null) return false;
    const dist = parseFiniteNumber(row.distance_meters);
    if (dist !== null && dist > ROAD_AXIS_MAX_DISTANCE_METERS) return false;
    return true;
  });

  const vehicularRows = eligibleRows.filter((row) => isVehicularHighway(row.highway));
  const candidateRows = vehicularRows.length > 0 ? vehicularRows : eligibleRows;

  const nearbyRoadAxes: RoadAxisOption[] = [];

  for (const row of candidateRows) {
    const rawBearing = parseFiniteNumber(row.bearing_degrees);
    if (rawBearing === null) continue;

    const [bearingDegrees, oppositeBearingDegrees] = canonicalizeRoadAxisBearing(rawBearing);
    const isDuplicateAxis = nearbyRoadAxes.some(
      (existing) =>
        axisAngularDifference(existing.bearingDegrees, bearingDegrees) <
        ROAD_AXIS_DISTINCT_ANGLE_DEGREES,
    );
    if (isDuplicateAxis) continue;

    const dist = parseFiniteNumber(row.distance_meters);
    nearbyRoadAxes.push({
      roadName: resolveCleanRoadName(row.name),
      highway: row.highway ?? null,
      bearingDegrees,
      oppositeBearingDegrees,
      distanceMeters: dist !== null ? Math.round(dist * 10) / 10 : 0,
    });

    if (nearbyRoadAxes.length >= ROAD_AXIS_MAX_OPTIONS) {
      break;
    }
  }

  const primaryAxis = nearbyRoadAxes[0] ?? null;

  return {
    roadName,
    roadBearingDegrees: primaryAxis ? primaryAxis.bearingDegrees : null,
    roadAxisBearings: primaryAxis
      ? [primaryAxis.bearingDegrees, primaryAxis.oppositeBearingDegrees]
      : null,
    nearbyRoadAxes,
  };
}
