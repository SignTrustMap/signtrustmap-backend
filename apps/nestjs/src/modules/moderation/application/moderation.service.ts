import { Injectable, NotFoundException, BadRequestException, ConflictException, ForbiddenException, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In, ILike, Not } from 'typeorm';
import { randomUUID } from 'crypto';
import { NewSignTypeReport, MissingSignTypeReport, MissingTypeStatus } from '../infrastructure/persistence/missing-sign-type-report.entity';
import { ModerationAction } from '../infrastructure/persistence/moderation-action.entity';
import { ModerationCase, ModerationStatus, ModerationType } from '../infrastructure/persistence/moderation-case.entity';
import { SignCategory } from '../../catalog/sign-category.entity';
import { TrafficSignType } from '../../catalog/traffic-sign-type.entity';
import { UnverifiedSignCandidate, CandidateStatus, SpatialConfidenceLevel } from '../../survey/infrastructure/persistence/unverified-sign-candidate.entity';
import { CandidateRecaptureRequest } from '../../reviews/infrastructure/persistence/candidate-recapture-request.entity';
import {
  ReviewerQuestClaim,
  QuestTargetType,
  QuestClaimStatus,
} from '../../reviews/infrastructure/persistence/reviewer-quest-claim.entity';
import { ReviewerSkippedCandidate } from '../../reviews/infrastructure/persistence/reviewer-skipped-candidate.entity';
import { ReviewerProfile } from '../../reviews/infrastructure/persistence/reviewer-profile.entity';
import { ReviewerReliabilityHistory } from '../../reviews/infrastructure/persistence/reviewer-reliability-history.entity';
import { User, UserStatus } from '../../auth/infrastructure/persistence/user.entity';
import { UserRole } from '../../auth/infrastructure/persistence/user-role.entity';
import { Role } from '../../auth/infrastructure/persistence/role.entity';
import { SignTypeImage } from '../../catalog/sign-type-image.entity';
import { UserStatusHistory } from '../../admin/user-status-history.entity';
import { AuditLog } from '../../admin/audit-log.entity';
import { CandidateGeoEstimation } from '../../survey/infrastructure/persistence/candidate-geo-estimation.entity';
import { SurveySubmission } from '../../survey/infrastructure/persistence/survey-submission.entity';
import { CreateNewSignTypeReportDto, ResolveCaseDto, UpdateNewSignTypeReportDto, ApproveAndCreateTypeDto, AdminNewSignTypeActionDto } from '../presentation/dto/moderation.dto';
import { NotificationsService } from '../../notifications/notifications.service';
import { CatalogService } from '../../catalog/catalog.service';
import { CatalogSyncService } from '../../../integrations/catalog-sync/catalog-sync.service';
import { MinioStorageService, STM_BUCKETS } from '../../../integrations/minio/minio-storage.service';
import { VEHICLE_TYPES } from '../../../common/vehicle-types';
import { validateFileSignature } from '../../survey/domain/media-validator';
import { MediaFileType } from '../../survey/domain/submission-contract';
import { SystemSwitchService } from '../../admin/system-switch.service';
import { AdminService } from '../../admin/admin.service';
import { SurveyorProfile } from '../../survey/infrastructure/persistence/surveyor-profile.entity';
import { SurveyorReputationHistory } from '../../survey/infrastructure/persistence/surveyor-reputation-history.entity';
import { WalletService } from '../../wallet/application/wallet.service';
import { TransactionType } from '../../wallet/infrastructure/persistence/credit-transaction.entity';
import { SystemParametersService } from '../../system-parameters/system-parameters.service';
import {
  bearingToCardinalDirection,
  CardinalDirection,
  normalizeCardinalDirection,
} from '../../sign-map/domain/cardinal-direction';

export interface CandidateEnriched {
  id: string;
  predictedSignTypeId: number;
  confidenceScore: number;
  bestFrameUrl: string;
  signCropUrl: string;
  status: string;
  longitude: number | null;
  latitude: number | null;
  trafficDirection?: number | null;
  cardinalDirection?: CardinalDirection | null;
}

function getAffectedRowCount(result: any): number {
  if (typeof result?.rowCount === 'number') return result.rowCount;
  if (Array.isArray(result) && typeof result[1] === 'number') return result[1];
  if (Array.isArray(result)) return result.length;
  return 0;
}

@Injectable()
export class ModerationService {
  private readonly logger = new Logger(ModerationService.name);
  constructor(
    @InjectRepository(ModerationCase) private cases: Repository<ModerationCase>,
    @InjectRepository(ModerationAction) private actions: Repository<ModerationAction>,
    @InjectRepository(NewSignTypeReport) private missing: Repository<NewSignTypeReport>,
    @InjectRepository(SignCategory) private catRepo: Repository<SignCategory>,
    @InjectRepository(TrafficSignType) private signTypeRepo: Repository<TrafficSignType>,
    @InjectRepository(UnverifiedSignCandidate) private candRepo: Repository<UnverifiedSignCandidate>,
    private readonly dataSource: DataSource,
    private readonly notificationsService: NotificationsService,
    private readonly catalogService: CatalogService,
    private readonly catalogSyncService: CatalogSyncService,
    @Optional() private readonly minioStorageService?: MinioStorageService,
    @Optional() @InjectRepository(CandidateRecaptureRequest) private readonly recaptureRepo?: Repository<CandidateRecaptureRequest>,
    @Optional() @InjectRepository(User) private readonly userRepo?: Repository<User>,
    @Optional() @InjectRepository(SignTypeImage) private readonly signTypeImageRepo?: Repository<SignTypeImage>,
    @Optional() @InjectRepository(UserStatusHistory) private readonly userStatusHistoryRepo?: Repository<UserStatusHistory>,
    @Optional() @InjectRepository(AuditLog) private readonly auditLogRepo?: Repository<AuditLog>,
    @Optional() private readonly systemSwitchService?: SystemSwitchService,
    @Optional() private readonly adminService?: AdminService,
    @Optional() private readonly walletService?: WalletService,
    @Optional() private readonly paramService?: SystemParametersService,
    @Optional() @InjectRepository(SurveyorProfile) private readonly surveyorProfileRepo?: Repository<SurveyorProfile>,
    @Optional() @InjectRepository(SurveyorReputationHistory) private readonly surveyorReputationRepo?: Repository<SurveyorReputationHistory>,
    @Optional() @InjectRepository(ReviewerQuestClaim) private readonly questClaimRepo?: Repository<ReviewerQuestClaim>,
    @Optional() @InjectRepository(ReviewerSkippedCandidate) private readonly skippedRepo?: Repository<ReviewerSkippedCandidate>,
    @Optional() @InjectRepository(CandidateGeoEstimation) private readonly geoEstimationRepo?: Repository<CandidateGeoEstimation>,
    @Optional() @InjectRepository(ReviewerProfile) private readonly reviewerProfileRepo?: Repository<ReviewerProfile>,
    @Optional() @InjectRepository(ReviewerReliabilityHistory) private readonly reviewerReliabilityHistoryRepo?: Repository<ReviewerReliabilityHistory>,
  ) {}

  /**
   * Reviewer reports a sign that is not in the catalog yet.
   * The linked candidate is atomically parked in MISSING_TYPE_HOLD so the
   * review/consensus queue stops offering it until staff resolve the report.
   */
  async reportNewSign(reporterId: string, dto: CreateNewSignTypeReportDto) {
    if (!dto.candidateId) throw new BadRequestException('candidateId is required');
    const proposedName = dto.proposedName?.trim() || null;

    return this.dataSource.transaction(async (manager) => {
      if (dto.candidateId) {
        let candidate: { id: string; status: CandidateStatus } | null = null;
        if (typeof manager.getRepository === 'function') {
          candidate = await manager.getRepository(UnverifiedSignCandidate)
            .createQueryBuilder('c')
            .setLock('pessimistic_write')
            .where('c.id = :id', { id: dto.candidateId })
            .getOne();
        } else if (typeof manager.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const candidates: Array<{ id: string; status: CandidateStatus }> = await manager.query(
            `SELECT id, status
             FROM unverified_sign_candidates
             WHERE id = $1
             FOR UPDATE`,
            [dto.candidateId],
          );
          candidate = candidates[0] ?? null;
        }
        if (!candidate) throw new NotFoundException('Candidate ' + dto.candidateId + ' not found');
        if (![CandidateStatus.PENDING_REVIEW, CandidateStatus.IN_CONSENSUS].includes(candidate.status)) {
          throw new BadRequestException('Candidate ' + dto.candidateId + ' is not available for a new-sign report');
        }

        let activeReportsCount = 0;
        if (typeof manager.getRepository === 'function') {
          activeReportsCount = await manager.getRepository(MissingSignTypeReport)
            .createQueryBuilder('r')
            .where('r.candidateId = :candidateId', { candidateId: dto.candidateId })
            .andWhere('r.status NOT IN (:...terminalStatuses)', {
              terminalStatuses: [MissingTypeStatus.MERGED, MissingTypeStatus.APPROVED, MissingTypeStatus.REJECTED],
            })
            .getCount();
        } else if (typeof manager.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const activeReports: Array<{ id: string }> = await manager.query(
            `SELECT id
             FROM missing_sign_type_reports
             WHERE candidate_id = $1 AND status NOT IN ('MERGED', 'APPROVED', 'REJECTED')
             LIMIT 1`,
            [dto.candidateId],
          );
          activeReportsCount = activeReports.length;
        }
        if (activeReportsCount > 0) {
          throw new ConflictException('An active new-sign report already exists for candidate ' + dto.candidateId);
        }
      }
      if (dto.proposedCategoryId != null) {
        const cat = await this.catRepo.findOne({ where: { id: dto.proposedCategoryId } });
        if (!cat) throw new BadRequestException('SignCategory #' + dto.proposedCategoryId + ' not found');
      }
      const reportPayload = {
        reporterId,
        originalReporterId: reporterId,
        candidateId: dto.candidateId ?? null,
        proposedCategoryId: dto.proposedCategoryId ?? null,
        proposedName,
        description: dto.description ?? null,
        suggestedShape: dto.suggestedShape ?? null,
        suggestedColorScheme: dto.suggestedColorScheme ?? null,
        status: MissingTypeStatus.PENDING,
      };
      const r = typeof manager.getRepository === 'function'
        ? manager.getRepository(MissingSignTypeReport).create(reportPayload as any)
        : manager.create(MissingSignTypeReport, reportPayload as any);
      const saved = (typeof manager.getRepository === 'function'
        ? await manager.getRepository(MissingSignTypeReport).save(r as MissingSignTypeReport)
        : await manager.save(r)) as unknown as MissingSignTypeReport;
      if (dto.candidateId) {
        let affected = 0;
        if (typeof manager.getRepository === 'function') {
          const updateRes = await manager.getRepository(UnverifiedSignCandidate)
            .createQueryBuilder()
            .update(UnverifiedSignCandidate)
            .set({ status: CandidateStatus.NEW_TYPE_HOLD })
            .where('id = :id AND status IN (:...statuses)', {
              id: dto.candidateId,
              statuses: [CandidateStatus.PENDING_REVIEW, CandidateStatus.IN_CONSENSUS],
            })
            .execute();
          affected = updateRes.affected ?? 0;
        } else if (typeof manager.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const updatedCandidates: Array<{ id: string }> = await manager.query(
            `UPDATE unverified_sign_candidates
             SET status = $2
             WHERE id = $1 AND status IN ('PENDING_REVIEW', 'IN_CONSENSUS')
             RETURNING id`,
            [dto.candidateId, CandidateStatus.NEW_TYPE_HOLD],
          );
          affected = getAffectedRowCount(updatedCandidates);
        }
        if (affected !== 1) {
          throw new ConflictException('Candidate ' + dto.candidateId + ' changed state while reporting a new sign');
        }
        if (typeof manager.getRepository === 'function') {
          await manager.getRepository(ReviewerQuestClaim)
            .createQueryBuilder()
            .update(ReviewerQuestClaim)
            .set({
              status: QuestClaimStatus.ABANDONED,
              penaltyNotes: 'Candidate placed on NEW_TYPE_HOLD for new sign type review',
            })
            .where('targetId = :candidateId AND targetType = :targetType AND status = :status', {
              candidateId: dto.candidateId,
              targetType: QuestTargetType.CANDIDATE_VALIDATION,
              status: QuestClaimStatus.CLAIMED,
            })
            .execute();
        }
        this.logger.log('Parked candidate ' + dto.candidateId + ' on NEW_TYPE_HOLD (report ' + saved.id + ')');
      }
      return saved;
    });
  }

  reportMissingType(reporterId: string, dto: CreateNewSignTypeReportDto) {
    return this.reportNewSign(reporterId, dto);
  }

  async listNewSignReports(
    status?: string,
    page = 1,
    pageSize = 20,
    search?: string,
    sortBy?: string,
    sortOrder?: string,
  ) {
    const p = Math.max(1, page), ps = Math.min(Math.max(1, pageSize), 100);
    const where: any = {};
    const upperStatus = status?.toUpperCase();
    if (upperStatus) {
      if (upperStatus === 'OPEN') {
        where.status = MissingTypeStatus.PENDING;
      } else if (upperStatus === 'APPROVED') {
        where.status = In([MissingTypeStatus.APPROVED, MissingTypeStatus.ESCALATED_ADMIN]);
      } else if (upperStatus === 'IN_REVIEW' || upperStatus === 'ESCALATED') {
        where.status = MissingTypeStatus.ESCALATED_ADMIN;
      } else {
        const allowed = Object.values(MissingTypeStatus);
        if (!allowed.includes(upperStatus as MissingTypeStatus)) throw new BadRequestException('status must be one of ' + allowed.join(', '));
        where.status = upperStatus;
      }
    }

    const sort = this.parseNewSignSort(sortBy, sortOrder);
    const normalizedSearch = search?.trim().replace(/^#+/, '').trim() || '';

    if (normalizedSearch && typeof this.missing?.createQueryBuilder === 'function') {
      const pattern = `%${normalizedSearch.replace(/[%_\\]/g, '\\$&')}%`;
      const executeQuery = async (useUnaccent: boolean) => {
        const qb = this.missing.createQueryBuilder('r');
        if (typeof qb.leftJoin === 'function') {
          qb.leftJoin(User, 'staff', 'staff.id = r.reviewed_by')
            .leftJoin(User, 'reporter', 'reporter.id = r.reporter_id')
            .leftJoin(User, 'orig_reporter', 'orig_reporter.id = r.original_reporter_id');
        }

        if (where.status) {
          if (upperStatus === 'APPROVED') {
            qb.andWhere('r.status IN (:...statuses)', {
              statuses: [MissingTypeStatus.APPROVED, MissingTypeStatus.ESCALATED_ADMIN],
            });
          } else {
            qb.andWhere('r.status = :status', { status: where.status });
          }
        }

        const unaccentFn = (expr: string) => (useUnaccent ? `unaccent(${expr})` : expr);

        qb.andWhere(
          `(
            ${unaccentFn("COALESCE(staff.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
            OR ${unaccentFn("COALESCE(staff.email, '')")} ILIKE ${unaccentFn(':pattern')}
            OR ${unaccentFn("COALESCE(reporter.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
            OR ${unaccentFn("COALESCE(reporter.email, '')")} ILIKE ${unaccentFn(':pattern')}
            OR ${unaccentFn("COALESCE(orig_reporter.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
            OR ${unaccentFn("COALESCE(orig_reporter.email, '')")} ILIKE ${unaccentFn(':pattern')}
            OR ${unaccentFn("COALESCE(r.proposed_name, '')")} ILIKE ${unaccentFn(':pattern')}
            OR ${unaccentFn("COALESCE(r.description, '')")} ILIKE ${unaccentFn(':pattern')}
            OR ${unaccentFn("COALESCE(r.staff_notes, '')")} ILIKE ${unaccentFn(':pattern')}
            OR CAST(r.id AS text) ILIKE :pattern ESCAPE '\\'
            OR CAST(r.candidate_id AS text) ILIKE :pattern ESCAPE '\\'
            OR CAST(r.reporter_id AS text) ILIKE :pattern ESCAPE '\\'
            OR CAST(r.original_reporter_id AS text) ILIKE :pattern ESCAPE '\\'
            OR CAST(r.reviewed_by AS text) ILIKE :pattern ESCAPE '\\'
            OR CAST(r.status AS text) ILIKE :pattern ESCAPE '\\'
            OR EXISTS (
              SELECT 1 FROM unverified_sign_candidates c
              LEFT JOIN traffic_sign_types tst ON (tst.id = c.predicted_sign_type_id OR tst.id = c.selected_sign_type_id)
              LEFT JOIN survey_submissions ss ON ss.id = c.submission_id
              LEFT JOIN users surveyor ON surveyor.id = ss.surveyor_id
              LEFT JOIN users selector ON selector.id = c.selected_by
              WHERE c.id = r.candidate_id
                AND (
                  ${unaccentFn("COALESCE(tst.name_vi, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(tst.name_en, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR tst.sign_code ILIKE :pattern
                  OR ${unaccentFn("COALESCE(surveyor.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(surveyor.email, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(selector.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(selector.email, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR CAST(surveyor.id AS text) ILIKE :pattern ESCAPE '\\'
                  OR CAST(selector.id AS text) ILIKE :pattern ESCAPE '\\'
                )
            )
          )`,
          { pattern },
        );

        const qbField = sort.field === 'proposedName' ? 'r.proposedName' : sort.field === 'status' ? 'r.status' : 'r.createdAt';
        qb.orderBy(qbField, sort.direction);
        if (typeof qb.addOrderBy === 'function') {
          qb.addOrderBy('r.id', 'ASC');
        }
        qb.skip((p - 1) * ps)
          .take(ps);

        return qb.getManyAndCount();
      };

      let items: any[] = [];
      let total = 0;
      try {
        [items, total] = await executeQuery(true);
      } catch (err: any) {
        if (err?.message?.includes('unaccent') || err?.code === '42883') {
          this.logger.warn('PostgreSQL unaccent extension not installed; falling back to standard ILIKE search');
          [items, total] = await executeQuery(false);
        } else {
          throw err;
        }
      }

      const enriched = await this.enrichWithCandidates(items);
      return { items: enriched, total, page: p, pageSize: ps, totalPages: Math.ceil(total / ps) };
    }

    const order: Record<string, 'ASC' | 'DESC'> = { [sort.field]: sort.direction };
    const [items, total] = await this.missing.findAndCount({ where, order, skip: (p - 1) * ps, take: ps });
    const enriched = await this.enrichWithCandidates(items);
    return { items: enriched, total, page: p, pageSize: ps, totalPages: Math.ceil(total / ps) };
  }

  listMissingReports(
    status?: string,
    page = 1,
    pageSize = 20,
    search?: string,
    sortBy?: string,
    sortOrder?: string,
  ) {
    return this.listNewSignReports(status, page, pageSize, search, sortBy, sortOrder);
  }

  async updateNewSignReport(reportId: string, reviewerId: string, dto: UpdateNewSignTypeReportDto) {
    if (dto.actionType) {
      const report = await this.missing.findOne({ where: { id: reportId } as any });
      if (!report) throw new NotFoundException('NewSignTypeReport ' + reportId + ' not found');
      if (![MissingTypeStatus.PENDING, MissingTypeStatus.INCOMPLETE].includes(report.status)) {
        throw new BadRequestException('Report must be PENDING or INCOMPLETE to perform a staff action');
      }

      const notes = dto.staffNotes ?? dto.actionNote;
      switch (dto.actionType) {
        case 'MERGE': {
          const signTypeId = dto.mergedSignTypeId ?? dto.mergedIntoSignTypeId;
          if (signTypeId == null) throw new BadRequestException('mergedSignTypeId is required for MERGE');
          if (dto.status && dto.status !== MissingTypeStatus.MERGED) {
            throw new BadRequestException('status conflicts with MERGE action');
          }
          return this.applyStaffReportDecision(reportId, reviewerId, 'MERGE', Number(signTypeId), notes ?? null);
        }
        case 'REJECT':
          if (dto.status && dto.status !== MissingTypeStatus.REJECTED) {
            throw new BadRequestException('status conflicts with REJECT action');
          }
          return this.applyStaffReportDecision(reportId, reviewerId, 'REJECT', null, notes ?? null);
        case 'ESCALATE_ADMIN': {
          if (!notes?.trim()) throw new BadRequestException('staffNotes is required for ESCALATE_ADMIN');
          if (report.status !== MissingTypeStatus.PENDING) {
            throw new BadRequestException('Only PENDING reports can be escalated to Admin');
          }
          if (dto.status && !['IN_REVIEW', 'ESCALATED', MissingTypeStatus.ESCALATED_ADMIN].includes(dto.status)) {
            throw new BadRequestException('status conflicts with ESCALATE_ADMIN action');
          }
          return this.escalateMissingReportToAdmin(reportId, reviewerId, notes.trim());
        }
        case 'REQUEST_RECAPTURE':
          if (dto.status && dto.status !== MissingTypeStatus.INCOMPLETE) {
            throw new BadRequestException('status conflicts with REQUEST_RECAPTURE action');
          }
          return this.requestMissingReportRecapture(
            reportId,
            reviewerId,
            notes?.trim() || null,
            MissingTypeStatus.PENDING,
            dto.assignedSurveyorId,
          );
        default:
          throw new BadRequestException('Unsupported staff action');
      }
    }

    const report: any = await this.missing.findOne({ where: { id: reportId } as any });
    if (!report) throw new NotFoundException('NewSignTypeReport ' + reportId + ' not found');
    let requestedStatus = dto.status;
    if (requestedStatus === 'IN_REVIEW' || requestedStatus === 'ESCALATED') requestedStatus = MissingTypeStatus.ESCALATED_ADMIN;
    else if (requestedStatus === 'OPEN') requestedStatus = MissingTypeStatus.PENDING;
    const allowed = Object.values(MissingTypeStatus);
    if (requestedStatus && !allowed.some((status) => status === requestedStatus)) throw new BadRequestException('status must be one of ' + allowed.join(', '));
    const mergedId = dto.mergedSignTypeId ?? dto.mergedIntoSignTypeId;
    if (mergedId != null) {
      const t = await this.signTypeRepo.findOne({ where: { id: Number(mergedId) } });
      if (!t) throw new BadRequestException('TrafficSignType #' + mergedId + ' not found');
      report.mergedIntoSignTypeId = Number(mergedId);
    }
    const previousStatus = report.status;
    if (requestedStatus) report.status = requestedStatus;
    if (dto.staffNotes != null) report.staffNotes = dto.staffNotes;
    else if (dto.actionNote != null) report.staffNotes = dto.actionNote;
    if (dto.suggestedShape != null) report.suggestedShape = dto.suggestedShape;
    if (dto.suggestedColorScheme != null) report.suggestedColorScheme = dto.suggestedColorScheme;
    report.reviewedBy = reviewerId;
    await this.missing.save(report);

    if (report.status === MissingTypeStatus.ESCALATED_ADMIN) {
      const existingCase = await this.cases.findOne({
        where: { targetEntityType: 'missing_sign_type_report', targetEntityId: report.id },
      });
      if (!existingCase) {
        const newCase = this.cases.create({
          caseType: ModerationType.CATALOG_PROPOSAL,
          targetEntityType: 'missing_sign_type_report',
          targetEntityId: report.id,
          assignedStaffId: reviewerId,
          status: ModerationStatus.PENDING,
          resolutionNote: report.staffNotes || 'Escalated to Admin for Catalog creation',
        });
        await this.cases.save(newCase);
      } else if (existingCase.status !== ModerationStatus.RESOLVED) {
        existingCase.assignedStaffId = reviewerId;
        if (report.staffNotes) existingCase.resolutionNote = report.staffNotes;
        await this.cases.save(existingCase);
      }
    }

    await this.applyCandidateSideEffect(report as NewSignTypeReport, previousStatus);
    return (await this.enrichWithCandidates([report as NewSignTypeReport]))[0];
  }

  updateMissingReport(reportId: string, reviewerId: string, dto: UpdateNewSignTypeReportDto) {
    return this.updateNewSignReport(reportId, reviewerId, dto);
  }

  private async applyStaffReportDecision(
    reportId: string,
    staffId: string,
    decision: 'MERGE' | 'REJECT',
    signTypeId: number | null,
    note: string | null,
  ) {
    if (decision === 'MERGE') {
      const signType = await this.signTypeRepo.findOne({ where: { id: signTypeId as number } });
      if (!signType) throw new BadRequestException('TrafficSignType #' + signTypeId + ' not found');
    }

    const result = await this.dataSource.transaction(async (manager) => {
      let report: {
        id: string;
        candidateId?: string | null;
        reporterId?: string | null;
        originalReporterId?: string | null;
        proposedName?: string | null;
        status: MissingTypeStatus;
      } | null = null;
      if (typeof manager.getRepository === 'function') {
        const found = await manager.getRepository(MissingSignTypeReport)
          .createQueryBuilder('r')
          .setLock('pessimistic_write')
          .where('r.id = :id', { id: reportId })
          .getOne();
        if (found) {
          report = {
            id: found.id,
            candidateId: found.candidateId,
            reporterId: found.reporterId,
            originalReporterId: found.originalReporterId,
            proposedName: found.proposedName,
            status: found.status,
          };
        }
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const reportRows: any[] = await manager.query(
          `SELECT id, candidate_id, reporter_id, original_reporter_id, proposed_name, status
           FROM missing_sign_type_reports
           WHERE id = $1
           FOR UPDATE`,
          [reportId],
        );
        if (reportRows[0]) {
          report = {
            id: reportRows[0].id,
            candidateId: reportRows[0].candidate_id,
            reporterId: reportRows[0].reporter_id,
            originalReporterId: reportRows[0].original_reporter_id,
            proposedName: reportRows[0].proposed_name,
            status: reportRows[0].status,
          };
        }
      }
      if (!report) throw new NotFoundException('MissingSignTypeReport ' + reportId + ' not found');
      if (![MissingTypeStatus.PENDING, MissingTypeStatus.INCOMPLETE].includes(report.status)) {
        throw new BadRequestException('Report must be PENDING or INCOMPLETE to perform a staff action');
      }

      let candidateSnapshot: { id: string; status: CandidateStatus; reviewRound?: number; bountyCredits?: number } | null = null;
      if (report.candidateId) {
        if (typeof manager.getRepository === 'function') {
          candidateSnapshot = await manager.getRepository(UnverifiedSignCandidate)
            .createQueryBuilder('c')
            .setLock('pessimistic_write')
            .where('c.id = :id', { id: report.candidateId })
            .getOne();
        } else if (typeof manager.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const candidates: any[] = await manager.query(
            `SELECT id, status FROM unverified_sign_candidates WHERE id = $1 FOR UPDATE`,
            [report.candidateId],
          );
          candidateSnapshot = candidates[0] ?? null;
        }
        if (!candidateSnapshot) throw new NotFoundException('Candidate ' + report.candidateId + ' not found');
        if (candidateSnapshot.status !== CandidateStatus.NEW_TYPE_HOLD) {
          throw new ConflictException('Candidate must be on NEW_TYPE_HOLD to resolve this report');
        }
      }

      const nextStatus = decision === 'MERGE' ? MissingTypeStatus.MERGED : MissingTypeStatus.REJECTED;
      let updateReportAffected = 0;
      if (typeof manager.getRepository === 'function') {
        const res = await manager.getRepository(MissingSignTypeReport)
          .createQueryBuilder()
          .update(MissingSignTypeReport)
          .set({
            status: nextStatus,
            mergedIntoSignTypeId: signTypeId ?? undefined,
            ...(note != null ? { staffNotes: note } : {}),
            reviewedBy: staffId,
            updatedAt: new Date(),
          })
          .where('id = :id AND status IN (:...statuses)', {
            id: reportId,
            statuses: [MissingTypeStatus.PENDING, MissingTypeStatus.INCOMPLETE],
          })
          .execute();
        updateReportAffected = res.affected ?? 0;
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const updatedReports: any[] = await manager.query(
          `UPDATE missing_sign_type_reports
           SET status = $2, merged_into_sign_type_id = $3,
               staff_notes = COALESCE($4, staff_notes), reviewed_by = $5, updated_at = NOW()
           WHERE id = $1 AND status IN ($6, $7)
           RETURNING id`,
          [reportId, nextStatus, signTypeId, note, staffId, MissingTypeStatus.PENDING, MissingTypeStatus.INCOMPLETE],
        );
        updateReportAffected = getAffectedRowCount(updatedReports);
      }
      if (updateReportAffected !== 1) throw new ConflictException('Report state changed before applying staff decision');

      if (report.candidateId) {
        const candidateStatus = decision === 'MERGE' ? CandidateStatus.PENDING_REVIEW : CandidateStatus.REJECTED;
        let updateCandAffected = 0;
        if (typeof manager.getRepository === 'function') {
          const updateFields: Record<string, any> = {
            status: candidateStatus,
            ...(signTypeId != null ? { predictedSignTypeId: signTypeId } : {}),
          };
          if (decision === 'MERGE') {
            const nextRound = (candidateSnapshot?.reviewRound ?? 1) + 1;
            const boostedBounty = await this.computeRepublishedBountyCredits(candidateSnapshot?.bountyCredits);
            Object.assign(updateFields, {
              reviewRound: nextRound,
              votesCount: 0,
              firstVotedAt: null,
              bountyCredits: boostedBounty,
              isPromoted: true,
              promotedAt: new Date(),
            });
          }
          const res = await manager.getRepository(UnverifiedSignCandidate)
            .createQueryBuilder()
            .update(UnverifiedSignCandidate)
            .set(updateFields)
            .where('id = :id AND status = :status', {
              id: report.candidateId,
              status: CandidateStatus.NEW_TYPE_HOLD,
            })
            .execute();
          updateCandAffected = res.affected ?? 0;
          if (updateCandAffected === 1) {
            if (decision === 'MERGE') {
              await manager.getRepository(ReviewerSkippedCandidate).delete({ candidateId: report.candidateId });
            }
            await manager.getRepository(ReviewerQuestClaim)
              .createQueryBuilder()
              .update(ReviewerQuestClaim)
              .set({
                status: QuestClaimStatus.ABANDONED,
                penaltyNotes: decision === 'MERGE'
                  ? 'Candidate merged and republished for new review round'
                  : 'Candidate rejected on moderation report',
              })
              .where('targetId = :candidateId AND targetType = :targetType AND status = :status', {
                candidateId: report.candidateId,
                targetType: QuestTargetType.CANDIDATE_VALIDATION,
                status: QuestClaimStatus.CLAIMED,
              })
              .execute();
          }
        } else if (typeof manager.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const candidateUpdate: any[] = await manager.query(
            `UPDATE unverified_sign_candidates
             SET status = $2, predicted_sign_type_id = COALESCE($3, predicted_sign_type_id)
             WHERE id = $1 AND status = $4
             RETURNING id`,
            [report.candidateId, candidateStatus, signTypeId, CandidateStatus.NEW_TYPE_HOLD],
          );
          updateCandAffected = getAffectedRowCount(candidateUpdate);
        }
        if (updateCandAffected !== 1) throw new ConflictException('Candidate state changed before applying staff decision');
        if (decision === 'REJECT' && candidateSnapshot) {
          await this.createReplacementBountyCandidate(manager, candidateSnapshot as any);
        }
      }

      let caseId: string | undefined;
      if (typeof manager.getRepository === 'function') {
        const caseRepo = manager.getRepository(ModerationCase);
        const actionRepo = manager.getRepository(ModerationAction);
        const savedCase = await caseRepo.save(caseRepo.create({
          caseType: ModerationType.CATALOG_PROPOSAL,
          targetEntityType: 'missing_sign_type_report',
          targetEntityId: reportId,
          assignedStaffId: staffId,
          status: ModerationStatus.RESOLVED,
          resolutionNote: note,
          resolvedAt: new Date(),
        }));
        caseId = savedCase.id;
        await actionRepo.save(actionRepo.create({
          caseId,
          actionType: decision,
          performedBy: staffId,
          note,
        }));
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const caseRows: any[] = await manager.query(
          `INSERT INTO moderation_cases
             (case_type, target_entity_type, target_entity_id, assigned_staff_id, status, resolution_note, resolved_at)
           VALUES ($1, 'missing_sign_type_report', $2, $3, $4, $5, NOW())
           RETURNING id`,
          [ModerationType.CATALOG_PROPOSAL, reportId, staffId, ModerationStatus.RESOLVED, note],
        );
        caseId = caseRows[0]?.id;
        if (!caseId) throw new Error('Failed to create report decision moderation case');
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await manager.query(
          `INSERT INTO moderation_actions (case_id, action_type, performed_by, note)
           VALUES ($1, $2, $3, $4)`,
          [caseId, decision, staffId, note],
        );
      }
      return {
        reporterId: report.reporterId,
        originalReporterId: report.originalReporterId,
        proposedName: report.proposedName,
      };
    });

    const targetReporterId = result.originalReporterId ?? result.reporterId;
    if (decision === 'REJECT') {
      await this.applyRejectedNewSignReporterPenalty(reportId, targetReporterId, note);
    }

    if (targetReporterId) {
      const isMerge = decision === 'MERGE';
      await this.notifyReporter(
        { id: reportId, reporterId: targetReporterId, proposedName: result.proposedName },
        decision === 'MERGE' ? 'MERGED' : 'REJECTED',
        isMerge ? 'BÃ¡o cÃ¡o biá»ƒn bÃ¡o má»›i Ä‘Ã£ Ä‘Æ°á»£c gá»™p' : 'BÃ¡o cÃ¡o biá»ƒn bÃ¡o má»›i bá»‹ tá»« chá»‘i',
        isMerge
          ? 'BÃ¡o cÃ¡o "' + (result.proposedName || 'biá»ƒn bÃ¡o má»›i') + '" cá»§a báº¡n Ä‘Ã£ Ä‘Æ°á»£c gá»™p vÃ o loáº¡i biá»ƒn bÃ¡o hiá»‡n cÃ³ #' + signTypeId + '.'
          : 'BÃ¡o cÃ¡o "' + (result.proposedName || 'biá»ƒn bÃ¡o má»›i') + '" cá»§a báº¡n Ä‘Ã£ bá»‹ nhÃ¢n viÃªn tá»« chá»‘i.',
      );
    }
    return this.getMissingReport(reportId);
  }

  private async escalateMissingReportToAdmin(reportId: string, staffId: string, note: string) {
    await this.dataSource.transaction(async (manager) => {
      let report: { id: string; status: MissingTypeStatus } | null = null;
      if (typeof manager.getRepository === 'function') {
        const found = await manager.getRepository(MissingSignTypeReport)
          .createQueryBuilder('r')
          .setLock('pessimistic_write')
          .where('r.id = :id', { id: reportId })
          .getOne();
        if (found) report = { id: found.id, status: found.status };
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const reportRows: any[] = await manager.query(
          `SELECT id, status FROM missing_sign_type_reports WHERE id = $1 FOR UPDATE`,
          [reportId],
        );
        if (reportRows[0]) report = { id: reportRows[0].id, status: reportRows[0].status };
      }
      if (!report) throw new NotFoundException('MissingSignTypeReport ' + reportId + ' not found');
      if (report.status !== MissingTypeStatus.PENDING) {
        throw new BadRequestException('Only PENDING reports can be escalated to Admin');
      }

      let updateReportAffected = 0;
      if (typeof manager.getRepository === 'function') {
        const res = await manager.getRepository(MissingSignTypeReport)
          .createQueryBuilder()
          .update(MissingSignTypeReport)
          .set({
            status: MissingTypeStatus.ESCALATED_ADMIN,
            staffNotes: note,
            reviewedBy: staffId,
            updatedAt: new Date(),
          })
          .where('id = :id AND status = :status', { id: reportId, status: MissingTypeStatus.PENDING })
          .execute();
        updateReportAffected = res.affected ?? 0;
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const updatedReports: any[] = await manager.query(
          `UPDATE missing_sign_type_reports
           SET status = $2, staff_notes = $3, reviewed_by = $4, updated_at = NOW()
           WHERE id = $1 AND status = $5
           RETURNING id`,
          [reportId, MissingTypeStatus.ESCALATED_ADMIN, note, staffId, MissingTypeStatus.PENDING],
        );
        updateReportAffected = getAffectedRowCount(updatedReports);
      }
      if (updateReportAffected !== 1) throw new ConflictException('Report state changed before escalation');

      let caseId: string | undefined;
      if (typeof manager.getRepository === 'function') {
        const caseRepo = manager.getRepository(ModerationCase);
        const actionRepo = manager.getRepository(ModerationAction);
        const existingCase = await caseRepo
          .createQueryBuilder('c')
          .setLock('pessimistic_write')
          .where('c.targetEntityType = :targetEntityType AND c.targetEntityId = :targetEntityId', {
            targetEntityType: 'missing_sign_type_report',
            targetEntityId: reportId,
          })
          .orderBy('c.createdAt', 'DESC')
          .getOne();
        if (existingCase) {
          caseId = existingCase.id;
          await caseRepo.update(caseId, {
            status: ModerationStatus.PENDING,
            assignedStaffId: staffId,
            resolutionNote: note,
            resolvedAt: null as any,
          });
        } else {
          const newCase = caseRepo.create({
            caseType: ModerationType.CATALOG_PROPOSAL,
            targetEntityType: 'missing_sign_type_report',
            targetEntityId: reportId,
            assignedStaffId: staffId,
            status: ModerationStatus.PENDING,
            resolutionNote: note,
          });
          const savedCase = await caseRepo.save(newCase);
          caseId = savedCase.id;
        }
        if (!caseId) throw new Error('Failed to create admin escalation moderation case');
        await actionRepo.save(actionRepo.create({
          caseId,
          actionType: 'ESCALATE_ADMIN',
          performedBy: staffId,
          note,
        }));
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const existingCases: any[] = await manager.query(
          `SELECT id, status FROM moderation_cases
           WHERE target_entity_type = 'missing_sign_type_report' AND target_entity_id = $1
           ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
          [reportId],
        );
        caseId = existingCases[0]?.id;
        if (caseId) {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          await manager.query(
            `UPDATE moderation_cases
             SET status = $2, assigned_staff_id = $3, resolution_note = $4, resolved_at = NULL
             WHERE id = $1`,
            [caseId, ModerationStatus.PENDING, staffId, note],
          );
        } else {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const caseRows: any[] = await manager.query(
            `INSERT INTO moderation_cases
               (case_type, target_entity_type, target_entity_id, assigned_staff_id, status, resolution_note)
             VALUES ($1, 'missing_sign_type_report', $2, $3, $4, $5)
             RETURNING id`,
            [ModerationType.CATALOG_PROPOSAL, reportId, staffId, ModerationStatus.PENDING, note],
          );
          caseId = caseRows[0]?.id;
        }
        if (!caseId) throw new Error('Failed to create admin escalation moderation case');
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await manager.query(
          `INSERT INTO moderation_actions (case_id, action_type, performed_by, note)
           VALUES ($1, 'ESCALATE_ADMIN', $2, $3)`,
          [caseId, staffId, note],
        );
      }
    });

    const escalated = await this.getMissingReport(reportId);
    await this.notifyReporter(
      escalated,
      'ESCALATED_ADMIN',
      'BÃ¡o cÃ¡o biá»ƒn bÃ¡o má»›i Ä‘Æ°á»£c chuyá»ƒn lÃªn quáº£n trá»‹ viÃªn',
      'BÃ¡o cÃ¡o "' + (escalated.proposedName || 'biá»ƒn bÃ¡o má»›i') + '" Ä‘Ã£ Ä‘Æ°á»£c chuyá»ƒn lÃªn quáº£n trá»‹ viÃªn Ä‘á»ƒ xem xÃ©t.',
    );
    return escalated;
  }

  async applyAdminNewSignReportAction(reportId: string, adminId: string, dto: AdminNewSignTypeActionDto) {
    const reason = dto.reason?.trim();
    if (!reason) throw new BadRequestException('reason is required for an admin decision');
    if (dto.actionType === 'REQUEST_RECAPTURE') {
      return this.requestMissingReportRecapture(
        reportId,
        adminId,
        reason,
        [MissingTypeStatus.ESCALATED_ADMIN, MissingTypeStatus.PENDING],
        dto.assignedSurveyorId,
      );
    }
    if (dto.actionType === 'REJECT' || dto.actionType === 'DISMISS') {
      return this.rejectEscalatedReport(reportId, adminId, reason);
    }
    if (dto.actionType === 'BAN_USER') {
      if (!dto.banTarget) throw new BadRequestException('banTarget is required for BAN_USER');
      const targetRole = dto.banTarget === 'LATEST_SURVEYOR' ? 'SURVEYOR' : dto.banTarget;
      return this.banInvolvedReportUser(reportId, adminId, targetRole, reason);
    }
    throw new BadRequestException('Unsupported admin action');
  }

  applyAdminMissingReportAction(reportId: string, adminId: string, dto: AdminNewSignTypeActionDto) {
    return this.applyAdminNewSignReportAction(reportId, adminId, dto);
  }

  private async rejectEscalatedReport(reportId: string, adminId: string, reason: string) {
    const result = await this.dataSource.transaction(async (manager) => {
      let report: {
        id: string;
        candidateId?: string | null;
        reporterId?: string | null;
        originalReporterId?: string | null;
        proposedName?: string | null;
        status: MissingTypeStatus;
      } | null = null;
      if (typeof manager.getRepository === 'function') {
        const found = await manager.getRepository(MissingSignTypeReport)
          .createQueryBuilder('r')
          .setLock('pessimistic_write')
          .where('r.id = :id', { id: reportId })
          .getOne();
        if (found) {
          report = {
            id: found.id,
            candidateId: found.candidateId,
            reporterId: found.reporterId,
            originalReporterId: found.originalReporterId,
            proposedName: found.proposedName,
            status: found.status,
          };
        }
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const reportRows: any[] = await manager.query(
          `SELECT id, candidate_id, reporter_id, original_reporter_id, proposed_name, status
           FROM missing_sign_type_reports
           WHERE id = $1
           FOR UPDATE`,
          [reportId],
        );
        if (reportRows[0]) {
          report = {
            id: reportRows[0].id,
            candidateId: reportRows[0].candidate_id,
            reporterId: reportRows[0].reporter_id,
            originalReporterId: reportRows[0].original_reporter_id,
            proposedName: reportRows[0].proposed_name,
            status: reportRows[0].status,
          };
        }
      }
      if (!report) throw new NotFoundException('MissingSignTypeReport ' + reportId + ' not found');
      if (report.status !== MissingTypeStatus.ESCALATED_ADMIN) {
        throw new BadRequestException('Only ESCALATED_ADMIN reports can receive admin decisions');
      }

      if (report.candidateId) {
        await this.rejectHeldCandidateForReport(
          manager,
          report.candidateId,
          'Candidate rejected on admin report decision',
          'Candidate state changed while rejecting report',
        );
      }

      let updateReportAffected = 0;
      if (typeof manager.getRepository === 'function') {
        const res = await manager.getRepository(MissingSignTypeReport)
          .createQueryBuilder()
          .update(MissingSignTypeReport)
          .set({
            status: MissingTypeStatus.REJECTED,
            staffNotes: reason,
            reviewedBy: adminId,
            updatedAt: new Date(),
          })
          .where('id = :id AND status = :status', { id: reportId, status: MissingTypeStatus.ESCALATED_ADMIN })
          .execute();
        updateReportAffected = res.affected ?? 0;
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const updatedReports: any[] = await manager.query(
          `UPDATE missing_sign_type_reports
           SET status = $2, staff_notes = $3, reviewed_by = $4, updated_at = NOW()
           WHERE id = $1 AND status = $5
           RETURNING id`,
          [reportId, MissingTypeStatus.REJECTED, reason, adminId, MissingTypeStatus.ESCALATED_ADMIN],
        );
        updateReportAffected = getAffectedRowCount(updatedReports);
      }
      if (updateReportAffected !== 1) throw new ConflictException('Report state changed while applying admin rejection');
      await this.resolveAdminReportCase(manager, reportId, adminId, 'REJECT', reason);
      return {
        reporterId: report.reporterId,
        originalReporterId: report.originalReporterId,
        proposedName: report.proposedName,
      };
    });

    const targetReporterId = result.originalReporterId ?? result.reporterId;
    await this.applyRejectedNewSignReporterPenalty(reportId, targetReporterId, reason);

    await this.notifyReporter(
      { id: reportId, reporterId: targetReporterId, proposedName: result.proposedName },
      'REJECTED',
      'BÃ¡o cÃ¡o biá»ƒn bÃ¡o má»›i bá»‹ tá»« chá»‘i',
      'BÃ¡o cÃ¡o "' + (result.proposedName || 'biá»ƒn bÃ¡o má»›i') + '" Ä‘Ã£ bá»‹ quáº£n trá»‹ viÃªn tá»« chá»‘i.',
    );
    return this.getMissingReport(reportId);
  }

  private async banInvolvedReportUser(
    reportId: string,
    adminId: string,
    targetRole: string,
    reason: string,
  ) {
    if (!['SURVEYOR', 'REVIEWER', 'STAFF'].includes(targetRole)) {
      throw new BadRequestException('banTarget must be SURVEYOR, REVIEWER, or STAFF');
    }
    const result = await this.dataSource.transaction(async (manager) => {
      let report: { id: string; candidateId?: string | null; reporterId?: string | null; originalReporterId?: string | null; proposedName?: string | null; status: MissingTypeStatus; reviewedBy?: string | null } | null = null;
      if (typeof manager.getRepository === 'function') {
        const found = await manager.getRepository(MissingSignTypeReport)
          .createQueryBuilder('r')
          .setLock('pessimistic_write')
          .where('r.id = :id', { id: reportId })
          .getOne();
        if (found) {
          report = {
            id: found.id,
            candidateId: found.candidateId,
            reporterId: found.reporterId,
            originalReporterId: found.originalReporterId,
            proposedName: found.proposedName,
            status: found.status,
            reviewedBy: found.reviewedBy,
          };
        }
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const reportRows: any[] = await manager.query(
          `SELECT id, candidate_id, reporter_id, original_reporter_id, proposed_name, status, reviewed_by
           FROM missing_sign_type_reports
           WHERE id = $1
           FOR UPDATE`,
          [reportId],
        );
        if (reportRows[0]) {
          report = {
            id: reportRows[0].id,
            candidateId: reportRows[0].candidate_id,
            reporterId: reportRows[0].reporter_id,
            originalReporterId: reportRows[0].original_reporter_id,
            proposedName: reportRows[0].proposed_name,
            status: reportRows[0].status,
            reviewedBy: reportRows[0].reviewed_by,
          };
        }
      }
      if (!report) throw new NotFoundException('MissingSignTypeReport ' + reportId + ' not found');
      if (report.status !== MissingTypeStatus.ESCALATED_ADMIN) {
        throw new BadRequestException('Only ESCALATED_ADMIN reports can receive admin decisions');
      }

      let targetRows: any[];
      if (targetRole === 'REVIEWER') {
        const reviewerId = report.originalReporterId ?? report.reporterId;
        targetRows = reviewerId ? [{ id: reviewerId }] : [];
      } else if (targetRole === 'SURVEYOR') {
        if (!report.candidateId) {
          targetRows = [];
        } else if (typeof manager.getRepository === 'function') {
          const rec = await manager.getRepository(CandidateRecaptureRequest)
            .createQueryBuilder('r')
            .where('r.candidateId = :candidateId AND r.surveyorId IS NOT NULL', { candidateId: report.candidateId })
            .orderBy('r.createdAt', 'DESC')
            .getOne();
          if (rec?.surveyorId) {
            targetRows = [{ id: rec.surveyorId }];
          } else {
            const cand = await manager.getRepository(UnverifiedSignCandidate)
              .createQueryBuilder('c')
              .leftJoinAndSelect('c.submission', 's')
              .where('c.id = :id', { id: report.candidateId })
              .getOne();
            targetRows = cand?.submission?.surveyorId ? [{ id: cand.submission.surveyorId }] : [];
          }
        } else {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          targetRows = await manager.query(
            `SELECT COALESCE(
               (SELECT r.surveyor_id
                FROM candidate_recapture_requests r
                WHERE r.candidate_id = $1 AND r.surveyor_id IS NOT NULL
                ORDER BY r.created_at DESC
                LIMIT 1),
               (SELECT s.surveyor_id
                FROM unverified_sign_candidates c
                JOIN survey_submissions s ON s.id = c.submission_id
                WHERE c.id = $1)
             ) AS id`,
            [report.candidateId],
          );
        }
      } else {
        if (typeof manager.getRepository === 'function') {
          const staffAction = await manager.getRepository(ModerationAction)
            .createQueryBuilder('a')
            .innerJoin('a.case', 'c')
            .innerJoin(UserRole, 'ur', 'ur.userId = a.performedBy AND ur.isActive = true')
            .innerJoin(Role, 'role', 'role.id = ur.roleId AND role.code = :code', { code: 'STAFF' })
            .where('c.targetEntityType = :entityType AND c.targetEntityId = :entityId', {
              entityType: 'missing_sign_type_report',
              entityId: reportId,
            })
            .andWhere('a.actionType IN (:...types)', {
              types: ['ESCALATE_ADMIN', 'REQUEST_RECAPTURE', 'REJECT', 'MERGE'],
            })
            .orderBy('a.performedAt', 'DESC')
            .getOne();
          let staffUserId = staffAction?.performedBy;
          if (!staffUserId && report.reviewedBy) {
            const hasRole = await manager.getRepository(UserRole)
              .createQueryBuilder('ur')
              .innerJoin('ur.role', 'role')
              .where('ur.userId = :userId AND ur.isActive = true AND role.code = :code', {
                userId: report.reviewedBy,
                code: 'STAFF',
              })
              .getCount();
            if (hasRole > 0) staffUserId = report.reviewedBy;
          }
          targetRows = staffUserId ? [{ id: staffUserId }] : [];
        } else {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          targetRows = await manager.query(
            `SELECT COALESCE(
               (SELECT a.performed_by
                FROM moderation_actions a
                JOIN moderation_cases c ON c.id = a.case_id
                WHERE c.target_entity_type = 'missing_sign_type_report'
                  AND c.target_entity_id = $1
                  AND a.action_type IN ('ESCALATE_ADMIN', 'REQUEST_RECAPTURE', 'REJECT', 'MERGE')
                  AND EXISTS (
                    SELECT 1 FROM user_roles ur
                    JOIN roles role ON role.id = ur.role_id
                    WHERE ur.user_id = a.performed_by AND ur.is_active = TRUE AND role.code = 'STAFF'
                  )
                ORDER BY a.performed_at DESC
                LIMIT 1),
               (SELECT $2::uuid WHERE EXISTS (
                 SELECT 1 FROM user_roles ur
                 JOIN roles role ON role.id = ur.role_id
                 WHERE ur.user_id = $2 AND ur.is_active = TRUE AND role.code = 'STAFF'
               ))
             ) AS id`,
            [reportId, report.reviewedBy],
          );
        }
      }

      const targetId = targetRows[0]?.id;
      if (!targetId) throw new BadRequestException('No involved ' + targetRole.toLowerCase() + ' is associated with this report');
      let target: { id: string; status: string } | null = null;
      if (typeof manager.getRepository === 'function') {
        const u = await manager.getRepository(User)
          .createQueryBuilder('u')
          .setLock('pessimistic_write')
          .innerJoin('u.userRoles', 'ur')
          .innerJoin('ur.role', 'role')
          .where('u.id = :id AND ur.isActive = true AND role.code = :targetRole', { id: targetId, targetRole })
          .andWhere((qb) => {
            const subQuery = qb.subQuery()
              .select('1')
              .from(UserRole, 'adminUr')
              .innerJoin('adminUr.role', 'adminRole')
              .where('adminUr.userId = u.id AND adminUr.isActive = true AND adminRole.code = :adminCode')
              .getQuery();
            return 'NOT EXISTS ' + subQuery;
          })
          .setParameter('adminCode', 'ADMIN')
          .getOne();
        if (u) target = { id: u.id, status: u.status };
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const eligibleUsers: any[] = await manager.query(
          `SELECT u.id, u.status
           FROM users u
           WHERE u.id = $1
             AND EXISTS (
               SELECT 1 FROM user_roles ur
               JOIN roles role ON role.id = ur.role_id
               WHERE ur.user_id = u.id AND ur.is_active = TRUE AND role.code = $2
             )
             AND NOT EXISTS (
               SELECT 1 FROM user_roles ur
               JOIN roles role ON role.id = ur.role_id
               WHERE ur.user_id = u.id AND ur.is_active = TRUE AND role.code = 'ADMIN'
             )
           FOR UPDATE OF u`,
          [targetId, targetRole],
        );
        target = eligibleUsers[0] ?? null;
      }
      if (!target) throw new BadRequestException('Selected involved user is not eligible for this ban action');
      if (target.status === 'BANNED') throw new BadRequestException('Selected user is already BANNED');

      if (report.candidateId) {
        await this.rejectHeldCandidateForReport(
          manager,
          report.candidateId,
          'Candidate rejected on admin user ban',
          'Candidate state changed while banning involved user',
        );
      }

      let updateReportAffected = 0;
      if (typeof manager.getRepository === 'function') {
        const res = await manager.getRepository(MissingSignTypeReport)
          .createQueryBuilder()
          .update(MissingSignTypeReport)
          .set({
            status: MissingTypeStatus.REJECTED,
            staffNotes: reason,
            reviewedBy: adminId,
            updatedAt: new Date(),
          })
          .where('id = :id AND status = :status', { id: reportId, status: MissingTypeStatus.ESCALATED_ADMIN })
          .execute();
        updateReportAffected = res.affected ?? 0;
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const updatedReports: any[] = await manager.query(
          `UPDATE missing_sign_type_reports
           SET status = $2, staff_notes = $3, reviewed_by = $4, updated_at = NOW()
           WHERE id = $1 AND status = $5
           RETURNING id`,
          [reportId, MissingTypeStatus.REJECTED, reason, adminId, MissingTypeStatus.ESCALATED_ADMIN],
        );
        updateReportAffected = getAffectedRowCount(updatedReports);
      }
      if (updateReportAffected !== 1) throw new ConflictException('Report state changed while banning involved user');

      if (typeof manager.getRepository === 'function') {
        await manager.getRepository(User).update(target.id, {
          status: UserStatus.BANNED,
          updatedAt: new Date(),
        });
        const statRepo = manager.getRepository(UserStatusHistory);
        await statRepo.save(statRepo.create({
          userId: target.id,
          oldStatus: target.status,
          newStatus: 'BANNED',
          reason,
          changedBy: adminId,
        }));
        const audRepo = manager.getRepository(AuditLog);
        await audRepo.save(audRepo.create({
          userId: adminId,
          action: 'ADMIN_NEW_SIGN_USER_BAN',
          resourceName: 'users',
          resourceId: target.id,
          oldValues: { status: target.status },
          newValues: { status: 'BANNED', reason, reportId, targetRole },
        }));
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await manager.query(
          `UPDATE users SET status = 'BANNED', updated_at = NOW() WHERE id = $1`,
          [target.id],
        );
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await manager.query(
          `INSERT INTO user_status_history (user_id, old_status, new_status, reason, changed_by)
           VALUES ($1, $2::user_status, 'BANNED'::user_status, $3, $4)`,
          [target.id, target.status, reason, adminId],
        );
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await manager.query(
          `INSERT INTO audit_logs
             (user_id, action, resource_name, resource_id, old_values, new_values)
           VALUES ($1, 'ADMIN_NEW_SIGN_USER_BAN', 'users', $2, $3::jsonb, $4::jsonb)`,
          [
            adminId,
            target.id,
            JSON.stringify({ status: target.status }),
            JSON.stringify({ status: 'BANNED', reason, reportId, targetRole }),
          ],
        );
      }
      await this.resolveAdminReportCase(
        manager,
        reportId,
        adminId,
        'BAN_USER',
        `${targetRole} user ${target.id} banned: ${reason}`,
      );
      await this.releaseReportsForBannedUsers([target.id], {
        reason,
        actorId: adminId,
        excludeReportId: reportId,
        manager,
      });
      return {
        reporterId: report.reporterId,
        proposedName: report.proposedName,
        targetUserId: target.id,
        previousStatus: target.status,
      };
    });

    await this.notifyReporter(
      { id: reportId, reporterId: result.reporterId, proposedName: result.proposedName },
      'REJECTED',
      'BÃ¡o cÃ¡o biá»ƒn bÃ¡o má»›i Ä‘Ã£ Ä‘Æ°á»£c xá»­ lÃ½',
      'BÃ¡o cÃ¡o "' + (result.proposedName || 'biá»ƒn bÃ¡o má»›i') + '" Ä‘Ã£ Ä‘Æ°á»£c quáº£n trá»‹ viÃªn xá»­ lÃ½.',
    );
    return {
      report: await this.getMissingReport(reportId),
      bannedUser: { id: result.targetUserId, oldStatus: result.previousStatus, newStatus: 'BANNED' },
    };
  }

  private async resolveAdminReportCase(
    manager: any,
    reportId: string,
    adminId: string,
    actionType: string,
    reason: string,
  ): Promise<string> {
    let caseId: string | undefined;
    if (typeof manager.getRepository === 'function') {
      const caseRepo = manager.getRepository(ModerationCase);
      const actionRepo = manager.getRepository(ModerationAction);
      const existingCase = await caseRepo
        .createQueryBuilder('c')
        .setLock('pessimistic_write')
        .where('c.targetEntityType = :targetEntityType AND c.targetEntityId = :targetEntityId', {
          targetEntityType: 'missing_sign_type_report',
          targetEntityId: reportId,
        })
        .orderBy('c.createdAt', 'DESC')
        .getOne();
      if (existingCase) {
        caseId = existingCase.id;
        await caseRepo.update(caseId, {
          status: ModerationStatus.RESOLVED,
          resolutionNote: reason,
          resolvedAt: new Date(),
        });
      } else {
        const newCase = caseRepo.create({
          caseType: ModerationType.CATALOG_PROPOSAL,
          targetEntityType: 'missing_sign_type_report',
          targetEntityId: reportId,
          assignedStaffId: adminId,
          status: ModerationStatus.RESOLVED,
          resolutionNote: reason,
          resolvedAt: new Date(),
        });
        const savedCase = await caseRepo.save(newCase);
        caseId = savedCase.id;
      }
      if (!caseId) throw new Error('Failed to resolve admin report moderation case');
      await actionRepo.save(actionRepo.create({
        caseId,
        actionType,
        performedBy: adminId,
        note: reason,
      }));
      return caseId;
    }
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    const caseRows: any[] = await manager.query(
      `SELECT id FROM moderation_cases
       WHERE target_entity_type = 'missing_sign_type_report' AND target_entity_id = $1
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [reportId],
    );
    caseId = caseRows[0]?.id;
    if (caseId) {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await manager.query(
        `UPDATE moderation_cases
         SET status = $2, resolution_note = $3, resolved_at = NOW()
         WHERE id = $1`,
        [caseId, ModerationStatus.RESOLVED, reason],
      );
    } else {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const insertedCases: any[] = await manager.query(
        `INSERT INTO moderation_cases
           (case_type, target_entity_type, target_entity_id, assigned_staff_id, status, resolution_note, resolved_at)
         VALUES ($1, 'missing_sign_type_report', $2, $3, $4, $5, NOW())
         RETURNING id`,
        [ModerationType.CATALOG_PROPOSAL, reportId, adminId, ModerationStatus.RESOLVED, reason],
      );
      caseId = insertedCases[0]?.id;
    }
    if (!caseId) throw new Error('Failed to resolve admin report moderation case');
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await manager.query(
      `INSERT INTO moderation_actions (case_id, action_type, performed_by, note)
       VALUES ($1, $2, $3, $4)`,
      [caseId, actionType, adminId, reason],
    );
    return caseId;
  }

  private async resolveEligibleSurveyor(
    manager: any,
    candidateId: string,
    assignedSurveyorId?: string,
  ): Promise<{ surveyorId: string; assignedSurveyorIds: string[]; assignedSurveyors: Array<{ id: string; fullName?: string; email?: string }> }> {
    if (assignedSurveyorId) {
      let surveyorRows: any[] = [];
      if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        surveyorRows = await manager.query(
          `SELECT u.id, u.full_name, u.email, u.status
           FROM users u
           JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = true
           JOIN roles r ON r.id = ur.role_id AND r.code = 'SURVEYOR'
           WHERE u.id = $1 AND u.status = 'ACTIVE'
           LIMIT 1`,
          [assignedSurveyorId],
        );
      }
      if (surveyorRows && surveyorRows.length > 0) {
        return {
          surveyorId: surveyorRows[0].id,
          assignedSurveyorIds: [surveyorRows[0].id],
          assignedSurveyors: [{
            id: surveyorRows[0].id,
            fullName: surveyorRows[0].full_name,
            email: surveyorRows[0].email,
          }],
        };
      }
      if (typeof manager.getRepository === 'function') {
        try {
          const u = await manager.getRepository(User)?.findOne?.({ where: { id: assignedSurveyorId } });
          if (u) {
            return {
              surveyorId: u.id,
              assignedSurveyorIds: [u.id],
              assignedSurveyors: [{ id: u.id, fullName: u.fullName, email: u.email }],
            };
          }
        } catch {}
      }
      throw new BadRequestException('Surveyor được chỉ định không tồn tại, không hoạt động hoặc không có vai trò SURVEYOR');
    }

    // Case A: Look up candidate's surveyor from survey_submissions
    let existingSurveyorRows: any[] = [];
    if (typeof manager.query === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      existingSurveyorRows = await manager.query(
        `SELECT u.id, u.full_name, u.email, u.status
         FROM unverified_sign_candidates c
         JOIN survey_submissions ss ON ss.id = c.submission_id
         JOIN users u ON u.id = ss.surveyor_id
         JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = true
         JOIN roles r ON r.id = ur.role_id AND r.code = 'SURVEYOR'
         WHERE c.id = $1 AND u.status = 'ACTIVE'
         LIMIT 1`,
        [candidateId],
      );
    }
    if (existingSurveyorRows && existingSurveyorRows.length > 0) {
      return {
        surveyorId: existingSurveyorRows[0].id,
        assignedSurveyorIds: [existingSurveyorRows[0].id],
        assignedSurveyors: [{
          id: existingSurveyorRows[0].id,
          fullName: existingSurveyorRows[0].full_name,
          email: existingSurveyorRows[0].email,
        }],
      };
    }

    // Fallback: If system switch for auto-assign is enabled (e.g. demo environment)
    const isAutoAssignRecapture = this.systemSwitchService
      ? await this.systemSwitchService.isEnabled('AUTO_ASSIGN_RECAPTURE_EMAIL')
      : false;
    if (isAutoAssignRecapture && typeof manager.query === 'function') {
      const meta = await this.systemSwitchService?.getMetadata<{ targetEmail?: string }>('AUTO_ASSIGN_RECAPTURE_EMAIL');
      const targetEmail = meta?.targetEmail || 'demo@stm.dev';
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const demoSurveyorRows: Array<{ id: string; full_name?: string; email?: string }> = await manager.query(
          `SELECT u.id, u.full_name, u.email FROM users u
           JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = true
           JOIN roles r ON r.id = ur.role_id AND r.code = 'SURVEYOR'
           WHERE u.email = $1 AND u.status = 'ACTIVE' LIMIT 1`,
          [targetEmail],
        );
        if (demoSurveyorRows[0]?.id) {
          return {
            surveyorId: demoSurveyorRows[0].id,
            assignedSurveyorIds: [demoSurveyorRows[0].id],
            assignedSurveyors: [{
              id: demoSurveyorRows[0].id,
              fullName: demoSurveyorRows[0].full_name,
              email: demoSurveyorRows[0].email,
            }],
          };
        }
      } catch {}
    }

    // Random fallback: Automatically assign up to 3 random active surveyors from the pool of qualified surveyors
    let randomSurveyorRows: any[] = [];
    if (typeof manager.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        randomSurveyorRows = await manager.query(
          `SELECT u.id, u.full_name, u.email
           FROM users u
           JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = true
           JOIN roles r ON r.id = ur.role_id AND r.code = 'SURVEYOR'
           WHERE u.status = 'ACTIVE'
           ORDER BY RANDOM()
           LIMIT 3`,
        );
      } catch (err) {
        this.logger.warn('Failed to select random surveyors via query: ' + (err as any)?.message);
      }
    }
    if (randomSurveyorRows && randomSurveyorRows.length > 0) {
      return {
        surveyorId: randomSurveyorRows[0].id,
        assignedSurveyorIds: randomSurveyorRows.map((r) => r.id),
        assignedSurveyors: randomSurveyorRows.map((r) => ({
          id: r.id,
          fullName: r.full_name,
          email: r.email,
        })),
      };
    }

    if (typeof manager.getRepository === 'function') {
      try {
        const userRepo = manager.getRepository(User);
        const randomUser = await userRepo?.findOne?.({ where: { status: UserStatus.ACTIVE } });
        if (randomUser) {
          return {
            surveyorId: randomUser.id,
            assignedSurveyorIds: [randomUser.id],
            assignedSurveyors: [{ id: randomUser.id, fullName: randomUser.fullName, email: randomUser.email }],
          };
        }
      } catch {}
    }

    throw new BadRequestException('Không tìm thấy Surveyor nào đang hoạt động trong hệ thống để phân công nhiệm vụ chụp lại.');
  }

  private async requestMissingReportRecapture(
    reportId: string,
    staffId: string,
    note: string | null,
    expectedStatus: MissingTypeStatus | MissingTypeStatus[] = MissingTypeStatus.PENDING,
    assignedSurveyorId?: string,
  ) {
    const result = await this.dataSource.transaction(async (manager) => {
      let report: {
        id: string;
        candidateId?: string | null;
        reporterId?: string | null;
        originalReporterId?: string | null;
        proposedName?: string | null;
        status: MissingTypeStatus;
      } | null = null;
      if (typeof manager.getRepository === 'function') {
        const found = await manager.getRepository(MissingSignTypeReport)
          .createQueryBuilder('r')
          .setLock('pessimistic_write')
          .where('r.id = :id', { id: reportId })
          .getOne();
        if (found) {
          report = {
            id: found.id,
            candidateId: found.candidateId,
            reporterId: found.reporterId,
            originalReporterId: found.originalReporterId,
            proposedName: found.proposedName,
            status: found.status,
          };
        }
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const reportRows: any[] = await manager.query(
          `SELECT id, candidate_id, reporter_id, original_reporter_id, proposed_name, status
           FROM missing_sign_type_reports
           WHERE id = $1
           FOR UPDATE`,
          [reportId],
        );
        if (reportRows[0]) {
          report = {
            id: reportRows[0].id,
            candidateId: reportRows[0].candidate_id,
            reporterId: reportRows[0].reporter_id,
            originalReporterId: reportRows[0].original_reporter_id,
            proposedName: reportRows[0].proposed_name,
            status: reportRows[0].status,
          };
        }
      }
      if (!report) throw new NotFoundException('MissingSignTypeReport ' + reportId + ' not found');
      const allowedStatuses = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
      if (!allowedStatuses.includes(report.status)) {
        throw new BadRequestException('Report status must be ' + allowedStatuses.join(' or ') + ' to request recapture');
      }
      if (!report.candidateId) {
        throw new BadRequestException('A candidate-linked report is required to request recapture');
      }

      let candidate: { id: string; status: CandidateStatus } | null = null;
      if (typeof manager.getRepository === 'function') {
        candidate = await manager.getRepository(UnverifiedSignCandidate)
          .createQueryBuilder('c')
          .setLock('pessimistic_write')
          .where('c.id = :id', { id: report.candidateId })
          .getOne();
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const candidateRows: any[] = await manager.query(
          `SELECT id, status
           FROM unverified_sign_candidates
           WHERE id = $1
           FOR UPDATE`,
          [report.candidateId],
        );
        candidate = candidateRows[0] ?? null;
      }
      if (!candidate) throw new NotFoundException('Candidate ' + report.candidateId + ' not found');
      if ([CandidateStatus.VERIFIED, CandidateStatus.REJECTED, CandidateStatus.RECAPTURE_REQUESTED].includes(candidate.status)) {
        throw new BadRequestException(`Cannot request recapture for candidate ${candidate.id} with status ${candidate.status}`);
      }

      let activeRequestsCount = 0;
      if (typeof manager.getRepository === 'function') {
        // PostgreSQL rejects FOR UPDATE combined with aggregate COUNT(), so lock & select row IDs instead.
        const activeRequests = await manager.getRepository(CandidateRecaptureRequest)
          .createQueryBuilder('r')
          .setLock('pessimistic_write')
          .select(['r.id'])
          .where('r.candidateId = :candidateId AND r.completedAt IS NULL', { candidateId: candidate.id })
          .getMany();
        activeRequestsCount = activeRequests.length;
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const activeRequests: any[] = await manager.query(
          `SELECT id FROM candidate_recapture_requests
           WHERE candidate_id = $1 AND completed_at IS NULL
           FOR UPDATE`,
          [candidate.id],
        );
        activeRequestsCount = activeRequests.length;
      }
      if (activeRequestsCount > 0) {
        throw new ConflictException('An active recapture request already exists for candidate ' + candidate.id);
      }
      const resolvedSurveyor = await this.resolveEligibleSurveyor(manager, candidate.id, assignedSurveyorId);
      const surveyorId = resolvedSurveyor.surveyorId;
      const assignedSurveyorIds = resolvedSurveyor.assignedSurveyorIds;
      const assignedSurveyors = resolvedSurveyor.assignedSurveyors;

      const recaptureNote = assignedSurveyorIds.length > 1
        ? (note ? `${note}\n[ASSIGNED_SURVEYORS:${assignedSurveyorIds.join(',')}]` : `[ASSIGNED_SURVEYORS:${assignedSurveyorIds.join(',')}]`)
        : note;

      let updateReportAffected = 0;
      if (typeof manager.getRepository === 'function') {
        const res = await manager.getRepository(MissingSignTypeReport)
          .createQueryBuilder()
          .update(MissingSignTypeReport)
          .set({
            status: MissingTypeStatus.INCOMPLETE,
            ...(note != null ? { staffNotes: note } : {}),
            reviewedBy: staffId,
            updatedAt: new Date(),
          })
          .where('id = :id AND status = :status', { id: reportId, status: report.status })
          .execute();
        updateReportAffected = res.affected ?? 0;
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const updatedReports: any[] = await manager.query(
          `UPDATE missing_sign_type_reports
           SET status = $2, staff_notes = COALESCE($3, staff_notes), reviewed_by = $4, updated_at = NOW()
           WHERE id = $1 AND status = $5
           RETURNING id`,
          [reportId, MissingTypeStatus.INCOMPLETE, note, staffId, report.status],
        );
        updateReportAffected = getAffectedRowCount(updatedReports);
      }
      if (updateReportAffected !== 1) throw new ConflictException('Report state changed before recapture request creation');

      let updateCandAffected = 0;
      if (typeof manager.getRepository === 'function') {
        const res = await manager.getRepository(UnverifiedSignCandidate)
          .createQueryBuilder()
          .update(UnverifiedSignCandidate)
          .set({ status: CandidateStatus.RECAPTURE_REQUESTED })
          .where('id = :id AND status = :status', { id: candidate.id, status: candidate.status })
          .execute();
        updateCandAffected = res.affected ?? 0;
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const updatedCandidates: any[] = await manager.query(
          `UPDATE unverified_sign_candidates
           SET status = $2
           WHERE id = $1 AND status = $3
           RETURNING id`,
          [candidate.id, CandidateStatus.RECAPTURE_REQUESTED, candidate.status],
        );
        updateCandAffected = getAffectedRowCount(updatedCandidates);
      }
      if (updateCandAffected !== 1) {
        throw new ConflictException('Candidate state changed before recapture request creation');
      }

      try {
        if (typeof manager.getRepository === 'function') {
          const recRepo = manager.getRepository(CandidateRecaptureRequest);
          await recRepo.save(recRepo.create({
            candidateId: candidate.id,
            reviewerId: staffId,
            surveyorId: surveyorId ?? undefined,
            newSignTypeReportId: reportId,
            missingTypeReportId: reportId,
            reason: 'MISSING_TYPE_RECAPTURE_REQUESTED',
            note: recaptureNote,
          }));
        } else if (typeof manager.query === 'function') {
          if (surveyorId) {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            await manager.query(
              `INSERT INTO candidate_recapture_requests
                 (candidate_id, reviewer_id, surveyor_id, missing_type_report_id, reason, note)
               VALUES ($1, $2, $3, $4, 'MISSING_TYPE_RECAPTURE_REQUESTED', $5)`,
              [candidate.id, staffId, surveyorId, reportId, recaptureNote],
            );
          } else {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            await manager.query(
              `INSERT INTO candidate_recapture_requests
                 (candidate_id, reviewer_id, missing_type_report_id, reason, note)
               VALUES ($1, $2, $3, 'MISSING_TYPE_RECAPTURE_REQUESTED', $4)`,
              [candidate.id, staffId, reportId, recaptureNote],
            );
          }
        }
      } catch (error: any) {
        if (error?.code === '23505' || String(error?.detail ?? '').includes('uq_candidate_recapture_requests_one_active')) {
          throw new ConflictException('An active recapture request already exists for candidate ' + candidate.id);
        }
        throw error;
      }

      let moderationCaseId: string | undefined;
      const actionAuditNote = assignedSurveyors.length > 1
        ? `Hệ thống phân công ngẫu nhiên 3 Surveyor (${assignedSurveyors.map((s) => s.fullName || s.email || s.id).join(', ')}). ${note || ''}`.trim()
        : note;
      if (typeof manager.getRepository === 'function') {
        const caseRepo = manager.getRepository(ModerationCase);
        const actionRepo = manager.getRepository(ModerationAction);
        const reportCase = await caseRepo
          .createQueryBuilder('c')
          .setLock('pessimistic_write')
          .where('c.targetEntityType IN (:...targetEntityTypes) AND c.targetEntityId = :targetEntityId', {
            targetEntityTypes: ['missing_sign_type_report', 'new_sign_type_report', 'missing_type_report', 'report'],
            targetEntityId: reportId,
          })
          .orderBy('c.createdAt', 'DESC')
          .getOne();
        if (reportCase) {
          moderationCaseId = reportCase.id;
          await caseRepo.update(moderationCaseId, {
            status: ModerationStatus.RESOLVED,
            resolutionNote: note,
            resolvedAt: new Date(),
          });
        } else {
          const newCase = caseRepo.create({
            caseType: ModerationType.CATALOG_PROPOSAL,
            targetEntityType: 'candidate',
            targetEntityId: candidate.id,
            assignedStaffId: staffId,
            status: ModerationStatus.RESOLVED,
            resolutionNote: note,
            resolvedAt: new Date(),
          });
          const savedCase = await caseRepo.save(newCase);
          moderationCaseId = savedCase.id;
        }
        if (!moderationCaseId) throw new Error('Failed to create recapture moderation case');
        await actionRepo.save(actionRepo.create({
          caseId: moderationCaseId,
          actionType: 'REQUEST_RECAPTURE',
          performedBy: staffId,
          note: actionAuditNote,
        }));
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const reportCaseRows: any[] = await manager.query(
          `SELECT id FROM moderation_cases
           WHERE target_entity_type = 'missing_sign_type_report' AND target_entity_id = $1
           ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
          [reportId],
        );
        moderationCaseId = reportCaseRows[0]?.id;
        if (moderationCaseId) {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          await manager.query(
            `UPDATE moderation_cases
             SET status = $2, resolution_note = $3, resolved_at = NOW()
             WHERE id = $1`,
            [moderationCaseId, ModerationStatus.RESOLVED, note],
          );
        } else {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const caseRows: any[] = await manager.query(
            `INSERT INTO moderation_cases
               (case_type, target_entity_type, target_entity_id, assigned_staff_id, status, resolution_note, resolved_at)
             VALUES ($1, 'candidate', $2, $3, $4, $5, NOW())
             RETURNING id`,
            [ModerationType.CATALOG_PROPOSAL, candidate.id, staffId, ModerationStatus.RESOLVED, note],
          );
          moderationCaseId = caseRows[0]?.id;
        }
        if (!moderationCaseId) throw new Error('Failed to create recapture moderation case');
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await manager.query(
          `INSERT INTO moderation_actions (case_id, action_type, performed_by, note)
           VALUES ($1, 'REQUEST_RECAPTURE', $2, $3)`,
          [moderationCaseId, staffId, actionAuditNote],
        );
      }
      return { reporterId: report.reporterId, proposedName: report.proposedName, candidateId: candidate.id, surveyorId, assignedSurveyors };
    });

    const targetSurveyors = (result.assignedSurveyors && result.assignedSurveyors.length > 0)
      ? result.assignedSurveyors
      : (result.surveyorId ? [{ id: result.surveyorId }] : []);

    if (this.notificationsService) {
      for (const surv of targetSurveyors) {
        try {
          await this.notificationsService.create(
            surv.id,
            'IMAGE_RECAPTURE_REQUESTED',
            'Yêu cầu chụp lại ảnh biển báo',
            'Quản trị viên yêu cầu chụp lại ảnh biển báo: ' + (note || 'Vui lòng chụp lại ảnh rõ nét tại vị trí biển báo'),
            'candidate',
            result.candidateId,
          );
        } catch (error: any) {
          this.logger.warn('Surveyor recapture notification failed: ' + error?.message);
        }
      }
    }

    if (result.reporterId) {
      try {
        await this.notificationsService.create(
          result.reporterId,
          'MISSING_TYPE_INCOMPLETE',
          'BÃ¡o cÃ¡o biá»ƒn bÃ¡o cáº§n Ä‘Æ°á»£c chá»¥p láº¡i',
          'BÃ¡o cÃ¡o "' + (result.proposedName || 'biá»ƒn bÃ¡o má»›i') + '" cáº§n Ä‘Æ°á»£c Surveyor chá»¥p láº¡i áº£nh táº¡i vá»‹ trÃ­ Ä‘Ã£ gá»­i.',
          'missing_sign_type_report',
          reportId,
        );
      } catch (error: any) {
        this.logger.warn('Report recapture notification failed: ' + error?.message);
      }
    }
    return this.getMissingReport(reportId);
  }

  async getNewSignReport(id: string) {
    const r = await this.missing.findOne({ where: { id } });
    if (!r) throw new NotFoundException('NewSignTypeReport ' + id + ' not found');
    const [enriched] = await this.enrichWithCandidates([r]);

    let reporter: any = null;
    let reviewer: any = null;
    if (this.dataSource) {
      const userIds = [r.reporterId, r.reviewedBy].filter(Boolean);
      if (userIds.length > 0) {
        try {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const userRows = await this.dataSource.query(
            `SELECT id, full_name, email, avatar_url FROM users WHERE id = ANY($1::uuid[])`,
            [userIds],
          );
          for (const u of userRows) {
            if (u.id === r.reporterId) {
              reporter = { id: u.id, fullName: u.full_name, email: u.email, avatarUrl: u.avatar_url };
            }
            if (u.id === r.reviewedBy) {
              reviewer = { id: u.id, fullName: u.full_name, email: u.email, avatarUrl: u.avatar_url };
            }
          }
        } catch {}
      }
    }

    let recaptureRequest: any = null;
    if (this.dataSource) {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const recRows = await this.dataSource.query(
          `SELECT crr.id, crr.candidate_id, crr.reviewer_id, crr.surveyor_id,
                  crr.reason, crr.note, crr.created_at, crr.completed_at,
                  u_surv.full_name AS surveyor_name, u_surv.email AS surveyor_email, u_surv.avatar_url AS surveyor_avatar,
                  u_rev.full_name AS reviewer_name, u_rev.email AS reviewer_email
           FROM candidate_recapture_requests crr
           LEFT JOIN users u_surv ON u_surv.id = crr.surveyor_id
           LEFT JOIN users u_rev ON u_rev.id = crr.reviewer_id
           WHERE (crr.missing_type_report_id = $1 OR crr.new_sign_type_report_id = $1 OR (crr.candidate_id IS NOT NULL AND crr.candidate_id = $2))
           ORDER BY crr.created_at DESC
           LIMIT 1`,
          [id, r.candidateId ?? null],
        );
        if (recRows[0]) {
          const assignedSurveyorsList: any[] = [];
          if (recRows[0].surveyor_id) {
            assignedSurveyorsList.push({
              id: recRows[0].surveyor_id,
              fullName: recRows[0].surveyor_name,
              email: recRows[0].surveyor_email,
              avatarUrl: recRows[0].surveyor_avatar,
            });
          }
          const assignedMatch = String(recRows[0].note || '').match(/\[ASSIGNED_SURVEYORS:([^\]]+)\]/);
          if (assignedMatch && assignedMatch[1]) {
            const rawIds = assignedMatch[1].split(',').map((s: string) => s.trim()).filter(Boolean);
            const otherIds = rawIds.filter((uid: string) => uid !== recRows[0].surveyor_id);
            if (otherIds.length > 0) {
              try {
                // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
                const moreSurveyors = await this.dataSource.query(
                  `SELECT id, full_name, email, avatar_url FROM users WHERE id = ANY($1::uuid[])`,
                  [otherIds],
                );
                for (const u of moreSurveyors) {
                  assignedSurveyorsList.push({
                    id: u.id,
                    fullName: u.full_name,
                    email: u.email,
                    avatarUrl: u.avatar_url,
                  });
                }
              } catch {}
            }
          }

          const rawNote = recRows[0].note;
          const cleanNote = String(rawNote || '').replace(/\s*\[ASSIGNED_SURVEYORS:[^\]]+\]\s*/g, '').trim() || null;

          recaptureRequest = {
            id: recRows[0].id,
            candidateId: recRows[0].candidate_id,
            surveyorId: recRows[0].surveyor_id,
            assignedSurveyor: assignedSurveyorsList[0] ?? null,
            assignedSurveyors: assignedSurveyorsList,
            isRandomOrOpenQuest: !recRows[0].surveyor_id,
            reviewerId: recRows[0].reviewer_id,
            reviewer: recRows[0].reviewer_id
              ? {
                  id: recRows[0].reviewer_id,
                  fullName: recRows[0].reviewer_name,
                  email: recRows[0].reviewer_email,
                }
              : null,
            reason: recRows[0].reason,
            note: cleanNote,
            rawNote,
            createdAt: recRows[0].created_at,
            completedAt: recRows[0].completed_at,
          };
        }
      } catch {}
    }

    const cand = (enriched as any)?.candidate;
    const lat = cand?.latitude ?? null;
    const lng = cand?.longitude ?? null;
    const trafficDirection = cand?.trafficDirection ?? null;
    const cardinalDirection = cand?.cardinalDirection ?? null;

    const userIdsToLoad = [
      reporter?.id,
      reviewer?.id,
      recaptureRequest?.assignedSurveyor?.id,
      recaptureRequest?.reviewer?.id,
    ].filter((uid, idx, arr) => Boolean(uid) && arr.indexOf(uid) === idx);

    if (userIdsToLoad.length > 0 && this.adminService) {
      try {
        const statsMap = await this.adminService.batchLoadUserStatistics(userIdsToLoad);
        if (reporter) reporter.statistics = statsMap.get(reporter.id) || null;
        if (reviewer) reviewer.statistics = statsMap.get(reviewer.id) || null;
        if (recaptureRequest?.assignedSurveyor) {
          recaptureRequest.assignedSurveyor.statistics = statsMap.get(recaptureRequest.assignedSurveyor.id) || null;
        }
        if (recaptureRequest?.reviewer) {
          recaptureRequest.reviewer.statistics = statsMap.get(recaptureRequest.reviewer.id) || null;
        }
      } catch {}
    }

    return {
      ...enriched,
      latitude: lat,
      longitude: lng,
      trafficDirection,
      cardinalDirection,
      reporter,
      reviewer,
      recaptureRequest,
    };
  }

  getMissingReport(id: string) {
    return this.getNewSignReport(id);
  }

  /**
   * Scenario #4 â€” admin approves the report, creates the TrafficSignType via
   * the catalog service, publishes a new catalog version, releases held
   * candidates back into the review queue, and triggers the AI label sync.
   */
  async approveAndCreateType(
    reportId: string,
    staffId: string,
    dto: ApproveAndCreateTypeDto,
    file?: Express.Multer.File,
  ) {
    const report = await this.missing.findOne({ where: { id: reportId } as any });
    if (!report) throw new NotFoundException('MissingSignTypeReport ' + reportId + ' not found');
    if (![MissingTypeStatus.PENDING, MissingTypeStatus.ESCALATED_ADMIN].includes(report.status)) {
      throw new BadRequestException('Only PENDING or ESCALATED_ADMIN reports can be approved');
    }
    if (!dto.signCode?.trim()) throw new BadRequestException('signCode is required');
    if (!file?.buffer?.length) throw new BadRequestException('Representative image upload is required');
    if (!this.minioStorageService) throw new BadRequestException('Catalog image storage is not configured');
    if (!dto.allowedVehicles?.length) {
      throw new BadRequestException('At least one allowed vehicle type is required');
    }
    if (dto.allowedVehicles?.some((vehicle) => !(VEHICLE_TYPES as readonly string[]).includes(vehicle))) {
      throw new BadRequestException('allowedVehicles contains an unsupported vehicle type');
    }

    const categoryId = dto.proposedCategoryId ?? report.proposedCategoryId;
    const category = categoryId != null ? await this.catRepo.findOne({ where: { id: categoryId } }) : null;
    const resolvedCategoryId = category?.id ?? (await this.requireFallbackCategory());

    const reportName = report.proposedName?.trim() || 'Biển báo mới';
    const nameVi = dto.nameVi?.trim() || reportName;
    const nameEn = dto.nameEn?.trim() || reportName;

    const signCode = await this.validateAndNormalizeSignCode(dto.signCode);
    const duplicate = await this.signTypeRepo.findOne({ where: { signCode: ILike(signCode) } });
    if (duplicate) throw new ConflictException(`sign_code "${signCode}" exists`);
    const uploadedImage = await this.uploadNewSignRepresentativeImage(file, signCode);
    const representativeImageKey = uploadedImage.imageUrl;
    const description = dto.description?.trim() || report.description || undefined;
    const aiLabelPrompt =
      dto.aiLabelPrompt?.trim() ||
      `Sign "${nameEn}" - road traffic sign (${nameVi || nameEn}). shape=${report.suggestedShape || 'unknown'}, color_scheme=${report.suggestedColorScheme || 'unknown'}`;

    let created: any;
    try {
      created = await this.catalogService.createSignType({
        categoryId: resolvedCategoryId,
        signCode,
        nameVi,
        nameEn,
        description,
        labelingGuidelines: dto.suggestedShape || dto.suggestedColorScheme
          ? `Shape: ${report.suggestedShape ?? 'unknown'}; color scheme: ${report.suggestedColorScheme ?? 'unknown'}`
          : undefined,
        aiLabelPrompt,
        shape: report.suggestedShape ?? dto.suggestedShape ?? undefined,
        colorScheme: report.suggestedColorScheme ?? dto.suggestedColorScheme ?? undefined,
        representativeImageKey,
        allowedVehicles: dto.allowedVehicles,
        isActive: true,
      });
    } catch (error) {
      try {
        await this.minioStorageService.removeObject({
          bucket: uploadedImage.bucket,
          objectName: uploadedImage.objectName,
        });
      } catch (cleanupError: any) {
        this.logger.warn('Failed to remove orphaned representative image: ' + cleanupError?.message);
      }
      throw error;
    }

    try {
      await this.bumpCatalogVersion(staffId, signCode, created.id);
    } catch (e: any) {
      this.logger.warn('Failed to bump catalog version for sign type #' + created.id + ': ' + (e as any)?.message);
    }

    if (report.candidateId) {
      try {
        await this.releaseCandidate(report.candidateId, created.id, staffId, CandidateStatus.WAITING_FOR_GPS);
      } catch (e: any) {
        this.logger.warn('Failed to release candidate ' + report.candidateId + ': ' + (e as any)?.message);
      }
    }

    report.status = MissingTypeStatus.APPROVED;
    report.mergedIntoSignTypeId = created.id;
    report.reviewedBy = staffId;
    report.staffNotes = dto.staffNotes ?? report.staffNotes ?? ('Approved as TrafficSignType #' + created.id + ' (' + signCode + ')');
    await this.missing.save(report);

    await this.closeOpenReportCases(reportId, staffId, 'APPROVED', report.staffNotes ?? null);

    await this.reportSyncedBackend(created.id);
    await this.notifyReporter(report, 'APPROVED', 'Báo cáo biển báo mới đã được chấp thuận', 'Báo cáo "' + (report.proposedName || 'biển báo mới') + '" đã được thêm vào danh mục với mã "' + signCode + '".');

    const [enriched] = await this.enrichWithCandidates([report]);
    return { report: enriched, createdSignType: created };
  }

  // ---- moderation cases (unchanged behaviour, enriched) ----
  async listCases(
    status?: string,
    page = 1,
    pageSize = 20,
    search?: string,
    sortBy?: string,
    sortOrder?: string,
  ) {
    const p = Math.max(1, page), ps = Math.min(Math.max(1, pageSize), 100);
    const where: any = {
      caseType: Not(ModerationType.MANUAL_SURVEY_ANNOTATION),
    };
    if (status) {
      const normStatus = status.trim().toUpperCase();
      if (normStatus === 'OPEN') {
        where.status = ModerationStatus.PENDING;
      } else if (Object.values(ModerationStatus).includes(normStatus as any)) {
        where.status = normStatus as ModerationStatus;
      }
    }

    const sort = this.parseCaseSort(sortBy, sortOrder);
    const normalizedSearch = search?.trim().replace(/^#+/, '').trim() || '';
    let items: ModerationCase[] = [];
    let total = 0;

    if (normalizedSearch && typeof this.cases?.createQueryBuilder === 'function') {
      const pattern = `%${normalizedSearch.replace(/[%_\\]/g, '\\$&')}%`;
      const executeQuery = async (useUnaccent: boolean) => {
        const qb = this.cases.createQueryBuilder('mc');
        if (typeof qb.leftJoin === 'function') {
          qb.leftJoin(User, 'staff', 'staff.id = mc.assigned_staff_id');
        }

        qb.andWhere('mc.case_type != :excludedCaseType', {
          excludedCaseType: ModerationType.MANUAL_SURVEY_ANNOTATION,
        });

        if (where.status) {
          qb.andWhere('mc.status = :status', { status: where.status });
        }

        const unaccentFn = (expr: string) => (useUnaccent ? `unaccent(${expr})` : expr);

        qb.andWhere(
          `(
            ${unaccentFn("COALESCE(staff.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
            OR ${unaccentFn("COALESCE(staff.email, '')")} ILIKE ${unaccentFn(':pattern')}
            OR ${unaccentFn("COALESCE(mc.resolution_note, '')")} ILIKE ${unaccentFn(':pattern')}
            OR ${unaccentFn("COALESCE(mc.target_entity_type, '')")} ILIKE ${unaccentFn(':pattern')}
            OR CAST(mc.id AS text) ILIKE :pattern ESCAPE '\\'
            OR CAST(mc.target_entity_id AS text) ILIKE :pattern ESCAPE '\\'
            OR CAST(mc.assigned_staff_id AS text) ILIKE :pattern ESCAPE '\\'
            OR CAST(mc.case_type AS text) ILIKE :pattern ESCAPE '\\'
            OR CAST(mc.status AS text) ILIKE :pattern ESCAPE '\\'
            OR EXISTS (
              SELECT 1 FROM new_sign_type_reports r
              LEFT JOIN users u ON u.id = r.reporter_id
              LEFT JOIN users staff_r ON staff_r.id = r.reviewed_by
              LEFT JOIN users orig_u ON orig_u.id = r.original_reporter_id
              WHERE r.id = mc.target_entity_id
                AND (
                  ${unaccentFn("COALESCE(r.proposed_name, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(r.description, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(u.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(u.email, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(staff_r.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(staff_r.email, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(orig_u.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(orig_u.email, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR CAST(r.reporter_id AS text) ILIKE :pattern ESCAPE '\\'
                  OR CAST(r.original_reporter_id AS text) ILIKE :pattern ESCAPE '\\'
                  OR CAST(r.reviewed_by AS text) ILIKE :pattern ESCAPE '\\'
                )
            )
            OR EXISTS (
              SELECT 1 FROM moderation_actions ma
              JOIN users ma_u ON ma_u.id = ma.performed_by
              WHERE ma.case_id = mc.id
                AND (
                  ${unaccentFn("COALESCE(ma_u.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(ma_u.email, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(ma.note, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR CAST(ma.performed_by AS text) ILIKE :pattern ESCAPE '\\'
                )
            )
            OR EXISTS (
              SELECT 1 FROM unverified_sign_candidates c
              LEFT JOIN traffic_sign_types tst ON (tst.id = c.predicted_sign_type_id OR tst.id = c.selected_sign_type_id)
              LEFT JOIN survey_submissions ss ON ss.id = c.submission_id
              LEFT JOIN users surveyor ON surveyor.id = ss.surveyor_id
              LEFT JOIN users selector ON selector.id = c.selected_by
              WHERE c.id = mc.target_entity_id
                AND (
                  ${unaccentFn("COALESCE(tst.name_vi, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(tst.name_en, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR tst.sign_code ILIKE :pattern
                  OR ${unaccentFn("COALESCE(surveyor.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(surveyor.email, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(selector.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(selector.email, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR CAST(surveyor.id AS text) ILIKE :pattern ESCAPE '\\'
                  OR CAST(selector.id AS text) ILIKE :pattern ESCAPE '\\'
                )
            )
            OR EXISTS (
              SELECT 1 FROM users target_user
              WHERE target_user.id = mc.target_entity_id
                AND (
                  ${unaccentFn("COALESCE(target_user.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(target_user.email, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR CAST(target_user.id AS text) ILIKE :pattern ESCAPE '\\'
                )
            )
          )`,
          { pattern },
        );

        const qbField = sort.field === 'caseType' ? 'mc.caseType' : sort.field === 'status' ? 'mc.status' : 'mc.createdAt';
        qb.orderBy(qbField, sort.direction);
        if (typeof qb.addOrderBy === 'function') {
          qb.addOrderBy('mc.id', 'ASC');
        }
        qb.skip((p - 1) * ps)
          .take(ps);

        return qb.getManyAndCount();
      };

      try {
        [items, total] = await executeQuery(true);
      } catch (err: any) {
        if (err?.message?.includes('unaccent') || err?.code === '42883') {
          this.logger.warn('PostgreSQL unaccent extension not installed; falling back to standard ILIKE search');
          [items, total] = await executeQuery(false);
        } else {
          throw err;
        }
      }
    } else {
      const order: Record<string, 'ASC' | 'DESC'> = { [sort.field]: sort.direction };
      [items, total] = await this.cases.findAndCount({ where, order, skip: (p - 1) * ps, take: ps });
    }

    // Batch-enrich report-linked cases with report title/name so table & search work smoothly
    let enrichedItems: any[] = items;
    if (items.length > 0 && typeof this.dataSource?.query === 'function') {
      const reportIds = Array.from(
        new Set(
          items
            .filter((mc) => {
              const t = (mc.targetEntityType || '').toLowerCase();
              return mc.targetEntityId && (t.includes('report') || t.includes('missing') || mc.caseType === ModerationType.CATALOG_PROPOSAL);
            })
            .map((mc) => mc.targetEntityId),
        ),
      );
      if (reportIds.length > 0) {
        try {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const rows: any[] = await this.dataSource.query(
            `SELECT r.id, r.proposed_name, r.status, r.reporter_id,
                    u.full_name AS reporter_name, u.email AS reporter_email
             FROM new_sign_type_reports r
             LEFT JOIN users u ON u.id = r.reporter_id
             WHERE r.id = ANY($1::uuid[])`,
            [reportIds],
          );
          const byId = new Map<string, any>();
          for (const row of rows) {
            byId.set(row.id, row);
          }
          enrichedItems = items.map((mc) => {
            const rep = byId.get(mc.targetEntityId);
            if (!rep) return mc;
            return {
              ...mc,
              proposedName: rep.proposed_name ?? null,
              targetTitle: rep.proposed_name ?? null,
              reportStatus: rep.status ?? null,
              reporter: rep.reporter_id
                ? { id: rep.reporter_id, fullName: rep.reporter_name ?? null, email: rep.reporter_email ?? null }
                : null,
            };
          });
        } catch {}
      }

      // Also enrich candidate-linked cases with sign name/code from traffic_sign_types
      const candidateIds = Array.from(
        new Set(
          enrichedItems
            .filter((mc) => {
              const t = (mc.targetEntityType || '').toLowerCase();
              return mc.targetEntityId && (t.includes('candidate') || mc.caseType === ModerationType.REVIEW_CONFLICT);
            })
            .map((mc) => mc.targetEntityId),
        ),
      );
      if (candidateIds.length > 0) {
        try {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const candRows: any[] = await this.dataSource.query(
            `SELECT c.id, tst.name_vi, tst.sign_code
             FROM unverified_sign_candidates c
             LEFT JOIN traffic_sign_types tst ON (tst.id = c.selected_sign_type_id OR tst.id = c.predicted_sign_type_id)
             WHERE c.id = ANY($1::uuid[])`,
            [candidateIds],
          );
          const candById = new Map<string, any>();
          for (const row of candRows) {
            candById.set(row.id, row);
          }
          enrichedItems = enrichedItems.map((mc) => {
            const cand = candById.get(mc.targetEntityId);
            if (!cand || mc.targetTitle) return mc;
            const title = cand.name_vi ? `${cand.sign_code ? cand.sign_code + ' - ' : ''}${cand.name_vi}` : null;
            return {
              ...mc,
              targetTitle: title,
              proposedName: cand.name_vi ?? null,
            };
          });
        } catch {}
      }

      // Also batch-enrich assigned staff details
      const staffIds = Array.from(
        new Set(
          enrichedItems
            .map((mc) => mc.assignedStaffId)
            .filter(Boolean),
        ),
      );
      if (staffIds.length > 0) {
        try {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const staffRows: any[] = await this.dataSource.query(
            `SELECT id, full_name, email FROM users WHERE id = ANY($1::uuid[])`,
            [staffIds],
          );
          const staffById = new Map<string, any>();
          for (const s of staffRows) {
            staffById.set(s.id, s);
          }
          enrichedItems = enrichedItems.map((mc) => {
            const s = mc.assignedStaffId ? staffById.get(mc.assignedStaffId) : null;
            if (!s) return mc;
            return {
              ...mc,
              assignedStaff: {
                id: s.id,
                fullName: s.full_name,
                email: s.email,
              },
            };
          });
        } catch {}
      }
    }

    return { items: enrichedItems, total, page: p, pageSize: ps, totalPages: Math.ceil(total / ps) };
  }

  private parseCaseSort(sortBy?: string, sortOrder?: string): { field: string; direction: 'ASC' | 'DESC' } {
    let direction: 'ASC' | 'DESC' = 'DESC';
    const normSortOrder = (sortOrder || '').trim().toUpperCase();
    if (normSortOrder === 'ASC' || normSortOrder === 'DESC') {
      direction = normSortOrder;
    }

    const normSortBy = (sortBy || '').trim().toLowerCase();
    if (normSortBy === 'oldest') {
      return { field: 'createdAt', direction: 'ASC' };
    }
    if (normSortBy === 'newest') {
      return { field: 'createdAt', direction: 'DESC' };
    }
    if (['name', 'name_asc', 'a_z', 'a-z', 'casetype', 'case_type'].includes(normSortBy)) {
      const dir = ['a_z', 'a-z', 'name_asc'].includes(normSortBy) ? 'ASC' : (normSortOrder === 'DESC' ? 'DESC' : 'ASC');
      return { field: 'caseType', direction: dir };
    }
    if (['name_desc', 'z_a', 'z-a'].includes(normSortBy)) {
      return { field: 'caseType', direction: 'DESC' };
    }
    if (normSortBy === 'status') {
      return { field: 'status', direction };
    }
    return { field: 'createdAt', direction };
  }

  private parseNewSignSort(sortBy?: string, sortOrder?: string): { field: string; direction: 'ASC' | 'DESC' } {
    let direction: 'ASC' | 'DESC' = 'DESC';
    const normSortOrder = (sortOrder || '').trim().toUpperCase();
    if (normSortOrder === 'ASC' || normSortOrder === 'DESC') {
      direction = normSortOrder;
    }

    const normSortBy = (sortBy || '').trim().toLowerCase();
    if (normSortBy === 'oldest') {
      return { field: 'createdAt', direction: 'ASC' };
    }
    if (normSortBy === 'newest') {
      return { field: 'createdAt', direction: 'DESC' };
    }
    if (['name', 'name_asc', 'a_z', 'a-z', 'proposedname', 'proposed_name'].includes(normSortBy)) {
      const dir = ['a_z', 'a-z', 'name_asc'].includes(normSortBy) ? 'ASC' : (normSortOrder === 'DESC' ? 'DESC' : 'ASC');
      return { field: 'proposedName', direction: dir };
    }
    if (['name_desc', 'z_a', 'z-a'].includes(normSortBy)) {
      return { field: 'proposedName', direction: 'DESC' };
    }
    if (normSortBy === 'status') {
      return { field: 'status', direction };
    }
    return { field: 'createdAt', direction };
  }
  async getCase(id: string) {
    const mc = await this.cases.findOne({ where: { id } });
    if (!mc) throw new NotFoundException('ModerationCase ' + id + ' not found');
    const acts = await this.actions.find({ where: { caseId: id }, order: { performedAt: 'ASC' } });

    let assignedStaff: any = null;
    if (mc.assignedStaffId && this.dataSource) {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const staffRows = await this.dataSource.query(
          `SELECT id, full_name, email, avatar_url FROM users WHERE id = $1`,
          [mc.assignedStaffId],
        );
        if (staffRows[0]) {
          assignedStaff = {
            id: staffRows[0].id,
            fullName: staffRows[0].full_name,
            email: staffRows[0].email,
            avatarUrl: staffRows[0].avatar_url,
          };
        }
      } catch {}
    }

    let recaptureRequest: any = null;
    if (mc.targetEntityId && this.dataSource) {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const recRows = await this.dataSource.query(
          `SELECT crr.id, crr.candidate_id, crr.reviewer_id, crr.surveyor_id,
                  crr.reason, crr.note, crr.created_at, crr.completed_at,
                  u_surv.full_name AS surveyor_name, u_surv.email AS surveyor_email, u_surv.avatar_url AS surveyor_avatar,
                  u_rev.full_name AS reviewer_name, u_rev.email AS reviewer_email
           FROM candidate_recapture_requests crr
           LEFT JOIN users u_surv ON u_surv.id = crr.surveyor_id
           LEFT JOIN users u_rev ON u_rev.id = crr.reviewer_id
           WHERE (crr.candidate_id = $1 OR crr.missing_type_report_id = $1 OR crr.new_sign_type_report_id = $1)
           ORDER BY crr.created_at DESC
           LIMIT 1`,
          [mc.targetEntityId],
        );
        if (recRows[0]) {
          const assignedSurveyorsList: any[] = [];
          if (recRows[0].surveyor_id) {
            assignedSurveyorsList.push({
              id: recRows[0].surveyor_id,
              fullName: recRows[0].surveyor_name,
              email: recRows[0].surveyor_email,
              avatarUrl: recRows[0].surveyor_avatar,
            });
          }
          const assignedMatch = String(recRows[0].note || '').match(/\[ASSIGNED_SURVEYORS:([^\]]+)\]/);
          if (assignedMatch && assignedMatch[1]) {
            const rawIds = assignedMatch[1].split(',').map((s: string) => s.trim()).filter(Boolean);
            const otherIds = rawIds.filter((uid: string) => uid !== recRows[0].surveyor_id);
            if (otherIds.length > 0) {
              try {
                // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
                const moreSurveyors = await this.dataSource.query(
                  `SELECT id, full_name, email, avatar_url FROM users WHERE id = ANY($1::uuid[])`,
                  [otherIds],
                );
                for (const u of moreSurveyors) {
                  assignedSurveyorsList.push({
                    id: u.id,
                    fullName: u.full_name,
                    email: u.email,
                    avatarUrl: u.avatar_url,
                  });
                }
              } catch {}
            }
          }

          const rawNote = recRows[0].note;
          const cleanNote = String(rawNote || '').replace(/\s*\[ASSIGNED_SURVEYORS:[^\]]+\]\s*/g, '').trim() || null;

          recaptureRequest = {
            id: recRows[0].id,
            candidateId: recRows[0].candidate_id,
            surveyorId: recRows[0].surveyor_id,
            assignedSurveyor: assignedSurveyorsList[0] ?? null,
            assignedSurveyors: assignedSurveyorsList,
            isRandomOrOpenQuest: !recRows[0].surveyor_id,
            reviewerId: recRows[0].reviewer_id,
            reviewer: recRows[0].reviewer_id
              ? {
                  id: recRows[0].reviewer_id,
                  fullName: recRows[0].reviewer_name,
                  email: recRows[0].reviewer_email,
                }
              : null,
            reason: recRows[0].reason,
            note: cleanNote,
            rawNote,
            createdAt: recRows[0].created_at,
            completedAt: recRows[0].completed_at,
          };
        }
      } catch {}
    }

    let surveyorUser: any = recaptureRequest?.assignedSurveyor ?? null;
    let reviewerUser: any = recaptureRequest?.reviewer ?? null;
    let staffUser: any = assignedStaff ?? null;

    if (this.dataSource && mc.targetEntityId) {
      try {
        if (!reviewerUser) {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const repRows = await this.dataSource.query(
            `SELECT u.id, u.full_name, u.email, u.avatar_url
             FROM new_sign_type_reports r
             JOIN users u ON u.id = r.reporter_id
             WHERE r.id = $1`,
            [mc.targetEntityId],
          );
          if (repRows[0]) {
            reviewerUser = {
              id: repRows[0].id,
              fullName: repRows[0].full_name,
              email: repRows[0].email,
              avatarUrl: repRows[0].avatar_url,
            };
          }
        }
        if (!surveyorUser) {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const survRows = await this.dataSource.query(
            `SELECT u.id, u.full_name, u.email, u.avatar_url
             FROM new_sign_type_reports r
             JOIN unverified_sign_candidates c ON c.id = r.candidate_id
             JOIN survey_submissions s ON s.id = c.submission_id
             JOIN users u ON u.id = s.surveyor_id
             WHERE r.id = $1`,
            [mc.targetEntityId],
          );
          if (survRows[0]) {
            surveyorUser = {
              id: survRows[0].id,
              fullName: survRows[0].full_name,
              email: survRows[0].email,
              avatarUrl: survRows[0].avatar_url,
            };
          }
        }
        if (!staffUser) {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const staffRows = await this.dataSource.query(
            `SELECT u.id, u.full_name, u.email, u.avatar_url
             FROM new_sign_type_reports r
             JOIN users u ON u.id = r.reviewed_by
             WHERE r.id = $1`,
            [mc.targetEntityId],
          );
          if (staffRows[0]) {
            staffUser = {
              id: staffRows[0].id,
              fullName: staffRows[0].full_name,
              email: staffRows[0].email,
              avatarUrl: staffRows[0].avatar_url,
            };
          }
        }
      } catch {}
    }

    const userIdsToLoad = [
      assignedStaff?.id,
      surveyorUser?.id,
      reviewerUser?.id,
      staffUser?.id,
      recaptureRequest?.assignedSurveyor?.id,
      recaptureRequest?.reviewer?.id,
    ].filter((uid, idx, arr) => Boolean(uid) && arr.indexOf(uid) === idx);

    if (userIdsToLoad.length > 0 && this.adminService) {
      try {
        const statsMap = await this.adminService.batchLoadUserStatistics(userIdsToLoad);
        if (assignedStaff) assignedStaff.statistics = statsMap.get(assignedStaff.id) || null;
        if (surveyorUser) surveyorUser.statistics = statsMap.get(surveyorUser.id) || null;
        if (reviewerUser) reviewerUser.statistics = statsMap.get(reviewerUser.id) || null;
        if (staffUser) staffUser.statistics = statsMap.get(staffUser.id) || null;
        if (recaptureRequest?.assignedSurveyor) {
          recaptureRequest.assignedSurveyor.statistics = statsMap.get(recaptureRequest.assignedSurveyor.id) || null;
        }
        if (recaptureRequest?.reviewer) {
          recaptureRequest.reviewer.statistics = statsMap.get(recaptureRequest.reviewer.id) || null;
        }
      } catch {}
    }

    let trafficDirection: number | null = null;
    let cardinalDirection: CardinalDirection | null = null;
    if (mc.targetEntityId && typeof this.dataSource?.query === 'function') {
      try {
        const entityType = (mc.targetEntityType || '').toLowerCase();
        let dirRows: any[] = [];
        if (
          entityType.includes('report') ||
          entityType.includes('missing') ||
          mc.caseType === ModerationType.CATALOG_PROPOSAL
        ) {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          dirRows = await this.dataSource.query(
            `SELECT ge.traffic_direction,
                    COALESCE(ge.cardinal_direction, s.cardinal_direction) AS cardinal_direction
             FROM new_sign_type_reports r
             LEFT JOIN unverified_sign_candidates c ON c.id = r.candidate_id
             LEFT JOIN candidate_geo_estimations ge ON ge.candidate_id = r.candidate_id
             LEFT JOIN survey_submissions s ON s.id = c.submission_id
             WHERE r.id = $1
             LIMIT 1`,
            [mc.targetEntityId],
          );
        } else if (entityType === 'revalidation_task') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          dirRows = await this.dataSource.query(
            `SELECT vts.traffic_direction, vts.cardinal_direction
             FROM revalidation_tasks rt
             JOIN verified_traffic_signs vts ON vts.id = rt.verified_sign_id
             WHERE rt.id = $1
             LIMIT 1`,
            [mc.targetEntityId],
          );
        } else if (entityType === 'verified_sign' || entityType === 'verified_traffic_sign' || entityType === 'sign') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          dirRows = await this.dataSource.query(
            `SELECT traffic_direction, cardinal_direction
             FROM verified_traffic_signs
             WHERE id = $1
             LIMIT 1`,
            [mc.targetEntityId],
          );
        } else {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          dirRows = await this.dataSource.query(
            `SELECT ge.traffic_direction,
                    COALESCE(ge.cardinal_direction, s.cardinal_direction) AS cardinal_direction
             FROM unverified_sign_candidates c
             LEFT JOIN candidate_geo_estimations ge ON ge.candidate_id = c.id
             LEFT JOIN survey_submissions s ON s.id = c.submission_id
             WHERE c.id = $1
             LIMIT 1`,
            [mc.targetEntityId],
          );
        }
        if (dirRows[0]) {
          const rawDir = dirRows[0].traffic_direction;
          if (rawDir != null && Number.isFinite(Number(rawDir))) {
            trafficDirection = Number(rawDir);
          }
          cardinalDirection =
            normalizeCardinalDirection(dirRows[0].cardinal_direction) ??
            bearingToCardinalDirection(trafficDirection);
        }
      } catch {}
    }

    return {
      ...mc,
      trafficDirection,
      cardinalDirection,
      actions: acts,
      assignedStaff,
      recaptureRequest,
      involvedUsers: {
        surveyor: surveyorUser,
        reviewer: reviewerUser,
        staff: staffUser,
      },
    };
  }

  async getUserProfile(userId: string) {
    let profile: any = null;
    const userRepo =
      this.userRepo ??
      (typeof this.dataSource?.getRepository === 'function'
        ? this.dataSource.getRepository(User)
        : null);
    if (userRepo && typeof userRepo.findOne === 'function') {
      const user = await userRepo.findOne({
        where: { id: userId },
        relations: ['userRoles', 'userRoles.role'],
      });
      if (user) {
        const roles = (user.userRoles || [])
          .filter((ur) => ur.isActive)
          .map((ur) => ur.role?.code)
          .filter((code): code is string => Boolean(code));
        profile = {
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
        };
      }
    }
    if (!profile) throw new NotFoundException('User ' + userId + ' not found');

    if (this.adminService) {
      try {
        const statsMap = await this.adminService.batchLoadUserStatistics([userId]);
        profile.statistics = statsMap.get(userId) || null;
      } catch {}
    }
    return profile;
  }

  async getEligibleSurveyors(search?: string): Promise<Array<{ id: string; fullName: string; email: string; avatarUrl: string | null }>> {
    let sql = `
      SELECT DISTINCT u.id, u.full_name AS "fullName", u.email, u.avatar_url AS "avatarUrl"
      FROM users u
      JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = true
      JOIN roles r ON r.id = ur.role_id AND r.code = 'SURVEYOR'
      WHERE u.status = 'ACTIVE'
    `;
    const params: any[] = [];
    if (search?.trim()) {
      sql += ` AND (u.full_name ILIKE $1 OR u.email ILIKE $1)`;
      params.push(`%${search.trim()}%`);
    }
    sql += ` ORDER BY u.full_name ASC`;
    if (this.dataSource) {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      return this.dataSource.query(sql, params);
    }
    return [];
  }

  async resolveCase(id: string, staffId: string, dto: ResolveCaseDto, userRole?: string | string[]) {
    const mc = await this.cases.findOne({ where: { id } });
    if (!mc) throw new NotFoundException('ModerationCase ' + id + ' not found');
    const actionType = (dto.actionType || 'RESOLVE').toUpperCase();
    const reportId: string | null = (dto as any).reportId ?? null;
    const targetTypeId: number | null = (dto as any).targetSignTypeId ?? (dto as any).mergedIntoSignTypeId ?? null;

    if (actionType === 'APPROVED') {
      let isCallerAdmin =
        userRole === 'ADMIN' ||
        (Array.isArray(userRole) && userRole.includes('ADMIN'));

      if (!isCallerAdmin) {
        if (this.userRepo && typeof this.userRepo.findOne === 'function') {
          try {
            const staffUser: any = await this.userRepo.findOne({
              where: { id: staffId },
              relations: ['userRoles', 'userRoles.role'],
            });

            if (
              staffUser?.role === 'ADMIN' ||
              staffUser?.userRoles?.some(
                (ur: any) => ur.role?.code === 'ADMIN' || ur.role === 'ADMIN',
              )
            ) {
              isCallerAdmin = true;
            }
          } catch {
            // ignore findOne relation error if any
          }
        }
        if (!isCallerAdmin && typeof this.dataSource?.query === 'function') {
          try {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            const rows = await this.dataSource.query(
              `SELECT r.code 
               FROM user_roles ur 
               JOIN roles r ON ur.role_id = r.id 
               WHERE ur.user_id = $1 AND ur.is_active = true`,
              [staffId],
            );
            if (rows.some((r: any) => r.code === 'ADMIN')) isCallerAdmin = true;
          } catch {
            // ignore fallback query error
          }
        }
      }
      if (!isCallerAdmin) {
        throw new ForbiddenException('Admin role is required to approve and create catalog sign types');
      }
    }

    if (mc.status === ModerationStatus.RESOLVED) {
      if (
        (actionType === 'APPROVED' || actionType === 'MERGED') &&
        mc.caseType === ModerationType.CATALOG_PROPOSAL
      ) {
        const linkedReportId = reportId || mc.targetEntityId;
        const linkedReport = linkedReportId
          ? await this.missing.findOne({ where: { id: linkedReportId } as any })
          : null;
        if (
          linkedReport &&
          ((actionType === 'APPROVED' && linkedReport.status === MissingTypeStatus.APPROVED) ||
            (actionType === 'MERGED' && linkedReport.status === MissingTypeStatus.MERGED))
        ) {
          return mc;
        }
      }
      throw new BadRequestException('Case is already resolved');
    }

    if (mc.caseType === ModerationType.MANUAL_SURVEY_ANNOTATION) {
      return this.resolveManualAnnotationCase(staffId, id, dto);
    }

    if (actionType === 'REQUEST_RECAPTURE' && mc.targetEntityType === 'candidate' && mc.targetEntityId) {
      return this.resolveRecaptureCase(id, staffId, dto);
    }
    if (actionType === 'REQUEST_RECAPTURE' && (mc.targetEntityType === 'missing_sign_type_report' || mc.targetEntityType === 'new_sign_type_report') && mc.targetEntityId) {
      return this.requestMissingReportRecapture(
        mc.targetEntityId,
        staffId,
        dto.actionNote?.trim() || dto.resolutionNote,
        [MissingTypeStatus.ESCALATED_ADMIN, MissingTypeStatus.PENDING],
        dto.assignedSurveyorId,
      );
    }
    // Catalog side-effects for missing-type workflow
    const isCaseReject = actionType === 'REJECT' || actionType === 'REJECTED' || actionType === 'DISMISS';
    if (actionType === 'APPROVED' && reportId) {
      await this.handleApprovedReport(reportId, staffId, dto);
    } else if (actionType === 'MERGED' && reportId && targetTypeId) {
      await this.handleMergedReport(reportId, staffId, dto, targetTypeId);
    } else if (isCaseReject && reportId) {
      await this.handleRejectedReport(reportId, staffId, dto);
    } else if ((actionType === 'APPROVED' || actionType === 'MERGED' || isCaseReject) && mc.caseType === 'CATALOG_PROPOSAL' as any) {
      // Legacy: case target is the missing report id
      const rid = mc.targetEntityId;
      if (rid && actionType === 'APPROVED') await this.handleApprovedReport(rid, staffId, dto);
      else if (rid && actionType === 'MERGED' && targetTypeId) await this.handleMergedReport(rid, staffId, dto, targetTypeId);
      else if (rid && isCaseReject) await this.handleRejectedReport(rid, staffId, dto);
    }
    mc.status = ModerationStatus.RESOLVED;
    mc.resolutionNote = dto.resolutionNote;
    mc.resolvedAt = new Date();
    if (!mc.assignedStaffId) mc.assignedStaffId = staffId;
    await this.cases.save(mc);
    const act = this.actions.create({ caseId: mc.id, actionType: actionType, performedBy: staffId, note: dto.actionNote ?? dto.resolutionNote } as any);
    await this.actions.save(act);
    // Notify reporter if this was a missing-type case
    try {
      const relatedReportId = reportId || (mc.caseType === 'CATALOG_PROPOSAL' as any ? mc.targetEntityId : null);
      if (relatedReportId) {
        const rep: any = await this.missing.findOne({ where: { id: relatedReportId } as any });
        const actionText: Record<string, string> = {
          APPROVED: 'đã được chấp thuận',
          MERGED: 'đã được gộp vào loại biển báo hiện có',
          REJECTED: 'đã bị từ chối',
          REJECT: 'đã bị từ chối',
          DISMISS: 'đã bị từ chối',
        };
        const notifyUserId = rep?.originalReporterId ?? rep?.reporterId;
        if (notifyUserId) {
          await this.notificationsService.create(
            notifyUserId,
            'MODERATION_RESOLVED',
            'Cập nhật báo cáo biển báo mới',
            'Báo cáo "' + (rep.proposedName || 'biển báo mới') + '" của bạn ' + (actionText[actionType] ?? 'đã được xử lý') + '.',
            'moderation_case',
            mc.id,
          );
        }
      }
    } catch {}
    return mc;
  }
  private async resolveRecaptureCase(caseId: string, staffId: string, dto: ResolveCaseDto) {
    const assignedSurveyorId = dto.assignedSurveyorId;
    const resolved = await this.dataSource.transaction(async (manager) => {
      let moderationCase: { id: string; targetEntityId: string; status: ModerationStatus; target_entity_id?: string } | null = null;
      if (typeof manager.getRepository === 'function') {
        const found = await manager.getRepository(ModerationCase)
          .createQueryBuilder('c')
          .setLock('pessimistic_write')
          .where('c.id = :id', { id: caseId })
          .getOne();
        if (found) moderationCase = { id: found.id, targetEntityId: found.targetEntityId, status: found.status };
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const caseRows: any[] = await manager.query(
          `SELECT * FROM moderation_cases WHERE id = $1 FOR UPDATE`,
          [caseId],
        );
        if (caseRows[0]) moderationCase = { id: caseRows[0].id, targetEntityId: caseRows[0].target_entity_id, status: caseRows[0].status, target_entity_id: caseRows[0].target_entity_id };
      }
      if (!moderationCase) throw new NotFoundException('ModerationCase ' + caseId + ' not found');
      if (moderationCase.status === ModerationStatus.RESOLVED) throw new BadRequestException('Case is already resolved');

      const targetEntityId = moderationCase.targetEntityId || moderationCase.target_entity_id!;
      let candidate: { id: string; status: CandidateStatus } | null = null;
      if (typeof manager.getRepository === 'function') {
        const found = await manager.getRepository(UnverifiedSignCandidate)
          .createQueryBuilder('c')
          .setLock('pessimistic_write')
          .where('c.id = :id', { id: targetEntityId })
          .getOne();
        if (found) candidate = { id: found.id, status: found.status };
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const candidateRows: any[] = await manager.query(
          `SELECT c.id, c.status
           FROM unverified_sign_candidates c
           WHERE c.id = $1
           FOR UPDATE OF c`,
          [targetEntityId],
        );
        candidate = candidateRows[0] ?? null;
      }
      if (!candidate) throw new NotFoundException('Candidate ' + targetEntityId + ' not found');
      if ([CandidateStatus.VERIFIED, CandidateStatus.REJECTED, CandidateStatus.RECAPTURE_REQUESTED].includes(candidate.status)) {
        throw new BadRequestException(`Cannot request recapture for candidate ${candidate.id} with status ${candidate.status}`);
      }

      let activeRequestsCount = 0;
      if (typeof manager.getRepository === 'function') {
        // PostgreSQL rejects FOR UPDATE combined with aggregate COUNT(), so lock & select row IDs instead.
        const activeRequests = await manager.getRepository(CandidateRecaptureRequest)
          .createQueryBuilder('r')
          .setLock('pessimistic_write')
          .select(['r.id'])
          .where('r.candidateId = :candidateId AND r.completedAt IS NULL', { candidateId: candidate.id })
          .getMany();
        activeRequestsCount = activeRequests.length;
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const activeRows: any[] = await manager.query(
          `SELECT id FROM candidate_recapture_requests
           WHERE candidate_id = $1 AND completed_at IS NULL
           FOR UPDATE`,
          [candidate.id],
        );
        activeRequestsCount = activeRows.length;
      }
      if (activeRequestsCount > 0) throw new ConflictException(`An active recapture request already exists for candidate ${candidate.id}`);

      let reportRows: Array<{ id: string }> = [];
      if (typeof manager.getRepository === 'function') {
        const reports = await manager.getRepository(MissingSignTypeReport)
          .createQueryBuilder('r')
          .setLock('pessimistic_write')
          .where('r.candidateId = :candidateId AND r.status = :status', { candidateId: candidate.id, status: MissingTypeStatus.INCOMPLETE })
          .getMany();
        reportRows = reports.map((r) => ({ id: r.id }));
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        reportRows = await manager.query(
          `SELECT id FROM missing_sign_type_reports
           WHERE candidate_id = $1 AND status = 'INCOMPLETE'
           FOR UPDATE`,
          [candidate.id],
        );
      }
      if (reportRows.length !== 1) {
        throw new BadRequestException(
          `Cannot request recapture for candidate ${candidate.id}: expected exactly one INCOMPLETE Missing Type Report, found ${reportRows.length}`,
        );
      }
      // Open quest; the first eligible nearby Surveyor claims it on submission.
      const resolvedSurveyor = await this.resolveEligibleSurveyor(manager, candidate.id, assignedSurveyorId);
      const surveyorId = resolvedSurveyor.surveyorId;
      const assignedSurveyorIds = resolvedSurveyor.assignedSurveyorIds;
      const assignedSurveyors = resolvedSurveyor.assignedSurveyors;

      const recaptureNote = assignedSurveyorIds.length > 1
        ? (dto.resolutionNote ? `${dto.resolutionNote}\n[ASSIGNED_SURVEYORS:${assignedSurveyorIds.join(',')}]` : `[ASSIGNED_SURVEYORS:${assignedSurveyorIds.join(',')}]`)
        : (dto.resolutionNote ?? null);

      let updateCandAffected = 0;
      if (typeof manager.getRepository === 'function') {
        const res = await manager.getRepository(UnverifiedSignCandidate)
          .createQueryBuilder()
          .update(UnverifiedSignCandidate)
          .set({ status: CandidateStatus.RECAPTURE_REQUESTED })
          .where('id = :id AND status NOT IN (:...excludeStatuses)', {
            id: candidate.id,
            excludeStatuses: [CandidateStatus.VERIFIED, CandidateStatus.REJECTED, CandidateStatus.RECAPTURE_REQUESTED],
          })
          .execute();
        updateCandAffected = res.affected ?? 0;
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const candidateUpdate = await manager.query(
          `UPDATE unverified_sign_candidates
           SET status = 'RECAPTURE_REQUESTED'
           WHERE id = $1 AND status NOT IN ('VERIFIED', 'REJECTED', 'RECAPTURE_REQUESTED')`,
          [candidate.id],
        );
        updateCandAffected = getAffectedRowCount(candidateUpdate);
      }
      if (updateCandAffected !== 1) throw new BadRequestException('Candidate state changed before recapture request creation');

      try {
        if (typeof manager.getRepository === 'function') {
          const recRepo = manager.getRepository(CandidateRecaptureRequest);
          await recRepo.save(recRepo.create({
            candidateId: candidate.id,
            reviewerId: staffId,
            surveyorId: surveyorId ?? undefined,
            missingTypeReportId: reportRows[0].id,
            reason: 'MODERATION_RECAPTURE_REQUESTED',
            note: recaptureNote,
          }));
        } else if (typeof manager.query === 'function') {
          if (surveyorId) {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            await manager.query(
              `INSERT INTO candidate_recapture_requests
                 (candidate_id, reviewer_id, surveyor_id, missing_type_report_id, reason, note)
               VALUES ($1, $2, $3, $4, 'MODERATION_RECAPTURE_REQUESTED', $5)`,
              [candidate.id, staffId, surveyorId, reportRows[0].id, recaptureNote],
            );
          } else {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            await manager.query(
              `INSERT INTO candidate_recapture_requests
                 (candidate_id, reviewer_id, missing_type_report_id, reason, note)
               VALUES ($1, $2, $3, 'MODERATION_RECAPTURE_REQUESTED', $4)`,
              [candidate.id, staffId, reportRows[0].id, recaptureNote],
            );
          }
        }
      } catch (error: any) {
        if (error?.code === '23505' || String(error?.detail ?? '').includes('uq_candidate_recapture_requests_one_active')) {
          throw new ConflictException(`An active recapture request already exists for candidate ${candidate.id}`);
        }
        throw error;
      }

      let updatedCaseResult: any;
      const actionAuditNote = assignedSurveyors.length > 1
        ? `Hệ thống phân công ngẫu nhiên 3 Surveyor (${assignedSurveyors.map((s) => s.fullName || s.email || s.id).join(', ')}). ${dto.resolutionNote || ''}`.trim()
        : (dto.actionNote ?? dto.resolutionNote ?? null);
      if (typeof manager.getRepository === 'function') {
        const caseRepo = manager.getRepository(ModerationCase);
        const actionRepo = manager.getRepository(ModerationAction);
        await caseRepo.update(caseId, {
          status: ModerationStatus.RESOLVED,
          resolutionNote: dto.resolutionNote ?? null as any,
          resolvedAt: new Date(),
          assignedStaffId: staffId,
        });
        updatedCaseResult = await caseRepo.findOne({ where: { id: caseId } });
        await actionRepo.save(actionRepo.create({
          caseId,
          actionType: 'REQUEST_RECAPTURE',
          performedBy: staffId,
          note: actionAuditNote,
        }));
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const updatedCases: any[] = await manager.query(
          `UPDATE moderation_cases
           SET status = 'RESOLVED', resolution_note = $2, resolved_at = NOW(), assigned_staff_id = COALESCE(assigned_staff_id, $3)
           WHERE id = $1
           RETURNING *`,
          [caseId, dto.resolutionNote ?? null, staffId],
        );
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await manager.query(
          `INSERT INTO moderation_actions (case_id, action_type, performed_by, note)
           VALUES ($1, $2, $3, $4)`,
          [caseId, 'REQUEST_RECAPTURE', staffId, actionAuditNote],
        );
        updatedCaseResult = updatedCases[0];
      }
      return { ...updatedCaseResult, surveyorId, candidateId: candidate.id, assignedSurveyors };
    });

    const targetSurveyors = (resolved?.assignedSurveyors && resolved?.assignedSurveyors.length > 0)
      ? resolved.assignedSurveyors
      : (resolved?.surveyorId ? [{ id: resolved.surveyorId }] : []);

    if (resolved?.candidateId && this.notificationsService) {
      for (const surv of targetSurveyors) {
        try {
          await this.notificationsService.create(
            surv.id,
            'IMAGE_RECAPTURE_REQUESTED',
            'Yêu cầu chụp lại ảnh biển báo',
            'Quản trị viên yêu cầu chụp lại ảnh biển báo: ' + (dto.resolutionNote || 'Vui lòng chụp lại ảnh rõ nét tại vị trí biển báo'),
            'candidate',
            resolved.candidateId,
          );
        } catch {}
      }
    }

    return resolved;
  }

  private async handleApprovedReport(reportId: string, staffId: string, dto: ResolveCaseDto) {
    const report = await this.missing.findOne({ where: { id: reportId } as any });
    if (!report) throw new NotFoundException('MissingSignTypeReport ' + reportId + ' not found');
    if (report.status === MissingTypeStatus.APPROVED || report.status === MissingTypeStatus.MERGED) return; // idempotent
    let categoryId = report.proposedCategoryId;
    if (!categoryId) {
      const fallback = await this.catRepo.findOne({ order: { id: 'ASC' } as any });
      if (!fallback) throw new BadRequestException('No sign category exists to assign the new sign type');
      categoryId = fallback.id;
    }
    const reportName = report.proposedName?.trim() || 'Biển báo mới';
    const baseCode = (report.proposedName || 'NEW').toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 20) || 'NEW_SIGN';
    let signCode = baseCode;
    let suffix = 0;
    while (await this.signTypeRepo.findOne({ where: { signCode } })) { suffix++; signCode = baseCode + '_' + suffix; }
    const created = this.signTypeRepo.create({ categoryId, signCode, nameVi: reportName, nameEn: reportName, description: report.description ?? dto.resolutionNote ?? null, isActive: true, createdAt: new Date(), updatedAt: new Date() } as any);
    const saved = await this.signTypeRepo.save(created) as unknown as TrafficSignType;

    let repUrl: string | null = null;
    if (report.candidateId) {
      if (this.candRepo && typeof this.candRepo.findOne === 'function') {
        const cand = await this.candRepo.findOne({ where: { id: report.candidateId } });
        repUrl = cand?.signCropUrl || cand?.bestFrameUrl || null;
      }
      if (!repUrl && typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const candRows: any[] = await this.dataSource.query(
          'SELECT sign_crop_url, best_frame_url FROM unverified_sign_candidates WHERE id = $1',
          [report.candidateId],
        );
        repUrl = candRows[0]?.sign_crop_url || candRows[0]?.best_frame_url || null;
      }
    }
    if (!repUrl) {
      repUrl = `https://s3.signmap.site/stm-sign-crops/representative/${signCode}.png`;
    }
    if (this.signTypeImageRepo && typeof this.signTypeImageRepo.save === 'function') {
      await this.signTypeImageRepo.save(this.signTypeImageRepo.create({
        signTypeId: saved.id,
        imageUrl: repUrl,
        imageType: 'REPRESENTATIVE',
        isPrimary: true,
      }));
    } else if (typeof this.dataSource?.query === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await this.dataSource.query(
        `INSERT INTO sign_type_images (sign_type_id, image_url, image_type, is_primary, uploaded_at)
         VALUES ($1, $2, 'REPRESENTATIVE', true, now())`,
        [saved.id, repUrl],
      );
    }

    report.status = MissingTypeStatus.APPROVED;
    report.mergedIntoSignTypeId = saved.id;
    report.reviewedBy = staffId;
    report.staffNotes = dto.actionNote ?? dto.resolutionNote ?? null;
    await this.missing.save(report);
    if (report.candidateId) {
      await this.releaseCandidate(report.candidateId, saved.id, staffId, CandidateStatus.WAITING_FOR_GPS);
    }
    this.logger.log('Approved report ' + reportId + ' -> created TrafficSignType #' + saved.id + ' (' + signCode + ')');
  }
  private async handleMergedReport(reportId: string, staffId: string, dto: ResolveCaseDto, targetSignTypeId: number) {
    const report = await this.missing.findOne({ where: { id: reportId } as any });
    if (!report) throw new NotFoundException('MissingSignTypeReport ' + reportId + ' not found');
    if (report.status === MissingTypeStatus.MERGED || report.status === MissingTypeStatus.APPROVED) return;
    const targetType = await this.signTypeRepo.findOne({ where: { id: targetSignTypeId } });
    if (!targetType) throw new BadRequestException('Target TrafficSignType #' + targetSignTypeId + ' not found');
    report.status = MissingTypeStatus.MERGED;
    report.mergedIntoSignTypeId = targetSignTypeId;
    report.reviewedBy = staffId;
    report.staffNotes = dto.actionNote ?? dto.resolutionNote ?? null;
    await this.missing.save(report);
    if (report.candidateId) await this.releaseCandidate(report.candidateId, targetSignTypeId, staffId, CandidateStatus.PENDING_REVIEW);
    this.logger.log('Merged report ' + reportId + ' -> existing TrafficSignType #' + targetSignTypeId);
  }

  private async handleRejectedReport(reportId: string, staffId: string, dto: ResolveCaseDto) {
    const report = await this.missing.findOne({ where: { id: reportId } as any });
    if (!report) throw new NotFoundException('MissingSignTypeReport ' + reportId + ' not found');
    if (
      report.status === MissingTypeStatus.REJECTED ||
      report.status === MissingTypeStatus.APPROVED ||
      report.status === MissingTypeStatus.MERGED
    ) {
      return;
    }
    const reason = dto.actionNote ?? dto.resolutionNote ?? null;
    report.status = MissingTypeStatus.REJECTED;
    report.reviewedBy = staffId;
    report.staffNotes = reason;
    await this.missing.save(report);

    if (report.candidateId) {
      const candidate = await this.candRepo.findOne({ where: { id: report.candidateId } });
      if (candidate) {
        await this.candRepo.update({ id: report.candidateId }, { status: CandidateStatus.REJECTED });
        await this.abandonClaimedCandidateQuests(null, report.candidateId, 'Candidate rejected on moderation report');
        await this.createReplacementBountyCandidate(null, candidate);
      }
    }

    const penalizedReviewerId = report.originalReporterId ?? report.reporterId;
    await this.applyRejectedNewSignReporterPenalty(reportId, penalizedReviewerId, reason);
    this.logger.log('Rejected report ' + reportId + ' via moderation case resolution');
  }

  // ---------------------------------------------------------------------------
  // HELPERS
  // ---------------------------------------------------------------------------

  private async closeOpenReportCases(
    reportId: string,
    staffId: string,
    actionType: string,
    note: string | null,
  ): Promise<void> {
    if (!this.cases || typeof this.cases.find !== 'function') return;
    try {
      const openCases = await this.cases.find({
        where: {
          targetEntityId: reportId,
          targetEntityType: In(['missing_sign_type_report', 'new_sign_type_report', 'missing_type_report', 'report']),
          status: In([ModerationStatus.PENDING, ModerationStatus.IN_REVIEW]),
        },
      });
      if (!openCases.length) return;
      const now = new Date();
      for (const mc of openCases) {
        mc.status = ModerationStatus.RESOLVED;
        if (note != null) mc.resolutionNote = note;
        mc.resolvedAt = now;
        if (!mc.assignedStaffId) mc.assignedStaffId = staffId;
        await this.cases.save(mc);
        if (this.actions && typeof this.actions.create === 'function' && typeof this.actions.save === 'function') {
          await this.actions.save(
            this.actions.create({
              caseId: mc.id,
              actionType,
              performedBy: staffId,
              note,
            } as any),
          );
        }
      }
    } catch (e: any) {
      this.logger.warn('Failed to close open moderation cases for report ' + reportId + ': ' + (e as any)?.message);
    }
  }

  private async requireFallbackCategory(): Promise<number> {
    const fallback = await this.catRepo.findOne({ order: { id: 'ASC' } as any });
    if (!fallback) throw new BadRequestException('No sign category exists; create one before approving a sign type');
    return fallback.id;
  }

  private async validateAndNormalizeSignCode(input: string): Promise<string> {
    const trimmed = input.trim();
    const match = trimmed.match(/^([A-Za-z]+)\.\s*(\d+)([A-Za-z0-9]*)$/);
    if (!match) {
      throw new BadRequestException('signCode must match PREFIX.number with an optional alphanumeric suffix');
    }

    const [, rawPrefix, number, rawSuffix] = match;
    const prefix = rawPrefix.toUpperCase();
    const suffix = rawSuffix.toLowerCase();
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: PostgreSQL POSIX regex operator (~) and split_part
    const existingPrefixes: Array<{ prefix: string }> = await this.dataSource.query(
      `SELECT DISTINCT split_part(upper(sign_code), '.', 1) AS prefix
       FROM traffic_sign_types
       WHERE upper(sign_code) ~ '^[A-Z]+\\.[0-9]+[A-Z0-9]*$'
       ORDER BY prefix`,
    );
    const allowedPrefixes = new Set(['P', 'W', 'R', 'I', 'E', 'IE', 'S']);
    const validPrefixes = existingPrefixes.map((row) => row.prefix).filter((prefix) => allowedPrefixes.has(prefix));
    if (!validPrefixes.includes(prefix)) {
      throw new BadRequestException(
        'signCode prefix must match an existing catalog prefix: ' + (validPrefixes.join(', ') || '(none)'),
      );
    }

    return `${prefix}.${number}${suffix}`;
  }
  private async uploadNewSignRepresentativeImage(file: Express.Multer.File, signCode: string) {
    const supportedTypes = [
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/heic',
      'image/heif',
      'image/svg+xml',
    ];
    const normalizedMimeType = file.mimetype?.split(';')[0].trim().toLowerCase();
    if (!supportedTypes.includes(normalizedMimeType)) {
      throw new BadRequestException('Representative image must be JPEG, PNG, WebP, HEIF, or SVG');
    }
    if (file.size > 20 * 1024 * 1024) {
      throw new BadRequestException('Representative image exceeds 20 MB');
    }
    const signature = validateFileSignature(MediaFileType.IMAGE, file.buffer);
    if (!signature.valid) throw new BadRequestException(signature.error);

    const cleanCode = signCode.replace(/[^A-Za-z0-9._-]/g, '');
    const defaultFilename = normalizedMimeType === 'image/svg+xml' ? 'image.svg' : 'image.png';
    const filename = (file.originalname || defaultFilename).replace(/[^a-zA-Z0-9._-]/g, '');
    const reference = {
      bucket: STM_BUCKETS.IMAGE,
      objectName: `catalog/representative/${cleanCode}-${randomUUID()}-${filename}`,
    };
    await this.minioStorageService!.putObject(
      reference.bucket,
      reference.objectName,
      file.buffer,
      normalizedMimeType,
    );
    return {
      ...reference,
      imageUrl: this.minioStorageService!.getPublicUrl(reference.bucket, reference.objectName),
    };
  }

  private async bumpCatalogVersion(staffId: string, signCode: string, signTypeId: number): Promise<void> {
    try {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: atomic PostgreSQL writable CTE (MATERIALIZED) not supported natively by TypeORM
      await this.dataSource.query(
        `WITH pinned AS MATERIALIZED (
           SELECT MAX(version_number) AS max_v FROM catalog_versions
         ),
         updated AS (
           UPDATE catalog_versions SET is_current = false WHERE is_current = true
         ),
         inserted AS (
           INSERT INTO catalog_versions (version_number, published_by, change_summary, is_current)
           SELECT COALESCE(max_v, 0) + 1, $1::uuid, $2, true FROM pinned
           RETURNING id
         )
         INSERT INTO catalog_version_sign_types (catalog_version_id, sign_type_id, change_action)
         SELECT inserted.id, $3, 'ADDED'::catalog_change_action FROM inserted`,
        [staffId, 'Added sign type "' + signCode + '" from approved missing-type report', signTypeId],
      );
    } catch (e: any) {
      this.logger.warn('Failed to bump catalog version for sign type #' + signTypeId + ': ' + (e as any)?.message);
    }
  }

  private async computeRepublishedBountyCredits(currentBountyCredits?: number | null): Promise<number> {
    const baseBounty = Math.max(1, Number(currentBountyCredits || 10));
    const escalationEnabled = this.paramService
      ? await this.paramService.getBoolean('reviewer.bounty_escalation_enabled', true)
      : true;
    if (!escalationEnabled) {
      return baseBounty;
    }
    const multiplier = this.paramService
      ? await this.paramService.getNumber('reviewer.bounty_escalation_multiplier', 0.5)
      : 0.5;
    const bonus = Math.max(5, Math.round(baseBounty * multiplier));
    return baseBounty + bonus;
  }

  private async releaseCandidate(
    candidateId: string,
    signTypeId: number,
    resolvedBy?: string,
    targetStatus: CandidateStatus = CandidateStatus.WAITING_FOR_GPS,
  ): Promise<void> {
    try {
      const existing = await this.candRepo?.findOne?.({ where: { id: candidateId } });
      const nextRound = (existing?.reviewRound ?? 1) + 1;
      const boostedBounty = await this.computeRepublishedBountyCredits(existing?.bountyCredits);
      const now = new Date();
      const isGpsWait = targetStatus === CandidateStatus.WAITING_FOR_GPS;

      if (this.candRepo && typeof this.candRepo.update === 'function') {
        await this.candRepo.update(
          { id: candidateId, status: CandidateStatus.NEW_TYPE_HOLD },
          {
            predictedSignTypeId: signTypeId,
            ...(isGpsWait
              ? {
                  selectedSignTypeId: signTypeId,
                  selectedBy: resolvedBy ?? existing?.selectedBy ?? null,
                  selectedAt: now,
                  selectionReason: 'STAFF_ADMIN_CLASS_FINALIZED',
                }
              : {}),
            status: targetStatus,
            reviewRound: nextRound,
            votesCount: 0,
            firstVotedAt: null,
            bountyCredits: boostedBounty,
            isPromoted: true,
            promotedAt: now,
          },
        );
      } else {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await this.dataSource.query(
          `UPDATE unverified_sign_candidates
           SET predicted_sign_type_id = $1,
               selected_sign_type_id = CASE WHEN $5::boolean THEN $1 ELSE selected_sign_type_id END,
               selected_by = CASE WHEN $5::boolean THEN COALESCE($6::uuid, selected_by) ELSE selected_by END,
               selected_at = CASE WHEN $5::boolean THEN NOW() ELSE selected_at END,
               selection_reason = CASE WHEN $5::boolean THEN 'STAFF_ADMIN_CLASS_FINALIZED' ELSE selection_reason END,
               status = $4,
               review_round = COALESCE(review_round, 1) + 1,
               votes_count = 0,
               first_voted_at = NULL,
               bounty_credits = $3,
               is_promoted = true,
               promoted_at = NOW()
           WHERE id = $2::uuid AND status IN ('NEW_TYPE_HOLD', 'MISSING_TYPE_HOLD')`,
          [signTypeId, candidateId, boostedBounty, targetStatus, isGpsWait, resolvedBy ?? null],
        );
      }

      if (this.skippedRepo && typeof this.skippedRepo.delete === 'function') {
        await this.skippedRepo.delete({ candidateId }).catch(() => undefined);
      }
      if (this.questClaimRepo && typeof this.questClaimRepo.update === 'function') {
        await this.questClaimRepo.update(
          {
            targetId: candidateId,
            targetType: QuestTargetType.CANDIDATE_VALIDATION,
            status: QuestClaimStatus.CLAIMED,
          },
          {
            status: QuestClaimStatus.ABANDONED,
            penaltyNotes: isGpsWait
              ? 'Candidate class finalized by Staff+Admin and moved to WAITING_FOR_GPS'
              : 'Candidate released for new review round',
          },
        ).catch(() => undefined);
      }

      this.logger.log(
        'Released candidate ' + candidateId + ' to ' + targetStatus + ' (type #' + signTypeId + ', round ' + nextRound + ', bounty ' + boostedBounty + ')',
      );
    } catch (e: any) {
      this.logger.warn('Failed to release candidate ' + candidateId + ': ' + (e as any)?.message);
    }
  }

  private async abandonClaimedCandidateQuests(
    manager: any | null,
    candidateId: string,
    penaltyNotes: string,
  ): Promise<void> {
    try {
      if (manager && typeof manager.getRepository === 'function') {
        await manager.getRepository(ReviewerQuestClaim)
          .createQueryBuilder()
          .update(ReviewerQuestClaim)
          .set({ status: QuestClaimStatus.ABANDONED, penaltyNotes })
          .where('targetId = :candidateId AND targetType = :targetType AND status = :status', {
            candidateId,
            targetType: QuestTargetType.CANDIDATE_VALIDATION,
            status: QuestClaimStatus.CLAIMED,
          })
          .execute();
        return;
      }
      if (this.questClaimRepo && typeof this.questClaimRepo.update === 'function') {
        await this.questClaimRepo.update(
          {
            targetId: candidateId,
            targetType: QuestTargetType.CANDIDATE_VALIDATION,
            status: QuestClaimStatus.CLAIMED,
          },
          { status: QuestClaimStatus.ABANDONED, penaltyNotes },
        );
      }
    } catch (e: any) {
      this.logger.warn(`Failed to abandon claimed quests for candidate ${candidateId}: ${e?.message}`);
    }
  }

  /**
   * Rejects a held candidate linked to a report, closes recapture requests/claims,
   * and publishes a replacement bounty candidate at the exact same location.
   */
  private async rejectHeldCandidateForReport(
    manager: any,
    candidateId: string,
    questPenaltyNotes: string,
    conflictMessage: string,
  ): Promise<string | null> {
    let candidate: (Partial<UnverifiedSignCandidate> & { id: string; status: CandidateStatus }) | null = null;
    if (typeof manager.getRepository === 'function') {
      candidate = await manager.getRepository(UnverifiedSignCandidate)
        .createQueryBuilder('c')
        .setLock('pessimistic_write')
        .where('c.id = :id', { id: candidateId })
        .getOne();
    } else if (typeof manager.query === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const candidates: any[] = await manager.query(
        `SELECT id, status, bounty_credits FROM unverified_sign_candidates WHERE id = $1 FOR UPDATE`,
        [candidateId],
      );
      candidate = candidates[0] ?? null;
    }
    if (!candidate) throw new NotFoundException('Candidate ' + candidateId + ' not found');
    if (![CandidateStatus.NEW_TYPE_HOLD, CandidateStatus.RECAPTURE_REQUESTED].includes(candidate.status)) {
      throw new ConflictException('Candidate is not in a state that can be rejected with this report');
    }

    let updateCandAffected = 0;
    if (typeof manager.getRepository === 'function') {
      const res = await manager.getRepository(UnverifiedSignCandidate)
        .createQueryBuilder()
        .update(UnverifiedSignCandidate)
        .set({ status: CandidateStatus.REJECTED })
        .where('id = :id AND status = :status', { id: candidate.id, status: candidate.status })
        .execute();
      updateCandAffected = res.affected ?? 0;
      await manager.getRepository(CandidateRecaptureRequest)
        .createQueryBuilder()
        .update(CandidateRecaptureRequest)
        .set({ completedAt: new Date() })
        .where('candidateId = :candidateId AND completedAt IS NULL', { candidateId: candidate.id })
        .execute();
      await this.abandonClaimedCandidateQuests(manager, candidate.id, questPenaltyNotes);
    } else if (typeof manager.query === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const updatedCandidates: any[] = await manager.query(
        `UPDATE unverified_sign_candidates SET status = $2
         WHERE id = $1 AND status = $3
         RETURNING id`,
        [candidate.id, CandidateStatus.REJECTED, candidate.status],
      );
      updateCandAffected = getAffectedRowCount(updatedCandidates);
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      await manager.query(
        `UPDATE candidate_recapture_requests
         SET completed_at = NOW()
         WHERE candidate_id = $1 AND completed_at IS NULL`,
        [candidate.id],
      );
      await this.abandonClaimedCandidateQuests(manager, candidate.id, questPenaltyNotes);
    }
    if (updateCandAffected !== 1) throw new ConflictException(conflictMessage);
    return this.createReplacementBountyCandidate(manager, candidate as any);
  }

  /**
   * Rejects any open new-sign reports belonging to banned accounts and places their
   * held candidate locations back on the bounty board, matching admin report rejection.
   */
  async releaseReportsForBannedUsers(
    userIds: string[],
    options?: {
      reason?: string | null;
      actorId?: string | null;
      excludeReportId?: string | null;
      manager?: any;
    },
  ): Promise<{ rejectedReports: number; createdBountyCandidates: number }> {
    const uniqueUserIds = Array.from(
      new Set((userIds ?? []).filter((id): id is string => typeof id === 'string' && id.trim().length > 0)),
    );
    if (uniqueUserIds.length === 0) {
      return { rejectedReports: 0, createdBountyCandidates: 0 };
    }

    const note = options?.reason?.trim() || 'Report rejected because associated account was banned';
    const actorId = options?.actorId ?? null;
    const excludeReportId = options?.excludeReportId ?? null;

    const execute = async (manager: any): Promise<{ rejectedReports: number; createdBountyCandidates: number }> => {
      if (!manager) return { rejectedReports: 0, createdBountyCandidates: 0 };
      let rejectedReports = 0;
      let createdBountyCandidates = 0;

      if (typeof manager.getRepository === 'function') {
        const reportRepo = manager.getRepository(MissingSignTypeReport);
        const qb = reportRepo
          .createQueryBuilder('r')
          .setLock('pessimistic_write')
          .where('r.status NOT IN (:...terminalStatuses)', {
            terminalStatuses: [MissingTypeStatus.MERGED, MissingTypeStatus.APPROVED, MissingTypeStatus.REJECTED],
          })
          .andWhere('(r.originalReporterId IN (:...userIds) OR r.reporterId IN (:...userIds))', {
            userIds: uniqueUserIds,
          });
        if (excludeReportId) {
          qb.andWhere('r.id <> :excludeReportId', { excludeReportId });
        }
        const openReports: MissingSignTypeReport[] = await qb.getMany();
        if (!Array.isArray(openReports) || openReports.length === 0) {
          return { rejectedReports: 0, createdBountyCandidates: 0 };
        }

        const now = new Date();
        for (const report of openReports) {
          const updateFields: Record<string, any> = {
            status: MissingTypeStatus.REJECTED,
            staffNotes: note,
            updatedAt: now,
          };
          if (actorId) updateFields.reviewedBy = actorId;
          const updRes = await reportRepo
            .createQueryBuilder()
            .update(MissingSignTypeReport)
            .set(updateFields)
            .where('id = :id AND status NOT IN (:...terminalStatuses)', {
              id: report.id,
              terminalStatuses: [MissingTypeStatus.MERGED, MissingTypeStatus.APPROVED, MissingTypeStatus.REJECTED],
            })
            .execute();
          if ((updRes.affected ?? 0) !== 1) continue;
          rejectedReports++;

          if (report.candidateId) {
            const candidate = await manager.getRepository(UnverifiedSignCandidate)
              .createQueryBuilder('c')
              .setLock('pessimistic_write')
              .where('c.id = :id', { id: report.candidateId })
              .getOne();
            if (
              candidate &&
              [CandidateStatus.NEW_TYPE_HOLD, CandidateStatus.RECAPTURE_REQUESTED].includes(candidate.status)
            ) {
              const candRes = await manager.getRepository(UnverifiedSignCandidate)
                .createQueryBuilder()
                .update(UnverifiedSignCandidate)
                .set({ status: CandidateStatus.REJECTED })
                .where('id = :id AND status = :status', { id: candidate.id, status: candidate.status })
                .execute();
              if ((candRes.affected ?? 0) === 1) {
                await manager.getRepository(CandidateRecaptureRequest)
                  .createQueryBuilder()
                  .update(CandidateRecaptureRequest)
                  .set({ completedAt: now })
                  .where('candidateId = :candidateId AND completedAt IS NULL', { candidateId: candidate.id })
                  .execute();
                await this.abandonClaimedCandidateQuests(manager, candidate.id, 'Candidate rejected on account ban');
                const replacementId = await this.createReplacementBountyCandidate(manager, candidate as any);
                if (replacementId) createdBountyCandidates++;
              }
            }
          }

          const caseRepo = manager.getRepository(ModerationCase);
          const actionRepo = manager.getRepository(ModerationAction);
          const openCases = await caseRepo.find({
            where: {
              targetEntityId: report.id,
              targetEntityType: In(['missing_sign_type_report', 'new_sign_type_report', 'missing_type_report', 'report']),
              status: In([ModerationStatus.PENDING, ModerationStatus.IN_REVIEW, ModerationStatus.ESCALATED_ADMIN]),
            },
          });
          for (const mc of openCases) {
            mc.status = ModerationStatus.RESOLVED;
            mc.resolutionNote = note;
            mc.resolvedAt = now;
            if (!mc.assignedStaffId && actorId) mc.assignedStaffId = actorId;
            await caseRepo.save(mc);
            if (actorId) {
              await actionRepo.save(
                actionRepo.create({
                  caseId: mc.id,
                  actionType: 'BAN_USER',
                  performedBy: actorId,
                  note,
                }),
              );
            }
          }
        }
        return { rejectedReports, createdBountyCandidates };
      }

      if (typeof manager.query === 'function') {
        const params: any[] = [uniqueUserIds];
        let excludeClause = '';
        if (excludeReportId) {
          params.push(excludeReportId);
          excludeClause = `AND id <> $2`;
        }
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: fallback query for banning account reports when ORM manager is unavailable
        const openReports: any[] = await manager.query(
          `SELECT id, candidate_id, reporter_id, original_reporter_id, proposed_name, status
           FROM missing_sign_type_reports
           WHERE status NOT IN ('MERGED', 'APPROVED', 'REJECTED')
             AND (original_reporter_id = ANY($1::uuid[]) OR reporter_id = ANY($1::uuid[]))
             ${excludeClause}
           FOR UPDATE`,
          params,
        );
        if (!Array.isArray(openReports) || openReports.length === 0) {
          return { rejectedReports: 0, createdBountyCandidates: 0 };
        }

        for (const report of openReports) {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: fallback update for open report rejection on account ban
          const updatedReports: any[] = await manager.query(
            `UPDATE missing_sign_type_reports
             SET status = $2, staff_notes = $3, reviewed_by = COALESCE($4, reviewed_by), updated_at = NOW()
             WHERE id = $1 AND status NOT IN ('MERGED', 'APPROVED', 'REJECTED')
             RETURNING id`,
            [report.id, MissingTypeStatus.REJECTED, note, actorId],
          );
          if (getAffectedRowCount(updatedReports) !== 1) continue;
          rejectedReports++;

          const candidateId = report.candidate_id ?? report.candidateId;
          if (candidateId) {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: fallback query for locking candidate on account ban
            const candidates: any[] = await manager.query(
              `SELECT id, status, bounty_credits FROM unverified_sign_candidates WHERE id = $1 FOR UPDATE`,
              [candidateId],
            );
            const candidate = Array.isArray(candidates) ? candidates[0] : null;
            if (
              candidate &&
              [CandidateStatus.NEW_TYPE_HOLD, CandidateStatus.RECAPTURE_REQUESTED].includes(candidate.status)
            ) {
              // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: fallback update for rejecting candidate on account ban
              const updatedCandidates: any[] = await manager.query(
                `UPDATE unverified_sign_candidates SET status = $2
                 WHERE id = $1 AND status = $3
                 RETURNING id`,
                [candidate.id, CandidateStatus.REJECTED, candidate.status],
              );
              if (getAffectedRowCount(updatedCandidates) === 1) {
                // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: fallback update for completing recapture requests on account ban
                await manager.query(
                  `UPDATE candidate_recapture_requests
                   SET completed_at = NOW()
                   WHERE candidate_id = $1 AND completed_at IS NULL`,
                  [candidate.id],
                );
                await this.abandonClaimedCandidateQuests(manager, candidate.id, 'Candidate rejected on account ban');
                const replacementId = await this.createReplacementBountyCandidate(manager, candidate);
                if (replacementId) createdBountyCandidates++;
              }
            }
          }

          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: fallback update for closing open moderation cases on account ban
          const closedCases: any[] = await manager.query(
            `UPDATE moderation_cases
             SET status = 'RESOLVED',
                 resolution_note = COALESCE($2, resolution_note),
                 resolved_at = NOW(),
                 assigned_staff_id = COALESCE(assigned_staff_id, $3)
             WHERE target_entity_id = $1
               AND target_entity_type IN ('missing_sign_type_report', 'new_sign_type_report', 'missing_type_report', 'report')
               AND status IN ('PENDING', 'IN_REVIEW', 'ESCALATED_ADMIN')
             RETURNING id`,
            [report.id, note, actorId],
          );
          if (actorId && Array.isArray(closedCases)) {
            for (const mc of closedCases) {
              if (!mc?.id) continue;
              // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: fallback insert for moderation action on account ban
              await manager.query(
                `INSERT INTO moderation_actions (case_id, action_type, performed_by, note)
                 VALUES ($1, 'BAN_USER', $2, $3)`,
                [mc.id, actorId, note],
              );
            }
          }
        }
      }

      return { rejectedReports, createdBountyCandidates };
    };

    if (options?.manager) {
      return execute(options.manager);
    }
    if (typeof this.dataSource?.transaction === 'function') {
      return this.dataSource.transaction((txManager) => execute(txManager));
    }
    return execute(this.dataSource);
  }

  /**
   * Creates a fresh PENDING_REVIEW bounty board candidate at the exact same location
   * when a new-sign report is rejected, so community verification can still proceed.
   */
  private async createReplacementBountyCandidate(
    manager: any | null,
    sourceCandidate: Partial<UnverifiedSignCandidate> & { id: string },
  ): Promise<string | null> {
    try {
      const boostedBounty = await this.computeRepublishedBountyCredits(
        sourceCandidate.bountyCredits ?? (sourceCandidate as any).bounty_credits,
      );
      const now = new Date();
      const candRepo =
        manager && typeof manager.getRepository === 'function'
          ? manager.getRepository(UnverifiedSignCandidate)
          : !manager
            ? this.candRepo
            : null;

      if (candRepo && typeof candRepo.create === 'function' && typeof candRepo.save === 'function') {
        const replacement = candRepo.create({
          submissionId: sourceCandidate.submissionId ?? (sourceCandidate as any).submission_id,
          predictedSignTypeId: sourceCandidate.predictedSignTypeId ?? (sourceCandidate as any).predicted_sign_type_id,
          confidenceScore: sourceCandidate.confidenceScore ?? (sourceCandidate as any).confidence_score ?? 0,
          bestFrameUrl: sourceCandidate.bestFrameUrl ?? (sourceCandidate as any).best_frame_url ?? '',
          signCropUrl: sourceCandidate.signCropUrl ?? (sourceCandidate as any).sign_crop_url ?? '',
          spatialConfidence:
            sourceCandidate.spatialConfidence ?? (sourceCandidate as any).spatial_confidence ?? SpatialConfidenceLevel.HIGH,
          activeLearningPriority:
            sourceCandidate.activeLearningPriority ?? (sourceCandidate as any).active_learning_priority ?? 0,
          possibleSigns: sourceCandidate.possibleSigns ?? (sourceCandidate as any).possible_signs ?? null,
          status: CandidateStatus.PENDING_REVIEW,
          bountyCredits: boostedBounty,
          isPromoted: true,
          promotedAt: now,
          votesCount: 0,
          firstVotedAt: null,
          reviewRound: 1,
          isManualAnnotation: Boolean(
            sourceCandidate.isManualAnnotation ?? (sourceCandidate as any).is_manual_annotation,
          ),
          manualAnnotationBy: sourceCandidate.manualAnnotationBy ?? (sourceCandidate as any).manual_annotation_by ?? null,
          manualBoundingBox: sourceCandidate.manualBoundingBox ?? (sourceCandidate as any).manual_bounding_box ?? null,
          manualAnnotationNotes:
            sourceCandidate.manualAnnotationNotes ?? (sourceCandidate as any).manual_annotation_notes ?? null,
        } as any);
        const savedReplacement = await candRepo.save(replacement);
        const newCandidateId = savedReplacement?.id ?? null;

        if (newCandidateId) {
          const queryFn =
            manager && typeof manager.query === 'function'
              ? manager.query.bind(manager)
              : typeof this.dataSource?.query === 'function'
                ? this.dataSource.query.bind(this.dataSource)
                : null;
          if (queryFn) {
            await queryFn(
              `INSERT INTO candidate_geo_estimations (
                 candidate_id, vehicle_location, sign_location, estimated_distance,
                 bearing_angle, traffic_direction, cardinal_direction, projection_method
               )
               SELECT
                 $1, vehicle_location, sign_location, estimated_distance,
                 bearing_angle, traffic_direction, cardinal_direction, projection_method
               FROM candidate_geo_estimations
               WHERE candidate_id = $2
               ON CONFLICT (candidate_id) DO NOTHING`,
              [newCandidateId, sourceCandidate.id],
            );
          } else {
            const geoRepo =
              manager && typeof manager.getRepository === 'function'
                ? manager.getRepository(CandidateGeoEstimation)
                : this.geoEstimationRepo;
            if (geoRepo && typeof geoRepo.findOne === 'function' && typeof geoRepo.save === 'function') {
              const sourceGeo = await geoRepo.findOne({ where: { candidateId: sourceCandidate.id } });
              if (sourceGeo) {
                await geoRepo.save(
                  geoRepo.create({
                    candidateId: newCandidateId,
                    vehicleLocation: sourceGeo.vehicleLocation,
                    signLocation: sourceGeo.signLocation,
                    estimatedDistance: sourceGeo.estimatedDistance,
                    bearingAngle: sourceGeo.bearingAngle,
                    trafficDirection: sourceGeo.trafficDirection ?? null,
                    cardinalDirection: sourceGeo.cardinalDirection ?? null,
                    projectionMethod: sourceGeo.projectionMethod ?? 'spherical_trig',
                  }),
                );
              }
            }
          }
          this.logger.log(
            `Created replacement bounty candidate ${newCandidateId} at location of rejected candidate ${sourceCandidate.id} (bounty ${boostedBounty})`,
          );
        }
        return newCandidateId;
      }

      if (manager && typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query fallback for replacement candidate creation
        const insertedRows: any[] = await manager.query(
          `INSERT INTO unverified_sign_candidates (
             submission_id, predicted_sign_type_id, confidence_score, best_frame_url, sign_crop_url,
             spatial_confidence, active_learning_priority, possible_signs, status, bounty_credits,
             is_promoted, promoted_at, votes_count, first_voted_at, review_round,
             is_manual_annotation, manual_annotation_by, manual_bounding_box, manual_annotation_notes
           )
           SELECT
             submission_id, predicted_sign_type_id, confidence_score, best_frame_url, sign_crop_url,
             spatial_confidence, active_learning_priority, possible_signs, $2, $3,
             true, NOW(), 0, NULL, 1,
             is_manual_annotation, manual_annotation_by, manual_bounding_box, manual_annotation_notes
           FROM unverified_sign_candidates
           WHERE id = $1
           RETURNING id`,
          [sourceCandidate.id, CandidateStatus.PENDING_REVIEW, boostedBounty],
        );
        const newCandidateId = insertedRows?.[0]?.id ?? null;
        if (newCandidateId) {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: PostGIS geometry clone for replacement bounty candidate
          await manager.query(
            `INSERT INTO candidate_geo_estimations (
               candidate_id, vehicle_location, sign_location, estimated_distance,
               bearing_angle, traffic_direction, cardinal_direction, projection_method
             )
             SELECT
               $1, vehicle_location, sign_location, estimated_distance,
               bearing_angle, traffic_direction, cardinal_direction, projection_method
             FROM candidate_geo_estimations
             WHERE candidate_id = $2
             ON CONFLICT (candidate_id) DO NOTHING`,
            [newCandidateId, sourceCandidate.id],
          );
          this.logger.log(
            `Created replacement bounty candidate ${newCandidateId} at location of rejected candidate ${sourceCandidate.id} (bounty ${boostedBounty})`,
          );
        }
        return newCandidateId;
      }
    } catch (e: any) {
      this.logger.warn(`Failed to create replacement bounty candidate for ${sourceCandidate.id}: ${e?.message}`);
    }
    return null;
  }

  /**
   * Deducts penalty credits from the reporting reviewer's wallet and reduces their reliability score
   * when staff or admin rejects a new-sign report.
   */
  private async applyRejectedNewSignReporterPenalty(
    reportId: string,
    reviewerId: string | null | undefined,
    reason?: string | null,
  ): Promise<void> {
    if (!reviewerId) return;

    const penaltyCredits = this.paramService
      ? await this.paramService.getNumber('reviewer.new_sign_rejection_penalty_credits', 20)
      : 20;
    const penaltyScore = this.paramService
      ? await this.paramService.getNumber('reviewer.new_sign_rejection_penalty_score', 5.0)
      : 5.0;

    if (this.walletService && penaltyCredits > 0) {
      try {
        const w = await this.walletService.getWallet(reviewerId);
        const bal = w?.wallet ? Number(w.wallet.balance) : 0;
        const actualDeduct = Math.min(penaltyCredits, bal);
        if (actualDeduct > 0) {
          await this.walletService.deductUser(
            reviewerId,
            actualDeduct,
            TransactionType.MANUAL_ADJUSTMENT,
            'missing_sign_type_report',
            reportId,
            `Penalty for rejected new-sign report${reason ? `: ${reason}` : ''}`,
            {
              idempotencyKey: `new_sign_report_rejected_penalty:${reportId}`,
              metadata: { reason: reason ?? null, reportId, penaltyType: 'NEW_SIGN_REPORT_REJECTED' },
            },
          );
        }
      } catch (err: any) {
        this.logger.warn(`Failed to deduct rejected new-sign penalty credits from ${reviewerId}: ${err?.message}`);
      }
    }

    if (penaltyScore > 0) {
      try {
        let oldScore = 100.0;
        let newScore = Math.max(0, Number((oldScore - penaltyScore).toFixed(2)));

        if (this.reviewerProfileRepo && typeof this.reviewerProfileRepo.findOne === 'function') {
          let profile = await this.reviewerProfileRepo.findOne({ where: { userId: reviewerId } });
          if (!profile) {
            if (typeof this.reviewerProfileRepo.createQueryBuilder === 'function') {
              await this.reviewerProfileRepo
                .createQueryBuilder()
                .insert()
                .into(ReviewerProfile)
                .values({
                  userId: reviewerId,
                  reliabilityScore: 100.0,
                  totalReviews: 0,
                  correctReviews: 0,
                  accuracyRate: 0,
                  currentStreak: 0,
                  totalCorrectVotes: 0,
                  totalFalseVotes: 0,
                  consecutiveErrors: 0,
                  isProvisional: true,
                  isReviewSuspended: false,
                })
                .orIgnore()
                .execute();
              profile = await this.reviewerProfileRepo.findOne({ where: { userId: reviewerId } });
            } else if (
              typeof this.reviewerProfileRepo.create === 'function' &&
              typeof this.reviewerProfileRepo.save === 'function'
            ) {
              profile = await this.reviewerProfileRepo.save(
                this.reviewerProfileRepo.create({
                  userId: reviewerId,
                  reliabilityScore: 100.0,
                }),
              );
            }
          }
          oldScore = profile ? Number(profile.reliabilityScore ?? 100.0) : 100.0;
          newScore = Math.max(0, Number((oldScore - penaltyScore).toFixed(2)));
          if (typeof this.reviewerProfileRepo.update === 'function') {
            await this.reviewerProfileRepo.update(reviewerId, {
              reliabilityScore: newScore,
              updatedAt: new Date(),
            });
          } else if (profile && typeof this.reviewerProfileRepo.save === 'function') {
            profile.reliabilityScore = newScore;
            await this.reviewerProfileRepo.save(profile);
          }
        } else if (typeof this.dataSource?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: fallback when ReviewerProfile repository is not injected
          await this.dataSource.query(
            `INSERT INTO reviewer_profiles (
               user_id, reliability_score, total_reviews, correct_reviews, accuracy_rate, current_streak,
               total_correct_votes, total_false_votes, consecutive_errors, is_provisional, is_review_suspended
             ) VALUES ($1, 100.00, 0, 0, 0, 0, 0, 0, 0, true, false)
             ON CONFLICT (user_id) DO NOTHING`,
            [reviewerId],
          );
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: fallback when ReviewerProfile repository is not injected
          const rows: any[] = await this.dataSource.query(
            `SELECT reliability_score FROM reviewer_profiles WHERE user_id = $1`,
            [reviewerId],
          );
          oldScore = rows?.[0]?.reliability_score != null ? Number(rows[0].reliability_score) : 100.0;
          newScore = Math.max(0, Number((oldScore - penaltyScore).toFixed(2)));
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: fallback when ReviewerProfile repository is not injected
          await this.dataSource.query(
            `UPDATE reviewer_profiles
             SET reliability_score = $1, updated_at = NOW()
             WHERE user_id = $2`,
            [newScore, reviewerId],
          );
        }

        if (
          this.reviewerReliabilityHistoryRepo &&
          typeof this.reviewerReliabilityHistoryRepo.save === 'function' &&
          typeof this.reviewerReliabilityHistoryRepo.create === 'function'
        ) {
          await this.reviewerReliabilityHistoryRepo.save(
            this.reviewerReliabilityHistoryRepo.create({
              reviewerId,
              consensusLogId: null,
              oldScore,
              newScore,
              alignmentValue: -1,
            }),
          );
        } else if (typeof this.dataSource?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: fallback when ReviewerReliabilityHistory repository is not injected
          await this.dataSource.query(
            `INSERT INTO reviewer_reliability_history (reviewer_id, consensus_log_id, old_score, new_score, alignment_value)
             VALUES ($1, NULL, $2, $3, -1)`,
            [reviewerId, oldScore, newScore],
          );
        }
      } catch (err: any) {
        this.logger.warn(`Failed to reduce reviewer ${reviewerId} reliability score: ${err?.message}`);
      }
    }
  }

  /** MERGED/REJECTED/INCOMPLETE triage side-effects on the linked candidate. */
  private async applyCandidateSideEffect(report: NewSignTypeReport, previousStatus: MissingTypeStatus) {
    if (report.status === MissingTypeStatus.REJECTED) {
      if (previousStatus === MissingTypeStatus.REJECTED) return;
      if (report.candidateId) {
        const candidate = await this.candRepo.findOne({ where: { id: report.candidateId } });
        if (candidate) {
          await this.candRepo.update({ id: report.candidateId }, { status: CandidateStatus.REJECTED });
          await this.abandonClaimedCandidateQuests(null, report.candidateId, 'Candidate rejected on moderation report');
          await this.createReplacementBountyCandidate(null, candidate);
        }
      }
      const penalizedReviewerId = report.originalReporterId ?? report.reporterId;
      await this.applyRejectedNewSignReporterPenalty(report.id, penalizedReviewerId, report.staffNotes ?? null);
      await this.notifyReporter(
        { id: report.id, reporterId: penalizedReviewerId, proposedName: report.proposedName },
        'REJECTED',
        'BÃ¡o cÃ¡o biá»ƒn bÃ¡o má»›i bá»‹ tá»« chá»‘i',
        'BÃ¡o cÃ¡o "' + (report.proposedName || 'biá»ƒn bÃ¡o má»›i') + '" cá»§a báº¡n Ä‘Ã£ bá»‹ nhÃ¢n viÃªn tá»« chá»‘i.',
      );
      return;
    }

    if (!report.candidateId) return;
    const candidate = await this.candRepo.findOne({ where: { id: report.candidateId } });
    if (!candidate) return;
    if (report.status === MissingTypeStatus.MERGED && report.mergedIntoSignTypeId != null) {
      await this.releaseCandidate(report.candidateId, report.mergedIntoSignTypeId, report.reviewedBy ?? undefined, CandidateStatus.PENDING_REVIEW);
      await this.notifyReporter(report, 'MERGED', 'BÃ¡o cÃ¡o biá»ƒn bÃ¡o má»›i Ä‘Ã£ Ä‘Æ°á»£c gá»™p', 'BÃ¡o cÃ¡o "' + (report.proposedName || 'biá»ƒn bÃ¡o má»›i') + '" cá»§a báº¡n Ä‘Ã£ Ä‘Æ°á»£c gá»™p vÃ o loáº¡i biá»ƒn bÃ¡o hiá»‡n cÃ³ #' + report.mergedIntoSignTypeId + '.');
    } else if (report.status === MissingTypeStatus.APPROVED && previousStatus !== MissingTypeStatus.APPROVED && report.mergedIntoSignTypeId != null) {
      await this.releaseCandidate(report.candidateId, report.mergedIntoSignTypeId, report.reviewedBy ?? undefined, CandidateStatus.WAITING_FOR_GPS);
    } else if (report.status === MissingTypeStatus.INCOMPLETE || report.status === MissingTypeStatus.ESCALATED_ADMIN) {
      // candidate stays on hold; staff asked for more info
      const statusText = report.status === MissingTypeStatus.INCOMPLETE ? 'chÆ°a Ä‘áº§y Ä‘á»§' : 'Ä‘Æ°á»£c chuyá»ƒn Ä‘áº¿n quáº£n trá»‹ viÃªn';
      await this.notifyReporter(report, report.status, 'BÃ¡o cÃ¡o biá»ƒn bÃ¡o má»›i cáº§n Ä‘Æ°á»£c bá»• sung', 'BÃ¡o cÃ¡o "' + (report.proposedName || 'biá»ƒn bÃ¡o má»›i') + '" cá»§a báº¡n Ä‘ang á»Ÿ tráº¡ng thÃ¡i ' + statusText + '.');
    }
  }

  private async enrichWithCandidates(reports: NewSignTypeReport[]): Promise<(NewSignTypeReport & {
    candidate?: (CandidateEnriched & {
      surveyor?: {
        id: string;
        fullName: string;
        email: string;
        status: string;
        isEligible: boolean;
      } | null;
    }) | null;
    reporter?: { id: string; fullName: string; email: string } | null;
    submittedBy?: string | null;
    reviewer?: { id: string; fullName: string; email: string } | null;
    reviewedByName?: string | null;
    recaptureRequest?: any | null;
    assignedSurveyor?: { id: string; fullName: string; email: string } | null;
  })[]> {
    if (reports.length === 0) return reports as any;
    const ids = reports.filter(r => r.candidateId).map(r => r.candidateId as string);
    const byId = new Map<string, any>();
    if (ids.length > 0) {
      let rows: any[] = [];
      if (typeof this.dataSource?.query === 'function') {
        try {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          rows = await this.dataSource.query(
            `SELECT c.id, c.predicted_sign_type_id, c.confidence_score, c.best_frame_url, c.sign_crop_url, c.status,
                    COALESCE(ST_X(ge.sign_location::geometry), ST_X(ge.vehicle_location::geometry)) AS longitude,
                    COALESCE(ST_Y(ge.sign_location::geometry), ST_Y(ge.vehicle_location::geometry)) AS latitude,
                    ge.traffic_direction,
                    ge.cardinal_direction,
                    s.cardinal_direction AS submission_cardinal_direction,
                    s.note AS submission_note,
                    surv.id AS surveyor_id,
                    surv.full_name AS surveyor_name,
                    surv.email AS surveyor_email,
                    surv.status AS surveyor_status,
                    EXISTS (
                      SELECT 1 FROM user_roles ur
                      JOIN roles r ON r.id = ur.role_id
                      WHERE ur.user_id = surv.id AND ur.is_active = true AND r.code = 'SURVEYOR'
                    ) AS is_surveyor_role
             FROM unverified_sign_candidates c
             LEFT JOIN candidate_geo_estimations ge ON ge.candidate_id = c.id
             LEFT JOIN survey_submissions s ON s.id = c.submission_id
             LEFT JOIN users surv ON surv.id = s.surveyor_id
             WHERE c.id = ANY($1::uuid[])`,
            [ids],
          );
        } catch (err) {
          this.logger.warn('Failed to enrich candidates via raw query: ' + (err as any)?.message);
        }
      }
      if (rows.length === 0 && this.candRepo && typeof this.candRepo.createQueryBuilder === 'function') {
        try {
          rows = await this.candRepo
            .createQueryBuilder('c')
            .leftJoin(CandidateGeoEstimation, 'ge', 'ge.candidateId = c.id')
            .leftJoin(SurveySubmission, 's', 's.id = c.submissionId')
            .select([
              'c.id AS id',
              'c.predictedSignTypeId AS predicted_sign_type_id',
              'c.confidenceScore AS confidence_score',
              'c.bestFrameUrl AS best_frame_url',
              'c.signCropUrl AS sign_crop_url',
              'c.status AS status',
              'COALESCE(ST_X(ge.sign_location::geometry), ST_X(ge.vehicle_location::geometry)) AS longitude',
              'COALESCE(ST_Y(ge.sign_location::geometry), ST_Y(ge.vehicle_location::geometry)) AS latitude',
              'ge.trafficDirection AS traffic_direction',
              'ge.cardinalDirection AS cardinal_direction',
              's.cardinalDirection AS submission_cardinal_direction',
              's.note AS submission_note',
            ])
            .where('c.id IN (:...ids)', { ids })
            .getRawMany();
        } catch (err) {
          this.logger.warn('Failed to enrich candidates via query builder: ' + (err as any)?.message);
        }
      }
      for (const row of rows) {
        let lat = row.latitude == null ? null : Number(row.latitude);
        let lon = row.longitude == null ? null : Number(row.longitude);
        if ((lat == null || lon == null) && row.submission_note) {
          const m = String(row.submission_note).match(/GPS:\s*([-\d.]+),\s*([-\d.]+)/);
          if (m) {
            lat = parseFloat(m[1]);
            lon = parseFloat(m[2]);
          }
        }
        const trafficDirection =
          row.traffic_direction != null && Number.isFinite(Number(row.traffic_direction))
            ? Number(row.traffic_direction)
            : null;
        const cardinalDirection =
          normalizeCardinalDirection(row.cardinal_direction) ??
          normalizeCardinalDirection(row.submission_cardinal_direction) ??
          bearingToCardinalDirection(trafficDirection);
        byId.set(row.id, {
          id: row.id,
          predictedSignTypeId: Number(row.predicted_sign_type_id),
          confidenceScore: Number(row.confidence_score),
          bestFrameUrl: row.best_frame_url,
          signCropUrl: row.sign_crop_url,
          status: row.status,
          longitude: lon,
          latitude: lat,
          trafficDirection,
          cardinalDirection,
          surveyor: row.surveyor_id
            ? {
                id: row.surveyor_id,
                fullName: row.surveyor_name,
                email: row.surveyor_email,
                status: row.surveyor_status,
                isEligible: row.surveyor_status === 'ACTIVE' && Boolean(row.is_surveyor_role),
              }
            : null,
        });
      }
    }
    const userIds = Array.from(
      new Set(
        reports
          .flatMap((r) => [r.reporterId, (r as any).originalReporterId, r.reviewedBy])
          .filter(Boolean),
      ),
    );
    const usersById = new Map<string, { id: string; fullName: string; email: string }>();
    if (userIds.length > 0 && typeof this.dataSource?.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const uRows: any[] = await this.dataSource.query(
          `SELECT id, full_name, email FROM users WHERE id = ANY($1::uuid[])`,
          [userIds],
        );
        for (const u of uRows) {
          usersById.set(u.id, { id: u.id, fullName: u.full_name, email: u.email });
        }
      } catch (err) {
        this.logger.warn('Failed to enrich users: ' + (err as any)?.message);
      }
    }

    const reportIds = reports.map((r) => r.id);
    const recByReportId = new Map<string, any>();
    if (reportIds.length > 0 && typeof this.dataSource?.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const recRows = await this.dataSource.query(
          `SELECT crr.id, crr.candidate_id, crr.reviewer_id, crr.surveyor_id,
                  crr.reason, crr.note, crr.created_at, crr.completed_at,
                  COALESCE(crr.new_sign_type_report_id, crr.missing_type_report_id) AS report_id,
                  u_surv.full_name AS surveyor_name, u_surv.email AS surveyor_email,
                  u_rev.full_name AS reviewer_name, u_rev.email AS reviewer_email
           FROM candidate_recapture_requests crr
           LEFT JOIN users u_surv ON u_surv.id = crr.surveyor_id
           LEFT JOIN users u_rev ON u_rev.id = crr.reviewer_id
           WHERE (crr.new_sign_type_report_id = ANY($1::uuid[]) OR crr.missing_type_report_id = ANY($1::uuid[]))
           ORDER BY crr.created_at DESC`,
          [reportIds],
        );
        for (const row of recRows) {
          if (!recByReportId.has(row.report_id)) {
            recByReportId.set(row.report_id, {
              id: row.id,
              candidateId: row.candidate_id,
              surveyorId: row.surveyor_id,
              surveyorName: row.surveyor_name ?? null,
              surveyorEmail: row.surveyor_email ?? null,
              assignedSurveyor: row.surveyor_id
                ? {
                    id: row.surveyor_id,
                    fullName: row.surveyor_name,
                    email: row.surveyor_email,
                  }
                : null,
              reviewerId: row.reviewer_id,
              reviewer: row.reviewer_id
                ? {
                    id: row.reviewer_id,
                    fullName: row.reviewer_name,
                    email: row.reviewer_email,
                  }
                : null,
              reason: row.reason,
              note: row.note,
              createdAt: row.created_at,
              completedAt: row.completed_at,
            });
          }
        }
      } catch (err) {
        this.logger.warn('Failed to enrich recapture requests: ' + (err as any)?.message);
      }
    }

    return reports.map((r) => {
      const rep = r.reporterId ? usersById.get(r.reporterId) : null;
      const rev = r.reviewedBy ? usersById.get(r.reviewedBy) : null;
      const rec = recByReportId.get(r.id) ?? null;
      return {
        ...r,
        candidate: r.candidateId ? (byId.get(r.candidateId) ?? null) : null,
        status: r.status === MissingTypeStatus.ESCALATED_ADMIN ? 'IN_REVIEW' : r.status,
        rawStatus: r.status,
        reporter: rep ?? null,
        submittedBy: rep ? rep.fullName : (r as any).submittedBy ?? null,
        reviewer: rev ?? null,
        reviewedByName: rev ? rev.fullName : null,
        recaptureRequest: rec,
        assignedSurveyor: rec?.assignedSurveyor ?? null,
      };
    }) as any;
  }

  private async reportSyncedBackend(signTypeId: number): Promise<void> {
    try { await this.catalogSyncService.syncLabels(); }
    catch (e) { this.logger.warn('catalog sync failed for sign type #' + signTypeId + ': ' + (e as any)?.message); }
  }

  private async notifyReporter(
    report: Pick<NewSignTypeReport, 'id' | 'reporterId' | 'proposedName'>,
    type: string,
    title: string,
    message: string,
  ): Promise<void> {
    try {
      if (report.reporterId) await this.notificationsService.create(report.reporterId, 'MISSING_TYPE_' + type, title, message, 'missing_sign_type_report', report.id);
    } catch (e) { this.logger.warn('reporter notification failed: ' + (e as any)?.message); }
  }

  async listManualAnnotationCases(
    status?: string,
    page = 1,
    pageSize = 20,
    search?: string,
    sortBy?: string,
    sortOrder?: string,
  ) {
    const p = Math.max(1, page);
    const ps = Math.min(Math.max(1, pageSize), 100);
    const where: any = {
      caseType: ModerationType.MANUAL_SURVEY_ANNOTATION,
    };
    if (status) {
      const normStatus = status.trim().toUpperCase();
      if (normStatus === 'OPEN') {
        where.status = ModerationStatus.PENDING;
      } else if (Object.values(ModerationStatus).includes(normStatus as any)) {
        where.status = normStatus as ModerationStatus;
      }
    }

    const sort = this.parseCaseSort(sortBy, sortOrder);
    const normalizedSearch = search?.trim().replace(/^#+/, '').trim() || '';
    let items: ModerationCase[] = [];
    let total = 0;

    if (normalizedSearch && typeof this.cases?.createQueryBuilder === 'function') {
      const pattern = `%${normalizedSearch.replace(/[%_\\]/g, '\\$&')}%`;
      const executeQuery = async (useUnaccent: boolean) => {
        const qb = this.cases.createQueryBuilder('mc');
        if (typeof qb.leftJoin === 'function') {
          qb.leftJoin(User, 'staff', 'staff.id = mc.assigned_staff_id');
        }
        qb.andWhere('mc.case_type = :caseType', {
          caseType: ModerationType.MANUAL_SURVEY_ANNOTATION,
        });
        if (where.status) {
          qb.andWhere('mc.status = :status', { status: where.status });
        }

        const unaccentFn = (expr: string) => (useUnaccent ? `unaccent(${expr})` : expr);
        qb.andWhere(
          `(
            ${unaccentFn("COALESCE(staff.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
            OR ${unaccentFn("COALESCE(staff.email, '')")} ILIKE ${unaccentFn(':pattern')}
            OR ${unaccentFn("COALESCE(mc.resolution_note, '')")} ILIKE ${unaccentFn(':pattern')}
            OR CAST(mc.id AS text) ILIKE :pattern ESCAPE '\\'
            OR CAST(mc.target_entity_id AS text) ILIKE :pattern ESCAPE '\\'
            OR EXISTS (
              SELECT 1 FROM unverified_sign_candidates c
              LEFT JOIN traffic_sign_types tst ON tst.id = COALESCE(c.selected_sign_type_id, c.predicted_sign_type_id)
              LEFT JOIN users surveyor ON surveyor.id = c.manual_annotation_by
              WHERE c.id = mc.target_entity_id
                AND (
                  ${unaccentFn("COALESCE(tst.name_vi, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(tst.name_en, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR tst.sign_code ILIKE :pattern
                  OR ${unaccentFn("COALESCE(c.manual_annotation_notes, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(surveyor.full_name, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR ${unaccentFn("COALESCE(surveyor.email, '')")} ILIKE ${unaccentFn(':pattern')}
                  OR CAST(surveyor.id AS text) ILIKE :pattern ESCAPE '\\'
                )
            )
          )`,
          { pattern },
        );

        const qbField = sort.field === 'status' ? 'mc.status' : 'mc.createdAt';
        qb.orderBy(qbField, sort.direction);
        if (typeof qb.addOrderBy === 'function') {
          qb.addOrderBy('mc.id', 'ASC');
        }
        qb.skip((p - 1) * ps).take(ps);
        return qb.getManyAndCount();
      };

      try {
        [items, total] = await executeQuery(true);
      } catch (err: any) {
        if (err?.message?.includes('unaccent') || err?.code === '42883') {
          [items, total] = await executeQuery(false);
        } else {
          throw err;
        }
      }
    } else {
      const order: Record<string, 'ASC' | 'DESC'> = { [sort.field]: sort.direction };
      [items, total] = await this.cases.findAndCount({ where, order, skip: (p - 1) * ps, take: ps });
    }

    let enrichedItems: any[] = items;
    if (items.length > 0 && typeof this.dataSource?.query === 'function') {
      const candidateIds = Array.from(new Set(items.map((mc) => mc.targetEntityId).filter(Boolean)));
      if (candidateIds.length > 0) {
        try {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: batch enrich manual annotation cases with candidate & image details
          const candRows: any[] = await this.dataSource.query(
            `SELECT c.id, c.submission_id, c.status AS candidate_status,
                    c.best_frame_url, c.sign_crop_url, c.manual_bounding_box,
                    c.manual_annotation_notes, c.manual_annotation_by,
                    c.predicted_sign_type_id, tst.sign_code, tst.name_vi, tst.name_en,
                    u.full_name AS surveyor_name, u.email AS surveyor_email, u.avatar_url AS surveyor_avatar
             FROM unverified_sign_candidates c
             LEFT JOIN traffic_sign_types tst ON tst.id = COALESCE(c.selected_sign_type_id, c.predicted_sign_type_id)
             LEFT JOIN users u ON u.id = c.manual_annotation_by
             WHERE c.id = ANY($1::uuid[])`,
            [candidateIds],
          );
          const byId = new Map<string, any>();
          for (const row of candRows) {
            byId.set(row.id, row);
          }
          enrichedItems = items.map((mc) => {
            const c = byId.get(mc.targetEntityId);
            if (!c) return mc;
            const title = c.name_vi ? `${c.sign_code ? c.sign_code + ' - ' : ''}${c.name_vi}` : null;
            return {
              ...mc,
              targetTitle: title,
              candidateId: c.id,
              submissionId: c.submission_id ?? null,
              candidateStatus: c.candidate_status ?? null,
              bestFrameUrl: c.best_frame_url ?? null,
              signCropUrl: c.sign_crop_url ?? null,
              manualBoundingBox: c.manual_bounding_box ?? null,
              manualAnnotationNotes: c.manual_annotation_notes ?? null,
              predictedSignType: c.predicted_sign_type_id != null
                ? {
                    id: Number(c.predicted_sign_type_id),
                    signCode: c.sign_code ?? null,
                    nameVi: c.name_vi ?? null,
                    nameEn: c.name_en ?? null,
                  }
                : null,
              surveyor: c.manual_annotation_by
                ? {
                    id: c.manual_annotation_by,
                    fullName: c.surveyor_name ?? null,
                    email: c.surveyor_email ?? null,
                    avatarUrl: c.surveyor_avatar ?? null,
                  }
                : null,
            };
          });
        } catch {}
      }

      const staffIds = Array.from(new Set(enrichedItems.map((mc) => mc.assignedStaffId).filter(Boolean)));
      if (staffIds.length > 0) {
        try {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: batch enrich assigned staff details
          const staffRows: any[] = await this.dataSource.query(
            `SELECT id, full_name, email FROM users WHERE id = ANY($1::uuid[])`,
            [staffIds],
          );
          const staffById = new Map<string, any>();
          for (const s of staffRows) {
            staffById.set(s.id, s);
          }
          enrichedItems = enrichedItems.map((mc) => {
            const s = mc.assignedStaffId ? staffById.get(mc.assignedStaffId) : null;
            if (!s) return mc;
            return {
              ...mc,
              assignedStaff: { id: s.id, fullName: s.full_name, email: s.email },
            };
          });
        } catch {}
      }
    }

    return { items: enrichedItems, total, page: p, pageSize: ps };
  }

  async getManualAnnotationCase(id: string) {
    const mc = await this.cases.findOne({ where: { id } });
    if (!mc || mc.caseType !== ModerationType.MANUAL_SURVEY_ANNOTATION) {
      throw new NotFoundException('Manual annotation case ' + id + ' not found');
    }
    const acts = await this.actions.find({ where: { caseId: id }, order: { performedAt: 'ASC' } });

    let assignedStaff: any = null;
    if (mc.assignedStaffId && typeof this.dataSource?.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: load assigned staff for manual annotation case
        const staffRows: any[] = await this.dataSource.query(
          `SELECT id, full_name, email, avatar_url FROM users WHERE id = $1`,
          [mc.assignedStaffId],
        );
        if (staffRows[0]) {
          assignedStaff = {
            id: staffRows[0].id,
            fullName: staffRows[0].full_name,
            email: staffRows[0].email,
            avatarUrl: staffRows[0].avatar_url,
          };
        }
      } catch {}
    }

    let candidateDetail: any = null;
    let surveyor: any = null;
    if (mc.targetEntityId && typeof this.dataSource?.query === 'function') {
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: load candidate image & bounding box details for manual annotation case
        const candRows: any[] = await this.dataSource.query(
          `SELECT c.id, c.submission_id, c.status, c.best_frame_url, c.sign_crop_url,
                  c.is_manual_annotation, c.manual_annotation_by, c.manual_bounding_box,
                  c.manual_annotation_notes, c.predicted_sign_type_id,
                  tst.sign_code, tst.name_vi, tst.name_en,
                  u.full_name AS surveyor_name, u.email AS surveyor_email, u.avatar_url AS surveyor_avatar
           FROM unverified_sign_candidates c
           LEFT JOIN traffic_sign_types tst ON tst.id = COALESCE(c.selected_sign_type_id, c.predicted_sign_type_id)
           LEFT JOIN users u ON u.id = c.manual_annotation_by
           WHERE c.id = $1`,
          [mc.targetEntityId],
        );
        if (candRows[0]) {
          const c = candRows[0];
          candidateDetail = {
            id: c.id,
            submissionId: c.submission_id ?? null,
            status: c.status,
            bestFrameUrl: c.best_frame_url ?? null,
            signCropUrl: c.sign_crop_url ?? null,
            isManualAnnotation: Boolean(c.is_manual_annotation),
            manualAnnotationBy: c.manual_annotation_by ?? null,
            manualBoundingBox: c.manual_bounding_box ?? null,
            manualAnnotationNotes: c.manual_annotation_notes ?? null,
            predictedSignType: c.predicted_sign_type_id != null
              ? {
                  id: Number(c.predicted_sign_type_id),
                  signCode: c.sign_code ?? null,
                  nameVi: c.name_vi ?? null,
                  nameEn: c.name_en ?? null,
                }
              : null,
          };
          if (c.manual_annotation_by) {
            surveyor = {
              id: c.manual_annotation_by,
              fullName: c.surveyor_name ?? null,
              email: c.surveyor_email ?? null,
              avatarUrl: c.surveyor_avatar ?? null,
            };
          }
        }
      } catch {}
    }

    return {
      ...mc,
      actions: acts,
      assignedStaff,
      candidate: candidateDetail,
      surveyor,
    };
  }

  async resolveManualAnnotationCase(
    staffId: string,
    caseId: string,
    dto: ResolveCaseDto,
  ) {
    const modCase = await this.cases.findOne({ where: { id: caseId } });
    if (!modCase) throw new NotFoundException('ModerationCase ' + caseId + ' not found');
    if (modCase.status === ModerationStatus.RESOLVED) {
      throw new BadRequestException('Case is already resolved');
    }
    if (modCase.caseType !== ModerationType.MANUAL_SURVEY_ANNOTATION) {
      throw new BadRequestException('Invalid case type for manual annotation settlement');
    }

    const candidate = await this.candRepo.findOne({
      where: { id: modCase.targetEntityId },
      relations: ['submission'],
    });
    if (!candidate) throw new NotFoundException('Target sign candidate not found');

    const surveyorId = candidate.manualAnnotationBy;
    if (!surveyorId) throw new BadRequestException('Candidate missing manual annotator ID');

    let surveyorProfile: SurveyorProfile | null = null;
    if (this.surveyorProfileRepo) {
      surveyorProfile = await this.surveyorProfileRepo.findOne({ where: { userId: surveyorId } });
      if (!surveyorProfile) {
        surveyorProfile = this.surveyorProfileRepo.create({
          userId: surveyorId,
          reliabilityScore: 1.0,
          totalManualAnnotations: 0,
          approvedManualAnnotations: 0,
          rejectedManualAnnotations: 0,
          consecutiveAnnotationErrors: 0,
          isAnnotationSuspended: false,
        });
      }
    } else if (typeof this.dataSource?.query === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const pRows = await this.dataSource.query('SELECT * FROM surveyor_profiles WHERE user_id = $1', [surveyorId]);
      if (pRows[0]) {
        surveyorProfile = pRows[0];
      } else {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await this.dataSource.query(
          'INSERT INTO surveyor_profiles (user_id, reliability_score) VALUES ($1, 1.0) ON CONFLICT (user_id) DO NOTHING',
          [surveyorId],
        );
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const refetched = await this.dataSource.query('SELECT * FROM surveyor_profiles WHERE user_id = $1', [surveyorId]);
        surveyorProfile = refetched[0];
      }
    }

    const actionType = (dto.actionType || 'RESOLVE').toUpperCase();
    const isApproved = actionType === 'APPROVE' || actionType === 'APPROVED' || actionType === 'RESOLVE';

    if (isApproved) {
      // ── APPROVAL: PROMOTE TO BOUNTY BOARD FOR COMMUNITY CONSENSUS ──
      // Surveyor credits, reliability/stats boost, and verified-map publishing
      // are deferred until the candidate is verified by community consensus.

      // 1. Register to Active Learning dataset for retraining
      try {
        if (typeof this.dataSource?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          await this.dataSource.query(
            `INSERT INTO active_learning_selections (candidate_id, selection_reason, selected_at)
             VALUES ($1, 'UNCERTAIN', NOW())
             ON CONFLICT DO NOTHING`,
            [candidate.id],
          );
        }
      } catch (alErr: any) {
        this.logger.warn(`Failed to log active learning selection for ${candidate.id}: ${alErr?.message}`);
      }

      // 2. Backfill candidate_geo_estimations from submission note GPS if missing
      // so the bounty board spatial query can surface the quest to nearby reviewers
      if (candidate.submissionId && typeof this.dataSource?.query === 'function') {
        try {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: fallback GPS extraction for manual annotation quest
          const subRows: any[] = await this.dataSource.query(
            `SELECT note, cardinal_direction FROM survey_submissions WHERE id = $1`,
            [candidate.submissionId],
          );
          const note = subRows?.[0]?.note;
          if (note) {
            const m = String(note).match(/GPS:\s*([-\d.]+),\s*([-\d.]+)/);
            if (m) {
              const parsedLat = parseFloat(m[1]);
              const parsedLon = parseFloat(m[2]);
              if (Number.isFinite(parsedLat) && Number.isFinite(parsedLon)) {
                // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: PostGIS geometry upsert for manual annotation quest
                await this.dataSource.query(
                  `INSERT INTO candidate_geo_estimations (
                     candidate_id, vehicle_location, sign_location, estimated_distance, bearing_angle, cardinal_direction, projection_method
                   ) VALUES (
                     $1,
                     ST_SetSRID(ST_MakePoint($2, $3), 4326),
                     ST_SetSRID(ST_MakePoint($2, $3), 4326),
                     0,
                     0,
                     $4,
                     'manual_annotation_submission_gps'
                   )
                   ON CONFLICT (candidate_id) DO NOTHING`,
                  [candidate.id, parsedLon, parsedLat, subRows[0]?.cardinal_direction ?? null],
                );
              }
            }
          }
        } catch (geoErr: any) {
          this.logger.warn(`Failed to backfill geo estimation for manual candidate ${candidate.id}: ${geoErr?.message}`);
        }
      }

      // 3. Publish candidate as a quest on the bounty board
      candidate.status = CandidateStatus.PENDING_REVIEW;
      candidate.isPromoted = true;
      candidate.promotedAt = new Date();
      candidate.votesCount = 0;
      candidate.firstVotedAt = null;
      candidate.reviewRound = candidate.reviewRound || 1;
      await this.candRepo.save(candidate);

      // 4. Update survey submission status (awaiting community consensus)
      if (candidate.submissionId && typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await this.dataSource.query(
          `UPDATE survey_submissions SET manual_annotation_status = 'PENDING_CONSENSUS', updated_at = NOW() WHERE id = $1`,
          [candidate.submissionId],
        );
      }

      // 5. Notify Surveyor that their annotation is now a bounty board quest
      try {
        await this.notificationsService.create(
          surveyorId,
          'MANUAL_ANNOTATION_APPROVED',
          'Gán nhãn biển báo đã được đưa lên bảng nhiệm vụ',
          'Quản trị viên đã duyệt biển báo bạn vẽ và đưa lên bảng nhiệm vụ để cộng đồng xác minh. Khi đạt đồng thuận, bạn sẽ nhận thưởng credits và tăng điểm uy tín!',
          'candidate',
          candidate.id,
        );
      } catch {}
    } else {
      // ── SETTLEMENT: REJECTION (SPAM / BOGUS ANNOTATION) ──
      const penaltyCredits = this.paramService
        ? await this.paramService.getNumber('survey.manual_annotation_penalty_credits', 20)
        : 20;
      const repDrop = this.paramService
        ? await this.paramService.getNumber('survey.manual_annotation_penalty_reputation_drop', 0.15)
        : 0.15;
      const errLimit = this.paramService
        ? await this.paramService.getNumber('survey.manual_annotation_consecutive_error_limit', 3)
        : 3;
      const cooldownDays = this.paramService
        ? await this.paramService.getNumber('survey.manual_annotation_suspension_cooldown_days', 7)
        : 7;

      // 1. Debit penalty credits
      if (this.walletService && penaltyCredits > 0) {
        try {
          const w = await this.walletService.getWallet(surveyorId);
          const bal = w?.wallet ? Number(w.wallet.balance) : 0;
          const actualDeduct = Math.min(penaltyCredits, bal);
          if (actualDeduct > 0) {
            await this.walletService.deductUser(
              surveyorId,
              actualDeduct,
              TransactionType.MANUAL_ADJUSTMENT,
              'unverified_sign_candidates',
              candidate.id,
              `Penalty for rejected manual sign annotation: ${dto.actionNote || dto.resolutionNote || 'No sign visible'}`,
              { idempotencyKey: `manual_ann_penalty:${candidate.id}` },
            );
          }
        } catch (e: any) {
          this.logger.warn(`Failed to deduct penalty credits from ${surveyorId}: ${e?.message}`);
        }
      }

      // 2. Reduce surveyor reliability score
      const prevScore = surveyorProfile ? Number(surveyorProfile.reliabilityScore ?? 1.0) : 1.0;
      const newScore = Math.max(0.0, Math.round((prevScore - repDrop) * 100) / 100);
      const consecutiveErrors = (Number(surveyorProfile?.consecutiveAnnotationErrors) || 0) + 1;
      const isSuspended = consecutiveErrors >= errLimit;
      const suspendedUntil = isSuspended ? new Date(Date.now() + cooldownDays * 86400 * 1000) : null;
      const suspensionReason = isSuspended ? `Exceeded consecutive bogus manual annotation limit (${errLimit}).` : null;

      if (this.surveyorProfileRepo && surveyorProfile) {
        surveyorProfile.reliabilityScore = newScore;
        surveyorProfile.rejectedManualAnnotations = (Number(surveyorProfile.rejectedManualAnnotations) || 0) + 1;
        surveyorProfile.totalManualAnnotations = (Number(surveyorProfile.totalManualAnnotations) || 0) + 1;
        surveyorProfile.consecutiveAnnotationErrors = consecutiveErrors;
        if (isSuspended) {
          surveyorProfile.isAnnotationSuspended = true;
          surveyorProfile.suspendedUntil = suspendedUntil;
          surveyorProfile.suspensionReason = suspensionReason;
        }
        await this.surveyorProfileRepo.save(surveyorProfile);
      } else if (typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await this.dataSource.query(
          `UPDATE surveyor_profiles
           SET reliability_score = $1,
               rejected_manual_annotations = rejected_manual_annotations + 1,
               total_manual_annotations = total_manual_annotations + 1,
               consecutive_annotation_errors = $2,
               is_annotation_suspended = $3,
               suspended_until = $4,
               suspension_reason = $5,
               updated_at = NOW()
           WHERE user_id = $6`,
          [newScore, consecutiveErrors, isSuspended, suspendedUntil, suspensionReason, surveyorId],
        );
      }

      // 3. Record reputation audit history
      await this.recordReputationHistory(
        surveyorId,
        prevScore,
        newScore,
        -repDrop,
        'MANUAL_ANNOTATION_REJECTED',
        'unverified_sign_candidates',
        candidate.id,
      );

      // 4. Update Candidate status to REJECTED
      candidate.status = CandidateStatus.REJECTED;
      await this.candRepo.save(candidate);

      // 5. Update survey submission
      if (candidate.submissionId && typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await this.dataSource.query(
          `UPDATE survey_submissions SET manual_annotation_status = 'REJECTED', updated_at = NOW() WHERE id = $1`,
          [candidate.submissionId],
        );
      }

      // 6. Notify Surveyor
      try {
        await this.notificationsService.create(
          surveyorId,
          'MANUAL_ANNOTATION_REJECTED',
          'Gán nhãn biển báo bị từ chối',
          `Quản trị viên không tìm thấy biển báo hợp lệ trong khu vực bạn vẽ (${dto.actionNote || dto.resolutionNote || 'Không có biển báo'}). Điểm uy tín của bạn đã bị trừ.`,
          'candidate',
          candidate.id,
        );
      } catch {}
    }

    // Finalize Moderation Case & Action
    modCase.status = ModerationStatus.RESOLVED;
    modCase.assignedStaffId = staffId;
    modCase.resolutionNote = dto.actionNote || dto.resolutionNote;
    modCase.resolvedAt = new Date();
    await this.cases.save(modCase);

    const act = this.actions.create({
      caseId: modCase.id,
      actionType: isApproved ? 'APPROVE' : 'REJECT',
      performedBy: staffId,
      note: dto.actionNote ?? dto.resolutionNote,
    } as any);
    await this.actions.save(act);

    return modCase;
  }

  private async recordReputationHistory(
    surveyorId: string,
    previousScore: number,
    newScore: number,
    delta: number,
    changeReason: string,
    referenceEntityType?: string,
    referenceEntityId?: string,
  ) {
    try {
      if (this.surveyorReputationRepo) {
        const hist = this.surveyorReputationRepo.create({
          surveyorId,
          previousScore,
          newScore,
          delta,
          changeReason,
          referenceEntityType,
          referenceEntityId,
        });
        await this.surveyorReputationRepo.save(hist);
      } else if (typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await this.dataSource.query(
          `INSERT INTO surveyor_reputation_history (
             surveyor_id, previous_score, new_score, delta, change_reason,
             reference_entity_type, reference_entity_id, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
          [surveyorId, previousScore, newScore, delta, changeReason, referenceEntityType ?? null, referenceEntityId ?? null],
        );
      }
    } catch (err: any) {
      this.logger.warn(`Failed to record reputation history for surveyor ${surveyorId}: ${err?.message}`);
    }
  }
}
