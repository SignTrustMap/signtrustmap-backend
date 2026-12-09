import {
  bearingToCardinalDirection,
  CARDINAL_DIRECTIONS,
  cardinalDirectionToBearing,
  normalizeCardinalDirection,
} from './cardinal-direction';

describe('cardinal-direction helpers', () => {
  it('maps 8 cardinal directions to center bearings and back', () => {
    const expectedBearings = [0, 45, 90, 135, 180, 225, 270, 315];
    CARDINAL_DIRECTIONS.forEach((dir, idx) => {
      expect(cardinalDirectionToBearing(dir)).toBe(expectedBearings[idx]);
      expect(bearingToCardinalDirection(expectedBearings[idx])).toBe(dir);
    });
  });

  it('maps boundary bearing angles to the nearest 8 cardinal sector', () => {
    expect(bearingToCardinalDirection(0)).toBe('N');
    expect(bearingToCardinalDirection(22)).toBe('N');
    expect(bearingToCardinalDirection(23)).toBe('NE');
    expect(bearingToCardinalDirection(337)).toBe('NW');
    expect(bearingToCardinalDirection(338)).toBe('N');
    expect(bearingToCardinalDirection(359.9)).toBe('N');
    expect(bearingToCardinalDirection(-45)).toBe('NW');
    expect(bearingToCardinalDirection(null)).toBeNull();
    expect(bearingToCardinalDirection(undefined)).toBeNull();
  });

  it('normalizes case and whitespace and rejects invalid values', () => {
    expect(normalizeCardinalDirection(' ne ')).toBe('NE');
    expect(normalizeCardinalDirection('sw')).toBe('SW');
    expect(normalizeCardinalDirection('NORTH')).toBeNull();
    expect(normalizeCardinalDirection('')).toBeNull();
    expect(normalizeCardinalDirection(null)).toBeNull();
  });
});
