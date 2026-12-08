import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, QueryFailedError, Repository, MoreThanOrEqual } from 'typeorm';
import { CatalogService } from '../../catalog/catalog.service';
import {
  VERIFIED_SIGN_REPOSITORY,
  VerifiedSignRepository,
} from '../domain/verified-sign.repository';
import {
  ConfirmSignRequest,
  ConfirmSignResponse,
  CreateVerifiedSignRequest,
  NearbySignCandidate,
  UpdateVerifiedSign,
  VerifiedSign,
} from '../domain/verified-sign';
import { calculateConfirmationReward } from '../domain/sign-freshness';
import {
  bearingToCardinalDirection,
  cardinalDirectionToBearing,
  normalizeCardinalDirection,
} from '../domain/cardinal-direction';
import { WalletService } from '../../wallet/application/wallet.service';
import { TransactionType } from '../../wallet/infrastructure/persistence/credit-transaction.entity';
import { RevalidationService } from '../../revalidation/application/revalidation.service';
import { TaskPriority } from '../../revalidation/infrastructure/persistence/revalidation-task.entity';
import { SpatialAdminService } from '../../spatial-admin/application/spatial-admin.service';
import { SystemParametersService } from '../../system-parameters/system-parameters.service';
import { SignConfirmationEntity } from '../infrastructure/persistence/sign-confirmation.entity';
import { SignLifecycleEvent } from '../infrastructure/persistence/sign-lifecycle-event.entity';
import { VerifiedSignOrmEntity } from '../infrastructure/persistence/verified-sign.orm-entity';

interface PostgreSqlError {
  code?: string;
  constraint?: string;
}

@Injectable()
export class VerifiedSignService {
  private readonly logger = new Logger(VerifiedSignService.name);

  constructor(
    @Inject(VERIFIED_SIGN_REPOSITORY)
    private readonly repository: VerifiedSignRepository,
    private readonly catalog: CatalogService,
    @Optional()
    private readonly dataSource?: DataSource,
    @Optional()
    private readonly walletService?: WalletService,
    @Optional()
    private readonly revalidationService?: RevalidationService,
    @Optional()
    private readonly spatialAdminService?: SpatialAdminService,
    @Optional()
    @InjectRepository(SignConfirmationEntity)
    private readonly confirmationRepo?: Repository<SignConfirmationEntity>,
    @Optional()
    @InjectRepository(SignLifecycleEvent)
    private readonly lifecycleRepo?: Repository<SignLifecycleEvent>,
    @Optional()
    @InjectRepository(VerifiedSignOrmEntity)
    private readonly verifiedSignOrmRepo?: Repository<VerifiedSignOrmEntity>,
    @Optional()
    private readonly paramService?: SystemParametersService,
  ) {}

  async create(request: CreateVerifiedSignRequest): Promise<VerifiedSign> {
    await this.requireActiveSignType(request.signTypeId);
    try {
      let communeCode = request.communeCode ?? null;
      let roadName = request.roadName ?? null;
      let displayAddress = request.displayAddress ?? null;

      if (!displayAddress && this.spatialAdminService) {
        try {
          const resolved = await this.spatialAdminService.resolveLocation(
            request.latitude,
            request.longitude,
          );
          communeCode = resolved.communeCode && resolved.communeCode !== '00000' ? resolved.communeCode : null;
          roadName = resolved.roadName;
          displayAddress = resolved.displayAddress;
        } catch (spatialErr: any) {
          this.logger.warn(`Failed to resolve spatial address for sign: ${spatialErr?.message}`);
        }
      }

      const resolvedCardinal =
        request.cardinalDirection !== undefined
          ? normalizeCardinalDirection(request.cardinalDirection)
          : bearingToCardinalDirection(request.trafficDirection);
      const resolvedTrafficDirection =
        request.trafficDirection !== undefined
          ? request.trafficDirection
          : cardinalDirectionToBearing(resolvedCardinal);

      return await this.repository.create({
        signTypeId: request.signTypeId,
        originCandidateId: request.originCandidateId,
        latitude: request.latitude,
        longitude: request.longitude,
        trafficDirection: resolvedTrafficDirection ?? null,
        cardinalDirection: resolvedCardinal ?? null,
        signCropUrl: request.signCropUrl.trim(),
        lastVerifiedAt: request.lastVerifiedAt ?? new Date(),
        communeCode,
        roadName,
        displayAddress,
      });
    } catch (error) {
      this.rethrowConstraintError(error, request.originCandidateId);
    }
  }

  async update(id: string, request: UpdateVerifiedSign): Promise<VerifiedSign> {
    if ((request.latitude == null) !== (request.longitude == null)) {
      throw new BadRequestException('Latitude and longitude must be updated together');
    }
    if (request.signTypeId != null) {
      await this.requireActiveSignType(request.signTypeId);
    }
    const changes: UpdateVerifiedSign = {};
    if (request.signTypeId != null) changes.signTypeId = request.signTypeId;
    if (request.latitude != null && request.longitude != null) {
      changes.latitude = request.latitude;
      changes.longitude = request.longitude;
      if (request.displayAddress === undefined && this.spatialAdminService) {
        try {
          const resolved = await this.spatialAdminService.resolveLocation(
            request.latitude,
            request.longitude,
          );
          changes.communeCode = resolved.communeCode;
          changes.roadName = resolved.roadName;
          changes.displayAddress = resolved.displayAddress;
        } catch (spatialErr: any) {
          this.logger.warn(`Failed to resolve spatial address on update: ${spatialErr?.message}`);
        }
      }
    }
    if (request.communeCode !== undefined) changes.communeCode = request.communeCode;
    if (request.roadName !== undefined) changes.roadName = request.roadName;
    if (request.displayAddress !== undefined) changes.displayAddress = request.displayAddress;
    if (request.trafficDirection !== undefined) {
      changes.trafficDirection = request.trafficDirection;
      if (request.cardinalDirection === undefined) {
        changes.cardinalDirection = bearingToCardinalDirection(request.trafficDirection);
      }
    }
    if (request.cardinalDirection !== undefined) {
      const normalizedCardinal =
        request.cardinalDirection === null
          ? null
          : normalizeCardinalDirection(request.cardinalDirection);
      changes.cardinalDirection = normalizedCardinal;
      if (request.trafficDirection === undefined) {
        changes.trafficDirection =
          normalizedCardinal === null ? null : cardinalDirectionToBearing(normalizedCardinal);
      }
    }
    if (request.signCropUrl != null) changes.signCropUrl = request.signCropUrl.trim();
    if (request.lastVerifiedAt != null) changes.lastVerifiedAt = request.lastVerifiedAt;
    if (request.status != null) changes.status = request.status;

    const updated = await this.repository.update(id, changes);
    if (!updated) throw new NotFoundException(`Verified sign ${id} was not found`);
    return updated;
  }

  async findInBounds(
    minLatitude: number,
    minLongitude: number,
    maxLatitude: number,
    maxLongitude: number,
    limit: number,
  ) {
    if (minLatitude >= maxLatitude || minLongitude >= maxLongitude) {
      throw new BadRequestException('Minimum bounds must be less than maximum bounds');
    }
    const signs = await this.repository.findActiveInBounds(
      minLatitude,
      minLongitude,
      maxLatitude,
      maxLongitude,
      limit,
    );
    return { signs, count: signs.length };
  }

  async findNearbyCandidates(
    latitude: number,
    longitude: number,
    radiusMeters = 20,
    headingDegrees?: number,
  ): Promise<{ candidates: NearbySignCandidate[]; count: number }> {
    if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      throw new BadRequestException('Invalid latitude or longitude coordinates');
    }
    const radius = Math.min(Math.max(1, radiusMeters), 100);
    const candidates = await this.repository.findNearbyCandidates(
      latitude,
      longitude,
      radius,
      headingDegrees,
    );
    return { candidates, count: candidates.length };
  }

  async confirmSign(
    userId: string,
    signId: string,
    request: ConfirmSignRequest,
  ): Promise<ConfirmSignResponse> {
    const sign = await this.repository.findById(signId);
    if (!sign) {
      throw new NotFoundException(`Verified sign ${signId} was not found`);
    }

    if (!this.dataSource) {
      throw new Error('DataSource is not configured in VerifiedSignService');
    }

    if (request.isPresent) {
      // 7-day user cooldown for same sign confirmation
      const cooldownCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      let cooldownActive = false;
      if (this.confirmationRepo && typeof this.confirmationRepo.findOne === 'function') {
        try {
          const recent = await this.confirmationRepo.findOne({
            where: {
              signId,
              userId,
              createdAt: MoreThanOrEqual(cooldownCutoff),
            },
            select: ['id'],
          });
          cooldownActive = !!recent;
        } catch {}
      }
      if (!cooldownActive && typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const recentRows: any[] = await this.dataSource.query(
          `SELECT id FROM sign_confirmations
           WHERE sign_id = $1 AND user_id = $2 AND created_at >= $3
           LIMIT 1`,
          [signId, userId, cooldownCutoff],
        );
        cooldownActive = recentRows.length > 0;
      }

      const creditsAwarded = cooldownActive
        ? 0
        : calculateConfirmationReward(sign.lastVerifiedAt, sign.createdAt);

      // Update verified traffic sign freshness score and confirmation count
      if (this.verifiedSignOrmRepo && typeof this.verifiedSignOrmRepo.createQueryBuilder === 'function') {
        try {
          await this.verifiedSignOrmRepo
            .createQueryBuilder()
            .update(VerifiedSignOrmEntity)
            .set({
              lastVerifiedAt: new Date(),
              freshnessScore: 1,
              confirmationCount: () => 'COALESCE(confirmation_count, 0) + 1',
              updatedAt: new Date(),
            })
            .where('id = :signId', { signId })
            .execute();
        } catch {
          if (typeof this.dataSource?.query === 'function') {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            await this.dataSource.query(
              `UPDATE verified_traffic_signs
               SET last_verified_at = NOW(),
                   freshness_score = 1,
                   confirmation_count = COALESCE(confirmation_count, 0) + 1,
                   updated_at = NOW()
               WHERE id = $1`,
              [signId],
            );
          }
        }
      } else if (typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await this.dataSource.query(
          `UPDATE verified_traffic_signs
           SET last_verified_at = NOW(),
               freshness_score = 1,
               confirmation_count = COALESCE(confirmation_count, 0) + 1,
               updated_at = NOW()
           WHERE id = $1`,
          [signId],
        );
      }

      // Record confirmation record
      if (this.confirmationRepo && typeof this.confirmationRepo.save === 'function') {
        try {
          await this.confirmationRepo.save(
            this.confirmationRepo.create({
              signId,
              userId,
              isPresent: true,
              navigationSessionId: request.navigationSessionId ?? null,
              latitude: request.latitude ?? null,
              longitude: request.longitude ?? null,
              note: request.note ?? null,
              creditsAwarded,
            }),
          );
        } catch {
          if (typeof this.dataSource?.query === 'function') {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            await this.dataSource.query(
              `INSERT INTO sign_confirmations (id, sign_id, user_id, is_present, navigation_session_id, latitude, longitude, note, credits_awarded, created_at)
               VALUES (gen_random_uuid(), $1, $2, TRUE, $3, $4, $5, $6, $7, NOW())`,
              [
                signId,
                userId,
                request.navigationSessionId ?? null,
                request.latitude ?? null,
                request.longitude ?? null,
                request.note ?? null,
                creditsAwarded,
              ],
            );
          }
        }
      } else if (typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await this.dataSource.query(
          `INSERT INTO sign_confirmations (id, sign_id, user_id, is_present, navigation_session_id, latitude, longitude, note, credits_awarded, created_at)
           VALUES (gen_random_uuid(), $1, $2, TRUE, $3, $4, $5, $6, $7, NOW())`,
          [
            signId,
            userId,
            request.navigationSessionId ?? null,
            request.latitude ?? null,
            request.longitude ?? null,
            request.note ?? null,
            creditsAwarded,
          ],
        );
      }

      // Log sign lifecycle event
      const note = request.note ?? `Sign confirmed present by user (+${creditsAwarded} credits)`;
      try {
        if (this.lifecycleRepo && typeof this.lifecycleRepo.save === 'function') {
          await this.lifecycleRepo.save(
            this.lifecycleRepo.create({
              verifiedSignId: signId,
              eventType: 'CONFIRMED',
              triggeredBy: userId,
              note,
            }),
          );
        } else if (typeof this.dataSource?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          await this.dataSource.query(
            `INSERT INTO sign_lifecycle_events (verified_sign_id, event_type, triggered_by, note)
             VALUES ($1, 'CONFIRMED', $2, $3)`,
            [signId, userId, note],
          );
        }
      } catch (e: any) {
        this.logger.warn(`Lifecycle event logging failed: ${e?.message}`);
      }

      // Award credits to user if applicable
      if (creditsAwarded > 0 && this.walletService) {
        try {
          await this.walletService.creditUser(
            userId,
            creditsAwarded,
            TransactionType.REVALIDATION_REWARD,
            'verified_sign',
            sign.id,
            `Sign presence confirmed (${sign.signType.signCode || sign.id.slice(0, 8)})`,
          );
        } catch (e: any) {
          this.logger.warn(`Failed to credit user ${userId}: ${e?.message}`);
        }
      }

      return {
        success: true,
        signId,
        isPresent: true,
        creditsAwarded,
        cooldownActive,
        message: cooldownActive
          ? 'Sign confirmed. No credits awarded due to 7-day confirmation cooldown.'
          : `Sign confirmed. Awarded ${creditsAwarded} credits.`,
      };
    } else {
      // isPresent === false: record discrepancy report with sign, navigation session, GPS coordinates, and timestamp
      const reportType = request.reportType ?? 'MISSING';
      if (this.confirmationRepo && typeof this.confirmationRepo.save === 'function') {
        try {
          await this.confirmationRepo.save(
            this.confirmationRepo.create({
              signId,
              userId,
              isPresent: false,
              navigationSessionId: request.navigationSessionId ?? null,
              latitude: request.latitude ?? null,
              longitude: request.longitude ?? null,
              reportType,
              note: request.note ?? null,
              creditsAwarded: 0,
            }),
          );
        } catch {
          if (typeof this.dataSource?.query === 'function') {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            await this.dataSource.query(
              `INSERT INTO sign_confirmations (id, sign_id, user_id, is_present, navigation_session_id, latitude, longitude, report_type, note, credits_awarded, created_at)
               VALUES (gen_random_uuid(), $1, $2, FALSE, $3, $4, $5, $6, $7, 0, NOW())`,
              [
                signId,
                userId,
                request.navigationSessionId ?? null,
                request.latitude ?? null,
                request.longitude ?? null,
                reportType,
                request.note ?? null,
              ],
            );
          }
        }
      } else if (typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await this.dataSource.query(
          `INSERT INTO sign_confirmations (id, sign_id, user_id, is_present, navigation_session_id, latitude, longitude, report_type, note, credits_awarded, created_at)
           VALUES (gen_random_uuid(), $1, $2, FALSE, $3, $4, $5, $6, $7, 0, NOW())`,
          [
            signId,
            userId,
            request.navigationSessionId ?? null,
            request.latitude ?? null,
            request.longitude ?? null,
            reportType,
            request.note ?? null,
          ],
        );
      }

      // Log sign lifecycle dispute event
      const disputeNote = request.reportType
        ? (request.note ? `[${request.reportType}] ${request.note}` : `Sign reported ${request.reportType.toLowerCase()} by user confirmation`)
        : (request.note ?? 'Sign reported missing by user confirmation');
      try {
        if (this.lifecycleRepo && typeof this.lifecycleRepo.save === 'function') {
          await this.lifecycleRepo.save(
            this.lifecycleRepo.create({
              verifiedSignId: signId,
              eventType: 'DISPUTED',
              triggeredBy: userId,
              note: disputeNote,
            }),
          );
        } else if (typeof this.dataSource?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          await this.dataSource.query(
            `INSERT INTO sign_lifecycle_events (verified_sign_id, event_type, triggered_by, note)
             VALUES ($1, 'DISPUTED', $2, $3)`,
            [signId, userId, disputeNote],
          );
        }
      } catch (e: any) {
        this.logger.warn(`Lifecycle event logging failed: ${e?.message}`);
      }

      // Aggregate distinct driver discrepancy reports against the configured consensus threshold
      const rawThreshold = this.paramService
        ? await this.paramService.getNumber('consensus.driver_discrepancy_threshold', 3)
        : 3;
      const discrepancyThreshold = Math.max(1, Math.round(rawThreshold));
      const cycleStart = sign.lastVerifiedAt
        ? new Date(sign.lastVerifiedAt)
        : sign.createdAt
          ? new Date(sign.createdAt)
          : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

      let discrepancyCount = 1;
      if (typeof this.dataSource?.query === 'function') {
        try {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const countRows: any[] = await this.dataSource.query(
            `SELECT COUNT(DISTINCT user_id)::int AS cnt
             FROM sign_confirmations
             WHERE sign_id = $1
               AND is_present = FALSE
               AND created_at >= $2`,
            [signId, cycleStart],
          );
          if (Array.isArray(countRows) && countRows.length > 0 && countRows[0]?.cnt != null) {
            discrepancyCount = Math.max(1, Number(countRows[0].cnt));
          }
        } catch (e: any) {
          this.logger.warn(`Failed to aggregate driver discrepancy reports for sign ${signId}: ${e?.message}`);
        }
      }

      const thresholdReached = discrepancyCount >= discrepancyThreshold;
      let revalidationTaskId: string | undefined;

      if (thresholdReached) {
        // Immediately drop sign lifetime (freshness_score = 0, effective_lifetime_days = 0, status = STALE)
        try {
          if (this.verifiedSignOrmRepo && typeof this.verifiedSignOrmRepo.createQueryBuilder === 'function') {
            await this.verifiedSignOrmRepo
              .createQueryBuilder()
              .update(VerifiedSignOrmEntity)
              .set({
                freshnessScore: 0,
                effectiveLifetimeDays: 0,
                status: 'STALE',
                updatedAt: new Date(),
              })
              .where('id = :signId', { signId })
              .execute();
          } else if (typeof this.dataSource?.query === 'function') {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            await this.dataSource.query(
              `UPDATE verified_traffic_signs
               SET freshness_score = 0,
                   effective_lifetime_days = 0,
                   status = 'STALE',
                   updated_at = NOW()
               WHERE id = $1`,
              [signId],
            );
          }
        } catch (e: any) {
          this.logger.warn(`Failed to drop lifetime for sign ${signId}: ${e?.message}`);
        }

        // Create normal-urgency revalidation quest
        if (this.revalidationService) {
          const location =
            request.latitude !== undefined && request.longitude !== undefined
              ? { latitude: request.latitude, longitude: request.longitude }
              : undefined;

          const task = await this.revalidationService.createOrEscalateDisputeTask(
            signId,
            userId,
            request.photoEvidenceUrl,
            location,
            disputeNote,
            {
              priority: TaskPriority.MEDIUM,
              urgency: 0.5,
              rewardCredits: 10,
            },
          );
          revalidationTaskId = task.id;
        }

        // Log lifecycle event for consensus-triggered lifetime drop
        const consensusNote = `Driver discrepancy consensus reached (${discrepancyCount}/${discrepancyThreshold}). Sign lifetime dropped and normal-urgency revalidation quest created${revalidationTaskId ? ` (task=${revalidationTaskId})` : ''}.`;
        try {
          if (this.lifecycleRepo && typeof this.lifecycleRepo.save === 'function') {
            await this.lifecycleRepo.save(
              this.lifecycleRepo.create({
                verifiedSignId: signId,
                eventType: 'MARKED_STALE',
                triggeredBy: userId,
                note: consensusNote,
              }),
            );
          } else if (typeof this.dataSource?.query === 'function') {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            await this.dataSource.query(
              `INSERT INTO sign_lifecycle_events (verified_sign_id, event_type, triggered_by, note)
               VALUES ($1, 'MARKED_STALE', $2, $3)`,
              [signId, userId, consensusNote],
            );
          }
        } catch (e: any) {
          this.logger.warn(`Consensus lifecycle event logging failed: ${e?.message}`);
        }
      }

      return {
        success: true,
        signId,
        isPresent: false,
        reportType,
        creditsAwarded: 0,
        cooldownActive: false,
        revalidationTaskId,
        discrepancyCount,
        discrepancyThreshold,
        thresholdReached,
        message: thresholdReached
          ? `Driver discrepancy consensus reached (${discrepancyCount}/${discrepancyThreshold}). Sign lifetime dropped and normal-urgency revalidation task created.`
          : `Discrepancy report recorded (${discrepancyCount}/${discrepancyThreshold} driver votes toward revalidation threshold).`,
      };
    }
  }

  async getSignHistory(signId: string) {
    const sign = await this.repository.findById(signId);
    if (!sign) {
      throw new NotFoundException(`Verified sign ${signId} was not found`);
    }

    let historyRows: any[] = [];
    let lifecycleRows: any[] = [];

    if (typeof this.dataSource?.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        historyRows = await this.dataSource.query(
          `SELECT
             h.id,
             h.verified_sign_id,
             h.previous_sign_type_id,
             tst.sign_code AS previous_sign_code,
             tst.name_vi AS previous_sign_name_vi,
             tst.name_en AS previous_sign_name_en,
             ST_Y(h.previous_location::geometry) AS previous_latitude,
             ST_X(h.previous_location::geometry) AS previous_longitude,
             h.previous_traffic_direction,
             h.previous_cardinal_direction,
             h.previous_crop_url,
             h.change_reason,
             h.changed_at
           FROM verified_sign_history h
           LEFT JOIN traffic_sign_types tst ON tst.id = h.previous_sign_type_id
           WHERE h.verified_sign_id = $1
           ORDER BY h.changed_at DESC, h.id DESC`,
          [signId],
        );
      } catch (e: any) {
        this.logger.warn(`Failed to load verified_sign_history for ${signId}: ${e?.message}`);
      }

      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        lifecycleRows = await this.dataSource.query(
          `SELECT
             e.id,
             e.verified_sign_id,
             e.event_type,
             e.triggered_by,
             u.full_name AS triggered_by_name,
             e.note,
             e.created_at
           FROM sign_lifecycle_events e
           LEFT JOIN users u ON u.id = e.triggered_by
           WHERE e.verified_sign_id = $1
           ORDER BY e.created_at DESC, e.id DESC`,
          [signId],
        );
      } catch (e: any) {
        this.logger.warn(`Failed to load sign_lifecycle_events for ${signId}: ${e?.message}`);
      }
    }

    return {
      signId,
      currentSign: {
        id: sign.id,
        status: sign.status,
        signType: sign.signType,
        latitude: sign.latitude,
        longitude: sign.longitude,
        trafficDirection: sign.trafficDirection,
        cardinalDirection: sign.cardinalDirection ?? bearingToCardinalDirection(sign.trafficDirection),
        signCropUrl: sign.signCropUrl,
        freshnessScore: sign.freshnessScore,
        lastVerifiedAt: sign.lastVerifiedAt,
      },
      history: historyRows.map((h) => ({
        id: h.id,
        verifiedSignId: h.verified_sign_id,
        previousSignTypeId: h.previous_sign_type_id != null ? Number(h.previous_sign_type_id) : null,
        previousSignCode: h.previous_sign_code ?? null,
        previousSignNameVi: h.previous_sign_name_vi ?? null,
        previousSignNameEn: h.previous_sign_name_en ?? null,
        previousLatitude: h.previous_latitude != null ? Number(h.previous_latitude) : null,
        previousLongitude: h.previous_longitude != null ? Number(h.previous_longitude) : null,
        previousTrafficDirection: h.previous_traffic_direction != null ? Number(h.previous_traffic_direction) : null,
        previousCardinalDirection:
          normalizeCardinalDirection(h.previous_cardinal_direction) ??
          bearingToCardinalDirection(
            h.previous_traffic_direction != null ? Number(h.previous_traffic_direction) : null,
          ),
        previousCropUrl: h.previous_crop_url ?? null,
        changeReason: h.change_reason,
        changedAt: h.changed_at,
      })),
      lifecycleEvents: lifecycleRows.map((e) => ({
        id: e.id,
        verifiedSignId: e.verified_sign_id,
        eventType: e.event_type,
        triggeredBy: e.triggered_by ?? null,
        triggeredByName: e.triggered_by_name ?? null,
        note: e.note ?? null,
        createdAt: e.created_at,
      })),
    };
  }

  private async requireActiveSignType(id: number): Promise<void> {
    const signType = await this.catalog.getSignType(id);
    if (!signType.isActive) {
      throw new ConflictException('Verified signs cannot use an inactive sign type');
    }
  }

  private rethrowConstraintError(error: unknown, originCandidateId: string): never {
    if (error instanceof QueryFailedError) {
      const driverError = error.driverError as PostgreSqlError;
      if (driverError.code === '23505') {
        throw new ConflictException(
          `A verified sign already exists for origin candidate ${originCandidateId}`,
        );
      }
      if (driverError.code === '23503') {
        throw new BadRequestException('The sign type or origin candidate does not exist');
      }
    }
    throw error;
  }
}
