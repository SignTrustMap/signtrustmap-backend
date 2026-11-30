import { SelectQueryBuilder } from 'typeorm';
import { SpatialQueryHelper } from './spatial-query.helper';

describe('SpatialQueryHelper', () => {
  it('applies ST_DWithin with default and custom parameter prefixes', () => {
    const qb = {
      andWhere: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
    } as unknown as SelectQueryBuilder<Record<string, unknown>>;

    const resDefault = SpatialQueryHelper.andWhereDWithin(qb, 's.location', 106.7, 10.8, 250);
    expect(resDefault).toBe(qb);
    expect(qb.andWhere).toHaveBeenCalledWith(
      'ST_DWithin(s.location::geography, ST_SetSRID(ST_MakePoint(:spatialLon, :spatialLat), 4326)::geography, :spatialRadius)',
      { spatialLon: 106.7, spatialLat: 10.8, spatialRadius: 250 },
    );

    SpatialQueryHelper.andWhereDWithin(qb, 'cge.sign_location', 105.8, 21.0, 500, 'near');
    expect(qb.andWhere).toHaveBeenLastCalledWith(
      'ST_DWithin(cge.sign_location::geography, ST_SetSRID(ST_MakePoint(:nearLon, :nearLat), 4326)::geography, :nearRadius)',
      { nearLon: 105.8, nearLat: 21.0, nearRadius: 500 },
    );
  });

  it('adds ST_X and ST_Y coordinate selects with default and custom aliases', () => {
    const qb = {
      andWhere: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
    } as unknown as SelectQueryBuilder<Record<string, unknown>>;

    SpatialQueryHelper.addCoordinateSelects(qb, 'v.location');
    expect(qb.addSelect).toHaveBeenNthCalledWith(1, 'ST_X(v.location::geometry)', 'longitude');
    expect(qb.addSelect).toHaveBeenNthCalledWith(2, 'ST_Y(v.location::geometry)', 'latitude');

    SpatialQueryHelper.addCoordinateSelects(qb, 'v.location', 'lon', 'lat');
    expect(qb.addSelect).toHaveBeenNthCalledWith(3, 'ST_X(v.location::geometry)', 'lon');
    expect(qb.addSelect).toHaveBeenNthCalledWith(4, 'ST_Y(v.location::geometry)', 'lat');
  });

  it('formats ST_SetSRID(ST_MakePoint(...)) fragment', () => {
    expect(SpatialQueryHelper.makePointSql('$1', '$2')).toBe(
      'ST_SetSRID(ST_MakePoint($1, $2), 4326)',
    );
  });
});
