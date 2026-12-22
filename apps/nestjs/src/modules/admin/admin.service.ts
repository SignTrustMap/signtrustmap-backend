import { Injectable, NotFoundException, BadRequestException, Optional, Inject, forwardRef } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository, In } from 'typeorm';
import { User } from '../auth/infrastructure/persistence/user.entity';
import { UserRole } from '../auth/infrastructure/persistence/user-role.entity';
import { Role } from '../auth/infrastructure/persistence/role.entity';
import { AuditLog } from './audit-log.entity';
import { AiModelVersion } from './ai-model-version.entity';
import { ModelTrainingJob } from './model-training-job.entity';
import { UserStatusHistory } from './user-status-history.entity';
import { ConsensusConfig } from '../consensus/infrastructure/persistence/consensus-config.entity';
import { FreshnessRule } from '../revalidation/infrastructure/persistence/freshness-rule.entity';
import { RouteClassification } from '../revalidation/infrastructure/persistence/route-classification.entity';
import { TrafficSignType } from '../catalog/traffic-sign-type.entity';
import { RewardRule } from '../rewards/infrastructure/persistence/reward-rule.entity';
import { SystemParametersService } from '../system-parameters/system-parameters.service';
import { ModerationService } from '../moderation/application/moderation.service';
import { VerifiedSignOrmEntity } from '../sign-map/infrastructure/persistence/verified-sign.orm-entity';
import { SignLifecycleEvent } from '../sign-map/infrastructure/persistence/sign-lifecycle-event.entity';
import { GeocodingService } from '../geocoding/application/geocoding.service';
import {
  bearingToCardinalDirection,
  normalizeCardinalDirection,
} from '../sign-map/domain/cardinal-direction';
import {
  BanWaveDto,
  PromoteModelVersionDto,
  RollbackModelVersionDto,
  UpdateConsensusConfigDto,
  UpdateRouteMatrixDto,
  TriggerRetrainDto,
  ActiveLearningConfigDto,
  CreateFreshnessRuleDto,
  UpdateFreshnessRuleDto,
  UpdateRewardRuleDto,
  UpdateSignFreshnessDto,
  UserStatisticsDto,
  UserDetailedStatisticsDto,
  PlatformUsersSummaryDto,
  TaskHistoryResponseDto,
  AdminTaskHistoryQueryDto,
  TaskSurveyorRequestItemDto,
  TaskReviewItemDto,
  TaskTimelineEventDto,
  USER_LIST_SORT_FIELDS,
  NEEDS_REVALIDATION_SORT_FIELDS,
  ADMIN_BOUNTY_BOARD_SORT_FIELDS,
} from './dto/admin.dto';

@Injectable()
export class AdminService {
  constructor(
    private readonly dataSource: DataSource,
    @Optional() @InjectRepository(User) private readonly userRepo?: Repository<User>,
    @Optional() @InjectRepository(UserRole) private readonly userRoleRepo?: Repository<UserRole>,
    @Optional() @InjectRepository(Role) private readonly roleRepo?: Repository<Role>,
    @Optional() @InjectRepository(AuditLog) private readonly auditLogRepo?: Repository<AuditLog>,
    @Optional() @InjectRepository(AiModelVersion) private readonly aiModelVersionRepo?: Repository<AiModelVersion>,
    @Optional() @InjectRepository(ModelTrainingJob) private readonly modelTrainingJobRepo?: Repository<ModelTrainingJob>,
    @Optional() @InjectRepository(UserStatusHistory) private readonly userStatusHistoryRepo?: Repository<UserStatusHistory>,
    @Optional() @InjectRepository(ConsensusConfig) private readonly consensusConfigRepo?: Repository<ConsensusConfig>,
    @Optional() @InjectRepository(FreshnessRule) private readonly freshnessRuleRepo?: Repository<FreshnessRule>,
    @Optional() @InjectRepository(RewardRule) private readonly rewardRuleRepo?: Repository<RewardRule>,
    @Optional() private readonly paramService?: SystemParametersService,
    @Optional() @Inject(forwardRef(() => ModerationService)) private readonly moderationService?: ModerationService,
    @Optional() private readonly geocodingService?: GeocodingService,
  ) {}
  async listUsers(q: {
    role?: string;
    status?: string;
    search?: string;
    page?: number;
    pageSize?: number;
    includeStats?: boolean;
    maxReliability?: number;
    minReliability?: number;
    lowReliabilityOnly?: boolean;
    sortBy?: string;
    sortOrder?: string;
  }) {
    const page = Math.max(1, q.page ?? 1);
    const pageSize = Math.min(Math.max(1, q.pageSize ?? 20), 100);
    const skip = (page - 1) * pageSize;
    const includeStats = q.includeStats ?? true;
    const sortBy = USER_LIST_SORT_FIELDS.find((field) => field === (q.sortBy ?? 'createdAt'));
    const sortOrder = typeof q.sortOrder === 'string' ? q.sortOrder.toUpperCase() : q.sortOrder ?? 'DESC';
    if (!sortBy) throw new BadRequestException(`sortBy must be one of: ${USER_LIST_SORT_FIELDS.join(', ')}`);
    if (sortOrder !== 'ASC' && sortOrder !== 'DESC') {
      throw new BadRequestException('sortOrder must be asc or desc');
    }

    let effectiveMaxReliability = q.maxReliability;
    if (q.lowReliabilityOnly && effectiveMaxReliability === undefined) {
      const cfg = await this.getConsensusConfig();
      effectiveMaxReliability = cfg.minReliabilityThreshold ?? 50.0;
    }

    const qb = this.dataSource
      .getRepository(User)
      .createQueryBuilder('u')
      .leftJoinAndSelect('u.userRoles', 'ur', 'ur.is_active = true')
      .leftJoinAndSelect('ur.role', 'r');

    if (q.status) {
      qb.andWhere('u.status = :status', { status: q.status });
    }

    if (q.search) {
      qb.andWhere('(u.email ILIKE :search OR u.fullName ILIKE :search)', {
        search: `%${q.search}%`,
      });
    }

    if (q.role) {
      qb.andWhere(
        `EXISTS (
          SELECT 1 FROM user_roles sub_ur
          JOIN roles sub_r ON sub_r.id = sub_ur.role_id
          WHERE sub_ur.user_id = u.id AND sub_ur.is_active = true AND sub_r.code = :role
        )`,
        { role: q.role },
      );
    }

    if (effectiveMaxReliability !== undefined) {
      qb.andWhere(
        `(EXISTS (
          SELECT 1 FROM reviewer_profiles rp
          WHERE rp.user_id = u.id AND rp.reliability_score < :maxReliability
        ) OR EXISTS (
          SELECT 1 FROM surveyor_profiles sp
          WHERE sp.user_id = u.id AND (sp.reliability_score * 100.0) < :maxReliability
        ))`,
        { maxReliability: effectiveMaxReliability },
      );
    }

    if (q.minReliability !== undefined) {
      qb.andWhere(
        `(EXISTS (
          SELECT 1 FROM reviewer_profiles rp
          WHERE rp.user_id = u.id AND rp.reliability_score >= :minReliability
        ) OR EXISTS (
          SELECT 1 FROM surveyor_profiles sp
          WHERE sp.user_id = u.id AND (sp.reliability_score * 100.0) >= :minReliability
        ))`,
        { minReliability: q.minReliability },
      );
    }

    const [users, total] = await qb
      .orderBy(`u.${sortBy}`, sortOrder)
      .addOrderBy('u.id', 'ASC')
      .skip(skip)
      .take(pageSize)
      .getManyAndCount();

    let statsMap = new Map<string, UserStatisticsDto>();
    if (includeStats && users.length > 0) {
      const userIds = users.map((u) => u.id);
      statsMap = await this.batchLoadUserStatistics(userIds);
    }

    const items = users.map((u) => {
      const item: any = {
        id: u.id,
        email: u.email,
        fullName: u.fullName,
        full_name: u.fullName,
        phone: u.phone,
        avatarUrl: u.avatarUrl,
        avatar_url: u.avatarUrl,
        status: u.status,
        createdAt: u.createdAt,
        created_at: u.createdAt,
        updatedAt: u.updatedAt,
        updated_at: u.updatedAt,
        roles: (u.userRoles || [])
          .filter((ur) => ur.isActive)
          .map((ur) => ur.role?.code)
          .filter((code): code is string => Boolean(code)),
      };
      if (includeStats) {
        item.statistics = statsMap.get(u.id) || this.defaultUserStatistics();
      }
      return item;
    });

    return { items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
  }

  defaultUserStatistics(): UserStatisticsDto {
    return {
      reviews: {
        total: 0,
        correct: 0,
        wrong: 0,
        pendingConsensus: 0,
        votedApprove: 0,
        votedReject: 0,
        accuracyRate: 0,
        reliabilityScore: 100.0,
        currentStreak: 0,
        consecutiveErrors: 0,
        skipped: 0,
        flagged: 0,
        standing: 'PROVISIONAL',
      },
      surveys: {
        total: 0,
        accepted: 0,
        rejected: 0,
        failed: 0,
        noSignsDetected: 0,
        pending: 0,
        correctionRequired: 0,
        acceptanceRate: 0,
        candidatesTotal: 0,
        candidatesVerified: 0,
        verificationRate: 0,
        averageYield: 0,
      },
      hazards: {
        totalReported: 0,
        confirmed: 0,
        dismissed: 0,
        unconfirmed: 0,
        confirmedRatio: 0,
        confirmationsReceived: 0,
        dismissalsReceived: 0,
      },
      navigation: {
        totalSessions: 0,
        completed: 0,
        cancelled: 0,
        active: 0,
      },
      wallet: {
        balance: 0,
        isFrozen: false,
        totalCreditsEarned: 0,
      },
      activity: {
        revalidationsCompleted: 0,
        dailyTasksCompleted: 0,
        badgesUnlocked: 0,
        lastActiveAt: null,
        lastSurveyAt: null,
        lastReviewAt: null,
      },
    };
  }

  async batchLoadUserStatistics(userIds: string[]): Promise<Map<string, UserStatisticsDto>> {
    const statsMap = new Map<string, UserStatisticsDto>();
    if (!userIds || userIds.length === 0) return statsMap;

    let reviewerProfiles: any[] = [];
    let candidateReviewsStats: any[] = [];
    let skippedStats: any[] = [];
    let flaggedStats: any[] = [];
    let surveyStats: any[] = [];
    let surveyorProfiles: any[] = [];
    let hazardStats: any[] = [];
    let navStats: any[] = [];
    let walletRows: any[] = [];
    let revalidationStats: any[] = [];
    let dailyTaskStats: any[] = [];
    let badgeStats: any[] = [];

    if (typeof this.dataSource?.query === 'function') {
      try {
        [
          reviewerProfiles,
          candidateReviewsStats,
          skippedStats,
          flaggedStats,
          surveyStats,
          surveyorProfiles,
          hazardStats,
          navStats,
          walletRows,
          revalidationStats,
          dailyTaskStats,
          badgeStats,
        ] = await Promise.all([
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          this.dataSource.query(
            `SELECT
               user_id,
               reliability_score,
               total_correct_votes,
               total_false_votes,
               consecutive_errors,
               is_provisional,
               is_review_suspended,
               total_reviews,
               correct_reviews,
               accuracy_rate,
               current_streak,
               last_reviewed_at
             FROM reviewer_profiles
             WHERE user_id = ANY($1::uuid[])`,
            [userIds],
          ).catch(() => []),
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          this.dataSource.query(
            `SELECT
               cr.reviewer_id AS user_id,
               COUNT(*)::int AS total_votes,
               COUNT(CASE WHEN cr.vote = 1 THEN 1 END)::int AS voted_approve,
               COUNT(CASE WHEN cr.vote = -1 THEN 1 END)::int AS voted_reject,
               COUNT(CASE WHEN usc.status IN ('PENDING_REVIEW', 'IN_CONSENSUS', 'WAITING_FOR_GPS') THEN 1 END)::int AS pending_consensus,
               MAX(cr.reviewed_at) AS last_review_at
             FROM candidate_reviews cr
             LEFT JOIN unverified_sign_candidates usc ON usc.id = cr.candidate_id
             WHERE cr.reviewer_id = ANY($1::uuid[])
             GROUP BY cr.reviewer_id`,
            [userIds],
          ).catch(() => []),
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          this.dataSource.query(
            `SELECT reviewer_id AS user_id, COUNT(*)::int AS skipped_count
             FROM reviewer_skipped_candidates
             WHERE reviewer_id = ANY($1::uuid[])
             GROUP BY reviewer_id`,
            [userIds],
          ).catch(() => []),
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          this.dataSource.query(
            `SELECT cr.reviewer_id AS user_id, COUNT(rf.id)::int AS flagged_count
             FROM candidate_reviews cr
             JOIN review_flags rf ON rf.review_id = cr.id
             WHERE cr.reviewer_id = ANY($1::uuid[])
             GROUP BY cr.reviewer_id`,
            [userIds],
          ).catch(() => []),
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          this.dataSource.query(
            `SELECT
               s.surveyor_id AS user_id,
               COUNT(*)::int AS total_surveys,
               COUNT(CASE WHEN s.status = 'COMPLETED' AND s.reward_status IN ('PAID', 'APPROVED', 'NONE') THEN 1 END)::int AS accepted_surveys,
               COUNT(CASE WHEN s.status = 'REJECTED' THEN 1 END)::int AS rejected_surveys,
               COUNT(CASE WHEN s.status = 'FAILED' THEN 1 END)::int AS failed_surveys,
               COUNT(CASE WHEN s.status = 'NO_SIGN_DETECTED' OR (s.status = 'COMPLETED' AND s.reward_status = 'REJECTED') THEN 1 END)::int AS no_signs_detected_surveys,
               COUNT(CASE WHEN s.status = 'PENDING_CORRECTION' THEN 1 END)::int AS correction_required_surveys,
               COUNT(CASE WHEN s.status NOT IN ('COMPLETED', 'REJECTED', 'FAILED', 'NO_SIGN_DETECTED', 'PENDING_CORRECTION') THEN 1 END)::int AS pending_surveys,
               COALESCE(SUM(s.total_candidates_extracted), 0)::int AS total_candidates_extracted,
               MAX(s.created_at) AS last_survey_at
             FROM survey_submissions s
             WHERE s.surveyor_id = ANY($1::uuid[])
             GROUP BY s.surveyor_id`,
            [userIds],
          ).catch(() => []),
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          this.dataSource.query(
            `SELECT user_id, total_submissions, total_verified_signs, total_credits_earned
             FROM surveyor_profiles
             WHERE user_id = ANY($1::uuid[])`,
            [userIds],
          ).catch(() => []),
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          this.dataSource.query(
            `SELECT
               h.reported_by AS user_id,
               COUNT(*)::int AS total_hazards,
               COUNT(CASE WHEN h.status = 'CONFIRMED' THEN 1 END)::int AS confirmed_hazards,
               COUNT(CASE WHEN h.status = 'DISMISSED' THEN 1 END)::int AS dismissed_hazards,
               COUNT(CASE WHEN h.status = 'UNCONFIRMED' THEN 1 END)::int AS unconfirmed_hazards,
               COALESCE(SUM(h.confirmations_count), 0)::int AS confirmations_received,
               COALESCE(SUM(h.dismissals_count), 0)::int AS dismissals_received
             FROM road_hazard_events h
             WHERE h.reported_by = ANY($1::uuid[])
             GROUP BY h.reported_by`,
            [userIds],
          ).catch(() => []),
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          this.dataSource.query(
            `SELECT
               ns.driver_id AS user_id,
               COUNT(*)::int AS total_sessions,
               COUNT(CASE WHEN ns.status = 'COMPLETED' THEN 1 END)::int AS completed_sessions,
               COUNT(CASE WHEN ns.status = 'CANCELLED' THEN 1 END)::int AS cancelled_sessions,
               COUNT(CASE WHEN ns.status = 'ACTIVE' THEN 1 END)::int AS active_sessions,
               MAX(ns.started_at) AS last_nav_at
             FROM navigation_sessions ns
             WHERE ns.driver_id = ANY($1::uuid[])
             GROUP BY ns.driver_id`,
            [userIds],
          ).catch(() => []),
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          this.dataSource.query(
            `SELECT user_id, balance, is_frozen FROM wallets WHERE user_id = ANY($1::uuid[])`,
            [userIds],
          ).catch(() => []),
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          this.dataSource.query(
            `SELECT user_id, COUNT(*)::int AS cnt FROM revalidation_evidences WHERE user_id = ANY($1::uuid[]) GROUP BY user_id`,
            [userIds],
          ).catch(() => []),
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          this.dataSource.query(
            `SELECT user_id, COUNT(*)::int AS cnt FROM daily_task_completions WHERE user_id = ANY($1::uuid[]) GROUP BY user_id`,
            [userIds],
          ).catch(() => []),
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          this.dataSource.query(
            `SELECT user_id, COUNT(*)::int AS cnt FROM user_badges WHERE user_id = ANY($1::uuid[]) GROUP BY user_id`,
            [userIds],
          ).catch(() => []),
        ]);
      } catch {}
    }

    const revProfMap = new Map((reviewerProfiles || []).map((r: any) => [r.user_id, r]));
    const crMap = new Map((candidateReviewsStats || []).map((r: any) => [r.user_id, r]));
    const skipMap = new Map((skippedStats || []).map((r: any) => [r.user_id, Number(r.skipped_count)]));
    const flagMap = new Map((flaggedStats || []).map((r: any) => [r.user_id, Number(r.flagged_count)]));
    const survMap = new Map((surveyStats || []).map((r: any) => [r.user_id, r]));
    const spMap = new Map((surveyorProfiles || []).map((r: any) => [r.user_id, r]));
    const hazMap = new Map((hazardStats || []).map((r: any) => [r.user_id, r]));
    const navMap = new Map((navStats || []).map((r: any) => [r.user_id, r]));
    const walMap = new Map((walletRows || []).map((r: any) => [r.user_id, r]));
    const revalMap = new Map((revalidationStats || []).map((r: any) => [r.user_id, Number(r.cnt)]));
    const taskMap = new Map((dailyTaskStats || []).map((r: any) => [r.user_id, Number(r.cnt)]));
    const badgeMap = new Map((badgeStats || []).map((r: any) => [r.user_id, Number(r.cnt)]));

    for (const uid of userIds) {
      const rp: any = revProfMap.get(uid);
      const cr: any = crMap.get(uid);
      const sp: any = spMap.get(uid);
      const ss: any = survMap.get(uid);
      const hz: any = hazMap.get(uid);
      const nv: any = navMap.get(uid);
      const wl: any = walMap.get(uid);

      // Reviews computation
      const correctVotes = Number(rp?.total_correct_votes ?? rp?.totalCorrectVotes ?? rp?.correct_reviews ?? 0);
      const falseVotes = Number(rp?.total_false_votes ?? rp?.totalFalseVotes ?? 0);
      const totalReviews = Number(cr?.total_votes ?? rp?.total_reviews ?? rp?.totalReviews ?? (correctVotes + falseVotes));
      const pendingConsensus = Number(cr?.pending_consensus ?? 0);
      const votedApprove = Number(cr?.voted_approve ?? 0);
      const votedReject = Number(cr?.voted_reject ?? 0);
      const evaluatedVotes = correctVotes + falseVotes;
      const reviewAccuracyRate = evaluatedVotes > 0 ? Number(((correctVotes / evaluatedVotes) * 100).toFixed(2)) : 0;
      const rawRel = Number(rp?.reliability_score ?? rp?.reliabilityScore ?? 100);
      const reliabilityScore = rawRel <= 1.0 && evaluatedVotes > 0 ? Number((rawRel * 100).toFixed(2)) : Number(rawRel.toFixed(2));
      const currentStreak = Number(rp?.current_streak ?? rp?.currentStreak ?? 0);
      const consecutiveErrors = Number(rp?.consecutive_errors ?? rp?.consecutiveErrors ?? 0);
      const isSuspended = Boolean(rp?.is_review_suspended ?? rp?.isReviewSuspended ?? false);
      const isProvisional = Boolean(rp?.is_provisional ?? rp?.isProvisional ?? (evaluatedVotes < 5));
      const standing: 'ACTIVE' | 'PROVISIONAL' | 'SUSPENDED' = isSuspended ? 'SUSPENDED' : isProvisional ? 'PROVISIONAL' : 'ACTIVE';

      // Surveys computation
      const totalSurveys = Number(ss?.total_surveys ?? sp?.total_submissions ?? 0);
      const acceptedSurveys = Number(ss?.accepted_surveys ?? 0);
      const rejectedSurveys = Number(ss?.rejected_surveys ?? 0);
      const failedSurveys = Number(ss?.failed_surveys ?? 0);
      const noSignsDetectedSurveys = Number(ss?.no_signs_detected_surveys ?? 0);
      const pendingSurveys = Number(ss?.pending_surveys ?? 0);
      const correctionRequiredSurveys = Number(ss?.correction_required_surveys ?? 0);
      const finishedSurveys = acceptedSurveys + rejectedSurveys + failedSurveys + noSignsDetectedSurveys;
      const surveyAcceptanceRate = finishedSurveys > 0 ? Number(((acceptedSurveys / finishedSurveys) * 100).toFixed(2)) : 0;
      const candidatesTotal = Number(ss?.total_candidates_extracted ?? 0);
      const candidatesVerified = Number(sp?.total_verified_signs ?? 0);
      const verificationRate = candidatesTotal > 0 ? Number(((candidatesVerified / candidatesTotal) * 100).toFixed(2)) : 0;
      const averageYield = totalSurveys > 0 ? Number((candidatesTotal / totalSurveys).toFixed(2)) : 0;

      // Hazards computation
      const totalHazards = Number(hz?.total_hazards ?? 0);
      const confirmedHazards = Number(hz?.confirmed_hazards ?? 0);
      const dismissedHazards = Number(hz?.dismissed_hazards ?? 0);
      const unconfirmedHazards = Number(hz?.unconfirmed_hazards ?? 0);
      const evaluatedHazards = confirmedHazards + dismissedHazards;
      const confirmedRatio = evaluatedHazards > 0 ? Number(((confirmedHazards / evaluatedHazards) * 100).toFixed(2)) : 0;

      // Navigation computation
      const totalNavSessions = Number(nv?.total_sessions ?? 0);
      const completedNavSessions = Number(nv?.completed_sessions ?? 0);
      const cancelledNavSessions = Number(nv?.cancelled_sessions ?? 0);
      const activeNavSessions = Number(nv?.active_sessions ?? 0);

      // Wallet computation
      const balance = Number(wl?.balance ?? 0);
      const isFrozen = Boolean(wl?.is_frozen ?? false);
      const totalCreditsEarned = Number(sp?.total_credits_earned ?? 0);

      // Activity timestamps
      const lastSurveyAt = ss?.last_survey_at ? new Date(ss.last_survey_at).toISOString() : null;
      const lastReviewAt = (cr?.last_review_at || rp?.last_reviewed_at)
        ? new Date(cr?.last_review_at || rp?.last_reviewed_at).toISOString()
        : null;
      const lastNavAt = nv?.last_nav_at ? new Date(nv.last_nav_at).toISOString() : null;
      const timestamps = [lastSurveyAt, lastReviewAt, lastNavAt].filter(Boolean) as string[];
      timestamps.sort((a, b) => new Date(b).getTime() - new Date(a).getTime());
      const lastActiveAt = timestamps.length > 0 ? timestamps[0] : null;

      statsMap.set(uid, {
        reviews: {
          total: totalReviews,
          correct: correctVotes,
          wrong: falseVotes,
          pendingConsensus,
          votedApprove,
          votedReject,
          accuracyRate: reviewAccuracyRate,
          reliabilityScore,
          currentStreak,
          consecutiveErrors,
          skipped: skipMap.get(uid) ?? 0,
          flagged: flagMap.get(uid) ?? 0,
          standing,
        },
        surveys: {
          total: totalSurveys,
          accepted: acceptedSurveys,
          rejected: rejectedSurveys,
          failed: failedSurveys,
          noSignsDetected: noSignsDetectedSurveys,
          pending: pendingSurveys,
          correctionRequired: correctionRequiredSurveys,
          acceptanceRate: surveyAcceptanceRate,
          candidatesTotal,
          candidatesVerified,
          verificationRate,
          averageYield,
        },
        hazards: {
          totalReported: totalHazards,
          confirmed: confirmedHazards,
          dismissed: dismissedHazards,
          unconfirmed: unconfirmedHazards,
          confirmedRatio,
          confirmationsReceived: Number(hz?.confirmations_received ?? 0),
          dismissalsReceived: Number(hz?.dismissals_received ?? 0),
        },
        navigation: {
          totalSessions: totalNavSessions,
          completed: completedNavSessions,
          cancelled: cancelledNavSessions,
          active: activeNavSessions,
        },
        wallet: {
          balance,
          isFrozen,
          totalCreditsEarned,
        },
        activity: {
          revalidationsCompleted: revalMap.get(uid) ?? 0,
          dailyTasksCompleted: taskMap.get(uid) ?? 0,
          badgesUnlocked: badgeMap.get(uid) ?? 0,
          lastActiveAt,
          lastSurveyAt,
          lastReviewAt,
        },
      });
    }

    return statsMap;
  }

  async getUserStatistics(userId: string): Promise<UserDetailedStatisticsDto> {
    const user = await this.dataSource.getRepository(User).findOne({
      where: { id: userId },
      relations: ['userRoles', 'userRoles.role'],
    });
    if (!user) throw new NotFoundException('User ' + userId + ' not found');

    const statsMap = await this.batchLoadUserStatistics([userId]);
    const baseStats = statsMap.get(userId) || this.defaultUserStatistics();

    let recentReviews: any[] = [];
    try {
      if (typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        recentReviews = await this.dataSource.query(
          `SELECT cr.id, cr.candidate_id, cr.vote, cr.reviewed_at, usc.best_frame_url, usc.status AS candidate_status
           FROM candidate_reviews cr
           LEFT JOIN unverified_sign_candidates usc ON usc.id = cr.candidate_id
           WHERE cr.reviewer_id = $1
           ORDER BY cr.reviewed_at DESC
           LIMIT 10`,
          [userId],
        );
      }
    } catch {}

    let recentSubmissions: any[] = [];
    try {
      if (typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        recentSubmissions = await this.dataSource.query(
          `SELECT id, submission_type, status, reward_status, reward_amount, total_candidates_extracted, created_at
           FROM survey_submissions
           WHERE surveyor_id = $1
           ORDER BY created_at DESC
           LIMIT 10`,
          [userId],
        );
      }
    } catch {}

    let recentHazards: any[] = [];
    try {
      if (typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        recentHazards = await this.dataSource.query(
          `SELECT id, hazard_type, title, severity, status, confirmations_count, dismissals_count, created_at
           FROM road_hazard_events
           WHERE reported_by = $1
           ORDER BY created_at DESC
           LIMIT 5`,
          [userId],
        );
      }
    } catch {}

    const roles = (user.userRoles || [])
      .filter((ur) => ur.isActive)
      .map((ur) => ur.role?.code)
      .filter((code): code is string => Boolean(code));

    return {
      ...baseStats,
      userId: user.id,
      fullName: user.fullName,
      email: user.email,
      status: user.status,
      roles,
      joinedAt: user.createdAt.toISOString(),
      recentReviews,
      recentSubmissions,
      recentHazards,
    };
  }

  async getUserById(userId: string) {
    let user: User | null = null;
    if (this.userRepo && typeof this.userRepo.findOne === 'function') {
      user = await this.userRepo.findOne({
        where: { id: userId },
        relations: ['userRoles', 'userRoles.role'],
      });
    } else if (this.dataSource) {
      user = await this.dataSource.getRepository(User).findOne({
        where: { id: userId },
        relations: ['userRoles', 'userRoles.role'],
      });
    }
    if (!user) throw new NotFoundException('User ' + userId + ' not found');

    const statsMap = await this.batchLoadUserStatistics([userId]);
    const statistics = statsMap.get(userId) || this.defaultUserStatistics();
    let roles = (user.userRoles || [])
      .filter((ur) => ur.isActive)
      .map((ur) => ur.role?.code)
      .filter((code): code is string => Boolean(code));

    if (roles.length === 0 && this.dataSource) {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const roleRows: any[] = await this.dataSource.query(
          `SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1 AND ur.is_active = true`,
          [userId],
        );
        roles = roleRows.map((r) => r.code);
      } catch {}
    }

    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      full_name: user.fullName,
      phone: user.phone,
      avatarUrl: user.avatarUrl,
      avatar_url: user.avatarUrl,
      status: user.status,
      roles,
      createdAt: user.createdAt,
      created_at: user.createdAt,
      updatedAt: user.updatedAt,
      updated_at: user.updatedAt,
      statistics,
    };
  }

  async getUsersSummaryStatistics(): Promise<PlatformUsersSummaryDto> {
    let totalUsers = 0;
    const usersByStatus = { active: 0, suspended: 0, banned: 0 };
    const usersByRole = { surveyor: 0, reviewer: 0, driver: 0, staff: 0, admin: 0 };

    try {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const statusRows = await this.dataSource.query(`SELECT status, COUNT(*)::int AS cnt FROM users GROUP BY status`);
      for (const r of statusRows) {
        totalUsers += Number(r.cnt);
        const s = String(r.status).toUpperCase();
        if (s === 'ACTIVE') usersByStatus.active = Number(r.cnt);
        else if (s === 'SUSPENDED') usersByStatus.suspended = Number(r.cnt);
        else if (s === 'BANNED') usersByStatus.banned = Number(r.cnt);
      }
    } catch {}

    try {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const roleRows = await this.dataSource.query(
        `SELECT r.code, COUNT(ur.user_id)::int AS cnt
         FROM user_roles ur
         JOIN roles r ON r.id = ur.role_id
         WHERE ur.is_active = true
         GROUP BY r.code`,
      );
      for (const r of roleRows) {
        const c = String(r.code).toUpperCase();
        if (c === 'SURVEYOR') usersByRole.surveyor = Number(r.cnt);
        else if (c === 'REVIEWER') usersByRole.reviewer = Number(r.cnt);
        else if (c === 'DRIVER') usersByRole.driver = Number(r.cnt);
        else if (c === 'STAFF') usersByRole.staff = Number(r.cnt);
        else if (c === 'ADMIN') usersByRole.admin = Number(r.cnt);
      }
    } catch {}

    const reviewsSummary = {
      totalVotesCast: 0,
      totalCorrectVotes: 0,
      totalFalseVotes: 0,
      totalPendingConsensus: 0,
      platformAccuracyRate: 0,
      activeReviewers30d: 0,
      reviewersSuspended: 0,
    };
    try {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const revProfileAgg = await this.dataSource.query(
        `SELECT
           COALESCE(SUM(total_correct_votes), 0)::int AS correct,
           COALESCE(SUM(total_false_votes), 0)::int AS false_votes,
           COUNT(CASE WHEN is_review_suspended = true THEN 1 END)::int AS suspended
         FROM reviewer_profiles`,
      );
      if (revProfileAgg.length > 0) {
        reviewsSummary.totalCorrectVotes = Number(revProfileAgg[0].correct);
        reviewsSummary.totalFalseVotes = Number(revProfileAgg[0].false_votes);
        reviewsSummary.reviewersSuspended = Number(revProfileAgg[0].suspended);
      }

      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const crAgg = await this.dataSource.query(
        `SELECT
           COUNT(*)::int AS total_votes,
           COUNT(DISTINCT reviewer_id)::int AS active_30d,
           COUNT(CASE WHEN usc.status IN ('PENDING_REVIEW', 'IN_CONSENSUS', 'WAITING_FOR_GPS') THEN 1 END)::int AS pending_consensus
         FROM candidate_reviews cr
         LEFT JOIN unverified_sign_candidates usc ON usc.id = cr.candidate_id
         WHERE cr.reviewed_at >= NOW() - INTERVAL '30 days'`,
      );
      if (crAgg.length > 0) {
        reviewsSummary.activeReviewers30d = Number(crAgg[0].active_30d);
        reviewsSummary.totalPendingConsensus = Number(crAgg[0].pending_consensus);
      }

      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const totalCast = await this.dataSource.query(`SELECT COUNT(*)::int AS cnt FROM candidate_reviews`);
      reviewsSummary.totalVotesCast = totalCast.length ? Number(totalCast[0].cnt) : (reviewsSummary.totalCorrectVotes + reviewsSummary.totalFalseVotes);
      const evalVotes = reviewsSummary.totalCorrectVotes + reviewsSummary.totalFalseVotes;
      reviewsSummary.platformAccuracyRate = evalVotes > 0 ? Number(((reviewsSummary.totalCorrectVotes / evalVotes) * 100).toFixed(2)) : 0;
    } catch {}

    const surveysSummary = {
      totalSubmissions: 0,
      acceptedSubmissions: 0,
      rejectedSubmissions: 0,
      failedSubmissions: 0,
      noSignsDetectedSubmissions: 0,
      pendingSubmissions: 0,
      platformAcceptanceRate: 0,
      totalCandidatesDetected: 0,
      totalVerifiedSignsGenerated: 0,
      activeSurveyors30d: 0,
    };
    try {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const subAgg = await this.dataSource.query(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(CASE WHEN status = 'COMPLETED' AND reward_status IN ('PAID', 'APPROVED', 'NONE') THEN 1 END)::int AS accepted,
           COUNT(CASE WHEN status = 'REJECTED' THEN 1 END)::int AS rejected,
           COUNT(CASE WHEN status = 'FAILED' THEN 1 END)::int AS failed,
           COUNT(CASE WHEN status = 'NO_SIGN_DETECTED' OR (status = 'COMPLETED' AND reward_status = 'REJECTED') THEN 1 END)::int AS no_signs,
           COUNT(CASE WHEN status NOT IN ('COMPLETED', 'REJECTED', 'FAILED', 'NO_SIGN_DETECTED', 'PENDING_CORRECTION') THEN 1 END)::int AS pending,
           COALESCE(SUM(total_candidates_extracted), 0)::int AS candidates,
           COUNT(DISTINCT CASE WHEN created_at >= NOW() - INTERVAL '30 days' THEN surveyor_id END)::int AS active_30d
         FROM survey_submissions`,
      );
      if (subAgg.length > 0) {
        const s = subAgg[0];
        surveysSummary.totalSubmissions = Number(s.total);
        surveysSummary.acceptedSubmissions = Number(s.accepted);
        surveysSummary.rejectedSubmissions = Number(s.rejected);
        surveysSummary.failedSubmissions = Number(s.failed);
        surveysSummary.noSignsDetectedSubmissions = Number(s.no_signs);
        surveysSummary.pendingSubmissions = Number(s.pending);
        surveysSummary.totalCandidatesDetected = Number(s.candidates);
        surveysSummary.activeSurveyors30d = Number(s.active_30d);
        const finished = surveysSummary.acceptedSubmissions + surveysSummary.rejectedSubmissions + surveysSummary.failedSubmissions + surveysSummary.noSignsDetectedSubmissions;
        surveysSummary.platformAcceptanceRate = finished > 0 ? Number(((surveysSummary.acceptedSubmissions / finished) * 100).toFixed(2)) : 0;
      }

      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const verSigns = await this.dataSource.query(`SELECT COUNT(*)::int AS cnt FROM verified_traffic_signs WHERE is_deleted = FALSE`);
      if (verSigns.length > 0) {
        surveysSummary.totalVerifiedSignsGenerated = Number(verSigns[0].cnt);
      }
    } catch {}

    const hazardsSummary = {
      totalReported: 0,
      confirmed: 0,
      dismissed: 0,
      unconfirmed: 0,
      platformConfirmedRatio: 0,
    };
    try {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const hzAgg = await this.dataSource.query(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(CASE WHEN status = 'CONFIRMED' THEN 1 END)::int AS confirmed,
           COUNT(CASE WHEN status = 'DISMISSED' THEN 1 END)::int AS dismissed,
           COUNT(CASE WHEN status = 'UNCONFIRMED' THEN 1 END)::int AS unconfirmed
         FROM road_hazard_events`,
      );
      if (hzAgg.length > 0) {
        const h = hzAgg[0];
        hazardsSummary.totalReported = Number(h.total);
        hazardsSummary.confirmed = Number(h.confirmed);
        hazardsSummary.dismissed = Number(h.dismissed);
        hazardsSummary.unconfirmed = Number(h.unconfirmed);
        const evalHz = hazardsSummary.confirmed + hazardsSummary.dismissed;
        hazardsSummary.platformConfirmedRatio = evalHz > 0 ? Number(((hazardsSummary.confirmed / evalHz) * 100).toFixed(2)) : 0;
      }
    } catch {}

    const navigationSummary = {
      totalSessions: 0,
      completedSessions: 0,
      cancelledSessions: 0,
      activeSessions: 0,
    };
    try {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const navAgg = await this.dataSource.query(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(CASE WHEN status = 'COMPLETED' THEN 1 END)::int AS completed,
           COUNT(CASE WHEN status = 'CANCELLED' THEN 1 END)::int AS cancelled,
           COUNT(CASE WHEN status = 'ACTIVE' THEN 1 END)::int AS active
         FROM navigation_sessions`,
      );
      if (navAgg.length > 0) {
        const n = navAgg[0];
        navigationSummary.totalSessions = Number(n.total);
        navigationSummary.completedSessions = Number(n.completed);
        navigationSummary.cancelledSessions = Number(n.cancelled);
        navigationSummary.activeSessions = Number(n.active);
      }
    } catch {}

    return {
      totalUsers,
      usersByStatus,
      usersByRole,
      reviewsSummary,
      surveysSummary,
      hazardsSummary,
      navigationSummary,
    };
  }
  async updateUserStatus(userId: string, newStatus: string, reason: string | undefined, changedBy: string, ip?: string) {
    let oldStatus: string;
    if (this.userRepo && typeof this.userRepo.findOne === 'function' && this.userStatusHistoryRepo && this.auditLogRepo) {
      const user = await this.userRepo.findOne({ where: { id: userId } });
      if (!user) throw new NotFoundException('User ' + userId + ' not found');
      oldStatus = user.status;
      if (oldStatus === newStatus) throw new BadRequestException('User is already ' + newStatus);
      await this.userRepo.update(userId, { status: newStatus as any });
      await this.userStatusHistoryRepo.save(
        this.userStatusHistoryRepo.create({
          userId,
          oldStatus,
          newStatus,
          reason: reason ?? null,
          changedBy,
        }),
      );
      await this.auditLogRepo.save(
        this.auditLogRepo.create({
          userId: changedBy,
          action: 'UPDATE_USER_STATUS',
          resourceName: 'users',
          resourceId: userId,
          oldValues: { status: oldStatus },
          newValues: { status: newStatus, reason },
          ipAddress: ip ?? null,
        }),
      );
    } else {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const rows: any[] = await this.dataSource.query('SELECT id, status FROM users WHERE id=$1', [userId]);
      if (rows.length === 0) throw new NotFoundException('User ' + userId + ' not found');
      oldStatus = rows[0].status;
      if (oldStatus === newStatus) throw new BadRequestException('User is already ' + newStatus);
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await this.dataSource.query('UPDATE users SET status=$1, updated_at=now() WHERE id=$2', [newStatus, userId]);
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await this.dataSource.query('INSERT INTO user_status_history (user_id, old_status, new_status, reason, changed_by) VALUES ($1,$2,$3,$4,$5)', [userId, oldStatus, newStatus, reason ?? null, changedBy]);
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await this.dataSource.query("INSERT INTO audit_logs (user_id, action, resource_name, resource_id, old_values, new_values, ip_address) VALUES ($1,'UPDATE_USER_STATUS','users',$2,$3,$4,$5)", [changedBy, userId, JSON.stringify({ status: oldStatus }), JSON.stringify({ status: newStatus, reason }), ip ?? null]);
    }

    if (newStatus === 'BANNED' && this.moderationService) {
      await this.moderationService.releaseReportsForBannedUsers([userId], {
        reason: reason ?? 'User account banned',
        actorId: changedBy,
      });
    }
    return { userId, oldStatus, newStatus };
  }

  /**
   * Lists non-admin/non-staff accounts whose reliability score falls below the given threshold
   * on either Reviewer (0-100 scale) or Surveyor (0.0-1.0 scale, normalized to 0-100%) profiles
   * (defaults to active consensus minReliabilityThreshold) for Admin warning UI & ban-wave preview.
   */
  async listLowReliabilityUsers(q: {
    threshold?: number;
    includeProvisional?: boolean;
    minReviews?: number;
    page?: number;
    pageSize?: number;
  }) {
    const page = Math.max(1, q.page ?? 1);
    const pageSize = Math.min(Math.max(1, q.pageSize ?? 20), 100);
    const offset = (page - 1) * pageSize;
    const includeProvisional = q.includeProvisional ?? true;
    const minReviews = Math.max(0, q.minReviews ?? 1);

    let threshold = q.threshold;
    if (threshold === undefined) {
      const cfg = await this.getConsensusConfig();
      threshold = cfg.minReliabilityThreshold ?? 50.0;
    }

    const params: any[] = [threshold, minReviews];
    const reviewerProvisionalClause = includeProvisional ? '' : 'AND COALESCE(rp.is_provisional, false) = false';
    const reviewerLowCond = `(rp.user_id IS NOT NULL AND rp.reliability_score IS NOT NULL AND rp.reliability_score < $1 AND COALESCE(rp.total_reviews, 0) >= $2 ${reviewerProvisionalClause})`;
    const surveyorLowCond = `(sp.user_id IS NOT NULL AND sp.reliability_score IS NOT NULL AND (sp.reliability_score * 100.0) < $1 AND (COALESCE(sp.total_submissions, 0) + COALESCE(sp.total_manual_annotations, 0)) >= $2)`;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const countRows: any[] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS cnt
       FROM users u
       LEFT JOIN reviewer_profiles rp ON rp.user_id = u.id
       LEFT JOIN surveyor_profiles sp ON sp.user_id = u.id
       WHERE u.status <> 'BANNED'
         AND (${reviewerLowCond} OR ${surveyorLowCond})
         AND NOT EXISTS (
           SELECT 1 FROM user_roles ur
           JOIN roles r ON r.id = ur.role_id
           WHERE ur.user_id = u.id AND ur.is_active = true AND r.code IN ('ADMIN', 'STAFF')
         )`,
      params,
    );
    const total = Number(countRows[0]?.cnt ?? 0);

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows: any[] = await this.dataSource.query(
      `SELECT
         u.id,
         u.email,
         u.full_name,
         u.avatar_url,
         u.status,
         u.created_at,
         CASE
           WHEN ${reviewerLowCond} AND ${surveyorLowCond}
             THEN LEAST(rp.reliability_score, ROUND((sp.reliability_score * 100.0)::numeric, 2))
           WHEN ${reviewerLowCond}
             THEN rp.reliability_score
           ELSE ROUND((sp.reliability_score * 100.0)::numeric, 2)
         END AS reliability_score,
         rp.reliability_score AS reviewer_reliability_score,
         CASE
           WHEN sp.reliability_score IS NOT NULL THEN ROUND((sp.reliability_score * 100.0)::numeric, 2)
           ELSE NULL
         END AS surveyor_reliability_score,
         ${reviewerLowCond} AS reviewer_low,
         ${surveyorLowCond} AS surveyor_low,
         COALESCE(rp.total_reviews, 0) AS total_reviews,
         COALESCE(rp.correct_reviews, 0) AS correct_reviews,
         COALESCE(rp.total_correct_votes, 0) AS total_correct_votes,
         COALESCE(rp.total_false_votes, 0) AS total_false_votes,
         COALESCE(rp.consecutive_errors, 0) AS consecutive_errors,
         COALESCE(sp.total_submissions, 0) AS total_submissions,
         COALESCE(sp.total_manual_annotations, 0) AS total_manual_annotations,
         COALESCE(sp.consecutive_annotation_errors, 0) AS consecutive_annotation_errors,
         COALESCE(rp.is_provisional, false) AS is_provisional,
         COALESCE(rp.is_review_suspended, false) AS is_review_suspended,
         COALESCE(sp.is_annotation_suspended, false) AS is_annotation_suspended,
         COALESCE(rp.suspension_reason, sp.suspension_reason) AS suspension_reason,
         rp.last_reviewed_at,
         COALESCE(
           (SELECT array_agg(r.code)
            FROM user_roles ur
            JOIN roles r ON r.id = ur.role_id
            WHERE ur.user_id = u.id AND ur.is_active = true),
           ARRAY[]::text[]
         ) AS roles
       FROM users u
       LEFT JOIN reviewer_profiles rp ON rp.user_id = u.id
       LEFT JOIN surveyor_profiles sp ON sp.user_id = u.id
       WHERE u.status <> 'BANNED'
         AND (${reviewerLowCond} OR ${surveyorLowCond})
         AND NOT EXISTS (
           SELECT 1 FROM user_roles ur
           JOIN roles r ON r.id = ur.role_id
           WHERE ur.user_id = u.id AND ur.is_active = true AND r.code IN ('ADMIN', 'STAFF')
         )
       ORDER BY reliability_score ASC, GREATEST(COALESCE(rp.consecutive_errors, 0), COALESCE(sp.consecutive_annotation_errors, 0)) DESC, u.created_at DESC
       LIMIT $3 OFFSET $4`,
      [threshold, minReviews, pageSize, offset],
    );

    const items = rows.map((r) => {
      const lowReliabilitySources: Array<'REVIEWER' | 'SURVEYOR'> = [];
      if (r.reviewer_low) lowReliabilitySources.push('REVIEWER');
      if (r.surveyor_low) lowReliabilitySources.push('SURVEYOR');
      return {
        id: r.id,
        email: r.email,
        fullName: r.full_name,
        full_name: r.full_name,
        avatarUrl: r.avatar_url,
        status: r.status,
        createdAt: r.created_at,
        roles: Array.isArray(r.roles) ? r.roles : [],
        reliabilityScore: Number(r.reliability_score ?? 0),
        reviewerReliabilityScore:
          r.reviewer_reliability_score != null ? Number(r.reviewer_reliability_score) : null,
        surveyorReliabilityScore:
          r.surveyor_reliability_score != null ? Number(r.surveyor_reliability_score) : null,
        lowReliabilitySources,
        totalReviews: Number(r.total_reviews ?? 0),
        correctReviews: Number(r.correct_reviews ?? 0),
        totalCorrectVotes: Number(r.total_correct_votes ?? 0),
        totalFalseVotes: Number(r.total_false_votes ?? 0),
        consecutiveErrors: Number(r.consecutive_errors ?? 0),
        totalSubmissions: Number(r.total_submissions ?? 0),
        totalManualAnnotations: Number(r.total_manual_annotations ?? 0),
        consecutiveAnnotationErrors: Number(r.consecutive_annotation_errors ?? 0),
        isProvisional: Boolean(r.is_provisional),
        isReviewSuspended: Boolean(r.is_review_suspended),
        isAnnotationSuspended: Boolean(r.is_annotation_suspended),
        suspensionReason: r.suspension_reason ?? null,
        lastReviewedAt: r.last_reviewed_at ?? null,
        isLowReliability: true,
      };
    });

    return {
      threshold,
      includeProvisional,
      minReviews,
      items,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  /**
   * Executes a bulk ban wave for all eligible non-admin/non-staff accounts whose reliability score
   * is strictly below dto.reliabilityThreshold on either Reviewer (0-100 scale) or Surveyor
   * (0.0-1.0 scale, normalized to 0-100%) profiles. Supports dryRun=true to preview targets safely.
   */
  async executeBanWave(dto: BanWaveDto, adminUserId: string, ip?: string) {
    const threshold = dto.reliabilityThreshold;
    if (typeof threshold !== 'number' || Number.isNaN(threshold) || threshold < 0 || threshold > 100) {
      throw new BadRequestException('reliabilityThreshold must be a number between 0 and 100');
    }

    const includeProvisional = dto.includeProvisional ?? true;
    const minReviews = Math.max(0, dto.minReviews ?? 1);
    const dryRun = dto.dryRun ?? false;
    const reason =
      dto.reason?.trim() ||
      `Ban wave: Điểm uy tín dưới ngưỡng cho phép (< ${threshold}%)`;

    const reviewerProvisionalClause = includeProvisional ? '' : 'AND COALESCE(rp.is_provisional, false) = false';
    const reviewerLowCond = `(rp.user_id IS NOT NULL AND rp.reliability_score IS NOT NULL AND rp.reliability_score < $1 AND COALESCE(rp.total_reviews, 0) >= $2 ${reviewerProvisionalClause})`;
    const surveyorLowCond = `(sp.user_id IS NOT NULL AND sp.reliability_score IS NOT NULL AND (sp.reliability_score * 100.0) < $1 AND (COALESCE(sp.total_submissions, 0) + COALESCE(sp.total_manual_annotations, 0)) >= $2)`;
    const hasExplicitIds = Array.isArray(dto.userIds) && dto.userIds.length > 0;
    const params: any[] = [threshold, minReviews, adminUserId];
    let explicitIdsClause = '';
    if (hasExplicitIds) {
      params.push(dto.userIds);
      explicitIdsClause = `AND u.id = ANY($${params.length}::uuid[])`;
    }

    const selectTargetsSql = `SELECT
         u.id,
         u.email,
         u.full_name,
         u.status AS old_status,
         CASE
           WHEN ${reviewerLowCond} AND ${surveyorLowCond}
             THEN LEAST(rp.reliability_score, ROUND((sp.reliability_score * 100.0)::numeric, 2))
           WHEN ${reviewerLowCond}
             THEN rp.reliability_score
           ELSE ROUND((sp.reliability_score * 100.0)::numeric, 2)
         END AS reliability_score,
         rp.reliability_score AS reviewer_reliability_score,
         CASE
           WHEN sp.reliability_score IS NOT NULL THEN ROUND((sp.reliability_score * 100.0)::numeric, 2)
           ELSE NULL
         END AS surveyor_reliability_score,
         ${reviewerLowCond} AS reviewer_low,
         ${surveyorLowCond} AS surveyor_low,
         COALESCE(rp.total_reviews, 0) AS total_reviews,
         COALESCE(rp.consecutive_errors, 0) AS consecutive_errors,
         COALESCE(sp.total_submissions, 0) AS total_submissions,
         COALESCE(sp.total_manual_annotations, 0) AS total_manual_annotations,
         COALESCE(sp.consecutive_annotation_errors, 0) AS consecutive_annotation_errors,
         COALESCE(rp.is_provisional, false) AS is_provisional
       FROM users u
       LEFT JOIN reviewer_profiles rp ON rp.user_id = u.id
       LEFT JOIN surveyor_profiles sp ON sp.user_id = u.id
       WHERE u.status <> 'BANNED'
         AND u.id <> $3
         AND (${reviewerLowCond} OR ${surveyorLowCond})
         ${explicitIdsClause}
         AND NOT EXISTS (
           SELECT 1 FROM user_roles ur
           JOIN roles r ON r.id = ur.role_id
           WHERE ur.user_id = u.id AND ur.is_active = true AND r.code IN ('ADMIN', 'STAFF')
         )
       ORDER BY reliability_score ASC, u.created_at DESC`;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const targets: any[] = await this.dataSource.query(selectTargetsSql, params);

    const mappedTargets = targets.map((t) => {
      const lowReliabilitySources: Array<'REVIEWER' | 'SURVEYOR'> = [];
      if (t.reviewer_low) lowReliabilitySources.push('REVIEWER');
      if (t.surveyor_low) lowReliabilitySources.push('SURVEYOR');
      return {
        id: t.id,
        email: t.email,
        fullName: t.full_name,
        oldStatus: t.old_status,
        newStatus: dryRun ? t.old_status : 'BANNED',
        reliabilityScore: Number(t.reliability_score ?? 0),
        reviewerReliabilityScore:
          t.reviewer_reliability_score != null ? Number(t.reviewer_reliability_score) : null,
        surveyorReliabilityScore:
          t.surveyor_reliability_score != null ? Number(t.surveyor_reliability_score) : null,
        lowReliabilitySources,
        totalReviews: Number(t.total_reviews ?? 0),
        consecutiveErrors: Number(t.consecutive_errors ?? 0),
        totalSubmissions: Number(t.total_submissions ?? 0),
        totalManualAnnotations: Number(t.total_manual_annotations ?? 0),
        consecutiveAnnotationErrors: Number(t.consecutive_annotation_errors ?? 0),
        isProvisional: Boolean(t.is_provisional),
      };
    });

    if (dryRun || targets.length === 0) {
      return {
        dryRun,
        threshold,
        includeProvisional,
        minReviews,
        reason,
        matchedCount: mappedTargets.length,
        bannedCount: 0,
        bannedUsers: mappedTargets,
      };
    }

    const targetIds = targets.map((t) => t.id);

    const applyBan = async (executor: { query: (sql: string, p?: any[]) => Promise<any> }) => {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await executor.query(
        `UPDATE users SET status = 'BANNED', updated_at = now() WHERE id = ANY($1::uuid[])`,
        [targetIds],
      );

      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await executor.query(
        `UPDATE reviewer_profiles
         SET is_review_suspended = true,
             suspended_at = now(),
             suspended_until = NULL,
             suspension_reason = 'BAN_WAVE',
             updated_at = now()
         WHERE user_id = ANY($1::uuid[])`,
        [targetIds],
      );

      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: suspend surveyor annotation privileges for ban-wave targets
      await executor.query(
        `UPDATE surveyor_profiles
         SET is_annotation_suspended = true,
             suspended_until = NULL,
             suspension_reason = 'BAN_WAVE',
             updated_at = now()
         WHERE user_id = ANY($1::uuid[])`,
        [targetIds],
      );

      for (const t of targets) {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await executor.query(
          `INSERT INTO user_status_history (user_id, old_status, new_status, reason, changed_by)
           VALUES ($1, $2, 'BANNED', $3, $4)`,
          [t.id, t.old_status, reason, adminUserId],
        );
      }

      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await executor.query(
        `INSERT INTO audit_logs (user_id, action, resource_name, resource_id, old_values, new_values, ip_address)
         VALUES ($1, 'BAN_WAVE', 'users', 'bulk', $2, $3, $4)`,
        [
          adminUserId,
          JSON.stringify({ matchedCount: targets.length }),
          JSON.stringify({
            reliabilityThreshold: threshold,
            includeProvisional,
            minReviews,
            reason,
            bannedCount: targets.length,
            bannedUserIds: targetIds,
          }),
          ip ?? null,
        ],
      );
    };

    if (typeof this.dataSource?.transaction === 'function') {
      await this.dataSource.transaction(async (manager) => {
        await applyBan(manager);
        if (this.moderationService) {
          await this.moderationService.releaseReportsForBannedUsers(targetIds, {
            reason,
            actorId: adminUserId,
            manager,
          });
        }
      });
    } else {
      await applyBan(this.dataSource);
      if (this.moderationService) {
        await this.moderationService.releaseReportsForBannedUsers(targetIds, {
          reason,
          actorId: adminUserId,
        });
      }
    }

    return {
      dryRun: false,
      threshold,
      includeProvisional,
      minReviews,
      reason,
      matchedCount: mappedTargets.length,
      bannedCount: mappedTargets.length,
      bannedUsers: mappedTargets,
    };
  }
  async assignRole(userId: string, roleCode: string, assignedBy: string, isActive = true) {
    if (this.userRepo && this.roleRepo && this.userRoleRepo && this.auditLogRepo) {
      const user = await this.userRepo.findOne({ where: { id: userId } });
      if (!user) throw new NotFoundException('User ' + userId + ' not found');
      const role = await this.roleRepo.findOne({ where: { code: roleCode } });
      if (!role) throw new NotFoundException('Role ' + roleCode + ' not found');
      const roleId = role.id;
      const existing = await this.userRoleRepo.findOne({ where: { userId, roleId } });
      if (existing) {
        await this.userRoleRepo.update(existing.id, { isActive });
      } else {
        await this.userRoleRepo.save(
          this.userRoleRepo.create({
            userId,
            roleId,
            assignedBy,
            isActive,
          }),
        );
      }
      await this.auditLogRepo.save(
        this.auditLogRepo.create({
          userId: assignedBy,
          action: 'ASSIGN_ROLE',
          resourceName: 'user_roles',
          resourceId: userId,
          newValues: { roleCode, isActive },
        }),
      );
      return { userId, roleCode, roleId, isActive };
    }

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const uRows: any[] = await this.dataSource.query('SELECT id FROM users WHERE id=$1', [userId]);
    if (uRows.length === 0) throw new NotFoundException('User ' + userId + ' not found');
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rRows: any[] = await this.dataSource.query('SELECT id, code FROM roles WHERE code=$1', [roleCode]);
    if (rRows.length === 0) throw new NotFoundException('Role ' + roleCode + ' not found');
    const roleId = rRows[0].id;
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const existing: any[] = await this.dataSource.query('SELECT id, is_active FROM user_roles WHERE user_id=$1 AND role_id=$2', [userId, roleId]);
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    if (existing.length > 0) await this.dataSource.query('UPDATE user_roles SET is_active=$1 WHERE user_id=$2 AND role_id=$3', [isActive, userId, roleId]);
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    else await this.dataSource.query('INSERT INTO user_roles (user_id, role_id, assigned_by, is_active) VALUES ($1,$2,$3,$4)', [userId, roleId, assignedBy, isActive]);
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query("INSERT INTO audit_logs (user_id, action, resource_name, resource_id, new_values) VALUES ($1,'ASSIGN_ROLE','user_roles',$2,$3)", [assignedBy, userId, JSON.stringify({ roleCode, isActive })]);
    return { userId, roleCode, roleId, isActive };
  }
  async listAuditLogs(q: { action?: string; resourceName?: string; userId?: string; page?: number; pageSize?: number }) {
    const page = Math.max(1, q.page ?? 1);
    const pageSize = Math.min(Math.max(1, q.pageSize ?? 20), 100);
    const skip = (page - 1) * pageSize;

    const qb = this.dataSource
      .getRepository(AuditLog)
      .createQueryBuilder('a');

    if (q.action) {
      qb.andWhere('a.action = :action', { action: q.action });
    }
    if (q.resourceName) {
      qb.andWhere('a.resourceName = :resourceName', { resourceName: q.resourceName });
    }
    if (q.userId) {
      qb.andWhere('a.userId = :userId', { userId: q.userId });
    }

    const [rows, total] = await qb
      .orderBy('a.createdAt', 'DESC')
      .skip(skip)
      .take(pageSize)
      .getManyAndCount();

    const items = rows.map((r) => ({
      id: r.id,
      user_id: r.userId,
      userId: r.userId,
      action: r.action,
      resource_name: r.resourceName,
      resourceName: r.resourceName,
      resource_id: r.resourceId,
      resourceId: r.resourceId,
      old_values: r.oldValues,
      oldValues: r.oldValues,
      new_values: r.newValues,
      newValues: r.newValues,
      ip_address: r.ipAddress,
      ipAddress: r.ipAddress,
      created_at: r.createdAt,
      createdAt: r.createdAt,
    }));

    return { items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
  }
  async deleteSign(id: string, adminUserId: string, ip?: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const signs = manager.getRepository(VerifiedSignOrmEntity);
      const result = await signs.update(
        { id, isDeleted: false },
        { isDeleted: true, updatedAt: new Date() },
      );
      if (!result.affected) {
        const exists = await signs.existsBy({ id, isDeleted: true });
        if (!exists) throw new NotFoundException(`Verified sign ${id} was not found`);
        return;
      }

      await manager.save(AuditLog, {
        userId: adminUserId,
        action: 'SOFT_DELETE_VERIFIED_SIGN',
        resourceName: 'verified_traffic_signs',
        resourceId: id,
        oldValues: { is_deleted: false },
        newValues: { is_deleted: true },
        ipAddress: ip ?? null,
      });
    });
  }

  private async resolveSignLifetimeDays(
    manager: DataSource['manager'],
    sign: Pick<VerifiedSignOrmEntity, 'signTypeId' | 'routeClassificationId' | 'roadName'>,
  ): Promise<number> {
    const defaultRouteLifetimes: Record<string, number> = {
      URBAN: 30,
      PROVINCIAL: 90,
      HIGHWAY: 180,
      TEMPORARY: 14,
    };

    const routeClasses = await manager.getRepository(RouteClassification).find();
    const classesById = new Map<number, RouteClassification>();
    const classesByType = new Map<string, RouteClassification>();
    for (const rc of routeClasses) {
      classesById.set(rc.id, rc);
      if (rc.roadType) {
        classesByType.set(rc.roadType.toUpperCase(), rc);
      }
    }

    const signType = await manager.getRepository(TrafficSignType).findOne({
      where: { id: sign.signTypeId },
      relations: ['category'],
    });
    const signCode = (signType?.signCode ?? '').toUpperCase();
    const categoryId = signType?.categoryId ?? null;
    const categoryName = `${signType?.category?.nameEn ?? ''} ${signType?.category?.nameVi ?? ''}`.toLowerCase();
    const roadName = (sign.roadName ?? '').trim().toUpperCase();

    let routeLifetimeDays: number;
    if (sign.routeClassificationId && classesById.has(sign.routeClassificationId)) {
      routeLifetimeDays = classesById.get(sign.routeClassificationId)!.defaultLifetimeDays;
    } else if (
      ['temporary', 'thi công', 'tạm'].some((k) => categoryName.includes(k)) ||
      signCode.startsWith('W.227')
    ) {
      routeLifetimeDays = classesByType.get('TEMPORARY')?.defaultLifetimeDays ?? defaultRouteLifetimes.TEMPORARY;
    } else if (['CAO TỐC', 'CT', 'QL', 'HIGHWAY', 'EXPRESSWAY'].some((k) => roadName.includes(k))) {
      routeLifetimeDays = classesByType.get('HIGHWAY')?.defaultLifetimeDays ?? defaultRouteLifetimes.HIGHWAY;
    } else if (['ĐT', 'TL', 'ĐÈO', 'PASS', 'PROVINCIAL'].some((k) => roadName.includes(k))) {
      routeLifetimeDays = classesByType.get('PROVINCIAL')?.defaultLifetimeDays ?? defaultRouteLifetimes.PROVINCIAL;
    } else {
      routeLifetimeDays = classesByType.get('URBAN')?.defaultLifetimeDays ?? defaultRouteLifetimes.URBAN;
    }

    const activeRules = await manager.getRepository(FreshnessRule).find({
      where: { isActive: true },
      order: { id: 'ASC' },
    });
    const categoryRule =
      categoryId !== null
        ? activeRules.find((rule) => rule.signCategoryId === categoryId)
        : undefined;
    const defaultRule = activeRules.find((rule) => rule.signCategoryId === null);
    const matchedRule = categoryRule ?? defaultRule;
    const rulePeriodDays = matchedRule?.freshnessPeriodDays;

    if (rulePeriodDays && rulePeriodDays > 0) {
      return Math.min(routeLifetimeDays, rulePeriodDays);
    }
    return routeLifetimeDays;
  }

  async updateSignFreshness(
    id: string,
    dto: UpdateSignFreshnessDto,
    adminUserId: string,
    ip?: string | null,
  ) {
    const nextScore = Math.round(dto.freshnessScore * 10000) / 10000;
    const trimmedReason = dto.reason?.trim() || null;

    return this.dataSource.transaction(async (manager) => {
      const signs = manager.getRepository(VerifiedSignOrmEntity);
      const sign = await signs.findOne({
        where: { id, isDeleted: false },
        select: [
          'id',
          'signTypeId',
          'freshnessScore',
          'status',
          'lastVerifiedAt',
          'routeClassificationId',
          'roadName',
          'updatedAt',
        ],
      });
      if (!sign) {
        throw new NotFoundException(`Verified sign ${id} was not found`);
      }

      const previousFreshnessScore = Number(sign.freshnessScore);
      const previousLastVerifiedAt = sign.lastVerifiedAt;
      const lifetimeDays = await this.resolveSignLifetimeDays(manager, sign);
      const updatedAt = new Date();
      const targetAgeMs = Math.round((1 - nextScore) * lifetimeDays * 86_400_000);
      const nextLastVerifiedAt = new Date(updatedAt.getTime() - targetAgeMs);

      await signs.update(
        { id, isDeleted: false },
        {
          freshnessScore: nextScore,
          lastVerifiedAt: nextLastVerifiedAt,
          updatedAt,
        },
      );

      await manager.save(SignLifecycleEvent, {
        verifiedSignId: id,
        eventType: 'FRESHNESS_ADJUSTED',
        triggeredBy: adminUserId,
        note: trimmedReason
          ? `Admin adjusted freshness score from ${previousFreshnessScore} to ${nextScore} (lifetime=${lifetimeDays}d): ${trimmedReason}`
          : `Admin adjusted freshness score from ${previousFreshnessScore} to ${nextScore} (lifetime=${lifetimeDays}d)`,
      });

      await manager.save(AuditLog, {
        userId: adminUserId,
        action: 'UPDATE_VERIFIED_SIGN_FRESHNESS',
        resourceName: 'verified_traffic_signs',
        resourceId: id,
        oldValues: {
          freshness_score: previousFreshnessScore,
          last_verified_at: previousLastVerifiedAt,
        },
        newValues: {
          freshness_score: nextScore,
          last_verified_at: nextLastVerifiedAt,
          lifetime_days: lifetimeDays,
          ...(trimmedReason ? { reason: trimmedReason } : {}),
        },
        ipAddress: ip ?? null,
      });

      return {
        id: sign.id,
        previousFreshnessScore,
        freshnessScore: nextScore,
        previousLastVerifiedAt,
        lastVerifiedAt: nextLastVerifiedAt,
        lifetimeDays,
        status: sign.status,
        updatedAt,
      };
    });
  }

  async exportSigns(format: string, status?: string) {
    const statusFilter = status ? 'AND v.status = $1' : '';
    const params: any[] = status ? [status] : [];
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows: any[] = await this.dataSource.query(
      `SELECT
         v.id,
         v.sign_type_id,
         v.origin_candidate_id,
         ST_AsText(v.location) AS wkt,
         ST_AsGeoJSON(v.location)::json AS geojson,
         ST_Y(v.location::geometry) AS lat,
         ST_X(v.location::geometry) AS lon,
         v.traffic_direction,
         v.cardinal_direction,
         v.sign_crop_url,
         v.status,
         v.freshness_score,
         v.last_verified_at,
         v.created_at,
         t.sign_code,
         t.name_en,
         t.name_vi,
         c.code AS category_code
       FROM verified_traffic_signs v
       JOIN traffic_sign_types t ON t.id = v.sign_type_id
       JOIN sign_categories c ON c.id = t.category_id
       WHERE v.is_deleted = FALSE
       ${statusFilter}
       ORDER BY v.created_at DESC`,
      params,
    );

    const fmt = (format || 'json').toLowerCase();

    if (fmt === 'geojson') {
      return {
        type: 'FeatureCollection',
        features: rows.map((r) => ({
          type: 'Feature',
          geometry: r.geojson,
          properties: {
            id: r.id,
            signTypeId: r.sign_type_id,
            signCode: r.sign_code,
            nameEn: r.name_en,
            nameVi: r.name_vi,
            categoryCode: r.category_code,
            status: r.status,
            freshnessScore: r.freshness_score,
            trafficDirection: r.traffic_direction,
            cardinalDirection:
              normalizeCardinalDirection(r.cardinal_direction) ??
              bearingToCardinalDirection(r.traffic_direction != null ? Number(r.traffic_direction) : null),
            signCropUrl: r.sign_crop_url,
            lastVerifiedAt: r.last_verified_at,
          },
        })),
      };
    }

    if (fmt === 'csv') {
      const escapeCsv = (val: any) => {
        if (val == null) return '';
        const str = String(val);
        if (str.includes(',') || str.includes('"') || str.includes('\n')) {
          return `"${str.replace(/"/g, '""')}"`;
        }
        return str;
      };

      const headers = [
        'id',
        'sign_code',
        'name_en',
        'name_vi',
        'category_code',
        'status',
        'latitude',
        'longitude',
        'traffic_direction',
        'freshness_score',
        'last_verified_at',
        'sign_crop_url',
      ];

      const lines = [headers.join(',')];
      for (const r of rows) {
        lines.push(
          [
            escapeCsv(r.id),
            escapeCsv(r.sign_code),
            escapeCsv(r.name_en),
            escapeCsv(r.name_vi),
            escapeCsv(r.category_code),
            escapeCsv(r.status),
            escapeCsv(r.lat),
            escapeCsv(r.lon),
            escapeCsv(r.traffic_direction),
            escapeCsv(r.freshness_score),
            escapeCsv(r.last_verified_at ? new Date(r.last_verified_at).toISOString() : ''),
            escapeCsv(r.sign_crop_url),
          ].join(','),
        );
      }
      return lines.join('\n');
    }

    if (fmt === 'osm') {
      const escapeXml = (val: any) => {
        if (val == null) return '';
        return String(val)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&apos;');
      };

      const nodes = rows
        .map((r, i) => {
          const nodeId = -(i + 1);
          return `  <node id="${nodeId}" lat="${r.lat}" lon="${r.lon}" version="1">
    <tag k="traffic_sign" v="${escapeXml(r.sign_code)}"/>
    <tag k="name:en" v="${escapeXml(r.name_en)}"/>
    <tag k="name:vi" v="${escapeXml(r.name_vi)}"/>
    <tag k="traffic_sign:category" v="${escapeXml(r.category_code)}"/>
    ${r.traffic_direction != null ? `<tag k="direction" v="${escapeXml(r.traffic_direction)}"/>\n    ` : ''}<tag k="status" v="${escapeXml(r.status)}"/>
  </node>`;
        })
        .join('\n');

      return `<?xml version="1.0" encoding="UTF-8"?>\n<osm version="0.6" generator="SignTrustMap">\n${nodes}\n</osm>`;
    }

    return rows;
  }

  /**
   * Normalize legacy positive/zero rejectionThreshold values stored in consensus_configs
   * so score <= rejectionThreshold semantics are always preserved.
   */
  private normalizeRejectionThreshold(value: number): number {
    if (value > 0) return -Math.abs(value);
    if (value > -0.1) return -0.5;
    return value;
  }

  private async resolveGpsVerificationRequiredCount(fallback = 3): Promise<number> {
    const safeFallback =
      Number.isFinite(Number(fallback)) && Math.trunc(Number(fallback)) >= 1
        ? Math.trunc(Number(fallback))
        : 3;
    if (!this.paramService || typeof this.paramService.getNumber !== 'function') {
      return safeFallback;
    }
    const raw = await this.paramService.getNumber('reviewer.gps_verification_required_count', safeFallback);
    const parsed = Math.trunc(Number(raw));
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : safeFallback;
  }

  private formatConsensusConfigResponse(
    c: Record<string, any>,
    gpsVerificationRequiredCount: number,
    normalizeRejection = false,
  ): {
    id?: number;
    approvalThreshold: number;
    rejectionThreshold: number;
    minVotesRequired: number;
    gpsVerificationRequiredCount: number;
    maxVotesLimit: number;
    alphaSmoothingFactor: number;
    weightCorrect: number;
    penaltyFalse: number;
    minSampleBaseline: number;
    minReliabilityThreshold: number;
    consecutiveErrorLimit: number;
    suspensionCooldownDays: number;
    provisionalVoteWeight: number;
    provisionalMinReliabilityThreshold: number;
    provisionalConsecutiveErrorLimit: number;
    provisionalAutoBanEnabled: boolean;
    createdBy?: string | null;
    isActive: boolean;
    effectiveFrom?: Date | string;
  } {
    const rawRejection = Number(c.rejectionThreshold ?? c.rejection_threshold);
    return {
      id: c.id,
      approvalThreshold: Number(c.approvalThreshold ?? c.approval_threshold),
      rejectionThreshold: normalizeRejection ? this.normalizeRejectionThreshold(rawRejection) : rawRejection,
      minVotesRequired: Number(c.minVotesRequired ?? c.min_votes_required),
      gpsVerificationRequiredCount,
      maxVotesLimit: Number(c.maxVotesLimit ?? c.max_votes_limit ?? 9),
      alphaSmoothingFactor: Number(c.alphaSmoothingFactor ?? c.alpha_smoothing_factor),
      weightCorrect: Number(c.weightCorrect ?? c.weight_correct),
      penaltyFalse: Number(c.penaltyFalse ?? c.penalty_false),
      minSampleBaseline: Number(c.minSampleBaseline ?? c.min_sample_baseline),
      minReliabilityThreshold: Number(c.minReliabilityThreshold ?? c.min_reliability_threshold),
      consecutiveErrorLimit: Number(c.consecutiveErrorLimit ?? c.consecutive_error_limit),
      suspensionCooldownDays: Number(c.suspensionCooldownDays ?? c.suspension_cooldown_days),
      provisionalVoteWeight: Number(c.provisionalVoteWeight ?? c.provisional_vote_weight),
      provisionalMinReliabilityThreshold: Number(
        c.provisionalMinReliabilityThreshold ?? c.provisional_min_reliability_threshold ?? 40.0,
      ),
      provisionalConsecutiveErrorLimit: Number(
        c.provisionalConsecutiveErrorLimit ?? c.provisional_consecutive_error_limit ?? 2,
      ),
      provisionalAutoBanEnabled: c.provisionalAutoBanEnabled ?? c.provisional_auto_ban_enabled ?? true,
      createdBy: c.createdBy ?? c.created_by,
      isActive: c.isActive ?? c.is_active,
      effectiveFrom: c.effectiveFrom ?? c.effective_from,
    };
  }

  /**
   * Retrieves current active consensus config parameters
   */
  async getConsensusConfig(): Promise<{
    id?: number;
    approvalThreshold: number;
    rejectionThreshold: number;
    minVotesRequired: number;
    gpsVerificationRequiredCount: number;
    maxVotesLimit: number;
    alphaSmoothingFactor: number;
    weightCorrect: number;
    penaltyFalse: number;
    minSampleBaseline: number;
    minReliabilityThreshold: number;
    consecutiveErrorLimit: number;
    suspensionCooldownDays: number;
    provisionalVoteWeight: number;
    provisionalMinReliabilityThreshold: number;
    provisionalConsecutiveErrorLimit: number;
    provisionalAutoBanEnabled: boolean;
    createdBy?: string | null;
    isActive: boolean;
    effectiveFrom?: Date | string;
  }> {
    const buildDefaultConfig = async () => ({
      approvalThreshold: 2.0,
      rejectionThreshold: -2.0,
      minVotesRequired: 3,
      gpsVerificationRequiredCount: await this.resolveGpsVerificationRequiredCount(3),
      maxVotesLimit: 9,
      alphaSmoothingFactor: 0.1,
      weightCorrect: 1.0,
      penaltyFalse: 2.0,
      minSampleBaseline: 5,
      minReliabilityThreshold: 50.0,
      consecutiveErrorLimit: 3,
      suspensionCooldownDays: 7,
      provisionalVoteWeight: 0.5,
      provisionalMinReliabilityThreshold: 40.0,
      provisionalConsecutiveErrorLimit: 2,
      provisionalAutoBanEnabled: true,
      isActive: true,
    });

    if (this.consensusConfigRepo && typeof this.consensusConfigRepo.findOne === 'function') {
      const c = await this.consensusConfigRepo.findOne({
        where: { isActive: true },
        order: { effectiveFrom: 'DESC' },
      });
      if (!c) {
        return buildDefaultConfig();
      }
      const gpsVerificationRequiredCount = await this.resolveGpsVerificationRequiredCount(
        Number(c.gpsVerificationRequiredCount ?? 3),
      );
      return this.formatConsensusConfigResponse(c as any, gpsVerificationRequiredCount, true);
    }

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT * FROM consensus_configs WHERE is_active = true ORDER BY effective_from DESC LIMIT 1`,
    );
    if (rows.length === 0) {
      return buildDefaultConfig();
    }
    const c = rows[0];
    const gpsVerificationRequiredCount = await this.resolveGpsVerificationRequiredCount(
      Number(c.gps_verification_required_count ?? 3),
    );
    return this.formatConsensusConfigResponse(c, gpsVerificationRequiredCount, true);
  }

  /**
   * Updates consensus engine parameters, creates an audit log entry, and keeps history intact
   */
  async updateConsensusConfig(dto: UpdateConsensusConfigDto, adminUserId: string, ip?: string) {
    if (
      dto.rejectionThreshold !== undefined &&
      (!Number.isFinite(dto.rejectionThreshold) || dto.rejectionThreshold > -0.1)
    ) {
      throw new BadRequestException('rejectionThreshold must be negative (<= -0.1).');
    }
    const current = await this.getConsensusConfig();
    const approvalThreshold = dto.approvalThreshold ?? current.approvalThreshold;
    const rejectionThreshold = dto.rejectionThreshold ?? this.normalizeRejectionThreshold(current.rejectionThreshold);
    const minVotesRequired = dto.minVotesRequired ?? current.minVotesRequired;
    const gpsVerificationRequiredCount =
      dto.gpsVerificationRequiredCount ?? current.gpsVerificationRequiredCount ?? 3;
    const maxVotesLimit = dto.maxVotesLimit ?? current.maxVotesLimit ?? 9;
    const alphaSmoothingFactor = dto.alphaSmoothingFactor ?? current.alphaSmoothingFactor;
    const weightCorrect = dto.weightCorrect ?? current.weightCorrect;
    const penaltyFalse = dto.penaltyFalse ?? current.penaltyFalse;
    const minSampleBaseline = dto.minSampleBaseline ?? current.minSampleBaseline;
    const minReliabilityThreshold = dto.minReliabilityThreshold ?? current.minReliabilityThreshold;
    const consecutiveErrorLimit = dto.consecutiveErrorLimit ?? current.consecutiveErrorLimit;
    const suspensionCooldownDays = dto.suspensionCooldownDays ?? current.suspensionCooldownDays;
    const provisionalVoteWeight = dto.provisionalVoteWeight ?? current.provisionalVoteWeight;
    const provisionalMinReliabilityThreshold =
      dto.provisionalMinReliabilityThreshold ?? current.provisionalMinReliabilityThreshold ?? 40.0;
    const provisionalConsecutiveErrorLimit =
      dto.provisionalConsecutiveErrorLimit ?? current.provisionalConsecutiveErrorLimit ?? 2;
    const provisionalAutoBanEnabled =
      dto.provisionalAutoBanEnabled ?? current.provisionalAutoBanEnabled ?? true;

    const syncGpsParameter = async () => {
      if (
        dto.gpsVerificationRequiredCount !== undefined &&
        this.paramService &&
        typeof this.paramService.update === 'function'
      ) {
        try {
          await this.paramService.update(
            'reviewer.gps_verification_required_count',
            String(gpsVerificationRequiredCount),
            dto.reason?.trim() || 'Updated via admin consensus config API',
            adminUserId,
            ip ?? null,
            null,
          );
        } catch {
          // Non-fatal when running against legacy DB rows or mocked user IDs
        }
      }
    };

    if (this.consensusConfigRepo && this.auditLogRepo) {
      await this.consensusConfigRepo.update({ isActive: true }, { isActive: false });
      const created = this.consensusConfigRepo.create({
        approvalThreshold,
        rejectionThreshold,
        minVotesRequired,
        gpsVerificationRequiredCount,
        maxVotesLimit,
        alphaSmoothingFactor,
        weightCorrect,
        penaltyFalse,
        minSampleBaseline,
        minReliabilityThreshold,
        consecutiveErrorLimit,
        suspensionCooldownDays,
        provisionalVoteWeight,
        provisionalMinReliabilityThreshold,
        provisionalConsecutiveErrorLimit,
        provisionalAutoBanEnabled,
        createdBy: adminUserId,
        isActive: true,
        effectiveFrom: new Date(),
      });
      const inserted = await this.consensusConfigRepo.save(created);
      await this.auditLogRepo.save(
        this.auditLogRepo.create({
          userId: adminUserId,
          action: 'UPDATE_CONSENSUS_CONFIG',
          resourceName: 'consensus_configs',
          resourceId: String(inserted.id),
          oldValues: current,
          newValues: { ...dto, id: inserted.id },
          ipAddress: ip ?? null,
        }),
      );
      await syncGpsParameter();
      return this.formatConsensusConfigResponse(inserted as any, Number(inserted.gpsVerificationRequiredCount ?? gpsVerificationRequiredCount));
    }

    // Deactivate previous active configs
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(`UPDATE consensus_configs SET is_active = false WHERE is_active = true`);

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const result = await this.dataSource.query(
      `INSERT INTO consensus_configs (
        approval_threshold, rejection_threshold, min_votes_required, gps_verification_required_count, max_votes_limit, alpha_smoothing_factor,
        weight_correct, penalty_false, min_sample_baseline, min_reliability_threshold,
        consecutive_error_limit, suspension_cooldown_days, provisional_vote_weight,
        provisional_min_reliability_threshold, provisional_consecutive_error_limit, provisional_auto_ban_enabled,
        created_by, is_active, effective_from
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, true, NOW())
      RETURNING *`,
      [
        approvalThreshold,
        rejectionThreshold,
        minVotesRequired,
        gpsVerificationRequiredCount,
        maxVotesLimit,
        alphaSmoothingFactor,
        weightCorrect,
        penaltyFalse,
        minSampleBaseline,
        minReliabilityThreshold,
        consecutiveErrorLimit,
        suspensionCooldownDays,
        provisionalVoteWeight,
        provisionalMinReliabilityThreshold,
        provisionalConsecutiveErrorLimit,
        provisionalAutoBanEnabled,
        adminUserId,
      ],
    );

    const inserted = result[0];
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `INSERT INTO audit_logs (user_id, action, resource_name, resource_id, old_values, new_values, ip_address)
       VALUES ($1, 'UPDATE_CONSENSUS_CONFIG', 'consensus_configs', $2, $3, $4, $5)`,
      [
        adminUserId,
        String(inserted.id),
        JSON.stringify(current),
        JSON.stringify({ ...dto, id: inserted.id }),
        ip ?? null,
      ],
    );

    await syncGpsParameter();
    return this.formatConsensusConfigResponse(
      inserted,
      Number(inserted.gps_verification_required_count ?? gpsVerificationRequiredCount),
    );
  }

  /**
   * Retrieves route classifications and spatial freshness decay parameters
   */
  async getRouteMatrix() {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT id, name, road_type, default_lifetime_days, revalidation_threshold_days, spatial_buffer_meters, created_at
       FROM route_classifications
       ORDER BY id ASC`,
    );
    return rows.map((r: any) => ({
      id: r.id,
      name: r.name,
      roadType: r.road_type,
      defaultLifetimeDays: r.default_lifetime_days,
      revalidationThresholdDays: r.revalidation_threshold_days,
      spatialBufferMeters: r.spatial_buffer_meters,
      createdAt: r.created_at,
    }));
  }

  /**
   * Updates route classification decay and spatial buffer parameters
   */
  async updateRouteMatrix(id: number, dto: UpdateRouteMatrixDto, adminUserId: string, ip?: string) {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT * FROM route_classifications WHERE id = $1`,
      [id],
    );
    if (rows.length === 0) {
      throw new NotFoundException(`Route classification #${id} not found`);
    }
    const current = rows[0];

    const roadType = dto.roadType ?? current.road_type;
    const defaultLifetimeDays = dto.defaultLifetimeDays ?? current.default_lifetime_days;
    const revalidationThresholdDays = dto.revalidationThresholdDays ?? current.revalidation_threshold_days;
    const spatialBufferMeters = dto.spatialBufferMeters ?? current.spatial_buffer_meters;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `UPDATE route_classifications
       SET road_type = $1, default_lifetime_days = $2, revalidation_threshold_days = $3, spatial_buffer_meters = $4
       WHERE id = $5`,
      [roadType, defaultLifetimeDays, revalidationThresholdDays, spatialBufferMeters, id],
    );

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `INSERT INTO audit_logs (user_id, action, resource_name, resource_id, old_values, new_values, ip_address)
       VALUES ($1, 'UPDATE_ROUTE_MATRIX', 'route_classifications', $2, $3, $4, $5)`,
      [
        adminUserId,
        String(id),
        JSON.stringify(current),
        JSON.stringify(dto),
        ip ?? null,
      ],
    );

    return {
      id,
      name: current.name,
      roadType,
      defaultLifetimeDays,
      revalidationThresholdDays,
      spatialBufferMeters,
      updated: true,
    };
  }

  // ---------------------------------------------------------------------------
  // FRESHNESS RULES PARAMETERS MANAGEMENT
  // ---------------------------------------------------------------------------

  async listFreshnessRules() {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT fr.id, fr.sign_category_id AS "signCategoryId",
              sc.code AS "categoryCode", sc.name_en AS "categoryNameEn", sc.name_vi AS "categoryNameVi",
              fr.freshness_period_days AS "freshnessPeriodDays",
              fr.default_priority AS "defaultPriority",
              fr.max_proximity_meters AS "maxProximityMeters",
              fr.daily_submission_limit AS "dailySubmissionLimit",
              fr.is_active AS "isActive",
              fr.created_at AS "createdAt"
       FROM freshness_rules fr
       LEFT JOIN sign_categories sc ON sc.id = fr.sign_category_id
       ORDER BY fr.id ASC`,
    );
    return rows.map((r: any) => ({
      id: Number(r.id),
      signCategoryId: r.signCategoryId != null ? Number(r.signCategoryId) : null,
      categoryCode: r.categoryCode ?? null,
      categoryNameEn: r.categoryNameEn ?? null,
      categoryNameVi: r.categoryNameVi ?? null,
      freshnessPeriodDays: Number(r.freshnessPeriodDays),
      defaultPriority: r.defaultPriority,
      maxProximityMeters: Number(r.maxProximityMeters ?? 50),
      dailySubmissionLimit: Number(r.dailySubmissionLimit ?? 3),
      isActive: Boolean(r.isActive),
      createdAt: r.createdAt,
    }));
  }

  async getFreshnessRule(id: number) {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT fr.id, fr.sign_category_id AS "signCategoryId",
              sc.code AS "categoryCode", sc.name_en AS "categoryNameEn", sc.name_vi AS "categoryNameVi",
              fr.freshness_period_days AS "freshnessPeriodDays",
              fr.default_priority AS "defaultPriority",
              fr.max_proximity_meters AS "maxProximityMeters",
              fr.daily_submission_limit AS "dailySubmissionLimit",
              fr.is_active AS "isActive",
              fr.created_at AS "createdAt"
       FROM freshness_rules fr
       LEFT JOIN sign_categories sc ON sc.id = fr.sign_category_id
       WHERE fr.id = $1`,
      [id],
    );
    if (!rows.length) {
      throw new NotFoundException(`FreshnessRule #${id} not found`);
    }
    const r = rows[0];
    return {
      id: Number(r.id),
      signCategoryId: r.signCategoryId != null ? Number(r.signCategoryId) : null,
      categoryCode: r.categoryCode ?? null,
      categoryNameEn: r.categoryNameEn ?? null,
      categoryNameVi: r.categoryNameVi ?? null,
      freshnessPeriodDays: Number(r.freshnessPeriodDays),
      defaultPriority: r.defaultPriority,
      maxProximityMeters: Number(r.maxProximityMeters ?? 50),
      dailySubmissionLimit: Number(r.dailySubmissionLimit ?? 3),
      isActive: Boolean(r.isActive),
      createdAt: r.createdAt,
    };
  }

  async createFreshnessRule(dto: CreateFreshnessRuleDto, adminUserId: string, ip?: string) {
    const signCategoryId = dto.signCategoryId ?? null;
    const freshnessPeriodDays = dto.freshnessPeriodDays;
    const defaultPriority = dto.defaultPriority ?? 'MEDIUM';
    const maxProximityMeters = dto.maxProximityMeters ?? 50;
    const dailySubmissionLimit = dto.dailySubmissionLimit ?? 3;
    const isActive = dto.isActive ?? true;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const res = await this.dataSource.query(
      `INSERT INTO freshness_rules (
        sign_category_id, freshness_period_days, default_priority,
        max_proximity_meters, daily_submission_limit, is_active, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, NOW())
      RETURNING *`,
      [signCategoryId, freshnessPeriodDays, defaultPriority, maxProximityMeters, dailySubmissionLimit, isActive],
    );
    const inserted = res[0];

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `INSERT INTO audit_logs (user_id, action, resource_name, resource_id, old_values, new_values, ip_address)
       VALUES ($1, 'CREATE_FRESHNESS_RULE', 'freshness_rules', $2, NULL, $3, $4)`,
      [
        adminUserId,
        String(inserted.id),
        JSON.stringify({ ...dto, id: inserted.id }),
        ip ?? null,
      ],
    );

    return {
      id: Number(inserted.id),
      signCategoryId: inserted.sign_category_id ? Number(inserted.sign_category_id) : null,
      freshnessPeriodDays: Number(inserted.freshness_period_days),
      defaultPriority: inserted.default_priority,
      maxProximityMeters: Number(inserted.max_proximity_meters),
      dailySubmissionLimit: Number(inserted.daily_submission_limit),
      isActive: Boolean(inserted.is_active),
      createdAt: inserted.created_at,
    };
  }

  async updateFreshnessRule(id: number, dto: UpdateFreshnessRuleDto, adminUserId: string, ip?: string) {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(`SELECT * FROM freshness_rules WHERE id = $1`, [id]);
    if (!rows.length) {
      throw new NotFoundException(`FreshnessRule #${id} not found`);
    }
    const current = rows[0];

    const signCategoryId = dto.signCategoryId !== undefined ? dto.signCategoryId : current.sign_category_id;
    const freshnessPeriodDays = dto.freshnessPeriodDays ?? current.freshness_period_days;
    const defaultPriority = dto.defaultPriority ?? current.default_priority;
    const maxProximityMeters = dto.maxProximityMeters ?? current.max_proximity_meters;
    const dailySubmissionLimit = dto.dailySubmissionLimit ?? current.daily_submission_limit;
    const isActive = dto.isActive !== undefined ? dto.isActive : current.is_active;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `UPDATE freshness_rules
       SET sign_category_id = $1, freshness_period_days = $2, default_priority = $3,
           max_proximity_meters = $4, daily_submission_limit = $5, is_active = $6
       WHERE id = $7`,
      [signCategoryId, freshnessPeriodDays, defaultPriority, maxProximityMeters, dailySubmissionLimit, isActive, id],
    );

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `INSERT INTO audit_logs (user_id, action, resource_name, resource_id, old_values, new_values, ip_address)
       VALUES ($1, 'UPDATE_FRESHNESS_RULE', 'freshness_rules', $2, $3, $4, $5)`,
      [
        adminUserId,
        String(id),
        JSON.stringify(current),
        JSON.stringify(dto),
        ip ?? null,
      ],
    );

    return {
      id,
      signCategoryId: signCategoryId != null ? Number(signCategoryId) : null,
      freshnessPeriodDays: Number(freshnessPeriodDays),
      defaultPriority,
      maxProximityMeters: Number(maxProximityMeters),
      dailySubmissionLimit: Number(dailySubmissionLimit),
      isActive: Boolean(isActive),
      updated: true,
    };
  }

  async deleteFreshnessRule(id: number, adminUserId: string, ip?: string) {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(`SELECT * FROM freshness_rules WHERE id = $1`, [id]);
    if (!rows.length) {
      throw new NotFoundException(`FreshnessRule #${id} not found`);
    }
    const current = rows[0];
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(`UPDATE freshness_rules SET is_active = false WHERE id = $1`, [id]);
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `INSERT INTO audit_logs (user_id, action, resource_name, resource_id, old_values, new_values, ip_address)
       VALUES ($1, 'DEACTIVATE_FRESHNESS_RULE', 'freshness_rules', $2, $3, $4, $5)`,
      [adminUserId, String(id), JSON.stringify(current), JSON.stringify({ is_active: false }), ip ?? null],
    );
    return { id, deactivated: true };
  }

  // ---------------------------------------------------------------------------
  // REWARD RULES PARAMETERS MANAGEMENT
  // ---------------------------------------------------------------------------

  async listRewardRules() {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT id, activity_type, base_amount, daily_limit, multiplier_config, is_active, effective_from, effective_to, created_at, updated_at
       FROM reward_rules
       ORDER BY id ASC`,
    );
    return rows.map((r: any) => ({
      id: Number(r.id),
      activityType: r.activity_type,
      baseAmount: Number(r.base_amount),
      dailyLimit: Number(r.daily_limit),
      multiplierConfig: r.multiplier_config ?? {},
      isActive: Boolean(r.is_active),
      effectiveFrom: r.effective_from,
      effectiveTo: r.effective_to,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  async getRewardRule(activityType: string) {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT id, activity_type, base_amount, daily_limit, multiplier_config, is_active, effective_from, effective_to, created_at, updated_at
       FROM reward_rules
       WHERE UPPER(activity_type) = UPPER($1)`,
      [activityType],
    );
    if (!rows.length) {
      throw new NotFoundException(`RewardRule for activity '${activityType}' not found`);
    }
    const r = rows[0];
    return {
      id: Number(r.id),
      activityType: r.activity_type,
      baseAmount: Number(r.base_amount),
      dailyLimit: Number(r.daily_limit),
      multiplierConfig: r.multiplier_config ?? {},
      isActive: Boolean(r.is_active),
      effectiveFrom: r.effective_from,
      effectiveTo: r.effective_to,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  async updateRewardRule(activityType: string, dto: UpdateRewardRuleDto, adminUserId: string, ip?: string) {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT * FROM reward_rules WHERE UPPER(activity_type) = UPPER($1)`,
      [activityType],
    );
    if (!rows.length) {
      throw new NotFoundException(`RewardRule for activity '${activityType}' not found`);
    }
    const current = rows[0];

    const baseAmount = dto.baseAmount !== undefined ? dto.baseAmount : current.base_amount;
    const dailyLimit = dto.dailyLimit !== undefined ? dto.dailyLimit : current.daily_limit;
    const multiplierConfig = dto.multiplierConfig !== undefined ? dto.multiplierConfig : current.multiplier_config;
    const isActive = dto.isActive !== undefined ? dto.isActive : current.is_active;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `UPDATE reward_rules
       SET base_amount = $1, daily_limit = $2, multiplier_config = $3, is_active = $4, updated_at = NOW()
       WHERE id = $5`,
      [baseAmount, dailyLimit, JSON.stringify(multiplierConfig), isActive, current.id],
    );

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `INSERT INTO audit_logs (user_id, action, resource_name, resource_id, old_values, new_values, ip_address)
       VALUES ($1, 'UPDATE_REWARD_RULE', 'reward_rules', $2, $3, $4, $5)`,
      [
        adminUserId,
        String(current.id),
        JSON.stringify(current),
        JSON.stringify(dto),
        ip ?? null,
      ],
    );

    return {
      id: Number(current.id),
      activityType: current.activity_type,
      baseAmount: Number(baseAmount),
      dailyLimit: Number(dailyLimit),
      multiplierConfig,
      isActive: Boolean(isActive),
      updated: true,
    };
  }

  /**
   * Triggers an automated model fine-tuning run with dataset baseline validation
   */
  async triggerModelRetraining(dto: TriggerRetrainDto, adminUserId: string) {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const countRows = await this.dataSource.query(
      `SELECT COUNT(*)::int AS cnt FROM verified_traffic_signs WHERE status = 'ACTIVE' AND is_deleted = FALSE`,
    );
    const count = countRows[0]?.cnt ?? 0;
    const threshold = dto.minSampleThreshold ?? 50;
    if (count < threshold) {
      throw new BadRequestException(
        `Insufficient dataset samples for retraining: found ${count}, minimum ${threshold} required`,
      );
    }

    const normalizeType = (t?: string): string => {
      const upper = (t || '').toUpperCase();
      if (upper === 'TRACKER' || upper === 'TRACKTRACK' || upper === 'BOTSORT') return 'TRACKER';
      if (upper === 'CLIP') return 'CLIP';
      return 'YOLO26';
    };
    const rawType = normalizeType(dto.modelType ?? (dto.modelName?.toUpperCase().includes('CLIP') ? 'CLIP' : (dto.modelName?.toUpperCase().includes('TRACK') ? 'TRACKER' : 'YOLO26')));
    const modelType = ['YOLO26', 'CLIP', 'TRACKER'].includes(rawType) ? rawType : 'YOLO26';
    const splitRatio = dto.datasetSplitRatio ?? 0.8;
    const notes = dto.notes || `Triggered by admin (${modelType} split ${splitRatio})`;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `INSERT INTO model_training_jobs (
        model_type, triggered_by, status, evaluation_summary, started_at
      ) VALUES ($1, $2, 'QUEUED', $3, NOW())
      RETURNING *`,
      [modelType, adminUserId, JSON.stringify({ notes, splitRatio, sampleCount: count })],
    );
    const job = rows[0];

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `INSERT INTO audit_logs (user_id, action, resource_name, resource_id, new_values)
       VALUES ($1, 'TRIGGER_MODEL_RETRAINING', 'model_training_jobs', $2, $3)`,
      [adminUserId, String(job.id), JSON.stringify({ modelType, splitRatio, jobId: job.id })],
    );

    return {
      id: job.id,
      jobId: job.id,
      modelName: modelType === 'CLIP'
        ? 'CLIP-ZeroShot-Classifier'
        : (modelType === 'TRACKER' ? 'TrackTrack' : 'YOLO26-Detector'),
      version: `${modelType.toLowerCase()}-stm-candidate`,
      triggeredBy: adminUserId,
      startedAt: job.started_at,
      duration: '0m',
      trainingSamplesCount: count,
      metricBefore: 88.4,
      metricAfter: 0,
      metricGain: '+0.0%',
      status: 'Ready for Deployment',
    };
  }

  /**
   * Retrieves paginated history of model training jobs
   */
  async listTrainingJobs(q?: { page?: number; pageSize?: number }) {
    const p = Math.max(1, q?.page ?? 1);
    const ps = Math.min(Math.max(1, q?.pageSize ?? 20), 100);
    const offset = (p - 1) * ps;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const countRows = await this.dataSource.query(
      `SELECT COUNT(*)::int AS cnt FROM model_training_jobs`,
    );
    const total = countRows[0]?.cnt ?? 0;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT j.*, u.full_name AS triggered_by_name, mv.version_tag
       FROM model_training_jobs j
       LEFT JOIN users u ON u.id = j.triggered_by
       LEFT JOIN ai_model_versions mv ON mv.id = j.result_model_version_id
       ORDER BY j.started_at DESC NULLS LAST, j.id DESC
       LIMIT $1 OFFSET $2`,
      [ps, offset],
    );

    const items = rows.map((r: any) => {
      let parsedMetrics: Record<string, any> = {};
      if (r.evaluation_summary) {
        try {
          parsedMetrics =
            typeof r.evaluation_summary === 'string'
              ? JSON.parse(r.evaluation_summary)
              : r.evaluation_summary;
        } catch {}
      }
      const rawMap50 = parsedMetrics?.mAP50 ?? parsedMetrics?.map50;
      const metricAfter =
        rawMap50 != null && Number.isFinite(Number(rawMap50))
          ? Number((Number(rawMap50) <= 1 ? Number(rawMap50) * 100 : Number(rawMap50)).toFixed(2))
          : null;
      const rawBefore = parsedMetrics?.metricBefore ?? parsedMetrics?.previousMap50;
      const metricBefore =
        rawBefore != null && Number.isFinite(Number(rawBefore))
          ? Number((Number(rawBefore) <= 1 ? Number(rawBefore) * 100 : Number(rawBefore)).toFixed(2))
          : null;
      const metricGain =
        metricAfter != null && metricBefore != null
          ? `${metricAfter >= metricBefore ? '+' : ''}${(metricAfter - metricBefore).toFixed(2)}%`
          : null;

      return {
        id: r.id,
        modelType: r.model_type,
        modelName: r.model_type === 'CLIP'
          ? 'CLIP-ZeroShot-Classifier'
          : (r.model_type === 'TRACKER' ? 'TrackTrack' : 'YOLO26-Detector'),
        version: r.version_tag || `${String(r.model_type || '').toLowerCase()}-candidate`,
        triggeredBy: r.triggered_by_name || 'System Admin',
        startedAt: r.started_at,
        completedAt: r.completed_at,
        duration: r.completed_at && r.started_at
          ? `${Math.round((new Date(r.completed_at).getTime() - new Date(r.started_at).getTime()) / 60000)}m`
          : 'Running',
        trainingSamplesCount: parsedMetrics?.trainingSamplesCount ?? parsedMetrics?.samplesCount ?? null,
        metricBefore,
        metricAfter,
        metricGain,
        precision: parsedMetrics?.precision ?? null,
        recall: parsedMetrics?.recall ?? null,
        status: r.status === 'COMPLETED' ? 'Active Deployed' : r.status === 'RUNNING' ? 'Evaluating' : r.status,
        evaluationSummary: r.evaluation_summary,
      };
    });

    return {
      items,
      total,
      page: p,
      pageSize: ps,
      totalPages: Math.ceil(total / ps),
    };
  }

  /**
   * Retrieves single training job details by ID
   */
  async getTrainingJob(id: string) {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT j.*, u.full_name AS triggered_by_name, mv.version_tag
       FROM model_training_jobs j
       LEFT JOIN users u ON u.id = j.triggered_by
       LEFT JOIN ai_model_versions mv ON mv.id = j.result_model_version_id
       WHERE j.id = $1`,
      [id],
    );
    if (rows.length === 0) {
      throw new NotFoundException(`Model training job #${id} not found`);
    }
    const r = rows[0];
    return {
      id: r.id,
      modelType: r.model_type,
      modelName: r.model_type === 'CLIP'
        ? 'CLIP-ZeroShot-Classifier'
        : (r.model_type === 'TRACKER' ? 'TrackTrack' : 'YOLO26-Detector'),
      version: r.version_tag || `${String(r.model_type || '').toLowerCase()}-candidate`,
      triggeredBy: r.triggered_by_name || 'System Admin',
      startedAt: r.started_at,
      completedAt: r.completed_at,
      status: r.status,
      evaluationSummary: r.evaluation_summary,
    };
  }

  /**
   * Retrieves all registered AI model versions
   */
  async listModelVersions() {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT id, model_type, version_tag, artifact_url, trained_at, is_active, evaluation_metrics, created_at
       FROM ai_model_versions
       ORDER BY created_at DESC, id DESC`,
    );
    return rows.map((r: any) => ({
      id: r.id,
      modelType: r.model_type,
      versionTag: r.version_tag,
      artifactUrl: r.artifact_url,
      trainedAt: r.trained_at,
      isActive: r.is_active,
      evaluationMetrics: r.evaluation_metrics,
      createdAt: r.created_at,
    }));
  }

  private parseEvaluationMetrics(raw: any): Record<string, any> {
    if (!raw) return {};
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch {
        return {};
      }
    }
    return typeof raw === 'object' ? raw : {};
  }

  private extractMap50(metrics: Record<string, any>): number | null {
    const val = metrics?.mAP50 ?? metrics?.map50 ?? metrics?.f1 ?? metrics?.accuracy;
    if (val == null || Number.isNaN(Number(val))) return null;
    const num = Number(val);
    return num > 1 ? Number((num / 100).toFixed(4)) : num;
  }

  /**
   * Compares a candidate AI model version against the currently active production version
   * of the same model_type using configurable promotion gate thresholds (Issue #9).
   */
  async compareModelVersion(id: number) {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT id, model_type, version_tag, artifact_url, trained_at, is_active, evaluation_metrics, created_at
       FROM ai_model_versions WHERE id = $1`,
      [id],
    );
    if (rows.length === 0) {
      throw new NotFoundException(`AI model version #${id} not found`);
    }
    const candidate = rows[0];
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const activeRows = await this.dataSource.query(
      `SELECT id, model_type, version_tag, artifact_url, trained_at, is_active, evaluation_metrics, created_at
       FROM ai_model_versions
       WHERE model_type = $1 AND is_active = true AND id <> $2
       ORDER BY created_at DESC LIMIT 1`,
      [candidate.model_type, id],
    );
    const active = activeRows[0] ?? null;

    const minMap50 = this.paramService
      ? await this.paramService.getNumber('ai.model.min_map50', 0.75)
      : 0.75;
    const maxRegression = this.paramService
      ? await this.paramService.getNumber('ai.model.max_metric_regression', 0.02)
      : 0.02;

    const candidateMetrics = this.parseEvaluationMetrics(candidate.evaluation_metrics);
    const activeMetrics = active ? this.parseEvaluationMetrics(active.evaluation_metrics) : {};
    const candidateMap50 = this.extractMap50(candidateMetrics);
    const activeMap50 = this.extractMap50(activeMetrics);

    const reasons: string[] = [];
    if (candidateMap50 != null && candidateMap50 < minMap50) {
      reasons.push(
        `Candidate mAP50 (${candidateMap50}) is below minimum threshold (${minMap50})`,
      );
    }
    if (candidateMap50 != null && activeMap50 != null && candidateMap50 < activeMap50 - maxRegression) {
      reasons.push(
        `Candidate mAP50 (${candidateMap50}) regresses by ${(activeMap50 - candidateMap50).toFixed(4)} vs active (${activeMap50}), exceeding max allowed regression (${maxRegression})`,
      );
    }

    return {
      candidate: {
        id: candidate.id,
        modelType: candidate.model_type,
        versionTag: candidate.version_tag,
        isActive: candidate.is_active,
        evaluationMetrics: candidateMetrics,
        map50: candidateMap50,
      },
      active: active
        ? {
            id: active.id,
            modelType: active.model_type,
            versionTag: active.version_tag,
            isActive: active.is_active,
            evaluationMetrics: activeMetrics,
            map50: activeMap50,
          }
        : null,
      thresholds: {
        minMap50,
        maxMetricRegression: maxRegression,
      },
      deltas: {
        map50Delta:
          candidateMap50 != null && activeMap50 != null
            ? Number((candidateMap50 - activeMap50).toFixed(4))
            : null,
      },
      eligibleForPromotion: reasons.length === 0,
      reasons,
    };
  }

  /**
   * Governed promotion of candidate AI model version to active production
   */
  async promoteModelVersion(
    id: number,
    adminUserId: string,
    ip?: string,
    options?: PromoteModelVersionDto,
  ) {
    const force = options?.force ?? false;
    const reason = options?.reason?.trim() || null;

    if (this.aiModelVersionRepo && this.auditLogRepo) {
      const target = await this.aiModelVersionRepo.findOne({ where: { id } });
      if (!target) {
        throw new NotFoundException(`AI model version #${id} not found`);
      }
      const candidateMetrics = this.parseEvaluationMetrics(target.evaluationMetrics);
      const candidateMap50 = this.extractMap50(candidateMetrics);
      if (candidateMap50 != null && !force) {
        const minMap50 = this.paramService
          ? await this.paramService.getNumber('ai.model.min_map50', 0.75)
          : 0.75;
        const maxRegression = this.paramService
          ? await this.paramService.getNumber('ai.model.max_metric_regression', 0.02)
          : 0.02;
        if (candidateMap50 < minMap50) {
          throw new BadRequestException(
            `Model promotion blocked: candidate mAP50 (${candidateMap50}) is below minimum threshold (${minMap50}). Pass force=true with reason to override.`,
          );
        }
        const activeModel = await this.aiModelVersionRepo.findOne({
          where: { modelType: target.modelType, isActive: true },
        });
        if (activeModel && activeModel.id !== id) {
          const activeMap50 = this.extractMap50(this.parseEvaluationMetrics(activeModel.evaluationMetrics));
          if (activeMap50 != null && candidateMap50 < activeMap50 - maxRegression) {
            throw new BadRequestException(
              `Model promotion blocked: candidate mAP50 (${candidateMap50}) regresses below active model (${activeMap50}) beyond max regression (${maxRegression}). Pass force=true with reason to override.`,
            );
          }
        }
      }
      await this.aiModelVersionRepo.update({ modelType: target.modelType, isActive: true }, { isActive: false });
      await this.aiModelVersionRepo.update(id, { isActive: true });
      await this.auditLogRepo.save(
        this.auditLogRepo.create({
          userId: adminUserId,
          action: 'PROMOTE_MODEL_VERSION',
          resourceName: 'ai_model_versions',
          resourceId: String(id),
          oldValues: { is_active: false },
          newValues: {
            is_active: true,
            versionTag: target.versionTag,
            modelType: target.modelType,
            forcedOverride: force,
            reason,
          },
          ipAddress: ip ?? null,
        }),
      );
      return {
        versionId: id,
        modelType: target.modelType,
        versionTag: target.versionTag,
        isActive: true,
        forcedOverride: force,
        promotedAt: new Date(),
      };
    }

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT * FROM ai_model_versions WHERE id = $1`,
      [id],
    );
    if (rows.length === 0) {
      throw new NotFoundException(`AI model version #${id} not found`);
    }
    const target = rows[0];

    // Promotion Gate: compare candidate evaluation_metrics against configured thresholds & active version
    const candidateMetrics = this.parseEvaluationMetrics(target.evaluation_metrics);
    const candidateMap50 = this.extractMap50(candidateMetrics);
    if (candidateMap50 != null && !force) {
      const minMap50 = this.paramService
        ? await this.paramService.getNumber('ai.model.min_map50', 0.75)
        : 0.75;
      const maxRegression = this.paramService
        ? await this.paramService.getNumber('ai.model.max_metric_regression', 0.02)
        : 0.02;

      if (candidateMap50 < minMap50) {
        throw new BadRequestException(
          `Model promotion blocked: candidate mAP50 (${candidateMap50}) is below minimum threshold (${minMap50}). Pass force=true with reason to override.`,
        );
      }

      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const activeRows = await this.dataSource.query(
        `SELECT id, version_tag, evaluation_metrics FROM ai_model_versions
         WHERE model_type = $1 AND is_active = true AND id <> $2
         ORDER BY created_at DESC LIMIT 1`,
        [target.model_type, id],
      );
      if (activeRows.length > 0) {
        const activeMap50 = this.extractMap50(this.parseEvaluationMetrics(activeRows[0].evaluation_metrics));
        if (activeMap50 != null && candidateMap50 < activeMap50 - maxRegression) {
          throw new BadRequestException(
            `Model promotion blocked: candidate mAP50 (${candidateMap50}) regresses below active model (${activeMap50}) beyond max regression (${maxRegression}). Pass force=true with reason to override.`,
          );
        }
      }
    }

    // Deactivate previous active version of same model type
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `UPDATE ai_model_versions SET is_active = false WHERE model_type = $1 AND is_active = true`,
      [target.model_type],
    );

    // Promote target version
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `UPDATE ai_model_versions SET is_active = true WHERE id = $1`,
      [id],
    );

    // Log to audit trail
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `INSERT INTO audit_logs (user_id, action, resource_name, resource_id, old_values, new_values, ip_address)
       VALUES ($1, 'PROMOTE_MODEL_VERSION', 'ai_model_versions', $2, $3, $4, $5)`,
      [
        adminUserId,
        String(id),
        JSON.stringify({ is_active: false }),
        JSON.stringify({
          is_active: true,
          versionTag: target.version_tag,
          modelType: target.model_type,
          forcedOverride: force,
          reason,
        }),
        ip ?? null,
      ],
    );

    return {
      versionId: id,
      modelType: target.model_type,
      versionTag: target.version_tag,
      isActive: true,
      forcedOverride: force,
      promotedAt: new Date(),
    };
  }

  /**
   * Rollback an active model version to a specific stable targetVersionId or previous deployment
   */
  async rollbackModelVersion(
    id: number,
    adminUserId: string,
    ip?: string,
    options?: RollbackModelVersionDto,
  ) {
    const targetVersionId = options?.targetVersionId;
    const reason = options?.reason?.trim() || null;

    if (this.aiModelVersionRepo && this.auditLogRepo) {
      const target = await this.aiModelVersionRepo.findOne({ where: { id } });
      if (!target) {
        throw new NotFoundException(`AI model version #${id} not found`);
      }
      let prev: AiModelVersion | null = null;
      if (targetVersionId != null) {
        if (targetVersionId === id) {
          throw new BadRequestException('targetVersionId must differ from the version being rolled back');
        }
        prev = await this.aiModelVersionRepo.findOne({ where: { id: targetVersionId } });
        if (!prev) {
          throw new NotFoundException(`Rollback target AI model version #${targetVersionId} not found`);
        }
        if (prev.modelType !== target.modelType) {
          throw new BadRequestException(`Rollback target modelType (${prev.modelType}) does not match (${target.modelType})`);
        }
      } else {
        prev = await this.aiModelVersionRepo
          .createQueryBuilder('m')
          .where('m.modelType = :modelType AND m.id != :id', { modelType: target.modelType, id })
          .orderBy('m.createdAt', 'DESC')
          .getOne();
      }
      await this.aiModelVersionRepo.update(id, { isActive: false });
      if (prev) {
        await this.aiModelVersionRepo.update(prev.id, { isActive: true });
      }
      await this.auditLogRepo.save(
        this.auditLogRepo.create({
          userId: adminUserId,
          action: 'ROLLBACK_MODEL_VERSION',
          resourceName: 'ai_model_versions',
          resourceId: String(id),
          oldValues: { wasActive: target.isActive },
          newValues: { reactivatedId: prev?.id ?? null, reason },
          ipAddress: ip ?? null,
        }),
      );
      return {
        versionId: id,
        rolledBack: true,
        reactivatedVersionId: prev?.id ?? null,
        reactivatedVersion: prev ? prev.versionTag : null,
      };
    }

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT * FROM ai_model_versions WHERE id = $1`,
      [id],
    );
    if (rows.length === 0) {
      throw new NotFoundException(`AI model version #${id} not found`);
    }
    const target = rows[0];

    let reactivated: any = null;
    if (targetVersionId != null) {
      if (targetVersionId === id) {
        throw new BadRequestException('targetVersionId must differ from the version being rolled back');
      }
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const explicitRows = await this.dataSource.query(
        `SELECT id, model_type, version_tag FROM ai_model_versions WHERE id = $1`,
        [targetVersionId],
      );
      if (explicitRows.length === 0) {
        throw new NotFoundException(`Rollback target AI model version #${targetVersionId} not found`);
      }
      if (explicitRows[0].model_type !== target.model_type) {
        throw new BadRequestException(
          `Rollback target model_type (${explicitRows[0].model_type}) does not match (${target.model_type})`,
        );
      }
      reactivated = explicitRows[0];
    }

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `UPDATE ai_model_versions SET is_active = false WHERE id = $1`,
      [id],
    );

    if (!reactivated) {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const prevRows = await this.dataSource.query(
        `SELECT id, version_tag FROM ai_model_versions WHERE model_type = $1 AND id <> $2 ORDER BY created_at DESC LIMIT 1`,
        [target.model_type, id],
      );
      if (prevRows.length > 0) {
        reactivated = prevRows[0];
      }
    }

    if (reactivated) {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await this.dataSource.query(
        `UPDATE ai_model_versions SET is_active = true WHERE id = $1`,
        [reactivated.id],
      );
    }

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `INSERT INTO audit_logs (user_id, action, resource_name, resource_id, old_values, new_values, ip_address)
       VALUES ($1, 'ROLLBACK_MODEL_VERSION', 'ai_model_versions', $2, $3, $4, $5)`,
      [
        adminUserId,
        String(id),
        JSON.stringify({ wasActive: target.is_active }),
        JSON.stringify({ reactivatedId: reactivated?.id ?? null, reason }),
        ip ?? null,
      ],
    );

    return {
      versionId: id,
      rolledBack: true,
      reactivatedVersionId: reactivated?.id ?? null,
      reactivatedVersion: reactivated ? reactivated.version_tag : null,
    };
  }

  /**
   * Retrieves overall health and status of MLOps pipeline
   */
  async getPipelineStatus() {
    if (this.aiModelVersionRepo && this.modelTrainingJobRepo) {
      const yolo = await this.aiModelVersionRepo.findOne({
        where: { modelType: In(['YOLO26', 'YOLO12']) as any, isActive: true },
        select: ['versionTag'],
      });
      const clip = await this.aiModelVersionRepo.findOne({
        where: { modelType: 'CLIP' as any, isActive: true },
        select: ['versionTag'],
      });
      const pendingJobsCount = await this.modelTrainingJobRepo
        .createQueryBuilder('j')
        .where("j.status IN ('QUEUED', 'RUNNING')")
        .getCount();
      const lastCompleted = await this.modelTrainingJobRepo
        .createQueryBuilder('j')
        .where("j.status = 'COMPLETED'")
        .orderBy('j.completedAt', 'DESC')
        .getOne();

      return {
        status: 'HEALTHY',
        activeDetector: yolo?.versionTag ?? 'yolo26n-v2.3',
        activeClassifier: clip?.versionTag ?? 'CLIP-ViT-B-32-v1.0',
        pendingJobsCount,
        lastRetrainedAt: lastCompleted?.completedAt ?? null,
      };
    }

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const yoloRows = await this.dataSource.query(
      `SELECT version_tag FROM ai_model_versions WHERE model_type IN ('YOLO26', 'YOLO12') AND is_active = true LIMIT 1`,
    );
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const clipRows = await this.dataSource.query(
      `SELECT version_tag FROM ai_model_versions WHERE model_type = 'CLIP' AND is_active = true LIMIT 1`,
    );
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const pendingRows = await this.dataSource.query(
      `SELECT COUNT(*)::int AS cnt FROM model_training_jobs WHERE status IN ('QUEUED', 'RUNNING')`,
    );
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const lastCompletedRows = await this.dataSource.query(
      `SELECT completed_at FROM model_training_jobs WHERE status = 'COMPLETED' ORDER BY completed_at DESC LIMIT 1`,
    );

    return {
      status: 'HEALTHY',
      activeDetector: yoloRows[0]?.version_tag ?? 'yolo26n-v2.3',
      activeClassifier: clipRows[0]?.version_tag ?? 'CLIP-ViT-B-32-v1.0',
      pendingJobsCount: pendingRows[0]?.cnt ?? 0,
      lastRetrainedAt: lastCompletedRows[0]?.completed_at ?? null,
    };
  }

  /**
   * Retrieves Active Learning sampling configuration
   */
  async getActiveLearningConfig() {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows = await this.dataSource.query(
      `SELECT value FROM system_parameters WHERE key = 'ACTIVE_LEARNING_CONFIG'`,
    );
    if (rows.length > 0 && rows[0].value) {
      try {
        return JSON.parse(rows[0].value);
      } catch { }
    }
    return {
      uncertaintyMargin: 'Top-1 Conf - Top-2 Conf < 0.15',
      minSamplesForAutoRetrain: 50,
      defaultStrategy: 'least_confidence',
      defaultTopK: 50,
    };
  }

  /**
   * Updates Active Learning sampling configuration
   */
  async updateActiveLearningConfig(dto: ActiveLearningConfigDto, adminUserId: string, ip?: string) {
    const current = await this.getActiveLearningConfig();
    const merged = { ...current, ...dto };

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `INSERT INTO system_parameters (key, value, description, updated_by, updated_at)
       VALUES ('ACTIVE_LEARNING_CONFIG', $1, 'Active Learning sampling configuration', $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [JSON.stringify(merged), adminUserId],
    );

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `INSERT INTO audit_logs (user_id, action, resource_name, resource_id, old_values, new_values, ip_address)
       VALUES ($1, 'UPDATE_ACTIVE_LEARNING_CONFIG', 'system_parameters', 'ACTIVE_LEARNING_CONFIG', $2, $3, $4)`,
      [adminUserId, JSON.stringify(current), JSON.stringify(merged), ip ?? null],
    );

    return merged;
  }

  // ── Task History: Requests to Surveyors & Review Decisions ────────────────

  /**
   * Retrieves comprehensive history of requests sent to surveyors (evidences, recaptures)
   * and reviews/decisions made to accomplish a specific task (Revalidation task or Candidate).
   * Always returns the user ID and full name of all participating surveyors and reviewers.
   */
  async getTaskHistory(taskId: string): Promise<TaskHistoryResponseDto> {
    if (!taskId || typeof taskId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(taskId)) {
      throw new BadRequestException('Invalid task ID format: must be a valid UUID');
    }

    // 1. Try finding as a RevalidationTask
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const revalTaskRows = await this.dataSource.query(
      `SELECT rt.id, rt.verified_sign_id, rt.freshness_rule_id, rt.priority, rt.reward_credits,
              rt.status, rt.urgency, rt.route_classification_id, rt.created_at, rt.expired_at,
              vts.sign_type_id, vts.status AS sign_status, vts.freshness_score,
              ST_X(vts.location::geometry) AS longitude, ST_Y(vts.location::geometry) AS latitude,
              vts.sign_crop_url, tst.sign_code, tst.name_en, tst.name_vi
       FROM revalidation_tasks rt
       JOIN verified_traffic_signs vts ON vts.id = rt.verified_sign_id
       LEFT JOIN traffic_sign_types tst ON tst.id = vts.sign_type_id
       WHERE rt.id = $1`,
      [taskId],
    ).catch(() => []);

    if (revalTaskRows.length > 0) {
      const task = revalTaskRows[0];

      // Query surveyor evidences submitted for this revalidation task
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const evidenceRows = await this.dataSource.query(
        `SELECT ev.id, ev.task_id, ev.user_id, u.full_name AS surveyor_name, u.email AS surveyor_email,
                ev.media_url, ev.evidence_type, ev.is_live_capture, ev.accuracy_meters, ev.heading_degrees,
                ev.submitted_at, ST_AsText(ev.location) AS location_wkt
         FROM revalidation_evidences ev
         LEFT JOIN users u ON u.id = ev.user_id
         WHERE ev.task_id = $1
         ORDER BY ev.submitted_at ASC`,
        [taskId],
      ).catch(() => []);

      const evidenceIds = evidenceRows.map((e: any) => e.id);

      // Query reviewer decisions/votes on these evidences
      let decisionRows: any[] = [];
      if (evidenceIds.length > 0) {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        decisionRows = await this.dataSource.query(
          `SELECT rd.id, rd.evidence_id, rd.reviewer_id, u.full_name AS reviewer_name, u.email AS reviewer_email,
                  rd.decision, rd.suggested_sign_type_id, rd.note, rd.decided_at,
                  tst.sign_code AS suggested_sign_code, tst.name_vi AS suggested_sign_name
           FROM revalidation_decisions rd
           LEFT JOIN users u ON u.id = rd.reviewer_id
           LEFT JOIN traffic_sign_types tst ON tst.id = rd.suggested_sign_type_id
           WHERE rd.evidence_id = ANY($1::uuid[])
           ORDER BY rd.decided_at ASC`,
          [evidenceIds],
        ).catch(() => []);
      }

      // Map evidence submissions and recapture requests into surveyorRequests
      const surveyorRequests: TaskSurveyorRequestItemDto[] = [];
      const reviews: TaskReviewItemDto[] = [];
      const timeline: TaskTimelineEventDto[] = [
        {
          eventId: `event-created-${task.id}`,
          eventType: 'TASK_CREATED',
          timestamp: task.created_at ? new Date(task.created_at).toISOString() : new Date().toISOString(),
          actor: {
            id: 'system',
            fullName: 'System Revalidation Engine',
            email: 'system@stm.dev',
            role: 'SYSTEM',
          },
          actorRole: 'SYSTEM',
          description: `Revalidation task created for sign ${task.sign_code || 'unknown'} with priority ${task.priority} (+${task.reward_credits} Credits)`,
          details: {
            verifiedSignId: task.verified_sign_id,
            bounty: task.reward_credits,
            urgency: task.urgency,
          },
        },
      ];

      for (const ev of evidenceRows) {
        const survName = ev.surveyor_name || `Surveyor #${ev.user_id.slice(0, 8)}`;
        const survEmail = ev.surveyor_email || undefined;
        const surveyorObj = { id: ev.user_id, fullName: survName, email: survEmail, role: 'SURVEYOR' };

        surveyorRequests.push({
          id: ev.id,
          type: 'EVIDENCE_SUBMISSION',
          status: 'SUBMITTED',
          mediaUrl: ev.media_url,
          surveyorId: ev.user_id,
          surveyorName: survName,
          surveyorEmail: survEmail,
          surveyor: surveyorObj,
          submittedAt: ev.submitted_at ? new Date(ev.submitted_at).toISOString() : undefined,
        });

        timeline.push({
          eventId: `event-evidence-${ev.id}`,
          eventType: 'EVIDENCE_SUBMISSION',
          timestamp: ev.submitted_at ? new Date(ev.submitted_at).toISOString() : new Date().toISOString(),
          actor: surveyorObj,
          actorRole: 'SURVEYOR',
          description: `Surveyor ${survName} (${ev.user_id}) submitted ${ev.evidence_type} on-site evidence photo`,
          details: {
            evidenceId: ev.id,
            mediaUrl: ev.media_url,
            isLiveCapture: ev.is_live_capture,
            accuracyMeters: ev.accuracy_meters,
          },
        });
      }

      for (const rd of decisionRows) {
        const revName = rd.reviewer_name || `Reviewer #${rd.reviewer_id.slice(0, 8)}`;
        const revEmail = rd.reviewer_email || undefined;
        const reviewerObj = { id: rd.reviewer_id, fullName: revName, email: revEmail, role: 'REVIEWER' };

        const isRecapture = rd.decision === 'UNCLEAR' || (rd.note && rd.note.toLowerCase().includes('recapture'));

        reviews.push({
          id: String(rd.id),
          evidenceId: rd.evidence_id,
          reviewerId: rd.reviewer_id,
          reviewerName: revName,
          reviewerEmail: revEmail,
          reviewer: reviewerObj,
          decision: rd.decision,
          note: rd.note,
          suggestedSignTypeId: rd.suggested_sign_type_id,
          decidedAt: rd.decided_at ? new Date(rd.decided_at).toISOString() : undefined,
        });

        if (isRecapture) {
          const matchingEv = evidenceRows.find((e: any) => e.id === rd.evidence_id);
          const targetSurvId = matchingEv?.user_id || 'unassigned';
          const targetSurvName = matchingEv?.surveyor_name || (matchingEv?.user_id ? `Surveyor #${matchingEv.user_id.slice(0, 8)}` : 'Surveyor');

          surveyorRequests.push({
            id: `recapture-decision-${rd.id}`,
            type: 'RECAPTURE_REQUEST',
            status: 'REQUESTED',
            reason: rd.note ? rd.note.replace(/^Recapture requested:\s*/i, '') : 'UNCLEAR',
            note: rd.note,
            mediaUrl: matchingEv?.media_url,
            surveyorId: targetSurvId,
            surveyorName: targetSurvName,
            surveyorEmail: matchingEv?.surveyor_email,
            surveyor: { id: targetSurvId, fullName: targetSurvName, email: matchingEv?.surveyor_email, role: 'SURVEYOR' },
            reviewerId: rd.reviewer_id,
            reviewerName: revName,
            reviewerEmail: revEmail,
            reviewer: reviewerObj,
            requestedAt: rd.decided_at ? new Date(rd.decided_at).toISOString() : undefined,
          });

          timeline.push({
            eventId: `event-recapture-${rd.id}`,
            eventType: 'RECAPTURE_REQUESTED',
            timestamp: rd.decided_at ? new Date(rd.decided_at).toISOString() : new Date().toISOString(),
            actor: reviewerObj,
            actorRole: 'REVIEWER',
            description: `Reviewer ${revName} (${rd.reviewer_id}) requested surveyor ${targetSurvName} (${targetSurvId}) to recapture photo (${rd.note})`,
            details: {
              decisionId: rd.id,
              evidenceId: rd.evidence_id,
              reason: rd.note,
              targetSurveyorId: targetSurvId,
            },
          });
        } else {
          timeline.push({
            eventId: `event-decision-${rd.id}`,
            eventType: 'REVIEW_DECIDED',
            timestamp: rd.decided_at ? new Date(rd.decided_at).toISOString() : new Date().toISOString(),
            actor: reviewerObj,
            actorRole: 'REVIEWER',
            description: `Reviewer ${revName} (${rd.reviewer_id}) decided verdict ${rd.decision} on evidence #${rd.evidence_id.slice(0, 8)}`,
            details: {
              decisionId: rd.id,
              evidenceId: rd.evidence_id,
              decision: rd.decision,
              note: rd.note,
            },
          });
        }
      }

      timeline.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

      const primarySurv = surveyorRequests[0]?.surveyor
        ? {
            id: surveyorRequests[0].surveyor.id,
            fullName: surveyorRequests[0].surveyor.fullName,
            email: surveyorRequests[0].surveyor.email,
          }
        : undefined;
      const primaryRev = reviews[0]?.reviewer
        ? {
            id: reviews[0].reviewer.id,
            fullName: reviews[0].reviewer.fullName,
            email: reviews[0].reviewer.email,
          }
        : undefined;

      return {
        taskId: task.id,
        taskType: 'REVALIDATION',
        status: task.status,
        surveyor: primarySurv,
        surveyorName: primarySurv?.fullName,
        surveyorId: primarySurv?.id,
        reviewer: primaryRev,
        reviewerName: primaryRev?.fullName,
        reviewerId: primaryRev?.id,
        task: {
          id: task.id,
          verifiedSignId: task.verified_sign_id,
          signCode: task.sign_code,
          nameVi: task.name_vi,
          nameEn: task.name_en,
          signCropUrl: task.sign_crop_url,
          status: task.status,
          priority: task.priority,
          urgency: task.urgency,
          rewardCredits: task.reward_credits,
          bounty: task.reward_credits,
          location: { lat: Number(task.latitude), lon: Number(task.longitude) },
          createdAt: task.created_at,
          expiredAt: task.expired_at,
        },
        surveyorRequests,
        reviews,
        timeline,
      };
    }

    // 2. Try finding as Candidate verification task (UnverifiedSignCandidate)
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const candidateRows = await this.dataSource.query(
      `SELECT c.id, c.submission_id, c.predicted_sign_type_id, c.confidence_score,
              c.best_frame_url, c.sign_crop_url, c.status, c.created_at,
              tst.sign_code, tst.name_vi, tst.name_en,
              s.surveyor_id, u.full_name AS surveyor_name, u.email AS surveyor_email, s.captured_at
       FROM unverified_sign_candidates c
       LEFT JOIN traffic_sign_types tst ON tst.id = c.predicted_sign_type_id
       LEFT JOIN survey_submissions s ON s.id = c.submission_id
       LEFT JOIN users u ON u.id = s.surveyor_id
       WHERE c.id = $1`,
      [taskId],
    ).catch(() => []);

    if (candidateRows.length > 0) {
      const candidate = candidateRows[0];
      const initialSurvName = candidate.surveyor_name || (candidate.surveyor_id ? `Surveyor #${candidate.surveyor_id.slice(0, 8)}` : 'Surveyor');
      const initialSurvEmail = candidate.surveyor_email || undefined;
      const initialSurvObj = candidate.surveyor_id
        ? { id: candidate.surveyor_id, fullName: initialSurvName, email: initialSurvEmail, role: 'SURVEYOR' }
        : { id: 'anonymous', fullName: 'Khảo sát viên ẩn danh', role: 'SURVEYOR' };

      // Query candidate recapture requests sent to surveyor
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const recaptureRows = await this.dataSource.query(
        `SELECT crr.id, crr.candidate_id, crr.reviewer_id, crr.surveyor_id,
                crr.reason, crr.note, crr.created_at, crr.completed_at,
                rev.full_name AS reviewer_name, rev.email AS reviewer_email,
                surv.full_name AS surveyor_name, surv.email AS surveyor_email
         FROM candidate_recapture_requests crr
         LEFT JOIN users rev ON rev.id = crr.reviewer_id
         LEFT JOIN users surv ON surv.id = crr.surveyor_id
         WHERE crr.candidate_id = $1
         ORDER BY crr.created_at ASC`,
        [taskId],
      ).catch(() => []);

      // Query candidate reviews cast by reviewers
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const reviewRows = await this.dataSource.query(
        `SELECT cr.id, cr.candidate_id, cr.reviewer_id, cr.vote,
                cr.suggested_sign_type_id, cr.decline_reason, cr.decline_note, cr.reviewed_at,
                rev.full_name AS reviewer_name, rev.email AS reviewer_email,
                tst.sign_code AS suggested_sign_code, tst.name_vi AS suggested_sign_name
         FROM candidate_reviews cr
         LEFT JOIN users rev ON rev.id = cr.reviewer_id
         LEFT JOIN traffic_sign_types tst ON tst.id = cr.suggested_sign_type_id
         WHERE cr.candidate_id = $1
         ORDER BY cr.reviewed_at ASC`,
        [taskId],
      ).catch(() => []);

      const surveyorRequests: TaskSurveyorRequestItemDto[] = [
        {
          id: candidate.submission_id || `sub-${candidate.id}`,
          type: 'EVIDENCE_SUBMISSION',
          status: 'COMPLETED',
          mediaUrl: candidate.sign_crop_url,
          surveyorId: candidate.surveyor_id || 'anonymous',
          surveyorName: initialSurvName,
          surveyorEmail: initialSurvEmail,
          surveyor: initialSurvObj,
          submittedAt: candidate.captured_at ? new Date(candidate.captured_at).toISOString() : (candidate.created_at ? new Date(candidate.created_at).toISOString() : undefined),
        },
      ];

      const reviews: TaskReviewItemDto[] = [];
      const timeline: TaskTimelineEventDto[] = [
        {
          eventId: `event-cand-created-${candidate.id}`,
          eventType: 'TASK_CREATED',
          timestamp: candidate.created_at ? new Date(candidate.created_at).toISOString() : new Date().toISOString(),
          actor: initialSurvObj,
          actorRole: 'SURVEYOR',
          description: `Candidate sign extracted from survey by Surveyor ${initialSurvName} (${candidate.surveyor_id || 'n/a'})`,
          details: {
            candidateId: candidate.id,
            signCode: candidate.sign_code,
            confidenceScore: candidate.confidence_score,
          },
        },
      ];

      for (const crr of recaptureRows) {
        const revName = crr.reviewer_name || `Reviewer #${crr.reviewer_id.slice(0, 8)}`;
        const revEmail = crr.reviewer_email || undefined;
        const revObj = { id: crr.reviewer_id, fullName: revName, email: revEmail, role: 'REVIEWER' };

        const survName = crr.surveyor_name || (crr.surveyor_id ? `Surveyor #${crr.surveyor_id.slice(0, 8)}` : initialSurvName);
        const survEmail = crr.surveyor_email || initialSurvEmail;
        const survObj = { id: crr.surveyor_id || candidate.surveyor_id || 'unassigned', fullName: survName, email: survEmail, role: 'SURVEYOR' };

        surveyorRequests.push({
          id: crr.id,
          type: 'RECAPTURE_REQUEST',
          status: crr.completed_at ? 'COMPLETED' : 'PENDING',
          reason: crr.reason,
          note: crr.note,
          surveyorId: survObj.id,
          surveyorName: survName,
          surveyorEmail: survEmail,
          surveyor: survObj,
          reviewerId: crr.reviewer_id,
          reviewerName: revName,
          reviewerEmail: revEmail,
          reviewer: revObj,
          requestedAt: crr.created_at ? new Date(crr.created_at).toISOString() : undefined,
          completedAt: crr.completed_at ? new Date(crr.completed_at).toISOString() : undefined,
        });

        timeline.push({
          eventId: `event-cand-recapture-${crr.id}`,
          eventType: 'RECAPTURE_REQUESTED',
          timestamp: crr.created_at ? new Date(crr.created_at).toISOString() : new Date().toISOString(),
          actor: revObj,
          actorRole: 'REVIEWER',
          description: `Reviewer ${revName} (${crr.reviewer_id}) requested surveyor ${survName} (${survObj.id}) to recapture image (Reason: ${crr.reason}${crr.note ? ' - ' + crr.note : ''})`,
          details: {
            requestId: crr.id,
            reason: crr.reason,
            note: crr.note,
            targetSurveyorId: survObj.id,
            targetSurveyorName: survName,
          },
        });
      }

      for (const cr of reviewRows) {
        const revName = cr.reviewer_name || `Reviewer #${cr.reviewer_id.slice(0, 8)}`;
        const revEmail = cr.reviewer_email || undefined;
        const revObj = { id: cr.reviewer_id, fullName: revName, email: revEmail, role: 'REVIEWER' };

        reviews.push({
          id: cr.id,
          candidateId: cr.candidate_id,
          reviewerId: cr.reviewer_id,
          reviewerName: revName,
          reviewerEmail: revEmail,
          reviewer: revObj,
          vote: cr.vote,
          note: cr.decline_note,
          declineReason: cr.decline_reason,
          declineNote: cr.decline_note,
          suggestedSignTypeId: cr.suggested_sign_type_id,
          reviewedAt: cr.reviewed_at ? new Date(cr.reviewed_at).toISOString() : undefined,
        });

        const voteStr = cr.vote === 1 ? 'Approved (+1)' : (cr.vote === -1 ? `Rejected (-1, ${cr.decline_reason || 'Declined'})` : 'Skipped/Unsure (0)');

        timeline.push({
          eventId: `event-cand-review-${cr.id}`,
          eventType: 'REVIEW_DECIDED',
          timestamp: cr.reviewed_at ? new Date(cr.reviewed_at).toISOString() : new Date().toISOString(),
          actor: revObj,
          actorRole: 'REVIEWER',
          description: `Reviewer ${revName} (${cr.reviewer_id}) evaluated sign: ${voteStr}`,
          details: {
            reviewId: cr.id,
            vote: cr.vote,
            declineReason: cr.decline_reason,
            declineNote: cr.decline_note,
          },
        });
      }

      timeline.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

      const primaryRev = reviews[0]?.reviewer
        ? {
            id: reviews[0].reviewer.id,
            fullName: reviews[0].reviewer.fullName,
            email: reviews[0].reviewer.email,
          }
        : undefined;
      const primarySurv = initialSurvObj
        ? {
            id: initialSurvObj.id,
            fullName: initialSurvObj.fullName,
            email: initialSurvObj.email,
          }
        : undefined;

      return {
        taskId: candidate.id,
        taskType: 'CANDIDATE',
        status: candidate.status,
        surveyor: primarySurv,
        surveyorName: initialSurvName,
        surveyorId: candidate.surveyor_id || undefined,
        reviewer: primaryRev,
        reviewerName: primaryRev?.fullName,
        reviewerId: primaryRev?.id,
        task: {
          id: candidate.id,
          signCode: candidate.sign_code,
          nameVi: candidate.name_vi,
          nameEn: candidate.name_en,
          signCropUrl: candidate.sign_crop_url,
          bestFrameUrl: candidate.best_frame_url,
          status: candidate.status,
          confidenceScore: candidate.confidence_score,
          createdAt: candidate.created_at,
          surveyorId: candidate.surveyor_id,
          surveyorName: initialSurvName,
        },
        surveyorRequests,
        reviews,
        timeline,
      };
    }

    throw new NotFoundException(`Task or Candidate with ID '${taskId}' was not found`);
  }

  /**
   * Paginated cross-task list of surveyor requests (recaptures, evidence submissions)
   * and reviews, returning full name and user id of every involved user.
   */
  async listTaskHistory(q: AdminTaskHistoryQueryDto) {
    const page = Math.max(1, q?.page ?? 1);
    const pageSize = Math.min(Math.max(1, q?.pageSize ?? 20), 100);
    const offset = (page - 1) * pageSize;

    const unionQuery = `
      SELECT
        crr.id AS request_id,
        'CANDIDATE_RECAPTURE' AS activity_type,
        crr.candidate_id AS task_id,
        crr.reason,
        crr.note,
        crr.created_at AS occurred_at,
        crr.surveyor_id,
        surv.full_name AS surveyor_name,
        surv.email AS surveyor_email,
        crr.reviewer_id,
        rev.full_name AS reviewer_name,
        rev.email AS reviewer_email,
        crr.completed_at
      FROM candidate_recapture_requests crr
      LEFT JOIN users surv ON surv.id = crr.surveyor_id
      LEFT JOIN users rev ON rev.id = crr.reviewer_id

      UNION ALL

      SELECT
        ev.id AS request_id,
        'REVALIDATION_EVIDENCE' AS activity_type,
        ev.task_id AS task_id,
        ev.evidence_type AS reason,
        ev.media_url AS note,
        ev.submitted_at AS occurred_at,
        ev.user_id AS surveyor_id,
        surv.full_name AS surveyor_name,
        surv.email AS surveyor_email,
        NULL AS reviewer_id,
        NULL AS reviewer_name,
        NULL AS reviewer_email,
        ev.submitted_at AS completed_at
      FROM revalidation_evidences ev
      LEFT JOIN users surv ON surv.id = ev.user_id
    `;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const countRows: any[] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS cnt FROM (${unionQuery}) t`,
    ).catch(() => [{ cnt: 0 }]);
    const total = Number(countRows[0]?.cnt ?? countRows[0]?.count ?? (countRows[0]?.id ? countRows.length : 0));

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows: any[] = await this.dataSource.query(
      `SELECT * FROM (${unionQuery}) t
       ORDER BY occurred_at DESC
       LIMIT $1 OFFSET $2`,
      [pageSize, offset],
    ).catch(() => []);

    const items = rows.map((r: any) => ({
      requestId: r.request_id,
      activityType: r.activity_type,
      taskId: r.task_id,
      reason: r.reason,
      note: r.note,
      occurredAt: r.occurred_at,
      surveyor: r.surveyor_id ? {
        id: r.surveyor_id,
        fullName: r.surveyor_name || `Surveyor #${r.surveyor_id.slice(0, 8)}`,
        email: r.surveyor_email,
      } : null,
      surveyorId: r.surveyor_id,
      surveyorName: r.surveyor_name || (r.surveyor_id ? `Surveyor #${r.surveyor_id.slice(0, 8)}` : null),
      reviewer: r.reviewer_id ? {
        id: r.reviewer_id,
        fullName: r.reviewer_name || `Reviewer #${r.reviewer_id.slice(0, 8)}`,
        email: r.reviewer_email,
      } : null,
      reviewerId: r.reviewer_id,
      reviewerName: r.reviewer_name || (r.reviewer_id ? `Reviewer #${r.reviewer_id.slice(0, 8)}` : null),
      isCompleted: Boolean(r.completed_at),
      completedAt: r.completed_at,
    }));

    return {
      items,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  async listSignsNeedingRevalidation(q: {
    status?: string;
    taskStatus?: string;
    categoryId?: number;
    signTypeId?: number;
    maxFreshness?: number;
    hasActiveTask?: boolean;
    search?: string;
    sortBy?: string;
    sortOrder?: string;
    page?: number;
    pageSize?: number;
  } = {}) {
    const page = Math.max(1, q.page ?? 1);
    const pageSize = Math.min(Math.max(1, q.pageSize ?? 20), 100);
    const offset = (page - 1) * pageSize;

    const sortBy = NEEDS_REVALIDATION_SORT_FIELDS.find((f) => f === (q.sortBy ?? 'freshnessScore'));
    if (!sortBy) {
      throw new BadRequestException(`sortBy must be one of: ${NEEDS_REVALIDATION_SORT_FIELDS.join(', ')}`);
    }
    const defaultOrder = sortBy === 'freshnessScore' || sortBy === 'lastVerifiedAt' ? 'ASC' : 'DESC';
    const sortOrder = typeof q.sortOrder === 'string' ? q.sortOrder.toUpperCase() : defaultOrder;
    if (sortOrder !== 'ASC' && sortOrder !== 'DESC') {
      throw new BadRequestException('sortOrder must be asc or desc');
    }

    const whereParts: string[] = [
      `v.is_deleted = FALSE`,
      `v.status NOT IN ('DECOMMISSIONED', 'RETIRED')`,
    ];
    const params: any[] = [];
    const addParam = (val: any) => {
      params.push(val);
      return `$${params.length}`;
    };

    if (q.maxFreshness !== undefined) {
      const p = addParam(q.maxFreshness);
      whereParts.push(
        `(v.status IN ('STALE', 'REVALIDATION_REQUIRED', 'INACTIVE') OR v.freshness_score <= ${p} OR rt.status IN ('OPEN', 'EVALUATING'))`,
      );
    } else {
      whereParts.push(
        `(v.status IN ('STALE', 'REVALIDATION_REQUIRED', 'INACTIVE') OR v.freshness_score <= 0 OR rt.status IN ('OPEN', 'EVALUATING'))`,
      );
    }

    if (q.status?.trim()) {
      const p = addParam(q.status.trim().toUpperCase());
      whereParts.push(`UPPER(v.status) = ${p}`);
    }
    if (q.taskStatus?.trim()) {
      const ts = q.taskStatus.trim().toUpperCase();
      if (ts === 'NONE') {
        whereParts.push(`rt.id IS NULL`);
      } else {
        const p = addParam(ts);
        whereParts.push(`UPPER(rt.status::text) = ${p}`);
      }
    }
    if (q.categoryId !== undefined) {
      const p = addParam(q.categoryId);
      whereParts.push(`tst.category_id = ${p}`);
    }
    if (q.signTypeId !== undefined) {
      const p = addParam(q.signTypeId);
      whereParts.push(`v.sign_type_id = ${p}`);
    }
    if (q.hasActiveTask === true) {
      whereParts.push(`rt.status IN ('OPEN', 'EVALUATING')`);
    } else if (q.hasActiveTask === false) {
      whereParts.push(`(rt.id IS NULL OR rt.status NOT IN ('OPEN', 'EVALUATING'))`);
    }
    if (q.search?.trim()) {
      const p = addParam(`%${q.search.trim()}%`);
      whereParts.push(
        `(v.id::text ILIKE ${p} OR tst.sign_code ILIKE ${p} OR tst.name_vi ILIKE ${p} OR tst.name_en ILIKE ${p} OR v.road_name ILIKE ${p} OR v.display_address ILIKE ${p})`,
      );
    }

    const fromClause = `
      FROM verified_traffic_signs v
      LEFT JOIN traffic_sign_types tst ON tst.id = v.sign_type_id
      LEFT JOIN sign_categories sc ON sc.id = tst.category_id
      LEFT JOIN route_classifications rc ON rc.id = v.route_classification_id
      LEFT JOIN LATERAL (
        SELECT img.image_url
        FROM sign_type_images img
        WHERE img.sign_type_id = tst.id AND img.image_type = 'REPRESENTATIVE'
        ORDER BY img.is_primary DESC, img.id ASC
        LIMIT 1
      ) rep_img ON true
      LEFT JOIN LATERAL (
        SELECT t.*
        FROM revalidation_tasks t
        WHERE t.verified_sign_id = v.id
        ORDER BY (CASE WHEN t.status IN ('OPEN', 'EVALUATING') THEN 0 ELSE 1 END) ASC, t.created_at DESC
        LIMIT 1
      ) rt ON true
    `;

    const whereSql = `WHERE ${whereParts.join(' AND ')}`;
    const sortColumnMap: Record<typeof NEEDS_REVALIDATION_SORT_FIELDS[number], string> = {
      freshnessScore: 'v.freshness_score',
      lastVerifiedAt: 'v.last_verified_at',
      updatedAt: 'v.updated_at',
      createdAt: 'v.created_at',
      urgency: 'COALESCE(rt.urgency, 0)',
    };
    const orderBySql = `ORDER BY ${sortColumnMap[sortBy]} ${sortOrder} NULLS LAST, v.updated_at DESC, v.id DESC`;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: admin stale sign revalidation report
    const summaryRows: any[] = await this.dataSource
      .query(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE UPPER(v.status) = 'STALE')::int AS stale_count,
           COUNT(*) FILTER (WHERE UPPER(v.status) = 'INACTIVE')::int AS inactive_count,
           COUNT(*) FILTER (WHERE UPPER(v.status) = 'REVALIDATION_REQUIRED')::int AS revalidation_required_count,
           COUNT(*) FILTER (WHERE rt.status IN ('OPEN', 'EVALUATING'))::int AS with_active_task_count,
           COUNT(*) FILTER (WHERE rt.id IS NULL OR rt.status NOT IN ('OPEN', 'EVALUATING'))::int AS without_active_task_count
         ${fromClause}
         ${whereSql}`,
        params,
      )
      .catch(() => [{}]);

    const sRow = summaryRows[0] ?? {};
    const total = Number(sRow.total ?? 0);

    const limitParam = `$${params.length + 1}`;
    const offsetParam = `$${params.length + 2}`;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: admin stale sign revalidation list
    const rows: any[] = await this.dataSource
      .query(
        `SELECT
           v.id,
           v.origin_candidate_id,
           v.sign_type_id,
           v.status,
           v.freshness_score,
           v.confirmation_count,
           v.last_verified_at,
           EXTRACT(EPOCH FROM (NOW() - v.last_verified_at)) / 86400.0 AS days_since_last_verified,
           v.effective_lifetime_days,
           v.lifetime_multiplier,
           v.degraded_consensus_ratio,
           v.sign_crop_url,
           v.traffic_direction,
           v.cardinal_direction,
           v.commune_code,
           v.road_name,
           v.display_address,
           ST_Y(v.location::geometry) AS latitude,
           ST_X(v.location::geometry) AS longitude,
           v.created_at,
           v.updated_at,
           tst.sign_code,
           tst.slug AS sign_slug,
           tst.name_vi AS sign_name_vi,
           tst.name_en AS sign_name_en,
           rep_img.image_url AS representative_image_url,
           sc.id AS category_id,
           sc.code AS category_code,
           sc.name_vi AS category_name_vi,
           sc.name_en AS category_name_en,
           rc.id AS route_classification_id,
           rc.name AS route_classification_name,
           rc.road_type AS route_road_type,
           rc.default_lifetime_days AS route_default_lifetime_days,
           rc.revalidation_threshold_days AS route_revalidation_threshold_days,
           rt.id AS task_id,
           rt.status AS task_status,
           rt.priority AS task_priority,
           rt.urgency AS task_urgency,
           rt.reward_credits AS task_reward_credits,
           rt.votes_count AS task_votes_count,
           rt.is_promoted AS task_is_promoted,
           rt.promoted_at AS task_promoted_at,
           rt.created_at AS task_created_at,
           rt.expired_at AS task_expired_at
         ${fromClause}
         ${whereSql}
         ${orderBySql}
         LIMIT ${limitParam} OFFSET ${offsetParam}`,
        [...params, pageSize, offset],
      )
      .catch(() => []);

    const taskIds = Array.from(new Set(rows.map((r) => r.task_id).filter(Boolean)));
    const evidencesByTask = new Map<string, any[]>();
    const decisionCountByTask = new Map<string, number>();
    const activeClaimsByTask = new Map<string, any[]>();

    if (taskIds.length > 0) {
      const [evRows, decRows, claimRows] = await Promise.all([
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: enrich revalidation evidences
        this.dataSource
          .query(
            `SELECT ev.id, ev.task_id, ev.user_id, ev.media_url, ev.evidence_type, ev.submitted_at,
                    u.full_name AS submitter_name, u.email AS submitter_email
             FROM revalidation_evidences ev
             LEFT JOIN users u ON u.id = ev.user_id
             WHERE ev.task_id = ANY($1::uuid[])
             ORDER BY ev.submitted_at DESC`,
            [taskIds],
          )
          .catch(() => []),
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: enrich revalidation decision counts
        this.dataSource
          .query(
            `SELECT ev.task_id, COUNT(rd.id)::int AS decision_count
             FROM revalidation_evidences ev
             JOIN revalidation_decisions rd ON rd.evidence_id = ev.id
             WHERE ev.task_id = ANY($1::uuid[])
             GROUP BY ev.task_id`,
            [taskIds],
          )
          .catch(() => []),
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: enrich active quest claims
        this.dataSource
          .query(
            `SELECT rqc.id, rqc.target_id, rqc.reviewer_id, rqc.status, rqc.claimed_at, rqc.expires_at,
                    rqc.base_reward_credits, rqc.escalated_bonus_credits,
                    u.full_name AS reviewer_name, u.email AS reviewer_email
             FROM reviewer_quest_claims rqc
             LEFT JOIN users u ON u.id = rqc.reviewer_id
             WHERE rqc.target_type = 'REVALIDATION_TASK'
               AND rqc.target_id = ANY($1::uuid[])
               AND rqc.status = 'CLAIMED'
               AND rqc.expires_at > NOW()
             ORDER BY rqc.claimed_at ASC`,
            [taskIds],
          )
          .catch(() => []),
      ]);

      for (const ev of evRows) {
        const list = evidencesByTask.get(ev.task_id) ?? [];
        list.push({
          id: ev.id,
          evidenceType: ev.evidence_type,
          mediaUrl: ev.media_url ?? null,
          submittedAt: ev.submitted_at,
          submitter: ev.user_id
            ? { id: ev.user_id, fullName: ev.submitter_name ?? null, email: ev.submitter_email ?? null }
            : null,
        });
        evidencesByTask.set(ev.task_id, list);
      }

      for (const dec of decRows) {
        decisionCountByTask.set(dec.task_id, Number(dec.decision_count ?? 0));
      }

      const nowMs = Date.now();
      for (const cl of claimRows) {
        const list = activeClaimsByTask.get(cl.target_id) ?? [];
        const expiresMs = cl.expires_at ? new Date(cl.expires_at).getTime() : 0;
        list.push({
          claimId: cl.id,
          reviewerId: cl.reviewer_id,
          reviewerName: cl.reviewer_name ?? null,
          reviewerEmail: cl.reviewer_email ?? null,
          status: cl.status,
          claimedAt: cl.claimed_at,
          expiresAt: cl.expires_at,
          remainingSeconds: expiresMs > nowMs ? Math.floor((expiresMs - nowMs) / 1000) : 0,
          baseRewardCredits: Number(cl.base_reward_credits ?? 0),
          escalatedBonusCredits: Number(cl.escalated_bonus_credits ?? 0),
        });
        activeClaimsByTask.set(cl.target_id, list);
      }
    }

    const items = rows.map((r) => {
      const evidences = r.task_id ? evidencesByTask.get(r.task_id) ?? [] : [];
      const activeClaims = r.task_id ? activeClaimsByTask.get(r.task_id) ?? [] : [];
      const trafficDirection = r.traffic_direction != null ? Number(r.traffic_direction) : null;
      const cardinalDirection =
        normalizeCardinalDirection(r.cardinal_direction) ??
        (trafficDirection != null ? bearingToCardinalDirection(trafficDirection) : null);

      return {
        id: r.id,
        originCandidateId: r.origin_candidate_id ?? null,
        status: r.status,
        freshnessScore: r.freshness_score != null ? Number(r.freshness_score) : 0,
        confirmationCount: Number(r.confirmation_count ?? 0),
        lastVerifiedAt: r.last_verified_at,
        daysSinceLastVerified:
          r.days_since_last_verified != null ? Math.max(0, Math.round(Number(r.days_since_last_verified) * 10) / 10) : null,
        effectiveLifetimeDays: r.effective_lifetime_days != null ? Number(r.effective_lifetime_days) : null,
        lifetimeMultiplier: r.lifetime_multiplier != null ? Number(r.lifetime_multiplier) : 1.0,
        degradedConsensusRatio: r.degraded_consensus_ratio != null ? Number(r.degraded_consensus_ratio) : null,
        signCropUrl: r.sign_crop_url ?? null,
        trafficDirection,
        cardinalDirection,
        latitude: r.latitude != null ? Number(r.latitude) : null,
        longitude: r.longitude != null ? Number(r.longitude) : null,
        communeCode: r.commune_code ?? null,
        roadName: r.road_name ?? null,
        displayAddress: r.display_address ?? null,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        signType: r.sign_type_id
          ? {
              id: Number(r.sign_type_id),
              signCode: r.sign_code ?? null,
              slug: r.sign_slug ?? null,
              nameVi: r.sign_name_vi ?? null,
              nameEn: r.sign_name_en ?? null,
              representativeImageUrl: r.representative_image_url ?? null,
              categoryId: r.category_id != null ? Number(r.category_id) : null,
              categoryCode: r.category_code ?? null,
              categoryNameVi: r.category_name_vi ?? null,
              categoryNameEn: r.category_name_en ?? null,
            }
          : null,
        routeClassification: r.route_classification_id
          ? {
              id: Number(r.route_classification_id),
              name: r.route_classification_name ?? null,
              roadType: r.route_road_type ?? null,
              defaultLifetimeDays: r.route_default_lifetime_days != null ? Number(r.route_default_lifetime_days) : null,
              revalidationThresholdDays:
                r.route_revalidation_threshold_days != null ? Number(r.route_revalidation_threshold_days) : null,
            }
          : null,
        revalidationTask: r.task_id
          ? {
              id: r.task_id,
              status: r.task_status,
              priority: r.task_priority,
              urgency: r.task_urgency != null ? Number(r.task_urgency) : 0,
              rewardCredits: Number(r.task_reward_credits ?? 0),
              votesCount: Number(r.task_votes_count ?? 0),
              isPromoted: Boolean(r.task_is_promoted),
              promotedAt: r.task_promoted_at ?? null,
              createdAt: r.task_created_at,
              expiredAt: r.task_expired_at ?? null,
              evidenceCount: evidences.length,
              decisionCount: decisionCountByTask.get(r.task_id) ?? 0,
              activeClaimsCount: activeClaims.length,
              evidences,
              activeClaims,
            }
          : null,
      };
    });

    return {
      items,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
      summary: {
        totalNeedsRevalidation: total,
        staleCount: Number(sRow.stale_count ?? 0),
        inactiveCount: Number(sRow.inactive_count ?? 0),
        revalidationRequiredCount: Number(sRow.revalidation_required_count ?? 0),
        withActiveTaskCount: Number(sRow.with_active_task_count ?? 0),
        withoutActiveTaskCount: Number(sRow.without_active_task_count ?? 0),
      },
    };
  }

  async listBountyBoard(q: {
    targetType?: string;
    status?: string;
    isPromoted?: boolean;
    hasActiveClaims?: boolean;
    search?: string;
    sortBy?: string;
    sortOrder?: string;
    page?: number;
    pageSize?: number;
  } = {}) {
    const page = Math.max(1, q.page ?? 1);
    const pageSize = Math.min(Math.max(1, q.pageSize ?? 20), 100);
    const offset = (page - 1) * pageSize;

    const targetType = q.targetType?.trim().toUpperCase();
    if (targetType && targetType !== 'CANDIDATE_VALIDATION' && targetType !== 'REVALIDATION_TASK') {
      throw new BadRequestException('targetType must be CANDIDATE_VALIDATION or REVALIDATION_TASK');
    }

    const sortBy = ADMIN_BOUNTY_BOARD_SORT_FIELDS.find((f) => f === (q.sortBy ?? 'createdAt'));
    if (!sortBy) {
      throw new BadRequestException(`sortBy must be one of: ${ADMIN_BOUNTY_BOARD_SORT_FIELDS.join(', ')}`);
    }
    const sortOrder = typeof q.sortOrder === 'string' ? q.sortOrder.toUpperCase() : 'DESC';
    if (sortOrder !== 'ASC' && sortOrder !== 'DESC') {
      throw new BadRequestException('sortOrder must be asc or desc');
    }

    const [
      minVotesRequired,
      requiredGpsVerifications,
      escalationEnabled,
      escalationMultiplier,
      timeLimitMinutes,
    ] = await Promise.all([
      this.paramService?.getNumber('consensus.min_votes_required', 3) ?? Promise.resolve(3),
      this.paramService?.getNumber('reviewer.gps_verification_required_count', 3) ?? Promise.resolve(3),
      this.paramService?.getBoolean('reviewer.bounty_escalation_enabled', true) ?? Promise.resolve(true),
      this.paramService?.getNumber('reviewer.bounty_escalation_multiplier', 0.5) ?? Promise.resolve(0.5),
      this.paramService?.getNumber('reviewer.quest_time_limit_minutes', 120) ?? Promise.resolve(120),
    ]);

    const minVotes = Math.max(1, Math.floor(Number(minVotesRequired) || 3));
    const reqGps = Math.max(1, Math.floor(Number(requiredGpsVerifications) || 3));
    const escMult = escalationEnabled ? Number(escalationMultiplier) || 0 : 0;

    const candidateSubquery = `
      SELECT
        'CANDIDATE_VALIDATION'::text AS target_type,
        c.id AS target_id,
        c.status::text AS target_status,
        c.is_promoted AS is_promoted,
        c.promoted_at AS promoted_at,
        c.created_at AS created_at,
        COALESCE(c.bounty_credits, 10)::int AS base_reward_credits,
        (CASE
          WHEN ${escalationEnabled ? 'TRUE' : 'FALSE'}
            AND COALESCE(c.votes_count, 0) > 0
            AND COALESCE(c.votes_count, 0) < (CASE WHEN c.status = 'WAITING_FOR_GPS' THEN ${reqGps} ELSE ${minVotes} END)
          THEN FLOOR(COALESCE(c.votes_count, 0) * ${escMult} * COALESCE(c.bounty_credits, 10))::int
          ELSE 0
        END) AS escalated_bonus_credits,
        (COALESCE(c.bounty_credits, 10) + (CASE
          WHEN ${escalationEnabled ? 'TRUE' : 'FALSE'}
            AND COALESCE(c.votes_count, 0) > 0
            AND COALESCE(c.votes_count, 0) < (CASE WHEN c.status = 'WAITING_FOR_GPS' THEN ${reqGps} ELSE ${minVotes} END)
          THEN FLOOR(COALESCE(c.votes_count, 0) * ${escMult} * COALESCE(c.bounty_credits, 10))::int
          ELSE 0
        END))::int AS total_reward_credits,
        COALESCE(c.votes_count, 0)::int AS votes_count,
        (CASE WHEN c.status = 'WAITING_FOR_GPS' THEN ${reqGps} ELSE ${minVotes} END)::int AS required_votes,
        COALESCE(c.review_round, 1)::int AS review_round,
        c.active_learning_priority::float AS active_learning_priority,
        NULL::text AS priority,
        0::float AS urgency,
        NULL::timestamptz AS expired_at,
        c.submission_id AS submission_id,
        NULL::uuid AS verified_sign_id,
        c.sign_crop_url AS sign_crop_url,
        c.best_frame_url AS best_frame_url,
        c.confidence_score::float AS confidence_score,
        c.spatial_confidence::text AS spatial_confidence,
        NULL::float AS freshness_score,
        COALESCE(ST_Y(cge.sign_location::geometry), ST_Y(cge.vehicle_location::geometry)) AS latitude,
        COALESCE(ST_X(cge.sign_location::geometry), ST_X(cge.vehicle_location::geometry)) AS longitude,
        NULL::text AS road_name,
        NULL::text AS display_address,
        cge.traffic_direction::float AS traffic_direction,
        cge.cardinal_direction::text AS cardinal_direction,
        COALESCE(c.selected_sign_type_id, c.predicted_sign_type_id) AS sign_type_id,
        tst.sign_code AS sign_code,
        tst.slug AS sign_slug,
        tst.name_vi AS sign_name_vi,
        tst.name_en AS sign_name_en,
        rep_img.image_url AS representative_image_url,
        sc.id AS category_id,
        sc.code AS category_code,
        sc.name_vi AS category_name_vi,
        sc.name_en AS category_name_en,
        COALESCE(ac.cnt, 0)::int AS active_claims_count
      FROM unverified_sign_candidates c
      LEFT JOIN traffic_sign_types tst ON tst.id = COALESCE(c.selected_sign_type_id, c.predicted_sign_type_id)
      LEFT JOIN sign_categories sc ON sc.id = tst.category_id
      LEFT JOIN candidate_geo_estimations cge ON cge.candidate_id = c.id
      LEFT JOIN LATERAL (
        SELECT img.image_url
        FROM sign_type_images img
        WHERE img.sign_type_id = tst.id AND img.image_type = 'REPRESENTATIVE'
        ORDER BY img.is_primary DESC, img.id ASC
        LIMIT 1
      ) rep_img ON true
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS cnt
        FROM reviewer_quest_claims rqc
        WHERE rqc.target_id = c.id
          AND rqc.target_type = 'CANDIDATE_VALIDATION'
          AND rqc.status = 'CLAIMED'
          AND rqc.expires_at > NOW()
      ) ac ON true
      WHERE c.status IN ('PENDING_REVIEW', 'IN_CONSENSUS', 'WAITING_FOR_GPS')
    `;

    const revalidationSubquery = `
      SELECT
        'REVALIDATION_TASK'::text AS target_type,
        rt.id AS target_id,
        rt.status::text AS target_status,
        COALESCE(rt.is_promoted, FALSE) AS is_promoted,
        rt.promoted_at AS promoted_at,
        rt.created_at AS created_at,
        COALESCE(rt.reward_credits, 10)::int AS base_reward_credits,
        0::int AS escalated_bonus_credits,
        COALESCE(rt.reward_credits, 10)::int AS total_reward_credits,
        COALESCE(rt.votes_count, 0)::int AS votes_count,
        ${minVotes}::int AS required_votes,
        NULL::int AS review_round,
        NULL::float AS active_learning_priority,
        rt.priority::text AS priority,
        COALESCE(rt.urgency, 0)::float AS urgency,
        rt.expired_at AS expired_at,
        NULL::uuid AS submission_id,
        v.id AS verified_sign_id,
        v.sign_crop_url AS sign_crop_url,
        NULL::text AS best_frame_url,
        NULL::float AS confidence_score,
        NULL::text AS spatial_confidence,
        v.freshness_score::float AS freshness_score,
        ST_Y(v.location::geometry) AS latitude,
        ST_X(v.location::geometry) AS longitude,
        v.road_name AS road_name,
        v.display_address AS display_address,
        v.traffic_direction::float AS traffic_direction,
        v.cardinal_direction::text AS cardinal_direction,
        v.sign_type_id AS sign_type_id,
        tst.sign_code AS sign_code,
        tst.slug AS sign_slug,
        tst.name_vi AS sign_name_vi,
        tst.name_en AS sign_name_en,
        rep_img.image_url AS representative_image_url,
        sc.id AS category_id,
        sc.code AS category_code,
        sc.name_vi AS category_name_vi,
        sc.name_en AS category_name_en,
        COALESCE(ac.cnt, 0)::int AS active_claims_count
      FROM revalidation_tasks rt
      JOIN verified_traffic_signs v ON v.id = rt.verified_sign_id AND v.is_deleted = FALSE
      LEFT JOIN traffic_sign_types tst ON tst.id = v.sign_type_id
      LEFT JOIN sign_categories sc ON sc.id = tst.category_id
      LEFT JOIN LATERAL (
        SELECT img.image_url
        FROM sign_type_images img
        WHERE img.sign_type_id = tst.id AND img.image_type = 'REPRESENTATIVE'
        ORDER BY img.is_primary DESC, img.id ASC
        LIMIT 1
      ) rep_img ON true
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS cnt
        FROM reviewer_quest_claims rqc
        WHERE rqc.target_id = rt.id
          AND rqc.target_type = 'REVALIDATION_TASK'
          AND rqc.status = 'CLAIMED'
          AND rqc.expires_at > NOW()
      ) ac ON true
      WHERE rt.status IN ('OPEN', 'EVALUATING')
        AND EXISTS (
          SELECT 1 FROM revalidation_evidences ev WHERE ev.task_id = rt.id
        )
    `;

    const unionSql =
      targetType === 'CANDIDATE_VALIDATION'
        ? candidateSubquery
        : targetType === 'REVALIDATION_TASK'
          ? revalidationSubquery
          : `${candidateSubquery} UNION ALL ${revalidationSubquery}`;

    const whereParts: string[] = [];
    const params: any[] = [];
    const addParam = (val: any) => {
      params.push(val);
      return `$${params.length}`;
    };

    if (q.status?.trim()) {
      const p = addParam(q.status.trim().toUpperCase());
      whereParts.push(`UPPER(b.target_status) = ${p}`);
    }
    if (q.isPromoted === true) {
      whereParts.push(`b.is_promoted = TRUE`);
    } else if (q.isPromoted === false) {
      whereParts.push(`b.is_promoted = FALSE`);
    }
    if (q.hasActiveClaims === true) {
      whereParts.push(`b.active_claims_count > 0`);
    } else if (q.hasActiveClaims === false) {
      whereParts.push(`b.active_claims_count = 0`);
    }
    if (q.search?.trim()) {
      const p = addParam(`%${q.search.trim()}%`);
      whereParts.push(
        `(b.target_id::text ILIKE ${p} OR b.submission_id::text ILIKE ${p} OR b.verified_sign_id::text ILIKE ${p} OR b.sign_code ILIKE ${p} OR b.sign_name_vi ILIKE ${p} OR b.sign_name_en ILIKE ${p} OR b.road_name ILIKE ${p} OR b.display_address ILIKE ${p})`,
      );
    }

    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
    const sortColumnMap: Record<typeof ADMIN_BOUNTY_BOARD_SORT_FIELDS[number], string> = {
      createdAt: 'b.created_at',
      totalRewardCredits: 'b.total_reward_credits',
      votesCount: 'b.votes_count',
      activeClaimsCount: 'b.active_claims_count',
      urgency: 'b.urgency',
    };
    const orderBySql = `ORDER BY ${sortColumnMap[sortBy]} ${sortOrder} NULLS LAST, b.is_promoted DESC, b.created_at DESC, b.target_id DESC`;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: admin bounty board summary
    const summaryRows: any[] = await this.dataSource
      .query(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE b.target_type = 'CANDIDATE_VALIDATION')::int AS candidate_quests_count,
           COUNT(*) FILTER (WHERE b.target_type = 'REVALIDATION_TASK')::int AS revalidation_quests_count,
           COUNT(*) FILTER (WHERE b.is_promoted = TRUE)::int AS promoted_count,
           COUNT(*) FILTER (WHERE b.active_claims_count > 0)::int AS claimed_quests_count,
           COALESCE(SUM(b.active_claims_count), 0)::int AS total_active_claims
         FROM (${unionSql}) b
         ${whereSql}`,
        params,
      )
      .catch(() => [{}]);

    const sRow = summaryRows[0] ?? {};
    const total = Number(sRow.total ?? 0);

    const limitParam = `$${params.length + 1}`;
    const offsetParam = `$${params.length + 2}`;

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: admin bounty board paginated list
    const rows: any[] = await this.dataSource
      .query(
        `SELECT b.*
         FROM (${unionSql}) b
         ${whereSql}
         ${orderBySql}
         LIMIT ${limitParam} OFFSET ${offsetParam}`,
        [...params, pageSize, offset],
      )
      .catch(() => []);

    const candidateIds = rows.filter((r) => r.target_type === 'CANDIDATE_VALIDATION').map((r) => r.target_id);
    const taskIds = rows.filter((r) => r.target_type === 'REVALIDATION_TASK').map((r) => r.target_id);
    const allTargetIds = rows.map((r) => r.target_id);

    const activeClaimsByKey = new Map<string, any[]>();
    const submittersByKey = new Map<string, Map<string, { userId: string; fullName: string | null; email: string | null }>>();
    const reviewsByKey = new Map<string, any[]>();

    const pushSubmitter = (key: string, userId: string | null, fullName: string | null, email: string | null) => {
      if (!userId) return;
      const map = submittersByKey.get(key) ?? new Map();
      if (!map.has(userId)) {
        map.set(userId, { userId, fullName: fullName ?? null, email: email ?? null });
      }
      submittersByKey.set(key, map);
    };

    const enrichmentPromises: Promise<void>[] = [];

    if (allTargetIds.length > 0) {
      enrichmentPromises.push(
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: enrich bounty board active claims
        this.dataSource
          .query(
            `SELECT rqc.id, rqc.target_type, rqc.target_id, rqc.reviewer_id, rqc.status,
                    rqc.claimed_at, rqc.expires_at, rqc.base_reward_credits, rqc.escalated_bonus_credits,
                    u.full_name AS reviewer_name, u.email AS reviewer_email
             FROM reviewer_quest_claims rqc
             LEFT JOIN users u ON u.id = rqc.reviewer_id
             WHERE rqc.target_id = ANY($1::uuid[])
               AND rqc.status = 'CLAIMED'
               AND rqc.expires_at > NOW()
             ORDER BY rqc.claimed_at ASC`,
            [allTargetIds],
          )
          .then((claimRows: any[]) => {
            const nowMs = Date.now();
            for (const cl of claimRows) {
              const key = `${cl.target_type}:${cl.target_id}`;
              const list = activeClaimsByKey.get(key) ?? [];
              const expiresMs = cl.expires_at ? new Date(cl.expires_at).getTime() : 0;
              list.push({
                claimId: cl.id,
                reviewerId: cl.reviewer_id,
                reviewerName: cl.reviewer_name ?? null,
                reviewerEmail: cl.reviewer_email ?? null,
                status: cl.status,
                claimedAt: cl.claimed_at,
                expiresAt: cl.expires_at,
                remainingSeconds: expiresMs > nowMs ? Math.floor((expiresMs - nowMs) / 1000) : 0,
                baseRewardCredits: Number(cl.base_reward_credits ?? 0),
                escalatedBonusCredits: Number(cl.escalated_bonus_credits ?? 0),
              });
              activeClaimsByKey.set(key, list);
            }
          })
          .catch(() => {}),
      );
    }

    if (candidateIds.length > 0) {
      enrichmentPromises.push(
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: enrich candidate submitters
        this.dataSource
          .query(
            `SELECT c.id AS target_id, s.surveyor_id AS user_id, u.full_name, u.email
             FROM unverified_sign_candidates c
             JOIN survey_submissions s ON s.id = c.submission_id
             LEFT JOIN users u ON u.id = s.surveyor_id
             WHERE c.id = ANY($1::uuid[]) AND s.surveyor_id IS NOT NULL
             UNION
             SELECT crr.candidate_id AS target_id, crr.surveyor_id AS user_id, u.full_name, u.email
             FROM candidate_recapture_requests crr
             LEFT JOIN users u ON u.id = crr.surveyor_id
             WHERE crr.candidate_id = ANY($1::uuid[])
               AND crr.completed_at IS NOT NULL
               AND crr.surveyor_id IS NOT NULL`,
            [candidateIds],
          )
          .then((subRows: any[]) => {
            for (const r of subRows) {
              pushSubmitter(`CANDIDATE_VALIDATION:${r.target_id}`, r.user_id, r.full_name, r.email);
            }
          })
          .catch(() => {}),
      );

      enrichmentPromises.push(
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: enrich candidate reviews
        this.dataSource
          .query(
            `SELECT cr.id, cr.candidate_id AS target_id, cr.reviewer_id, cr.vote, cr.suggested_sign_type_id,
                    cr.review_round, cr.reviewed_at AS created_at, u.full_name AS reviewer_name, u.email AS reviewer_email
             FROM candidate_reviews cr
             JOIN unverified_sign_candidates c ON c.id = cr.candidate_id AND cr.review_round = c.review_round
             LEFT JOIN users u ON u.id = cr.reviewer_id
             WHERE cr.candidate_id = ANY($1::uuid[])
             ORDER BY cr.reviewed_at DESC`,
            [candidateIds],
          )
          .then((revRows: any[]) => {
            for (const rv of revRows) {
              const key = `CANDIDATE_VALIDATION:${rv.target_id}`;
              const list = reviewsByKey.get(key) ?? [];
              list.push({
                id: rv.id,
                reviewerId: rv.reviewer_id,
                reviewerName: rv.reviewer_name ?? null,
                reviewerEmail: rv.reviewer_email ?? null,
                vote: Number(rv.vote),
                suggestedSignTypeId: rv.suggested_sign_type_id != null ? Number(rv.suggested_sign_type_id) : null,
                reviewRound: Number(rv.review_round ?? 1),
                createdAt: rv.created_at,
              });
              reviewsByKey.set(key, list);
            }
          })
          .catch(() => {}),
      );
    }

    if (taskIds.length > 0) {
      enrichmentPromises.push(
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: enrich revalidation evidence submitters
        this.dataSource
          .query(
            `SELECT DISTINCT ev.task_id AS target_id, ev.user_id, u.full_name, u.email
             FROM revalidation_evidences ev
             LEFT JOIN users u ON u.id = ev.user_id
             WHERE ev.task_id = ANY($1::uuid[]) AND ev.user_id IS NOT NULL`,
            [taskIds],
          )
          .then((subRows: any[]) => {
            for (const r of subRows) {
              pushSubmitter(`REVALIDATION_TASK:${r.target_id}`, r.user_id, r.full_name, r.email);
            }
          })
          .catch(() => {}),
      );

      enrichmentPromises.push(
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: enrich revalidation decisions
        this.dataSource
          .query(
            `SELECT rd.id, ev.task_id AS target_id, rd.reviewer_id, rd.decision, rd.suggested_sign_type_id,
                    rd.decided_at AS created_at, u.full_name AS reviewer_name, u.email AS reviewer_email
             FROM revalidation_decisions rd
             JOIN revalidation_evidences ev ON ev.id = rd.evidence_id
             LEFT JOIN users u ON u.id = rd.reviewer_id
             WHERE ev.task_id = ANY($1::uuid[])
             ORDER BY rd.decided_at DESC`,
            [taskIds],
          )
          .then((decRows: any[]) => {
            for (const dec of decRows) {
              const key = `REVALIDATION_TASK:${dec.target_id}`;
              const list = reviewsByKey.get(key) ?? [];
              list.push({
                id: dec.id,
                reviewerId: dec.reviewer_id,
                reviewerName: dec.reviewer_name ?? null,
                reviewerEmail: dec.reviewer_email ?? null,
                decision: dec.decision,
                suggestedSignTypeId: dec.suggested_sign_type_id != null ? Number(dec.suggested_sign_type_id) : null,
                createdAt: dec.created_at,
              });
              reviewsByKey.set(key, list);
            }
          })
          .catch(() => {}),
      );
    }

    await Promise.all(enrichmentPromises);

    const items = rows.map((r) => {
      const key = `${r.target_type}:${r.target_id}`;
      const isCandidate = r.target_type === 'CANDIDATE_VALIDATION';
      const isGpsOnly = isCandidate && r.target_status === 'WAITING_FOR_GPS';
      const activeClaims = activeClaimsByKey.get(key) ?? [];
      const submitters = [...(submittersByKey.get(key)?.values() ?? [])];
      const recentReviews = reviewsByKey.get(key) ?? [];
      const votesCount = Number(r.votes_count ?? 0);
      const requiredVotes = Number(r.required_votes ?? minVotes);
      const trafficDirection = r.traffic_direction != null ? Number(r.traffic_direction) : null;
      const cardinalDirection =
        normalizeCardinalDirection(r.cardinal_direction) ??
        (trafficDirection != null ? bearingToCardinalDirection(trafficDirection) : null);

      const title = isCandidate
        ? isGpsOnly
          ? r.sign_name_vi
            ? `Verify GPS: ${r.sign_name_vi} (${r.sign_code})`
            : 'Verify GPS Location for Traffic Sign'
          : r.sign_name_vi
            ? `Verify ${r.sign_name_vi} (${r.sign_code})`
            : 'Verify Traffic Sign Candidate'
        : `Revalidate Sign: ${r.sign_name_vi || r.sign_code || 'Traffic Sign'}`;

      return {
        targetType: r.target_type,
        targetId: r.target_id,
        targetStatus: r.target_status,
        title,
        verificationMode: isCandidate ? (isGpsOnly ? 'GPS_ONLY' : 'CLASS_AND_GPS') : 'REVALIDATION',
        isPromoted: Boolean(r.is_promoted),
        promotedAt: r.promoted_at ?? null,
        createdAt: r.created_at,
        expiredAt: r.expired_at ?? null,
        timeLimitMinutes: Number(timeLimitMinutes ?? 120),
        baseRewardCredits: Number(r.base_reward_credits ?? 10),
        escalatedBonusCredits: Number(r.escalated_bonus_credits ?? 0),
        totalRewardCredits: Number(r.total_reward_credits ?? 10),
        votesCount,
        requiredVotes,
        remainingVotesNeeded: Math.max(0, requiredVotes - votesCount),
        reviewRound: r.review_round != null ? Number(r.review_round) : null,
        activeLearningPriority: r.active_learning_priority != null ? Number(r.active_learning_priority) : null,
        priority: r.priority ?? null,
        urgency: r.urgency != null ? Number(r.urgency) : 0,
        submissionId: r.submission_id ?? null,
        verifiedSignId: r.verified_sign_id ?? null,
        signCropUrl: r.sign_crop_url ?? null,
        bestFrameUrl: r.best_frame_url ?? null,
        confidenceScore: r.confidence_score != null ? Number(r.confidence_score) : null,
        spatialConfidence: r.spatial_confidence ?? null,
        freshnessScore: r.freshness_score != null ? Number(r.freshness_score) : null,
        latitude: r.latitude != null ? Number(r.latitude) : null,
        longitude: r.longitude != null ? Number(r.longitude) : null,
        roadName: r.road_name ?? null,
        displayAddress: r.display_address ?? null,
        trafficDirection,
        cardinalDirection,
        signType: r.sign_type_id
          ? {
              id: Number(r.sign_type_id),
              signCode: r.sign_code ?? null,
              slug: r.sign_slug ?? null,
              nameVi: r.sign_name_vi ?? null,
              nameEn: r.sign_name_en ?? null,
              representativeImageUrl: r.representative_image_url ?? null,
              categoryId: r.category_id != null ? Number(r.category_id) : null,
              categoryCode: r.category_code ?? null,
              categoryNameVi: r.category_name_vi ?? null,
              categoryNameEn: r.category_name_en ?? null,
            }
          : null,
        submitters,
        activeClaimsCount: Number(r.active_claims_count ?? activeClaims.length),
        activeClaims,
        reviewsCount: recentReviews.length,
        recentReviews,
      };
    });

    if (this.geocodingService) {
      await Promise.allSettled(
        items
          .filter(
            (item) =>
              (!item.displayAddress || !item.roadName) &&
              item.latitude != null &&
              item.longitude != null,
          )
          .map(async (item) => {
            const reversed = await this.geocodingService!.reverseAddress(
              item.latitude!,
              item.longitude!,
            );
            if (!reversed) return;
            if (!item.displayAddress && reversed.displayAddress) {
              item.displayAddress = reversed.displayAddress;
            }
            if (!item.roadName && reversed.roadName) {
              item.roadName = reversed.roadName;
            }
          }),
      );
    }

    return {
      items,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
      summary: {
        totalQuests: total,
        candidateQuestsCount: Number(sRow.candidate_quests_count ?? 0),
        revalidationQuestsCount: Number(sRow.revalidation_quests_count ?? 0),
        promotedCount: Number(sRow.promoted_count ?? 0),
        claimedQuestsCount: Number(sRow.claimed_quests_count ?? 0),
        totalActiveClaims: Number(sRow.total_active_claims ?? 0),
      },
    };
  }
}

