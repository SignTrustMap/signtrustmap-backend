import { BadRequestException, ForbiddenException } from '@nestjs/common';
import * as sharpNs from 'sharp';
const sharp = ((sharpNs as any).default ?? sharpNs) as typeof sharpNs.default;
import { SurveyService } from './survey.service';
import { ModerationService } from '../../moderation/application/moderation.service';
import { ConsensusService } from '../../consensus/application/consensus.service';
import { ConsensusOutcome } from '../../consensus/infrastructure/persistence/consensus-log.entity';
import { SubmissionStatus } from '../infrastructure/persistence/survey-submission.entity';
import { CandidateStatus } from '../infrastructure/persistence/unverified-sign-candidate.entity';
import { ModerationStatus, ModerationType } from '../../moderation/infrastructure/persistence/moderation-case.entity';
import { TransactionType } from '../../wallet/infrastructure/persistence/credit-transaction.entity';

describe('Surveyor Negative Feedback & Reputation System', () => {
  describe('SurveyService.submitManualAnnotation', () => {
    let service: SurveyService;
    let submissionRepo: any;
    let candidateRepo: any;
    let moderationCaseRepo: any;
    let surveyorProfileRepo: any;
    let mediaFileRepo: any;
    let paramService: any;
    let dataSource: any;

    beforeEach(() => {
      submissionRepo = {
        findOne: jest.fn(),
        save: jest.fn(async (s: any) => s),
      };
      candidateRepo = {
        create: jest.fn((dto: any) => ({ id: 'cand-1', ...dto })),
        save: jest.fn(async (c: any) => c),
      };
      moderationCaseRepo = {
        create: jest.fn((dto: any) => ({ id: 'case-1', ...dto })),
        save: jest.fn(async (m: any) => m),
      };
      surveyorProfileRepo = {
        findOne: jest.fn(),
        save: jest.fn(async (p: any) => p),
      };
      mediaFileRepo = {
        findOne: jest.fn(),
      };
      paramService = {
        getBoolean: jest.fn().mockResolvedValue(true),
        getNumber: jest.fn((key: string, def: number) => {
          if (key === 'survey.negative_review_window_hours') return Promise.resolve(72);
          if (key === 'survey.manual_annotation_min_reliability_threshold') return Promise.resolve(0.4);
          if (key === 'survey.manual_annotation_reward_credits') return Promise.resolve(35);
          return Promise.resolve(def);
        }),
      };
      dataSource = {
        query: jest.fn().mockResolvedValue([]),
      };

      service = new SurveyService(
        {} as any,
        {} as any,
        submissionRepo,
        {} as any,
        dataSource,
        {} as any,
        {} as any,
        undefined,
        undefined,
        surveyorProfileRepo,
        mediaFileRepo,
        candidateRepo,
        moderationCaseRepo,
        undefined,
        paramService,
      );
    });

    it('rejects if manual annotation feature is disabled', async () => {
      paramService.getBoolean.mockResolvedValue(false);
      await expect(
        service.submitManualAnnotation('user-1', 'sub-1', {
          mediaFileId: 'mf-1',
          signTypeId: 101,
          boundingBox: { xmin: 0.1, ymin: 0.1, xmax: 0.5, ymax: 0.5 },
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects if submission is not owned by surveyor', async () => {
      submissionRepo.findOne.mockResolvedValue({
        id: 'sub-1',
        surveyorId: 'other-user',
        status: SubmissionStatus.NO_SIGN_DETECTED,
      });

      await expect(
        service.submitManualAnnotation('user-1', 'sub-1', {
          mediaFileId: 'mf-1',
          signTypeId: 101,
          boundingBox: { xmin: 0.1, ymin: 0.1, xmax: 0.5, ymax: 0.5 },
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects if submission status is not NO_SIGN_DETECTED', async () => {
      submissionRepo.findOne.mockResolvedValue({
        id: 'sub-1',
        surveyorId: 'user-1',
        status: SubmissionStatus.COMPLETED,
      });

      await expect(
        service.submitManualAnnotation('user-1', 'sub-1', {
          mediaFileId: 'mf-1',
          signTypeId: 101,
          boundingBox: { xmin: 0.1, ymin: 0.1, xmax: 0.5, ymax: 0.5 },
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects if surveyor reliability is below minimum threshold', async () => {
      submissionRepo.findOne.mockResolvedValue({
        id: 'sub-1',
        surveyorId: 'user-1',
        status: SubmissionStatus.NO_SIGN_DETECTED,
        updatedAt: new Date(),
      });
      surveyorProfileRepo.findOne.mockResolvedValue({
        userId: 'user-1',
        reliabilityScore: 0.25, // below 0.40
        isAnnotationSuspended: false,
      });

      await expect(
        service.submitManualAnnotation('user-1', 'sub-1', {
          mediaFileId: 'mf-1',
          signTypeId: 101,
          boundingBox: { xmin: 0.1, ymin: 0.1, xmax: 0.5, ymax: 0.5 },
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects if bounding box coordinates are degenerate', async () => {
      submissionRepo.findOne.mockResolvedValue({
        id: 'sub-1',
        surveyorId: 'user-1',
        status: SubmissionStatus.NO_SIGN_DETECTED,
        updatedAt: new Date(),
      });
      surveyorProfileRepo.findOne.mockResolvedValue({
        userId: 'user-1',
        reliabilityScore: 1.0,
      });

      await expect(
        service.submitManualAnnotation('user-1', 'sub-1', {
          mediaFileId: 'mf-1',
          signTypeId: 101,
          boundingBox: { xmin: 0.5, ymin: 0.5, xmax: 0.2, ymax: 0.2 },
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('successfully submits manual annotation, routes to Staff Moderation and updates submission', async () => {
      const sub = {
        id: 'sub-1',
        surveyorId: 'user-1',
        status: SubmissionStatus.NO_SIGN_DETECTED,
        hasManualAnnotation: false,
        manualAnnotationStatus: null,
        updatedAt: new Date(),
      };
      submissionRepo.findOne.mockResolvedValue(sub);
      surveyorProfileRepo.findOne.mockResolvedValue({
        userId: 'user-1',
        reliabilityScore: 0.95,
      });
      mediaFileRepo.findOne.mockResolvedValue({
        id: 'mf-1',
        fileUrl: 'https://s3.signmap.site/submissions/frame.jpg',
      });

      const res = await service.submitManualAnnotation('user-1', 'sub-1', {
        mediaFileId: 'mf-1',
        signTypeId: 102,
        boundingBox: { xmin: 0.2, ymin: 0.3, xmax: 0.6, ymax: 0.7 },
        notes: 'Partially obscured by leaves',
      });

      expect(res.status).toBe('SUBMITTED_FOR_STAFF_VERIFICATION');
      expect(res.candidateId).toBe('cand-1');
      expect(res.caseId).toBe('case-1');

      expect(candidateRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          predictedSignTypeId: 102,
          isManualAnnotation: true,
          manualAnnotationBy: 'user-1',
          status: CandidateStatus.ESCALATED_MODERATION,
          bountyCredits: 35,
        }),
      );

      expect(moderationCaseRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          caseType: ModerationType.MANUAL_SURVEY_ANNOTATION,
          targetEntityType: 'unverified_sign_candidates',
          targetEntityId: 'cand-1',
          status: ModerationStatus.PENDING,
        }),
      );

      expect(sub.hasManualAnnotation).toBe(true);
      expect(sub.manualAnnotationStatus).toBe('PENDING_STAFF');
      expect(submissionRepo.save).toHaveBeenCalledWith(sub);
    });

    it('submits multiple bounding boxes, crops each real image from source buffer, and uploads separate crops to storage', async () => {
      const sourcePng = await sharp({
        create: { width: 200, height: 100, channels: 3, background: { r: 220, g: 40, b: 40 } },
      })
        .jpeg()
        .toBuffer();

      const storageService = {
        getObjectBuffer: jest.fn().mockResolvedValue(sourcePng),
        putObject: jest.fn().mockResolvedValue(undefined),
        getPublicUrl: jest.fn((bucket: string, key: string) => `https://s3.signmap.site/${bucket}/${key}`),
      };

      let candSeq = 0;
      let caseSeq = 0;
      candidateRepo.create = jest.fn((dto: any) => ({ id: `cand-${++candSeq}`, ...dto }));
      moderationCaseRepo.create = jest.fn((dto: any) => ({ id: `case-${++caseSeq}`, ...dto }));

      const svcWithStorage = new SurveyService(
        {} as any,
        {} as any,
        submissionRepo,
        storageService as any,
        dataSource,
        {} as any,
        {} as any,
        undefined,
        undefined,
        surveyorProfileRepo,
        mediaFileRepo,
        candidateRepo,
        moderationCaseRepo,
        undefined,
        paramService,
      );

      const sub = {
        id: 'sub-multi',
        surveyorId: 'user-1',
        status: SubmissionStatus.NO_SIGN_DETECTED,
        hasManualAnnotation: false,
        manualAnnotationStatus: null,
        updatedAt: new Date(),
      };
      submissionRepo.findOne.mockResolvedValue(sub);
      surveyorProfileRepo.findOne.mockResolvedValue({ userId: 'user-1', reliabilityScore: 0.95 });
      mediaFileRepo.findOne.mockResolvedValue({
        id: 'mf-1',
        fileUrl: 'https://s3.signmap.site/stm-sign-crops/uploads/frame.jpg',
      });

      const res = await svcWithStorage.submitManualAnnotation('user-1', 'sub-multi', {
        mediaFileId: 'mf-1',
        annotations: [
          { signTypeId: 102, boundingBox: { xmin: 0.2, ymin: 0.1, xmax: 0.7, ymax: 0.6 }, notes: 'Left sign' },
          { signTypeId: 205, boundingBox: { xmin: 0.5, ymin: 0.2, xmax: 0.9, ymax: 0.8 }, notes: 'Right sign' },
        ],
      });

      expect(res.count).toBe(2);
      expect(res.items).toHaveLength(2);
      expect(res.candidateId).toBe('cand-1');
      expect(res.caseId).toBe('case-1');

      // Source image fetched once, two cropped JPEGs uploaded
      expect(storageService.getObjectBuffer).toHaveBeenCalledTimes(1);
      expect(storageService.getObjectBuffer).toHaveBeenCalledWith({
        bucket: 'stm-sign-crops',
        objectName: 'uploads/frame.jpg',
      });
      expect(storageService.putObject).toHaveBeenCalledTimes(2);

      // Verify actual cropped pixel dimensions for box 1 (0.2..0.7 of 200 = 100w, 0.1..0.6 of 100 = 50h)
      const firstCropBuf: Buffer = storageService.putObject.mock.calls[0][2];
      const firstMeta = await sharp(firstCropBuf).metadata();
      expect(firstMeta.width).toBe(100);
      expect(firstMeta.height).toBe(50);

      // Verify actual cropped pixel dimensions for box 2 (0.5..0.9 of 200 = 80w, 0.2..0.8 of 100 = 60h)
      const secondCropBuf: Buffer = storageService.putObject.mock.calls[1][2];
      const secondMeta = await sharp(secondCropBuf).metadata();
      expect(secondMeta.width).toBe(80);
      expect(secondMeta.height).toBe(60);

      // Each candidate uses its real uploaded crop URL (no #box= fragment) while keeping full bestFrameUrl
      expect(res.items[0].signCropUrl).toMatch(/^https:\/\/s3\.signmap\.site\/stm-sign-crops\/manual-crops\/sub-multi\/.+\.jpg$/);
      expect(res.items[1].signCropUrl).toMatch(/^https:\/\/s3\.signmap\.site\/stm-sign-crops\/manual-crops\/sub-multi\/.+\.jpg$/);
      expect(res.items[0].signCropUrl).not.toContain('#box=');
      expect(res.items[0].signCropUrl).not.toBe(res.items[1].signCropUrl);

      expect(candidateRepo.create).toHaveBeenCalledTimes(2);
      expect(moderationCaseRepo.create).toHaveBeenCalledTimes(2);
      expect(candidateRepo.create).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          predictedSignTypeId: 102,
          bestFrameUrl: 'https://s3.signmap.site/stm-sign-crops/uploads/frame.jpg',
          signCropUrl: res.items[0].signCropUrl,
          manualAnnotationNotes: 'Left sign',
        }),
      );
      expect(candidateRepo.create).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          predictedSignTypeId: 205,
          bestFrameUrl: 'https://s3.signmap.site/stm-sign-crops/uploads/frame.jpg',
          signCropUrl: res.items[1].signCropUrl,
          manualAnnotationNotes: 'Right sign',
        }),
      );
    });
  });

  describe('ModerationService.resolveManualAnnotationCase', () => {
    let service: ModerationService;
    let casesRepo: any;
    let actionsRepo: any;
    let candRepo: any;
    let surveyorProfileRepo: any;
    let surveyorReputationRepo: any;
    let walletService: any;
    let notificationsService: any;
    let paramService: any;
    let dataSource: any;

    beforeEach(() => {
      casesRepo = {
        findOne: jest.fn(),
        save: jest.fn(async (c: any) => c),
      };
      actionsRepo = {
        create: jest.fn((dto: any) => ({ id: 'act-1', ...dto })),
        save: jest.fn(async (a: any) => a),
      };
      candRepo = {
        findOne: jest.fn(),
        save: jest.fn(async (c: any) => c),
      };
      surveyorProfileRepo = {
        findOne: jest.fn(),
        save: jest.fn(async (p: any) => p),
      };
      surveyorReputationRepo = {
        create: jest.fn((dto: any) => ({ id: 'rep-1', ...dto })),
        save: jest.fn(async (r: any) => r),
      };
      walletService = {
        creditUser: jest.fn().mockResolvedValue({ walletId: 'w-1', newBalance: 135 }),
        deductUser: jest.fn().mockResolvedValue({ walletId: 'w-1', newBalance: 80 }),
        getWallet: jest.fn().mockResolvedValue({ wallet: { balance: 100 } }),
      };
      notificationsService = {
        create: jest.fn().mockResolvedValue(true),
      };
      paramService = {
        getNumber: jest.fn((key: string, def: number) => {
          if (key === 'survey.manual_annotation_reward_credits') return Promise.resolve(35);
          if (key === 'survey.manual_annotation_penalty_credits') return Promise.resolve(20);
          if (key === 'survey.manual_annotation_reward_reputation_boost') return Promise.resolve(0.05);
          if (key === 'survey.manual_annotation_penalty_reputation_drop') return Promise.resolve(0.15);
          if (key === 'survey.manual_annotation_consecutive_error_limit') return Promise.resolve(3);
          return Promise.resolve(def);
        }),
      };
      dataSource = {
        query: jest.fn().mockResolvedValue([]),
      };

      service = new ModerationService(
        casesRepo,
        actionsRepo,
        {} as any,
        {} as any,
        {} as any,
        candRepo,
        dataSource,
        notificationsService,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        walletService,
        paramService,
        surveyorProfileRepo,
        surveyorReputationRepo,
      );
    });

    it('approves manual annotation: promotes candidate to bounty board quest without immediately crediting surveyor or publishing verified sign', async () => {
      const modCase = {
        id: 'case-100',
        caseType: ModerationType.MANUAL_SURVEY_ANNOTATION,
        targetEntityType: 'unverified_sign_candidates',
        targetEntityId: 'cand-100',
        status: ModerationStatus.PENDING,
      };
      casesRepo.findOne.mockResolvedValue(modCase);

      const candidate: any = {
        id: 'cand-100',
        submissionId: 'sub-100',
        predictedSignTypeId: 102,
        isManualAnnotation: true,
        manualAnnotationBy: 'user-surveyor',
        status: CandidateStatus.ESCALATED_MODERATION,
      };
      candRepo.findOne.mockResolvedValue(candidate);

      const profile = {
        userId: 'user-surveyor',
        reliabilityScore: 0.90,
        approvedManualAnnotations: 2,
        totalManualAnnotations: 3,
        consecutiveAnnotationErrors: 1,
      };
      surveyorProfileRepo.findOne.mockResolvedValue(profile);

      const resolved = await service.resolveManualAnnotationCase('staff-1', 'case-100', {
        resolutionNote: 'Valid sign — sending to bounty board',
        actionType: 'APPROVE',
      });

      expect(resolved.status).toBe(ModerationStatus.RESOLVED);

      // Surveyor rewards, reliability boost, and verified sign publishing are deferred until consensus
      expect(walletService.creditUser).not.toHaveBeenCalled();
      expect(surveyorProfileRepo.save).not.toHaveBeenCalled();
      expect(surveyorReputationRepo.save).not.toHaveBeenCalled();
      expect(profile.reliabilityScore).toBe(0.90);
      expect(profile.approvedManualAnnotations).toBe(2);

      // Candidate becomes a promoted bounty board quest
      expect(candidate.status).toBe(CandidateStatus.PENDING_REVIEW);
      expect(candidate.isPromoted).toBe(true);
      expect(candidate.votesCount).toBe(0);
      expect(candRepo.save).toHaveBeenCalledWith(candidate);

      // Active learning logged & submission marked PENDING_CONSENSUS, NOT published to verified_traffic_signs
      const sqlCalls = dataSource.query.mock.calls.map((c: any[]) => String(c[0]));
      expect(sqlCalls.some((q: string) => q.includes('INSERT INTO active_learning_selections'))).toBe(true);
      expect(sqlCalls.some((q: string) => q.includes("manual_annotation_status = 'PENDING_CONSENSUS'"))).toBe(true);
      expect(sqlCalls.some((q: string) => q.includes('INSERT INTO verified_traffic_signs'))).toBe(false);

      expect(notificationsService.create).toHaveBeenCalledWith(
        'user-surveyor',
        'MANUAL_ANNOTATION_APPROVED',
        expect.any(String),
        expect.any(String),
        'candidate',
        'cand-100',
      );
    });

    it('rejects manual annotation: debits penalty credits -20, deducts reliability -0.15, increments error count, and suspends when threshold reached', async () => {
      const modCase = {
        id: 'case-200',
        caseType: ModerationType.MANUAL_SURVEY_ANNOTATION,
        targetEntityType: 'unverified_sign_candidates',
        targetEntityId: 'cand-200',
        status: ModerationStatus.PENDING,
      };
      casesRepo.findOne.mockResolvedValue(modCase);

      const candidate = {
        id: 'cand-200',
        submissionId: 'sub-200',
        predictedSignTypeId: 102,
        manualAnnotationBy: 'user-surveyor',
        status: CandidateStatus.ESCALATED_MODERATION,
      };
      candRepo.findOne.mockResolvedValue(candidate);

      const profile = {
        userId: 'user-surveyor',
        reliabilityScore: 0.80,
        rejectedManualAnnotations: 2,
        totalManualAnnotations: 5,
        consecutiveAnnotationErrors: 2, // reaching 3 will trigger lockout
        isAnnotationSuspended: false,
      };
      surveyorProfileRepo.findOne.mockResolvedValue(profile);

      const resolved = await service.resolveManualAnnotationCase('staff-1', 'case-200', {
        resolutionNote: 'No traffic sign here, empty tree branch',
        actionType: 'REJECT',
      });

      expect(resolved.status).toBe(ModerationStatus.RESOLVED);
      expect(walletService.deductUser).toHaveBeenCalledWith(
        'user-surveyor',
        20,
        TransactionType.MANUAL_ADJUSTMENT,
        'unverified_sign_candidates',
        'cand-200',
        expect.stringContaining('Penalty for rejected manual sign annotation'),
        expect.any(Object),
      );

      // Reliability: 0.80 - 0.15 = 0.65
      expect(profile.reliabilityScore).toBe(0.65);
      expect(profile.rejectedManualAnnotations).toBe(3);
      expect(profile.consecutiveAnnotationErrors).toBe(3);
      expect(profile.isAnnotationSuspended).toBe(true);
      expect(surveyorProfileRepo.save).toHaveBeenCalledWith(profile);

      expect(surveyorReputationRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          surveyorId: 'user-surveyor',
          previousScore: 0.8,
          newScore: 0.65,
          delta: -0.15,
          changeReason: 'MANUAL_ANNOTATION_REJECTED',
        }),
      );

      expect(candidate.status).toBe(CandidateStatus.REJECTED);
      expect(candRepo.save).toHaveBeenCalledWith(candidate);
      expect(notificationsService.create).toHaveBeenCalledWith(
        'user-surveyor',
        'MANUAL_ANNOTATION_REJECTED',
        expect.any(String),
        expect.any(String),
        'candidate',
        'cand-200',
      );
    });
  });

  describe('ConsensusService manual annotation settlement', () => {
    it('credits bonus +35, boosts reliability +0.05 & stats, publishes verified sign, and marks submission APPROVED when manual annotation reaches consensus', async () => {
      const configRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 1,
          approvalThreshold: 0.5,
          rejectionThreshold: -0.5,
          minVotesRequired: 1,
          isActive: true,
        }),
      };
      const logRepo = {
        create: jest.fn((d: any) => ({ id: 'log-1', ...d })),
        save: jest.fn(async (d: any) => d),
      };
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-300',
          submissionId: 'sub-300',
          predictedSignTypeId: 102,
          signCropUrl: 'https://s3.signmap.site/submissions/frame.jpg#box=0.1,0.1,0.5,0.5',
          status: CandidateStatus.PENDING_REVIEW,
          reviewRound: 1,
          isManualAnnotation: true,
          manualAnnotationBy: 'user-surveyor',
        }),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      const reviewRepo = {
        find: jest.fn().mockResolvedValue([
          { id: 'rev-1', candidateId: 'cand-300', reviewerId: 'reviewer-1', vote: 1, suggestedSignTypeId: 102 },
        ]),
      };
      const dataSource = {
        query: jest.fn(async (sql: string) => {
          if (sql.includes('FROM candidate_geo_estimations')) {
            return [{ sign_wkt: 'POINT(106.7009 10.7769)', vehicle_wkt: null, traffic_direction: 90, cardinal_direction: 'E' }];
          }
          if (sql.includes('SELECT id FROM verified_traffic_signs')) {
            return [{ id: 'vsign-300' }];
          }
          return [];
        }),
      };
      const walletService = {
        creditUser: jest.fn().mockResolvedValue({ walletId: 'w-1', newBalance: 135 }),
        resolveRewardAmount: jest.fn().mockResolvedValue(5),
      };
      const notificationsService = {
        create: jest.fn().mockResolvedValue(true),
      };
      const profile = {
        userId: 'user-surveyor',
        reliabilityScore: 0.90,
        totalVerifiedSigns: 4,
        approvedManualAnnotations: 2,
        totalManualAnnotations: 3,
        totalCreditsEarned: 100,
        consecutiveAnnotationErrors: 1,
      };
      const surveyorProfileRepo = {
        findOne: jest.fn().mockResolvedValue(profile),
        create: jest.fn((d: any) => d),
        save: jest.fn(async (p: any) => p),
      };
      const surveyorReputationRepo = {
        create: jest.fn((d: any) => ({ id: 'rep-300', ...d })),
        save: jest.fn(async (r: any) => r),
      };
      const paramService = {
        getBoolean: jest.fn((_key: string, def: boolean) => Promise.resolve(def)),
        getNumber: jest.fn((key: string, def: number) => {
          if (key === 'survey.manual_annotation_reward_credits') return Promise.resolve(35);
          if (key === 'survey.manual_annotation_reward_reputation_boost') return Promise.resolve(0.05);
          return Promise.resolve(def);
        }),
      };

      const consensusService = new ConsensusService(
        configRepo as any,
        logRepo as any,
        candidateRepo as any,
        reviewRepo as any,
        dataSource as any,
        walletService as any,
        notificationsService as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        surveyorProfileRepo as any,
        undefined,
        undefined,
        undefined,
        paramService as any,
        undefined,
        undefined,
        surveyorReputationRepo as any,
      );

      const log = await consensusService.evaluate('cand-300');

      expect(log?.finalOutcome).toBe(ConsensusOutcome.APPROVED);
      expect(candidateRepo.update).toHaveBeenCalledWith('cand-300', { status: CandidateStatus.VERIFIED });

      // Verified sign published to map & submission marked APPROVED
      const sqlCalls = dataSource.query.mock.calls.map((c: any[]) => String(c[0]));
      expect(sqlCalls.some((q: string) => q.includes('INSERT INTO verified_traffic_signs'))).toBe(true);
      expect(sqlCalls.some((q: string) => q.includes("manual_annotation_status = 'APPROVED'"))).toBe(true);

      // Surveyor receives bonus credits
      expect(walletService.creditUser).toHaveBeenCalledWith(
        'user-surveyor',
        35,
        TransactionType.SURVEY_REWARD,
        'unverified_sign_candidates',
        'cand-300',
        expect.stringContaining('consensus-verified manual sign annotation'),
        expect.objectContaining({ idempotencyKey: 'manual_ann_reward:cand-300' }),
      );

      // Surveyor reliability & stats increased
      expect(profile.reliabilityScore).toBe(0.95);
      expect(profile.totalVerifiedSigns).toBe(5);
      expect(profile.approvedManualAnnotations).toBe(3);
      expect(profile.totalManualAnnotations).toBe(4);
      expect(profile.totalCreditsEarned).toBe(135);
      expect(profile.consecutiveAnnotationErrors).toBe(0);
      expect(surveyorProfileRepo.save).toHaveBeenCalledWith(profile);

      expect(surveyorReputationRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          surveyorId: 'user-surveyor',
          previousScore: 0.9,
          newScore: 0.95,
          delta: 0.05,
          changeReason: 'MANUAL_ANNOTATION_APPROVED',
        }),
      );

      expect(notificationsService.create).toHaveBeenCalledWith(
        'user-surveyor',
        'MANUAL_ANNOTATION_APPROVED',
        expect.any(String),
        expect.stringContaining('+35 credits'),
        'candidate',
        'cand-300',
      );
    });
  });
});
