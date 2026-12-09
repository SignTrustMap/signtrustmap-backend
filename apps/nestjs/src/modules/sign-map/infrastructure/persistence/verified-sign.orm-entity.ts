import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';
import type { CardinalDirection } from '../../domain/cardinal-direction';

interface PointGeometry {
  type: 'Point';
  coordinates: [number, number];
}

@Entity('verified_traffic_signs')
export class VerifiedSignOrmEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'sign_type_id', type: 'int' })
  signTypeId: number;

  @Column({ name: 'origin_candidate_id', type: 'uuid', unique: true })
  originCandidateId: string;

  @Column({ type: 'geometry', spatialFeatureType: 'Point', srid: 4326 })
  location: PointGeometry;

  @Column({ name: 'traffic_direction', type: 'double precision', nullable: true })
  trafficDirection: number | null;

  @Column({ name: 'cardinal_direction', type: 'varchar', length: 4, nullable: true })
  cardinalDirection: CardinalDirection | null;

  @Column({ name: 'sign_crop_url', type: 'varchar', length: 500 })
  signCropUrl: string;

  @Column({ type: 'varchar', length: 30, default: 'ACTIVE' })
  status: string;

  @Column({ name: 'is_deleted', type: 'boolean', default: false })
  isDeleted: boolean;

  @Column({ name: 'freshness_score', type: 'double precision', default: 1 })
  freshnessScore: number;

  @Column({ name: 'confirmation_count', type: 'int', default: 0 })
  confirmationCount: number;

  @Column({ name: 'last_verified_at', type: 'timestamptz' })
  lastVerifiedAt: Date;

  @Column({ name: 'route_classification_id', type: 'int', nullable: true })
  routeClassificationId: number | null;

  @Column({ name: 'commune_code', type: 'varchar', length: 5, nullable: true })
  communeCode: string | null;

  @Column({ name: 'road_name', type: 'varchar', length: 255, nullable: true })
  roadName: string | null;

  @Column({ name: 'display_address', type: 'text', nullable: true })
  displayAddress: string | null;

  @Column({ name: 'lifetime_multiplier', type: 'float', default: 1.0 })
  lifetimeMultiplier: number;

  @Column({ name: 'effective_lifetime_days', type: 'int', nullable: true })
  effectiveLifetimeDays: number | null;

  @Column({ name: 'degraded_consensus_ratio', type: 'float', nullable: true })
  degradedConsensusRatio: number | null;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
