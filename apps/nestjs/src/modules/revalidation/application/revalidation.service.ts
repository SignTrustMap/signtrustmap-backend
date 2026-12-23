import { Injectable, NotFoundException, BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager, In } from 'typeorm';
import { RevalidationDecision, RevalDecision } from '../infrastructure/persistence/revalidation-decision.entity';
import { RevalidationEvidence } from '../infrastructure/persistence/revalidation-evidence.entity';
import { RevalidationTask, TaskPriority, TaskStatus } from '../infrastructure/persistence/revalidation-task.entity';
import { FreshnessRule } from '../infrastructure/persistence/freshness-rule.entity';
import { MinioStorageService } from '../../../integrations/minio/minio-storage.service';
import { WalletService } from '../../wallet/application/wallet.service';
import { TransactionType } from '../../wallet/infrastructure/persistence/credit-transaction.entity';
import { NotificationsService } from '../../notifications/notifications.service';
import { DailyTasksService } from '../../daily-tasks/daily-tasks.service';
import { randomUUID } from 'crypto';
import { AiInferenceService, EarlyClassificationResult } from '../../../integrations/ai-inference/ai-inference.service';
import { VerifiedSignOrmEntity } from '../../sign-map/infrastructure/persistence/verified-sign.orm-entity';
import { SignLifecycleEvent } from '../../sign-map/infrastructure/persistence/sign-lifecycle-event.entity';
import { VerifiedSignHistory } from '../../sign-map/infrastructure/persistence/verified-sign-history.entity';
import { ModerationCase } from '../../moderation/infrastructure/persistence/moderation-case.entity';
import { SurveyorProfile } from '../../survey/infrastructure/persistence/surveyor-profile.entity';
import { SurveyorReputationHistory } from '../../survey/infrastructure/persistence/surveyor-reputation-history.entity';
import { TrafficSignType } from '../../catalog/traffic-sign-type.entity';
import { ConsensusConfig } from '../../consensus/infrastructure/persistence/consensus-config.entity';
import { ReviewerQuestClaim, QuestClaimStatus, QuestTargetType } from '../../reviews/infrastructure/persistence/reviewer-quest-claim.entity';
import { SystemParametersService } from '../../system-parameters/system-parameters.service';
import { decodeMedia, validateFileSignature } from '../../survey/domain/media-validator';
import { MediaFileType } from '../../survey/domain/submission-contract';
import {
  bearingToCardinalDirection,
  CardinalDirection,
  normalizeCardinalDirection,
} from '../../sign-map/domain/cardinal-direction';
import { GeocodingService } from '../../geocoding/application/geocoding.service';

const DEFAULT_MIN_VOTES_REQUIRED = 1;
const DEFAULT_MAX_PROXIMITY_METERS = 50;
const DEFAULT_DAILY_SUBMISSION_LIMIT = 3;

const AI_PIPELINE_HANDOFF_EXCLUDE_CLAUSE = `NOT (
  rt.status = 'EVALUATING'
  AND EXISTS (
    SELECT 1 FROM revalidation_evidences ev
    LEFT JOIN survey_submissions ss ON ss.id = ev.submission_id
    WHERE ev.task_id = rt.id
      AND ev.submission_id IS NOT NULL
      AND (ss.status IS NULL OR ss.status NOT IN ('NO_SIGN_DETECTED', 'FAILED', 'REJECTED'))
      AND (
        NOT EXISTS (
          SELECT 1 FROM unverified_sign_candidates usc WHERE usc.submission_id = ev.submission_id
        )
        OR EXISTS (
          SELECT 1 FROM unverified_sign_candidates usc
          WHERE usc.submission_id = ev.submission_id AND usc.status != 'REJECTED'
        )
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM revalidation_evidences manual_ev
    WHERE manual_ev.task_id = rt.id
      AND manual_ev.submission_id IS NULL
  )
)`;

interface RevalDecisionRow {
  decision: string;
  reviewer_id: string;
  evidence_id: string;
  suggested_sign_type_id: number | null;
}

interface EvidenceRow {
  id: string;
  user_id: string;
  media_url?: string | null;
  evidence_type?: string;
  submitted_at?: Date | string;
  latitude?: number | string | null;
  longitude?: number | string | null;
}

export interface RevalidationConsensusSummary {
  evaluated: boolean;
  reason?: string;
  totalVotes?: number;
  minVotesRequired?: number;
  winningDecision?: string;
  voteCounts?: Record<string, number>;
  signAction?: string;
  escalatedToModeration?: boolean;
  creditedSubmitters?: number;
  creditedReviewers?: number;
  creditedReporters?: number;
  rewardPerSubmitter?: number;
  rewardPolicy?: string;
  taskId?: string;
  earlyClassification?: EarlyClassificationResult | null;
}

@Injectable()
export class RevalidationService {
  private readonly logger = new Logger(RevalidationService.name);
  constructor(
    @InjectRepository(RevalidationTask) private tasks: Repository<RevalidationTask>,
    @InjectRepository(RevalidationEvidence) private evidences: Repository<RevalidationEvidence>,
    @InjectRepository(RevalidationDecision) private decisions: Repository<RevalidationDecision>,
    private readonly dataSource: DataSource,
    private readonly storage: MinioStorageService,
    private readonly walletService: WalletService,
    private readonly notificationsService: NotificationsService,
    @Optional() @InjectRepository(FreshnessRule) private readonly freshnessRules?: Repository<FreshnessRule>,
    @Optional() private readonly dailyTasksService?: DailyTasksService,
    @Optional() private readonly aiInferenceService?: AiInferenceService,
    @Optional() @InjectRepository(VerifiedSignOrmEntity) private readonly verifiedSigns?: Repository<VerifiedSignOrmEntity>,
    @Optional() @InjectRepository(SignLifecycleEvent) private readonly lifecycleRepo?: Repository<SignLifecycleEvent>,
    @Optional() @InjectRepository(VerifiedSignHistory) private readonly signHistoryRepo?: Repository<VerifiedSignHistory>,
    @Optional() @InjectRepository(ModerationCase) private readonly moderationCases?: Repository<ModerationCase>,
    @Optional() @InjectRepository(SurveyorProfile) private readonly surveyorProfiles?: Repository<SurveyorProfile>,
    @Optional() @InjectRepository(TrafficSignType) private readonly signTypes?: Repository<TrafficSignType>,
    @Optional() @InjectRepository(ConsensusConfig) private readonly consensusConfigs?: Repository<ConsensusConfig>,
    @Optional() private readonly paramService?: SystemParametersService,
    @Optional() @InjectRepository(ReviewerQuestClaim) private readonly questClaims?: Repository<ReviewerQuestClaim>,
    @Optional() private readonly geocodingService?: GeocodingService,
    @Optional() @InjectRepository(SurveyorReputationHistory) private readonly surveyorReputationRepo?: Repository<SurveyorReputationHistory>,
  ) {}
  async listTasks(
    page = 1,
    pageSize = 20,
    status?: string,
    sort?: string,
    spatial?: { lat: number; lon: number; radiusMeters?: number },
  ) {
    const p = Math.min(Math.max(1, page), 100000),
      ps = Math.min(Math.max(1, pageSize), 100);

    const validTaskStatuses = ['OPEN', 'EVALUATING', 'COMPLETED', 'EXPIRED', 'ESCALATED_MODERATION'];

    if (spatial && spatial.lat != null && spatial.lon != null) {
      const radius = spatial.radiusMeters ?? 5000;
      const conditions = ['vts.location IS NOT NULL', 'vts.is_deleted = FALSE'];
      const params: any[] = [spatial.lon, spatial.lat, radius];
      conditions.push(
        `ST_DWithin(vts.location::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)`,
      );

      if (status && status.toUpperCase() !== 'ALL') {
        const normStatus = status.toUpperCase();
        if (!validTaskStatuses.includes(normStatus)) {
          return { items: [], total: 0, page: p, pageSize: ps, totalPages: 0 };
        }
        conditions.push(`rt.status = $${params.length + 1}::task_status`);
        params.push(normStatus);
      } else if (!status) {
        conditions.push(`rt.status IN ('OPEN', 'EVALUATING')`);
        conditions.push(AI_PIPELINE_HANDOFF_EXCLUDE_CLAUSE);
      }

      const whereClause = 'WHERE ' + conditions.join(' AND ');
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const countRows: any[] = await this.dataSource.query(
        `SELECT COUNT(*)::int AS cnt 
         FROM revalidation_tasks rt 
         JOIN verified_traffic_signs vts ON vts.id = rt.verified_sign_id 
         ${whereClause}`,
        params,
      );
      const total = countRows[0]?.cnt ?? 0;

      const orderClause =
        sort === 'reward'
          ? 'rt.reward_credits DESC'
          : sort === 'urgency'
            ? 'rt.urgency DESC'
            : 'distance_meters ASC';

      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const rows: any[] = await this.dataSource.query(
        `SELECT rt.id,
                rt.verified_sign_id AS "signId",
                rt.reward_credits AS bounty,
                rt.reward_credits AS "rewardCredits",
                rt.urgency,
                rt.priority,
                rt.status,
                rt.expired_at AS "expiresAt",
                rt.created_at AS "createdAt",
                ST_Y(vts.location::geometry) AS lat,
                ST_X(vts.location::geometry) AS lon,
                vts.traffic_direction,
                vts.cardinal_direction,
                ST_Distance(vts.location::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography) AS distance_meters
         FROM revalidation_tasks rt
         JOIN verified_traffic_signs vts ON vts.id = rt.verified_sign_id
         ${whereClause}
         ORDER BY ${orderClause}
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, ps, (p - 1) * ps],
      );

      const items = rows.map((r) => {
        const trafficDirection =
          r.traffic_direction != null && Number.isFinite(Number(r.traffic_direction))
            ? Number(r.traffic_direction)
            : null;
        const cardinalDirection =
          normalizeCardinalDirection(r.cardinal_direction) ??
          bearingToCardinalDirection(trafficDirection);
        return {
          id: r.id,
          signId: r.signId,
          location: { lat: Number(r.lat), lon: Number(r.lon) },
          trafficDirection,
          cardinalDirection,
          urgency: Number(r.urgency ?? 0.0),
          bounty: Number(r.bounty ?? 10),
          priority: r.priority,
          status: r.status,
          expiresAt: r.expiresAt,
          distanceMeters: Math.round(Number(r.distance_meters ?? 0)),
        };
      });

      return { items, total, page: p, pageSize: ps, totalPages: Math.ceil(total / ps) };
    }

    const conditions = ['vts.location IS NOT NULL', 'vts.is_deleted = FALSE'];
    const params: any[] = [];
    let idx = 1;
    if (status && status.toUpperCase() !== 'ALL') {
      const normStatus = status.toUpperCase();
      if (!validTaskStatuses.includes(normStatus)) {
        return { items: [], total: 0, page: p, pageSize: ps, totalPages: 0 };
      }
      conditions.push(`rt.status = $${idx++}::task_status`);
      params.push(normStatus);
    } else if (!status) {
      conditions.push(`rt.status IN ('OPEN', 'EVALUATING')`);
      conditions.push(AI_PIPELINE_HANDOFF_EXCLUDE_CLAUSE);
    }
    const whereClause = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const countRows: any[] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS cnt FROM revalidation_tasks rt JOIN verified_traffic_signs vts ON vts.id = rt.verified_sign_id ${whereClause}`,
      params,
    );
    const total = countRows[0]?.cnt ?? 0;
    const orderClause =
      sort === 'reward'
        ? 'rt.reward_credits DESC'
        : sort === 'urgency'
          ? 'rt.urgency DESC'
          : 'rt.created_at DESC';

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows: any[] = await this.dataSource.query(
      `SELECT rt.*, vts.sign_type_id, vts.status AS sign_status, vts.freshness_score,
              ST_X(vts.location::geometry) AS longitude, ST_Y(vts.location::geometry) AS latitude,
              vts.traffic_direction, vts.cardinal_direction,
              vts.sign_crop_url, tst.sign_code, tst.name_en, tst.name_vi
       FROM revalidation_tasks rt
       JOIN verified_traffic_signs vts ON vts.id = rt.verified_sign_id
       LEFT JOIN traffic_sign_types tst ON tst.id = vts.sign_type_id
       ${whereClause}
       ORDER BY ${orderClause}
       LIMIT $${idx++} OFFSET $${idx}`,
      [...params, ps, (p - 1) * ps],
    );
    return { items: rows, total, page: p, pageSize: ps, totalPages: Math.ceil(total / ps) };
  }

  async listTasksInBbox(q: {
    minLat?: number;
    minLon?: number;
    maxLat?: number;
    maxLon?: number;
    status?: string;
    priority?: string;
    page?: number;
    pageSize?: number;
  }) {
    const p = Math.max(1, q.page ?? 1),
      ps = Math.min(Math.max(1, q.pageSize ?? 20), 100);
    const conditions = ['vts.location IS NOT NULL', 'vts.is_deleted = FALSE'];
    const params: any[] = [];
    let idx = 1;
    // bbox via ST_Within on verified_traffic_signs.location if coordinates provided
    if (
      q.minLon != null && q.minLat != null && q.maxLon != null && q.maxLat != null &&
      !Number.isNaN(q.minLon) && !Number.isNaN(q.minLat) && !Number.isNaN(q.maxLon) && !Number.isNaN(q.maxLat)
    ) {
      conditions.push(`ST_Within(vts.location, ST_MakeEnvelope($${idx++}, $${idx++}, $${idx++}, $${idx++}, 4326))`);
      params.push(q.minLon, q.minLat, q.maxLon, q.maxLat);
    }
    if (q.status && q.status.toUpperCase() !== 'ALL') {
      conditions.push(`rt.status = $${idx++}::task_status`);
      params.push(q.status);
    } else if (!q.status) {
      conditions.push(`rt.status IN ('OPEN', 'EVALUATING')`);
      conditions.push(AI_PIPELINE_HANDOFF_EXCLUDE_CLAUSE);
    }
    if (q.priority) {
      conditions.push(`rt.priority = $${idx++}::task_priority`);
      params.push(q.priority);
    }
    const whereClause = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const countRows: any[] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS cnt FROM revalidation_tasks rt JOIN verified_traffic_signs vts ON vts.id = rt.verified_sign_id ${whereClause}`,
      params,
    );
    const total = countRows[0]?.cnt ?? 0;
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows: any[] = await this.dataSource.query(
      `SELECT rt.*, vts.sign_type_id, vts.status AS sign_status, vts.freshness_score,
              ST_X(vts.location::geometry) AS longitude, ST_Y(vts.location::geometry) AS latitude,
              vts.traffic_direction, vts.cardinal_direction,
              vts.sign_crop_url, tst.sign_code, tst.name_en, tst.name_vi
       FROM revalidation_tasks rt
       JOIN verified_traffic_signs vts ON vts.id = rt.verified_sign_id
       LEFT JOIN traffic_sign_types tst ON tst.id = vts.sign_type_id
       ${whereClause}
       ORDER BY rt.created_at DESC
       LIMIT $${idx++} OFFSET $${idx}`,
      [...params, ps, (p - 1) * ps],
    );
    return { items: rows, total, page: p, pageSize: ps, totalPages: Math.ceil(total / ps) };
  }

  toS3Url(rawUrl?: string | null, taskId?: string): string {
    if (!rawUrl) return '';
    if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
      return rawUrl;
    }
    let objectKey = rawUrl;
    if (
      rawUrl.startsWith('file:') ||
      rawUrl.startsWith('content:') ||
      rawUrl.startsWith('device:') ||
      rawUrl.startsWith('/')
    ) {
      const clean = rawUrl.replace(/^(?:file:\/\/(?:\/)?|content:\/\/|device:\/\/)?/, '');
      const filename = clean.split('/').pop()?.split('?')[0] || `${randomUUID()}.jpg`;
      objectKey = taskId ? `revalidation/${taskId}/${filename}` : `revalidation/${filename}`;
    }
    if (this.storage && typeof this.storage.getPublicUrl === 'function') {
      return this.storage.getPublicUrl('stm-sign-crops', objectKey);
    }
    const cleanObject = objectKey.replace(/^\/+/, '');
    const cleanKey = cleanObject.startsWith('stm-sign-crops/')
      ? cleanObject
      : `stm-sign-crops/${cleanObject}`;
    return `https://s3.signmap.site/${cleanKey}`;
  }

  toStorageKey(rawUrl?: string | null, taskId?: string): string | null {
    if (!rawUrl) return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      try {
        const pathname = new URL(trimmed).pathname.replace(/^\/+/, '');
        if (!pathname) return null;
        return pathname.includes('/') ? pathname : `stm-sign-crops/${pathname}`;
      } catch {
        return null;
      }
    }
    let objectKey = trimmed;
    if (
      trimmed.startsWith('file:') ||
      trimmed.startsWith('content:') ||
      trimmed.startsWith('device:') ||
      trimmed.startsWith('/')
    ) {
      const clean = trimmed.replace(/^(?:file:\/\/(?:\/)?|content:\/\/|device:\/\/)?/, '');
      const filename = clean.split('/').pop()?.split('?')[0] || `${randomUUID()}.jpg`;
      objectKey = taskId ? `revalidation/${taskId}/${filename}` : `revalidation/${filename}`;
    }
    const cleanObject = objectKey.replace(/^\/+/, '');
    if (!cleanObject) return null;
    return cleanObject.startsWith('stm-sign-crops/') ? cleanObject : `stm-sign-crops/${cleanObject}`;
  }

  async getTask(id: string) {
    const t = await this.tasks.findOne({ where: { id } });
    if (!t) throw new NotFoundException('RevalidationTask ' + id + ' not found');
    let evs: any[] = [];
    if (typeof this.dataSource?.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        evs = await this.dataSource.query(
          `SELECT ev.id, ev.task_id, ev.user_id, u.full_name AS surveyor_name, u.email AS surveyor_email,
                  ev.media_url, ev.evidence_type, ev.is_live_capture, ev.accuracy_meters, ev.heading_degrees,
                  ev.submission_id, ss.status AS submission_status,
                  ev.submitted_at, ST_AsText(ev.location) AS location_wkt
           FROM revalidation_evidences ev
           LEFT JOIN users u ON u.id = ev.user_id
           LEFT JOIN survey_submissions ss ON ss.id = ev.submission_id
           WHERE ev.task_id = $1
           ORDER BY ev.submitted_at ASC`,
          [id],
        );
      } catch {}
    }
    if (evs.length === 0 && this.evidences && typeof this.evidences.createQueryBuilder === 'function') {
      try {
        evs = await this.evidences
          .createQueryBuilder('e')
          .select([
            'e.id AS id',
            'e.taskId AS task_id',
            'e.userId AS user_id',
            'e.mediaUrl AS media_url',
            'e.evidenceType AS evidence_type',
            'e.submittedAt AS submitted_at',
            'ST_AsText(e.location) AS location_wkt',
          ])
          .where('e.taskId = :id', { id })
          .orderBy('e.submittedAt', 'ASC')
          .getRawMany();
      } catch {}
    }
    if (evs.length === 0 && typeof this.dataSource?.query === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      evs = await this.dataSource.query(
        'SELECT id, task_id, user_id, media_url, evidence_type, submitted_at, ST_AsText(location) as location_wkt FROM revalidation_evidences WHERE task_id=$1 ORDER BY submitted_at ASC',
        [id],
      );
    }

    const evidenceIds = evs.map((e: any) => e.id);
    const decisionsMap = new Map<string, any[]>();
    if (evidenceIds.length > 0 && typeof this.dataSource?.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const dRows: any[] = await this.dataSource.query(
          `SELECT rd.id, rd.evidence_id, rd.reviewer_id, u.full_name AS reviewer_name, u.email AS reviewer_email,
                  rd.decision, rd.suggested_sign_type_id, rd.note, rd.decided_at,
                  tst.sign_code AS suggested_sign_code, tst.name_vi AS suggested_sign_name
           FROM revalidation_decisions rd
           LEFT JOIN users u ON u.id = rd.reviewer_id
           LEFT JOIN traffic_sign_types tst ON tst.id = rd.suggested_sign_type_id
           WHERE rd.evidence_id = ANY($1::uuid[])
           ORDER BY rd.decided_at ASC`,
          [evidenceIds],
        );
        for (const row of dRows) {
          const revId = row.reviewer_id;
          const revName = row.reviewer_name || (revId ? `Reviewer #${revId.slice(0, 8)}` : 'Reviewer');
          const revEmail = row.reviewer_email || null;
          const decisionObj = {
            id: row.id,
            evidenceId: row.evidence_id,
            reviewerId: revId,
            reviewer_id: revId,
            reviewerName: revName,
            reviewer_name: revName,
            reviewerEmail: revEmail,
            reviewer_email: revEmail,
            reviewer: revId ? { id: revId, fullName: revName, email: revEmail } : null,
            decision: row.decision,
            suggestedSignTypeId: row.suggested_sign_type_id != null ? Number(row.suggested_sign_type_id) : null,
            suggestedSignCode: row.suggested_sign_code,
            suggestedSignName: row.suggested_sign_name,
            note: row.note,
            decidedAt: row.decided_at,
          };
          if (!decisionsMap.has(row.evidence_id)) {
            decisionsMap.set(row.evidence_id, []);
          }
          decisionsMap.get(row.evidence_id)!.push(decisionObj);
        }
      } catch {}
    }

    const evsWithS3 = evs.map((e) => {
      const surveyorId = e.user_id || e.userId;
      const surveyorName = e.surveyor_name || (surveyorId ? `Surveyor #${surveyorId.slice(0, 8)}` : null);
      const surveyorEmail = e.surveyor_email || null;
      const surveyorObj = surveyorId ? { id: surveyorId, fullName: surveyorName, email: surveyorEmail } : null;
      const decisions = decisionsMap.get(e.id) || [];

      return {
        ...e,
        userId: surveyorId,
        user_id: surveyorId,
        surveyorId,
        surveyor_id: surveyorId,
        surveyorName,
        surveyor_name: surveyorName,
        surveyorEmail,
        surveyor_email: surveyorEmail,
        surveyor: surveyorObj,
        user: surveyorObj,
        submissionId: e.submission_id ?? e.submissionId ?? null,
        submission_id: e.submission_id ?? e.submissionId ?? null,
        submissionStatus: e.submission_status ?? e.submissionStatus ?? null,
        submission_status: e.submission_status ?? e.submissionStatus ?? null,
        media_url: this.toS3Url(e.media_url, e.task_id),
        mediaUrl: this.toS3Url(e.media_url, e.task_id),
        decisions,
      };
    });

    let location: { lat: number; lon: number } | null = null;
    let displayAddress: string | null = null;
    let roadName: string | null = null;
    let trafficDirection: number | null = null;
    let cardinalDirection: CardinalDirection | null = null;
    try {
      let sRow: any = null;
      if (this.verifiedSigns && typeof this.verifiedSigns.createQueryBuilder === 'function') {
        try {
          sRow = await this.verifiedSigns
            .createQueryBuilder('s')
            .select('ST_Y(s.location::geometry)', 'lat')
            .addSelect('ST_X(s.location::geometry)', 'lon')
            .addSelect('s.displayAddress', 'display_address')
            .addSelect('s.roadName', 'road_name')
            .addSelect('s.trafficDirection', 'traffic_direction')
            .addSelect('s.cardinalDirection', 'cardinal_direction')
            .where('s.id = :signId', { signId: t.verifiedSignId })
            .getRawOne();
        } catch {}
      }
      if (!sRow && typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const sRows: any[] = await this.dataSource.query(
          'SELECT ST_Y(location::geometry) as lat, ST_X(location::geometry) as lon, display_address, road_name, traffic_direction, cardinal_direction FROM verified_traffic_signs WHERE id=$1',
          [t.verifiedSignId],
        );
        if (sRows.length) sRow = sRows[0];
      }
      if (sRow) {
        if (sRow.lat != null && sRow.lon != null) {
          location = { lat: Number(sRow.lat), lon: Number(sRow.lon) };
        }
        if (typeof sRow.display_address === 'string' && sRow.display_address.trim()) {
          displayAddress = sRow.display_address.trim();
        }
        if (typeof sRow.road_name === 'string' && sRow.road_name.trim()) {
          roadName = sRow.road_name.trim();
        }
        if (sRow.traffic_direction != null && Number.isFinite(Number(sRow.traffic_direction))) {
          trafficDirection = Number(sRow.traffic_direction);
        }
        cardinalDirection =
          normalizeCardinalDirection(sRow.cardinal_direction) ??
          bearingToCardinalDirection(trafficDirection);
      }
    } catch {}

    if ((!displayAddress || !roadName) && location && this.geocodingService) {
      const reversed = await this.geocodingService.reverseAddress(location.lat, location.lon);
      if (reversed) {
        if (!displayAddress && reversed.displayAddress) {
          displayAddress = reversed.displayAddress;
        }
        if (!roadName && reversed.roadName) {
          roadName = reversed.roadName;
        }
      }
    }

    const latestEv = evsWithS3.length > 0 ? evsWithS3[evsWithS3.length - 1] : null;
    const assignedSurveyor = latestEv?.surveyorName || 'Cộng đồng';

    return {
      ...t,
      bounty: t.rewardCredits,
      location,
      displayAddress,
      roadName,
      trafficDirection,
      cardinalDirection,
      assignedSurveyor,
      surveyorName: latestEv?.surveyorName || null,
      surveyorId: latestEv?.surveyorId || null,
      surveyor: latestEv?.surveyor || null,
      evidences: evsWithS3,
    };
  }
  /**
   * Resolve and validate a reviewer/surveyor quest claim for a revalidation task.
   * Rejects expired claims with reputation penalty, blocks claims held by another reviewer,
   * and when `requireClaim` is true enforces that the caller holds an active claimed quest.
   */
  private async resolveRevalidationQuestClaim(
    userId: string,
    taskId: string,
    questClaimId: string | undefined,
    requireClaim: boolean,
  ): Promise<ReviewerQuestClaim | null> {
    if (!this.questClaims) {
      return null;
    }

    let matchedClaim: ReviewerQuestClaim | null = null;
    if (questClaimId) {
      matchedClaim = await this.questClaims.findOne({
        where: { id: questClaimId, reviewerId: userId },
      });
      if (!matchedClaim) {
        throw new NotFoundException(`Quest claim '${questClaimId}' not found.`);
      }
      if (
        (matchedClaim.targetType && matchedClaim.targetType !== QuestTargetType.REVALIDATION_TASK) ||
        matchedClaim.targetId !== taskId
      ) {
        throw new BadRequestException(
          `Quest claim '${questClaimId}' does not match revalidation task '${taskId}'.`,
        );
      }
    } else {
      matchedClaim = await this.questClaims.findOne({
        where: {
          targetType: QuestTargetType.REVALIDATION_TASK,
          targetId: taskId,
          reviewerId: userId,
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

      if (new Date() > new Date(matchedClaim.expiresAt)) {
        matchedClaim.status = QuestClaimStatus.EXPIRED;
        matchedClaim.penaltyApplied = true;
        const penaltyScore = this.paramService
          ? await this.paramService.getNumber('reviewer.quest_timeout_penalty_score', 5.0)
          : 5.0;
        matchedClaim.penaltyNotes = `Quest expired uncompleted after ${matchedClaim.timeLimitMinutes} minutes. Penalty: -${penaltyScore} score.`;
        await this.questClaims.save(matchedClaim);

        try {
          if (this.dataSource && typeof this.dataSource.query === 'function') {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            await this.dataSource.query(
              `UPDATE reviewer_profiles 
               SET reliability_score = GREATEST(0, reliability_score - $1),
                   updated_at = NOW()
               WHERE user_id = $2`,
              [penaltyScore, userId],
            );
          }
        } catch (e: any) {
          this.logger.warn(`Failed to penalize reviewer ${userId}: ${e?.message}`);
        }

        throw new BadRequestException('Quest claim has expired. You cannot submit late results.');
      }

      return matchedClaim;
    }

    const otherActiveClaim = await this.questClaims.findOne({
      where: {
        targetType: QuestTargetType.REVALIDATION_TASK,
        targetId: taskId,
        status: QuestClaimStatus.CLAIMED,
      },
    });
    if (
      otherActiveClaim &&
      otherActiveClaim.reviewerId !== userId &&
      new Date(otherActiveClaim.expiresAt) > new Date()
    ) {
      throw new ConflictException('This revalidation task is currently claimed by another reviewer.');
    }

    if (requireClaim) {
      throw new ForbiddenException('You can only review signs that you have accepted a quest for.');
    }

    return null;
  }

  private async completeRevalidationQuestClaim(matchedClaim: ReviewerQuestClaim | null): Promise<void> {
    if (!matchedClaim || matchedClaim.status !== QuestClaimStatus.CLAIMED || !this.questClaims) {
      return;
    }
    try {
      matchedClaim.status = QuestClaimStatus.COMPLETED;
      matchedClaim.completedAt = new Date();
      await this.questClaims.save(matchedClaim);
    } catch (err: any) {
      this.logger.warn(`Failed to mark revalidation quest claim ${matchedClaim.id} completed: ${err?.message}`);
    }
  }

  private async releaseRemainingRevalidationQuestClaims(taskId: string): Promise<void> {
    if (!this.questClaims || typeof this.questClaims.update !== 'function') {
      return;
    }
    try {
      await this.questClaims.update(
        {
          targetType: QuestTargetType.REVALIDATION_TASK,
          targetId: taskId,
          status: QuestClaimStatus.CLAIMED,
        },
        {
          status: QuestClaimStatus.ABANDONED,
          penaltyApplied: false,
          penaltyNotes: 'Quest closed after consensus was reached.',
        },
      );
    } catch (err: any) {
      this.logger.warn(`Failed to release remaining quest claims for revalidation task ${taskId}: ${err?.message}`);
    }
  }

  private assertDecision(v: string): RevalDecision {
    const allowed = Object.values(RevalDecision);
    if (!allowed.includes(v as RevalDecision)) throw new BadRequestException('decision must be one of ' + allowed.join(', ') + ', got "' + v + '"');
    return v as RevalDecision;
  }

  /**
   * Scenario #3 — on-site evidence submission with PostGIS proximity
   * guardrail and a daily per-task rate limit (see plan §3 & §6.1).
   */
  async submitEvidence(
    taskId: string,
    userId: string,
    dto: {
      mediaUrl?: string;
      latitude: number;
      longitude: number;
      capturedAt?: string;
      evidenceType?: string;
      isLiveCapture?: boolean;
      accuracyMeters?: number;
      headingDegrees?: number;
      confirmedSignId?: string;
      questClaimId?: string;
    },
    file?: Express.Multer.File,
  ) {
    const task = await this.tasks.findOne({ where: { id: taskId } });
    if (!task) throw new NotFoundException('RevalidationTask ' + taskId + ' not found');
    if (task.status !== TaskStatus.OPEN && task.status !== TaskStatus.EVALUATING) throw new BadRequestException('Task ' + taskId + ' is not open for new evidence (status=' + task.status + ')');
    const lat = dto.latitude, lon = dto.longitude;
    if (typeof lat !== 'number' || typeof lon !== 'number' || lat < -90 || lat > 90 || lon < -180 || lon > 180) throw new BadRequestException('Invalid latitude/longitude');

    // Quest Claim Guard & Strict Timeout Check (optional for surveyor evidence submission)
    const matchedClaim = await this.resolveRevalidationQuestClaim(userId, taskId, dto.questClaimId, false);

    // ---- GPS proximity guardrail (PostGIS) ----
    const { maxProximityMeters } = await this.resolveRuleLimits(task);
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const distanceRows: any[] = await this.dataSource.query(
      `SELECT ST_DistanceSphere(
                ST_SetSRID(ST_MakePoint($1, $2), 4326),
                vts.location
              ) AS distance_meters
       FROM revalidation_tasks rt
       JOIN verified_traffic_signs vts ON vts.id = rt.verified_sign_id
       WHERE rt.id = $3`,
      [lon, lat, taskId],
    );
    const distanceMeters = distanceRows.length > 0 ? Number(distanceRows[0].distance_meters) : null;
    if (distanceMeters == null || Number.isNaN(distanceMeters)) throw new BadRequestException('Cannot verify distance: target sign has no location');
    if (distanceMeters > maxProximityMeters) {
      throw new BadRequestException(`Submitted evidence is too far from target sign (distance: ${Math.round(distanceMeters)}m, max allowed: ${maxProximityMeters}m)`);
    }

    // ---- Issue B: Ambiguous nearby signs detection (e.g. multiple similar signs within 50m) ----
    if (this.dataSource?.query) {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const targetSignRows: any[] = await this.dataSource.query(
        `SELECT id, sign_type_id FROM verified_traffic_signs WHERE id = $1`,
        [task.verifiedSignId],
      );
      const targetSignTypeId = targetSignRows[0]?.sign_type_id;

      if (targetSignTypeId != null) {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const nearbySimilarRows: any[] = await this.dataSource.query(
          `SELECT vts.id, tst.sign_code, vts.sign_type_id,
                  ST_DistanceSphere(vts.location, ST_SetSRID(ST_MakePoint($1, $2), 4326)) AS distance_meters
           FROM verified_traffic_signs vts
           LEFT JOIN traffic_sign_types tst ON tst.id = vts.sign_type_id
           WHERE vts.id <> $3
             AND vts.is_deleted = FALSE
             AND vts.sign_type_id = $4
             AND vts.status IN ('ACTIVE', 'STALE')
             AND ST_DWithin(vts.location::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, 50.0)
           ORDER BY distance_meters ASC`,
          [lon, lat, task.verifiedSignId, targetSignTypeId],
        );

        if (nearbySimilarRows.length > 0 && String(dto.confirmedSignId) !== String(task.verifiedSignId)) {
          throw new HttpException(
            {
              statusCode: HttpStatus.CONFLICT,
              message: `Multiple similar traffic signs found within 50m radius. Human target confirmation is required to avoid misattribution.`,
              error: 'AMBIGUOUS_TARGET_SIGN',
              targetSignId: task.verifiedSignId,
              candidates: [
                { id: task.verifiedSignId, distanceMeters: Math.round(distanceMeters) },
                ...nearbySimilarRows.map((r) => ({
                  id: r.id,
                  signCode: r.sign_code,
                  distanceMeters: Math.round(Number(r.distance_meters)),
                })),
              ],
            },
            HttpStatus.CONFLICT,
          );
        }
      }
    }

    // ---- Daily submission limit (anti spam / sybil bounty abuse) ----
    const { dailySubmissionLimit } = await this.resolveRuleLimits(task);
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const recentRows: any[] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS cnt
       FROM revalidation_evidences
       WHERE task_id = $1 AND submitted_at >= now() - interval '24 hours'`,
      [taskId],
    );
    const recentCount = recentRows[0]?.cnt ?? 0;
    if (recentCount >= dailySubmissionLimit) {
      throw new HttpException(`Daily submission limit of ${dailySubmissionLimit} evidences per task exceeded (last 24h: ${recentCount})`, HttpStatus.TOO_MANY_REQUESTS);
    }

    // ---- Duplicate submission guard for same surveyor on same task (unless previous evidence was marked UNCLEAR/INVALID or its AI submission failed/found no sign/was rejected) ----
    if (typeof this.dataSource?.query === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const dupRows: any[] = await this.dataSource.query(
        `SELECT ev.id
         FROM revalidation_evidences ev
         LEFT JOIN survey_submissions ss ON ss.id = ev.submission_id
         WHERE ev.task_id = $1
           AND ev.user_id = $2
           AND (ev.submission_id IS NULL OR ss.status IS NULL OR ss.status NOT IN ('NO_SIGN_DETECTED', 'FAILED', 'REJECTED'))
           AND (
             ev.submission_id IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM unverified_sign_candidates usc WHERE usc.submission_id = ev.submission_id
             )
             OR EXISTS (
               SELECT 1 FROM unverified_sign_candidates usc
               WHERE usc.submission_id = ev.submission_id AND usc.status != 'REJECTED'
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM revalidation_decisions rd
             WHERE rd.evidence_id = ev.id AND rd.decision IN ('UNCLEAR', 'INVALID')
           )
         LIMIT 1`,
        [taskId, userId],
      );
      if (Array.isArray(dupRows) && dupRows.length > 0) {
        throw new ConflictException(
          'You have already submitted active evidence for this revalidation task (duplicate submission rejected)',
        );
      }
    }

    const evidenceType = dto.evidenceType === 'REMOVED'
      ? 'REMOVED'
      : dto.evidenceType === 'CHANGED'
        ? 'CHANGED'
        : 'STILL_ACTIVE';

    let mediaUrl: string | null = dto.mediaUrl?.trim() ? dto.mediaUrl.trim() : null;
    let storageKey: string | null = null;
    if (file) {
      const maxEvidenceMb = this.paramService
        ? await this.paramService.getNumber('revalidation.max_evidence_size_mb', 20)
        : 20;
      const maxEvidenceBytes = Math.max(1, maxEvidenceMb) * 1024 * 1024;
      if (!file.buffer || file.size <= 0 || file.size > maxEvidenceBytes) {
        throw new BadRequestException(
          `Evidence file size is invalid. Allowed range: 1 byte to ${maxEvidenceMb} MB.`,
        );
      }
      const sigResult = validateFileSignature(MediaFileType.IMAGE, file.buffer);
      if (!sigResult.valid) {
        throw new BadRequestException(
          sigResult.error ?? 'Uploaded evidence file is not a valid image signature (JPEG, PNG, WebP, HEIF)',
        );
      }
      const decodeResult = decodeMedia(MediaFileType.IMAGE, file.buffer);
      if (!decodeResult.valid) {
        throw new BadRequestException(
          decodeResult.error ?? 'Uploaded evidence image is corrupted or cannot be decoded',
        );
      }
      const key = 'revalidation/' + taskId + '/' + randomUUID() + '-' + file.originalname;
      await this.storage.putObject('stm-sign-crops', key, file.buffer, file.mimetype);
      storageKey = `stm-sign-crops/${key}`;
      mediaUrl = this.toS3Url(key, taskId);
    } else if (mediaUrl) {
      storageKey = this.toStorageKey(mediaUrl, taskId);
      mediaUrl = this.toS3Url(mediaUrl, taskId);
    }
    if (!mediaUrl && evidenceType === 'CHANGED') {
      throw new BadRequestException('Provide mediaUrl or upload a file');
    }
    const id = randomUUID();
    const submissionId: string | null = evidenceType === 'CHANGED' && storageKey ? randomUUID() : null;
    let effectiveRecentCount = recentCount;
    await this.dataSource.transaction(async (manager) => {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const lockedTasks: any[] = await manager.query(
        `SELECT status
         FROM revalidation_tasks
         WHERE id = $1
         FOR UPDATE`,
        [taskId],
      );
      if (!lockedTasks[0]) throw new NotFoundException('RevalidationTask ' + taskId + ' not found');
      if (![TaskStatus.OPEN, TaskStatus.EVALUATING].includes(lockedTasks[0].status)) {
        throw new BadRequestException('Task ' + taskId + ' is not open for new evidence (status=' + lockedTasks[0].status + ')');
      }
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const lockedRecentRows: any[] = await manager.query(
        `SELECT COUNT(*)::int AS cnt
         FROM revalidation_evidences
         WHERE task_id = $1 AND submitted_at >= now() - interval '24 hours'`,
        [taskId],
      );
      const lockedRecentCount = Number(lockedRecentRows[0]?.cnt ?? 0);
      effectiveRecentCount = lockedRecentCount;
      if (lockedRecentCount >= dailySubmissionLimit) {
        throw new HttpException(
          `Daily submission limit of ${dailySubmissionLimit} evidences per task exceeded (last 24h: ${lockedRecentCount})`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      // Re-check duplicate active evidence inside FOR UPDATE lock to prevent parallel double-submit race conditions
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const lockedDupRows: any[] = await manager.query(
        `SELECT ev.id
         FROM revalidation_evidences ev
         LEFT JOIN survey_submissions ss ON ss.id = ev.submission_id
         WHERE ev.task_id = $1
           AND ev.user_id = $2
           AND (ev.submission_id IS NULL OR ss.status IS NULL OR ss.status NOT IN ('NO_SIGN_DETECTED', 'FAILED', 'REJECTED'))
           AND (
             ev.submission_id IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM unverified_sign_candidates usc WHERE usc.submission_id = ev.submission_id
             )
             OR EXISTS (
               SELECT 1 FROM unverified_sign_candidates usc
               WHERE usc.submission_id = ev.submission_id AND usc.status != 'REJECTED'
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM revalidation_decisions rd
             WHERE rd.evidence_id = ev.id AND rd.decision IN ('UNCLEAR', 'INVALID')
           )
         LIMIT 1`,
        [taskId, userId],
      );
      if (Array.isArray(lockedDupRows) && lockedDupRows.some((row) => row?.id != null)) {
        throw new ConflictException(
          'You have already submitted active evidence for this revalidation task (duplicate submission rejected)',
        );
      }
      if (submissionId && storageKey) {
        const cardinalDirection = bearingToCardinalDirection(
          dto.headingDegrees != null ? Number(dto.headingDegrees) : null,
        );
        const parsedCapturedAt = dto.capturedAt ? new Date(dto.capturedAt) : null;
        const capturedAt =
          parsedCapturedAt && !Number.isNaN(parsedCapturedAt.getTime())
            ? parsedCapturedAt
            : new Date();
        const submissionNote = `Revalidation CHANGED evidence (task=${taskId}, sign=${task.verifiedSignId}, evidence=${id}) GPS: ${lat}, ${lon}`;
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await manager.query(
          `INSERT INTO survey_submissions
             (id, surveyor_id, submission_type, status, captured_at, coordinate_source, cardinal_direction, note)
           VALUES ($1, $2, 'SINGLE_IMAGE'::submission_type, 'QUEUED'::submission_status, $3, 'DEVICE_GPS'::coordinate_source, $4, $5)`,
          [submissionId, userId, capturedAt, cardinalDirection, submissionNote],
        );
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await manager.query(
          `INSERT INTO submission_media_files
             (id, submission_id, media_type, file_url, file_size_bytes)
           VALUES ($1, $2, 'IMAGE'::media_file_type, $3, $4)`,
          [randomUUID(), submissionId, storageKey, file ? String(file.size) : null],
        );
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await manager.query(
          `INSERT INTO submission_status_history
             (submission_id, old_status, new_status, note)
           VALUES ($1, NULL, 'QUEUED'::submission_status, $2)`,
          [submissionId, `Queued from revalidation CHANGED evidence for task ${taskId}`],
        );
      }
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await manager.query(
        `INSERT INTO revalidation_evidences
           (id, task_id, user_id, media_url, location, evidence_type, is_live_capture, accuracy_meters, heading_degrees, submission_id)
         VALUES ($1, $2, $3, $4, ST_SetSRID(ST_MakePoint($5, $6), 4326), $7, $8, $9, $10, $11)`,
        [
          id,
          taskId,
          userId,
          mediaUrl,
          lon,
          lat,
          evidenceType,
          Boolean(dto.isLiveCapture),
          dto.accuracyMeters != null ? Number(dto.accuracyMeters) : null,
          dto.headingDegrees != null ? Number(dto.headingDegrees) : null,
          submissionId,
        ],
      );
      if (lockedTasks[0].status === TaskStatus.OPEN) {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await manager.query(
          `UPDATE revalidation_tasks
           SET status = 'EVALUATING'
           WHERE id = $1 AND status = 'OPEN'`,
          [taskId],
        );
      }
    });
    if (this.dailyTasksService) {
      this.dailyTasksService.recordProgress(userId, 'REVALIDATE', 1).catch(() => {});
    }

    // Complete active bounty quest claim if applicable
    await this.completeRevalidationQuestClaim(matchedClaim);

    if (submissionId) {
      this.logger.log(
        `Queued CHANGED revalidation evidence ${id} on task ${taskId} into AI pipeline as submission ${submissionId} (${storageKey})`,
      );
    }

    const saved = await this.evidences.findOne({ where: { id } });
    return {
      ...(saved ?? { id, taskId, userId, mediaUrl, evidenceType, latitude: lat, longitude: lon, submissionId }),
      mediaUrl,
      latitude: lat,
      longitude: lon,
      evidenceType,
      submissionId,
      isLiveCapture: Boolean(dto.isLiveCapture),
      accuracyMeters: dto.accuracyMeters != null ? Number(dto.accuracyMeters) : null,
      headingDegrees: dto.headingDegrees != null ? Number(dto.headingDegrees) : null,
      distanceMeters: Math.round(distanceMeters * 100) / 100,
      maxProximityMeters,
      dailySubmissionLimit,
      remainingDailySubmissions: Math.max(0, dailySubmissionLimit - (effectiveRecentCount + 1)),
    };
  }

  /**
   * Pre-flight GPS proximity check to determine if surveyor is eligible to trigger live camera capture on-site.
   * Mirrors geofencing behavior of attendance/check-in applications.
   */
  async checkInEligibility(
    taskId: string,
    userId: string,
    dto: { latitude: number; longitude: number; accuracyMeters?: number },
  ) {
    const task = await this.tasks.findOne({ where: { id: taskId } });
    if (!task) throw new NotFoundException(`RevalidationTask ${taskId} not found`);

    const isOpen = [TaskStatus.OPEN, TaskStatus.EVALUATING].includes(task.status as any);
    if (!isOpen) {
      return {
        eligible: false,
        taskId,
        taskStatus: task.status,
        canCaptureLive: false,
        isWithinProximity: false,
        distanceMeters: null,
        maxProximityMeters: null,
        remainingDistanceMeters: null,
        dailyLimitReached: false,
        remainingSubmissionsToday: 0,
        message: `Nhiệm vụ #${taskId} hiện không nhận bằng chứng mới (trạng thái: ${task.status}).`,
      };
    }

    const { maxProximityMeters, dailySubmissionLimit } = await this.resolveRuleLimits(task);

    // Compute PostGIS spherical distance to target traffic sign
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const distanceRows: any[] = await this.dataSource.query(
      `SELECT ST_DistanceSphere(
                ST_SetSRID(ST_MakePoint($1, $2), 4326),
                vts.location
              ) AS distance_meters,
              ST_Y(vts.location::geometry) AS target_lat,
              ST_X(vts.location::geometry) AS target_lon,
              vts.id AS verified_sign_id
       FROM revalidation_tasks rt
       JOIN verified_traffic_signs vts ON vts.id = rt.verified_sign_id
       WHERE rt.id = $3`,
      [dto.longitude, dto.latitude, taskId],
    );

    if (distanceRows.length === 0 || distanceRows[0].distance_meters == null) {
      throw new BadRequestException('Target traffic sign has no valid geographic coordinates');
    }

    const distanceMeters = Math.round(Number(distanceRows[0].distance_meters) * 10) / 10;
    const isWithinProximity = distanceMeters <= maxProximityMeters;
    const remainingDistanceMeters = Math.max(0, Math.round((distanceMeters - maxProximityMeters) * 10) / 10);

    // Check daily submission limit in the last 24 hours
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const recentRows: any[] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS cnt
       FROM revalidation_evidences
       WHERE task_id = $1 AND submitted_at >= now() - interval '24 hours'`,
      [taskId],
    );
    const recentCount = Number(recentRows[0]?.cnt ?? 0);
    const dailyLimitReached = recentCount >= dailySubmissionLimit;
    const remainingSubmissionsToday = Math.max(0, dailySubmissionLimit - recentCount);

    const eligible = isWithinProximity && !dailyLimitReached;

    let message = '';
    if (dailyLimitReached) {
      message = `Nhiệm vụ này đã đạt giới hạn nộp bằng chứng trong 24h (${recentCount}/${dailySubmissionLimit} lượt).`;
    } else if (isWithinProximity) {
      message = `Vị trí hợp lệ để chụp ảnh tại hiện trường (cách biển báo ${distanceMeters}m <= ${maxProximityMeters}m).`;
    } else {
      message = `Bạn đang cách biển báo ${distanceMeters}m. Vui lòng di chuyển lại gần thêm ${remainingDistanceMeters}m (tối đa ${maxProximityMeters}m) để mở máy ảnh.`;
    }

    return {
      eligible,
      canCaptureLive: eligible,
      taskId,
      signId: distanceRows[0].verified_sign_id,
      taskStatus: task.status,
      distanceMeters,
      maxProximityMeters,
      isWithinProximity,
      remainingDistanceMeters,
      dailyLimitReached,
      recentSubmissionsCount: recentCount,
      dailySubmissionLimit,
      remainingSubmissionsToday,
      targetLocation: {
        lat: Number(distanceRows[0].target_lat),
        lon: Number(distanceRows[0].target_lon),
      },
      surveyorLocation: {
        lat: dto.latitude,
        lon: dto.longitude,
      },
      accuracyMeters: dto.accuracyMeters != null ? Number(dto.accuracyMeters) : null,
      message,
    };
  }
  async listEvidencesForTask(taskId: string) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(taskId);
    if (!isUuid) return [];
    const task = await this.tasks.findOne({ where: { id: taskId } });
    if (!task) {
      const signTasks = await this.tasks.findOne({ where: { verifiedSignId: taskId } });
      if (signTasks) {
        return this.listEvidencesForSign(taskId);
      }
      throw new NotFoundException('RevalidationTask ' + taskId + ' not found');
    }
    let rows: any[] = [];
    if (typeof this.dataSource?.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        rows = await this.dataSource.query(
          `SELECT ev.id, ev.task_id, ev.user_id, u.full_name AS surveyor_name, u.email AS surveyor_email,
                  ev.media_url, ev.evidence_type, ev.is_live_capture, ev.accuracy_meters, ev.heading_degrees,
                  ev.submission_id, ss.status AS submission_status,
                  ev.submitted_at, ST_AsText(ev.location) as location_wkt
           FROM revalidation_evidences ev
           LEFT JOIN users u ON u.id = ev.user_id
           LEFT JOIN survey_submissions ss ON ss.id = ev.submission_id
           WHERE ev.task_id = $1
           ORDER BY ev.submitted_at ASC`,
          [taskId],
        );
      } catch {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        rows = await this.dataSource.query(
          'SELECT id, task_id, user_id, media_url, evidence_type, is_live_capture, accuracy_meters, heading_degrees, submission_id, submitted_at, ST_AsText(location) as location_wkt FROM revalidation_evidences WHERE task_id=$1 ORDER BY submitted_at ASC',
          [taskId],
        ).catch(() => []);
      }
    }
    const evIds = rows.map((r: any) => r.id);
    const decisionsMap = new Map<string, any[]>();
    if (evIds.length > 0 && typeof this.dataSource?.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const dRows: any[] = await this.dataSource.query(
          `SELECT rd.id, rd.evidence_id, rd.reviewer_id, u.full_name AS reviewer_name, u.email AS reviewer_email,
                  rd.decision, rd.suggested_sign_type_id, rd.note, rd.decided_at
           FROM revalidation_decisions rd
           LEFT JOIN users u ON u.id = rd.reviewer_id
           WHERE rd.evidence_id = ANY($1::uuid[])
           ORDER BY rd.decided_at ASC`,
          [evIds],
        );
        for (const row of dRows) {
          const revId = row.reviewer_id;
          const revName = row.reviewer_name || (revId ? `Reviewer #${revId.slice(0, 8)}` : 'Reviewer');
          const revObj = {
            id: row.id,
            evidenceId: row.evidence_id,
            reviewerId: revId,
            reviewer_id: revId,
            reviewerName: revName,
            reviewer_name: revName,
            reviewerEmail: row.reviewer_email || null,
            reviewer: revId ? { id: revId, fullName: revName, email: row.reviewer_email || null } : null,
            decision: row.decision,
            suggestedSignTypeId: row.suggested_sign_type_id,
            note: row.note,
            decidedAt: row.decided_at,
          };
          if (!decisionsMap.has(row.evidence_id)) decisionsMap.set(row.evidence_id, []);
          decisionsMap.get(row.evidence_id)!.push(revObj);
        }
      } catch {}
    }

    return rows.map((r) => {
      const survId = r.user_id;
      const survName = r.surveyor_name || (survId ? `Surveyor #${survId.slice(0, 8)}` : null);
      const survEmail = r.surveyor_email || null;
      const surveyorObj = survId ? { id: survId, fullName: survName, email: survEmail } : null;
      return {
        ...r,
        userId: survId,
        user_id: survId,
        surveyorId: survId,
        surveyor_id: survId,
        surveyorName: survName,
        surveyor_name: survName,
        surveyorEmail: survEmail,
        surveyor_email: survEmail,
        surveyor: surveyorObj,
        user: surveyorObj,
        isLiveCapture: Boolean(r.is_live_capture),
        accuracyMeters: r.accuracy_meters != null ? Number(r.accuracy_meters) : null,
        headingDegrees: r.heading_degrees != null ? Number(r.heading_degrees) : null,
        submissionId: r.submission_id ?? null,
        submission_id: r.submission_id ?? null,
        submissionStatus: r.submission_status ?? null,
        submission_status: r.submission_status ?? null,
        media_url: this.toS3Url(r.media_url, r.task_id),
        mediaUrl: this.toS3Url(r.media_url, r.task_id),
        decisions: decisionsMap.get(r.id) || [],
      };
    });
  }

  async listEvidencesForSign(signId: string) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(signId);
    if (!isUuid) return [];
    let rows: any[] = [];
    if (typeof this.dataSource?.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        rows = await this.dataSource.query(
          `SELECT ev.id, ev.task_id, ev.user_id, u.full_name AS surveyor_name, u.email AS surveyor_email,
                  ev.media_url, ev.evidence_type, ev.is_live_capture, ev.accuracy_meters, ev.heading_degrees,
                  ev.submission_id, ss.status AS submission_status,
                  ev.submitted_at, ST_AsText(ev.location) as location_wkt
           FROM revalidation_evidences ev
           JOIN revalidation_tasks rt ON rt.id = ev.task_id
           LEFT JOIN users u ON u.id = ev.user_id
           LEFT JOIN survey_submissions ss ON ss.id = ev.submission_id
           WHERE rt.verified_sign_id = $1
           ORDER BY ev.submitted_at DESC`,
          [signId],
        );
      } catch {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        rows = await this.dataSource.query(
          `SELECT ev.id, ev.task_id, ev.user_id, ev.media_url, ev.evidence_type, ev.is_live_capture, ev.accuracy_meters, ev.heading_degrees, ev.submission_id, ev.submitted_at, ST_AsText(ev.location) as location_wkt
           FROM revalidation_evidences ev
           JOIN revalidation_tasks rt ON rt.id = ev.task_id
           WHERE rt.verified_sign_id = $1
           ORDER BY ev.submitted_at DESC`,
          [signId],
        ).catch(() => []);
      }
    }
    return rows.map((r) => {
      const survId = r.user_id;
      const survName = r.surveyor_name || (survId ? `Surveyor #${survId.slice(0, 8)}` : null);
      const survEmail = r.surveyor_email || null;
      const surveyorObj = survId ? { id: survId, fullName: survName, email: survEmail } : null;
      return {
        ...r,
        userId: survId,
        user_id: survId,
        surveyorId: survId,
        surveyor_id: survId,
        surveyorName: survName,
        surveyor_name: survName,
        surveyorEmail: survEmail,
        surveyor_email: survEmail,
        surveyor: surveyorObj,
        user: surveyorObj,
        isLiveCapture: Boolean(r.is_live_capture),
        accuracyMeters: r.accuracy_meters != null ? Number(r.accuracy_meters) : null,
        headingDegrees: r.heading_degrees != null ? Number(r.heading_degrees) : null,
        submissionId: r.submission_id ?? null,
        submission_id: r.submission_id ?? null,
        submissionStatus: r.submission_status ?? null,
        submission_status: r.submission_status ?? null,
        media_url: this.toS3Url(r.media_url, r.task_id),
        mediaUrl: this.toS3Url(r.media_url, r.task_id),
      };
    });
  }

  /**
   * Scenario #3 — reviewer evidence comparison queue (paginated).
   * Only returns evidences for revalidation tasks actively claimed by the requesting reviewer,
   * excluding items the reviewer has already judged or submitted.
   */
  async listEvidenceQueue(reviewerId: string, page = 1, pageSize = 20, taskId?: string) {
    const p = Math.max(1, page), ps = Math.min(Math.max(1, pageSize), 100);
    const notVotedClause = `NOT EXISTS (
      SELECT 1 FROM revalidation_decisions mine
      WHERE mine.evidence_id = ev.id AND mine.reviewer_id = $1
    )`;
    const claimedByMeClause = `EXISTS (
      SELECT 1 FROM reviewer_quest_claims rqc
      WHERE rqc.target_id = ev.task_id
        AND rqc.target_type = 'REVALIDATION_TASK'
        AND rqc.status = 'CLAIMED'
        AND rqc.expires_at > NOW()
        AND rqc.reviewer_id = $1
    )`;
    const whereParts = [
      `rt.status IN ('OPEN', 'EVALUATING')`,
      `ev.submission_id IS NULL`,
      notVotedClause,
      claimedByMeClause,
      `(ev.user_id IS NULL OR ev.user_id != $1)`,
    ];
    const queryParams: any[] = [reviewerId];
    if (taskId) {
      queryParams.push(taskId);
      whereParts.push(`ev.task_id = $${queryParams.length}`);
    }
    const whereClause = whereParts.join(' AND ');

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const countRows: any[] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS cnt
       FROM revalidation_evidences ev
       JOIN revalidation_tasks rt ON rt.id = ev.task_id
       WHERE ${whereClause}`,
      queryParams,
    );
    const total = countRows[0]?.cnt ?? 0;
    const limitIdx = queryParams.length + 1;
    const offsetIdx = queryParams.length + 2;
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows: any[] = await this.dataSource.query(
      `SELECT
         ev.id AS evidence_id,
         ev.task_id,
         ev.user_id,
         ev.media_url,
         ev.evidence_type,
         ev.is_live_capture,
         ev.accuracy_meters,
         ev.heading_degrees,
         ev.submitted_at,
         ST_Y(ev.location::geometry) AS latitude,
         ST_X(ev.location::geometry) AS longitude,
         ST_DistanceSphere(ev.location, vts.location) AS distance_meters,
         rt.status AS task_status,
         rt.reward_credits,
         vts.id AS verified_sign_id,
         vts.sign_crop_url AS sign_crop_url,
         vts.last_verified_at AS last_verified_at,
         vts.freshness_score AS freshness_score,
         tst.sign_code AS sign_code,
         tst.name_vi AS name_vi,
         tst.name_en AS name_en,
         (SELECT COUNT(*)::int FROM revalidation_decisions dc WHERE dc.evidence_id = ev.id) AS current_vote_count
       FROM revalidation_evidences ev
       JOIN revalidation_tasks rt ON rt.id = ev.task_id
       JOIN verified_traffic_signs vts ON vts.id = rt.verified_sign_id
       LEFT JOIN traffic_sign_types tst ON tst.id = vts.sign_type_id
       WHERE ${whereClause}
       ORDER BY (
         EXISTS (
           SELECT 1 FROM reviewer_quest_claims mine_claim
           WHERE mine_claim.target_id = ev.task_id
             AND mine_claim.target_type = 'REVALIDATION_TASK'
             AND mine_claim.status = 'CLAIMED'
             AND mine_claim.expires_at > NOW()
             AND mine_claim.reviewer_id = $1
         )
       ) DESC, ev.submitted_at ASC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      [...queryParams, ps, (p - 1) * ps],
    );
    const items = rows.map((r) => ({
      evidenceId: r.evidence_id,
      taskId: r.task_id,
      verifiedSign: {
        id: r.verified_sign_id,
        signCode: r.sign_code,
        nameVi: r.name_vi,
        nameEn: r.name_en,
        signCropUrl: r.sign_crop_url,
        lastVerifiedAt: r.last_verified_at,
        freshnessScore: r.freshness_score,
      },
      evidence: {
        mediaUrl: this.toS3Url(r.media_url, r.task_id),
        evidenceType: r.evidence_type ?? 'STILL_ACTIVE',
        isLiveCapture: Boolean(r.is_live_capture),
        accuracyMeters: r.accuracy_meters != null ? Number(r.accuracy_meters) : null,
        headingDegrees: r.heading_degrees != null ? Number(r.heading_degrees) : null,
        submittedAt: r.submitted_at,
        latitude: Number(r.latitude),
        longitude: Number(r.longitude),
        distanceMeters: r.distance_meters == null ? null : Math.round(Number(r.distance_meters) * 100) / 100,
      },
      currentVoteCount: Number(r.current_vote_count) || 0,
      taskStatus: r.task_status,
      rewardCredits: r.reward_credits,
    }));
    return { items, total, page: p, pageSize: ps, totalPages: Math.ceil(total / ps) };
  }

  async voteOnEvidence(
    evidenceId: string,
    reviewerId: string,
    dto: { decision: string; suggestedSignTypeId?: number; note?: string; questClaimId?: string },
  ) {
    const ev = await this.evidences.findOne({ where: { id: evidenceId } });
    if (!ev) throw new NotFoundException('RevalidationEvidence ' + evidenceId + ' not found');
    if (ev.submissionId) {
      throw new BadRequestException(
        'This CHANGED evidence has been queued into the AI pipeline and must be reviewed through the candidate review queue',
      );
    }
    if (ev.userId === reviewerId) {
      throw new ForbiddenException('You cannot vote on your own submitted evidence');
    }

    const matchedClaim = await this.resolveRevalidationQuestClaim(reviewerId, ev.taskId, dto.questClaimId, true);

    const decision = this.assertDecision(dto.decision);
    if (dto.suggestedSignTypeId != null) {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const typeRows: any[] = await this.dataSource.query('SELECT id FROM traffic_sign_types WHERE id=$1', [dto.suggestedSignTypeId]);
      if (typeRows.length === 0) throw new BadRequestException('suggestedSignTypeId ' + dto.suggestedSignTypeId + ' does not exist');
    }
    const saved = await this.dataSource.transaction(async (manager) => {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const taskRows: any[] = await manager.query(
        `SELECT rt.status
         FROM revalidation_tasks rt
         JOIN revalidation_evidences ev ON ev.task_id = rt.id
         WHERE ev.id = $1
         FOR UPDATE OF rt`,
        [evidenceId],
      );
      if (!taskRows[0]) throw new NotFoundException('RevalidationEvidence ' + evidenceId + ' not found');
      if (![TaskStatus.OPEN, TaskStatus.EVALUATING].includes(taskRows[0].status)) {
        throw new BadRequestException('Revalidation task is closed to new votes');
      }
      const existing = await manager.findOne(RevalidationDecision, { where: { evidenceId, reviewerId } });
      if (existing) throw new BadRequestException('You have already voted on this evidence');
      const row = manager.create(RevalidationDecision, {
        evidenceId,
        reviewerId,
        decision,
        suggestedSignTypeId: dto.suggestedSignTypeId ?? null,
        note: dto.note ?? null,
        questClaimId: matchedClaim ? matchedClaim.id : (dto.questClaimId ?? null),
      } as any);
      return manager.save(RevalidationDecision, row);
    });

    await this.completeRevalidationQuestClaim(matchedClaim);
    if (this.dailyTasksService) {
      this.dailyTasksService.recordProgress(reviewerId, 'REVIEW', 1).catch(() => {});
    }
    let consensus: RevalidationConsensusSummary | null = null;
    try { consensus = await this.evaluateRevalidationConsensus(ev.taskId); }
    catch (e: any) { this.logger.warn('auto consensus failed for task ' + ev.taskId + ': ' + e?.message); }
    if (consensus?.evaluated) {
      await this.releaseRemainingRevalidationQuestClaims(ev.taskId);
    }
    return { vote: saved, consensus };
  }
  async listDecisions(evidenceId: string) {
    if (!await this.evidences.findOne({ where: { id: evidenceId } })) {
      throw new NotFoundException('RevalidationEvidence ' + evidenceId + ' not found');
    }
    let rows: any[] = [];
    if (typeof this.dataSource?.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        rows = await this.dataSource.query(
          `SELECT rd.id, rd.evidence_id, rd.reviewer_id, u.full_name AS reviewer_name, u.email AS reviewer_email,
                  rd.decision, rd.suggested_sign_type_id, rd.note, rd.decided_at,
                  tst.sign_code AS suggested_sign_code, tst.name_vi AS suggested_sign_name
           FROM revalidation_decisions rd
           LEFT JOIN users u ON u.id = rd.reviewer_id
           LEFT JOIN traffic_sign_types tst ON tst.id = rd.suggested_sign_type_id
           WHERE rd.evidence_id = $1
           ORDER BY rd.decided_at ASC`,
          [evidenceId],
        );
      } catch {}
    }
    if (rows.length === 0) {
      rows = await this.decisions.find({ where: { evidenceId }, order: { decidedAt: 'ASC' } });
    }
    return rows.map((r: any) => {
      const revId = r.reviewer_id || r.reviewerId;
      const revName = r.reviewer_name || r.reviewerName || (revId ? `Reviewer #${revId.slice(0, 8)}` : null);
      const revEmail = r.reviewer_email || r.reviewerEmail || null;
      return {
        id: r.id,
        evidenceId: r.evidence_id || r.evidenceId,
        reviewerId: revId,
        reviewer_id: revId,
        reviewerName: revName,
        reviewer_name: revName,
        reviewerEmail: revEmail,
        reviewer_email: revEmail,
        reviewer: revId ? { id: revId, fullName: revName, email: revEmail } : null,
        decision: r.decision,
        suggestedSignTypeId: r.suggested_sign_type_id != null ? Number(r.suggested_sign_type_id) : (r.suggestedSignTypeId ?? null),
        suggestedSignCode: r.suggested_sign_code || r.suggestedSignCode || null,
        suggestedSignName: r.suggested_sign_name || r.suggestedSignName || null,
        note: r.note,
        decidedAt: r.decided_at || r.decidedAt,
      };
    });
  }

  async requestEvidenceRecapture(evidenceId: string, reviewerId: string, dto: { reason: string; note?: string }) {
    const ev = await this.evidences.findOne({ where: { id: evidenceId } });
    if (!ev) throw new NotFoundException('RevalidationEvidence ' + evidenceId + ' not found');
    if (ev.submissionId) {
      throw new BadRequestException(
        'This CHANGED evidence has been queued into the AI pipeline and must be reviewed through the candidate review queue',
      );
    }
    if (ev.userId === reviewerId) {
      throw new ForbiddenException('You cannot request recapture on your own submitted evidence');
    }
    const reason = dto.reason.trim();
    const note = dto.note?.trim() || null;

    await this.dataSource.transaction(async (manager) => {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const taskRows: any[] = await manager.query(
        `SELECT rt.status
         FROM revalidation_tasks rt
         JOIN revalidation_evidences ev ON ev.task_id = rt.id
         WHERE ev.id = $1
         FOR UPDATE OF rt`,
        [evidenceId],
      );
      if (!taskRows[0]) throw new NotFoundException('RevalidationTask ' + ev.taskId + ' not found');
      if (![TaskStatus.OPEN, TaskStatus.EVALUATING].includes(taskRows[0].status)) {
        throw new BadRequestException('Revalidation task is closed to recapture requests');
      }

      const decisionRow = await manager.findOne(RevalidationDecision, { where: { evidenceId, reviewerId } });
      const updatedDecision = decisionRow ?? manager.create(RevalidationDecision, {
        evidenceId,
        reviewerId,
      } as any);
      updatedDecision.decision = RevalDecision.UNCLEAR;
      updatedDecision.note = `Recapture requested: ${reason}${note ? ' - ' + note : ''}`;
      await manager.save(RevalidationDecision, updatedDecision);
    });

    let notificationSent = false;
    if (ev.userId && this.notificationsService) {
      try {
        const msg = `Ảnh bằng chứng cho nhiệm vụ ${ev.taskId.slice(0, 8)} quá mờ hoặc khó xác thực (${reason}${note ? ': ' + note : ''}). Vui lòng chụp lại ảnh rõ nét tại vị trí biển báo.`;
        await this.notificationsService.create(
          ev.userId,
          'REVALIDATION_RECAPTURE_REQUESTED',
          'Yêu cầu chụp lại ảnh xác thực biển báo',
          msg,
          'revalidation_evidence',
          evidenceId,
        );
        notificationSent = true;
      } catch (err: any) {
        // Notification failure should not fail request
      }
    }

    if (this.dailyTasksService) {
      this.dailyTasksService.recordProgress(reviewerId, 'REVIEW', 1).catch(() => {});
    }

    let surveyorName: string | null = null;
    let surveyorEmail: string | null = null;
    let reviewerName: string | null = null;
    let reviewerEmail: string | null = null;
    if (typeof this.dataSource?.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const userRows: any[] = await this.dataSource.query(
          `SELECT id, full_name, email FROM users WHERE id = ANY($1::uuid[])`,
          [[ev.userId, reviewerId]],
        );
        for (const u of userRows) {
          if (u.id === ev.userId) {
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
      evidenceId,
      taskId: ev.taskId,
      surveyorId: ev.userId,
      surveyor_id: ev.userId,
      surveyorName: surveyorName || (ev.userId ? `Surveyor #${ev.userId.slice(0, 8)}` : null),
      surveyor_name: surveyorName || (ev.userId ? `Surveyor #${ev.userId.slice(0, 8)}` : null),
      surveyorEmail,
      surveyor: ev.userId ? { id: ev.userId, fullName: surveyorName, email: surveyorEmail } : null,
      reviewerId,
      reviewer_id: reviewerId,
      reviewerName: reviewerName || (reviewerId ? `Reviewer #${reviewerId.slice(0, 8)}` : null),
      reviewer_name: reviewerName || (reviewerId ? `Reviewer #${reviewerId.slice(0, 8)}` : null),
      reviewerEmail,
      reviewer: reviewerId ? { id: reviewerId, fullName: reviewerName, email: reviewerEmail } : null,
      reason,
      note,
      notificationSent,
    };
  }

  /**
   * Scenario #3 — automated multi-reviewer consensus.
   * Called after each vote; settles the task as soon as >= minVotesRequired
   * decisions are in and a clear majority (or a conflict) can be determined.
   */
  async evaluateRevalidationConsensus(taskId: string): Promise<RevalidationConsensusSummary> {
    const minVotes = await this.resolveMinVotesRequired();
    return this.dataSource.transaction(async (manager) => {
      const task = await this.lockTaskForConsensus(manager, taskId);
      if (![TaskStatus.OPEN, TaskStatus.EVALUATING].includes(task.status)) {
        return { evaluated: false, reason: 'TASK_FINALIZED', taskId };
      }
      const { evidenceRows, decisions } = await this.loadTaskEvidenceAndDecisions(taskId, manager);
      if (decisions.length < minVotes) {
        return { evaluated: false, reason: 'NOT_ENOUGH_VOTES', totalVotes: decisions.length, minVotesRequired: minVotes, taskId };
      }
      return this.applyTaskOutcome(task, evidenceRows, decisions, minVotes, manager);
    });
  }

  async finalizeTask(taskId: string, _finalizedBy?: string) {
    return this.dataSource.transaction(async (manager) => {
      const task = await this.lockTaskForConsensus(manager, taskId);
      if (![TaskStatus.OPEN, TaskStatus.EVALUATING].includes(task.status)) {
        throw new BadRequestException('Task ' + taskId + ' already finalized (status=' + task.status + ')');
      }
      const { evidenceRows, decisions } = await this.loadTaskEvidenceAndDecisions(taskId, manager);
      if (evidenceRows.length === 0) throw new BadRequestException('Cannot finalize: no evidence submitted for this task');
      if (decisions.length === 0) throw new BadRequestException('Cannot finalize: no reviewer decisions yet');
      return this.applyTaskOutcome(task, evidenceRows, decisions, decisions.length, manager);
    });
  }

  /**
   * UC #32 — Staff/Admin manually creates an ad-hoc field revalidation task for a verified sign.
   */
  async createManualTask(
    dto: {
      verifiedSignId: string;
      priority?: 'LOW' | 'MEDIUM' | 'HIGH';
      rewardCredits?: number;
      freshnessRuleId?: number;
      expiresInDays?: number;
      note?: string;
    },
    createdBy?: string,
  ): Promise<RevalidationTask> {
    if (typeof this.dataSource?.query === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: PostGIS verified sign existence check
      const signRows: any[] = await this.dataSource.query(
        'SELECT id FROM verified_traffic_signs WHERE id = $1 AND is_deleted = FALSE',
        [dto.verifiedSignId],
      );
      if (signRows.length === 0) {
        throw new NotFoundException(`VerifiedTrafficSign ${dto.verifiedSignId} not found`);
      }
    }

    const existing = await this.tasks.findOne({
      where: {
        verifiedSignId: dto.verifiedSignId,
        status: In([TaskStatus.OPEN, TaskStatus.EVALUATING]),
      },
    });
    if (existing) {
      throw new ConflictException(
        `An active revalidation task (${existing.id}) already exists for sign ${dto.verifiedSignId}`,
      );
    }

    const priority = (dto.priority as TaskPriority) ?? TaskPriority.HIGH;
    const rewardCredits = dto.rewardCredits ?? 20;
    const urgency = priority === TaskPriority.HIGH ? 0.9 : priority === TaskPriority.MEDIUM ? 0.5 : 0.2;
    const expiresInDays = dto.expiresInDays ?? 14;
    const expiredAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);

    const created = this.tasks.create({
      verifiedSignId: dto.verifiedSignId,
      freshnessRuleId: dto.freshnessRuleId ?? null,
      priority,
      rewardCredits,
      urgency,
      status: TaskStatus.OPEN,
      expiredAt,
    });
    const saved = await this.tasks.save(created);

    if (typeof this.dataSource?.query === 'function') {
      try {
        const note = dto.note?.trim()
          ? `Manual revalidation task created (${saved.id}): ${dto.note.trim()}`
          : `Manual revalidation task created (${saved.id}) with priority=${priority}, bounty=${rewardCredits}`;
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: lifecycle audit log insert
        await this.dataSource.query(
          `INSERT INTO sign_lifecycle_events (verified_sign_id, event_type, triggered_by, note)
           VALUES ($1, 'MANUAL_REVALIDATION_CREATED', $2, $3)`,
          [dto.verifiedSignId, createdBy ?? null, note],
        );
      } catch (e: any) {
        this.logger.warn(`Failed to log MANUAL_REVALIDATION_CREATED event for ${dto.verifiedSignId}: ${e?.message}`);
      }
    }

    return saved;
  }

  /**
   * Operational KPI summary for Web Operations Portal Revalidation Tasks screen (Report 3 §3.10).
   */
  async getTasksSummary(): Promise<{
    activeTasks: number;
    openTasks: number;
    evaluatingTasks: number;
    escalatedTasks: number;
    completedTasks: number;
    expiredTasks: number;
    criticalStaleOver180Days: number;
    totalEvidencesSubmitted: number;
  }> {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: aggregate KPI summary across revalidation_tasks and verified_traffic_signs
    const rows: any[] = await this.dataSource.query(`
      SELECT
        COUNT(*) FILTER (WHERE rt.status IN ('OPEN', 'EVALUATING'))::int AS active_tasks,
        COUNT(*) FILTER (WHERE rt.status = 'OPEN')::int AS open_tasks,
        COUNT(*) FILTER (WHERE rt.status = 'EVALUATING')::int AS evaluating_tasks,
        COUNT(*) FILTER (WHERE rt.status = 'ESCALATED_MODERATION')::int AS escalated_tasks,
        COUNT(*) FILTER (WHERE rt.status = 'COMPLETED')::int AS completed_tasks,
        COUNT(*) FILTER (WHERE rt.status = 'EXPIRED')::int AS expired_tasks,
        COUNT(*) FILTER (
          WHERE rt.status IN ('OPEN', 'EVALUATING', 'ESCALATED_MODERATION')
            AND COALESCE(vts.last_verified_at, vts.created_at) <= now() - interval '180 days'
        )::int AS critical_stale_over_180_days,
        (SELECT COUNT(*)::int FROM revalidation_evidences) AS total_evidences_submitted
      FROM revalidation_tasks rt
      LEFT JOIN verified_traffic_signs vts ON vts.id = rt.verified_sign_id
    `);
    const r = rows[0] ?? {};
    return {
      activeTasks: Number(r.active_tasks ?? 0),
      openTasks: Number(r.open_tasks ?? 0),
      evaluatingTasks: Number(r.evaluating_tasks ?? 0),
      escalatedTasks: Number(r.escalated_tasks ?? 0),
      completedTasks: Number(r.completed_tasks ?? 0),
      expiredTasks: Number(r.expired_tasks ?? 0),
      criticalStaleOver180Days: Number(r.critical_stale_over_180_days ?? 0),
      totalEvidencesSubmitted: Number(r.total_evidences_submitted ?? 0),
    };
  }

  /**
   * UC #33 — Staff/Admin resolves a disputed or ESCALATED_MODERATION revalidation task
   * with an authoritative verdict and closes any linked pending moderation_cases.
   */
  async resolveEscalatedTask(
    taskId: string,
    staffId: string,
    dto: {
      decision: 'STILL_ACTIVE' | 'UNCHANGED' | 'REMOVED' | 'MISSING' | 'CHANGED' | 'INVALID';
      suggestedSignTypeId?: number;
      note?: string;
    },
  ): Promise<RevalidationConsensusSummary & { resolvedBy: string; moderationCasesClosed: number }> {
    const decision = this.assertDecision(dto.decision);
    if (decision === RevalDecision.CHANGED) {
      if (dto.suggestedSignTypeId == null) {
        throw new BadRequestException('suggestedSignTypeId is required when resolving a revalidation task as CHANGED');
      }
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: validate suggestedSignTypeId exists
      const typeRows: any[] = await this.dataSource.query(
        'SELECT id FROM traffic_sign_types WHERE id=$1',
        [dto.suggestedSignTypeId],
      );
      if (typeRows.length === 0) {
        throw new BadRequestException('suggestedSignTypeId ' + dto.suggestedSignTypeId + ' does not exist');
      }
    }

    return this.dataSource.transaction(async (manager) => {
      const task = await this.lockTaskForConsensus(manager, taskId);
      if (![TaskStatus.OPEN, TaskStatus.EVALUATING, TaskStatus.ESCALATED_MODERATION].includes(task.status)) {
        throw new BadRequestException(`Task ${taskId} cannot be resolved in status ${task.status}`);
      }

      const { evidenceRows, decisions } = await this.loadTaskEvidenceAndDecisions(taskId, manager);
      const resolutionNote = dto.note?.trim() || `Resolved by staff (${decision})`;

      // Close linked pending moderation_cases for this revalidation_task
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: close linked moderation_cases inside transaction
      const closedCases: any[] = await manager.query(
        `UPDATE moderation_cases
         SET status = 'RESOLVED',
             assigned_staff_id = $2,
             resolution_note = $3,
             resolved_at = now()
         WHERE target_entity_type = 'revalidation_task'
           AND target_entity_id = $1
           AND status IN ('PENDING', 'IN_REVIEW')
         RETURNING id`,
        [task.id, staffId, resolutionNote],
      );
      const moderationCasesClosed = Array.isArray(closedCases) ? closedCases.length : 0;

      // Rejecting sub-standard evidence (INVALID): reopen task for fresh evidence without altering sign or paying rewards
      if (decision === RevalDecision.INVALID) {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: reopen task after rejecting invalid evidence
        await manager.query(
          `UPDATE revalidation_tasks SET status = 'OPEN' WHERE id = $1`,
          [task.id],
        );
        await this.penalizeRejectedRevalidationSubmitters(task, evidenceRows, manager, true);
        return {
          evaluated: true,
          reason: 'EVIDENCE_REJECTED_REOPENED',
          winningDecision: RevalDecision.INVALID,
          signAction: 'NO_CHANGE',
          creditedSubmitters: 0,
          creditedReviewers: 0,
          creditedReporters: 0,
          rewardPerSubmitter: 0,
          taskId: task.id,
          resolvedBy: staffId,
          moderationCasesClosed,
        };
      }

      const latestEvidence = evidenceRows[0];
      const signAction = await this.applySignOutcome(
        task,
        decision,
        dto.suggestedSignTypeId ?? null,
        latestEvidence,
        null,
        manager,
      );
      const rewards = await this.creditRewards(task, decisions, evidenceRows, decision);
      await this.applyRevalidationSurveyorReliability(task, evidenceRows, decision, manager);

      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: mark resolved task COMPLETED
      await manager.query(
        `UPDATE revalidation_tasks
         SET status = 'COMPLETED'
         WHERE id = $1 AND status IN ('OPEN', 'EVALUATING', 'ESCALATED_MODERATION')`,
        [task.id],
      );
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: close remaining active tasks for same sign
      await manager.query(
        `UPDATE revalidation_tasks
         SET status = 'COMPLETED'
         WHERE verified_sign_id = $1 AND id != $2 AND status IN ('OPEN', 'EVALUATING', 'ESCALATED_MODERATION')`,
        [task.verifiedSignId, task.id],
      );

      await this.notifySubmitters(task.id, evidenceRows, decision, rewards.rewardPerSubmitter);

      return {
        evaluated: true,
        reason: 'STAFF_RESOLVED',
        totalVotes: decisions.length,
        winningDecision: decision,
        signAction,
        creditedSubmitters: rewards.creditedSubmitters,
        creditedReviewers: rewards.creditedReviewers,
        creditedReporters: rewards.creditedReporters,
        rewardPerSubmitter: rewards.rewardPerSubmitter,
        rewardPolicy: rewards.rewardPolicy,
        taskId: task.id,
        resolvedBy: staffId,
        moderationCasesClosed,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // HELPERS
  // ---------------------------------------------------------------------------

  private async lockTaskForConsensus(manager: EntityManager, taskId: string): Promise<RevalidationTask> {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const taskRefs: any[] = await manager.query(
      `SELECT verified_sign_id
       FROM revalidation_tasks
       WHERE id = $1`,
      [taskId],
    );
    if (!taskRefs[0]) throw new NotFoundException('RevalidationTask ' + taskId + ' not found');

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const signRows: any[] = await manager.query(
      `SELECT id
       FROM verified_traffic_signs
       WHERE id = $1
       FOR UPDATE`,
      [taskRefs[0].verified_sign_id],
    );
    if (!signRows[0]) {
      throw new NotFoundException('VerifiedTrafficSign ' + taskRefs[0].verified_sign_id + ' not found');
    }

    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const rows: any[] = await manager.query(
      `SELECT id, verified_sign_id, freshness_rule_id, reward_credits, status
       FROM revalidation_tasks
       WHERE id = $1
       FOR UPDATE`,
      [taskId],
    );
    if (!rows[0]) throw new NotFoundException('RevalidationTask ' + taskId + ' not found');
    return {
      id: rows[0].id,
      verifiedSignId: rows[0].verified_sign_id,
      freshnessRuleId: rows[0].freshness_rule_id,
      rewardCredits: rows[0].reward_credits,
      status: rows[0].status,
    } as RevalidationTask;
  }

  private async loadTaskEvidenceAndDecisions(
    taskId: string,
    manager: EntityManager,
  ): Promise<{ evidenceRows: EvidenceRow[]; decisions: RevalDecisionRow[] }> {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const evidenceRows: any[] = await manager.query(
      `SELECT id, user_id, media_url, evidence_type, submitted_at,
              ST_Y(location::geometry) AS latitude, ST_X(location::geometry) AS longitude
       FROM revalidation_evidences
       WHERE task_id = $1
       ORDER BY submitted_at DESC, id DESC`,
      [taskId],
    );
    const evIds = evidenceRows.map(e => e.id as string);
    const decisions: any[] = evIds.length
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      ? await manager.query('SELECT decision, reviewer_id, evidence_id, suggested_sign_type_id FROM revalidation_decisions WHERE evidence_id = ANY($1)', [evIds])
      : [];
    return { evidenceRows, decisions: (decisions as RevalDecisionRow[]) };
  }

  private async resolveMinVotesRequired(): Promise<number> {
    try {
      let minVotes: number | null = null;
      if (this.consensusConfigs && typeof this.consensusConfigs.findOne === 'function') {
        try {
          const cfg = await this.consensusConfigs.findOne({
            where: { isActive: true },
            order: { effectiveFrom: 'DESC' },
            select: ['minVotesRequired'],
          });
          if (cfg && Number.isInteger(cfg.minVotesRequired)) minVotes = cfg.minVotesRequired;
        } catch {}
      }
      if (minVotes == null && typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const rows: any[] = await this.dataSource.query(
          `SELECT min_votes_required
           FROM consensus_configs
           WHERE is_active = true
           ORDER BY effective_from DESC
           LIMIT 1`,
        );
        if (rows.length && Number.isInteger(rows[0].min_votes_required)) minVotes = Number(rows[0].min_votes_required);
      }
      if (minVotes != null) return minVotes;
    } catch {}
    return DEFAULT_MIN_VOTES_REQUIRED;
  }

  private async resolveRuleLimits(task: RevalidationTask): Promise<{ maxProximityMeters: number; dailySubmissionLimit: number }> {
    let maxProximityMeters = DEFAULT_MAX_PROXIMITY_METERS;
    let dailySubmissionLimit = DEFAULT_DAILY_SUBMISSION_LIMIT;
    if (task.freshnessRuleId != null) {
      try {
        const rule = this.freshnessRules ? await this.freshnessRules.findOne({ where: { id: task.freshnessRuleId, isActive: true } }) : null;
        if (rule) {
          if (Number.isFinite(rule.maxProximityMeters) && rule.maxProximityMeters > 0) maxProximityMeters = rule.maxProximityMeters;
          if (Number.isFinite(rule.dailySubmissionLimit) && rule.dailySubmissionLimit > 0) dailySubmissionLimit = rule.dailySubmissionLimit;
        }
      } catch (e: any) {
        this.logger.warn('freshness rule lookup failed for task ' + task.id + ': ' + e?.message);
      }
    }
    return { maxProximityMeters, dailySubmissionLimit };
  }

  private async applyTaskOutcome(
    task: RevalidationTask,
    evidenceRows: EvidenceRow[],
    decisionRows: RevalDecisionRow[],
    minVotes: number,
    manager: EntityManager,
  ): Promise<RevalidationConsensusSummary> {
    const counts = new Map<string, number>();
    const suggestedByDecision = new Map<string, Map<number, number>>();
    for (const d of decisionRows) {
      counts.set(d.decision, (counts.get(d.decision) || 0) + 1);
      if (d.decision === RevalDecision.CHANGED && d.suggested_sign_type_id != null) {
        const inner = suggestedByDecision.get(RevalDecision.CHANGED) ?? new Map<number, number>();
        inner.set(d.suggested_sign_type_id, (inner.get(d.suggested_sign_type_id) || 0) + 1);
        suggestedByDecision.set(RevalDecision.CHANGED, inner);
      }
    }

    const activeCount = (counts.get(RevalDecision.UNCHANGED) || 0) + (counts.get(RevalDecision.STILL_ACTIVE) || 0);
    const removedCount = (counts.get(RevalDecision.MISSING) || 0) + (counts.get(RevalDecision.REMOVED) || 0);
    const changedCount = counts.get(RevalDecision.CHANGED) || 0;
    const unclearInvalidCount = (counts.get(RevalDecision.UNCLEAR) || 0) + (counts.get(RevalDecision.INVALID) || 0);

    const voteCounts = Object.fromEntries(counts);
    let winningDecision: RevalDecision | null = null;
    let suggestedSignTypeId: number | null = null;

    if (activeCount === 0 && removedCount === 0 && changedCount === 0) {
      // every decision was UNCLEAR / INVALID — staff must arbitrate and surveyor evidence is rejected
      await this.escalateToModeration(task, 'No meaningful decision reached (all votes UNCLEAR/INVALID)', manager);
      await this.penalizeRejectedRevalidationSubmitters(task, evidenceRows, manager, false);
      return { evaluated: true, reason: 'CONFLICT', totalVotes: decisionRows.length, minVotesRequired: minVotes, voteCounts, escalatedToModeration: true, taskId: task.id };
    }

    const groups = [
      {
        name: 'ACTIVE',
        count: activeCount,
        decision: (counts.get(RevalDecision.STILL_ACTIVE) || 0) >= (counts.get(RevalDecision.UNCHANGED) || 0)
          ? RevalDecision.STILL_ACTIVE
          : RevalDecision.UNCHANGED,
      },
      {
        name: 'REMOVED',
        count: removedCount,
        decision: (counts.get(RevalDecision.REMOVED) || 0) >= (counts.get(RevalDecision.MISSING) || 0)
          ? RevalDecision.REMOVED
          : RevalDecision.MISSING,
      },
      {
        name: 'CHANGED',
        count: changedCount,
        decision: RevalDecision.CHANGED,
      },
    ].filter(g => g.count > 0).sort((a, b) => b.count - a.count);

    const top = groups[0];
    const second = groups[1];
    if (unclearInvalidCount >= top.count) {
      await this.escalateToModeration(
        task,
        `Revalidation consensus conflict: UNCLEAR/INVALID votes (${unclearInvalidCount}) outweigh or tie leading decision ${top.name} (${top.count})`,
        manager,
      );
      if (unclearInvalidCount > top.count) {
        await this.penalizeRejectedRevalidationSubmitters(task, evidenceRows, manager, false);
      }
      return { evaluated: true, reason: 'CONFLICT', totalVotes: decisionRows.length, minVotesRequired: minVotes, voteCounts, escalatedToModeration: true, taskId: task.id };
    }
    if (second && top.count === second.count) {
      await this.escalateToModeration(task, `Revalidation consensus conflict: tie between ${top.name} (${top.count}) and ${second.name} (${second.count})`, manager);
      return { evaluated: true, reason: 'CONFLICT', totalVotes: decisionRows.length, minVotesRequired: minVotes, voteCounts, escalatedToModeration: true, taskId: task.id };
    }

    winningDecision = top.decision;
    const relevantEvidenceTypes = winningDecision === RevalDecision.CHANGED
      ? ['CHANGED']
      : winningDecision === RevalDecision.MISSING || winningDecision === RevalDecision.REMOVED
        ? ['REMOVED', 'MISSING']
        : ['STILL_ACTIVE', 'UNCHANGED'];
    const latestEvidence = evidenceRows.find((evidence) =>
      relevantEvidenceTypes.includes((evidence.evidence_type ?? '').toUpperCase()),
    ) ?? (winningDecision === RevalDecision.CHANGED
      ? undefined
      : evidenceRows.find((evidence) => {
        const evidenceType = (evidence.evidence_type ?? '').toUpperCase();
        return !['CHANGED', 'REMOVED', 'MISSING', 'STILL_ACTIVE', 'UNCHANGED'].includes(evidenceType);
      }));
    if (winningDecision === RevalDecision.CHANGED && !latestEvidence) {
      await this.escalateToModeration(task, 'Reviewers decided CHANGED but no CHANGED evidence is available', manager);
      return {
        evaluated: true,
        reason: 'CHANGED_WITHOUT_EVIDENCE',
        totalVotes: decisionRows.length,
        minVotesRequired: minVotes,
        voteCounts,
        escalatedToModeration: true,
        taskId: task.id,
      };
    }
    const latestEvidenceMediaUrl = latestEvidence?.media_url ?? null;
    let aiEarlyClassification: EarlyClassificationResult | null = null;

    if (winningDecision === RevalDecision.CHANGED) {
      const suggestions = suggestedByDecision.get(RevalDecision.CHANGED);
      if (suggestions && suggestions.size > 0) {
        let best: number | null = null; let bestCount = 0;
        for (const [typeId, count] of suggestions.entries()) if (count > bestCount) { bestCount = count; best = typeId; }
        suggestedSignTypeId = best;
      }

      // If sign status is changed, send new changed image to AI server for early classification
      if (latestEvidenceMediaUrl && this.aiInferenceService) {
        try {
          aiEarlyClassification = await this.aiInferenceService.classifyEarly({
            mediaUrl: latestEvidenceMediaUrl,
            signId: task.verifiedSignId,
            taskId: task.id,
          });
          if (aiEarlyClassification) {
            this.logger.log(
              `AI early classification for task ${task.id} sign ${task.verifiedSignId}: ` +
              `class=${aiEarlyClassification.className}, code=${aiEarlyClassification.standardCode}, conf=${aiEarlyClassification.confidence}`,
            );
          }
        } catch (e: any) {
          this.logger.warn(`AI early classification request failed during consensus for task ${task.id}: ${e?.message}`);
        }
      }

      // If reviewers did not specify a suggestedSignTypeId, attempt to resolve it via AI early classification
      if (!suggestedSignTypeId && aiEarlyClassification) {
        suggestedSignTypeId = await this.resolveSignTypeIdFromAiResult(aiEarlyClassification);
        if (suggestedSignTypeId) {
          this.logger.log(
            `Auto-resolved suggestedSignTypeId=${suggestedSignTypeId} from AI early classification (${aiEarlyClassification.standardCode || aiEarlyClassification.className}) for task ${task.id}`,
          );
        }
      }

      if (!suggestedSignTypeId) {
        await this.escalateToModeration(task, 'Reviewers decided CHANGED but provided no suggested sign type', manager);
        return {
          evaluated: true,
          reason: 'CHANGED_WITHOUT_TYPE',
          totalVotes: decisionRows.length,
          minVotesRequired: minVotes,
          voteCounts,
          escalatedToModeration: true,
          taskId: task.id,
          earlyClassification: aiEarlyClassification,
        };
      }
    }

    const signAction = await this.applySignOutcome(
      task,
      winningDecision,
      suggestedSignTypeId,
      latestEvidence,
      aiEarlyClassification,
      manager,
    );
    const rewards = await this.creditRewards(task, decisionRows, evidenceRows, winningDecision);
    await this.applyRevalidationSurveyorReliability(task, evidenceRows, winningDecision, manager);
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await manager.query(
      `UPDATE revalidation_tasks
       SET status = 'COMPLETED'
       WHERE id = $1 AND status IN ('OPEN', 'EVALUATING')`,
      [task.id],
    );

    // Automatically complete / clear any remaining active revalidation tasks for this sign
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await manager.query(
      `UPDATE revalidation_tasks
       SET status = 'COMPLETED'
       WHERE verified_sign_id = $1 AND id != $2 AND status IN ('OPEN', 'EVALUATING')`,
      [task.verifiedSignId, task.id],
    );

    await this.notifySubmitters(task.id, evidenceRows, winningDecision, rewards.rewardPerSubmitter);

    return {
      evaluated: true,
      reason: 'CONSENSUS_REACHED',
      totalVotes: decisionRows.length,
      minVotesRequired: minVotes,
      winningDecision,
      voteCounts,
      signAction,
      creditedSubmitters: rewards.creditedSubmitters,
      creditedReviewers: rewards.creditedReviewers,
      creditedReporters: rewards.creditedReporters,
      rewardPerSubmitter: rewards.rewardPerSubmitter,
      rewardPolicy: rewards.rewardPolicy,
      taskId: task.id,
      earlyClassification: aiEarlyClassification,
    };
  }

  private async escalateToModeration(task: RevalidationTask, note: string, manager: EntityManager) {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await manager.query(
      `INSERT INTO moderation_cases (id, case_type, target_entity_type, target_entity_id, status, resolution_note, created_at)
       VALUES (gen_random_uuid(), 'REVIEW_CONFLICT', 'revalidation_task', $1, 'PENDING', $2, now())`,
      [task.id, note],
    );
    task.status = TaskStatus.ESCALATED_MODERATION;
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await manager.query(
      `UPDATE revalidation_tasks SET status = 'ESCALATED_MODERATION' WHERE id = $1`,
      [task.id],
    );
  }

  private async applySignOutcome(
    task: RevalidationTask,
    winningDecision: RevalDecision,
    suggestedSignTypeId: number | null,
    latestEvidence?: EvidenceRow,
    aiEarlyClassification?: EarlyClassificationResult | null,
    manager?: EntityManager,
  ): Promise<string> {
    const signId = task.verifiedSignId;
    const query = manager ? manager.query.bind(manager) : this.dataSource.query.bind(this.dataSource);
    const latestEvidenceMediaUrl = latestEvidence?.media_url ?? null;
    try {
      const snapRows: any[] = await query(
        `SELECT sign_type_id, location, traffic_direction, sign_crop_url
         FROM verified_traffic_signs
         WHERE id = $1`,
        [signId],
      );
      const prevSnap = snapRows[0] ?? {};

      if (winningDecision === RevalDecision.UNCHANGED || winningDecision === RevalDecision.STILL_ACTIVE) {
        if (latestEvidenceMediaUrl) {
          await query(
            `UPDATE verified_traffic_signs
             SET status = 'ACTIVE', freshness_score = 1, sign_crop_url = $2,
                 location = COALESCE(
                   CASE WHEN $3::float8 IS NOT NULL AND $4::float8 IS NOT NULL
                     THEN ST_SetSRID(ST_MakePoint($3, $4), 4326)
                   END,
                   location
                 ),
                 last_verified_at = now(), updated_at = now()
             WHERE id = $1`,
            [signId, latestEvidenceMediaUrl, latestEvidence?.longitude ?? null, latestEvidence?.latitude ?? null],
          );
        } else {
          await query(
            "UPDATE verified_traffic_signs SET status='ACTIVE', freshness_score=1, last_verified_at=now(), updated_at=now() WHERE id=$1",
            [signId],
          );
        }
        await query(
          `INSERT INTO verified_sign_history
             (verified_sign_id, previous_sign_type_id, previous_location, previous_traffic_direction, previous_crop_url, change_reason)
           VALUES ($1, $2, $3, $4, $5, 'REVALIDATION_UPDATE')`,
          [
            signId,
            prevSnap.sign_type_id ?? null,
            prevSnap.location ?? null,
            prevSnap.traffic_direction ?? null,
            prevSnap.sign_crop_url ?? null,
          ],
        );
        await query("INSERT INTO sign_lifecycle_events (verified_sign_id, event_type, note) VALUES ($1,'REVALIDATED','STILL_ACTIVE: freshness refreshed')", [signId]);
        return 'REFRESHED';
      } else if (winningDecision === RevalDecision.MISSING || winningDecision === RevalDecision.REMOVED) {
        await query("UPDATE verified_traffic_signs SET status='DECOMMISSIONED', freshness_score=0, updated_at=now() WHERE id=$1", [signId]);
        await query(
          `INSERT INTO verified_sign_history
             (verified_sign_id, previous_sign_type_id, previous_location, previous_traffic_direction, previous_crop_url, change_reason)
           VALUES ($1, $2, $3, $4, $5, 'REVALIDATION_DECOMMISSIONED')`,
          [
            signId,
            prevSnap.sign_type_id ?? null,
            prevSnap.location ?? null,
            prevSnap.traffic_direction ?? null,
            prevSnap.sign_crop_url ?? null,
          ],
        );
        await query("INSERT INTO sign_lifecycle_events (verified_sign_id, event_type, note) VALUES ($1,'DECOMMISSIONED','Revalidation: REMOVED / DECOMMISSIONED')", [signId]);
        return 'DECOMMISSIONED';
      } else if (winningDecision === RevalDecision.CHANGED && suggestedSignTypeId != null) {
        // Fallback early classification if not already obtained
        if (!aiEarlyClassification && latestEvidenceMediaUrl && this.aiInferenceService) {
          try {
            aiEarlyClassification = await this.aiInferenceService.classifyEarly({
              mediaUrl: latestEvidenceMediaUrl,
              signId,
              taskId: task.id,
            });
          } catch (e: any) {
            this.logger.warn(`AI classification fallback failed in applySignOutcome: ${e?.message}`);
          }
        }
        const previousType = prevSnap.sign_type_id ?? null;
        if (latestEvidenceMediaUrl) {
          await query(
            `UPDATE verified_traffic_signs
             SET sign_type_id = $1, status = 'ACTIVE', freshness_score = 1, sign_crop_url = $3,
                 location = COALESCE(
                   CASE WHEN $4::float8 IS NOT NULL AND $5::float8 IS NOT NULL
                     THEN ST_SetSRID(ST_MakePoint($4, $5), 4326)
                   END,
                   location
                 ),
                 last_verified_at = now(), updated_at = now()
             WHERE id = $2`,
            [suggestedSignTypeId, signId, latestEvidenceMediaUrl, latestEvidence?.longitude ?? null, latestEvidence?.latitude ?? null],
          );
        } else {
          await query(
            "UPDATE verified_traffic_signs SET sign_type_id=$1, status='ACTIVE', freshness_score=1, last_verified_at=now(), updated_at=now() WHERE id=$2",
            [suggestedSignTypeId, signId],
          );
        }
        await query(
          `INSERT INTO verified_sign_history
             (verified_sign_id, previous_sign_type_id, previous_location, previous_traffic_direction, previous_crop_url, change_reason)
           VALUES ($1, $2, $3, $4, $5, 'REVALIDATION_UPDATE')`,
          [
            signId,
            previousType,
            prevSnap.location ?? null,
            prevSnap.traffic_direction ?? null,
            prevSnap.sign_crop_url ?? null,
          ],
        );
        const lifecycleNote = aiEarlyClassification?.standardCode
          ? `CHANGED: sign type updated to #${suggestedSignTypeId} (AI early classification: ${aiEarlyClassification.standardCode}, conf: ${aiEarlyClassification.confidence?.toFixed(2) ?? 'N/A'})`
          : `CHANGED: sign type updated to #${suggestedSignTypeId}`;
        await query(
          "INSERT INTO sign_lifecycle_events (verified_sign_id, event_type, note) VALUES ($1, 'REVALIDATION_CHANGED', $2)",
          [signId, lifecycleNote],
        );
        return 'UPDATED_TYPE';
      }
    } catch (e: any) {
      this.logger.error('Sign outcome persistence failed for task ' + task.id + ': ' + e?.message);
      throw e;
    }
    return 'NO_CHANGE';
  }

  private async creditRewards(
    task: RevalidationTask,
    decisionRows: RevalDecisionRow[],
    evidenceRows: EvidenceRow[],
    winningDecision: RevalDecision,
  ): Promise<{
    creditedSubmitters: number;
    creditedReviewers: number;
    creditedReporters: number;
    rewardPerSubmitter: number;
    rewardPolicy: string;
  }> {
    const isDecommission = winningDecision === RevalDecision.MISSING || winningDecision === RevalDecision.REMOVED;
    const isChanged = winningDecision === RevalDecision.CHANGED;
    const txType = isDecommission ? TransactionType.SIGN_DECOMMISSION_REWARD : TransactionType.REVALIDATION_REWARD;
    const defaultAmount = isDecommission ? 30 : (task.rewardCredits || 10);
    const rewardAmount = await this.walletService.resolveRewardAmount(txType, defaultAmount);

    const rawPolicy = this.paramService
      ? await this.paramService.getString('revalidation.reward_policy', 'ALIGNED_ONLY')
      : 'ALIGNED_ONLY';
    const rewardPolicy = ['ALIGNED_ONLY', 'FIRST_VALID', 'SPLIT_EQUAL'].includes(rawPolicy.toUpperCase())
      ? rawPolicy.toUpperCase()
      : 'ALIGNED_ONLY';

    // Determine aligned evidence rows (ordered earliest-first for FIRST_VALID attribution)
    const alignedTypes = isChanged
      ? ['CHANGED']
      : isDecommission
        ? ['REMOVED', 'MISSING']
        : ['STILL_ACTIVE', 'UNCHANGED'];
    const chronologicalEvidences = [...evidenceRows].reverse();
    const explicitlyAligned = chronologicalEvidences.filter((e) =>
      alignedTypes.includes(String(e.evidence_type ?? '').toUpperCase()),
    );
    const eligibleEvidenceRows =
      explicitlyAligned.length > 0
        ? explicitlyAligned
        : chronologicalEvidences.filter((e) => !e.evidence_type);
    const uniqueSubmitters = [
      ...new Set(
        (eligibleEvidenceRows.length > 0 ? eligibleEvidenceRows : chronologicalEvidences)
          .map((e) => e.user_id as string)
          .filter(Boolean),
      ),
    ];

    const rewardedSubmitters =
      rewardPolicy === 'FIRST_VALID' && uniqueSubmitters.length > 0
        ? [uniqueSubmitters[0]]
        : uniqueSubmitters;
    const rewardPerSubmitter =
      rewardPolicy === 'SPLIT_EQUAL' && rewardedSubmitters.length > 1
        ? Math.max(1, Math.floor(rewardAmount / rewardedSubmitters.length))
        : rewardAmount;

    const alignedReviewers = [...new Set(decisionRows.filter(d => {
      if (isDecommission) return d.decision === RevalDecision.MISSING || d.decision === RevalDecision.REMOVED;
      if (winningDecision === RevalDecision.UNCHANGED || winningDecision === RevalDecision.STILL_ACTIVE) {
        return d.decision === RevalDecision.UNCHANGED || d.decision === RevalDecision.STILL_ACTIVE;
      }
      return d.decision === winningDecision;
    }).map(d => d.reviewer_id as string))];

    let creditedSubmitters = 0;
    let creditedReviewers = 0;
    let creditedReporters = 0;
    const creditedUsers = new Set<string>();

    for (const uid of rewardedSubmitters) {
      try {
        await this.walletService.creditUser(
          uid,
          rewardPerSubmitter,
          txType,
          'revalidation_task',
          task.id,
          'Revalidation reward (' + winningDecision + ')',
          { idempotencyKey: `revalidation:${task.id}:${txType}:${uid}` },
        );
        creditedSubmitters++;
        creditedUsers.add(uid);
      } catch (e: any) {
        this.logger.error('revalidation credit failed for task ' + task.id + ', user ' + uid + ': ' + e?.message);
        throw e;
      }
    }

    for (const rid of alignedReviewers) {
      if (creditedUsers.has(rid)) continue; // already credited as submitter
      try {
        await this.walletService.creditUser(
          rid,
          rewardAmount,
          txType,
          'revalidation_task',
          task.id,
          'Revalidation reviewer reward (' + winningDecision + ')',
          { idempotencyKey: `revalidation:${task.id}:${txType}:${rid}` },
        );
        creditedReviewers++;
        creditedUsers.add(rid);
      } catch (e: any) {
        this.logger.error('revalidation reviewer credit failed for task ' + task.id + ', user ' + rid + ': ' + e?.message);
        throw e;
      }
    }

    // Issue #4: Credit Drivers who initially reported this sign as missing/outdated when consensus confirms REMOVED or CHANGED
    if ((isDecommission || isChanged) && typeof this.dataSource?.query === 'function') {
      try {
        const reporterReward = this.paramService
          ? await this.paramService.getNumber('revalidation.reporter_reward_credits', 10)
          : 10;
        if (reporterReward > 0) {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const reporterRows: Array<{ user_id: string }> = await this.dataSource.query(
            `SELECT DISTINCT user_id
             FROM sign_confirmations
             WHERE sign_id = $1
               AND is_present = FALSE
               AND COALESCE(credits_awarded, 0) = 0
               AND created_at >= now() - interval '30 days'`,
            [task.verifiedSignId],
          );
          for (const row of reporterRows) {
            const driverId = row.user_id;
            if (!driverId || creditedUsers.has(driverId)) continue;
            await this.walletService.creditUser(
              driverId,
              reporterReward,
              TransactionType.REVALIDATION_REWARD,
              'revalidation_task',
              task.id,
              `Driver outdated/missing sign report verified (${winningDecision})`,
              { idempotencyKey: `revalidation-reporter:${task.id}:${driverId}` },
            );
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            await this.dataSource.query(
              `UPDATE sign_confirmations
               SET credits_awarded = $1
               WHERE sign_id = $2 AND user_id = $3 AND is_present = FALSE AND COALESCE(credits_awarded, 0) = 0`,
              [reporterReward, task.verifiedSignId, driverId],
            );
            creditedReporters++;
            creditedUsers.add(driverId);
          }
        }
      } catch (e: any) {
        this.logger.warn(`Driver reporter reward attribution failed for task ${task.id}: ${e?.message}`);
      }
    }

    return {
      creditedSubmitters,
      creditedReviewers,
      creditedReporters,
      rewardPerSubmitter,
      rewardPolicy,
    };
  }

  private async notifySubmitters(taskId: string, evidenceRows: EvidenceRow[], winningDecision: RevalDecision, rewardAmount: number) {
    try {
      const uniqueSubmitters = [...new Set(evidenceRows.map(e => e.user_id as string))];
      const decisionText: Record<string, string> = { UNCHANGED: 'không thay đổi', STILL_ACTIVE: 'vẫn đang hoạt động', CHANGED: 'đã thay đổi', MISSING: 'không còn tồn tại', REMOVED: 'đã bị gỡ bỏ', UNCLEAR: 'chưa thể xác định rõ', INVALID: 'không hợp lệ' };
      const decisionLabel = decisionText[winningDecision] ?? winningDecision;
      const notifs = uniqueSubmitters.map(uid => ({ userId: uid, type: 'REVALIDATION_CLOSED', title: 'Đã hoàn tất kiểm tra lại biển báo', message: 'Nhiệm vụ ' + taskId.slice(0,8) + ' đã hoàn tất với kết quả: ' + decisionLabel + ' (+' + rewardAmount + ' credits).', relatedEntityType: 'revalidation_task', relatedEntityId: taskId }));
      if (notifs.length) await this.notificationsService.createBulk(notifs as any);
    } catch {}
  }

  private async applyRevalidationSurveyorReliability(
    task: RevalidationTask,
    evidenceRows: EvidenceRow[],
    winningDecision: RevalDecision,
    manager?: EntityManager,
  ): Promise<void> {
    if (!evidenceRows.length) return;
    const isDecommission = winningDecision === RevalDecision.MISSING || winningDecision === RevalDecision.REMOVED;
    const isChanged = winningDecision === RevalDecision.CHANGED;
    const alignedTypes = isChanged
      ? ['CHANGED']
      : isDecommission
        ? ['REMOVED', 'MISSING']
        : ['STILL_ACTIVE', 'UNCHANGED'];

    const hasExplicitlyAligned = evidenceRows.some((e) =>
      alignedTypes.includes(String(e.evidence_type ?? '').toUpperCase()),
    );

    const alignedSubmitters = new Set<string>();
    const allSubmitters = new Set<string>();
    for (const ev of evidenceRows) {
      if (!ev.user_id) continue;
      allSubmitters.add(ev.user_id);
      const evType = String(ev.evidence_type ?? '').toUpperCase();
      if (alignedTypes.includes(evType) || (!hasExplicitlyAligned && !evType)) {
        alignedSubmitters.add(ev.user_id);
      }
    }

    const repBoost = this.paramService
      ? await this.paramService.getNumber('survey.revalidation_verified_reputation_boost', 0.2)
      : 0.2;
    const repDrop = this.paramService
      ? await this.paramService.getNumber('survey.revalidation_rejected_reputation_drop', 0.1)
      : 0.1;

    for (const surveyorId of allSubmitters) {
      if (alignedSubmitters.has(surveyorId)) {
        await this.adjustSurveyorReliability(
          surveyorId,
          repBoost,
          'REVALIDATION_SIGN_VERIFIED',
          'revalidation_tasks',
          task.id,
          manager,
        );
      } else {
        await this.adjustSurveyorReliability(
          surveyorId,
          -repDrop,
          'REVALIDATION_EVIDENCE_REJECTED',
          'revalidation_tasks',
          task.id,
          manager,
        );
      }
    }
  }

  private async penalizeRejectedRevalidationSubmitters(
    task: RevalidationTask,
    evidenceRows: EvidenceRow[],
    manager: EntityManager | undefined,
    skipIfAlreadyPenalized: boolean,
  ): Promise<void> {
    if (!evidenceRows.length) return;
    const repDrop = this.paramService
      ? await this.paramService.getNumber('survey.revalidation_rejected_reputation_drop', 0.1)
      : 0.1;

    const latestByUser = new Map<string, EvidenceRow>();
    for (const ev of evidenceRows) {
      if (!ev.user_id) continue;
      if (!latestByUser.has(ev.user_id)) {
        latestByUser.set(ev.user_id, ev);
      }
    }

    const queryRunner = manager && typeof manager.query === 'function' ? manager : this.dataSource;

    for (const [surveyorId, latestEv] of latestByUser.entries()) {
      if (skipIfAlreadyPenalized && typeof queryRunner?.query === 'function') {
        try {
          let existingRows: any[];
          if (latestEv.submitted_at) {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: prevent double surveyor reliability deduction on escalated revalidation task
            existingRows = await queryRunner.query(
              `SELECT id FROM surveyor_reputation_history
               WHERE surveyor_id = $1
                 AND reference_entity_type = 'revalidation_tasks'
                 AND reference_entity_id = $2
                 AND change_reason = 'REVALIDATION_EVIDENCE_REJECTED'
                 AND created_at >= $3
               LIMIT 1`,
              [surveyorId, task.id, latestEv.submitted_at],
            );
          } else {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: prevent double surveyor reliability deduction on escalated revalidation task
            existingRows = await queryRunner.query(
              `SELECT id FROM surveyor_reputation_history
               WHERE surveyor_id = $1
                 AND reference_entity_type = 'revalidation_tasks'
                 AND reference_entity_id = $2
                 AND change_reason = 'REVALIDATION_EVIDENCE_REJECTED'
               LIMIT 1`,
              [surveyorId, task.id],
            );
          }
          if (Array.isArray(existingRows) && existingRows.length > 0) {
            continue;
          }
        } catch {}
      }

      await this.adjustSurveyorReliability(
        surveyorId,
        -repDrop,
        'REVALIDATION_EVIDENCE_REJECTED',
        'revalidation_tasks',
        task.id,
        manager,
      );
    }
  }

  private async adjustSurveyorReliability(
    surveyorId: string,
    delta: number,
    changeReason: string,
    referenceEntityType: string,
    referenceEntityId: string,
    manager?: EntityManager,
  ): Promise<void> {
    try {
      let prevScore = 1.0;
      let newScore = Math.max(0.0, Math.min(1.0, Math.round((prevScore + delta) * 100) / 100));
      const queryRunner = manager && typeof manager.query === 'function' ? manager : this.dataSource;

      if (
        this.surveyorProfiles &&
        typeof this.surveyorProfiles.findOne === 'function' &&
        typeof this.surveyorProfiles.save === 'function'
      ) {
        let profile = await this.surveyorProfiles.findOne({ where: { userId: surveyorId } });
        if (!profile) {
          const base = {
            userId: surveyorId,
            totalSubmissions: 0,
            totalVerifiedSigns: 0,
            totalCreditsEarned: 0,
            reliabilityScore: 1.0,
          };
          profile =
            typeof this.surveyorProfiles.create === 'function'
              ? this.surveyorProfiles.create(base)
              : (base as SurveyorProfile);
        }
        prevScore = Number(profile.reliabilityScore ?? 1.0);
        newScore = Math.max(0.0, Math.min(1.0, Math.round((prevScore + delta) * 100) / 100));
        profile.reliabilityScore = newScore;
        await this.surveyorProfiles.save(profile);
      } else if (typeof queryRunner?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: ensure surveyor profile exists before reliability adjustment
        await queryRunner.query(
          `INSERT INTO surveyor_profiles (user_id, total_submissions, total_verified_signs, total_credits_earned, reliability_score)
           VALUES ($1, 0, 0, 0, 1.0)
           ON CONFLICT (user_id) DO NOTHING`,
          [surveyorId],
        );
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: load surveyor reliability score
        const rows: any[] = await queryRunner.query(
          `SELECT sp.reliability_score FROM surveyor_profiles sp WHERE sp.user_id = $1`,
          [surveyorId],
        );
        prevScore = rows?.[0]?.reliability_score != null ? Number(rows[0].reliability_score) : 1.0;
        newScore = Math.max(0.0, Math.min(1.0, Math.round((prevScore + delta) * 100) / 100));
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: update surveyor reliability score
        await queryRunner.query(
          `UPDATE surveyor_profiles
           SET reliability_score = $1,
               updated_at = NOW()
           WHERE user_id = $2`,
          [newScore, surveyorId],
        );
      } else {
        return;
      }

      if (
        this.surveyorReputationRepo &&
        typeof this.surveyorReputationRepo.create === 'function' &&
        typeof this.surveyorReputationRepo.save === 'function'
      ) {
        await this.surveyorReputationRepo.save(
          this.surveyorReputationRepo.create({
            surveyorId,
            previousScore: prevScore,
            newScore,
            delta,
            changeReason,
            referenceEntityType,
            referenceEntityId,
          }),
        );
      } else if (typeof queryRunner?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: record surveyor reputation history
        await queryRunner.query(
          `INSERT INTO surveyor_reputation_history (
             surveyor_id, previous_score, new_score, delta, change_reason,
             reference_entity_type, reference_entity_id, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
          [surveyorId, prevScore, newScore, delta, changeReason, referenceEntityType, referenceEntityId],
        );
      }
    } catch (e: any) {
      this.logger.warn(`Failed to adjust surveyor reliability for ${surveyorId}: ${e?.message}`);
    }
  }

  /** Creates or escalates an open revalidation task (defaults to highest priority/urgency) without removing the sign. */
  private async upsertRevalidationTask(
    signId: string,
    options?: {
      priority?: TaskPriority;
      urgency?: number;
      rewardCredits?: number;
    },
  ): Promise<RevalidationTask> {
    const targetPriority = options?.priority ?? TaskPriority.HIGH;
    const targetRewardCredits = options?.rewardCredits ?? 15;
    const targetUrgency = options?.urgency ?? 1.0;
    const priorityRank: Record<TaskPriority, number> = {
      [TaskPriority.LOW]: 1,
      [TaskPriority.MEDIUM]: 2,
      [TaskPriority.HIGH]: 3,
    };

    let task = await this.tasks.findOne({
      where: {
        verifiedSignId: signId,
        status: In([TaskStatus.OPEN, TaskStatus.EVALUATING]),
      },
    });

    const defaultExpiredAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    if (task) {
      if ((priorityRank[targetPriority] ?? 0) > (priorityRank[task.priority] ?? 0)) {
        task.priority = targetPriority;
      }
      task.rewardCredits = Math.max(task.rewardCredits, targetRewardCredits);
      task.urgency = Math.max(Number(task.urgency ?? 0), targetUrgency);
      if (!task.expiredAt) {
        task.expiredAt = defaultExpiredAt;
      }
      return this.tasks.save(task);
    }

    task = this.tasks.create({
      verifiedSignId: signId,
      priority: targetPriority,
      rewardCredits: targetRewardCredits,
      urgency: targetUrgency,
      status: TaskStatus.OPEN,
      expiredAt: defaultExpiredAt,
    });
    return this.tasks.save(task);
  }

  async createOrEscalateDisputeTask(
    signId: string,
    userId: string,
    photoUrl?: string,
    location?: { latitude: number; longitude: number },
    _note?: string,
    options?: {
      priority?: TaskPriority;
      urgency?: number;
      rewardCredits?: number;
    },
  ): Promise<RevalidationTask> {
    const task = await this.upsertRevalidationTask(signId, options);

    if (photoUrl) {
      const evidenceId = randomUUID();
      let lat = location?.latitude ?? null;
      let lon = location?.longitude ?? null;
      if ((lat == null || lon == null) && typeof this.dataSource?.query === 'function') {
        try {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const signCoords: any[] = await this.dataSource.query(
            `SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lon FROM verified_traffic_signs WHERE id = $1`,
            [signId],
          );
          if (signCoords[0]?.lat != null && signCoords[0]?.lon != null) {
            lat = Number(signCoords[0].lat);
            lon = Number(signCoords[0].lon);
          }
        } catch {}
      }
      const evidenceType =
        _note && (/\[WRONG_INFO\]/i.test(_note) || /\[OUTDATED\]/i.test(_note))
          ? 'CHANGED'
          : 'REMOVED';
      const s3PhotoUrl = this.toS3Url(photoUrl, task.id);
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await this.dataSource.query(
          `INSERT INTO revalidation_evidences (id, task_id, user_id, media_url, location, evidence_type)
           VALUES ($1, $2, $3, $4, ST_SetSRID(ST_MakePoint($5, $6), 4326), $7)`,
          [evidenceId, task.id, userId, s3PhotoUrl, lon ?? 0, lat ?? 0, evidenceType],
        );
      } catch (e: any) {
        this.logger.warn(`Failed to attach evidence for dispute task ${task.id}: ${e?.message}`);
      }
    }

    await this.notifySurveyorsForMissingSign(task, signId);

    return task;
  }

  /**
   * WBS #52 — Creates or escalates a revalidation task when an automated pipeline
   * or field signal detects a discrepancy/change at an existing verified sign.
   */
  async triggerDetectedChangeTask(
    signId: string,
    detectedSignTypeId?: number,
    reason?: string,
  ): Promise<RevalidationTask> {
    const task = await this.upsertRevalidationTask(signId);

    const note =
      reason ||
      (detectedSignTypeId != null
        ? `Detected potential sign change (observed sign_type_id=#${detectedSignTypeId})`
        : 'Detected potential physical change at verified sign location');

    if (typeof this.dataSource?.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await this.dataSource.query(
          `INSERT INTO sign_lifecycle_events (verified_sign_id, event_type, note)
           VALUES ($1, 'CHANGE_DETECTED', $2)`,
          [signId, note],
        );
      } catch (e: any) {
        this.logger.warn(`Failed to log CHANGE_DETECTED lifecycle event for ${signId}: ${e?.message}`);
      }
    }

    return task;
  }

  async notifySurveyorsForMissingSign(task: RevalidationTask, signId: string): Promise<number> {
    try {
      let surveyorRows: Array<{ user_id: string }> = [];
      if (this.surveyorProfiles && typeof this.surveyorProfiles.find === 'function') {
        try {
          const profiles = await this.surveyorProfiles.find({
            order: { userId: 'ASC' },
            take: 20,
            select: ['userId'],
          });
          surveyorRows = profiles.map(p => ({ user_id: p.userId }));
        } catch {}
      }
      if (surveyorRows.length === 0 && typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        surveyorRows = await this.dataSource.query(
          `SELECT sp.user_id
           FROM surveyor_profiles sp
           ORDER BY sp.user_id
           LIMIT 20`,
        );
      }
      if (!surveyorRows || surveyorRows.length === 0) {
        return 0;
      }
      const notifs = surveyorRows.map((row) => ({
        userId: row.user_id,
        type: 'SIGN_MISSING_DISPATCH',
        title: 'Cần kiểm tra biển báo báo mất',
        message: `Biển báo ${signId.slice(0, 8)} được báo cáo không còn tồn tại. Nhiệm vụ kiểm tra đã được kích hoạt (+${task.rewardCredits} credits).`,
        relatedEntityType: 'revalidation_task',
        relatedEntityId: task.id,
      }));
      if (this.notificationsService?.createBulk) {
        await this.notificationsService.createBulk(notifs as any);
      }
      return notifs.length;
    } catch (e: any) {
      this.logger.warn(`Failed to dispatch missing sign notifications: ${e?.message}`);
      return 0;
    }
  }
  /**
   * Attempts to resolve the database traffic_sign_types(id) from the AI early classification result.
   */
  async resolveSignTypeIdFromAiResult(aiResult: EarlyClassificationResult): Promise<number | null> {
    if (!aiResult) return null;
    try {
      if (aiResult.standardCode) {
        let signType: TrafficSignType | null = null;
        if (this.signTypes && typeof this.signTypes.createQueryBuilder === 'function') {
          try {
            signType = await this.signTypes
              .createQueryBuilder('st')
              .where('UPPER(st.signCode) = UPPER(:code)', { code: aiResult.standardCode })
              .getOne();
          } catch {}
        }
        if (!signType && typeof this.dataSource?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const rows = await this.dataSource.query(
            'SELECT id FROM traffic_sign_types WHERE UPPER(sign_code) = UPPER($1) LIMIT 1',
            [aiResult.standardCode],
          );
          if (rows.length > 0) return Number(rows[0].id);
        }
        if (signType) return Number(signType.id);
      }
      const candidateNames = [aiResult.className, aiResult.nameEn, aiResult.nameVi].filter(Boolean) as string[];
      for (const name of candidateNames) {
        let signType: TrafficSignType | null = null;
        if (this.signTypes && typeof this.signTypes.createQueryBuilder === 'function') {
          try {
            signType = await this.signTypes
              .createQueryBuilder('st')
              .where(
                'LOWER(st.nameEn) = LOWER(:name) OR LOWER(st.nameVi) = LOWER(:name) OR LOWER(st.signCode) = LOWER(:name) OR LOWER(st.slug) = LOWER(:name)',
                { name },
              )
              .getOne();
          } catch {}
        }
        if (!signType && typeof this.dataSource?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const rows = await this.dataSource.query(
            'SELECT id FROM traffic_sign_types WHERE LOWER(name_en) = LOWER($1) OR LOWER(name_vi) = LOWER($1) OR LOWER(sign_code) = LOWER($1) OR LOWER(slug) = LOWER($1) LIMIT 1',
            [name],
          );
          if (rows.length > 0) return Number(rows[0].id);
        }
        if (signType) return Number(signType.id);
      }
      if (aiResult.classId != null && Number.isInteger(aiResult.classId)) {
        let signType: TrafficSignType | null = null;
        if (this.signTypes && typeof this.signTypes.findOne === 'function') {
          try {
            signType = await this.signTypes.findOne({ where: { id: aiResult.classId } });
          } catch {}
        }
        if (!signType && typeof this.dataSource?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const rows = await this.dataSource.query(
            'SELECT id FROM traffic_sign_types WHERE id = $1 LIMIT 1',
            [aiResult.classId],
          );
          if (rows.length > 0) return Number(rows[0].id);
        }
        if (signType) return Number(signType.id);
      }
    } catch (e: any) {
      this.logger.warn(`Failed to resolve sign type from AI result: ${e?.message}`);
    }
    return null;
  }

  /**
   * Manually or programmatically triggers early classification on the latest evidence of a revalidation task.
   */
  async triggerEarlyClassification(taskId: string, explicitMediaUrl?: string) {
    const task = await this.tasks.findOne({ where: { id: taskId } });
    if (!task) throw new NotFoundException('RevalidationTask ' + taskId + ' not found');
    let targetUrl = explicitMediaUrl;
    if (!targetUrl) {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const evs: any[] = await this.dataSource.query(
        "SELECT media_url, evidence_type FROM revalidation_evidences WHERE task_id=$1 ORDER BY (evidence_type = 'CHANGED') DESC, submitted_at DESC LIMIT 1",
        [taskId],
      );
      if (evs.length && evs[0].media_url) {
        targetUrl = this.toS3Url(evs[0].media_url, taskId);
      }
    }
    if (!targetUrl) {
      throw new BadRequestException('No image evidence available for early classification on task ' + taskId);
    }
    if (!this.aiInferenceService) {
      throw new BadRequestException('AiInferenceService is not configured or available');
    }
    const classification = await this.aiInferenceService.classifyEarly({
      mediaUrl: targetUrl,
      signId: task.verifiedSignId,
      taskId: task.id,
    });
    const resolvedSignTypeId = classification ? await this.resolveSignTypeIdFromAiResult(classification) : null;
    return {
      taskId: task.id,
      signId: task.verifiedSignId,
      mediaUrl: targetUrl,
      classification,
      earlyClassification: classification,
      resolvedSignTypeId,
    };
  }
}
