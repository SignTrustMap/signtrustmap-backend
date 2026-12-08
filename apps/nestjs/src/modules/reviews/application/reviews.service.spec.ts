import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { TrafficSignType } from '../../catalog/traffic-sign-type.entity';
import { ConsensusService } from '../../consensus/application/consensus.service';
import {
  CandidateStatus,
  UnverifiedSignCandidate,
} from '../../survey/infrastructure/persistence/unverified-sign-candidate.entity';
import { CandidateReview } from '../infrastructure/persistence/candidate-review.entity';
import { QuestClaimStatus, QuestTargetType } from '../infrastructure/persistence/reviewer-quest-claim.entity';
import { ReviewsService } from './reviews.service';

describe('ReviewsService queue', () => {
  it('excludes candidates already reviewed by the current reviewer and candidates uploaded by reviewer', async () => {
    const query = {
      addOrderBy: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[{ id: 'candidate-1' }], 1]),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
    } as unknown as SelectQueryBuilder<UnverifiedSignCandidate>;
    const candidates = {
      createQueryBuilder: jest.fn().mockReturnValue(query),
    } as unknown as Repository<UnverifiedSignCandidate>;
    const service = new ReviewsService(
      candidates,
      {} as Repository<CandidateReview>,
      {} as Repository<TrafficSignType>,
      {} as ConsensusService,
    );

    await expect(service.queue('reviewer-1', 1, 20)).resolves.toMatchObject({
      items: [{ id: 'candidate-1' }],
      total: 1,
    });
    expect(query.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('submission.surveyor_id'),
      { reviewerId: 'reviewer-1' },
    );
    expect(query.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('review.reviewer_id = :reviewerId'),
      { reviewerId: 'reviewer-1' },
    );
    expect(query.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('moderation_action.performed_by = :reviewerId'),
      { reviewerId: 'reviewer-1' },
    );
    expect(query.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('reviewer_skipped_candidates'),
      { reviewerId: 'reviewer-1' },
    );
    expect(query.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('reviewer_quest_claims'),
      { reviewerId: 'reviewer-1' },
    );
    expect(query.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('rqc.reviewer_id = :reviewerId'),
      { reviewerId: 'reviewer-1' },
    );
    expect(query.andWhere).toHaveBeenCalledWith(
      expect.not.stringContaining('NOT EXISTS (\n            SELECT 1 FROM reviewer_quest_claims'),
      { reviewerId: 'reviewer-1' },
    );
  });

  it('prioritizes candidates claimed by the current reviewer at the top of queue()', async () => {
    const query = {
      addOrderBy: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[{ id: 'claimed-cand-1' }], 1]),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
    } as unknown as SelectQueryBuilder<UnverifiedSignCandidate>;
    const candidates = {
      createQueryBuilder: jest.fn().mockReturnValue(query),
    } as unknown as Repository<UnverifiedSignCandidate>;
    const service = new ReviewsService(
      candidates,
      {} as Repository<CandidateReview>,
      {} as Repository<TrafficSignType>,
      {} as ConsensusService,
    );

    await service.queue('reviewer-1', 1, 20);

    expect((query as any).addSelect).toHaveBeenCalledWith(
      expect.stringContaining('my_claim.reviewer_id = :reviewerId'),
      'is_claimed_by_me',
    );
    expect(query.orderBy).toHaveBeenCalledWith('is_claimed_by_me', 'DESC');
    expect(query.addOrderBy).toHaveBeenCalledWith('candidate.activeLearningPriority', 'DESC');
    expect(query.addOrderBy).toHaveBeenCalledWith('candidate.createdAt', 'ASC');
  });

  it('skipCandidate records the skip in database', async () => {
    const rawQuery = jest.fn().mockResolvedValue([]);
    const candidates = {
      findOne: jest.fn().mockResolvedValue({ id: 'candidate-99' }),
      manager: { query: rawQuery },
    } as unknown as Repository<UnverifiedSignCandidate>;
    const service = new ReviewsService(
      candidates,
      {} as Repository<CandidateReview>,
      {} as Repository<TrafficSignType>,
      {} as ConsensusService,
    );

    const result = await service.skipCandidate('reviewer-1', 'candidate-99');
    expect(result).toEqual({ skipped: true, candidateId: 'candidate-99', reviewerId: 'reviewer-1' });
    expect(rawQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO reviewer_skipped_candidates'),
      ['reviewer-1', 'candidate-99'],
    );
  });
});

describe('ReviewsService sign remedies', () => {
  it('maps AI top five predictions to catalog sign types', async () => {
    const candidateRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 'candidate-1', signCropUrl: 'https://s3.example/crop.jpg' }),
      save: jest.fn().mockImplementation(async (candidate) => candidate),
    } as any;
    const signTypeRepo = {
      find: jest.fn().mockResolvedValue([
        { id: 7, signCode: 'W.227', slug: 'ROAD_WORKS', nameVi: 'Công trường', nameEn: 'Road works', isActive: true },
      ]),
    } as any;
    const aiInferenceService = {
      classifyEarly: jest.fn().mockResolvedValue({
        top5: [
          { classId: 7, standardCode: 'W.227', nameVi: 'Công trường', confidence: 0.82 },
        ],
      }),
    } as any;
    const service = new ReviewsService(
      candidateRepo,
      {} as any,
      signTypeRepo,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      aiInferenceService,
    );

    await expect(service.getSignRemedies('candidate-1')).resolves.toEqual({
      candidateId: 'candidate-1',
      items: [{
        rank: 1,
        signTypeId: 7,
        classId: 7,
        standardCode: 'W.227',
        slug: 'ROAD_WORKS',
        nameVi: 'Công trường',
        nameEn: 'Road works',
        confidence: 0.82,
        reason: 'AI top-5 classification match',
      }],
    });
    expect(aiInferenceService.classifyEarly).toHaveBeenCalledWith({ mediaUrl: 'https://s3.example/crop.jpg' });
    expect(candidateRepo.save).toHaveBeenCalledWith(expect.objectContaining({
      possibleSigns: [expect.objectContaining({ signTypeId: 7, confidence: 0.82 })],
    }));
  });

  it('allows a reviewer to select one persisted AI suggestion', async () => {
    const candidate = {
      id: 'candidate-1',
      status: CandidateStatus.PENDING_REVIEW,
      possibleSigns: [{ signTypeId: 7, confidence: 0.82, reason: 'AI top-5 classification match' }],
    };
    const candidateRepo = {
      findOne: jest.fn().mockResolvedValue(candidate),
      save: jest.fn().mockImplementation(async (value) => value),
    } as any;
    const signTypeRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 7, isActive: true }),
    } as any;
    const service = new ReviewsService(candidateRepo, {} as any, signTypeRepo, {} as any);

    await expect(service.selectSignRemedy('reviewer-1', 'candidate-1', { signTypeId: 7 }))
      .resolves.toMatchObject({ candidateId: 'candidate-1', selectedSignTypeId: 7, selectedBy: 'reviewer-1' });
    expect(candidateRepo.save).toHaveBeenCalledWith(expect.objectContaining({ selectedSignTypeId: 7, selectedBy: 'reviewer-1' }));
  });

  it('rejects selection outside the persisted AI suggestions', async () => {
    const candidateRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 'candidate-1', status: CandidateStatus.PENDING_REVIEW, possibleSigns: [{ signTypeId: 7 }] }),
    } as any;
    const signTypeRepo = { findOne: jest.fn().mockResolvedValue({ id: 8, isActive: true }) } as any;
    const service = new ReviewsService(candidateRepo, {} as any, signTypeRepo, {} as any);

    await expect(service.selectSignRemedy('reviewer-1', 'candidate-1', { signTypeId: 8 }))
      .rejects.toThrow('must be one of the persisted AI suggestions');
  });
});

describe('ReviewsService vote', () => {
  it('throws ForbiddenException when reviewer is the surveyor who uploaded the submission', async () => {
    const candidates = {
      findOne: jest.fn().mockResolvedValue({
        id: 'cand-1',
        status: CandidateStatus.PENDING_REVIEW,
        submission: { surveyorId: 'reviewer-1' },
      }),
    } as unknown as Repository<UnverifiedSignCandidate>;
    const reviews = {
      findOne: jest.fn().mockResolvedValue(null),
    } as unknown as Repository<CandidateReview>;
    const service = new ReviewsService(
      candidates,
      reviews,
      {} as Repository<TrafficSignType>,
      {} as ConsensusService,
    );

    await expect(
      service.vote('reviewer-1', 'cand-1', { vote: 1 }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('allows voting when reviewer is not the surveyor who uploaded the submission', async () => {
    const candidate = {
      id: 'cand-1',
      status: CandidateStatus.PENDING_REVIEW,
      submission: { surveyorId: 'other-surveyor' },
    };
    const candidates = {
      findOne: jest.fn().mockResolvedValue(candidate),
    } as unknown as Repository<UnverifiedSignCandidate>;
    const createdReview = { id: 'rev-1', vote: 1 };
    const reviews = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockReturnValue(createdReview),
      save: jest.fn().mockResolvedValue(createdReview),
    } as unknown as Repository<CandidateReview>;
    const consensus = {
      evaluate: jest.fn().mockResolvedValue({ id: 'log-1' }),
    } as unknown as ConsensusService;
    const service = new ReviewsService(
      candidates,
      reviews,
      {} as Repository<TrafficSignType>,
      consensus,
    );

    const result = await service.vote('reviewer-1', 'cand-1', { vote: 1 });
    expect(result).toEqual({
      review: createdReview,
      consensusLog: { id: 'log-1' },
    });
    expect(reviews.create).toHaveBeenCalledWith(
      expect.objectContaining({
        candidateId: 'cand-1',
        reviewerId: 'reviewer-1',
        vote: 1,
      }),
    );
  });

  it('throws ForbiddenException when reviewer is suspended', async () => {
    const rawQuery = jest.fn().mockResolvedValue([
      {
        user_id: 'suspended-user',
        is_review_suspended: true,
        suspended_until: new Date(Date.now() + 86400000), // tomorrow
        suspension_reason: 'BELOW_MIN_RELIABILITY',
      },
    ]);
    const candidate = {
      id: 'cand-1',
      status: CandidateStatus.PENDING_REVIEW,
      submission: { surveyorId: 'other-surveyor' },
    };
    const candidates = {
      findOne: jest.fn().mockResolvedValue(candidate),
      manager: { query: rawQuery },
    } as unknown as Repository<UnverifiedSignCandidate>;

    const service = new ReviewsService(
      candidates,
      {} as any,
      {} as any,
      {} as any,
    );

    await expect(
      service.vote('suspended-user', 'cand-1', { vote: 1 }),
    ).rejects.toThrow('REVIEW_PRIVILEGES_SUSPENDED: BELOW_MIN_RELIABILITY');
  });

  it('automatically lifts suspension when cooldown period has expired', async () => {
    const rawQuery = jest.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT * FROM reviewer_profiles')) {
        return [
          {
            user_id: 'cooldown-user',
            is_review_suspended: true,
            suspended_until: new Date(Date.now() - 86400000), // yesterday
            suspension_reason: 'CONSECUTIVE_ERRORS',
          },
        ];
      }
      return [];
    });
    const candidate = {
      id: 'cand-1',
      status: CandidateStatus.PENDING_REVIEW,
      submission: { surveyorId: 'other-surveyor' },
    };
    const candidates = {
      findOne: jest.fn().mockResolvedValue(candidate),
      manager: { query: rawQuery },
    } as unknown as Repository<UnverifiedSignCandidate>;
    const createdReview = { id: 'rev-1', vote: 1 };
    const reviews = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockReturnValue(createdReview),
      save: jest.fn().mockResolvedValue(createdReview),
    } as unknown as Repository<CandidateReview>;
    const consensus = {
      evaluate: jest.fn().mockResolvedValue(null),
    } as unknown as ConsensusService;

    const service = new ReviewsService(
      candidates,
      reviews,
      {} as any,
      consensus,
    );

    const result = await service.vote('cooldown-user', 'cand-1', { vote: 1 });
    expect(result.review).toEqual(createdReview);
    expect(rawQuery).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE reviewer_profiles'),
      ['cooldown-user'],
    );
  });
});

describe('ReviewsService getMyStats (Phase 4 Governance)', () => {
  it('returns Phase 4 reliability governance statistics', async () => {
    const rawQuery = jest.fn().mockResolvedValue([
      {
        user_id: 'rev-1',
        reliability_score: 92.5,
        total_correct_votes: 37,
        total_false_votes: 3,
        consecutive_errors: 0,
        is_provisional: false,
        is_review_suspended: false,
      },
    ]);
    const candidates = {
      manager: { query: rawQuery },
    } as unknown as Repository<UnverifiedSignCandidate>;
    const reviews = {
      count: jest.fn().mockResolvedValue(40),
      find: jest.fn().mockResolvedValue([]),
    } as unknown as Repository<CandidateReview>;

    const service = new ReviewsService(
      candidates,
      reviews,
      {} as any,
      {} as any,
    );

    const stats = await service.getMyStats('rev-1');
    expect(stats.reliabilityScore).toBe(92.5);
    expect(stats.totalCorrect).toBe(37);
    expect(stats.totalFalse).toBe(3);
    expect(stats.isProvisional).toBe(false);
    expect(stats.isSuspended).toBe(false);
    expect(stats.consecutiveErrors).toBe(0);
    expect(stats.accuracyRate).toBe(0.925);
  });

  it('reads camelCase TypeORM ReviewerProfile fields for accuracyRate, currentStreak, and suspension metadata', async () => {
    const suspendedUntil = new Date('2026-12-01T00:00:00.000Z');
    const reviewerProfileRepo = {
      findOne: jest.fn().mockResolvedValue({
        userId: 'rev-camel',
        reliabilityScore: 96.25,
        totalCorrectVotes: 15,
        totalFalseVotes: 1,
        consecutiveErrors: 0,
        isProvisional: false,
        isReviewSuspended: false,
        suspendedUntil,
        suspensionReason: 'MANUAL_CHECK',
        accuracyRate: 0.9375,
        currentStreak: 7,
      }),
    } as any;
    const candidates = {} as unknown as Repository<UnverifiedSignCandidate>;
    const reviews = {
      count: jest.fn().mockResolvedValue(16),
      find: jest.fn().mockResolvedValue([]),
    } as unknown as Repository<CandidateReview>;

    const service = new ReviewsService(
      candidates,
      reviews,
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
      reviewerProfileRepo,
    );

    const stats = await service.getMyStats('rev-camel');
    expect(stats.reliabilityScore).toBe(96.25);
    expect(stats.accuracyRate).toBe(0.9375);
    expect(stats.currentStreak).toBe(7);
    expect(stats.suspendedUntil).toEqual(suspendedUntil);
    expect(stats.suspensionReason).toBe('MANUAL_CHECK');
  });

  it('falls back to totalCorrect / totalVotes when stored accuracyRate is 0 on ReviewerProfile', async () => {
    const reviewerProfileRepo = {
      findOne: jest.fn().mockResolvedValue({
        userId: 'rev-fallback',
        reliabilityScore: 100,
        totalCorrectVotes: 10,
        totalFalseVotes: 0,
        consecutiveErrors: 0,
        isProvisional: false,
        isReviewSuspended: false,
        accuracyRate: 0,
        currentStreak: 10,
      }),
    } as any;
    const reviews = {
      count: jest.fn().mockResolvedValue(10),
      find: jest.fn().mockResolvedValue([]),
    } as unknown as Repository<CandidateReview>;

    const service = new ReviewsService(
      {} as any,
      reviews,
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
      reviewerProfileRepo,
    );

    const stats = await service.getMyStats('rev-fallback');
    expect(stats.accuracyRate).toBe(1);
    expect(stats.currentStreak).toBe(10);
  });
});

describe('ReviewsService undoVote', () => {
  it('throws NotFoundException if no vote exists', async () => {
    const reviews = {
      findOne: jest.fn().mockResolvedValue(null),
    } as unknown as Repository<CandidateReview>;
    const service = new ReviewsService({} as any, reviews, {} as any, {} as any);
    await expect(service.undoVote('rev-1', 'c-1')).rejects.toThrow();
  });

  it('throws BadRequestException if candidate already finalized', async () => {
    const reviews = {
      findOne: jest.fn().mockResolvedValue({ id: 'r-1' }),
    } as unknown as Repository<CandidateReview>;
    const candidates = {
      findOne: jest.fn().mockResolvedValue({ id: 'c-1', status: CandidateStatus.VERIFIED }),
    } as unknown as Repository<UnverifiedSignCandidate>;
    const service = new ReviewsService(candidates, reviews, {} as any, {} as any);
    await expect(service.undoVote('rev-1', 'c-1')).rejects.toThrow();
  });

  it('deletes review when candidate is still in review', async () => {
    const reviews = {
      findOne: jest.fn().mockResolvedValue({ id: 'r-1' }),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    } as unknown as Repository<CandidateReview>;
    const candidates = {
      findOne: jest.fn().mockResolvedValue({ id: 'c-1', status: CandidateStatus.PENDING_REVIEW }),
    } as unknown as Repository<UnverifiedSignCandidate>;
    const service = new ReviewsService(candidates, reviews, {} as any, {} as any);
    const res = await service.undoVote('rev-1', 'c-1');
    expect(res).toEqual({ undone: true, candidateId: 'c-1', reviewerId: 'rev-1' });
    expect(reviews.delete).toHaveBeenCalledWith({ candidateId: 'c-1', reviewerId: 'rev-1' });
  });
});

describe('ReviewsService reportCandidate', () => {
  it('rejects empty reason or missing candidate', async () => {
    const service = new ReviewsService({ findOne: jest.fn().mockResolvedValue(null) } as any, {} as any, {} as any, {} as any);
    await expect(service.reportCandidate('rev-1', 'c-1', { reason: '' })).rejects.toThrow();
    await expect(service.reportCandidate('rev-1', 'c-1', { reason: 'suspicious' })).rejects.toThrow();
  });

  it('creates moderation case if not already reported', async () => {
    const rawQuery = jest.fn()
      .mockResolvedValueOnce([]) // not already reported
      .mockResolvedValueOnce([{ id: 'case-1' }]) // insert moderation case
      .mockResolvedValueOnce([]) // insert action
      .mockResolvedValueOnce([]); // insert flag
    const candidates = {
      findOne: jest.fn().mockResolvedValue({ id: 'c-1' }),
      manager: { query: rawQuery },
    } as unknown as Repository<UnverifiedSignCandidate>;
    const service = new ReviewsService(candidates, {} as any, {} as any, {} as any);
    const res = await service.reportCandidate('rev-1', 'c-1', { reason: 'Spam sign' });
    expect(res).toBeDefined();
    expect(rawQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO moderation_cases'),
      ['c-1'],
    );
  });
});

describe('ReviewsService', () => {

  describe('requestRecapture', () => {
    it('throws NotFoundException when candidate does not exist', async () => {
      const candidates = {
        findOne: jest.fn().mockResolvedValue(null),
      } as unknown as Repository<UnverifiedSignCandidate>;
      const service = new ReviewsService(candidates, {} as any, {} as any, {} as any);

      await expect(
        service.requestRecapture('rev-1', 'cand-404', { reason: 'BLURRY' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when candidate status is already VERIFIED, REJECTED, or RECAPTURE_REQUESTED', async () => {
      const candidates = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-1',
          status: CandidateStatus.VERIFIED,
        }),
      } as unknown as Repository<UnverifiedSignCandidate>;
      const service = new ReviewsService(candidates, {} as any, {} as any, {} as any);

      await expect(
        service.requestRecapture('rev-1', 'cand-1', { reason: 'BLURRY' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws ForbiddenException when reviewer is the surveyor and allowSelfReview is false', async () => {
      const candidates = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-1',
          status: CandidateStatus.PENDING_REVIEW,
          submission: { surveyorId: 'rev-1' },
        }),
      } as unknown as Repository<UnverifiedSignCandidate>;
      const service = new ReviewsService(candidates, {} as any, {} as any, {} as any);

      await expect(
        service.requestRecapture('rev-1', 'cand-1', { reason: 'BLURRY' }, false),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects a missing or ambiguous Missing Type Report association', async () => {
      const candidates = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-1', status: CandidateStatus.MISSING_TYPE_HOLD,
          submission: { surveyorId: 'surv-1' },
        }),
        manager: { query: jest.fn()
          .mockResolvedValueOnce([{ status: CandidateStatus.MISSING_TYPE_HOLD }])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ id: 'r1' }, { id: 'r2' }]) },
      } as any;
      const service = new ReviewsService(candidates, {} as any, {} as any, {} as any);
      await expect(service.requestRecapture('rev-1', 'cand-1', { reason: 'BLURRY' }))
        .rejects.toThrow('expected exactly one INCOMPLETE');
    });

    it('successfully creates recapture request, updates candidate status, and dispatches notification', async () => {
      const rawQuery = jest.fn()
        .mockResolvedValueOnce([{ status: CandidateStatus.PENDING_REVIEW }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'report-1', status: 'INCOMPLETE' }])
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce([{ id: 'req-1', missing_type_report_id: 'report-1' }])
        .mockResolvedValue([]);
      const candidates = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-1',
          status: CandidateStatus.PENDING_REVIEW,
          submission: { surveyorId: 'surv-1' },
          predictedSignType: { nameVi: 'Biển báo nguy hiểm' },
        }),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        manager: { query: rawQuery },
      } as unknown as Repository<UnverifiedSignCandidate>;

      const recaptureRepo = {
        create: jest.fn((dto) => dto),
        save: jest.fn(async (dto) => ({ id: 'req-1', ...dto, createdAt: new Date() })),
      } as any;

      const notifications = {
        create: jest.fn().mockResolvedValue({ id: 'notif-1' }),
      } as any;

      const dailyTasks = {
        recordProgress: jest.fn().mockResolvedValue(undefined),
      } as any;

      const service = new ReviewsService(
        candidates,
        {} as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        dailyTasks,
        recaptureRepo,
        notifications,
      );

      const res = await service.requestRecapture(
        'rev-1',
        'cand-1',
        { reason: 'BLURRY', note: 'Too dark to verify sign' },
        false,
      );

      expect(res.success).toBe(true);
      expect(res.candidateId).toBe('cand-1');
      expect(res.status).toBe(CandidateStatus.RECAPTURE_REQUESTED);
      expect(res.surveyorId).toBe('surv-1');
      expect(res.notificationSent).toBe(true);

      expect(rawQuery).toHaveBeenCalledWith(
        expect.stringContaining('missing_type_report_id'),
        ['cand-1', 'rev-1', 'surv-1', 'report-1', 'BLURRY', 'Too dark to verify sign', null],
      );
      expect(notifications.create).toHaveBeenCalledWith(
        'surv-1',
        'IMAGE_RECAPTURE_REQUESTED',
        'Yêu cầu chụp lại ảnh biển báo',
        expect.stringContaining('Biển báo nguy hiểm quá mờ hoặc khó xác định (BLURRY: Too dark to verify sign)'),
        'candidate',
        'cand-1',
      );
      expect(dailyTasks.recordProgress).toHaveBeenCalledWith('rev-1', 'REVIEW', 1);
    });

    it('translates the active-request unique constraint into a domain conflict', async () => {
      const rawQuery = jest.fn()
        .mockResolvedValueOnce([{ status: CandidateStatus.PENDING_REVIEW }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'report-1', status: 'INCOMPLETE' }])
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockRejectedValueOnce({ code: '23505', detail: 'uq_candidate_recapture_requests_one_active' });
      const candidates = {
        findOne: jest.fn().mockResolvedValue({ id: 'cand-1', status: CandidateStatus.PENDING_REVIEW, submission: { surveyorId: 'surv-1' } }),
        manager: { query: rawQuery },
      } as any;
      const service = new ReviewsService(candidates, {} as any, {} as any, {} as any);
      await expect(service.requestRecapture('rev-1', 'cand-1', { reason: 'BLURRY' }))
        .rejects.toThrow('active recapture request already exists');
    });

    it('allows recapture request when allowSelfReview is true even if reviewer is surveyor', async () => {
      const candidates = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-1',
          status: CandidateStatus.PENDING_REVIEW,
          submission: { surveyorId: 'rev-admin' },
        }),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        manager: { query: jest.fn()
          .mockResolvedValueOnce([{ status: CandidateStatus.PENDING_REVIEW }])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ id: 'report-admin', status: 'INCOMPLETE' }])
          .mockResolvedValueOnce({ rowCount: 1 })
          .mockResolvedValueOnce([{ id: 'req-admin', missing_type_report_id: 'report-admin' }])
          .mockResolvedValue([]) },
      } as unknown as Repository<UnverifiedSignCandidate>;

      const recaptureRepo = {
        create: jest.fn((dto) => dto),
        save: jest.fn(async (dto) => ({ id: 'req-admin', ...dto })),
      } as any;

      const service = new ReviewsService(
        candidates,
        {} as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        recaptureRepo,
        undefined,
      );

      const res = await service.requestRecapture(
        'rev-admin',
        'cand-1',
        { reason: 'OBSCURED' },
        true,
      );

      expect(res.success).toBe(true);
      expect(candidates.manager.query).toHaveBeenCalledWith(
        expect.stringContaining("SET status = 'RECAPTURE_REQUESTED'"),
        ['cand-1'],
      );
    });

    it('forces recapture request assignment to demo@stm.dev when demo user exists in database', async () => {
      const rawQuery = jest.fn()
        .mockResolvedValueOnce([{ id: 'demo-user-id' }])
        .mockResolvedValueOnce([{ status: CandidateStatus.PENDING_REVIEW }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'report-1', status: 'INCOMPLETE' }])
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce([{ id: 'req-1', missing_type_report_id: 'report-1' }])
        .mockResolvedValue([]);
      const candidates = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-1',
          status: CandidateStatus.PENDING_REVIEW,
          submission: { surveyorId: 'different-surveyor' },
          predictedSignType: { nameVi: 'Biển báo nguy hiểm' },
        }),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        manager: { query: rawQuery },
      } as unknown as Repository<UnverifiedSignCandidate>;

      const recaptureRepo = {
        create: jest.fn((dto) => dto),
        save: jest.fn(async (dto) => ({ id: 'req-1', ...dto, createdAt: new Date() })),
      } as any;
      const notifications = { create: jest.fn().mockResolvedValue({ id: 'notif-1' }) } as any;

      const mockSwitchService = {
        isEnabled: jest.fn().mockResolvedValue(true),
        getMetadata: jest.fn().mockResolvedValue({ targetEmail: 'demo@stm.dev' }),
      } as any;

      const service = new ReviewsService(
        candidates,
        {} as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        recaptureRepo,
        notifications,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        mockSwitchService,
      );

      const res = await service.requestRecapture(
        'rev-1',
        'cand-1',
        { reason: 'BLURRY', note: 'Too dark to verify sign' },
        false,
      );

      expect(res.success).toBe(true);
      expect(res.surveyorId).toBe('demo-user-id');
      expect(notifications.create).toHaveBeenCalledWith(
        'demo-user-id',
        'IMAGE_RECAPTURE_REQUESTED',
        expect.any(String),
        expect.any(String),
        'candidate',
        'cand-1',
      );
    });

    it('replays an existing recapture request for the same idempotency key', async () => {
      const existing = {
        id: 'req-existing',
        candidate_id: 'cand-1',
        surveyor_id: 'surv-1',
        missing_type_report_id: 'report-1',
        completed_at: null,
      };
      const rawQuery = jest.fn().mockResolvedValue([existing]);
      const candidates = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-1',
          status: CandidateStatus.PENDING_REVIEW,
          submission: { surveyorId: 'surv-1' },
        }),
        manager: { query: rawQuery },
      } as any;
      const service = new ReviewsService(candidates, {} as any, {} as any, {} as any);

      const result = await service.requestRecapture(
        'rev-1',
        'cand-1',
        { reason: 'BLURRY', idempotencyKey: 'recapture-retry-1' },
      );

      expect(result).toMatchObject({
        success: true,
        candidateId: 'cand-1',
        missingTypeReportId: 'report-1',
      });
      expect(rawQuery).toHaveBeenCalledWith(
        expect.stringContaining('idempotency_key = $2'),
        ['rev-1', 'recapture-retry-1'],
      );
    });
  });

  describe('getRecapturesForCandidate and getMyRecaptures', () => {
    it('getRecapturesForCandidate queries recaptureRepo when provided', async () => {
      const recaptureRepo = {
        find: jest.fn().mockResolvedValue([{ id: 'req-1', reason: 'BLURRY' }]),
      } as any;
      const service = new ReviewsService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        recaptureRepo,
      );

      const res = await service.getRecapturesForCandidate('cand-1');
      expect(res[0]).toMatchObject({ id: 'req-1', reason: 'BLURRY' });
      expect(recaptureRepo.find).toHaveBeenCalledWith({
        where: { candidateId: 'cand-1' },
        order: { createdAt: 'DESC' },
      });
    });

    it('getMyRecaptures queries and returns paginated list of surveyor recaptures', async () => {
      const rawQuery = jest
        .fn()
        .mockResolvedValueOnce([{ cnt: 1 }])
        .mockResolvedValueOnce([
          {
            request_id: 'req-1',
            candidate_id: 'cand-1',
            reason: 'POOR_LIGHTING',
            note: 'Night photo',
            sign_crop_url: 'https://s3/crop.jpg',
            latitude: 10.7,
            longitude: 106.6,
          },
        ]);

      const candidates = {
        manager: { query: rawQuery },
      } as unknown as Repository<UnverifiedSignCandidate>;

      const service = new ReviewsService(candidates, {} as any, {} as any, {} as any);

      const res = await service.getMyRecaptures('surv-1', 1, 10);
      expect(res.total).toBe(1);
      expect(res.page).toBe(1);
      expect(res.pageSize).toBe(10);
      expect(res.totalPages).toBe(1);
      expect(res.items).toHaveLength(1);
      expect(res.items[0].reason).toBe('POOR_LIGHTING');
      expect(rawQuery).toHaveBeenCalledWith(
        expect.stringContaining('crr.surveyor_id = $1'),
        ['surv-1', null, null, 5000, false, 10, 0],
      );
    });

    it('lists nearby open recapture quests using the surveyor GPS', async () => {
      const rawQuery = jest.fn()
        .mockResolvedValueOnce([{ cnt: 1 }])
        .mockResolvedValueOnce([{ request_id: 'open-1', candidate_id: 'cand-1' }]);
      const service = new ReviewsService(
        { manager: { query: rawQuery } } as unknown as Repository<UnverifiedSignCandidate>,
        {} as any,
        {} as any,
        {} as any,
      );

      await service.getMyRecaptures('surv-1', 1, 10, 10.7, 106.6);

      expect(rawQuery).toHaveBeenCalledWith(
        expect.stringContaining('ST_DistanceSphere'),
        ['surv-1', 106.6, 10.7, 5000, false, 10, 0],
      );
      expect(rawQuery.mock.calls[1][0]).toContain('crr.surveyor_id IS NULL');
    });

    it('requires both valid coordinates before listing open quests', async () => {
      const rawQuery = jest.fn();
      const service = new ReviewsService(
        { manager: { query: rawQuery } } as unknown as Repository<UnverifiedSignCandidate>,
        {} as any,
        {} as any,
        {} as any,
      );

      await expect(service.getMyRecaptures('surv-1', 1, 10, 10.7)).rejects.toThrow(
        'latitude and longitude must be provided together',
      );
      await expect(service.getMyRecaptures('surv-1', 1, 10, 91, 106.6)).rejects.toThrow(
        'Invalid latitude/longitude',
      );
      expect(rawQuery).not.toHaveBeenCalled();
    });
  });

  describe('submitRecapture', () => {
    const image = (name: string): Express.Multer.File => ({
      fieldname: name,
      originalname: `${name}.jpg`,
      encoding: '7bit',
      mimetype: 'image/jpeg',
      size: 4,
      destination: '',
      filename: `${name}.jpg`,
      path: '',
      buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      stream: undefined as any,
    });

    function buildSubmitService(overrides: any = {}) {
      const txQuery = jest.fn()
        .mockResolvedValueOnce([{ status: CandidateStatus.RECAPTURE_REQUESTED, submission_id: 'submission-1', request_id: 'req-1', missing_type_report_id: 'report-1', report_status: 'INCOMPLETE' }])
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rowCount: 1 });
      const managerQuery = jest.fn()
        .mockResolvedValueOnce([
          { id: 'req-1', missing_type_report_id: 'report-1', completed_at: null, surveyor_id: 'surveyor-2' },
        ])
        .mockResolvedValue([{ distance_meters: 10 }]);
      const candidates = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-1',
          status: CandidateStatus.RECAPTURE_REQUESTED,
          submission: { surveyorId: 'original-surveyor' },
        }),
        manager: { query: managerQuery },
      } as any;
      const storage = {
        bucketForMediaType: jest.fn().mockReturnValue('stm-sign-crops'),
        putObject: jest.fn().mockResolvedValue(undefined),
        removeObjects: jest.fn().mockResolvedValue(undefined),
      } as any;
      const dataSource = {
        transaction: jest.fn(async (callback: any) => callback({ query: txQuery })),
      } as any;
      const service = new ReviewsService(candidates, {} as any, {} as any, {} as any, undefined, undefined, undefined, undefined, undefined, dataSource, storage);
      return { service, candidates, storage, dataSource, txQuery, managerQuery, ...overrides };
    }

    it('assigns recapture to a new surveyor and updates the report, evidence, and location', async () => {
      const { service, storage, txQuery } = buildSubmitService();
      const result = await service.submitRecapture('surveyor-2', 'cand-1', {
        latitude: 10.77,
        longitude: 106.7,
      }, {
        signCrop: [image('sign-crop')],
        bestFrame: [image('best-frame')],
      });
      expect(result.status).toBe(CandidateStatus.MISSING_TYPE_HOLD);
      expect(result.missingTypeReportId).toBe('report-1');
      expect(storage.putObject).toHaveBeenCalledTimes(2);
      expect(txQuery).toHaveBeenCalledWith(
        expect.stringContaining('SET sign_crop_url = $1, best_frame_url = $2'),
        [
          expect.stringContaining('recaptures/cand-1/req-1/sign-crop-'),
          expect.stringContaining('recaptures/cand-1/req-1/best-frame-'),
          'cand-1',
        ],
      );
      expect(txQuery).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE survey_submissions'),
        ['surveyor-2', 'submission-1'],
      );
      expect(txQuery).toHaveBeenCalledWith(
        expect.stringContaining('SET reporter_id = $1, status = \'PENDING\''),
        ['surveyor-2', 'report-1', 'cand-1'],
      );
      expect(txQuery).toHaveBeenCalledWith(
        expect.stringContaining('SET sign_location = ST_SetSRID(ST_MakePoint($1, $2), 4326)'),
        [106.7, 10.77, 'cand-1'],
      );
      expect(txQuery).toHaveBeenCalledWith(
        expect.stringContaining('completed_at = NOW()'),
        ['req-1', null, 'surveyor-2', false],
      );
    });

    it('lets a surveyor complete an open nearby quest and assigns it atomically', async () => {
      const { service, managerQuery, txQuery } = buildSubmitService();
      managerQuery.mockReset()
        .mockResolvedValueOnce([{
          id: 'req-1',
          missing_type_report_id: 'report-1',
          completed_at: null,
          surveyor_id: null,
        }])
        .mockResolvedValueOnce([{ distance_meters: 10 }]);

      const result = await service.submitRecapture('surveyor-3', 'cand-1', {
        latitude: 10.77,
        longitude: 106.7,
      }, {
        signCrop: [image('sign-crop')],
        bestFrame: [image('best-frame')],
      });

      expect(result.success).toBe(true);
      expect(txQuery).toHaveBeenCalledWith(
        expect.stringContaining('crr.surveyor_id IS NULL'),
        ['cand-1', 'req-1', 'surveyor-3', false],
      );
      expect(txQuery).toHaveBeenCalledWith(
        expect.stringContaining('SET surveyor_id = $3, completed_at = NOW()'),
        ['req-1', null, 'surveyor-3', false],
      );
    });

    it('rejects a surveyor who is not assigned to the recapture before storage', async () => {
      const { service, storage, managerQuery } = buildSubmitService();
      managerQuery.mockReset().mockResolvedValueOnce([]);
      await expect(service.submitRecapture('other-surveyor', 'cand-1', { latitude: 10.77, longitude: 106.7 }, {
        signCrop: [image('sign-crop')], bestFrame: [image('best-frame')],
      })).rejects.toThrow('does not have exactly one active recapture request assigned to or open for this surveyor');
      expect(storage.putObject).not.toHaveBeenCalled();
    });

    it('throws ForbiddenException when a surveyor tries to submit a recapture assigned to another surveyor', async () => {
      const { service, storage, managerQuery } = buildSubmitService();
      managerQuery
        .mockReset()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'req-1', surveyor_id: 'assigned-surveyor-uuid' }]);
      await expect(service.submitRecapture('unauthorized-surveyor', 'cand-1', { latitude: 10.77, longitude: 106.7 }, {
        signCrop: [image('sign-crop')], bestFrame: [image('best-frame')],
      })).rejects.toThrow('Bạn không được phân công thực hiện nhiệm vụ chụp lại này');
      expect(storage.putObject).not.toHaveBeenCalled();
    });

    it('rejects missing, duplicate, or invalid media safely', async () => {
      const { service, storage } = buildSubmitService();
      await expect(service.submitRecapture('surveyor-1', 'cand-1', { latitude: 10.77, longitude: 106.7 }, { signCrop: [image('sign-crop')] })).rejects.toThrow('Both signCrop');
      await expect(service.submitRecapture('surveyor-1', 'cand-1', { latitude: 10.77, longitude: 106.7 }, {
        signCrop: [{ ...image('sign-crop'), buffer: Buffer.from('not-image') }], bestFrame: [image('best-frame')],
      })).rejects.toThrow('does not match any accepted image signature');
      expect(storage.putObject).not.toHaveBeenCalled();
    });

    it('cleans newly uploaded objects when persistence fails', async () => {
      const { service, storage, dataSource } = buildSubmitService();
      dataSource.transaction.mockRejectedValueOnce(new Error('database unavailable'));
      await expect(service.submitRecapture('surveyor-1', 'cand-1', { latitude: 10.77, longitude: 106.7 }, {
        signCrop: [image('sign-crop')], bestFrame: [image('best-frame')],
      })).rejects.toThrow('database unavailable');
      expect(storage.removeObjects).toHaveBeenCalledWith(expect.arrayContaining([
        expect.objectContaining({ bucket: 'stm-sign-crops' }),
      ]));
    });

    it('cleans uploaded evidence when the storage provider fails mid-upload', async () => {
      const { service, storage } = buildSubmitService();
      storage.putObject.mockRejectedValueOnce(new Error('storage unavailable'));
      await expect(service.submitRecapture('surveyor-1', 'cand-1', { latitude: 10.77, longitude: 106.7 }, {
        signCrop: [image('sign-crop')], bestFrame: [image('best-frame')],
      })).rejects.toThrow('storage unavailable');
      expect(storage.removeObjects).toHaveBeenCalled();
    });

    it('rejects a recapture location beyond the 100m geofence before storage', async () => {
      const { service, storage, managerQuery } = buildSubmitService();
      managerQuery.mockReset();
      managerQuery
        .mockResolvedValueOnce([{ id: 'req-1', missing_type_report_id: 'report-1', completed_at: null }])
        .mockResolvedValueOnce([{ distance_meters: 100.01 }]);
      await expect(service.submitRecapture('surveyor-1', 'cand-1', { latitude: 10.77, longitude: 106.7 }, {
        signCrop: [image('sign-crop')], bestFrame: [image('best-frame')],
      })).rejects.toThrow('Vị trí chụp lại không trùng khớp với vị trí biển báo gốc');
      expect(storage.putObject).not.toHaveBeenCalled();
    });

    it('rejects missing or invalid coordinates before the geofence query', async () => {
      const { service, storage, managerQuery } = buildSubmitService();
      await expect(service.submitRecapture('surveyor-1', 'cand-1', { latitude: Number.NaN, longitude: 106.7 }, {
        signCrop: [image('sign-crop')], bestFrame: [image('best-frame')],
      })).rejects.toThrow('Invalid latitude/longitude');
      expect(managerQuery).toHaveBeenCalledTimes(1);
      expect(storage.putObject).not.toHaveBeenCalled();
    });

    it('fails closed when the candidate has no original sign location', async () => {
      const { service, storage, managerQuery } = buildSubmitService();
      managerQuery.mockReset();
      managerQuery
        .mockResolvedValueOnce([{ id: 'req-1', missing_type_report_id: 'report-1', completed_at: null }])
        .mockResolvedValueOnce([]);
      await expect(service.submitRecapture('surveyor-1', 'cand-1', { latitude: 10.77, longitude: 106.7 }, {
        signCrop: [image('sign-crop')], bestFrame: [image('best-frame')],
      })).rejects.toThrow('no valid original sign location');
      expect(storage.putObject).not.toHaveBeenCalled();
    });
  });

  describe('getCandidateDetail & top 5 possible signs', () => {
    it('returns top 5 possible signs mapped from AI model with catalog metadata and aliases', async () => {
      const rawCandidate = {
        id: 'cand-ai-1',
        signCropUrl: 'stm-sign-crops/crop-1.jpg',
        confidenceScore: 0.98,
        predictedSignTypeId: 102,
        predictedSignType: {
          id: 102,
          signCode: 'P.102',
          nameVi: 'Cấm đi ngược chiều',
          nameEn: 'No entry',
        },
        submissionId: 'sub-1',
      };

      const aiInferenceService = {
        classifyEarly: jest.fn().mockResolvedValue({
          status: 'success',
          top5: [
            { classId: 102, standardCode: 'P.102', className: 'P.102', confidence: 0.982, classifyConfidence: 0.982, nameVi: 'Cấm đi ngược chiều' },
            { classId: 130, standardCode: 'P.130', className: 'P.130', confidence: 0.012, classifyConfidence: 0.012, nameVi: 'Cấm dừng và đỗ xe' },
            { classId: 131, standardCode: 'P.131a', className: 'P.131a', confidence: 0.003, classifyConfidence: 0.003, nameVi: 'Cấm đỗ xe' },
            { classId: 123, standardCode: 'P.123a', className: 'P.123a', confidence: 0.002, classifyConfidence: 0.002, nameVi: 'Cấm rẽ trái' },
            { classId: 124, standardCode: 'P.124a', className: 'P.124a', confidence: 0.001, classifyConfidence: 0.001, nameVi: 'Cấm quay đầu' },
          ],
        }),
      };

      const managerQuery = jest.fn().mockImplementation(async (sql: string, params: any[]) => {
        if (sql.includes('survey_submissions')) {
          return [{ surveyor_id: 'surv-1', captured_at: new Date() }];
        }
        if (sql.includes('candidate_geo_estimations')) {
          return [{ lon: '106.68', lat: '10.76', traffic_direction: 90 }];
        }
        if (sql.includes('SELECT possible_signs FROM unverified_sign_candidates')) {
          return [{ possible_signs: null }];
        }
        if (sql.includes('traffic_sign_types') && sql.includes('UPPER(t.sign_code) = UPPER($1)')) {
          const code = params?.[0];
          return [
            {
              id: code === 'P.102' ? 102 : code === 'P.130' ? 130 : code === 'P.131a' ? 131 : code === 'P.123a' ? 123 : 124,
              sign_code: code,
              name_vi: `Tên ${code}`,
              name_en: `Name ${code}`,
              representative_image: `https://s3.signmap.site/types/${code}.png`,
            },
          ];
        }
        if (sql.includes('UPDATE unverified_sign_candidates SET possible_signs')) {
          return [];
        }
        return [];
      });

      const candidates = {
        findOne: jest.fn().mockResolvedValue(rawCandidate),
        manager: { query: managerQuery },
      } as unknown as Repository<UnverifiedSignCandidate>;

      const reviews = {
        count: jest.fn().mockResolvedValue(2),
      } as unknown as Repository<CandidateReview>;

      const service = new ReviewsService(
        candidates,
        reviews,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        aiInferenceService as any,
      );

      const result = await service.getCandidateDetail('cand-ai-1');

      expect(result).toBeDefined();
      expect(aiInferenceService.classifyEarly).toHaveBeenCalledWith({
        mediaUrl: 'https://s3.signmap.site/stm-sign-crops/crop-1.jpg',
        signId: 'cand-ai-1',
      });

      // Verify 5 possible signs returned
      expect(result.possibleSigns).toHaveLength(5);
      expect(result.possibleSigns[0].signCode).toBe('P.102');
      expect(result.possibleSigns[0].confidence).toBe(0.982);
      expect(result.possibleSigns[1].signCode).toBe('P.130');

      // Verify aliases on result
      expect(result.top5).toEqual(result.possibleSigns);
      expect(result.remedySigns).toEqual(result.possibleSigns);
      expect(result.predictedSignTypes).toEqual(result.possibleSigns);

      // Verify candidate object has aliases and preserving predictedSignType
      expect(result.candidate.possibleSigns).toEqual(result.possibleSigns);
      expect(result.candidate.top5).toEqual(result.possibleSigns);
      expect(result.candidate.remedySigns).toEqual(result.possibleSigns);
      expect(result.candidate.predictedSignType).toBeDefined();
      expect(result.candidate.predictedSignType.signCode).toBe('P.102');

      // Verify persisted to DB
      expect(managerQuery).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE unverified_sign_candidates SET possible_signs'),
        [expect.any(String), 'cand-ai-1'],
      );
    });

    it('falls back to 5 catalog-backed signs when AI service fails or returns null', async () => {
      const rawCandidate = {
        id: 'cand-fallback-1',
        signCropUrl: 'https://s3.signmap.site/stm-sign-crops/crop-2.jpg',
        confidenceScore: 0.95,
        predictedSignTypeId: 102,
        predictedSignType: {
          id: 102,
          signCode: 'P.102',
          nameVi: 'Cấm đi ngược chiều',
          nameEn: 'No entry',
        },
        submissionId: 'sub-2',
      };

      const aiInferenceService = {
        classifyEarly: jest.fn().mockRejectedValue(new Error('AI server offline')),
      };

      const managerQuery = jest.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT possible_signs FROM unverified_sign_candidates')) {
          return [{ possible_signs: null }];
        }
        if (sql.includes('SELECT image_url FROM sign_type_images')) {
          return [{ image_url: 'https://s3.signmap.site/types/P102.png' }];
        }
        if (sql.includes('SELECT t.id, t.sign_code, t.name_vi, t.name_en')) {
          return [
            { id: 130, sign_code: 'P.130', name_vi: 'Cấm dừng và đỗ xe', name_en: 'No stopping', representative_image: 'img1.png' },
            { id: 131, sign_code: 'P.131a', name_vi: 'Cấm đỗ xe', name_en: 'No parking', representative_image: 'img2.png' },
            { id: 123, sign_code: 'P.123a', name_vi: 'Cấm rẽ trái', name_en: 'No left turn', representative_image: 'img3.png' },
            { id: 124, sign_code: 'P.124a', name_vi: 'Cấm quay đầu', name_en: 'No U-turn', representative_image: 'img4.png' },
          ];
        }
        return [];
      });

      const candidates = {
        findOne: jest.fn().mockResolvedValue(rawCandidate),
        manager: { query: managerQuery },
      } as unknown as Repository<UnverifiedSignCandidate>;

      const service = new ReviewsService(
        candidates,
        { count: jest.fn().mockResolvedValue(0) } as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        aiInferenceService as any,
      );

      const result = await service.getCandidateDetail('cand-fallback-1');

      expect(result.possibleSigns).toHaveLength(5);
      expect(result.possibleSigns[0].id).toBe(102);
      expect(result.possibleSigns[0].signCode).toBe('P.102');
      expect(result.possibleSigns[1].signCode).toBe('P.130');
      expect(result.top5).toEqual(result.possibleSigns);
      expect(result.remedySigns).toEqual(result.possibleSigns);
    });

    it('uses cached possibleSigns without calling AI service', async () => {
      const cached5 = [
        { id: 1, signCode: 'S1', nameVi: 'Sign 1', nameEn: 'Sign 1', confidence: 0.9 },
        { id: 2, signCode: 'S2', nameVi: 'Sign 2', nameEn: 'Sign 2', confidence: 0.05 },
        { id: 3, signCode: 'S3', nameVi: 'Sign 3', nameEn: 'Sign 3', confidence: 0.02 },
        { id: 4, signCode: 'S4', nameVi: 'Sign 4', nameEn: 'Sign 4', confidence: 0.02 },
        { id: 5, signCode: 'S5', nameVi: 'Sign 5', nameEn: 'Sign 5', confidence: 0.01 },
      ];
      const rawCandidate = {
        id: 'cand-cached-1',
        possibleSigns: cached5,
        submissionId: 'sub-3',
      };

      const aiInferenceService = {
        classifyEarly: jest.fn(),
      };

      const candidates = {
        findOne: jest.fn().mockResolvedValue(rawCandidate),
        manager: { query: jest.fn().mockResolvedValue([]) },
      } as unknown as Repository<UnverifiedSignCandidate>;

      const service = new ReviewsService(
        candidates,
        { count: jest.fn().mockResolvedValue(1) } as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        aiInferenceService as any,
      );

      const result = await service.getCandidateDetail('cand-cached-1');

      expect(result.possibleSigns).toEqual(cached5);
      expect(aiInferenceService.classifyEarly).not.toHaveBeenCalled();
    });

    it('queue attaches 5 possible signs to each queue item', async () => {
      const candidateItem: any = {
        id: 'cand-q-1',
        predictedSignTypeId: 102,
        predictedSignType: { id: 102, signCode: 'P.102', nameVi: 'Cấm đi ngược chiều', nameEn: 'No entry' },
      };

      const query = {
        addOrderBy: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[candidateItem], 1]),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
      } as unknown as SelectQueryBuilder<UnverifiedSignCandidate>;

      const candidates = {
        createQueryBuilder: jest.fn().mockReturnValue(query),
        manager: { query: jest.fn().mockResolvedValue([]) },
      } as unknown as Repository<UnverifiedSignCandidate>;

      const service = new ReviewsService(
        candidates,
        {} as any,
        {} as any,
        {} as any,
      );

      const res = await service.queue('rev-1', 1, 20);
      expect(res.items).toHaveLength(1);
      const item = res.items[0];
      expect(item.possibleSigns).toHaveLength(5);
      expect(item.top5).toHaveLength(5);
      expect(item.remedySigns).toHaveLength(5);
      expect(item.predictedSignTypes).toHaveLength(5);
      expect(item.possibleSigns[0].signCode).toBe('P.102');
    });
  });

  describe('ReviewsService getReviewedCandidates', () => {
    it('normalizes status tags correctly to match candidate lifecycle status', () => {
      const service = new ReviewsService({} as any, {} as any, {} as any, {} as any);

      expect(service.normalizeStatusTag('all')).toBe('ALL');
      expect(service.normalizeStatusTag('Tất cả trạng thái')).toBe('ALL');
      expect(service.normalizeStatusTag('Chưa xử lý')).toBe('PENDING_REVIEW');
      expect(service.normalizeStatusTag('unprocessed')).toBe('PENDING_REVIEW');
      expect(service.normalizeStatusTag('pending_review')).toBe('PENDING_REVIEW');
      expect(service.normalizeStatusTag('PENDING_REVIEW')).toBe('PENDING_REVIEW');

      expect(service.normalizeStatusTag('Đang xem xét')).toBe('IN_CONSENSUS');
      expect(service.normalizeStatusTag('in_review')).toBe('IN_CONSENSUS');
      expect(service.normalizeStatusTag('in-review')).toBe('IN_CONSENSUS');
      expect(service.normalizeStatusTag('in_consensus')).toBe('IN_CONSENSUS');
      expect(service.normalizeStatusTag('IN_CONSENSUS')).toBe('IN_CONSENSUS');

      expect(service.normalizeStatusTag('Chờ GPS')).toBe('WAITING_FOR_GPS');
      expect(service.normalizeStatusTag('cho_gps')).toBe('WAITING_FOR_GPS');
      expect(service.normalizeStatusTag('waiting_for_gps')).toBe('WAITING_FOR_GPS');
      expect(service.normalizeStatusTag('WAITING_FOR_GPS')).toBe('WAITING_FOR_GPS');

      expect(service.normalizeStatusTag('Đã giải quyết')).toBe('RESOLVED');
      expect(service.normalizeStatusTag('reviewed')).toBe('RESOLVED');
      expect(service.normalizeStatusTag('resolved')).toBe('RESOLVED');
      expect(service.normalizeStatusTag('verified')).toBe('RESOLVED');
      expect(service.normalizeStatusTag('RESOLVED')).toBe('RESOLVED');
    });

    it('maps candidate status to lifecycle status tags and Vietnamese display labels', () => {
      const service = new ReviewsService({} as any, {} as any, {} as any, {} as any);

      expect(service.getCandidateStatusTag(CandidateStatus.PENDING_REVIEW)).toBe('PENDING_REVIEW');
      expect(service.getCandidateStatusTagVi('PENDING_REVIEW')).toBe('Chưa xử lý');

      expect(service.getCandidateStatusTag(CandidateStatus.IN_CONSENSUS)).toBe('IN_CONSENSUS');
      expect(service.getCandidateStatusTagVi('IN_CONSENSUS')).toBe('Đang xem xét');

      expect(service.getCandidateStatusTag(CandidateStatus.WAITING_FOR_GPS)).toBe('WAITING_FOR_GPS');
      expect(service.getCandidateStatusTagVi('WAITING_FOR_GPS')).toBe('Chờ GPS');

      expect(service.getCandidateStatusTag(CandidateStatus.VERIFIED)).toBe('RESOLVED');
      expect(service.getCandidateStatusTag(CandidateStatus.REJECTED)).toBe('RESOLVED');
      expect(service.getCandidateStatusTagVi('RESOLVED')).toBe('Đã giải quyết');
    });

    it('throws BadRequestException if reviewerId is missing', async () => {
      const service = new ReviewsService({} as any, {} as any, {} as any, {} as any);
      await expect(service.getReviewedCandidates('')).rejects.toThrow(BadRequestException);
    });

    it('queries candidate reviews and returns candidates formatted with matching lifecycle status, counts, and categories', async () => {
      const mockCandidate = {
        id: 'cand-100',
        submissionId: 'sub-1',
        predictedSignTypeId: 102,
        confidenceScore: 0.95,
        bestFrameUrl: 'frame.jpg',
        signCropUrl: 'crop.jpg',
        spatialConfidence: 'HIGH',
        activeLearningPriority: 0,
        status: CandidateStatus.IN_CONSENSUS,
        createdAt: new Date('2026-11-01T10:00:00Z'),
        predictedSignType: { id: 102, signCode: 'P.102', nameVi: 'Cấm đi ngược chiều', nameEn: 'No entry' },
        submission: { id: 'sub-1', surveyorId: 'surv-1', note: 'GPS: 11.5, 105.5' },
      };

      const mockReview = {
        id: 'rev-rec-1',
        candidateId: 'cand-100',
        reviewerId: 'reviewer-1',
        vote: 1,
        suggestedSignTypeId: null,
        suggestedSignType: null,
        declineReason: null,
        declineNote: null,
        reviewedAt: new Date('2026-11-01T12:00:00Z'),
        candidate: mockCandidate,
      };

      const mainQb: any = {
        innerJoinAndSelect: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[mockReview], 1]),
      };

      const countQb: any = {
        innerJoin: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        getRawOne: jest.fn().mockResolvedValue({
          all: '1',
          pendingReview: '0',
          inConsensus: '1',
          resolved: '0',
        }),
      };

      let qbCallCount = 0;
      const reviewRepo = {
        createQueryBuilder: jest.fn().mockImplementation(() => {
          qbCallCount++;
          return qbCallCount === 1 ? countQb : mainQb;
        }),
      } as unknown as Repository<CandidateReview>;

      const query = jest.fn()
        .mockResolvedValueOnce([{ candidate_id: 'cand-100', latitude: 10.25, longitude: 106.5 }])
        .mockResolvedValueOnce([]);
      const service = new ReviewsService(
        { manager: { query } } as any,
        reviewRepo,
        {} as any,
        {} as any,
      );

      const res = await service.getReviewedCandidates('reviewer-1', 1, 20, 'IN_CONSENSUS');

      expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM candidate_geo_estimations'), [['cand-100']]);
      expect(res.total).toBe(1);
      expect(res.items).toHaveLength(1);
      expect(res.items[0].id).toBe('cand-100');
      expect(res.items[0].status).toBe(CandidateStatus.IN_CONSENSUS);
      expect(res.items[0].lifecycleStatus).toBe(CandidateStatus.IN_CONSENSUS);
      expect(res.items[0].statusTag).toBe('IN_CONSENSUS');
      expect(res.items[0].statusTagVi).toBe('Đang xem xét');
      expect(res.items[0].review.vote).toBe(1);
      expect(res.items[0].myVote).toBe(1);
      expect(res.items[0].locationContext).toEqual({
        coordinates: { latitude: 10.25, longitude: 106.5 },
        displayLocation: '10.2500, 106.5000',
        displayAddress: null,
        roadName: null,
        nearbyRoad: null,
      });

      // Verify IN_CONSENSUS filters strictly on IN_CONSENSUS (excluding WAITING_FOR_GPS)
      expect(mainQb.andWhere).toHaveBeenCalledWith('c.status = :inConsensusStatus', {
        inConsensusStatus: CandidateStatus.IN_CONSENSUS,
      });

      // Verify counts with lifecycle status keys
      expect(res.counts.ALL).toBe(1);
      expect(res.counts.PENDING_REVIEW).toBe(0);
      expect(res.counts.IN_CONSENSUS).toBe(1);
      expect(res.counts.WAITING_FOR_GPS).toBe(0);
      expect(res.counts.RESOLVED).toBe(0);

      // Verify categories format matches lifecycle status names and UI labels
      expect(res.categories).toEqual([
        { id: 'ALL', label: 'Tất cả trạng thái', count: 1 },
        { id: 'PENDING_REVIEW', label: 'Chưa xử lý', count: 0 },
        { id: 'IN_CONSENSUS', label: 'Đang xem xét', count: 1 },
        { id: 'WAITING_FOR_GPS', label: 'Chờ GPS', count: 0 },
        { id: 'RESOLVED', label: 'Đã giải quyết', count: 0 },
      ]);
    });

    it('filters strictly by WAITING_FOR_GPS and returns separate waitingForGps count and category', async () => {
      const mockCandidate = {
        id: 'cand-gps-1',
        submissionId: 'sub-gps-1',
        predictedSignTypeId: 102,
        confidenceScore: 0.91,
        status: CandidateStatus.WAITING_FOR_GPS,
        createdAt: new Date('2026-11-01T10:00:00Z'),
        submission: { id: 'sub-gps-1', surveyorId: 'surv-1' },
      };

      const mockReview: any = {
        id: 'rev-gps-1',
        candidateId: 'cand-gps-1',
        reviewerId: 'reviewer-1',
        vote: 1,
        reviewedAt: new Date('2026-11-01T12:00:00Z'),
        candidate: mockCandidate,
      };

      const mainQb: any = {
        innerJoinAndSelect: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[mockReview], 1]),
      };

      const countQb: any = {
        innerJoin: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        getRawOne: jest.fn().mockResolvedValue({
          all: '3',
          pendingReview: '0',
          inConsensus: '1',
          waitingForGps: '2',
          resolved: '0',
        }),
      };

      let qbCallCount = 0;
      const reviewRepo = {
        createQueryBuilder: jest.fn().mockImplementation(() => {
          qbCallCount++;
          return qbCallCount === 1 ? countQb : mainQb;
        }),
      } as unknown as Repository<CandidateReview>;

      const service = new ReviewsService(
        { manager: { query: jest.fn().mockResolvedValue([]) } } as any,
        reviewRepo,
        {} as any,
        {} as any,
      );

      const res = await service.getReviewedCandidates('reviewer-1', 1, 20, 'WAITING_FOR_GPS');

      expect(mainQb.andWhere).toHaveBeenCalledWith('c.status = :waitingForGpsStatus', {
        waitingForGpsStatus: CandidateStatus.WAITING_FOR_GPS,
      });
      expect(res.total).toBe(1);
      expect(res.items[0].statusTag).toBe('WAITING_FOR_GPS');
      expect(res.items[0].statusTagVi).toBe('Chờ GPS');
      expect(res.counts.IN_CONSENSUS).toBe(1);
      expect(res.counts.WAITING_FOR_GPS).toBe(2);
      expect(res.counts.waitingForGps).toBe(2);
      expect(res.categories).toContainEqual({ id: 'WAITING_FOR_GPS', label: 'Chờ GPS', count: 2 });
    });

    it('allows querying all candidates regardless of reviewer when reviewerId is undefined', async () => {
      const mockCandidate = {
        id: 'cand-all-1',
        submissionId: 'sub-2',
        predictedSignTypeId: 103,
        confidenceScore: 0.90,
        status: CandidateStatus.VERIFIED,
        createdAt: new Date('2026-11-01T10:00:00Z'),
        submission: { note: 'GPS: 0, 106.5' },
      };

      const mockReview: any = {
        id: 'rev-entry-1',
        candidateId: 'cand-all-1',
        reviewerId: 'reviewer-99',
        vote: 1,
        reviewedAt: new Date('2026-11-01T12:00:00Z'),
        candidate: mockCandidate,
        reviewer: { id: 'reviewer-99', email: 'rev99@stm.dev' },
      };

      const mainQb: any = {
        innerJoinAndSelect: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[mockReview], 1]),
      };

      const countQb: any = {
        innerJoin: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        getRawOne: jest.fn().mockResolvedValue({
          all: '1',
          pendingReview: '0',
          inConsensus: '0',
          resolved: '1',
        }),
      };

      let qbCallCount = 0;
      const reviewRepo = {
        createQueryBuilder: jest.fn().mockImplementation(() => {
          qbCallCount++;
          return qbCallCount === 1 ? countQb : mainQb;
        }),
      } as unknown as Repository<CandidateReview>;

      const service = new ReviewsService(
        { manager: { query: jest.fn().mockResolvedValue([]) } } as any,
        reviewRepo,
        {} as any,
        {} as any,
      );
      const res = await service.getReviewedCandidates(undefined, 1, 20, 'ALL');

      expect(res.total).toBe(1);
      expect(res.items[0].id).toBe('cand-all-1');
      expect(res.items[0].locationContext).toEqual({
        coordinates: { latitude: 0, longitude: 106.5 },
        displayLocation: '0.0000, 106.5000',
        displayAddress: null,
        roadName: null,
        nearbyRoad: null,
      });
      expect(res.items[0].reviewerId).toBe('reviewer-99');
      expect(res.items[0].reviewer).toEqual({ id: 'reviewer-99', email: 'rev99@stm.dev', fullName: 'Reviewer #reviewer' });
      expect(countQb.where).not.toHaveBeenCalled();
      expect(mainQb.where).not.toHaveBeenCalled();
    });

    it('resolves candidate detail address via GeocodingService when spatialAdminService has no address', async () => {
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-geo-1',
          submissionId: 'sub-geo-1',
          status: CandidateStatus.PENDING_REVIEW,
          predictedSignTypeId: 101,
          confidenceScore: 0.92,
          possibleSigns: [],
        }),
        manager: {
          query: jest.fn().mockImplementation((sql: string) => {
            if (sql.includes('FROM candidate_geo_estimations')) {
              return Promise.resolve([{ lat: 10.7769, lon: 106.7009, traffic_direction: 90, cardinal_direction: 'E' }]);
            }
            return Promise.resolve([]);
          }),
        },
      } as any;
      const reviewRepo = { count: jest.fn().mockResolvedValue(0) } as any;
      const spatialAdminService = {
        resolveLocation: jest.fn().mockResolvedValue({ displayAddress: '', roadName: null }),
      } as any;
      const geocodingService = {
        reverseAddress: jest.fn().mockResolvedValue({
          displayAddress: 'Lê Lợi, Phường Bến Nghé, Quận 1, Thành phố Hồ Chí Minh',
          roadName: 'Lê Lợi',
          displayName: 'Lê Lợi, Phường Bến Nghé, Quận 1, Thành phố Hồ Chí Minh',
          address: {
            road: 'Lê Lợi',
            suburb: 'Phường Bến Nghé',
            city_district: 'Quận 1',
            city: 'Thành phố Hồ Chí Minh',
          },
        }),
      } as any;

      const service = new ReviewsService(
        candidateRepo,
        reviewRepo,
        {} as any,
        {} as any,
        spatialAdminService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        geocodingService,
      );

      const detail = await service.getCandidateDetail('cand-geo-1');

      expect(geocodingService.reverseAddress).toHaveBeenCalledWith(10.7769, 106.7009);
      expect(detail.displayAddress).toBe('Lê Lợi, Phường Bến Nghé, Quận 1, Thành phố Hồ Chí Minh');
      expect(detail.roadName).toBe('Lê Lợi');
      expect(detail.locationContext).toMatchObject({
        coordinates: { latitude: 10.7769, longitude: 106.7009 },
        displayLocation: 'Lê Lợi, Phường Bến Nghé, Quận 1, Thành phố Hồ Chí Minh',
        displayAddress: 'Lê Lợi, Phường Bến Nghé, Quận 1, Thành phố Hồ Chí Minh',
        roadName: 'Lê Lợi',
        nearbyRoad: 'Lê Lợi',
      });
    });
  });

  describe('ReviewsService Quest Timeout & Check-In', () => {
    it('vote() rejects and marks claim EXPIRED when expiresAt is in the past', async () => {
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-quest-1',
          status: CandidateStatus.PENDING_REVIEW,
          submission: { surveyorId: 'surv-diff' },
        }),
        update: jest.fn().mockResolvedValue(undefined),
      } as any;
      const reviewRepo = {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn((dto) => dto),
        save: jest.fn().mockResolvedValue({ id: 'rev-1' }),
      } as any;
      const expiredClaim = {
        id: 'claim-exp-1',
        reviewerId: 'rev-late',
        targetId: 'cand-quest-1',
        status: QuestClaimStatus.CLAIMED,
        timeLimitMinutes: 120,
        expiresAt: new Date(Date.now() - 60000), // 1 min ago
        penaltyApplied: false,
      };
      const questClaimRepo = {
        findOne: jest.fn().mockResolvedValue(expiredClaim),
        save: jest.fn().mockResolvedValue(expiredClaim),
      } as any;
      const dataSource = {
        query: jest.fn().mockResolvedValue([]),
      } as any;
      const paramService = {
        getNumber: jest.fn().mockResolvedValue(5.0),
        getBoolean: jest.fn().mockResolvedValue(false),
      } as any;

      const service = new ReviewsService(
        candidateRepo,
        reviewRepo,
        { findOne: jest.fn() } as any,
        { evaluate: jest.fn() } as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        dataSource,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        questClaimRepo,
        paramService,
      );

      await expect(
        service.vote('rev-late', 'cand-quest-1', { vote: 1, questClaimId: 'claim-exp-1' }),
      ).rejects.toThrow('Quest claim has expired. You cannot submit late results.');

      expect(expiredClaim.status).toBe(QuestClaimStatus.EXPIRED);
      expect(expiredClaim.penaltyApplied).toBe(true);
      expect(questClaimRepo.save).toHaveBeenCalledWith(expiredClaim);
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE reviewer_profiles'),
        [5.0, 'rev-late'],
      );
      expect(reviewRepo.save).not.toHaveBeenCalled();
    });

    it('vote() completes active quest claim on-time', async () => {
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-quest-2',
          status: CandidateStatus.PENDING_REVIEW,
          submission: { surveyorId: 'surv-diff' },
        }),
        update: jest.fn().mockResolvedValue(undefined),
      } as any;
      const reviewRepo = {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn((dto) => dto),
        save: jest.fn().mockResolvedValue({ id: 'rev-saved' }),
      } as any;
      const validClaim = {
        id: 'claim-valid-1',
        reviewerId: 'rev-good',
        targetId: 'cand-quest-2',
        status: QuestClaimStatus.CLAIMED,
        timeLimitMinutes: 120,
        expiresAt: new Date(Date.now() + 6000000), // 100 min in future
        completedAt: null,
      };
      const questClaimRepo = {
        findOne: jest.fn().mockResolvedValue(validClaim),
        save: jest.fn().mockResolvedValue(validClaim),
      } as any;
      const paramService = {
        getNumber: jest.fn().mockResolvedValue(50.0),
        getBoolean: jest.fn().mockResolvedValue(false),
      } as any;

      const service = new ReviewsService(
        candidateRepo,
        reviewRepo,
        { findOne: jest.fn() } as any,
        { evaluate: jest.fn() } as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        questClaimRepo,
        paramService,
      );

      const res = await service.vote('rev-good', 'cand-quest-2', { vote: 1, questClaimId: 'claim-valid-1' });
      expect(res.review).toBeDefined();
      expect(validClaim.status).toBe(QuestClaimStatus.COMPLETED);
      expect(validClaim.completedAt).toBeInstanceOf(Date);
      expect(questClaimRepo.save).toHaveBeenCalledWith(validClaim);
    });

    it('vote() rejects mismatched questClaimId, blocks voting claimed by another reviewer, and rejects unclaimed candidates', async () => {
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-quest-3',
          status: CandidateStatus.PENDING_REVIEW,
          submission: { surveyorId: 'surv-diff' },
        }),
      } as any;
      const reviewRepo = {
        findOne: jest.fn().mockResolvedValue(null),
      } as any;
      const questClaimRepo = {
        findOne: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'claim-wrong-target',
            reviewerId: 'rev-1',
            targetType: QuestTargetType.CANDIDATE_VALIDATION,
            targetId: 'cand-other',
            status: QuestClaimStatus.CLAIMED,
            expiresAt: new Date(Date.now() + 60000),
          })
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({
            id: 'claim-other-rev',
            reviewerId: 'rev-2',
            targetType: QuestTargetType.CANDIDATE_VALIDATION,
            targetId: 'cand-quest-3',
            status: QuestClaimStatus.CLAIMED,
            expiresAt: new Date(Date.now() + 60000),
          })
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null),
      } as any;
      const paramService = {
        getNumber: jest.fn().mockResolvedValue(50.0),
        getBoolean: jest.fn().mockResolvedValue(false),
      } as any;

      const service = new ReviewsService(
        candidateRepo,
        reviewRepo,
        { findOne: jest.fn() } as any,
        { evaluate: jest.fn() } as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        questClaimRepo,
        paramService,
      );

      await expect(
        service.vote('rev-1', 'cand-quest-3', { vote: 1, questClaimId: 'claim-wrong-target' }),
      ).rejects.toThrow('does not match candidate');

      await expect(
        service.vote('rev-1', 'cand-quest-3', { vote: 1 }),
      ).rejects.toThrow('currently claimed by another reviewer');

      await expect(
        service.vote('rev-1', 'cand-quest-3', { vote: 1 }),
      ).rejects.toThrow('accepted a quest for');
    });

    it('canNotIdentify() requires an active claimed quest and completes it upon saving', async () => {
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-unsure-1',
          status: CandidateStatus.PENDING_REVIEW,
          reviewRound: 1,
        }),
      } as any;
      const reviewRepo = {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn((dto: any) => dto),
        save: jest.fn(async (row: any) => ({ ...row, id: 'rev-unsure-1' })),
      } as any;
      const activeClaim = {
        id: 'claim-unsure-1',
        reviewerId: 'rev-1',
        targetType: QuestTargetType.CANDIDATE_VALIDATION,
        targetId: 'cand-unsure-1',
        status: QuestClaimStatus.CLAIMED,
        expiresAt: new Date(Date.now() + 60000),
        completedAt: null,
      };
      const questClaimRepo = {
        findOne: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(activeClaim),
        save: jest.fn().mockResolvedValue(activeClaim),
      } as any;
      const service = new ReviewsService(
        candidateRepo,
        reviewRepo,
        {} as any,
        { evaluate: jest.fn().mockResolvedValue(null) } as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        questClaimRepo,
      );

      await expect(
        service.canNotIdentify('rev-1', 'cand-unsure-1', 'Obscured'),
      ).rejects.toThrow('accepted a quest for');

      const res = await service.canNotIdentify('rev-1', 'cand-unsure-1', 'Obscured');
      expect(res.review.questClaimId).toBe('claim-unsure-1');
      expect(activeClaim.status).toBe(QuestClaimStatus.COMPLETED);
      expect(questClaimRepo.save).toHaveBeenCalledWith(activeClaim);
    });

    it('checkInEligibility() returns eligible: true when distance <= geofence radius', async () => {
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-checkin-1',
          status: CandidateStatus.PENDING_REVIEW,
        }),
      } as any;
      const dataSource = {
        query: jest.fn().mockResolvedValue([
          { distance_meters: '25.4', target_lat: '21.0285', target_lon: '105.8542' },
        ]),
      } as any;
      const paramService = {
        getBoolean: jest.fn().mockResolvedValue(true),
        getNumber: jest.fn().mockResolvedValue(50.0),
      } as any;

      const service = new ReviewsService(
        candidateRepo,
        {} as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        dataSource,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        paramService,
      );

      const res = await service.checkInEligibility('cand-checkin-1', 'user-1', {
        latitude: 21.0286,
        longitude: 105.8543,
      });

      expect(res.eligible).toBe(true);
      expect(res.canVote).toBe(true);
      expect(res.distanceMeters).toBe(25.4);
      expect(res.isWithinProximity).toBe(true);
      expect(res.remainingDistanceMeters).toBe(0);
    });

    it('checkInEligibility() returns eligible: false and remaining distance when distance > geofence radius', async () => {
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-checkin-2',
          status: CandidateStatus.PENDING_REVIEW,
        }),
      } as any;
      const dataSource = {
        query: jest.fn().mockResolvedValue([
          { distance_meters: '85.5', target_lat: '21.0285', target_lon: '105.8542' },
        ]),
      } as any;
      const paramService = {
        getBoolean: jest.fn().mockResolvedValue(true),
        getNumber: jest.fn().mockResolvedValue(50.0),
      } as any;

      const service = new ReviewsService(
        candidateRepo,
        {} as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        dataSource,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        paramService,
      );

      const res = await service.checkInEligibility('cand-checkin-2', 'user-1', {
        latitude: 21.0295,
        longitude: 105.8555,
      });

      expect(res.eligible).toBe(false);
      expect(res.canVote).toBe(false);
      expect(res.distanceMeters).toBe(85.5);
      expect(res.isWithinProximity).toBe(false);
      expect(res.remainingDistanceMeters).toBe(35.5);
    });
  });

  describe('ReviewsService multi-round voting', () => {
    it('scopes duplicate vote checks and saves vote under candidate.reviewRound', async () => {
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-round-2',
          status: CandidateStatus.PENDING_REVIEW,
          reviewRound: 2,
          votesCount: 0,
          submission: { surveyorId: 'surveyor-1' },
        }),
        update: jest.fn().mockResolvedValue(undefined),
      } as any;
      const reviewRepo = {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn((dto: any) => dto),
        save: jest.fn(async (row: any) => ({ ...row, id: 'vote-round-2' })),
      } as any;
      const consensusService = {
        evaluate: jest.fn().mockResolvedValue(null),
      } as any;

      const service = new ReviewsService(candidateRepo, reviewRepo, {} as any, consensusService);

      const res = await service.vote('reviewer-1', 'cand-round-2', { vote: 1 }, true);

      expect(reviewRepo.findOne).toHaveBeenCalledWith({
        where: { candidateId: 'cand-round-2', reviewerId: 'reviewer-1', reviewRound: 2 },
      });
      expect(reviewRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          candidateId: 'cand-round-2',
          reviewerId: 'reviewer-1',
          reviewRound: 2,
          vote: 1,
        }),
      );
      expect(res.review.id).toBe('vote-round-2');
    });
  });

  describe('Flow 4: WAITING_FOR_GPS verification', () => {
    it('checkInEligibility allows WAITING_FOR_GPS and enforces GPS geofence even when gps_enforcement_enabled is false', async () => {
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-gps-1',
          status: CandidateStatus.WAITING_FOR_GPS,
        }),
      } as any;
      const dataSource = {
        query: jest.fn().mockResolvedValue([
          { distance_meters: '85.0', target_lat: '21.0285', target_lon: '105.8542' },
        ]),
      } as any;
      const paramService = {
        getBoolean: jest.fn().mockResolvedValue(false),
        getNumber: jest.fn().mockResolvedValue(50.0),
      } as any;

      const service = new ReviewsService(
        candidateRepo,
        {} as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        dataSource,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        paramService,
      );

      const res = await service.checkInEligibility('cand-gps-1', 'rev-1', {
        latitude: 21.0295,
        longitude: 105.8555,
      });

      expect(res.eligible).toBe(false);
      expect(res.verificationMode).toBe('GPS_ONLY');
      expect(res.requiresClassVote).toBe(false);
      expect(res.gpsEnforced).toBe(true);
    });

    it('vote on WAITING_FOR_GPS enforces GPS geofence, anchors missing geo estimation, locks class, and triggers consensus', async () => {
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-gps-2',
          status: CandidateStatus.WAITING_FOR_GPS,
          predictedSignTypeId: 99,
          selectedSignTypeId: 99,
          reviewRound: 2,
          votesCount: 0,
          submission: { surveyorId: 'surveyor-1' },
        }),
        update: jest.fn().mockResolvedValue(undefined),
      } as any;
      const reviewRepo = {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn((dto: any) => dto),
        save: jest.fn(async (row: any) => ({ ...row, id: 'gps-rev-1' })),
      } as any;
      const consensusService = {
        evaluate: jest.fn().mockResolvedValue(null),
      } as any;
      const dataSource = {
        query: jest.fn().mockResolvedValue([]), // No prior candidate_geo_estimations row
      } as any;
      const questClaimRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'claim-gps-1',
          reviewerId: 'rev-1',
          targetType: 'CANDIDATE_VALIDATION',
          targetId: 'cand-gps-2',
          status: 'CLAIMED',
          expiresAt: new Date(Date.now() + 60_000),
          timeLimitMinutes: 120,
        }),
        save: jest.fn(async (c: any) => c),
      } as any;
      const paramService = {
        getBoolean: jest.fn().mockResolvedValue(false),
        getNumber: jest.fn().mockResolvedValue(50.0),
      } as any;

      const service = new ReviewsService(
        candidateRepo,
        reviewRepo,
        {} as any,
        consensusService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        dataSource,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        questClaimRepo,
        paramService,
      );

      await expect(
        service.vote('rev-1', 'cand-gps-2', { vote: 1, questClaimId: 'claim-gps-1' }, true),
      ).rejects.toThrow('Physical coordinates (latitude, longitude) are required');

      const res = await service.vote(
        'rev-1',
        'cand-gps-2',
        {
          vote: 1,
          suggestedSignTypeId: 123, // must be ignored/locked on WAITING_FOR_GPS
          latitude: 10.7769,
          longitude: 106.7009,
          questClaimId: 'claim-gps-1',
        },
        true,
      );

      expect(res.review.id).toBe('gps-rev-1');
      expect(reviewRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          suggestedSignTypeId: null,
          reviewRound: 2,
          questClaimId: 'claim-gps-1',
        }),
      );
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO candidate_geo_estimations'),
        ['cand-gps-2', 106.7009, 10.7769],
      );
      expect(candidateRepo.update).toHaveBeenCalledWith(
        'cand-gps-2',
        expect.objectContaining({ votesCount: 1 }),
      );
      expect(consensusService.evaluate).toHaveBeenCalledWith('cand-gps-2');
    });

    it('reads reviewer.gps_verification_required_count dynamically in queue and getCandidateDetail', async () => {
      const gpsCandidate = {
        id: 'cand-gps-cfg',
        status: CandidateStatus.WAITING_FOR_GPS,
        predictedSignTypeId: 99,
        selectedSignTypeId: 99,
        possibleSigns: [{ id: 99, signCode: 'P.140', nameVi: 'Biển mới', nameEn: 'New sign', score: 0.9 }],
      };
      const regularCandidate = {
        id: 'cand-reg-cfg',
        status: CandidateStatus.PENDING_REVIEW,
        predictedSignTypeId: 102,
        possibleSigns: [{ id: 102, signCode: 'P.102', nameVi: 'Cấm đi ngược chiều', nameEn: 'No entry', score: 0.9 }],
      };

      const query = {
        addOrderBy: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[gpsCandidate, regularCandidate], 2]),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
      } as unknown as SelectQueryBuilder<UnverifiedSignCandidate>;

      const candidates = {
        createQueryBuilder: jest.fn().mockReturnValue(query),
        findOne: jest.fn().mockResolvedValue({ ...gpsCandidate }),
        manager: { query: jest.fn().mockResolvedValue([]) },
      } as unknown as Repository<UnverifiedSignCandidate>;

      const reviews = {
        count: jest.fn().mockResolvedValue(1),
        find: jest.fn().mockResolvedValue([]),
      } as unknown as Repository<CandidateReview>;

      const paramService = {
        getNumber: jest.fn(async (key: string, def: number) =>
          key === 'reviewer.gps_verification_required_count' ? 5 : def,
        ),
        getBoolean: jest.fn().mockResolvedValue(false),
      } as any;

      const service = new ReviewsService(
        candidates,
        reviews,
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
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        paramService,
      );

      const queueRes = await service.queue('rev-1', 1, 20);
      expect((queueRes.items[0] as any).requiredGpsVerifications).toBe(5);
      expect((queueRes.items[1] as any).requiredGpsVerifications).toBeNull();

      const detailRes = await service.getCandidateDetail('cand-gps-cfg');
      expect(detailRes.requiredGpsVerifications).toBe(5);
      expect((detailRes.candidate as any).requiredGpsVerifications).toBe(5);
    });
  });
});
