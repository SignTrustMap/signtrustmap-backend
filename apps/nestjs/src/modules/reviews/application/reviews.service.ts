import { ConflictException, Injectable, NotFoundException, BadRequestException, ForbiddenException, Optional, Logger } from '@nestjs/common';
import { DataSource, Repository, In } from 'typeorm';
import { randomUUID, createHash } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { CandidateReview } from '../infrastructure/persistence/candidate-review.entity';
import {
  CandidateStatus,
  UnverifiedSignCandidate,
} from '../../survey/infrastructure/persistence/unverified-sign-candidate.entity';
import { TrafficSignType } from '../../catalog/traffic-sign-type.entity';
import { VoteDto, RequestRecaptureDto, SelectSignRemedyDto } from '../presentation/dto/vote.dto';
import { ConsensusService } from '../../consensus/application/consensus.service';
import { SpatialAdminService } from '../../spatial-admin/application/spatial-admin.service';
import { GeocodingService } from '../../geocoding/application/geocoding.service';
import { ReviewerSkippedCandidate } from '../infrastructure/persistence/reviewer-skipped-candidate.entity';
import { ReviewerProfile } from '../infrastructure/persistence/reviewer-profile.entity';
import { ReviewFlag } from '../infrastructure/persistence/review-flag.entity';
import { ReviewerReliabilityHistory } from '../infrastructure/persistence/reviewer-reliability-history.entity';
import { DailyTasksService } from '../../daily-tasks/daily-tasks.service';
import { CandidateRecaptureRequest } from '../infrastructure/persistence/candidate-recapture-request.entity';
import { NotificationsService } from '../../notifications/notifications.service';
import { MinioStorageService } from '../../../integrations/minio/minio-storage.service';
import { MediaFileType, MEDIA_SIZE_LIMITS } from '../../survey/domain/submission-contract';
import { validateFileSignature, decodeMedia } from '../../survey/domain/media-validator';
import { AiInferenceService, TopCandidateResult } from '../../../integrations/ai-inference/ai-inference.service';
import { SignRemedySuggestion } from './sign-remedies.constants';
import { SystemSwitchService } from '../../admin/system-switch.service';
import { ReviewerQuestClaim, QuestClaimStatus, QuestTargetType } from '../infrastructure/persistence/reviewer-quest-claim.entity';
import { SystemParametersService } from '../../system-parameters/system-parameters.service';
import { UpdateVoteDto } from '../presentation/dto/bounty-board.dto';
import {
  bearingToCardinalDirection,
  type CardinalDirection,
  normalizeCardinalDirection,
} from '../../sign-map/domain/cardinal-direction';
import {
  CONSENSUS_MIN_VOTES_REQUIRED_PARAM,
  DEFAULT_REQUIRED_VERIFICATIONS,
  GPS_VERIFICATION_REQUIRED_COUNT_PARAM,
  resolvePositiveIntegerParam,
} from './review-parameter.helper';

const RECAPTURE_GEOFENCE_METERS = 100;
const RECAPTURE_QUEST_RADIUS_KM = 5;

export interface PossibleSignDto {
  id: number;
  signCode: string;
  nameVi: string;
  nameEn: string;
  description?: string | null;
  shape?: string | null;
  colorScheme?: string | null;
  imageUrl?: string | null;
  confidence: number;
  classifyConfidence?: number | null;
  standardCode?: string | null;
  category?: string | null;
}

function getAffectedRowCount(result: any): number {
  if (typeof result?.rowCount === 'number') return result.rowCount;
  if (Array.isArray(result) && typeof result[1] === 'number') return result[1];
  return 0;
}

@Injectable()
export class ReviewsService {
  private readonly logger = new Logger(ReviewsService.name);
  constructor(
    @InjectRepository(UnverifiedSignCandidate) private readonly candidateRepo: Repository<UnverifiedSignCandidate>,
    @InjectRepository(CandidateReview) private readonly reviewRepo: Repository<CandidateReview>,
    @InjectRepository(TrafficSignType) private readonly signTypeRepo: Repository<TrafficSignType>,
    private readonly consensusService: ConsensusService,
    @Optional() private readonly spatialAdminService?: SpatialAdminService,
    @Optional() @InjectRepository(ReviewerSkippedCandidate) private readonly skippedRepo?: Repository<ReviewerSkippedCandidate>,
    @Optional() private readonly dailyTasksService?: DailyTasksService,
    @Optional() @InjectRepository(CandidateRecaptureRequest) private readonly recaptureRepo?: Repository<CandidateRecaptureRequest>,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly dataSource?: DataSource,
    @Optional() private readonly storageService?: MinioStorageService,
    @Optional() private readonly aiInferenceService?: AiInferenceService,
    @Optional() @InjectRepository(ReviewerProfile) private readonly reviewerProfileRepo?: Repository<ReviewerProfile>,
    @Optional() @InjectRepository(ReviewFlag) private readonly reviewFlagRepo?: Repository<ReviewFlag>,
    @Optional() @InjectRepository(ReviewerReliabilityHistory) private readonly reliabilityHistoryRepo?: Repository<ReviewerReliabilityHistory>,
    @Optional() private readonly systemSwitchService?: SystemSwitchService,
    @Optional() @InjectRepository(ReviewerQuestClaim) private readonly questClaimRepo?: Repository<ReviewerQuestClaim>,
    @Optional() private readonly paramService?: SystemParametersService,
    @Optional() private readonly geocodingService?: GeocodingService,
  ) {}

  private async resolveCandidateAddress(
    latitude: number,
    longitude: number,
  ): Promise<{
    displayAddress: string | null;
    roadName: string | null;
    address: Readonly<Record<string, string>> | null;
  }> {
    let displayAddress: string | null = null;
    let roadName: string | null = null;
    let address: Readonly<Record<string, string>> | null = null;

    if (this.spatialAdminService) {
      try {
        const loc = await this.spatialAdminService.resolveLocation(latitude, longitude);
        if (loc?.displayAddress?.trim()) displayAddress = loc.displayAddress.trim();
        if (loc?.roadName?.trim()) roadName = loc.roadName.trim();
      } catch {}
    }

    if (this.geocodingService && (!displayAddress || !roadName)) {
      const reversed = await this.geocodingService.reverseAddress(latitude, longitude);
      if (reversed) {
        if (!displayAddress && reversed.displayAddress) {
          displayAddress = reversed.displayAddress;
        }
        if (!roadName && reversed.roadName) {
          roadName = reversed.roadName;
        }
        if (Object.keys(reversed.address).length > 0) {
          address = reversed.address;
        }
      }
    }

    return { displayAddress, roadName, address };
  }

  async getSignRemedies(candidateId: string): Promise<{ candidateId: string; items: SignRemedySuggestion[] }> {
    const candidate = await this.candidateRepo.findOne({ where: { id: candidateId } });
    if (!candidate) throw new NotFoundException('Candidate ' + candidateId + ' not found');
    if (!this.aiInferenceService) throw new BadRequestException('AI sign suggestion service is unavailable');

    const classification = await this.aiInferenceService.classifyEarly({
      mediaUrl: candidate.signCropUrl,
    });
    const predictions = classification?.top5 ?? [];
    if (!predictions.length) return { candidateId, items: [] };

    const signTypes = await this.signTypeRepo.find({ where: { isActive: true } as any });
    const items = predictions.slice(0, 5).map((prediction, index): SignRemedySuggestion => {
      const signType = signTypes.find((type) =>
        (prediction.standardCode && type.signCode === prediction.standardCode) ||
        (prediction.classId != null && type.id === prediction.classId),
      );
      return {
        rank: index + 1,
        signTypeId: signType?.id ?? null,
        classId: prediction.classId ?? null,
        standardCode: prediction.standardCode ?? signType?.signCode ?? null,
        slug: signType?.slug ?? null,
        nameVi: prediction.nameVi ?? signType?.nameVi ?? null,
        nameEn: signType?.nameEn ?? null,
        confidence: Number(prediction.confidence ?? prediction.classifyConfidence ?? 0),
        reason: 'AI top-5 classification match',
      };
    });

    candidate.possibleSigns = items;
    await this.candidateRepo.save(candidate);

    return { candidateId, items };
  }

  async selectSignRemedy(reviewerId: string, candidateId: string, dto: SelectSignRemedyDto) {
    const candidate = await this.candidateRepo.findOne({ where: { id: candidateId } });
    if (!candidate) throw new NotFoundException('Candidate ' + candidateId + ' not found');
    if (![CandidateStatus.PENDING_REVIEW, CandidateStatus.IN_CONSENSUS].includes(candidate.status)) {
      throw new BadRequestException('Candidate is not available for remedy selection');
    }

    const suggestions = Array.isArray(candidate.possibleSigns) ? candidate.possibleSigns : [];
    if (!suggestions.some((item: any) => Number(item?.signTypeId) === dto.signTypeId)) {
      throw new BadRequestException('signTypeId must be one of the persisted AI suggestions');
    }

    const signType = await this.signTypeRepo.findOne({ where: { id: dto.signTypeId, isActive: true } as any });
    if (!signType) throw new BadRequestException('Selected sign type is not active');

    candidate.selectedSignTypeId = signType.id;
    candidate.selectedBy = reviewerId;
    candidate.selectedAt = new Date();
    candidate.selectionReason = dto.reason ?? null;
    await this.candidateRepo.save(candidate);

    return {
      candidateId,
      selectedSignTypeId: candidate.selectedSignTypeId,
      selectedBy: candidate.selectedBy,
      selectedAt: candidate.selectedAt,
      reason: candidate.selectionReason,
    };
  }

  async queue(reviewerId?: string, page = 1, pageSize = 20, includeOwnSubmissions = false) {
    const safePage = Math.max(1, page); const safeSize = Math.min(Math.max(1, pageSize), 100);
    const allowSelfReview = includeOwnSubmissions ||
      (this.systemSwitchService
        ? await this.systemSwitchService.isEnabled('ALLOW_SELF_REVIEW')
        : process.env.ALLOW_SELF_REVIEW === 'true');
    const query = this.candidateRepo.createQueryBuilder('candidate')
      .leftJoinAndSelect('candidate.predictedSignType', 'predictedSignType')
      .leftJoinAndSelect('candidate.submission', 'submission')
      .where('candidate.status IN (:...statuses)', {
        statuses: [CandidateStatus.PENDING_REVIEW, CandidateStatus.IN_CONSENSUS, CandidateStatus.WAITING_FOR_GPS],
      });

    if (!allowSelfReview && reviewerId) {
      query.andWhere(
        '(submission.surveyor_id IS NULL OR submission.surveyor_id != :reviewerId)',
        { reviewerId },
      );
    }

    if (reviewerId) {
      query.andWhere(
          `NOT EXISTS (
            SELECT 1 FROM candidate_reviews review
            WHERE review.candidate_id = candidate.id
              AND review.reviewer_id = :reviewerId
              AND review.review_round = candidate.review_round
          )`,
          { reviewerId },
        )
        .andWhere(
          `NOT EXISTS (
            SELECT 1
            FROM moderation_cases moderation_case
            JOIN moderation_actions moderation_action
              ON moderation_action.case_id = moderation_case.id
            WHERE moderation_case.target_entity_type = 'candidate'
              AND moderation_case.target_entity_id = candidate.id
              AND moderation_action.action_type = 'REPORT_FROM_REVIEW'
              AND moderation_action.performed_by = :reviewerId
          )`,
          { reviewerId },
        )
        .andWhere(
          `NOT EXISTS (
            SELECT 1 FROM reviewer_skipped_candidates rsc
            WHERE rsc.candidate_id = candidate.id AND rsc.reviewer_id = :reviewerId
          )`,
          { reviewerId },
        )
        .andWhere(
          `EXISTS (
            SELECT 1 FROM reviewer_quest_claims rqc
            WHERE rqc.target_id = candidate.id
              AND rqc.target_type = 'CANDIDATE_VALIDATION'
              AND rqc.status = 'CLAIMED'
              AND rqc.expires_at > NOW()
              AND rqc.reviewer_id = :reviewerId
          )`,
          { reviewerId },
        );
    } else {
      query.andWhere(
        `NOT EXISTS (
          SELECT 1 FROM reviewer_quest_claims rqc
          WHERE rqc.target_id = candidate.id
            AND rqc.target_type = 'CANDIDATE_VALIDATION'
            AND rqc.status = 'CLAIMED'
            AND rqc.expires_at > NOW()
        )`,
      );
    }

    if (reviewerId && typeof (query as any).addSelect === 'function') {
      query
        .addSelect(
          `CASE WHEN EXISTS (
            SELECT 1 FROM reviewer_quest_claims my_claim
            WHERE my_claim.target_id = candidate.id
              AND my_claim.target_type = 'CANDIDATE_VALIDATION'
              AND my_claim.status = 'CLAIMED'
              AND my_claim.expires_at > NOW()
              AND my_claim.reviewer_id = :reviewerId
          ) THEN 1 ELSE 0 END`,
          'is_claimed_by_me',
        )
        .orderBy('is_claimed_by_me', 'DESC')
        .addOrderBy('candidate.activeLearningPriority', 'DESC')
        .addOrderBy('candidate.createdAt', 'ASC');
    } else {
      query
        .orderBy('candidate.activeLearningPriority', 'DESC')
        .addOrderBy('candidate.createdAt', 'ASC');
    }

    query
      .skip((safePage - 1) * safeSize)
      .take(safeSize);

    let items: UnverifiedSignCandidate[] = [];
    let total = 0;
    try {
      [items, total] = await query.getManyAndCount();
    } catch (queryErr: any) {
      this.logger.error(`ReviewsService.queue query failed: ${queryErr?.message}`);
      return { items: [], total: 0, page: safePage, pageSize: safeSize, totalPages: 0 };
    }

    const hasWaitingForGps = items.some((item) => item.status === CandidateStatus.WAITING_FOR_GPS);
    const requiredGpsVerifications = hasWaitingForGps
      ? await resolvePositiveIntegerParam(this.paramService, GPS_VERIFICATION_REQUIRED_COUNT_PARAM)
      : DEFAULT_REQUIRED_VERIFICATIONS;

    for (const item of items) {
      const isGpsOnly = item.status === CandidateStatus.WAITING_FOR_GPS;
      (item as any).targetStatus = item.status;
      (item as any).verificationMode = isGpsOnly ? 'GPS_ONLY' : 'CLASS_AND_GPS';
      (item as any).requiresClassVote = !isGpsOnly;
      (item as any).requiredGpsVerifications = isGpsOnly ? requiredGpsVerifications : null;
      try {
        const possibleSigns = await this.resolveTopPossibleSigns(item, { allowNetwork: false });
        (item as any).possibleSigns = possibleSigns;
        (item as any).top5 = possibleSigns;
        (item as any).remedySigns = possibleSigns;
        (item as any).predictedSignTypes = possibleSigns;
      } catch {}
    }
    return { items, total, page: safePage, pageSize: safeSize, totalPages: Math.ceil(total / safeSize) };
  }

  /**
   * Resolve and validate an active CANDIDATE_VALIDATION quest claim for a reviewer.
   * Rejects expired claims with reputation penalty, blocks claims held by others,
   * and rejects reviewing when the reviewer has not claimed the quest.
   */
  private async resolveCandidateQuestClaim(
    reviewerId: string,
    candidateId: string,
    questClaimId?: string,
  ): Promise<ReviewerQuestClaim | null> {
    if (!this.questClaimRepo) {
      return null;
    }

    let matchedClaim: ReviewerQuestClaim | null = null;
    if (questClaimId) {
      matchedClaim = await this.questClaimRepo.findOne({
        where: { id: questClaimId, reviewerId },
      });
      if (!matchedClaim) {
        throw new NotFoundException(`Quest claim '${questClaimId}' not found.`);
      }
      if (
        (matchedClaim.targetType && matchedClaim.targetType !== QuestTargetType.CANDIDATE_VALIDATION) ||
        matchedClaim.targetId !== candidateId
      ) {
        throw new BadRequestException(
          `Quest claim '${questClaimId}' does not match candidate '${candidateId}'.`,
        );
      }
    } else {
      matchedClaim = await this.questClaimRepo.findOne({
        where: {
          targetType: QuestTargetType.CANDIDATE_VALIDATION,
          targetId: candidateId,
          reviewerId,
          status: QuestClaimStatus.CLAIMED,
        },
      });
    }

    if (matchedClaim) {
      if (matchedClaim.status === QuestClaimStatus.EXPIRED) {
        throw new BadRequestException('Quest claim has expired. You cannot submit late results.');
      }
      if (matchedClaim.status !== QuestClaimStatus.CLAIMED) {
        throw new BadRequestException(`Quest claim is already ${matchedClaim.status.toLowerCase()}.`);
      }

      // Strict Timeout Guard: Check if claim has expired
      if (new Date() > new Date(matchedClaim.expiresAt)) {
        matchedClaim.status = QuestClaimStatus.EXPIRED;
        matchedClaim.penaltyApplied = true;
        const penaltyScore = this.paramService
          ? await this.paramService.getNumber('reviewer.quest_timeout_penalty_score', 5.0)
          : 5.0;
        matchedClaim.penaltyNotes = `Quest expired uncompleted after ${matchedClaim.timeLimitMinutes} minutes. Penalty: -${penaltyScore} score.`;
        await this.questClaimRepo.save(matchedClaim);

        try {
          if (this.dataSource && typeof this.dataSource.query === 'function') {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            await this.dataSource.query(
              `UPDATE reviewer_profiles 
               SET reliability_score = GREATEST(0, reliability_score - $1),
                   updated_at = NOW()
               WHERE user_id = $2`,
              [penaltyScore, reviewerId],
            );
          }
        } catch (e: any) {
          this.logger.warn(`Failed to penalize reviewer ${reviewerId}: ${e?.message}`);
        }

        throw new BadRequestException('Quest claim has expired. You cannot submit late results.');
      }

      return matchedClaim;
    }

    const otherActiveClaim = await this.questClaimRepo.findOne({
      where: {
        targetType: QuestTargetType.CANDIDATE_VALIDATION,
        targetId: candidateId,
        status: QuestClaimStatus.CLAIMED,
      },
    });
    if (
      otherActiveClaim &&
      otherActiveClaim.reviewerId !== reviewerId &&
      new Date(otherActiveClaim.expiresAt) > new Date()
    ) {
      throw new ConflictException('This candidate is currently claimed by another reviewer.');
    }

    throw new ForbiddenException('You can only review signs that you have accepted a quest for.');
  }

  private async completeCandidateQuestClaim(matchedClaim: ReviewerQuestClaim | null): Promise<void> {
    if (!matchedClaim || matchedClaim.status !== QuestClaimStatus.CLAIMED || !this.questClaimRepo) {
      return;
    }
    try {
      matchedClaim.status = QuestClaimStatus.COMPLETED;
      matchedClaim.completedAt = new Date();
      await this.questClaimRepo.save(matchedClaim);
    } catch (err: any) {
      this.logger.warn(`Failed to mark quest claim ${matchedClaim.id} completed: ${err?.message}`);
    }
  }

  private async releaseRemainingCandidateQuestClaims(candidateId: string): Promise<void> {
    if (!this.questClaimRepo || typeof this.questClaimRepo.update !== 'function') {
      return;
    }
    try {
      await this.questClaimRepo.update(
        {
          targetType: QuestTargetType.CANDIDATE_VALIDATION,
          targetId: candidateId,
          status: QuestClaimStatus.CLAIMED,
        },
        {
          status: QuestClaimStatus.ABANDONED,
          penaltyApplied: false,
          penaltyNotes: 'Quest closed after consensus was reached.',
        },
      );
    } catch (err: any) {
      this.logger.warn(`Failed to release remaining quest claims for candidate ${candidateId}: ${err?.message}`);
    }
  }

  async vote(reviewerId: string, candidateId: string, dto: VoteDto, allowSelfReview = false) {
    const candidate = await this.candidateRepo.findOne({
      where: { id: candidateId },
      relations: ['submission'],
    });
    if (!candidate) throw new NotFoundException('Candidate ' + candidateId + ' not found');
    const canSelfReview = allowSelfReview ||
      (this.systemSwitchService
        ? await this.systemSwitchService.isEnabled('ALLOW_SELF_REVIEW')
        : process.env.ALLOW_SELF_REVIEW === 'true');
    if (!canSelfReview && candidate.submission && candidate.submission.surveyorId === reviewerId) {
      throw new ForbiddenException('You cannot review sign candidates from your own survey submission');
    }

    // Phase 4 Governance Safeguard: check reviewer suspension status
    try {
      if (this.reviewerProfileRepo) {
        const profile = await this.reviewerProfileRepo.findOne({ where: { userId: reviewerId } });
        if (profile && profile.isReviewSuspended) {
          if (profile.suspendedUntil && new Date() > new Date(profile.suspendedUntil)) {
            await this.reviewerProfileRepo.update(
              { userId: reviewerId },
              {
                isReviewSuspended: false,
                consecutiveErrors: 0,
                suspendedUntil: null,
                suspensionReason: null,
              },
            );
          } else {
            const reason = profile.suspensionReason || 'REVIEW_PRIVILEGES_SUSPENDED';
            throw new ForbiddenException(`REVIEW_PRIVILEGES_SUSPENDED: ${reason}`);
          }
        }
      } else if (typeof (this.candidateRepo.manager as any)?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const rRows: any[] = await (this.candidateRepo.manager as any).query(
          'SELECT * FROM reviewer_profiles WHERE user_id = $1',
          [reviewerId],
        );
        if (rRows.length > 0) {
          const profile = rRows[0];
          if (profile.is_review_suspended) {
            if (profile.suspended_until && new Date() > new Date(profile.suspended_until)) {
              // 7-day cooldown expired: automatically lift suspension
              // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
              await (this.candidateRepo.manager as any).query(
                `UPDATE reviewer_profiles 
                 SET is_review_suspended = FALSE, consecutive_errors = 0, suspended_until = NULL, suspension_reason = NULL, updated_at = NOW() 
                 WHERE user_id = $1`,
                [reviewerId],
              );
            } else {
              const reason = profile.suspension_reason || 'REVIEW_PRIVILEGES_SUSPENDED';
              throw new ForbiddenException(`REVIEW_PRIVILEGES_SUSPENDED: ${reason}`);
            }
          }
        }
      }
    } catch (e: any) {
      if (e instanceof ForbiddenException) throw e;
    }

    const isGpsOnly = candidate.status === CandidateStatus.WAITING_FOR_GPS;
    if (
      candidate.status !== CandidateStatus.PENDING_REVIEW &&
      candidate.status !== CandidateStatus.IN_CONSENSUS &&
      !isGpsOnly
    ) {
      throw new BadRequestException('Candidate ' + candidateId + ' is not pending review (status=' + candidate.status + ')');
    }
    const currentRound = candidate.reviewRound ?? 1;
    const existing = await this.reviewRepo.findOne({ where: { candidateId, reviewerId, reviewRound: currentRound } });
    if (existing) throw new ConflictException('You have already voted on this candidate');
    if (!isGpsOnly && dto.suggestedSignTypeId != null) {
      const typeExists = await this.signTypeRepo.findOne({ where: { id: dto.suggestedSignTypeId } });
      if (!typeExists) throw new BadRequestException('suggestedSignTypeId ' + dto.suggestedSignTypeId + ' does not exist');
    }
    if (dto.vote === -1 && dto.declineReason && !['Poor Image Quality','Incorrect Location','Sign Not Found','Duplicate Submission','Other'].includes(dto.declineReason)) {
      // allow any string but warn -- not strict
    }

    // Physical On-Site Verification (GPS Geofence) Check
    // Flow 4 (WAITING_FOR_GPS): GPS geofence enforcement is mandatory regardless of gps_enforcement_enabled flag.
    const isGpsEnforced = isGpsOnly
      ? true
      : this.paramService
        ? await this.paramService.getBoolean('reviewer.gps_enforcement_enabled', false)
        : false;
    const maxGeofenceRadius = this.paramService
      ? await this.paramService.getNumber('reviewer.gps_geofence_radius_meters', 50.0)
      : 50.0;

    let hasExistingGeoEstimation = false;
    const geoQueryRunner =
      this.dataSource && typeof this.dataSource.query === 'function'
        ? this.dataSource
        : isGpsOnly && typeof (this.candidateRepo?.manager as any)?.query === 'function'
          ? (this.candidateRepo.manager as any)
          : null;

    if (isGpsEnforced) {
      if (dto.latitude == null || dto.longitude == null) {
        throw new BadRequestException('Physical coordinates (latitude, longitude) are required for on-site verification.');
      }
      if (
        !Number.isFinite(dto.latitude) ||
        !Number.isFinite(dto.longitude) ||
        dto.latitude < -90 ||
        dto.latitude > 90 ||
        dto.longitude < -180 ||
        dto.longitude > 180
      ) {
        throw new BadRequestException('Invalid latitude/longitude coordinates.');
      }

      if (geoQueryRunner) {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const geoRows: any[] = await geoQueryRunner.query(
          `SELECT ST_DistanceSphere(
             ST_SetSRID(ST_MakePoint($1, $2), 4326),
             COALESCE(sign_location, vehicle_location)
           ) AS distance_meters
           FROM candidate_geo_estimations
           WHERE candidate_id = $3`,
          [dto.longitude, dto.latitude, candidateId],
        );

        if (geoRows.length > 0 && geoRows[0].distance_meters != null) {
          hasExistingGeoEstimation = true;
          const dist = parseFloat(geoRows[0].distance_meters);
          if (dist > maxGeofenceRadius) {
            throw new BadRequestException(
              `Physical on-site verification failed. You are ${dist.toFixed(1)}m away from the sign (Maximum allowed: ${maxGeofenceRadius}m).`,
            );
          }
        }
      }
    }

    // Quest Claim Guard & Strict Timeout Check
    const matchedClaim = await this.resolveCandidateQuestClaim(reviewerId, candidateId, dto.questClaimId);

    const review: any = this.reviewRepo.create({
      candidateId,
      reviewerId,
      reviewRound: currentRound,
      vote: dto.vote,
      suggestedSignTypeId: isGpsOnly ? null : (dto.suggestedSignTypeId ?? null),
      declineReason: (dto as any).declineReason ?? null,
      declineNote: (dto as any).declineNote ?? null,
      reviewerLocation:
        dto.latitude != null && dto.longitude != null
          ? () => `ST_SetSRID(ST_MakePoint(${dto.longitude}, ${dto.latitude}), 4326)`
          : null,
      accuracyMeters: dto.accuracyMeters ?? null,
      questClaimId: matchedClaim ? matchedClaim.id : (dto.questClaimId ?? null),
    } as any);
    let saved: any;
    try { saved = await this.reviewRepo.save(review); } catch (err: any) {
      if (err?.code === '23505' || String(err?.message).includes('duplicate')) throw new ConflictException('You have already voted on this candidate');
      throw err;
    }

    // Anchor real GPS coordinates into candidate_geo_estimations if candidate initially had none
    if (
      isGpsOnly &&
      dto.vote === 1 &&
      !hasExistingGeoEstimation &&
      dto.latitude != null &&
      dto.longitude != null &&
      geoQueryRunner
    ) {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: PostGIS geometry upsert
        await geoQueryRunner.query(
          `INSERT INTO candidate_geo_estimations (
             candidate_id, vehicle_location, sign_location, estimated_distance, bearing_angle, projection_method
           ) VALUES (
             $1,
             ST_SetSRID(ST_MakePoint($2, $3), 4326),
             ST_SetSRID(ST_MakePoint($2, $3), 4326),
             0,
             0,
             'reviewer_gps_verified'
           )
           ON CONFLICT (candidate_id) DO UPDATE SET
             sign_location = COALESCE(candidate_geo_estimations.sign_location, EXCLUDED.sign_location),
             vehicle_location = COALESCE(candidate_geo_estimations.vehicle_location, EXCLUDED.vehicle_location)`,
          [candidateId, dto.longitude, dto.latitude],
        );
      } catch (geoErr: any) {
        this.logger.warn(`Failed to persist verified GPS anchor for candidate ${candidateId}: ${geoErr?.message}`);
      }
    }

    // Complete active bounty quest claim if applicable
    await this.completeCandidateQuestClaim(matchedClaim);

    // Track candidate votes count and bounty promotion
    if (!isGpsOnly || dto.vote === 1) {
      try {
        const promotionThreshold = await resolvePositiveIntegerParam(
          this.paramService,
          isGpsOnly ? GPS_VERIFICATION_REQUIRED_COUNT_PARAM : CONSENSUS_MIN_VOTES_REQUIRED_PARAM,
        );
        const newVotes = (candidate.votesCount || 0) + 1;
        const updateData: any = {
          votesCount: newVotes,
          firstVotedAt: candidate.firstVotedAt || new Date(),
        };
        if (newVotes > 0 && newVotes < promotionThreshold) {
          updateData.isPromoted = true;
          updateData.promotedAt = candidate.promotedAt || new Date();
        }
        await this.candidateRepo.update(candidateId, updateData);
      } catch {}
    }

    // trigger consensus evaluation (fire-and-forget style but await to surface log if needed)
    let consensusLog = null;
    try { consensusLog = await this.consensusService.evaluate(candidateId); } catch (e) { /* consensus failure must not rollback the vote */ }
    if (consensusLog) {
      await this.releaseRemainingCandidateQuestClaims(candidateId);
    }

    // Advance daily task progress for review contribution
    if (this.dailyTasksService) {
      this.dailyTasksService.recordProgress(reviewerId, 'REVIEW', 1).catch(() => {});
    }

    return { review: saved, consensusLog };
  }

  /**
   * Pre-flight GPS proximity check to determine if reviewer is eligible to trigger on-site verification camera.
   * Mirrors revalidation check-in behavior.
   */
  async checkInEligibility(
    candidateId: string,
    reviewerId: string,
    coords: { latitude: number; longitude: number; accuracyMeters?: number },
  ) {
    const candidate = await this.candidateRepo.findOne({
      where: { id: candidateId },
    });
    if (!candidate) throw new NotFoundException('Candidate ' + candidateId + ' not found');

    const isGpsOnly = candidate.status === CandidateStatus.WAITING_FOR_GPS;
    if (
      candidate.status !== CandidateStatus.PENDING_REVIEW &&
      candidate.status !== CandidateStatus.IN_CONSENSUS &&
      !isGpsOnly
    ) {
      return {
        eligible: false,
        canVote: false,
        candidateId,
        candidateStatus: candidate.status,
        verificationMode: 'CLASS_AND_GPS',
        requiresClassVote: true,
        isWithinProximity: false,
        distanceMeters: null,
        maxGeofenceRadius: null,
        remainingDistanceMeters: null,
        message: `Biển báo #${candidateId} hiện không ở trạng thái chờ đánh giá (trạng thái: ${candidate.status}).`,
      };
    }

    const isGpsEnforced = isGpsOnly
      ? true
      : this.paramService
        ? await this.paramService.getBoolean('reviewer.gps_enforcement_enabled', false)
        : false;
    const maxGeofenceRadius = this.paramService
      ? await this.paramService.getNumber('reviewer.gps_geofence_radius_meters', 50.0)
      : 50.0;

    let distanceMeters: number | null = null;
    let targetLocation: { latitude: number; longitude: number } | null = null;

    const geoQueryRunner =
      this.dataSource && typeof this.dataSource.query === 'function'
        ? this.dataSource
        : isGpsOnly && typeof (this.candidateRepo?.manager as any)?.query === 'function'
          ? (this.candidateRepo.manager as any)
          : null;

    if (geoQueryRunner) {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const geoRows: any[] = await geoQueryRunner.query(
        `SELECT ST_DistanceSphere(
           ST_SetSRID(ST_MakePoint($1, $2), 4326),
           COALESCE(sign_location, vehicle_location)
         ) AS distance_meters,
         ST_Y(COALESCE(sign_location, vehicle_location)::geometry) AS target_lat,
         ST_X(COALESCE(sign_location, vehicle_location)::geometry) AS target_lon
         FROM candidate_geo_estimations
         WHERE candidate_id = $3`,
        [coords.longitude, coords.latitude, candidateId],
      );

      if (geoRows.length > 0 && geoRows[0].distance_meters != null) {
        distanceMeters = Math.round(parseFloat(geoRows[0].distance_meters) * 10) / 10;
        if (geoRows[0].target_lat != null && geoRows[0].target_lon != null) {
          targetLocation = {
            latitude: parseFloat(geoRows[0].target_lat),
            longitude: parseFloat(geoRows[0].target_lon),
          };
        }
      }
    }

    const isWithinProximity = distanceMeters == null || !isGpsEnforced || distanceMeters <= maxGeofenceRadius;
    const remainingDistanceMeters =
      distanceMeters != null && distanceMeters > maxGeofenceRadius
        ? Math.round((distanceMeters - maxGeofenceRadius) * 10) / 10
        : 0;

    const eligible = isWithinProximity;
    let message = '';
    if (!isGpsEnforced) {
      message = 'GPS enforcement is currently disabled by system configuration.';
    } else if (distanceMeters == null) {
      message = isGpsOnly
        ? 'Ứng viên chưa có tọa độ GPS ước tính. Vị trí GPS thực tế của bạn sẽ được ghi nhận làm mốc cho biển báo này.'
        : 'Sign candidate has no estimated geographic location.';
    } else if (isWithinProximity) {
      message = `Vị trí hợp lệ để xác thực tại hiện trường (cách biển báo ${distanceMeters}m <= ${maxGeofenceRadius}m).`;
    } else {
      message = `Bạn đang cách biển báo ${distanceMeters}m. Vui lòng di chuyển lại gần thêm ${remainingDistanceMeters}m (tối đa ${maxGeofenceRadius}m) để mở máy ảnh/xác thực.`;
    }

    return {
      eligible,
      canVote: eligible,
      candidateId,
      candidateStatus: candidate.status,
      verificationMode: isGpsOnly ? 'GPS_ONLY' : 'CLASS_AND_GPS',
      requiresClassVote: !isGpsOnly,
      gpsEnforced: isGpsEnforced,
      distanceMeters,
      maxGeofenceRadius,
      isWithinProximity,
      remainingDistanceMeters,
      targetLocation,
      reviewerLocation: {
        latitude: coords.latitude,
        longitude: coords.longitude,
      },
      accuracyMeters: coords.accuracyMeters ?? null,
      message,
    };
  }

  /**
   * Pre-Consensus Vote Update Engine
   * Allows reviewers to amend their vote before consensus is reached, within configured time window.
   */
  async updateVote(candidateId: string, reviewerId: string, dto: UpdateVoteDto) {
    const allowUpdate = this.paramService
      ? await this.paramService.getBoolean('reviewer.allow_vote_update', true)
      : true;
    const maxWindowMinutes = this.paramService
      ? await this.paramService.getNumber('reviewer.vote_update_window_minutes', 60)
      : 60;

    if (!allowUpdate) {
      throw new BadRequestException('Vote updates are currently disabled by platform administrator.');
    }

    const candidate = await this.candidateRepo.findOne({ where: { id: candidateId } });
    if (!candidate) {
      throw new NotFoundException(`Candidate '${candidateId}' not found.`);
    }

    if (
      candidate.status !== CandidateStatus.PENDING_REVIEW &&
      candidate.status !== CandidateStatus.IN_CONSENSUS
    ) {
      throw new BadRequestException('Consensus has already finalized for this candidate. Vote is locked.');
    }

    const currentRound = candidate.reviewRound ?? 1;
    const existingReview = await this.reviewRepo.findOne({
      where: { candidateId, reviewerId, reviewRound: currentRound },
    });
    if (!existingReview) {
      throw new NotFoundException('No prior vote found to update.');
    }

    const elapsedMinutes = (Date.now() - new Date(existingReview.reviewedAt).getTime()) / (1000 * 60);
    if (elapsedMinutes > maxWindowMinutes) {
      throw new BadRequestException(
        `Vote update window expired (${elapsedMinutes.toFixed(0)}m > ${maxWindowMinutes}m limit).`,
      );
    }

    if (dto.suggestedSignTypeId != null) {
      const typeExists = await this.signTypeRepo.findOne({ where: { id: dto.suggestedSignTypeId } });
      if (!typeExists) {
        throw new BadRequestException(`suggestedSignTypeId ${dto.suggestedSignTypeId} does not exist`);
      }
      existingReview.suggestedSignTypeId = dto.suggestedSignTypeId;
    }

    existingReview.vote = dto.vote;
    if (dto.declineReason !== undefined) existingReview.declineReason = dto.declineReason;
    if (dto.declineNote !== undefined) existingReview.declineNote = dto.declineNote;
    existingReview.reviewedAt = new Date();

    const saved = await this.reviewRepo.save(existingReview);

    let consensusLog = null;
    try {
      consensusLog = await this.consensusService.evaluate(candidateId);
    } catch {}

    return { review: saved, consensusLog };
  }

  async skipCandidate(reviewerId: string, candidateId: string) {
    const candidate = await this.candidateRepo.findOne({ where: { id: candidateId } });
    if (!candidate) throw new NotFoundException('Candidate ' + candidateId + ' not found');
    if (this.skippedRepo) {
      await this.skippedRepo.save(
        this.skippedRepo.create({
          reviewerId,
          candidateId,
          skippedAt: new Date(),
        }),
      );
    } else if (typeof (this.candidateRepo.manager as any)?.query === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await (this.candidateRepo.manager as any).query(
        `INSERT INTO reviewer_skipped_candidates (reviewer_id, candidate_id, skipped_at)
         VALUES ($1, $2, now())
         ON CONFLICT (reviewer_id, candidate_id) DO UPDATE SET skipped_at = now()`,
        [reviewerId, candidateId],
      );
    }
    return { skipped: true, candidateId, reviewerId };
  }

  private toPublicCropUrl(rawUrl?: string | null): string {
    if (!rawUrl) return '';
    if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) return rawUrl;
    const clean = rawUrl.replace(/^\/+/, '');
    if (this.storageService && typeof this.storageService.getPublicUrl === 'function') {
      return this.storageService.getPublicUrl('stm-sign-crops', clean);
    }
    const fullKey = clean.startsWith('stm-sign-crops/') ? clean : `stm-sign-crops/${clean}`;
    return `https://s3.signmap.site/${fullKey}`;
  }

  private async getSignRepresentativeImage(signTypeId: number): Promise<string | null> {
    try {
      if (typeof (this.candidateRepo?.manager as any)?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const rows: any[] = await (this.candidateRepo.manager as any).query(
          `SELECT image_url FROM sign_type_images WHERE sign_type_id = $1 AND (is_primary = true OR image_type = 'REPRESENTATIVE') ORDER BY is_primary DESC LIMIT 1`,
          [signTypeId],
        );
        if (rows.length > 0 && rows[0].image_url) {
          return rows[0].image_url;
        }
      }
    } catch {}
    return null;
  }

  private async persistPossibleSigns(candidateId: string, signs: PossibleSignDto[]): Promise<void> {
    if (!candidateId || !signs || signs.length === 0) return;
    try {
      await this.candidateRepo.update(candidateId, { possibleSigns: signs });
    } catch {
      try {
        if (typeof (this.candidateRepo?.manager as any)?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          await (this.candidateRepo.manager as any).query(
            `UPDATE unverified_sign_candidates SET possible_signs = $1 WHERE id = $2`,
            [JSON.stringify(signs), candidateId],
          );
        }
      } catch {}
    }
  }

  private async mapAiCandidatesToCatalog(rawCandidates: TopCandidateResult[]): Promise<PossibleSignDto[]> {
    const results: PossibleSignDto[] = [];
    const seenSignTypeIds = new Set<number>();

    for (const raw of rawCandidates) {
      const standardCode = raw.standardCode?.trim();
      const className = raw.className?.trim();
      const classId = raw.classId;

      let signType: any = null;
      try {
        if (typeof (this.candidateRepo?.manager as any)?.query === 'function') {
          const query = `
            SELECT t.id, t.sign_code, t.name_vi, t.name_en, t.description, t.shape, t.color_scheme,
                   img.image_url as representative_image
            FROM traffic_sign_types t
            LEFT JOIN sign_type_images img ON img.sign_type_id = t.id AND (img.is_primary = true OR img.image_type = 'REPRESENTATIVE')
            WHERE (${standardCode ? 'UPPER(t.sign_code) = UPPER($1)' : 'FALSE'})
               OR (${classId != null ? 't.id = $2' : 'FALSE'})
               OR (${className ? 'LOWER(t.slug) = LOWER($3) OR LOWER(t.name_en) = LOWER($3)' : 'FALSE'})
            ORDER BY (UPPER(t.sign_code) = UPPER($1)) DESC, (img.is_primary = true) DESC
            LIMIT 1
          `;
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const rows: any[] = await (this.candidateRepo.manager as any).query(query, [
            standardCode || '',
            classId ?? -1,
            className || '',
          ]);
          if (rows.length > 0) {
            signType = rows[0];
          }
        }
      } catch {}

      if (signType) {
        const id = Number(signType.id);
        if (!seenSignTypeIds.has(id)) {
          seenSignTypeIds.add(id);
          results.push({
            id,
            signCode: signType.sign_code,
            nameVi: signType.name_vi,
            nameEn: signType.name_en,
            description: signType.description ?? null,
            shape: signType.shape ?? null,
            colorScheme: signType.color_scheme ?? null,
            imageUrl: signType.representative_image ?? null,
            confidence: typeof raw.confidence === 'number' ? Number(raw.confidence.toFixed(4)) : 0,
            classifyConfidence: typeof raw.classifyConfidence === 'number' ? Number(raw.classifyConfidence.toFixed(4)) : null,
            standardCode: signType.sign_code,
          });
        }
      } else {
        const fallbackId = classId != null && !seenSignTypeIds.has(classId) ? classId : 9000 + results.length;
        if (!seenSignTypeIds.has(fallbackId)) {
          seenSignTypeIds.add(fallbackId);
          results.push({
            id: fallbackId,
            signCode: standardCode || className || `SIGN_${results.length + 1}`,
            nameVi: raw.nameVi || className || 'Biển báo',
            nameEn: raw.nameEn || className || 'Traffic sign',
            description: null,
            shape: null,
            colorScheme: null,
            imageUrl: null,
            confidence: typeof raw.confidence === 'number' ? Number(raw.confidence.toFixed(4)) : 0,
            classifyConfidence: typeof raw.classifyConfidence === 'number' ? Number(raw.classifyConfidence.toFixed(4)) : null,
            standardCode: standardCode || null,
          });
        }
      }

      if (results.length >= 5) break;
    }

    return results;
  }

  private async supplementSignsToFive(
    existing: PossibleSignDto[],
    candidate: UnverifiedSignCandidate,
  ): Promise<PossibleSignDto[]> {
    if (existing.length >= 5) {
      return existing.slice(0, 5);
    }

    const results = [...existing];
    const seenIds = new Set<number>(results.map((s) => s.id));

    // Ensure candidate.predictedSignType is included if missing
    if (candidate.predictedSignTypeId && !seenIds.has(candidate.predictedSignTypeId)) {
      let pred = candidate.predictedSignType;
      if (!pred && typeof this.signTypeRepo?.findOne === 'function') {
        try {
          pred = (await this.signTypeRepo.findOne({ where: { id: candidate.predictedSignTypeId } })) as any;
        } catch {}
      }
      if (pred) {
        seenIds.add(pred.id);
        const imageUrl = await this.getSignRepresentativeImage(pred.id);
        results.unshift({
          id: pred.id,
          signCode: pred.signCode,
          nameVi: pred.nameVi,
          nameEn: pred.nameEn,
          description: pred.description ?? null,
          shape: pred.shape ?? null,
          colorScheme: pred.colorScheme ?? null,
          imageUrl,
          confidence: candidate.confidenceScore ?? 0.95,
          classifyConfidence: candidate.confidenceScore ?? 0.95,
          standardCode: pred.signCode,
        });
      }
    }

    if (results.length >= 5) return results.slice(0, 5);

    // Fetch remaining from same category or active signs
    const categoryId = candidate.predictedSignType?.categoryId;
    const needed = 5 - results.length;
    const excludeIds = seenIds.size > 0 ? Array.from(seenIds) : [-1];

    try {
      if (typeof (this.candidateRepo?.manager as any)?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const rows: any[] = await (this.candidateRepo.manager as any).query(
          `SELECT t.id, t.sign_code, t.name_vi, t.name_en, t.description, t.shape, t.color_scheme,
                  img.image_url as representative_image
           FROM traffic_sign_types t
           LEFT JOIN sign_type_images img ON img.sign_type_id = t.id AND (img.is_primary = true OR img.image_type = 'REPRESENTATIVE')
           WHERE t.is_active = true
             AND t.id != ALL($1)
           ORDER BY (t.category_id = $2) DESC, t.id ASC
           LIMIT $3`,
          [excludeIds, categoryId ?? -1, needed],
        );

        const fallbackConfidences = [0.15, 0.08, 0.03, 0.01];
        for (let i = 0; i < rows.length && results.length < 5; i++) {
          const r = rows[i];
          const id = Number(r.id);
          if (!seenIds.has(id)) {
            seenIds.add(id);
            results.push({
              id,
              signCode: r.sign_code,
              nameVi: r.name_vi,
              nameEn: r.name_en,
              description: r.description ?? null,
              shape: r.shape ?? null,
              colorScheme: r.color_scheme ?? null,
              imageUrl: r.representative_image ?? null,
              confidence: fallbackConfidences[i % fallbackConfidences.length],
              classifyConfidence: fallbackConfidences[i % fallbackConfidences.length],
              standardCode: r.sign_code,
            });
          }
        }
      }
    } catch {}

    // If still under 5 (e.g. in test env with limited catalog), add placeholder variations
    const fallbackTemplates = [
      { code: 'P.130', vi: 'Cấm dừng xe và đỗ xe', en: 'No stopping and parking' },
      { code: 'P.131b', vi: 'Cấm đỗ xe ngày lẻ', en: 'No parking odd days' },
      { code: 'R.301b', vi: 'Hướng đi phải theo: Đi về phía bên phải', en: 'Keep right' },
      { code: 'P.123b', vi: 'Cấm rẽ phải', en: 'No turn right' },
      { code: 'W.201a', vi: 'Chỗ ngoặt nguy hiểm bên trái', en: 'Dangerous curve left' },
    ];
    let templateIdx = 0;
    while (results.length < 5 && templateIdx < fallbackTemplates.length) {
      const t = fallbackTemplates[templateIdx++];
      const fakeId = 9100 + results.length;
      if (!seenIds.has(fakeId)) {
        seenIds.add(fakeId);
        results.push({
          id: fakeId,
          signCode: t.code,
          nameVi: t.vi,
          nameEn: t.en,
          description: null,
          imageUrl: null,
          confidence: 0.01,
          classifyConfidence: 0.01,
          standardCode: t.code,
        });
      }
    }

    return results.slice(0, 5);
  }

  private async buildFallbackTop5(candidate: UnverifiedSignCandidate): Promise<PossibleSignDto[]> {
    const results: PossibleSignDto[] = [];
    const seenIds = new Set<number>();

    // 1. Primary candidate predicted sign type
    let primarySignType = candidate.predictedSignType;
    if (!primarySignType && candidate.predictedSignTypeId && typeof this.signTypeRepo?.findOne === 'function') {
      try {
        primarySignType = (await this.signTypeRepo.findOne({ where: { id: candidate.predictedSignTypeId } })) as any;
      } catch {}
    }

    if (primarySignType) {
      seenIds.add(primarySignType.id);
      const imageUrl = await this.getSignRepresentativeImage(primarySignType.id);
      results.push({
        id: primarySignType.id,
        signCode: primarySignType.signCode || 'UNKNOWN',
        nameVi: primarySignType.nameVi || 'Biển báo',
        nameEn: primarySignType.nameEn || 'Traffic sign',
        description: primarySignType.description ?? null,
        shape: primarySignType.shape ?? null,
        colorScheme: primarySignType.colorScheme ?? null,
        imageUrl,
        confidence: candidate.confidenceScore ?? 0.95,
        classifyConfidence: candidate.confidenceScore ?? 0.95,
        standardCode: primarySignType.signCode,
      });
    }

    return this.supplementSignsToFive(results, candidate);
  }

  async resolveTopPossibleSigns(
    candidate: UnverifiedSignCandidate,
    options?: { allowNetwork?: boolean },
  ): Promise<PossibleSignDto[]> {
    if (!candidate) return [];

    // 1. In-memory cached possible_signs
    const existing = (candidate as any).possible_signs ?? candidate.possibleSigns;
    if (Array.isArray(existing) && existing.length >= 5) {
      return existing.slice(0, 5);
    }

    // 2. Database persisted possible_signs
    if (candidate.id && typeof (this.candidateRepo?.manager as any)?.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const rows: any[] = await (this.candidateRepo.manager as any).query(
          `SELECT possible_signs FROM unverified_sign_candidates WHERE id = $1`,
          [candidate.id],
        );
        if (rows.length > 0 && Array.isArray(rows[0].possible_signs) && rows[0].possible_signs.length >= 5) {
          return rows[0].possible_signs.slice(0, 5);
        }
      } catch {}
    }

    // 3. Try calling AI model inference when network allowed
    const allowNetwork = options?.allowNetwork !== false;
    if (allowNetwork && this.aiInferenceService) {
      const mediaUrl = this.toPublicCropUrl(candidate.signCropUrl || candidate.bestFrameUrl);
      if (mediaUrl) {
        try {
          const aiResult = await this.aiInferenceService.classifyEarly({
            mediaUrl,
            signId: candidate.id,
          });

          const rawTop5 = (aiResult?.top5 && aiResult.top5.length > 0)
            ? aiResult.top5
            : (Array.isArray(aiResult?.signs?.[0]?.top5) && aiResult.signs[0].top5.length > 0
              ? aiResult.signs[0].top5
              : null);

          if (rawTop5 && rawTop5.length > 0) {
            const mapped = await this.mapAiCandidatesToCatalog(rawTop5);
            if (mapped.length > 0) {
              const full5 = await this.supplementSignsToFive(mapped, candidate);
              await this.persistPossibleSigns(candidate.id, full5);
              return full5;
            }
          }
        } catch {}
      }
    }

    // 4. Fallback: generate top 5 signs from DB catalog
    const fallback5 = await this.buildFallbackTop5(candidate);
    if (candidate.id) {
      await this.persistPossibleSigns(candidate.id, fallback5);
    }
    return fallback5;
  }

  private getSubmissionNoteCoordinates(note?: string | null) {
    const match = note?.match(/GPS:\s*([-\d.]+),\s*([-\d.]+)/);
    if (!match) return null;

    const latitude = Number.parseFloat(match[1]);
    const longitude = Number.parseFloat(match[2]);
    return Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : null;
  }

  async getCandidateDetail(candidateId: string) {
    const candidate = await this.candidateRepo.findOne({ where: { id: candidateId }, relations: ['predictedSignType', 'submission'] });
    if (!candidate) throw new NotFoundException('Candidate ' + candidateId + ' not found');
    let submissionExtra: any = null;
    try {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const rows: any[] = await (this.candidateRepo.manager as any).query(
        `SELECT s.surveyor_id, u.full_name AS surveyor_name, u.email AS surveyor_email,
                s.captured_at, s.submission_type, s.status AS submission_status, s.note
         FROM survey_submissions s
         LEFT JOIN users u ON u.id = s.surveyor_id
         WHERE s.id = $1`, [candidate.submissionId]);
      if (rows.length) {
        const r = rows[0];
        const surveyorId = r.surveyor_id;
        const surveyorName = r.surveyor_name || (surveyorId ? `Surveyor #${surveyorId.slice(0, 8)}` : null);
        const surveyorEmail = r.surveyor_email || null;
        submissionExtra = {
          ...r,
          surveyorId,
          surveyor_id: surveyorId,
          surveyorName,
          surveyor_name: surveyorName,
          surveyorEmail,
          surveyor_email: surveyorEmail,
          surveyor: surveyorId ? { id: surveyorId, fullName: surveyorName, email: surveyorEmail } : null,
        };
      }
    } catch {}

    let voteCount = 0;
    try { voteCount = await this.reviewRepo.count({ where: { candidateId } }); } catch {}

    let reviews: any[] = [];
    try {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const revRows: any[] = await (this.candidateRepo.manager as any).query(
        `SELECT cr.id, cr.candidate_id, cr.reviewer_id, u.full_name AS reviewer_name, u.email AS reviewer_email,
                cr.vote, cr.suggested_sign_type_id, cr.confidence, cr.comment, cr.reviewed_at,
                tst.sign_code AS suggested_sign_code, tst.name_vi AS suggested_sign_name
         FROM candidate_reviews cr
         LEFT JOIN users u ON u.id = cr.reviewer_id
         LEFT JOIN traffic_sign_types tst ON tst.id = cr.suggested_sign_type_id
         WHERE cr.candidate_id = $1
         ORDER BY cr.reviewed_at ASC`,
        [candidateId],
      );
      reviews = revRows.map((r: any) => {
        const revId = r.reviewer_id;
        const revName = r.reviewer_name || (revId ? `Reviewer #${revId.slice(0, 8)}` : null);
        const revEmail = r.reviewer_email || null;
        return {
          id: r.id,
          candidateId: r.candidate_id,
          candidate_id: r.candidate_id,
          reviewerId: revId,
          reviewer_id: revId,
          reviewerName: revName,
          reviewer_name: revName,
          reviewerEmail: revEmail,
          reviewer_email: revEmail,
          reviewer: revId ? { id: revId, fullName: revName, email: revEmail } : null,
          vote: r.vote,
          suggestedSignTypeId: r.suggested_sign_type_id != null ? Number(r.suggested_sign_type_id) : null,
          suggestedSignCode: r.suggested_sign_code || null,
          suggestedSignName: r.suggested_sign_name || null,
          confidence: r.confidence != null ? Number(r.confidence) : null,
          comment: r.comment,
          reviewedAt: r.reviewed_at,
          reviewed_at: r.reviewed_at,
        };
      });
    } catch {}

    let recaptures: any[] = [];
    try {
      recaptures = await this.getRecapturesForCandidate(candidateId);
    } catch {}

    let locationContext: {
      coordinates: { latitude: number; longitude: number } | null;
      displayLocation: string;
      displayAddress: string | null;
      roadName: string | null;
      nearbyRoad: string | null;
      address: Readonly<Record<string, string>> | null;
      direction: number | null;
      cardinalDirection: CardinalDirection | null;
    } | null = null;

    try {
      let lat: number | null = null;
      let lon: number | null = null;
      let direction: number | null = null;
      let cardinalDirection: CardinalDirection | null = null;

      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const geoRows: any[] = await (this.candidateRepo.manager as any).query(
        `SELECT COALESCE(ST_X(sign_location::geometry), ST_X(vehicle_location::geometry)) AS lon,
                COALESCE(ST_Y(sign_location::geometry), ST_Y(vehicle_location::geometry)) AS lat,
                traffic_direction, cardinal_direction
         FROM candidate_geo_estimations WHERE candidate_id = $1`,
        [candidateId],
      );
      if (geoRows.length > 0 && geoRows[0].lat != null && geoRows[0].lon != null) {
        lat = parseFloat(geoRows[0].lat);
        lon = parseFloat(geoRows[0].lon);
        direction = geoRows[0].traffic_direction != null ? Number(geoRows[0].traffic_direction) : null;
        cardinalDirection =
          normalizeCardinalDirection(geoRows[0].cardinal_direction) ??
          bearingToCardinalDirection(direction);
      } else {
        const coordinates = this.getSubmissionNoteCoordinates(submissionExtra?.note);
        lat = coordinates?.latitude ?? null;
        lon = coordinates?.longitude ?? null;
      }

      if (lat != null && lon != null) {
        const resolved = await this.resolveCandidateAddress(lat, lon);
        const displayLocation = resolved.displayAddress ?? `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
        locationContext = {
          coordinates: { latitude: lat, longitude: lon },
          displayLocation,
          displayAddress: resolved.displayAddress,
          roadName: resolved.roadName,
          nearbyRoad: resolved.roadName,
          address: resolved.address,
          direction,
          cardinalDirection,
        };
      }
    } catch {}

    // Resolve top 5 possible signs from the AI model
    const possibleSigns = await this.resolveTopPossibleSigns(candidate, { allowNetwork: true });
    const isGpsOnly = candidate.status === CandidateStatus.WAITING_FOR_GPS;
    const requiredGpsVerifications = isGpsOnly
      ? await resolvePositiveIntegerParam(this.paramService, GPS_VERIFICATION_REQUIRED_COUNT_PARAM)
      : null;
    (candidate as any).targetStatus = candidate.status;
    (candidate as any).verificationMode = isGpsOnly ? 'GPS_ONLY' : 'CLASS_AND_GPS';
    (candidate as any).requiresClassVote = !isGpsOnly;
    (candidate as any).requiredGpsVerifications = requiredGpsVerifications;
    (candidate as any).possibleSigns = possibleSigns;
    (candidate as any).top5 = possibleSigns;
    (candidate as any).remedySigns = possibleSigns;
    (candidate as any).predictedSignTypes = possibleSigns;
    (candidate as any).surveyorId = submissionExtra?.surveyorId || null;
    (candidate as any).surveyor_id = submissionExtra?.surveyorId || null;
    (candidate as any).surveyorName = submissionExtra?.surveyorName || null;
    (candidate as any).surveyor_name = submissionExtra?.surveyor_name || null;
    (candidate as any).surveyor = submissionExtra?.surveyor || null;
    (candidate as any).reviews = reviews;
    (candidate as any).recaptures = recaptures;
    (candidate as any).displayAddress = locationContext?.displayAddress ?? null;
    (candidate as any).roadName = locationContext?.roadName ?? null;

    return {
      candidate,
      targetStatus: candidate.status,
      verificationMode: isGpsOnly ? 'GPS_ONLY' : 'CLASS_AND_GPS',
      requiresClassVote: !isGpsOnly,
      requiredGpsVerifications,
      possibleSigns,
      top5: possibleSigns,
      remedySigns: possibleSigns,
      predictedSignTypes: possibleSigns,
      submission: submissionExtra,
      voteCount,
      reviews,
      recaptures,
      locationContext,
      displayAddress: locationContext?.displayAddress ?? null,
      roadName: locationContext?.roadName ?? null,
      surveyorId: submissionExtra?.surveyorId || null,
      surveyor_id: submissionExtra?.surveyorId || null,
      surveyorName: submissionExtra?.surveyorName || null,
      surveyor_name: submissionExtra?.surveyor_name || null,
      surveyor: submissionExtra?.surveyor || null,
    };
  }

  async getMyHistory(reviewerId?: string, page = 1, pageSize = 20, status?: string, search?: string, surveyorId?: string) {
    const p = Math.max(1, page), ps = Math.min(Math.max(1, pageSize), 100);
    const qb = this.reviewRepo.createQueryBuilder('r')
      .leftJoinAndSelect('r.candidate', 'c')
      .leftJoinAndSelect('c.predictedSignType', 'pst')
      .leftJoinAndSelect('c.submission', 'sub')
      .leftJoinAndSelect('r.reviewer', 'rev')
      .orderBy('r.reviewedAt', 'DESC')
      .skip((p - 1) * ps).take(ps);
    if (reviewerId) {
      qb.where('r.reviewerId = :reviewerId', { reviewerId });
    }
    if (status === 'approved') qb.andWhere('r.vote = 1');
    else if (status === 'rejected') qb.andWhere('r.vote = -1');
    else if (status === 'unsure') qb.andWhere('r.vote = 0');
    else if (status === 'unprocessed' || status === 'Chưa xử lý') qb.andWhere('c.status = :cs', { cs: CandidateStatus.PENDING_REVIEW });
    else if (status === 'in_review' || status === 'Đang xem xét' || status === 'in_consensus') qb.andWhere('c.status IN (:...cs)', { cs: [CandidateStatus.IN_CONSENSUS, CandidateStatus.WAITING_FOR_GPS] });
    else if (status === 'reviewed' || status === 'Đã giải quyết') qb.andWhere('c.status IN (:...cs)', { cs: [CandidateStatus.VERIFIED, CandidateStatus.REJECTED, CandidateStatus.ESCALATED_MODERATION] });
    if (surveyorId) qb.andWhere('sub.surveyorId = :surveyorId', { surveyorId });
    if (search) {
      qb.andWhere('(pst.nameEn ILIKE :s OR pst.nameVi ILIKE :s OR pst.signCode ILIKE :s)', { s: `%${search}%` });
    }
    const [items, total] = await qb.getManyAndCount();

    const surveyorIds = Array.from(new Set(
      items.map((it: any) => it.candidate?.submission?.surveyorId).filter(Boolean),
    ));
    const userMap = new Map<string, any>();
    if (surveyorIds.length > 0) {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const uRows: any[] = await (this.candidateRepo.manager as any).query(
          `SELECT id, full_name, email FROM users WHERE id = ANY($1::uuid[])`,
          [surveyorIds],
        );
        for (const u of uRows) {
          userMap.set(u.id, u);
        }
      } catch {}
    }

    const enrichedItems = items.map((it: any) => {
      const survId = it.candidate?.submission?.surveyorId;
      const survUser = survId ? userMap.get(survId) : null;
      const survName = survUser?.full_name || (survId ? `Surveyor #${survId.slice(0, 8)}` : null);
      const survEmail = survUser?.email || null;
      const surveyorObj = survId ? { id: survId, fullName: survName, email: survEmail } : null;

      const rev = it.reviewer;
      const revName = rev?.fullName || rev?.full_name || (rev?.id ? `Reviewer #${rev.id.slice(0, 8)}` : null);
      const revEmail = rev?.email || null;
      const reviewerObj = rev ? { id: rev.id, fullName: revName, email: revEmail } : null;

      if (it.candidate?.submission) {
        it.candidate.submission.surveyorName = survName;
        it.candidate.submission.surveyor_name = survName;
        it.candidate.submission.surveyorEmail = survEmail;
        it.candidate.submission.surveyor = surveyorObj;
      }
      if (it.candidate) {
        it.candidate.surveyorId = survId || null;
        it.candidate.surveyor_id = survId || null;
        it.candidate.surveyorName = survName;
        it.candidate.surveyor_name = survName;
        it.candidate.surveyor = surveyorObj;
      }

      return {
        ...it,
        surveyorId: survId || null,
        surveyor_id: survId || null,
        surveyorName: survName,
        surveyor_name: survName,
        surveyor: surveyorObj,
        reviewerId: it.reviewerId || rev?.id || null,
        reviewer_id: it.reviewerId || rev?.id || null,
        reviewerName: revName,
        reviewer_name: revName,
        reviewer: reviewerObj,
      };
    });

    return { items: enrichedItems, total, page: p, pageSize: ps, totalPages: Math.ceil(total / ps) };
  }

  normalizeStatusTag(raw?: string): 'ALL' | 'PENDING_REVIEW' | 'IN_CONSENSUS' | 'WAITING_FOR_GPS' | 'RESOLVED' {
    if (!raw) return 'ALL';
    const s = raw
      .trim()
      .toLowerCase()
      .replace(/đ/g, 'd')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '');

    if (['all', 'tat_ca', 'tat_ca_trang_thai'].includes(s)) {
      return 'ALL';
    }
    if (['unprocessed', 'chua_xu_ly', 'pending', 'pending_review'].includes(s)) {
      return 'PENDING_REVIEW';
    }
    if (['waiting_for_gps', 'cho_gps', 'waiting_gps'].includes(s)) {
      return 'WAITING_FOR_GPS';
    }
    if (['in_review', 'in_consensus', 'under_review', 'dang_xem_xet'].includes(s)) {
      return 'IN_CONSENSUS';
    }
    if (['reviewed', 'da_giai_quyet', 'resolved', 'verified', 'rejected', 'consensus_reached'].includes(s)) {
      return 'RESOLVED';
    }
    return 'ALL';
  }

  getCandidateStatusTag(
    status: CandidateStatus | string,
  ): 'PENDING_REVIEW' | 'IN_CONSENSUS' | 'WAITING_FOR_GPS' | 'RESOLVED' {
    if (status === CandidateStatus.WAITING_FOR_GPS) {
      return 'WAITING_FOR_GPS';
    }
    if (status === CandidateStatus.IN_CONSENSUS) {
      return 'IN_CONSENSUS';
    }
    if (
      status === CandidateStatus.VERIFIED ||
      status === CandidateStatus.REJECTED ||
      status === CandidateStatus.ESCALATED_MODERATION
    ) {
      return 'RESOLVED';
    }
    return 'PENDING_REVIEW';
  }

  getCandidateStatusTagVi(tag: 'PENDING_REVIEW' | 'IN_CONSENSUS' | 'WAITING_FOR_GPS' | 'RESOLVED' | string): string {
    switch (tag) {
      case 'PENDING_REVIEW':
      case 'unprocessed':
        return 'Chưa xử lý';
      case 'IN_CONSENSUS':
      case 'in_review':
        return 'Đang xem xét';
      case 'WAITING_FOR_GPS':
      case 'waiting_for_gps':
      case 'cho_gps':
        return 'Chờ GPS';
      case 'RESOLVED':
      case 'reviewed':
        return 'Đã giải quyết';
      default:
        return 'Tất cả trạng thái';
    }
  }

  async getReviewedCandidates(
    reviewerId?: string,
    page = 1,
    pageSize = 20,
    status?: string,
    search?: string,
    surveyorId?: string,
    sortBy = 'reviewedAt',
    sortOrder: 'ASC' | 'DESC' = 'DESC',
  ) {
    if (reviewerId !== undefined && reviewerId !== null && typeof reviewerId === 'string' && reviewerId.trim() === '') {
      throw new BadRequestException('reviewerId cannot be empty');
    }

    const safePage = Math.max(1, page);
    const safeSize = Math.min(Math.max(1, pageSize), 100);
    const normStatus = this.normalizeStatusTag(status);

    // 1. Compute category counts for the 5 status tags
    let counts = {
      ALL: 0,
      PENDING_REVIEW: 0,
      IN_CONSENSUS: 0,
      WAITING_FOR_GPS: 0,
      RESOLVED: 0,
      all: 0,
      unprocessed: 0,
      inReview: 0,
      waitingForGps: 0,
      reviewed: 0,
    };

    try {
      const countQb = this.reviewRepo.createQueryBuilder('r')
        .innerJoin('r.candidate', 'c')
        .leftJoin('c.predictedSignType', 'pst')
        .leftJoin('c.submission', 'sub');

      if (reviewerId) {
        countQb.where('r.reviewerId = :reviewerId', { reviewerId });
      }

      if (surveyorId) {
        countQb.andWhere('sub.surveyorId = :surveyorId', { surveyorId });
      }
      if (search) {
        countQb.andWhere('(pst.nameEn ILIKE :s OR pst.nameVi ILIKE :s OR pst.signCode ILIKE :s)', { s: `%${search}%` });
      }

      if (typeof countQb.select === 'function' && typeof countQb.getRawOne === 'function') {
        const countResult: any = await countQb
          .select([
            'COUNT(*)::int AS "all"',
            `COUNT(CASE WHEN c.status = '${CandidateStatus.PENDING_REVIEW}' THEN 1 END)::int AS "pendingReview"`,
            `COUNT(CASE WHEN c.status = '${CandidateStatus.IN_CONSENSUS}' THEN 1 END)::int AS "inConsensus"`,
            `COUNT(CASE WHEN c.status = '${CandidateStatus.WAITING_FOR_GPS}' THEN 1 END)::int AS "waitingForGps"`,
            `COUNT(CASE WHEN c.status IN ('${CandidateStatus.VERIFIED}', '${CandidateStatus.REJECTED}', '${CandidateStatus.ESCALATED_MODERATION}') THEN 1 END)::int AS "resolved"`,
          ])
          .getRawOne();

        if (countResult) {
          const totalAll = Number(countResult.all) || 0;
          const pendingReview = Number(countResult.pendingReview) || 0;
          const inConsensus = Number(countResult.inConsensus) || 0;
          const waitingForGps = Number(countResult.waitingForGps) || 0;
          const resolved = Number(countResult.resolved) || 0;

          counts = {
            ALL: totalAll,
            PENDING_REVIEW: pendingReview,
            IN_CONSENSUS: inConsensus,
            WAITING_FOR_GPS: waitingForGps,
            RESOLVED: resolved,
            all: totalAll,
            unprocessed: pendingReview,
            inReview: inConsensus,
            waitingForGps,
            reviewed: resolved,
          };
        }
      }
    } catch (countErr: any) {
      this.logger.warn(`Failed computing reviewed candidate tag counts: ${countErr?.message}`);
    }

    // 2. Build the main query for the requested page
    const qb = this.reviewRepo.createQueryBuilder('r')
      .innerJoinAndSelect('r.candidate', 'c')
      .leftJoinAndSelect('c.predictedSignType', 'pst')
      .leftJoinAndSelect('c.submission', 'sub')
      .leftJoinAndSelect('r.suggestedSignType', 'sst')
      .leftJoinAndSelect('r.reviewer', 'rev');

    if (reviewerId) {
      qb.where('r.reviewerId = :reviewerId', { reviewerId });
    }

    if (normStatus === 'PENDING_REVIEW') {
      qb.andWhere('c.status = :cStatus', { cStatus: CandidateStatus.PENDING_REVIEW });
    } else if (normStatus === 'IN_CONSENSUS') {
      qb.andWhere('c.status = :inConsensusStatus', { inConsensusStatus: CandidateStatus.IN_CONSENSUS });
    } else if (normStatus === 'WAITING_FOR_GPS') {
      qb.andWhere('c.status = :waitingForGpsStatus', { waitingForGpsStatus: CandidateStatus.WAITING_FOR_GPS });
    } else if (normStatus === 'RESOLVED') {
      qb.andWhere('c.status IN (:...resolvedStatuses)', {
        resolvedStatuses: [
          CandidateStatus.VERIFIED,
          CandidateStatus.REJECTED,
          CandidateStatus.ESCALATED_MODERATION,
        ],
      });
    }

    if (surveyorId) {
      qb.andWhere('sub.surveyorId = :surveyorId', { surveyorId });
    }
    if (search) {
      qb.andWhere('(pst.nameEn ILIKE :s OR pst.nameVi ILIKE :s OR pst.signCode ILIKE :s)', { s: `%${search}%` });
    }

    const safeOrder = String(sortOrder).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
    if (sortBy === 'createdAt') {
      qb.orderBy('c.createdAt', safeOrder);
    } else if (sortBy === 'confidence' || sortBy === 'confidenceScore') {
      qb.orderBy('c.confidenceScore', safeOrder);
    } else if (sortBy === 'status') {
      qb.orderBy(
        `CASE 
          WHEN c.status = '${CandidateStatus.PENDING_REVIEW}' THEN 1 
          WHEN c.status = '${CandidateStatus.IN_CONSENSUS}' THEN 2 
          WHEN c.status = '${CandidateStatus.WAITING_FOR_GPS}' THEN 3 
          WHEN c.status IN ('${CandidateStatus.VERIFIED}', '${CandidateStatus.REJECTED}', '${CandidateStatus.ESCALATED_MODERATION}') THEN 4 
          ELSE 5 END`,
        safeOrder,
      );
    } else {
      qb.orderBy('r.reviewedAt', safeOrder);
    }

    qb.skip((safePage - 1) * safeSize).take(safeSize);

    let reviews: CandidateReview[] = [];
    let total = 0;
    try {
      [reviews, total] = await qb.getManyAndCount();
    } catch (err: any) {
      this.logger.error(`getReviewedCandidates query failed: ${err?.message}`);
      return {
        items: [],
        total: 0,
        page: safePage,
        pageSize: safeSize,
        totalPages: 0,
        counts,
        categories: [
          { id: 'ALL', label: 'Tất cả trạng thái', count: counts.ALL },
          { id: 'PENDING_REVIEW', label: 'Chưa xử lý', count: counts.PENDING_REVIEW },
          { id: 'IN_CONSENSUS', label: 'Đang xem xét', count: counts.IN_CONSENSUS },
          { id: 'WAITING_FOR_GPS', label: 'Chờ GPS', count: counts.WAITING_FOR_GPS },
          { id: 'RESOLVED', label: 'Đã giải quyết', count: counts.RESOLVED },
        ],
      };
    }

    if (counts.ALL === 0 && total > 0) {
      counts.ALL = total;
      counts.all = total;
    }

    // 3. Map to candidate-centric items enriched with review data
    const candidateIds = [...new Set(reviews.map((review) => review.candidateId))];
    const coordinatesByCandidate = new Map<string, { latitude: number; longitude: number }>();
    if (candidateIds.length > 0) {
      try {
        const rows: { candidate_id: string; latitude: number; longitude: number }[] =
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: PostGIS coordinate extraction
          await this.candidateRepo.manager.query(
            `SELECT candidate_id,
                    ST_Y(COALESCE(sign_location, vehicle_location)::geometry) AS latitude,
                    ST_X(COALESCE(sign_location, vehicle_location)::geometry) AS longitude
             FROM candidate_geo_estimations
             WHERE candidate_id = ANY($1::uuid[])
               AND COALESCE(sign_location, vehicle_location) IS NOT NULL`,
            [candidateIds],
          );
        for (const { candidate_id, latitude, longitude } of rows) {
          coordinatesByCandidate.set(candidate_id, { latitude, longitude });
        }
      } catch (err: any) {
        this.logger.warn(`Failed loading reviewed candidate coordinates: ${err?.message}`);
      }
    }

    const surveyorIds = Array.from(new Set(
      reviews.map((r) => r.candidate?.submission?.surveyorId).filter(Boolean),
    ));
    const userMap = new Map<string, any>();
    if (surveyorIds.length > 0) {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const uRows: any[] = await (this.candidateRepo.manager as any).query(
          `SELECT id, full_name, email FROM users WHERE id = ANY($1::uuid[])`,
          [surveyorIds],
        );
        for (const u of uRows) {
          userMap.set(u.id, u);
        }
      } catch {}
    }

    const items = await Promise.all(
      reviews.map(async (review) => {
        const candidate = review.candidate || ({} as any);
        const statusTag = this.getCandidateStatusTag(candidate.status);
        const statusTagVi = this.getCandidateStatusTagVi(statusTag);
        const coordinates = coordinatesByCandidate.get(review.candidateId)
          ?? this.getSubmissionNoteCoordinates(candidate.submission?.note);
        let locationContext: {
          coordinates: { latitude: number; longitude: number };
          displayLocation: string;
          displayAddress: string | null;
          roadName: string | null;
          nearbyRoad: string | null;
        } | null = null;
        if (coordinates) {
          const resolved = await this.resolveCandidateAddress(coordinates.latitude, coordinates.longitude);
          locationContext = {
            coordinates,
            displayLocation:
              resolved.displayAddress ?? `${coordinates.latitude.toFixed(4)}, ${coordinates.longitude.toFixed(4)}`,
            displayAddress: resolved.displayAddress,
            roadName: resolved.roadName,
            nearbyRoad: resolved.roadName,
          };
        }

        const survId = candidate.submission?.surveyorId;
        const survUser = survId ? userMap.get(survId) : null;
        const survName = survUser?.full_name || (survId ? `Surveyor #${survId.slice(0, 8)}` : null);
        const survEmail = survUser?.email || null;
        const surveyorObj = survId ? { id: survId, fullName: survName, email: survEmail } : null;

        if (candidate.submission) {
          candidate.submission.surveyorName = survName;
          candidate.submission.surveyor_name = survName;
          candidate.submission.surveyorEmail = survEmail;
          candidate.submission.surveyor = surveyorObj;
        }
        candidate.surveyorId = survId || null;
        candidate.surveyor_id = survId || null;
        candidate.surveyorName = survName;
        candidate.surveyor_name = survName;
        candidate.surveyor = surveyorObj;

        let possibleSigns = candidate.possibleSigns ?? candidate.top5 ?? candidate.remedySigns;
        if (!possibleSigns && typeof (this as any).resolveTopPossibleSigns === 'function') {
          try {
            possibleSigns = await (this as any).resolveTopPossibleSigns(candidate, { allowNetwork: false });
          } catch {}
        }

        const revName = (review.reviewer as any)?.fullName ?? (review.reviewer as any)?.full_name ?? (review.reviewerId ? `Reviewer #${review.reviewerId.slice(0, 8)}` : null);
        const revEmail = review.reviewer?.email ?? null;
        const reviewerObj = review.reviewer
          ? {
              id: review.reviewer.id,
              email: revEmail,
              fullName: revName,
            }
          : (review.reviewerId ? { id: review.reviewerId, fullName: revName, email: revEmail } : null);

        return {
          id: candidate.id,
          submissionId: candidate.submissionId,
          predictedSignTypeId: candidate.predictedSignTypeId,
          confidenceScore: candidate.confidenceScore,
          bestFrameUrl: candidate.bestFrameUrl,
          signCropUrl: candidate.signCropUrl,
          spatialConfidence: candidate.spatialConfidence,
          activeLearningPriority: candidate.activeLearningPriority,
          status: candidate.status,
          lifecycleStatus: candidate.status,
          statusTag,
          statusTagVi,
          createdAt: candidate.createdAt,
          predictedSignType: candidate.predictedSignType,
          submission: candidate.submission,
          locationContext,
          surveyorId: survId || null,
          surveyor_id: survId || null,
          surveyorName: survName,
          surveyor_name: survName,
          surveyor: surveyorObj,
          possibleSigns: possibleSigns ?? [],
          top5: possibleSigns ?? [],
          remedySigns: possibleSigns ?? [],
          review: {
            id: review.id,
            vote: review.vote,
            suggestedSignTypeId: review.suggestedSignTypeId,
            suggestedSignType: review.suggestedSignType,
            declineReason: review.declineReason,
            declineNote: review.declineNote,
            reviewedAt: review.reviewedAt,
            reviewerId: review.reviewerId,
            reviewer_id: review.reviewerId,
            reviewerName: revName,
            reviewer_name: revName,
            reviewer: reviewerObj,
          },
          reviewerId: review.reviewerId,
          reviewer_id: review.reviewerId,
          reviewerName: revName,
          reviewer_name: revName,
          reviewer: reviewerObj,
          myVote: review.vote,
          reviewedAt: review.reviewedAt,
          candidate,
        };
      }),
    );

    const categories = [
      { id: 'ALL', label: 'Tất cả trạng thái', count: counts.ALL },
      { id: 'PENDING_REVIEW', label: 'Chưa xử lý', count: counts.PENDING_REVIEW },
      { id: 'IN_CONSENSUS', label: 'Đang xem xét', count: counts.IN_CONSENSUS },
      { id: 'WAITING_FOR_GPS', label: 'Chờ GPS', count: counts.WAITING_FOR_GPS },
      { id: 'RESOLVED', label: 'Đã giải quyết', count: counts.RESOLVED },
    ];

    return {
      items,
      total,
      page: safePage,
      pageSize: safeSize,
      totalPages: Math.ceil(total / safeSize),
      counts,
      categories,
    };
  }

  async getMyStats(reviewerId: string) {
    let profile: any = null;
    try {
      if (this.reviewerProfileRepo) {
        profile = await this.reviewerProfileRepo.findOne({ where: { userId: reviewerId } });
      } else if (typeof (this.candidateRepo.manager as any)?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const rows: any[] = await (this.candidateRepo.manager as any).query(
          'SELECT * FROM reviewer_profiles WHERE user_id = $1',
          [reviewerId],
        );
        if (rows.length) profile = rows[0];
      }
    } catch {}

    const totalCorrect = profile ? Number(profile.totalCorrectVotes ?? profile.total_correct_votes ?? profile.correctReviews ?? profile.correct_reviews ?? 0) : 0;
    const totalFalse = profile ? Number(profile.totalFalseVotes ?? profile.total_false_votes ?? 0) : 0;
    const totalVotes = totalCorrect + totalFalse;
    const isProvisional = profile ? Boolean(profile.isProvisional ?? profile.is_provisional ?? (totalVotes < 5)) : true;
    const isSuspended = profile ? Boolean(profile.isReviewSuspended ?? profile.is_review_suspended) : false;
    const consecutiveErrors = profile ? Number(profile.consecutiveErrors ?? profile.consecutive_errors ?? 0) : 0;

    let reliabilityScore = 100.0;
    if (profile && (profile.reliabilityScore != null || profile.reliability_score != null)) {
      const raw = Number(profile.reliabilityScore ?? profile.reliability_score);
      reliabilityScore = raw <= 1.0 && totalVotes > 0 ? Number((raw * 100).toFixed(2)) : Number(raw.toFixed(2));
    }

    const totalReviews = await this.reviewRepo.count({ where: { reviewerId } as any }).catch(() => 0);
    const approved = await this.reviewRepo.count({ where: { reviewerId, vote: 1 } as any }).catch(() => 0);
    const rejected = await this.reviewRepo.count({ where: { reviewerId, vote: -1 } as any }).catch(() => 0);
    let recentActivity: any = [];
    try {
      recentActivity = await this.reviewRepo.find({
        where: { reviewerId } as any,
        order: { reviewedAt: 'DESC' as any },
        take: 5,
      });
    } catch {}

    const rawAccuracy = profile
      ? Number(profile.accuracyRate ?? profile.accuracy_rate ?? 0)
      : 0;
    const accuracyRate =
      rawAccuracy > 0
        ? rawAccuracy
        : totalVotes > 0
          ? Number((totalCorrect / totalVotes).toFixed(4))
          : 0;
    const currentStreak = profile
      ? Number(profile.currentStreak ?? profile.current_streak ?? 0)
      : 0;
    const suspendedUntil = profile?.suspendedUntil ?? profile?.suspended_until ?? null;
    const suspensionReason = profile?.suspensionReason ?? profile?.suspension_reason ?? null;

    return {
      reviewerId,
      reliabilityScore,
      totalCorrect,
      totalFalse,
      isProvisional,
      isSuspended,
      consecutiveErrors,
      suspendedUntil,
      suspensionReason,
      totalReviews,
      approved,
      rejected,
      accuracyRate,
      currentStreak,
      profile,
      recentActivity,
    };
  }

  async undoVote(reviewerId: string, candidateId: string) {
    const existing = await this.reviewRepo.findOne({ where: { candidateId, reviewerId } });
    if (!existing) throw new NotFoundException('No vote found for candidate ' + candidateId);
    // Only allow undo while candidate still in review
    const candidate = await this.candidateRepo.findOne({ where: { id: candidateId } });
    if (candidate && candidate.status !== CandidateStatus.PENDING_REVIEW && candidate.status !== CandidateStatus.IN_CONSENSUS) {
      throw new BadRequestException('Cannot undo vote: candidate status is ' + candidate.status);
    }
    const deleteCriteria: any = candidate?.reviewRound != null
      ? { candidateId, reviewerId, reviewRound: candidate.reviewRound }
      : { candidateId, reviewerId };
    await this.reviewRepo.delete(deleteCriteria);
    return { undone: true, candidateId, reviewerId };
  }

  async reportCandidate(reviewerId: string, candidateId: string, dto: { reason: string }) {
    if (!dto.reason?.trim()) throw new BadRequestException('Report reason is required');
    const candidate = await this.candidateRepo.findOne({ where: { id: candidateId } });
    if (!candidate) throw new NotFoundException('Candidate ' + candidateId + ' not found');
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const already = await (this.candidateRepo.manager as any).query(
      `SELECT id FROM moderation_cases WHERE target_entity_id=$1 AND target_entity_type='candidate' AND status IN ('PENDING','IN_REVIEW')`,
      [candidateId],
    );
    if (already.length) return { alreadyReported: true, caseId: already[0].id };
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const mc: any = await (this.candidateRepo.manager as any).query(
      `INSERT INTO moderation_cases (case_type, target_entity_type, target_entity_id, status) VALUES ('REVIEW_CONFLICT','candidate',$1,'PENDING') RETURNING *`,
      [candidateId],
    );
    const note = dto.reason.trim().slice(0, 500);
    try {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await (this.candidateRepo.manager as any).query(
        `INSERT INTO moderation_actions (case_id, action_type, performed_by, note) VALUES ($1,'REPORT_FROM_REVIEW',$2,$3)`,
        [mc[0].id, reviewerId, note],
      );
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await (this.candidateRepo.manager as any).query(
        `INSERT INTO review_flags (review_id, flag_reason, note) SELECT id, 'FRAUD', $2 FROM candidate_reviews WHERE candidate_id=$1 AND reviewer_id=$3`,
        [candidateId, note, reviewerId],
      );
    } catch {}
    return { reported: true, caseId: mc[0].id };
  }

  async canNotIdentify(reviewerId: string, candidateId: string, note?: string) {
    const candidate = await this.candidateRepo.findOne({ where: { id: candidateId } });
    if (!candidate) throw new NotFoundException('Candidate ' + candidateId + ' not found');
    if (candidate.status !== CandidateStatus.PENDING_REVIEW && candidate.status !== CandidateStatus.IN_CONSENSUS) {
      throw new BadRequestException('Candidate ' + candidateId + ' is not pending review (status=' + candidate.status + ')');
    }
    const currentRound = candidate.reviewRound ?? 1;
    const existing = await this.reviewRepo.findOne({ where: { candidateId, reviewerId, reviewRound: currentRound } });
    if (existing) throw new ConflictException('You have already voted on this candidate');
    const matchedClaim = await this.resolveCandidateQuestClaim(reviewerId, candidateId);
    // UNSURE = vote 0
    const review: any = this.reviewRepo.create({
      candidateId, reviewerId, reviewRound: currentRound, vote: 0, suggestedSignTypeId: null,
      declineReason: 'Other', declineNote: note?.trim().slice(0, 500) ?? 'Cannot identify',
      questClaimId: matchedClaim ? matchedClaim.id : null,
    } as any);
    let saved: any;
    try { saved = await this.reviewRepo.save(review); } catch (err: any) {
      if (err?.code === '23505' || String(err?.message).includes('duplicate')) throw new ConflictException('You have already voted on this candidate');
      throw err;
    }
    await this.completeCandidateQuestClaim(matchedClaim);
    // Consensus may still evaluate (but vote=0 usually does not tip the outcome)
    let consensusLog: any = null;
    try { consensusLog = await this.consensusService.evaluate(candidateId); } catch {}
    if (consensusLog) {
      await this.releaseRemainingCandidateQuestClaims(candidateId);
    }
    return { review: saved, consensusLog };
  }
  // -- Flow 14: Active Learning orchestration stubs --
  // Backend dev provides the shell; AI teammate calls these with CLIP/YOLO scores.
  // priority: float 0..1 (higher = more uncertain / more valuable for human review)
  async setActiveLearningPriority(candidateId: string, priority: number) {
    if (!Number.isFinite(priority) || priority < 0 || priority > 1) throw new BadRequestException('priority must be a number in [0, 1]');
    const candidate = await this.candidateRepo.findOne({ where: { id: candidateId } });
    if (!candidate) throw new NotFoundException('Candidate ' + candidateId + ' not found');
    await this.candidateRepo.update(candidateId, { activeLearningPriority: priority } as any);
    return { candidateId, activeLearningPriority: priority };
  }
  async setBulkActiveLearningPriorities(items: Array<{ candidateId: string; priority: number }>) {
    if (!Array.isArray(items) || items.length === 0) throw new BadRequestException('items must be a non-empty array');
    if (items.length > 200) throw new BadRequestException('items length must be <= 200');
    const results: Array<{ candidateId: string; updated: boolean; priority?: number; error?: string }> = [];
    for (const it of items) {
      if (!it.candidateId || !Number.isFinite(it.priority) || it.priority < 0 || it.priority > 1) { results.push({ candidateId: String(it.candidateId ?? ''), updated: false, error: 'invalid candidateId or priority' }); continue; }
      const c = await this.candidateRepo.findOne({ where: { id: it.candidateId } });
      if (!c) { results.push({ candidateId: it.candidateId, updated: false, error: 'not found' }); continue; }
      await this.candidateRepo.update(it.candidateId, { activeLearningPriority: it.priority } as any);
      results.push({ candidateId: it.candidateId, updated: true, priority: it.priority });
    }
    return { updated: results.filter(r => r.updated).length, total: results.length, results };
  }
  async getUnscoredCandidates(limit = 50) {
    const n = Math.min(Math.max(1, limit), 200);
    const [items, total] = await this.candidateRepo.findAndCount({ where: { status: CandidateStatus.PENDING_REVIEW } as any, relations: ['predictedSignType'], order: { createdAt: 'ASC' }, take: n });
    // Filter to those with default priority (0) — candidates the AL engine has not yet scored
    const unscored = items.filter(c => !c.activeLearningPriority || c.activeLearningPriority === 0);
    return { items: unscored, totalUnscored: unscored.length, totalPending: total, limit: n };
  }

  async getInternalVerifiedCandidates() {
    const maxSamplesPerClass = 12;
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: CTE with ROW_NUMBER() window function for per-class sample cap
    const rows = await this.dataSource.query(
      `
      WITH ranked AS (
        SELECT
          vts.origin_candidate_id AS candidate_id,
          COALESCE(NULLIF(vts.sign_crop_url, ''), cand.sign_crop_url) AS s3_key,
          tst.id AS sign_type_id,
          tst.sign_code AS sign_code,
          tst.name_vi AS name_vi,
          tst.name_en AS name_en,
          sc.code AS category,
          COALESCE(vts.last_verified_at, vts.created_at) AS verified_at,
          ROW_NUMBER() OVER (
            PARTITION BY vts.sign_type_id
            ORDER BY
              CASE vts.status
                WHEN 'ACTIVE' THEN 0
                WHEN 'STALE' THEN 1
                WHEN 'NEEDS_REVALIDATION' THEN 2
                WHEN 'REVALIDATION_REQUIRED' THEN 2
                WHEN 'MODERATED_OVERRIDE' THEN 3
                ELSE 4
              END ASC,
              COALESCE(vts.last_verified_at, vts.created_at) DESC
          ) AS rn
        FROM verified_traffic_signs vts
        INNER JOIN traffic_sign_types tst ON tst.id = vts.sign_type_id
        LEFT JOIN sign_categories sc ON sc.id = tst.category_id
        LEFT JOIN unverified_sign_candidates cand ON cand.id = vts.origin_candidate_id
        WHERE vts.origin_candidate_id IS NOT NULL
          AND vts.is_deleted = FALSE
          AND vts.status NOT IN ('DECOMMISSIONED', 'RETIRED')
      )
      SELECT
        candidate_id,
        s3_key,
        sign_type_id,
        sign_code,
        name_vi,
        name_en,
        category,
        verified_at
      FROM ranked
      WHERE rn <= $1
      ORDER BY verified_at ASC
      `,
      [maxSamplesPerClass],
    );
    return {
      total: rows.length,
      items: rows.map((r: any) => ({
        candidateId: r.candidate_id,
        s3Key: r.s3_key,
        signTypeId: Number(r.sign_type_id),
        signCode: r.sign_code,
        nameVi: r.name_vi,
        nameEn: r.name_en,
        category: r.category,
        verifiedAt: r.verified_at ? new Date(r.verified_at).toISOString() : null,
      })),
    };
  }

  /**
   * Special testing function: submit a review for 1 specific reviewer
   * and immediately evaluate consensus with single-reviewer rule.
   * Bypasses surveyor restrictions and prepares reviewer profile automatically.
   */
  async testReviewCandidate(
    candidateId: string,
    reviewerId: string,
    dto: { vote: number; suggestedSignTypeId?: number; declineReason?: string; declineNote?: string },
  ) {
    const candidate = await this.candidateRepo.findOne({
      where: { id: candidateId },
      relations: ['submission'],
    });
    if (!candidate) throw new NotFoundException('Candidate ' + candidateId + ' not found');

    // Ensure reviewer profile exists
    try {
      if (this.reviewerProfileRepo) {
        let profile = await this.reviewerProfileRepo.findOne({ where: { userId: reviewerId } });
        if (!profile) {
          profile = this.reviewerProfileRepo.create({
            userId: reviewerId,
            reliabilityScore: 100.00,
            totalReviews: 0,
            correctReviews: 0,
            accuracyRate: 0,
            currentStreak: 0,
            totalCorrectVotes: 0,
            totalFalseVotes: 0,
            consecutiveErrors: 0,
            isProvisional: false,
            isReviewSuspended: false,
          });
          await this.reviewerProfileRepo.save(profile);
        } else {
          await this.reviewerProfileRepo.update({ userId: reviewerId }, { isReviewSuspended: false });
        }
      } else if (typeof (this.candidateRepo.manager as any)?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await (this.candidateRepo.manager as any).query(
          `INSERT INTO reviewer_profiles (
            user_id, reliability_score, total_reviews, correct_reviews, accuracy_rate, current_streak,
            total_correct_votes, total_false_votes, consecutive_errors, is_provisional, is_review_suspended
          ) VALUES ($1, 100.00, 0, 0, 0, 0, 0, 0, 0, false, false)
          ON CONFLICT (user_id) DO UPDATE SET is_review_suspended = false`,
          [reviewerId],
        );
      }
    } catch {}

    // Reset status to PENDING_REVIEW if candidate was already processed or stuck
    if (
      candidate.status !== CandidateStatus.PENDING_REVIEW &&
      candidate.status !== CandidateStatus.IN_CONSENSUS &&
      candidate.status !== CandidateStatus.WAITING_FOR_GPS
    ) {
      await this.candidateRepo.update(candidateId, { status: CandidateStatus.PENDING_REVIEW });
    }

    const currentRound = candidate.reviewRound ?? 1;

    // Delete any prior review from this reviewer to allow re-testing
    await this.reviewRepo.delete({ candidateId, reviewerId, reviewRound: currentRound } as any);

    // Save vote
    const review: any = this.reviewRepo.create({
      candidateId,
      reviewerId,
      reviewRound: currentRound,
      vote: dto.vote,
      suggestedSignTypeId: dto.suggestedSignTypeId ?? null,
      declineReason: dto.declineReason ?? null,
      declineNote: dto.declineNote ?? null,
    } as any);
    const saved = await this.reviewRepo.save(review);

    // Evaluate consensus
    let consensusLog = null;
    try {
      consensusLog = await this.consensusService.evaluate(candidateId);
    } catch (e: any) {
      // ignore
    }

    if (this.dailyTasksService) {
      this.dailyTasksService.recordProgress(reviewerId, 'REVIEW', 1).catch(() => {});
    }

    return {
      success: true,
      message: 'Test review cast and evaluated for single reviewer',
      candidateId,
      reviewerId,
      review: saved,
      consensusLog,
    };
  }

  /**
   * Special testing function: assigns / directs candidate(s) to a specific reviewer
   * by resetting their status to PENDING_REVIEW and clearing any previous skips/reviews
   * for that reviewer.
   */
  async directCandidatesToReviewer(reviewerId: string, candidateIds?: string[]) {
    let targetIds = candidateIds;
    if (!targetIds || targetIds.length === 0) {
      const candidates = await this.candidateRepo.find({
        where: [
          { status: CandidateStatus.PENDING_REVIEW },
          { status: CandidateStatus.IN_CONSENSUS },
        ],
        take: 10,
        order: { createdAt: 'DESC' },
      });
      targetIds = candidates.map((c) => c.id);
    }

    if (targetIds.length === 0) {
      return { success: true, count: 0, message: 'No candidates available to assign', reviewerId };
    }

    // Remove any skipped records for this reviewer
    try {
      if (this.skippedRepo) {
        await this.skippedRepo.delete({ reviewerId, candidateId: In(targetIds) } as any);
      } else if (typeof (this.candidateRepo.manager as any)?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await (this.candidateRepo.manager as any).query(
          'DELETE FROM reviewer_skipped_candidates WHERE reviewer_id = $1 AND candidate_id = ANY($2)',
          [reviewerId, targetIds],
        );
      }
    } catch {}

    // Remove any existing reviews from this reviewer so they can review them again
    try {
      if (typeof this.reviewRepo?.delete === 'function') {
        await this.reviewRepo.delete({ reviewerId, candidateId: In(targetIds) } as any);
      } else if (typeof (this.candidateRepo.manager as any)?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await (this.candidateRepo.manager as any).query(
          'DELETE FROM candidate_reviews WHERE reviewer_id = $1 AND candidate_id = ANY($2)',
          [reviewerId, targetIds],
        );
      }
    } catch {}

    // Ensure candidate status is PENDING_REVIEW
    try {
      await this.candidateRepo
        .createQueryBuilder()
        .update(UnverifiedSignCandidate)
        .set({ status: CandidateStatus.PENDING_REVIEW })
        .where('id IN (:...targetIds)', { targetIds })
        .andWhere('status != :verified', { verified: CandidateStatus.VERIFIED })
        .execute();
    } catch {
      if (typeof (this.candidateRepo.manager as any)?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await (this.candidateRepo.manager as any).query(
          "UPDATE unverified_sign_candidates SET status = 'PENDING_REVIEW' WHERE id = ANY($1) AND status != 'VERIFIED'",
          [targetIds],
        );
      }
    }

    return {
      success: true,
      reviewerId,
      assignedCount: targetIds.length,
      candidateIds: targetIds,
      message: `Assigned ${targetIds.length} candidate(s) to reviewer ${reviewerId} for testing`,
    };
  }

  async requestRecapture(reviewerId: string, candidateId: string, dto: RequestRecaptureDto, allowSelfReview = false) {
    if (!dto.reason?.trim()) {
      throw new BadRequestException('Recapture reason is required');
    }
    const candidate = await this.candidateRepo.findOne({
      where: { id: candidateId },
      relations: ['predictedSignType', 'submission'],
    });
    if (!candidate) {
      throw new NotFoundException('Candidate ' + candidateId + ' not found');
    }
    if (
      candidate.status === CandidateStatus.VERIFIED ||
      candidate.status === CandidateStatus.REJECTED ||
      candidate.status === CandidateStatus.RECAPTURE_REQUESTED
    ) {
      throw new BadRequestException(
        `Cannot request recapture for candidate ${candidateId} with status ${candidate.status}`,
      );
    }

    const canSelfReview = allowSelfReview !== undefined
      ? allowSelfReview
      : (this.systemSwitchService
        ? await this.systemSwitchService.isEnabled('ALLOW_SELF_REVIEW')
        : (process.env.ALLOW_SELF_REVIEW === 'true' || process.env.DEMO_MODE === 'true'));
    if (!canSelfReview && candidate.submission && candidate.submission.surveyorId === reviewerId) {
      throw new ForbiddenException('You cannot request recapture on sign candidates from your own survey submission');
    }

    let surveyorId: string | null = null;
    let assignedSurveyors: any[] = [];
    if (dto.assignedSurveyorId) {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const surveyorRows: any[] = await (this.candidateRepo.manager as any).query(
        `SELECT u.id
         FROM users u
         JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = true
         JOIN roles r ON r.id = ur.role_id AND r.code = 'SURVEYOR'
         WHERE u.id = $1 AND u.status = 'ACTIVE'
         LIMIT 1`,
        [dto.assignedSurveyorId],
      );
      if (!surveyorRows || surveyorRows.length === 0) {
        throw new BadRequestException('Surveyor được chỉ định không tồn tại, không hoạt động hoặc không có vai trò SURVEYOR');
      }
      surveyorId = surveyorRows[0].id;
    } else {
      const isAutoAssignRecapture = this.systemSwitchService
        ? await this.systemSwitchService.isEnabled('AUTO_ASSIGN_RECAPTURE_EMAIL')
        : false;

      if (isAutoAssignRecapture) {
        const meta = await this.systemSwitchService?.getMetadata<{ targetEmail?: string }>('AUTO_ASSIGN_RECAPTURE_EMAIL');
        const targetEmail = meta?.targetEmail || 'demo@stm.dev';
        try {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const demoRows = await (this.candidateRepo.manager as any).query(
            `SELECT id FROM users WHERE email = $1 AND status = 'ACTIVE' LIMIT 1`,
            [targetEmail],
          );
          if (demoRows && demoRows[0]?.id) surveyorId = demoRows[0].id;
        } catch {}
      }

      if (!surveyorId) {
        surveyorId = candidate.submission?.surveyorId ?? null;
        if (!surveyorId && candidate.submissionId) {
          try {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            const rows = await (this.candidateRepo.manager as any).query(
              'SELECT surveyor_id FROM survey_submissions WHERE id = $1',
              [candidate.submissionId],
            );
            if (rows.length && rows[0].surveyor_id) surveyorId = rows[0].surveyor_id;
          } catch {}
        }
      }

      if (!surveyorId) {
        try {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const randomRows = await (this.candidateRepo.manager as any).query(
            `SELECT u.id, u.full_name, u.email
             FROM users u
             JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = true
             JOIN roles r ON r.id = ur.role_id AND r.code = 'SURVEYOR'
             WHERE u.status = 'ACTIVE'
             ORDER BY RANDOM()
             LIMIT 3`,
          );
          if (randomRows && randomRows.length > 0) {
            surveyorId = randomRows[0].id;
            assignedSurveyors = randomRows;
          }
        } catch {}
      }
    }

    const reason = dto.reason.trim();
    const note = dto.note?.trim() || null;
    const idempotencyKey = dto.idempotencyKey?.trim() || null;
    if (idempotencyKey) {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const existingRows = await (this.candidateRepo.manager as any).query(
        `SELECT * FROM candidate_recapture_requests
         WHERE reviewer_id = $1 AND idempotency_key = $2
         LIMIT 1`,
        [reviewerId, idempotencyKey],
      );
      if (existingRows.length === 1) {
        const existing = existingRows[0];
        let surveyorName: string | null = null;
        let surveyorEmail: string | null = null;
        let reviewerName: string | null = null;
        let reviewerEmail: string | null = null;
        const userIds = [existing.reviewer_id, existing.surveyor_id].filter(Boolean) as string[];
        if (userIds.length > 0) {
          try {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            const uRows: any[] = await (this.candidateRepo.manager as any).query(
              `SELECT id, full_name, email FROM users WHERE id = ANY($1::uuid[])`,
              [userIds],
            );
            for (const u of uRows) {
              if (u.id === existing.surveyor_id) {
                surveyorName = u.full_name;
                surveyorEmail = u.email;
              }
              if (u.id === existing.reviewer_id) {
                reviewerName = u.full_name;
                reviewerEmail = u.email;
              }
            }
          } catch {}
        }
        return {
          success: true,
          candidateId: existing.candidate_id,
          status: CandidateStatus.RECAPTURE_REQUESTED,
          surveyorId: existing.surveyor_id,
          surveyor_id: existing.surveyor_id,
          surveyorName: surveyorName || (existing.surveyor_id ? `Surveyor #${existing.surveyor_id.slice(0, 8)}` : null),
          surveyor_name: surveyorName || (existing.surveyor_id ? `Surveyor #${existing.surveyor_id.slice(0, 8)}` : null),
          surveyorEmail,
          surveyor: existing.surveyor_id ? { id: existing.surveyor_id, fullName: surveyorName, email: surveyorEmail } : null,
          reviewerId: existing.reviewer_id,
          reviewer_id: existing.reviewer_id,
          reviewerName: reviewerName || (existing.reviewer_id ? `Reviewer #${existing.reviewer_id.slice(0, 8)}` : null),
          reviewer_name: reviewerName || (existing.reviewer_id ? `Reviewer #${existing.reviewer_id.slice(0, 8)}` : null),
          reviewerEmail,
          reviewer: existing.reviewer_id ? { id: existing.reviewer_id, fullName: reviewerName, email: reviewerEmail } : null,
          missingTypeReportId: existing.missing_type_report_id,
          recaptureRequest: existing,
          notificationSent: false,
        };
      }
    }
    const persistRequest = async (manager: any) => {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const candidateRows = await manager.query(
        `SELECT status FROM unverified_sign_candidates WHERE id = $1 FOR UPDATE`,
        [candidateId],
      );
      if (candidateRows.length !== 1) throw new NotFoundException('Candidate ' + candidateId + ' not found');
      if ([CandidateStatus.VERIFIED, CandidateStatus.REJECTED, CandidateStatus.RECAPTURE_REQUESTED].includes(candidateRows[0].status)) {
        throw new BadRequestException(
          `Cannot request recapture for candidate ${candidateId} with status ${candidateRows[0].status}`,
        );
      }
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const activeRows = await manager.query(
        `SELECT id FROM candidate_recapture_requests
         WHERE candidate_id = $1 AND completed_at IS NULL
         FOR UPDATE`,
        [candidateId],
      );
      if (activeRows.length > 0) {
        throw new ConflictException(`An active recapture request already exists for candidate ${candidateId}`);
      }
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const reportRows = await manager.query(
        `SELECT id, status FROM missing_sign_type_reports
         WHERE candidate_id = $1 AND status = 'INCOMPLETE'
         FOR UPDATE`,
        [candidateId],
      );
      if (reportRows.length !== 1) {
        throw new BadRequestException(
          `Cannot request recapture for candidate ${candidateId}: expected exactly one INCOMPLETE Missing Type Report, found ${reportRows.length}`,
        );
      }
      const reportId = reportRows[0].id;
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const candidateUpdate = await manager.query(
        `UPDATE unverified_sign_candidates
         SET status = 'RECAPTURE_REQUESTED'
         WHERE id = $1 AND status NOT IN ('VERIFIED', 'REJECTED', 'RECAPTURE_REQUESTED')`,
        [candidateId],
      );
      if (getAffectedRowCount(candidateUpdate) !== 1) {
        throw new BadRequestException(`Candidate ${candidateId} changed state before recapture request creation`);
      }
      const assignedIds = assignedSurveyors.map((s) => s.id);
      const finalNote = assignedIds.length > 1
        ? (note ? `${note}\n[ASSIGNED_SURVEYORS:${assignedIds.join(',')}]` : `[ASSIGNED_SURVEYORS:${assignedIds.join(',')}]`)
        : note;
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const rows = await manager.query(
        `INSERT INTO candidate_recapture_requests
           (candidate_id, reviewer_id, surveyor_id, missing_type_report_id, reason, note, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [candidateId, reviewerId, surveyorId, reportId, reason, finalNote, idempotencyKey],
      );
      return rows[0];
    };
    let savedRequest: any;
    try {
      savedRequest = this.dataSource
        ? await this.dataSource.transaction((manager) => persistRequest(manager))
        : await persistRequest(this.candidateRepo.manager);
    } catch (error: any) {
      if (error?.code === '23505' || String(error?.detail ?? '').includes('uq_candidate_recapture_requests_one_active')) {
        if (idempotencyKey) {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const existingRows = await (this.candidateRepo.manager as any).query(
            `SELECT * FROM candidate_recapture_requests
             WHERE reviewer_id = $1 AND idempotency_key = $2
             LIMIT 1`,
            [reviewerId, idempotencyKey],
          );
          if (existingRows.length === 1) {
            const existing = existingRows[0];
            let surveyorName: string | null = null;
            let surveyorEmail: string | null = null;
            let reviewerName: string | null = null;
            let reviewerEmail: string | null = null;
            const userIds = [existing.reviewer_id, existing.surveyor_id].filter(Boolean) as string[];
            if (userIds.length > 0) {
              try {
                // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
                const uRows: any[] = await (this.candidateRepo.manager as any).query(
                  `SELECT id, full_name, email FROM users WHERE id = ANY($1::uuid[])`,
                  [userIds],
                );
                for (const u of uRows) {
                  if (u.id === existing.surveyor_id) {
                    surveyorName = u.full_name;
                    surveyorEmail = u.email;
                  }
                  if (u.id === existing.reviewer_id) {
                    reviewerName = u.full_name;
                    reviewerEmail = u.email;
                  }
                }
              } catch {}
            }
            return {
              success: true,
              candidateId: existing.candidate_id,
              status: CandidateStatus.RECAPTURE_REQUESTED,
              surveyorId: existing.surveyor_id,
              surveyor_id: existing.surveyor_id,
              surveyorName: surveyorName || (existing.surveyor_id ? `Surveyor #${existing.surveyor_id.slice(0, 8)}` : null),
              surveyor_name: surveyorName || (existing.surveyor_id ? `Surveyor #${existing.surveyor_id.slice(0, 8)}` : null),
              surveyorEmail,
              surveyor: existing.surveyor_id ? { id: existing.surveyor_id, fullName: surveyorName, email: surveyorEmail } : null,
              reviewerId: existing.reviewer_id,
              reviewer_id: existing.reviewer_id,
              reviewerName: reviewerName || (existing.reviewer_id ? `Reviewer #${existing.reviewer_id.slice(0, 8)}` : null),
              reviewer_name: reviewerName || (existing.reviewer_id ? `Reviewer #${existing.reviewer_id.slice(0, 8)}` : null),
              reviewerEmail,
              reviewer: existing.reviewer_id ? { id: existing.reviewer_id, fullName: reviewerName, email: reviewerEmail } : null,
              missingTypeReportId: existing.missing_type_report_id,
              recaptureRequest: existing,
              notificationSent: false,
            };
          }
        }
        throw new ConflictException(`An active recapture request already exists for candidate ${candidateId}`);
      }
      throw error;
    }

    // Audit log in moderation case
    try {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await (this.candidateRepo.manager as any).query(
        `INSERT INTO moderation_cases (case_type, target_entity_type, target_entity_id, status, resolution_note)
         VALUES ('RECAPTURE_REQUEST', 'candidate', $1, 'RESOLVED', $2)`,
        [candidateId, `Recapture requested by reviewer ${reviewerId}: ${reason}`],
      );
    } catch {}

    // Dispatch notification to surveyors
    let notificationSent = false;
    const targetSurveyors = assignedSurveyors.length > 0
      ? assignedSurveyors
      : (surveyorId ? [{ id: surveyorId }] : []);

    for (const surv of targetSurveyors) {
      if (this.notificationsService) {
        try {
          const signName =
            candidate.predictedSignType?.nameVi || candidate.predictedSignType?.nameEn || 'biển báo';
          const msg = `Ảnh chụp cho ${signName} quá mờ hoặc khó xác định (${reason}${note ? ': ' + note : ''}). Vui lòng chụp lại ảnh rõ nét hơn tại vị trí này.`;
          await this.notificationsService.create(
            surv.id,
            'IMAGE_RECAPTURE_REQUESTED',
            'Yêu cầu chụp lại ảnh biển báo',
            msg,
            'candidate',
            candidateId,
          );
          notificationSent = true;
        } catch (err: any) {
          // Notification failure should not fail request
        }
      }
    }

    if (this.dailyTasksService) {
      this.dailyTasksService.recordProgress(reviewerId, 'REVIEW', 1).catch(() => {});
    }

    let surveyorName: string | null = null;
    let surveyorEmail: string | null = null;
    let reviewerName: string | null = null;
    let reviewerEmail: string | null = null;
    const userIds = [reviewerId, surveyorId].filter(Boolean) as string[];
    if (userIds.length > 0) {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const uRows: any[] = await (this.candidateRepo.manager as any).query(
          `SELECT id, full_name, email FROM users WHERE id = ANY($1::uuid[])`,
          [userIds],
        );
        for (const u of uRows) {
          if (u.id === surveyorId) {
            surveyorName = u.full_name;
            surveyorEmail = u.email;
          }
          if (u.id === reviewerId) {
            reviewerName = u.full_name;
            reviewerEmail = u.email;
          }
        }
      } catch {}
    }

    return {
      success: true,
      candidateId,
      status: CandidateStatus.RECAPTURE_REQUESTED,
      surveyorId,
      surveyor_id: surveyorId,
      surveyorName: surveyorName || (surveyorId ? `Surveyor #${surveyorId.slice(0, 8)}` : null),
      surveyor_name: surveyorName || (surveyorId ? `Surveyor #${surveyorId.slice(0, 8)}` : null),
      surveyorEmail,
      surveyor: surveyorId ? { id: surveyorId, fullName: surveyorName, email: surveyorEmail } : null,
      reviewerId,
      reviewer_id: reviewerId,
      reviewerName: reviewerName || (reviewerId ? `Reviewer #${reviewerId.slice(0, 8)}` : null),
      reviewer_name: reviewerName || (reviewerId ? `Reviewer #${reviewerId.slice(0, 8)}` : null),
      reviewerEmail,
      reviewer: reviewerId ? { id: reviewerId, fullName: reviewerName, email: reviewerEmail } : null,
      missingTypeReportId: savedRequest.missing_type_report_id ?? savedRequest.missingTypeReportId,
      recaptureRequest: savedRequest,
      notificationSent,
    };
  }

  async submitRecapture(
    surveyorId: string,
    candidateId: string,
    dto: { latitude: number; longitude: number; idempotencyKey?: string },
    files: { signCrop?: Express.Multer.File[]; bestFrame?: Express.Multer.File[] },
  ) {
    if (!this.storageService) throw new BadRequestException('Recapture storage is not configured');
    const signCrop = files.signCrop?.[0];
    const bestFrame = files.bestFrame?.[0];
    if (!signCrop || !bestFrame) throw new BadRequestException('Both signCrop and bestFrame image evidence are required');

    for (const [field, file] of [['signCrop', signCrop], ['bestFrame', bestFrame]] as const) {
      const limits = MEDIA_SIZE_LIMITS[MediaFileType.IMAGE];
      if (!file.buffer || file.size < limits.minBytes || file.size > limits.maxBytes) {
        throw new BadRequestException(`${field} evidence file size is invalid`);
      }
      const signature = validateFileSignature(MediaFileType.IMAGE, file.buffer);
      if (!signature.valid) throw new BadRequestException(`${field}: ${signature.error ?? 'invalid image signature'}`);
      const decoded = decodeMedia(MediaFileType.IMAGE, file.buffer);
      if (!decoded.valid) throw new BadRequestException(`${field}: ${decoded.error ?? 'invalid image'}`);
    }

    const candidate = await this.candidateRepo.findOne({
      where: { id: candidateId },
    });
    if (!candidate) throw new NotFoundException('Candidate ' + candidateId + ' not found');
    if (candidate.status !== CandidateStatus.RECAPTURE_REQUESTED) {
      throw new BadRequestException(`Candidate ${candidateId} is not awaiting recapture (status=${candidate.status})`);
    }

    const isRecaptureBypass = this.systemSwitchService
      ? await this.systemSwitchService.isEnabled('BYPASS_RECAPTURE_GEOFENCE')
      : false;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const requestRows: any[] = await (this.candidateRepo.manager as any).query(
      `SELECT id, missing_type_report_id, completed_at
       FROM candidate_recapture_requests
       WHERE candidate_id = $1
         AND (
           surveyor_id = $2
           OR note LIKE '%' || $2 || '%'
           OR surveyor_id IS NULL
           OR $3::boolean = true
         )
         AND completed_at IS NULL`,
      [candidateId, surveyorId, isRecaptureBypass],
    );
    if (requestRows.length !== 1) {
      if (dto.idempotencyKey?.trim()) {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const completedRows: any[] = await (this.candidateRepo.manager as any).query(
          `SELECT id, missing_type_report_id, completed_at
           FROM candidate_recapture_requests
           WHERE candidate_id = $1 AND surveyor_id = $2
             AND submission_idempotency_key = $3 AND completed_at IS NOT NULL
           LIMIT 1`,
          [candidateId, surveyorId, dto.idempotencyKey.trim()],
        );
        if (completedRows.length === 1) {
          return {
            success: true,
            candidateId,
            requestId: completedRows[0].id,
            missingTypeReportId: completedRows[0].missing_type_report_id,
            status: CandidateStatus.NEW_TYPE_HOLD,
            evidence: {
              signCropUrl: candidate.signCropUrl,
              bestFrameUrl: candidate.bestFrameUrl,
            },
            idempotentReplay: true,
          };
        }
      }
      // Check if this candidate is assigned to another surveyor
      let otherSurveyorRows: any[] = [];
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        otherSurveyorRows = await (this.candidateRepo.manager as any).query(
          `SELECT id, surveyor_id, note
           FROM candidate_recapture_requests
           WHERE candidate_id = $1 AND completed_at IS NULL`,
          [candidateId],
        );
      } catch {}
      if (Array.isArray(otherSurveyorRows) && otherSurveyorRows.length > 0 && !isRecaptureBypass) {
        const activeReq = otherSurveyorRows[0];
        const isAssigned = activeReq?.surveyor_id === surveyorId || String(activeReq?.note || '').includes(surveyorId);
        if (!isAssigned && activeReq?.surveyor_id) {
          throw new ForbiddenException('Bạn không được phân công thực hiện nhiệm vụ chụp lại này (thuộc quyền của Surveyor khác)');
        }
      }
      throw new BadRequestException(`Candidate ${candidateId} does not have exactly one active recapture request assigned to or open for this surveyor`);
    }
    const request = requestRows[0];
    if (!request.missing_type_report_id) {
      throw new BadRequestException('This recapture request has no unambiguous Missing Type Report association and cannot be submitted');
    }

    const latitude = dto?.latitude;
    const longitude = dto?.longitude;
    if (typeof latitude !== 'number' || typeof longitude !== 'number'
      || !Number.isFinite(latitude) || !Number.isFinite(longitude)
      || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      throw new BadRequestException('Invalid latitude/longitude');
    }

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const locationRows: any[] = await (this.candidateRepo.manager as any).query(
      `SELECT ST_DistanceSphere(
         cge.sign_location,
         ST_SetSRID(ST_MakePoint($1, $2), 4326)
       ) AS distance_meters
       FROM candidate_geo_estimations cge
       WHERE cge.candidate_id = $3 AND cge.sign_location IS NOT NULL`,
      [longitude, latitude, candidateId],
    );
    const distanceMeters = locationRows.length > 0 ? Number(locationRows[0].distance_meters) : null;
    if (distanceMeters == null || !Number.isFinite(distanceMeters)) {
      throw new BadRequestException('Cannot verify distance: candidate has no valid original sign location');
    }
    if (distanceMeters > RECAPTURE_GEOFENCE_METERS) {
      throw new BadRequestException('Vị trí chụp lại không trùng khớp với vị trí biển báo gốc');
    }

    const requestId = request.id;
    const digest = (file: Express.Multer.File) => createHash('sha256').update(file.buffer).digest('hex').slice(0, 16);
    const objects = [
      { file: signCrop, field: 'sign-crop', bucket: this.storageService.bucketForMediaType('IMAGE') },
      { file: bestFrame, field: 'best-frame', bucket: this.storageService.bucketForMediaType('IMAGE') },
    ].map(({ file, field, bucket }) => ({
      bucket,
      objectName: `recaptures/${candidateId}/${requestId}/${field}-${digest(file)}-${randomUUID()}.${(file.originalname || 'image').split('.').pop()?.replace(/[^a-zA-Z0-9]/g, '') || 'bin'}`,
      file,
    }));
    const uploaded = objects.map(({ bucket, objectName }) => ({ bucket, objectName }));
    try {
      for (const object of objects) await this.storageService.putObject(object.bucket, object.objectName, object.file.buffer, object.file.mimetype);
      const manager: any = this.candidateRepo.manager;
      const persist = async (tx: any) => {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const locked = await tx.query(
          `SELECT c.status, c.submission_id, crr.id AS request_id, crr.missing_type_report_id, r.status AS report_status
           FROM unverified_sign_candidates c
           JOIN candidate_recapture_requests crr ON crr.candidate_id = c.id
           JOIN missing_sign_type_reports r ON r.id = crr.missing_type_report_id
           WHERE c.id = $1 AND crr.id = $2
             AND (
               crr.surveyor_id = $3
               OR crr.surveyor_id IS NULL
               OR $4::boolean = true
             )
             AND crr.completed_at IS NULL
           FOR UPDATE OF c, crr, r`,
          [candidateId, requestId, surveyorId, isRecaptureBypass],
        );
        if (locked.length !== 1 || locked[0].status !== CandidateStatus.RECAPTURE_REQUESTED) throw new BadRequestException('Recapture request is no longer active');
        if (locked[0].report_status !== 'INCOMPLETE') throw new BadRequestException('Associated Missing Type Report is not incomplete');
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const updated = await tx.query(
          `UPDATE unverified_sign_candidates
           SET sign_crop_url = $1, best_frame_url = $2, status = 'NEW_TYPE_HOLD'
           WHERE id = $3 AND status = 'RECAPTURE_REQUESTED'`,
          [`${uploaded[0].bucket}/${uploaded[0].objectName}`, `${uploaded[1].bucket}/${uploaded[1].objectName}`, candidateId],
        );
        if (getAffectedRowCount(updated) !== 1) throw new BadRequestException('Candidate recapture state changed before persistence');
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const submissionOwner = await tx.query(
          `UPDATE survey_submissions
           SET surveyor_id = $1
           WHERE id = $2
           RETURNING id`,
          [surveyorId, locked[0].submission_id],
        );
        if (getAffectedRowCount(submissionOwner) !== 1) {
          throw new BadRequestException('Candidate submission owner changed before recapture persistence');
        }
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const report = await tx.query(
          `UPDATE missing_sign_type_reports
           SET reporter_id = $1, status = 'PENDING', updated_at = NOW()
           WHERE id = $2 AND candidate_id = $3 AND status = 'INCOMPLETE'`,
          [surveyorId, request.missing_type_report_id, candidateId],
        );
        if (getAffectedRowCount(report) !== 1) throw new BadRequestException('Associated Missing Type Report is no longer incomplete');
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const location = await tx.query(
          `UPDATE candidate_geo_estimations
           SET sign_location = ST_SetSRID(ST_MakePoint($1, $2), 4326)
           WHERE candidate_id = $3 AND sign_location IS NOT NULL`,
          [longitude, latitude, candidateId],
        );
        if (getAffectedRowCount(location) !== 1) {
          throw new BadRequestException('Candidate sign location changed before recapture persistence');
        }
        const isBypassActive = this.systemSwitchService
          ? await this.systemSwitchService.isEnabled('BYPASS_RECAPTURE_GEOFENCE')
          : false;

        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const consumed = await tx.query(
          `UPDATE candidate_recapture_requests
           SET surveyor_id = $3, completed_at = NOW(), submission_idempotency_key = $2
           WHERE id = $1 AND completed_at IS NULL
             AND (
               surveyor_id = $3
               OR surveyor_id IS NULL
               OR $4::boolean = true
             )`,
          [requestId, dto.idempotencyKey?.trim() || null, surveyorId, isBypassActive],
        );
        if (getAffectedRowCount(consumed) !== 1) throw new BadRequestException('Recapture request was already consumed');
      };
      if (this.dataSource) await this.dataSource.transaction((tx) => persist(tx));
      else await persist(manager);
    } catch (error) {
      await this.storageService.removeObjects(uploaded).catch(() => undefined);
      throw error;
    }
    return {
      success: true,
      candidateId,
      requestId,
      missingTypeReportId: request.missing_type_report_id,
      status: CandidateStatus.NEW_TYPE_HOLD,
      evidence: {
        signCropUrl: `${uploaded[0].bucket}/${uploaded[0].objectName}`,
        bestFrameUrl: `${uploaded[1].bucket}/${uploaded[1].objectName}`,
      },
    };
  }

  async getRecapturesForCandidate(candidateId: string) {
    let rows: any[] = [];
    if (this.candidateRepo?.manager) {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        rows = await (this.candidateRepo.manager as any).query(
          `SELECT crr.id, crr.candidate_id, crr.reason, crr.note,
                  crr.reviewer_id, u_rev.full_name AS reviewer_name, u_rev.email AS reviewer_email,
                  crr.surveyor_id, u_surv.full_name AS surveyor_name, u_surv.email AS surveyor_email,
                  COALESCE(crr.missing_type_report_id, crr.new_sign_type_report_id) AS missing_type_report_id,
                  COALESCE(crr.new_sign_type_report_id, crr.missing_type_report_id) AS new_sign_type_report_id,
                  crr.completed_at, crr.created_at
           FROM candidate_recapture_requests crr
           LEFT JOIN users u_rev ON u_rev.id = crr.reviewer_id
           LEFT JOIN users u_surv ON u_surv.id = crr.surveyor_id
           WHERE crr.candidate_id = $1
           ORDER BY crr.created_at DESC`,
          [candidateId],
        );
      } catch {}
    }
    if (rows.length === 0 && this.recaptureRepo) {
      try {
        rows = await this.recaptureRepo.find({
          where: { candidateId },
          order: { createdAt: 'DESC' },
        });
      } catch {}
    }

    return rows.map((r: any) => {
      const revId = r.reviewer_id || r.reviewerId || null;
      const revName = r.reviewer_name || r.reviewerName || (revId ? `Reviewer #${revId.slice(0, 8)}` : null);
      const revEmail = r.reviewer_email || r.reviewerEmail || null;

      const survId = r.surveyor_id || r.surveyorId || null;
      const survName = r.surveyor_name || r.surveyorName || (survId ? `Surveyor #${survId.slice(0, 8)}` : null);
      const survEmail = r.surveyor_email || r.surveyorEmail || null;

      return {
        id: r.id,
        candidateId: r.candidate_id || r.candidateId,
        candidate_id: r.candidate_id || r.candidateId,
        reason: r.reason,
        note: r.note,
        reviewerId: revId,
        reviewer_id: revId,
        reviewerName: revName,
        reviewer_name: revName,
        reviewerEmail: revEmail,
        reviewer_email: revEmail,
        reviewer: revId ? { id: revId, fullName: revName, email: revEmail } : null,
        surveyorId: survId,
        surveyor_id: survId,
        surveyorName: survName,
        surveyor_name: survName,
        surveyorEmail: survEmail,
        surveyor_email: survEmail,
        surveyor: survId ? { id: survId, fullName: survName, email: survEmail } : null,
        missingTypeReportId: r.missing_type_report_id || r.missingTypeReportId || null,
        missing_type_report_id: r.missing_type_report_id || r.missingTypeReportId || null,
        newSignTypeReportId: r.new_sign_type_report_id || r.newSignTypeReportId || null,
        new_sign_type_report_id: r.new_sign_type_report_id || r.newSignTypeReportId || null,
        completedAt: r.completed_at || r.completedAt || null,
        completed_at: r.completed_at || r.completedAt || null,
        createdAt: r.created_at || r.createdAt,
        created_at: r.created_at || r.createdAt,
      };
    });
  }

  async getMyRecaptures(
    surveyorId: string,
    page = 1,
    pageSize = 20,
    latitude?: number,
    longitude?: number,
  ) {
    const p = Math.max(1, page);
    const ps = Math.min(Math.max(1, pageSize), 100);
    if ((latitude === undefined) !== (longitude === undefined)) {
      throw new BadRequestException('latitude and longitude must be provided together');
    }
    if (
      latitude !== undefined
      && longitude !== undefined
      && (
        !Number.isFinite(latitude)
        || !Number.isFinite(longitude)
        || latitude < -90
        || latitude > 90
        || longitude < -180
        || longitude > 180
      )
    ) {
      throw new BadRequestException('Invalid latitude/longitude');
    }
    const longitudeValue = longitude ?? null;
    const latitudeValue = latitude ?? null;
    const radiusMeters = RECAPTURE_QUEST_RADIUS_KM * 1000;
    const isGeofenceBypassed = this.systemSwitchService
      ? await this.systemSwitchService.isEnabled('BYPASS_RECAPTURE_GEOFENCE')
      : false;

    let total = 0;
    let items: any[] = [];

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const countRows = await (this.candidateRepo.manager as any).query(
      `SELECT COUNT(*)::int AS cnt
       FROM candidate_recapture_requests crr
       WHERE crr.completed_at IS NULL
         AND (
           (
             $5::boolean = true
           )
           OR (
             TRUE
             AND (
               crr.surveyor_id = $1
               OR crr.note LIKE '%' || $1 || '%'
               OR (
                 crr.surveyor_id IS NULL
                 AND $2::double precision IS NOT NULL
                 AND $3::double precision IS NOT NULL
                 AND EXISTS (
                   SELECT 1
                   FROM candidate_geo_estimations cge
                   JOIN unverified_sign_candidates candidate ON candidate.id = cge.candidate_id
                   WHERE cge.candidate_id = crr.candidate_id
                     AND cge.sign_location IS NOT NULL
                     AND candidate.status = 'RECAPTURE_REQUESTED'
                     AND ST_DistanceSphere(
                       cge.sign_location::geometry,
                       ST_SetSRID(ST_MakePoint($2, $3), 4326)
                     ) <= $4
                 )
               )
             )
           )
         )`,
      [surveyorId, longitudeValue, latitudeValue, radiusMeters, isGeofenceBypassed],
    );
    total = countRows[0]?.cnt ?? 0;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    items = await (this.candidateRepo.manager as any).query(
      `SELECT
         crr.id AS request_id,
         crr.candidate_id,
         crr.reason,
         crr.note,
         crr.reviewer_id,
         u_rev.full_name AS reviewer_name,
         u_rev.email AS reviewer_email,
         crr.surveyor_id,
         u_surv.full_name AS surveyor_name,
         u_surv.email AS surveyor_email,
         COALESCE(crr.missing_type_report_id, crr.new_sign_type_report_id) AS missing_type_report_id,
         COALESCE(crr.new_sign_type_report_id, crr.missing_type_report_id) AS new_sign_type_report_id,
         crr.completed_at,
         crr.created_at AS requested_at,
         c.sign_crop_url,
         c.best_frame_url,
         c.confidence_score,
         tst.sign_code,
         tst.name_vi,
         tst.name_en,
         ST_X(cge.sign_location::geometry) AS longitude,
         ST_Y(cge.sign_location::geometry) AS latitude
       FROM candidate_recapture_requests crr
       JOIN unverified_sign_candidates c ON c.id = crr.candidate_id
       LEFT JOIN traffic_sign_types tst ON tst.id = c.predicted_sign_type_id
       LEFT JOIN candidate_geo_estimations cge ON cge.candidate_id = c.id
       LEFT JOIN users u_rev ON u_rev.id = crr.reviewer_id
       LEFT JOIN users u_surv ON u_surv.id = crr.surveyor_id
       WHERE crr.completed_at IS NULL
         AND (
           (
             $5::boolean = true
           )
           OR (
             TRUE
             AND (
               crr.surveyor_id = $1
               OR crr.note LIKE '%' || $1 || '%'
               OR (
                 crr.surveyor_id IS NULL
                 AND $2::double precision IS NOT NULL
                 AND $3::double precision IS NOT NULL
                 AND cge.sign_location IS NOT NULL
                 AND c.status = 'RECAPTURE_REQUESTED'
                 AND ST_DistanceSphere(
                   cge.sign_location::geometry,
                   ST_SetSRID(ST_MakePoint($2, $3), 4326)
                 ) <= $4
               )
             )
           )
         )
       ORDER BY CASE WHEN (crr.surveyor_id = $1 OR crr.note LIKE '%' || $1 || '%') THEN 0 ELSE 1 END,
         CASE WHEN crr.surveyor_id IS NULL THEN RANDOM() END,
         crr.created_at DESC
       LIMIT $6 OFFSET $7`,
      [surveyorId, longitudeValue, latitudeValue, radiusMeters, isGeofenceBypassed, ps, (p - 1) * ps],
    );

    const mappedItems = items.map((r: any) => {
      const revId = r.reviewer_id;
      const revName = r.reviewer_name || (revId ? `Reviewer #${revId.slice(0, 8)}` : null);
      const revEmail = r.reviewer_email || null;

      const survId = r.surveyor_id;
      const survName = r.surveyor_name || (survId ? `Surveyor #${survId.slice(0, 8)}` : null);
      const survEmail = r.surveyor_email || null;

      return {
        ...r,
        reviewerId: revId,
        reviewer_id: revId,
        reviewerName: revName,
        reviewer_name: revName,
        reviewerEmail: revEmail,
        reviewer_email: revEmail,
        reviewer: revId ? { id: revId, fullName: revName, email: revEmail } : null,
        surveyorId: survId,
        surveyor_id: survId,
        surveyorName: survName,
        surveyor_name: survName,
        surveyorEmail: survEmail,
        surveyor_email: survEmail,
        surveyor: survId ? { id: survId, fullName: survName, email: survEmail } : null,
      };
    });

    return {
      items: mappedItems,
      total,
      page: p,
      pageSize: ps,
      totalPages: Math.ceil(total / ps),
    };
  }
}
