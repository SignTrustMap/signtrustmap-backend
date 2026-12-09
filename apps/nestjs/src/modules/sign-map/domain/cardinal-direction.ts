export const CARDINAL_DIRECTIONS = [
  'N',
  'NE',
  'E',
  'SE',
  'S',
  'SW',
  'W',
  'NW',
] as const;

export type CardinalDirection = (typeof CARDINAL_DIRECTIONS)[number];

const CARDINAL_TO_BEARING_MAP: Record<CardinalDirection, number> = {
  N: 0,
  NE: 45,
  E: 90,
  SE: 135,
  S: 180,
  SW: 225,
  W: 270,
  NW: 315,
};

/**
 * Normalize an incoming value into one of the 8 canonical cardinal directions,
 * or null if empty/invalid.
 */
export function normalizeCardinalDirection(
  value: unknown,
): CardinalDirection | null {
  if (typeof value !== 'string') return null;
  const upper = value.trim().toUpperCase();
  return (CARDINAL_DIRECTIONS as readonly string[]).includes(upper)
    ? (upper as CardinalDirection)
    : null;
}

/**
 * Map a compass bearing in degrees [0, 360) to the nearest of the 8 cardinal directions.
 */
export function bearingToCardinalDirection(
  bearingDegrees: number | null | undefined,
): CardinalDirection | null {
  if (bearingDegrees == null || !Number.isFinite(bearingDegrees)) return null;
  const normalized = ((bearingDegrees % 360) + 360) % 360;
  const sector = Math.round(normalized / 45) % 8;
  return CARDINAL_DIRECTIONS[sector];
}

/**
 * Convert one of the 8 cardinal directions to its center compass bearing in degrees.
 */
export function cardinalDirectionToBearing(
  cardinal: CardinalDirection | string | null | undefined,
): number | null {
  const normalized = normalizeCardinalDirection(cardinal);
  return normalized ? CARDINAL_TO_BEARING_MAP[normalized] : null;
}
