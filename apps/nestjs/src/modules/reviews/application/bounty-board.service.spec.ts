import { BountyBoardService } from './bounty-board.service';
import {
  QuestTargetType,
  QuestClaimStatus,
} from '../infrastructure/persistence/reviewer-quest-claim.entity';
import { BadRequestException } from '@nestjs/common';

function makeQueryBuilderMock(rows: any[] = []) {
  return {
    leftJoin: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue(rows),
  };
}

describe('BountyBoardService', () => {
  let service: BountyBoardService;
  let questRepo: any;
  let candidateRepo: any;
  let taskRepo: any;
  let profileRepo: any;
  let paramService: any;
  let dataSource: any;
  let spatialAdminService: any;

  beforeEach(async () => {
    questRepo = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn((dto: any) => ({ ...dto, id: 'claim-uuid-1' })),
      save: jest.fn(async (entity: any) => entity),
      createQueryBuilder: jest.fn(),
    };

    candidateRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn(() => makeQueryBuilderMock([])),
    };

    taskRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn(() => makeQueryBuilderMock([])),
    };

    profileRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue(undefined),
    };

    paramService = {
      getNumber: jest.fn((key: string, def: number) => {
        if (key === 'reviewer.quest_time_limit_minutes') return Promise.resolve(120);
        if (key === 'reviewer.max_active_claims_per_user') return Promise.resolve(3);
        if (key === 'reviewer.quest_timeout_penalty_score') return Promise.resolve(5.0);
        return Promise.resolve(def);
      }),
      getBoolean: jest.fn().mockResolvedValue(true),
    };

    dataSource = {
      query: jest.fn().mockResolvedValue([]),
    };

    spatialAdminService = {
      resolveLocation: jest.fn().mockResolvedValue({
        roadName: 'Đường Lê Lợi',
        displayAddress: 'Đường Lê Lợi, Phường Bến Thành, TP. Hồ Chí Minh',
      }),
    };

    service = new BountyBoardService(
      questRepo,
      candidateRepo,
      taskRepo,
      profileRepo,
      paramService,
      dataSource,
      spatialAdminService,
    );
  });

  describe('claimQuest', () => {
    it('successfully claims candidate validation quest and sets 120-minute expiry', async () => {
      candidateRepo.findOne.mockResolvedValue({
        id: 'candidate-1',
        status: 'PENDING_REVIEW',
        bountyCredits: 10,
        submission: { surveyorId: 'surveyor-other' },
      });

      const claim = await service.claimQuest('reviewer-1', {
        targetType: QuestTargetType.CANDIDATE_VALIDATION,
        targetId: 'candidate-1',
      });

      expect(claim).toBeDefined();
      expect(claim.reviewerId).toBe('reviewer-1');
      expect(claim.timeLimitMinutes).toBe(120);
      expect(claim.expiresAt.getTime()).toBeGreaterThan(Date.now());
      expect(questRepo.save).toHaveBeenCalled();
    });

    it('rejects claim when concurrent active claim limit is reached', async () => {
      questRepo.count.mockResolvedValue(3);

      await expect(
        service.claimQuest('reviewer-1', {
          targetType: QuestTargetType.CANDIDATE_VALIDATION,
          targetId: 'cand-2',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('claims an EVALUATING revalidation task when eligible evidence exists', async () => {
      taskRepo.findOne.mockResolvedValue({
        id: 'task-eval-1',
        status: 'EVALUATING',
        rewardCredits: 25,
      });
      dataSource.query.mockResolvedValueOnce([{ id: 'ev-1' }]);

      const claim = await service.claimQuest('reviewer-1', {
        targetType: QuestTargetType.REVALIDATION_TASK,
        targetId: 'task-eval-1',
      });

      expect(claim).toBeDefined();
      expect(claim.targetType).toBe(QuestTargetType.REVALIDATION_TASK);
      expect(claim.targetId).toBe('task-eval-1');
      expect(claim.baseRewardCredits).toBe(25);
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('FROM revalidation_evidences ev'),
        ['task-eval-1', 'reviewer-1'],
      );
    });

    it('rejects claiming a revalidation task that has no eligible evidence', async () => {
      taskRepo.findOne.mockResolvedValue({
        id: 'task-open-empty',
        status: 'OPEN',
        rewardCredits: 20,
      });
      dataSource.query.mockResolvedValueOnce([]);

      await expect(
        service.claimQuest('reviewer-1', {
          targetType: QuestTargetType.REVALIDATION_TASK,
          targetId: 'task-open-empty',
        }),
      ).rejects.toThrow('no eligible evidence');
    });

    it('allows two different reviewers to claim the same quest concurrently, while blocking duplicate claims by the same reviewer', async () => {
      candidateRepo.findOne.mockResolvedValue({
        id: 'candidate-shared',
        status: 'IN_CONSENSUS',
        bountyCredits: 10,
        votesCount: 1,
        submission: { surveyorId: 'surveyor-other' },
      });

      const activeClaims: Array<{ reviewerId: string; targetId: string; targetType: QuestTargetType; status: QuestClaimStatus; expiresAt: Date }> = [];
      questRepo.findOne.mockImplementation(async ({ where }: any) => {
        return (
          activeClaims.find(
            (c) =>
              (!where.reviewerId || c.reviewerId === where.reviewerId) &&
              c.targetId === where.targetId &&
              c.targetType === where.targetType &&
              c.status === where.status,
          ) ?? null
        );
      });
      questRepo.save.mockImplementation(async (c: any) => {
        const saved = { id: `claim-${activeClaims.length + 1}`, ...c };
        activeClaims.push(saved);
        return saved;
      });

      const claim1 = await service.claimQuest('reviewer-1', {
        targetType: QuestTargetType.CANDIDATE_VALIDATION,
        targetId: 'candidate-shared',
      });
      const claim2 = await service.claimQuest('reviewer-2', {
        targetType: QuestTargetType.CANDIDATE_VALIDATION,
        targetId: 'candidate-shared',
      });

      expect(claim1.reviewerId).toBe('reviewer-1');
      expect(claim2.reviewerId).toBe('reviewer-2');

      await expect(
        service.claimQuest('reviewer-1', {
          targetType: QuestTargetType.CANDIDATE_VALIDATION,
          targetId: 'candidate-shared',
        }),
      ).rejects.toThrow('already claimed this verification quest');
    });
  });

  describe('getAvailableQuests', () => {
    it('returns the configured duration for candidate and revalidation quests', async () => {
      paramService.getNumber.mockImplementation(async (key: string, defaultValue: number) =>
        key === 'reviewer.quest_time_limit_minutes' ? 180 : defaultValue,
      );
      const candidateCreatedAt = new Date('2026-12-08T09:05:00.000Z');
      const candidateSubmittedAt = new Date('2026-12-08T09:00:00.000Z');
      const taskCreatedAt = new Date('2026-12-07T14:00:00.000Z');
      const taskSubmittedAt = new Date('2026-12-08T08:30:00.000Z');

      dataSource.query
        .mockResolvedValueOnce([
          {
            id: 'cand-avail-1',
            submission_id: 'sub-1',
            sign_crop_url: 'crops/c1.jpg',
            best_frame_url: 'frames/c1.jpg',
            confidence_score: 0.9,
            spatial_confidence: 'HIGH',
            bounty_credits: 15,
            votes_count: 1,
            is_promoted: true,
            created_at: candidateCreatedAt,
            submitted_at: candidateSubmittedAt,
            sign_type_id: 12,
            sign_code: 'P.102',
            sign_name: 'Cấm đi ngược chiều',
            latitude: 10.7769,
            longitude: 106.7009,
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'task-eval-avail-1',
            reward_credits: 30,
            priority: 'HIGH',
            votes_count: 0,
            is_promoted: false,
            created_at: taskCreatedAt,
            submitted_at: taskSubmittedAt,
            verified_sign_id: 'sign-1',
            sign_crop_url: 'crops/s1.jpg',
            road_name: 'Đồng Khởi',
            display_address: 'Đồng Khởi, Phường Sài Gòn, TP. Hồ Chí Minh',
            sign_code: 'P.103',
            sign_name: 'Cấm ô tô',
            latitude: 10.775,
            longitude: 106.702,
          },
        ]);

      const quests = await service.getAvailableQuests('reviewer-1', {});

      expect(quests).toHaveLength(2);
      expect(quests[0]).toMatchObject({
        targetType: QuestTargetType.CANDIDATE_VALIDATION,
        targetId: 'cand-avail-1',
        timeLimitMinutes: 180,
        createdAt: candidateCreatedAt,
        submittedAt: candidateSubmittedAt,
        roadName: 'Đường Lê Lợi',
        displayAddress: 'Đường Lê Lợi, Phường Bến Thành, TP. Hồ Chí Minh',
        nearestLocation: 'Đường Lê Lợi, Phường Bến Thành, TP. Hồ Chí Minh',
      });
      expect(quests[1]).toMatchObject({
        targetType: QuestTargetType.REVALIDATION_TASK,
        targetId: 'task-eval-avail-1',
        timeLimitMinutes: 180,
        createdAt: taskCreatedAt,
        submittedAt: taskSubmittedAt,
        displayAddress: 'Đồng Khởi, Phường Sài Gòn, TP. Hồ Chí Minh',
        nearestLocation: 'Đồng Khởi, Phường Sài Gòn, TP. Hồ Chí Minh',
      });
      expect(spatialAdminService.resolveLocation).toHaveBeenCalledTimes(1);
      expect(dataSource.query).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('c.created_at'),
        ['reviewer-1'],
      );
      expect(dataSource.query).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('s.created_at AS submitted_at'),
        ['reviewer-1'],
      );
      expect(dataSource.query).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('rt.created_at'),
        ['reviewer-1'],
      );
      expect(dataSource.query).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('MAX(ev.submitted_at)'),
        ['reviewer-1'],
      );
      expect(dataSource.query).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining("rt.status IN ('OPEN', 'EVALUATING')"),
        ['reviewer-1'],
      );
      expect(dataSource.query).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('FROM revalidation_evidences ev'),
        ['reviewer-1'],
      );
      expect(dataSource.query).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('AND rqc.reviewer_id = $1'),
        ['reviewer-1'],
      );
      expect(dataSource.query).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('AND rqc.reviewer_id = $1'),
        ['reviewer-1'],
      );
    });
  });

  describe('expireStaleClaims & cronjob', () => {
    it('expires stale claims and penalizes reliability score', async () => {
      const staleClaim: any = {
        id: 'stale-claim-1',
        reviewerId: 'reviewer-late',
        status: QuestClaimStatus.CLAIMED,
        timeLimitMinutes: 120,
        expiresAt: new Date(Date.now() - 10000),
        penaltyApplied: false,
      };

      const qb = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([staleClaim]),
      };
      questRepo.createQueryBuilder.mockReturnValue(qb);

      const res = await service.expireStaleClaims();

      expect(res.expiredCount).toBe(1);
      expect(staleClaim.status).toBe(QuestClaimStatus.EXPIRED);
      expect(staleClaim.penaltyApplied).toBe(true);
      expect(questRepo.save).toHaveBeenCalledWith(staleClaim);
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE reviewer_profiles'),
        [5.0, 'reviewer-late'],
      );
    });

    it('handleCronExpireStaleClaims triggers expireStaleClaims', async () => {
      const spy = jest.spyOn(service, 'expireStaleClaims').mockResolvedValue({ expiredCount: 2 });
      await service.handleCronExpireStaleClaims();
      expect(spy).toHaveBeenCalled();
    });
  });

  describe('expireSingleClaim', () => {
    it('expires single claim immediately and deducts reliability penalty', async () => {
      const claim = {
        id: 'claim-single',
        reviewerId: 'rev-single',
        status: QuestClaimStatus.CLAIMED,
        timeLimitMinutes: 60,
      } as any;

      const res = await service.expireSingleClaim(claim);
      expect(res.status).toBe(QuestClaimStatus.EXPIRED);
      expect(res.penaltyApplied).toBe(true);
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE reviewer_profiles'),
        [5.0, 'rev-single'],
      );
    });
  });

  describe('getMyClaims', () => {
    it('returns empty array without querying target repositories when user has no claims', async () => {
      questRepo.find.mockResolvedValue([]);

      const result = await service.getMyClaims('reviewer-1');

      expect(result).toEqual([]);
      expect(candidateRepo.createQueryBuilder).not.toHaveBeenCalled();
      expect(taskRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('enriches candidate and revalidation claims with sign, location, image, and reward metadata', async () => {
      const futureExpiry = new Date(Date.now() + 60 * 60 * 1000);
      questRepo.find.mockResolvedValue([
        {
          id: 'claim-reval-1',
          reviewerId: 'reviewer-1',
          targetType: QuestTargetType.REVALIDATION_TASK,
          targetId: 'task-1',
          status: QuestClaimStatus.CLAIMED,
          timeLimitMinutes: 120,
          claimedAt: new Date(),
          expiresAt: futureExpiry,
          completedAt: null,
          baseRewardCredits: 120,
          escalatedBonusCredits: 0,
          penaltyApplied: false,
          penaltyNotes: null,
        },
        {
          id: 'claim-cand-1',
          reviewerId: 'reviewer-1',
          targetType: QuestTargetType.CANDIDATE_VALIDATION,
          targetId: 'cand-1',
          status: QuestClaimStatus.CLAIMED,
          timeLimitMinutes: 120,
          claimedAt: new Date(),
          expiresAt: futureExpiry,
          completedAt: null,
          baseRewardCredits: 10,
          escalatedBonusCredits: 5,
          penaltyApplied: false,
          penaltyNotes: null,
        },
      ]);

      taskRepo.createQueryBuilder.mockReturnValue(
        makeQueryBuilderMock([
          {
            id: 'task-1',
            verified_sign_id: 'vsign-1',
            priority: 'HIGH',
            target_status: 'OPEN',
            urgency: 0.9,
            votes_count: 1,
            is_promoted: true,
            task_expired_at: futureExpiry,
            sign_type_id: 12,
            sign_crop_url: 'crops/reval-1.jpg',
            road_name: 'Nguyễn Huệ',
            display_address: 'Nguyễn Huệ, Phường Sài Gòn, TP. Hồ Chí Minh',
            freshness_score: 0.25,
            sign_status: 'STALE',
            last_verified_at: new Date('2026-01-01T00:00:00Z'),
            traffic_direction: 90,
            sign_code: 'P.102',
            sign_name: 'Cấm đi ngược chiều',
            sign_name_en: 'No entry',
            category_code: 'PROHIBITION',
            category_name: 'Biển báo cấm',
            category_name_en: 'Prohibition',
            latitude: 10.774,
            longitude: 106.703,
          },
        ]),
      );

      candidateRepo.createQueryBuilder.mockReturnValue(
        makeQueryBuilderMock([
          {
            id: 'cand-1',
            submission_id: 'sub-1',
            sign_crop_url: 'crops/cand-1.jpg',
            best_frame_url: 'frames/cand-1.jpg',
            confidence_score: 0.91,
            spatial_confidence: 'HIGH',
            target_status: 'IN_CONSENSUS',
            votes_count: 1,
            is_promoted: true,
            sign_type_id: 24,
            sign_code: 'W.224',
            sign_name: 'Đường người đi bộ cắt ngang',
            sign_name_en: 'Pedestrian crossing',
            category_code: 'WARNING',
            category_name: 'Biển báo nguy hiểm',
            category_name_en: 'Warning',
            latitude: 10.7769,
            longitude: 106.7009,
            estimated_distance_meters: 14.5,
            bearing_angle: 45,
            traffic_direction: 180,
          },
        ]),
      );

      const res = await service.getMyClaims('reviewer-1', {
        status: QuestClaimStatus.CLAIMED,
        latitude: 10.7769,
        longitude: 106.7009,
      });

      expect(questRepo.find).toHaveBeenCalledWith({
        where: { reviewerId: 'reviewer-1', status: QuestClaimStatus.CLAIMED },
        order: { claimedAt: 'DESC' },
      });

      expect(res).toHaveLength(2);

      expect(res[0]).toMatchObject({
        id: 'claim-reval-1',
        targetType: QuestTargetType.REVALIDATION_TASK,
        targetId: 'task-1',
        title: 'Revalidate Sign: Cấm đi ngược chiều',
        totalRewardCredits: 120,
        isExpired: false,
        verifiedSignId: 'vsign-1',
        priority: 'HIGH',
        targetStatus: 'OPEN',
        signCode: 'P.102',
        signName: 'Cấm đi ngược chiều',
        signNameEn: 'No entry',
        categoryCode: 'PROHIBITION',
        signCropUrl: 'crops/reval-1.jpg',
        displayAddress: 'Nguyễn Huệ, Phường Sài Gòn, TP. Hồ Chí Minh',
        roadName: 'Nguyễn Huệ',
        latitude: 10.774,
        longitude: 106.703,
        freshnessScore: 0.25,
        signStatus: 'STALE',
      });
      expect(res[0].remainingSeconds).toBeGreaterThan(3500);
      expect(res[0].distanceMeters).toBeGreaterThan(0);

      expect(res[1]).toMatchObject({
        id: 'claim-cand-1',
        targetType: QuestTargetType.CANDIDATE_VALIDATION,
        targetId: 'cand-1',
        title: 'Verify Đường người đi bộ cắt ngang (W.224)',
        totalRewardCredits: 15,
        isExpired: false,
        submissionId: 'sub-1',
        confidenceScore: 0.91,
        spatialConfidence: 'HIGH',
        targetStatus: 'IN_CONSENSUS',
        signCode: 'W.224',
        signName: 'Đường người đi bộ cắt ngang',
        signCropUrl: 'crops/cand-1.jpg',
        bestFrameUrl: 'frames/cand-1.jpg',
        latitude: 10.7769,
        longitude: 106.7009,
        distanceMeters: 0,
        roadName: 'Đường Lê Lợi',
        displayAddress: 'Đường Lê Lợi, Phường Bến Thành, TP. Hồ Chí Minh',
      });
      // Only candidate claim lacked displayAddress; revalidation task already had it
      expect(spatialAdminService.resolveLocation).toHaveBeenCalledTimes(1);
    });

    it('gracefully falls back when target enrichment queries fail or coordinates come from submission note', async () => {
      questRepo.find.mockResolvedValue([
        {
          id: 'claim-fallback-1',
          reviewerId: 'reviewer-1',
          targetType: QuestTargetType.CANDIDATE_VALIDATION,
          targetId: 'cand-note-1',
          status: QuestClaimStatus.EXPIRED,
          timeLimitMinutes: 120,
          claimedAt: new Date(),
          expiresAt: new Date(Date.now() - 60_000),
          completedAt: null,
          baseRewardCredits: 20,
          escalatedBonusCredits: 0,
          penaltyApplied: true,
          penaltyNotes: 'Expired',
        },
      ]);

      candidateRepo.createQueryBuilder.mockReturnValue(
        makeQueryBuilderMock([
          {
            id: 'cand-note-1',
            submission_id: 'sub-note-1',
            latitude: null,
            longitude: null,
            submission_note: 'Manual survey GPS: 10.78000, 106.69000',
          },
        ]),
      );

      const res = await service.getMyClaims('reviewer-1');

      expect(res).toHaveLength(1);
      expect(res[0]).toMatchObject({
        id: 'claim-fallback-1',
        title: 'Verify Traffic Sign Candidate',
        totalRewardCredits: 20,
        remainingSeconds: 0,
        isExpired: true,
        latitude: 10.78,
        longitude: 106.69,
        distanceMeters: null,
      });
      // Expired claims should not trigger spatial resolution calls
      expect(spatialAdminService.resolveLocation).not.toHaveBeenCalled();
    });

    it('enriches active claims with nearestLocation from closest place reverse geocoding when roadName is missing', async () => {
      const futureExpiry = new Date(Date.now() + 60 * 60 * 1000);
      questRepo.find.mockResolvedValue([
        {
          id: 'claim-active-1',
          reviewerId: 'reviewer-1',
          targetType: QuestTargetType.REVALIDATION_TASK,
          targetId: 'task-nearest-1',
          status: QuestClaimStatus.CLAIMED,
          timeLimitMinutes: 120,
          claimedAt: new Date(),
          expiresAt: futureExpiry,
          completedAt: null,
          baseRewardCredits: 120,
          escalatedBonusCredits: 0,
          penaltyApplied: false,
          penaltyNotes: null,
        },
      ]);

      taskRepo.createQueryBuilder.mockReturnValue(
        makeQueryBuilderMock([
          {
            id: 'task-nearest-1',
            verified_sign_id: 'vsign-nearest-1',
            priority: 'HIGH',
            target_status: 'EVALUATING',
            road_name: null,
            display_address: 'Phường Phú Thạnh, Thành phố Hồ Chí Minh',
            sign_code: 'P.131a',
            sign_name: 'Cấm đỗ xe',
            latitude: 10.765122,
            longitude: 106.6236,
          },
        ]),
      );

      spatialAdminService.resolveLocation.mockResolvedValue({
        roadName: null,
        communeName: 'Phường Phú Thạnh',
        provinceName: 'Thành phố Hồ Chí Minh',
        displayAddress: 'Phường Phú Thạnh, Thành phố Hồ Chí Minh',
      });

      const geocodingService = {
        reverse: jest.fn().mockResolvedValue({
          providerPlaceId: 1,
          osmType: 'node',
          osmId: 2,
          name: '',
          displayName: '186, Phan Anh, Phường Phú Thạnh, Thành phố Hồ Chí Minh, Việt Nam',
          latitude: 10.76505,
          longitude: 106.6236012,
          category: 'place',
          type: 'house',
          importance: null,
          boundingBox: null,
          address: {
            house_number: '186',
            road: 'Phan Anh',
            suburb: 'Phường Phú Thạnh',
            city: 'Thành phố Hồ Chí Minh',
          },
        }),
      } as any;

      const enrichedService = new BountyBoardService(
        questRepo,
        candidateRepo,
        taskRepo,
        profileRepo,
        paramService,
        dataSource,
        spatialAdminService,
        geocodingService,
      );

      const res = await enrichedService.getMyClaims('reviewer-1', {
        status: QuestClaimStatus.CLAIMED,
      });

      expect(res).toHaveLength(1);
      expect(geocodingService.reverse).toHaveBeenCalledWith(10.765122, 106.6236);
      expect(res[0]).toMatchObject({
        id: 'claim-active-1',
        latitude: 10.765122,
        longitude: 106.6236,
        roadName: 'Phan Anh',
        displayAddress: '186 Phan Anh, Phường Phú Thạnh, Thành phố Hồ Chí Minh',
        nearestLocation: '186 Phan Anh, Phường Phú Thạnh, Thành phố Hồ Chí Minh',
      });
    });
  });

  describe('review_round republishing', () => {
    it('filters getAvailableQuests by current review_round so prior-round voters see republished quests', async () => {
      await service.getAvailableQuests('reviewer-1', {});
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('cr.review_round = c.review_round'),
        ['reviewer-1'],
      );
    });

    it('rejects claimQuest if reviewer already voted in current reviewRound, but allows claiming in a new round', async () => {
      const reviewRepo = {
        findOne: jest.fn().mockResolvedValueOnce({ id: 'rev-row-1' }).mockResolvedValueOnce(null),
      };
      const svc = new BountyBoardService(
        questRepo,
        candidateRepo,
        taskRepo,
        profileRepo,
        paramService,
        dataSource,
        spatialAdminService,
        undefined,
        reviewRepo as any,
      );

      candidateRepo.findOne.mockResolvedValue({
        id: 'cand-round',
        status: 'PENDING_REVIEW',
        reviewRound: 2,
        bountyCredits: 15,
        submission: { surveyorId: 'surveyor-other' },
      });

      await expect(
        svc.claimQuest('reviewer-1', {
          targetType: QuestTargetType.CANDIDATE_VALIDATION,
          targetId: 'cand-round',
        }),
      ).rejects.toThrow('already voted on this candidate in the current review round');

      const claim = await svc.claimQuest('reviewer-1', {
        targetType: QuestTargetType.CANDIDATE_VALIDATION,
        targetId: 'cand-round',
      });
      expect(claim.baseRewardCredits).toBe(15);
      expect(reviewRepo.findOne).toHaveBeenCalledWith({
        where: { candidateId: 'cand-round', reviewerId: 'reviewer-1', reviewRound: 2 },
      });
    });
  });

  describe('Flow 4: WAITING_FOR_GPS quests', () => {
    it('returns WAITING_FOR_GPS candidates with GPS_ONLY verificationMode and allows GPS-less candidates when coordinates are supplied', async () => {
      dataSource.query
        .mockResolvedValueOnce([
          {
            id: 'cand-gps-1',
            submission_id: 'sub-gps-1',
            sign_crop_url: 'crops/gps-1.jpg',
            best_frame_url: 'frames/gps-1.jpg',
            confidence_score: 0.95,
            spatial_confidence: 'HIGH',
            target_status: 'WAITING_FOR_GPS',
            bounty_credits: 15,
            votes_count: 1,
            is_promoted: true,
            sign_type_id: 99,
            sign_code: 'P.140',
            sign_name: 'Biển mới',
            latitude: null,
            longitude: null,
            distance_meters: null,
          },
        ])
        .mockResolvedValueOnce([]);

      const quests = await service.getAvailableQuests('reviewer-1', {
        latitude: 10.7769,
        longitude: 106.7009,
        radiusKm: 10,
      });

      expect(dataSource.query).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining("c.status IN ('PENDING_REVIEW', 'IN_CONSENSUS', 'WAITING_FOR_GPS')"),
        [106.7009, 10.7769, 'reviewer-1', 10000],
      );
      expect(quests).toHaveLength(1);
      expect(quests[0]).toMatchObject({
        targetType: QuestTargetType.CANDIDATE_VALIDATION,
        targetId: 'cand-gps-1',
        targetStatus: 'WAITING_FOR_GPS',
        verificationMode: 'GPS_ONLY',
        requiresClassVote: false,
        requiredGpsVerifications: 3,
        signTypeId: 99,
        signCode: 'P.140',
        totalRewardCredits: 22,
      });
    });

    it('allows claiming a WAITING_FOR_GPS candidate quest', async () => {
      candidateRepo.findOne.mockResolvedValue({
        id: 'cand-gps-claim',
        status: 'WAITING_FOR_GPS',
        reviewRound: 2,
        bountyCredits: 15,
        votesCount: 0,
        submission: { surveyorId: 'surveyor-other' },
      });

      const claim = await service.claimQuest('reviewer-1', {
        targetType: QuestTargetType.CANDIDATE_VALIDATION,
        targetId: 'cand-gps-claim',
      });

      expect(claim.targetId).toBe('cand-gps-claim');
      expect(claim.baseRewardCredits).toBe(15);
    });

    it('uses dynamic reviewer.gps_verification_required_count for requiredGpsVerifications and bounty escalation', async () => {
      paramService.getNumber.mockImplementation((key: string, def: number) => {
        if (key === 'reviewer.gps_verification_required_count') return Promise.resolve(5);
        if (key === 'consensus.min_votes_required') return Promise.resolve(4);
        return Promise.resolve(def);
      });

      dataSource.query
        .mockResolvedValueOnce([
          {
            id: 'cand-gps-dyn',
            submission_id: 'sub-gps-dyn',
            sign_crop_url: 'crops/gps-dyn.jpg',
            best_frame_url: 'frames/gps-dyn.jpg',
            confidence_score: 0.95,
            spatial_confidence: 'HIGH',
            target_status: 'WAITING_FOR_GPS',
            bounty_credits: 10,
            votes_count: 3, // >= 3 but < 5 -> still escalates when threshold is 5
            is_promoted: true,
            sign_type_id: 99,
            sign_code: 'P.140',
            sign_name: 'Biển mới',
            latitude: 10.77,
            longitude: 106.7,
            distance_meters: 50,
          },
        ])
        .mockResolvedValueOnce([]);

      const quests = await service.getAvailableQuests('reviewer-1', {});
      expect(quests[0]).toMatchObject({
        targetId: 'cand-gps-dyn',
        requiredGpsVerifications: 5,
        escalatedBonusCredits: 15, // floor(3 * 0.5 * 10)
        totalRewardCredits: 25,
      });

      questRepo.find.mockResolvedValue([
        {
          id: 'claim-gps-dyn',
          reviewerId: 'reviewer-1',
          targetType: QuestTargetType.CANDIDATE_VALIDATION,
          targetId: 'cand-gps-dyn',
          status: QuestClaimStatus.CLAIMED,
          expiresAt: new Date(Date.now() + 60_000),
          baseRewardCredits: 10,
          escalatedBonusCredits: 15,
        },
      ]);
      candidateRepo.createQueryBuilder.mockReturnValue(
        makeQueryBuilderMock([
          {
            id: 'cand-gps-dyn',
            target_status: 'WAITING_FOR_GPS',
            votes_count: 3,
            is_promoted: true,
            latitude: 10.77,
            longitude: 106.7,
          },
        ]),
      );

      const myClaims = await service.getMyClaims('reviewer-1');
      expect(myClaims[0]).toMatchObject({
        id: 'claim-gps-dyn',
        verificationMode: 'GPS_ONLY',
        requiredGpsVerifications: 5,
      });
    });
  });
});
