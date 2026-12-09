import { DataSource, Repository } from 'typeorm';
import { NotificationsService } from '../../notifications/notifications.service';
import {
  CandidateStatus,
  UnverifiedSignCandidate,
} from '../../survey/infrastructure/persistence/unverified-sign-candidate.entity';
import { WalletService } from '../../wallet/application/wallet.service';
import { CandidateReview } from '../../reviews/infrastructure/persistence/candidate-review.entity';
import { ConsensusConfig } from '../infrastructure/persistence/consensus-config.entity';
import { ConsensusLog } from '../infrastructure/persistence/consensus-log.entity';
import { ConsensusService } from './consensus.service';

describe('ConsensusService', () => {
  it('binds the verified sign ID when recording a publication event', async () => {
    const configRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 1,
        approvalThreshold: 0.5,
        rejectionThreshold: -0.5,
        minVotesRequired: 1,
        alphaSmoothingFactor: 0.1,
        weightCorrect: 1.0,
        penaltyFalse: 2.0,
        minSampleBaseline: 5,
        minReliabilityThreshold: 50.0,
        consecutiveErrorLimit: 3,
        suspensionCooldownDays: 7,
        provisionalVoteWeight: 0.5,
      }),
    } as unknown as Repository<ConsensusConfig>;
    const logRepo = {
      create: jest.fn((value) => value),
      save: jest.fn(async (value) => ({ ...value, id: 'log-id' })),
    } as unknown as Repository<ConsensusLog>;
    const candidateRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 'candidate-id',
        status: CandidateStatus.PENDING_REVIEW,
        predictedSignTypeId: 10,
        signCropUrl: 'sign.jpg',
        submissionId: 'submission-id',
      }),
      update: jest.fn().mockResolvedValue(undefined),
    } as unknown as Repository<UnverifiedSignCandidate>;
    const reviewRepo = {
      find: jest.fn().mockResolvedValue([
        {
          reviewerId: 'reviewer-id',
          vote: 1,
          suggestedSignTypeId: null,
        },
        {
          reviewerId: 'reviewer-2',
          vote: -1,
          suggestedSignTypeId: null,
        },
      ]),
    } as unknown as Repository<CandidateReview>;
    const query = jest.fn(async (sql: string, params?: any[]) => {
      if (sql.includes('SELECT reliability_score')) {
        if (params?.[0] === 'reviewer-2') {
          return [{ reliability_score: 10, is_provisional: false, total_correct_votes: 10, total_false_votes: 0 }];
        }
        return [{ reliability_score: 100, is_provisional: false, total_correct_votes: 10, total_false_votes: 0 }];
      }
      if (sql.includes('candidate_geo_estimations')) {
        return [{ sign_wkt: 'POINT(106.80 10.85)', traffic_direction: 90 }];
      }
      if (sql.includes('SELECT id FROM verified_traffic_signs')) {
        return [{ id: 'verified-sign-id' }];
      }
      return [];
    });
    const wallet = {
      resolveRewardAmount: jest.fn().mockResolvedValue(5),
      creditUser: jest.fn().mockResolvedValue({ walletId: 'w-1', newBalance: 105, txId: 'tx-1' }),
    } as unknown as WalletService;
    const notifications = {
      createBulk: jest.fn().mockResolvedValue(undefined),
    } as unknown as NotificationsService;
    const dailyTasks = {
      recordVerifiedSign: jest.fn().mockResolvedValue(undefined),
    };
    const service = new ConsensusService(
      configRepo,
      logRepo,
      candidateRepo,
      reviewRepo,
      { query } as unknown as DataSource,
      wallet,
      notifications,
      undefined,
      undefined,
      dailyTasks as any,
    );

    await service.evaluate('candidate-id');

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("VALUES ($1,'PUBLISHED'"),
      ['verified-sign-id'],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE reviewer_profiles SET'),
      expect.arrayContaining([100, 1, 0, 0, true, false, 'reviewer-id']),
    );
    expect(dailyTasks.recordVerifiedSign).toHaveBeenCalledWith('reviewer-id', 'candidate-id');
    expect(dailyTasks.recordVerifiedSign).toHaveBeenCalledWith('reviewer-2', 'candidate-id');
  });

  it('resolves spatial address fields when spatialAdminService is provided', async () => {
    const configRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 1,
        approvalThreshold: 0.5,
        rejectionThreshold: -0.5,
        minVotesRequired: 1,
        alphaSmoothingFactor: 0.1,
      }),
    } as unknown as Repository<ConsensusConfig>;
    const logRepo = {
      create: jest.fn((value) => value),
      save: jest.fn(async (value) => ({ ...value, id: 'log-id' })),
    } as unknown as Repository<ConsensusLog>;
    const candidateRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 'candidate-id',
        status: CandidateStatus.PENDING_REVIEW,
        predictedSignTypeId: 10,
        signCropUrl: 'sign.jpg',
        submissionId: 'submission-id',
      }),
      update: jest.fn().mockResolvedValue(undefined),
    } as unknown as Repository<UnverifiedSignCandidate>;
    const reviewRepo = {
      find: jest.fn().mockResolvedValue([
        {
          reviewerId: 'reviewer-id',
          vote: 1,
          suggestedSignTypeId: null,
        },
      ]),
    } as unknown as Repository<CandidateReview>;
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('SELECT reliability_score')) {
        return [{ reliability_score: 1 }];
      }
      if (sql.includes('candidate_geo_estimations')) {
        return [{ sign_wkt: 'POINT(106.80 10.85)', traffic_direction: 90 }];
      }
      if (sql.includes('SELECT id FROM verified_traffic_signs')) {
        return [{ id: 'verified-sign-id' }];
      }
      return [];
    });
    const wallet = {
      resolveRewardAmount: jest.fn().mockResolvedValue(5),
      creditUser: jest.fn().mockResolvedValue(undefined),
    } as unknown as WalletService;
    const notifications = {
      createBulk: jest.fn().mockResolvedValue(undefined),
    } as unknown as NotificationsService;
    const spatialAdmin = {
      resolveLocation: jest.fn().mockResolvedValue({
        latitude: 10.85,
        longitude: 106.80,
        communeCode: '26804',
        roadName: 'Xa lộ Hà Nội',
        displayAddress: 'Xa lộ Hà Nội, Phường Long Thạnh Mỹ, Thành phố Hồ Chí Minh',
      }),
    };

    const service = new ConsensusService(
      configRepo,
      logRepo,
      candidateRepo,
      reviewRepo,
      { query } as unknown as DataSource,
      wallet,
      notifications,
      spatialAdmin as any,
    );

    await service.evaluate('candidate-id');

    expect(spatialAdmin.resolveLocation).toHaveBeenCalledWith(10.85, 106.80);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('commune_code, road_name, display_address'),
      expect.arrayContaining(['26804', 'Xa lộ Hà Nội', 'Xa lộ Hà Nội, Phường Long Thạnh Mỹ, Thành phố Hồ Chí Minh']),
    );
  });

  it('supersedes older active signs within 5 meters and completes their revalidation tasks when a new sign is approved', async () => {
    const configRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 1,
        approvalThreshold: 0.5,
        rejectionThreshold: -0.5,
        minVotesRequired: 1,
        alphaSmoothingFactor: 0.1,
      }),
    } as unknown as Repository<ConsensusConfig>;
    const logRepo = {
      create: jest.fn((value) => value),
      save: jest.fn(async (value) => ({ ...value, id: 'log-id' })),
    } as unknown as Repository<ConsensusLog>;
    const candidateRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 'candidate-id',
        status: CandidateStatus.PENDING_REVIEW,
        predictedSignTypeId: 10,
        signCropUrl: 'sign.jpg',
        submissionId: 'submission-id',
      }),
      update: jest.fn().mockResolvedValue(undefined),
    } as unknown as Repository<UnverifiedSignCandidate>;
    const reviewRepo = {
      find: jest.fn().mockResolvedValue([
        { reviewerId: 'reviewer-id', vote: 1, suggestedSignTypeId: null },
      ]),
    } as unknown as Repository<CandidateReview>;
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('SELECT reliability_score')) {
        return [{ reliability_score: 100, is_provisional: false, total_correct_votes: 10, total_false_votes: 0 }];
      }
      if (sql.includes('candidate_geo_estimations')) {
        return [{ sign_wkt: 'POINT(106.80 10.85)', traffic_direction: 90 }];
      }
      if (sql.includes('SELECT id FROM verified_traffic_signs') && !sql.includes('ST_DWithin')) {
        return [{ id: 'new-sign-id' }];
      }
      if (sql.includes('ST_DWithin')) {
        return [{ id: 'old-sign-1' }];
      }
      return [];
    });
    const wallet = {
      resolveRewardAmount: jest.fn().mockResolvedValue(5),
      creditUser: jest.fn().mockResolvedValue(undefined),
    } as unknown as WalletService;
    const notifications = {
      createBulk: jest.fn().mockResolvedValue(undefined),
    } as unknown as NotificationsService;

    const service = new ConsensusService(
      configRepo,
      logRepo,
      candidateRepo,
      reviewRepo,
      { query } as unknown as DataSource,
      wallet,
      notifications,
    );

    await service.evaluate('candidate-id');

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE verified_traffic_signs SET status = 'DECOMMISSIONED'"),
      ['old-sign-1'],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO verified_sign_history'),
      ['old-sign-1', 'Superseded by verified sign #new-sign-id'],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE revalidation_tasks SET status = 'COMPLETED' WHERE verified_sign_id = $1"),
      ['old-sign-1'],
    );
  });

  describe('Phase 4: Reviewer Reliability Formula & Governance Tests', () => {
    let service: ConsensusService;
    let query: jest.Mock;

    beforeEach(() => {
      query = jest.fn().mockResolvedValue([]);
      service = new ConsensusService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { query } as unknown as DataSource,
        {} as any,
        {} as any,
      );
    });

    it('calculates reliability formula (x*C)/(x*C + y*F) * 100 with x=1.0, y=2.0', async () => {
      // User with 4 correct votes and 2 false votes:
      // (1*4) / (1*4 + 2*2) * 100 = 4 / 8 * 100 = 50.00%
      query.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT * FROM reviewer_profiles')) {
          return [
            {
              reliability_score: 66.67,
              total_correct_votes: 3,
              total_false_votes: 2,
              consecutive_errors: 0,
              total_reviews: 5,
              correct_reviews: 3,
            },
          ];
        }
        return [];
      });

      const config: any = {
        weightCorrect: 1.0,
        penaltyFalse: 2.0,
        minSampleBaseline: 5,
        minReliabilityThreshold: 50.0,
        consecutiveErrorLimit: 3,
        suspensionCooldownDays: 7,
      };

      const result = await service.updateReviewerProfile('u-1', 1, config, 'log-1');

      expect(result.reliability_score).toBe(50.0);
      expect(result.total_correct_votes).toBe(4);
      expect(result.total_false_votes).toBe(2);
      expect(result.is_provisional).toBe(false);
      expect(result.is_review_suspended).toBe(false);
    });

    it('sets is_provisional = true when total votes < 5', async () => {
      query.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT * FROM reviewer_profiles')) {
          return [
            {
              reliability_score: 100.0,
              total_correct_votes: 2,
              total_false_votes: 0,
              consecutive_errors: 0,
              total_reviews: 2,
              correct_reviews: 2,
            },
          ];
        }
        return [];
      });

      const config: any = {
        weightCorrect: 1.0,
        penaltyFalse: 2.0,
        minSampleBaseline: 5,
        minReliabilityThreshold: 50.0,
      };

      const result = await service.updateReviewerProfile('u-1', 1, config, 'log-1');

      expect(result.total_correct_votes).toBe(3);
      expect(result.is_provisional).toBe(true);
      expect(result.is_review_suspended).toBe(false);
    });

    it('triggers automated suspension when N >= 5 and reliability < 50%', async () => {
      // Current: 3 correct, 2 false (total 5).
      // Misaligned review (aligned = 0):
      // total_false becomes 3. Total votes = 6.
      // (1*3) / (1*3 + 2*3) * 100 = 3 / 9 * 100 = 33.33% < 50%
      query.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT * FROM reviewer_profiles')) {
          return [
            {
              reliability_score: 50.0,
              total_correct_votes: 3,
              total_false_votes: 2,
              consecutive_errors: 1,
              total_reviews: 5,
              correct_reviews: 3,
            },
          ];
        }
        return [];
      });

      const config: any = {
        weightCorrect: 1.0,
        penaltyFalse: 2.0,
        minSampleBaseline: 5,
        minReliabilityThreshold: 50.0,
        consecutiveErrorLimit: 5,
      };

      const result = await service.updateReviewerProfile('u-1', 0, config, 'log-1');

      expect(result.reliability_score).toBe(33.33);
      expect(result.is_provisional).toBe(false);
      expect(result.is_review_suspended).toBe(true);
      expect(result.suspension_reason).toBe('BELOW_MIN_RELIABILITY');
    });

    it('triggers consecutive error cooldown suspension on >= 3 consecutive errors', async () => {
      // Current: 2 consecutive errors. Misaligned review -> 3 consecutive errors.
      query.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT * FROM reviewer_profiles')) {
          return [
            {
              reliability_score: 80.0,
              total_correct_votes: 8,
              total_false_votes: 1,
              consecutive_errors: 2,
              total_reviews: 9,
              correct_reviews: 8,
            },
          ];
        }
        return [];
      });

      const config: any = {
        weightCorrect: 1.0,
        penaltyFalse: 2.0,
        minSampleBaseline: 5,
        minReliabilityThreshold: 50.0,
        consecutiveErrorLimit: 3,
        suspensionCooldownDays: 7,
      };

      const result = await service.updateReviewerProfile('u-1', 0, config, 'log-1');

      expect(result.consecutive_errors).toBe(3);
      expect(result.is_review_suspended).toBe(true);
      expect(result.suspension_reason).toBe('CONSECUTIVE_ERRORS');
    });

    it('resets consecutive errors on aligned vote', async () => {
      query.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT * FROM reviewer_profiles')) {
          return [
            {
              reliability_score: 80.0,
              total_correct_votes: 8,
              total_false_votes: 1,
              consecutive_errors: 2,
              total_reviews: 9,
              correct_reviews: 8,
            },
          ];
        }
        return [];
      });

      const config: any = {
        weightCorrect: 1.0,
        penaltyFalse: 2.0,
        minSampleBaseline: 5,
        minReliabilityThreshold: 50.0,
        consecutiveErrorLimit: 3,
      };

      const result = await service.updateReviewerProfile('u-1', 1, config, 'log-1');

      expect(result.consecutive_errors).toBe(0);
      expect(result.is_review_suspended).toBe(false);
    });

    it('auto-bans provisional account when provisionalConsecutiveErrorLimit is reached', async () => {
      query.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT * FROM reviewer_profiles')) {
          return [
            {
              reliability_score: 0.0,
              total_correct_votes: 0,
              total_false_votes: 1,
              consecutive_errors: 1,
              total_reviews: 1,
              correct_reviews: 0,
            },
          ];
        }
        if (sql.includes('SELECT u.id, u.status')) {
          return [{ id: 'u-new-1', status: 'ACTIVE' }];
        }
        return [];
      });

      const config: any = {
        weightCorrect: 1.0,
        penaltyFalse: 2.0,
        minSampleBaseline: 5,
        minReliabilityThreshold: 50.0,
        consecutiveErrorLimit: 3,
        provisionalMinReliabilityThreshold: 40.0,
        provisionalConsecutiveErrorLimit: 2,
        provisionalAutoBanEnabled: true,
      };

      const result = await service.updateReviewerProfile('u-new-1', 0, config, 'log-1');

      expect(result.is_provisional).toBe(true);
      expect(result.consecutive_errors).toBe(2);
      expect(result.is_review_suspended).toBe(true);
      expect(result.suspension_reason).toBe('PROVISIONAL_AUTOBAN_CONSECUTIVE_ERRORS');
      expect(result.auto_banned).toBe(true);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("UPDATE users SET status = 'BANNED'"),
        ['u-new-1'],
      );
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO user_status_history'),
        expect.arrayContaining(['u-new-1', 'ACTIVE']),
      );
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("AUTO_BAN_PROVISIONAL_REVIEWER"),
        expect.arrayContaining(['u-new-1']),
      );
    });

    it('auto-bans provisional account when reliability drops below provisionalMinReliabilityThreshold (N >= 2)', async () => {
      // 1 correct, 1 wrong -> next wrong makes 1 correct, 2 wrong -> score = 1/(1+4) = 20% < 40%
      // Here consecutiveErrors = 1 (< provisionalConsecutiveErrorLimit = 3), so reliability threshold triggers autoban!
      query.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT * FROM reviewer_profiles')) {
          return [
            {
              reliability_score: 50.0,
              total_correct_votes: 1,
              total_false_votes: 1,
              consecutive_errors: 0,
              total_reviews: 2,
              correct_reviews: 1,
            },
          ];
        }
        if (sql.includes('SELECT u.id, u.status')) {
          return [{ id: 'u-new-2', status: 'ACTIVE' }];
        }
        return [];
      });

      const config: any = {
        weightCorrect: 1.0,
        penaltyFalse: 2.0,
        minSampleBaseline: 5,
        minReliabilityThreshold: 50.0,
        consecutiveErrorLimit: 5,
        provisionalMinReliabilityThreshold: 40.0,
        provisionalConsecutiveErrorLimit: 3,
        provisionalAutoBanEnabled: true,
      };

      const result = await service.updateReviewerProfile('u-new-2', 0, config, 'log-1');

      expect(result.is_provisional).toBe(true);
      expect(result.reliability_score).toBe(20.0);
      expect(result.is_review_suspended).toBe(true);
      expect(result.suspension_reason).toBe('PROVISIONAL_AUTOBAN_LOW_RELIABILITY');
      expect(result.auto_banned).toBe(true);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("UPDATE users SET status = 'BANNED'"),
        ['u-new-2'],
      );
    });

    it('only suspends (does not autoban) provisional account when provisionalAutoBanEnabled is false', async () => {
      query.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT * FROM reviewer_profiles')) {
          return [
            {
              reliability_score: 0.0,
              total_correct_votes: 0,
              total_false_votes: 1,
              consecutive_errors: 1,
              total_reviews: 1,
              correct_reviews: 0,
            },
          ];
        }
        return [];
      });

      const config: any = {
        weightCorrect: 1.0,
        penaltyFalse: 2.0,
        minSampleBaseline: 5,
        minReliabilityThreshold: 50.0,
        consecutiveErrorLimit: 3,
        provisionalMinReliabilityThreshold: 40.0,
        provisionalConsecutiveErrorLimit: 2,
        provisionalAutoBanEnabled: false,
      };

      const result = await service.updateReviewerProfile('u-new-3', 0, config, 'log-1');

      expect(result.is_provisional).toBe(true);
      expect(result.is_review_suspended).toBe(true);
      expect(result.suspension_reason).toBe('CONSECUTIVE_ERRORS');
      expect(result.auto_banned).toBe(false);
      expect(query).not.toHaveBeenCalledWith(
        expect.stringContaining("UPDATE users SET status = 'BANNED'"),
        expect.anything(),
      );
    });
  });

  describe('Multi-round voting & boosted bounty payouts', () => {
    it('evaluates only reviews in candidate.reviewRound and pays boosted bountyCredits', async () => {
      const configRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 1,
          approvalThreshold: 0.5,
          rejectionThreshold: -0.5,
          minVotesRequired: 1,
          alphaSmoothingFactor: 0.1,
        }),
      } as unknown as Repository<ConsensusConfig>;
      const logRepo = {
        create: jest.fn((value) => value),
        save: jest.fn(async (value) => ({ ...value, id: 'log-round-2' })),
      } as unknown as Repository<ConsensusLog>;
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-round-2',
          status: CandidateStatus.PENDING_REVIEW,
          predictedSignTypeId: 99,
          signCropUrl: 'sign.jpg',
          submissionId: 'sub-1',
          reviewRound: 2,
          bountyCredits: 15,
        }),
        update: jest.fn().mockResolvedValue(undefined),
      } as unknown as Repository<UnverifiedSignCandidate>;
      const reviewRepo = {
        find: jest.fn().mockResolvedValue([
          { reviewerId: 'rev-round-2', vote: 1, reviewRound: 2, suggestedSignTypeId: null, questClaimId: 'claim-1' },
        ]),
      } as unknown as Repository<CandidateReview>;
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('SELECT reliability_score')) {
          return [{ reliability_score: 100, is_provisional: false, total_correct_votes: 10, total_false_votes: 0 }];
        }
        if (sql.includes('candidate_geo_estimations')) {
          return [{ sign_wkt: 'POINT(106.80 10.85)', traffic_direction: 90 }];
        }
        if (sql.includes('SELECT id FROM verified_traffic_signs')) {
          return [{ id: 'vsign-round-2' }];
        }
        return [];
      });
      const wallet = {
        resolveRewardAmount: jest.fn().mockResolvedValue(5),
        creditUser: jest.fn().mockResolvedValue(undefined),
      } as unknown as WalletService;
      const notifications = {
        createBulk: jest.fn().mockResolvedValue(undefined),
      } as unknown as NotificationsService;
      const questClaimRepo = {
        find: jest.fn().mockResolvedValue([
          { id: 'claim-1', baseRewardCredits: 15, escalatedBonusCredits: 7 },
        ]),
      };

      const service = new ConsensusService(
        configRepo,
        logRepo,
        candidateRepo,
        reviewRepo,
        { query } as unknown as DataSource,
        wallet,
        notifications,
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
        undefined,
        questClaimRepo as any,
      );

      await service.evaluate('cand-round-2');

      expect(reviewRepo.find).toHaveBeenCalledWith({
        where: { candidateId: 'cand-round-2', reviewRound: 2 },
      });
      expect(wallet.creditUser).toHaveBeenCalledWith(
        'rev-round-2',
        22,
        expect.anything(),
        'consensus_log',
        'log-round-2',
        'Review reward (consensus APPROVED)',
      );
    });

    it('normalizes legacy positive rejectionThreshold so tie/weak-positive scores do not trigger REJECTED', async () => {
      const configRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 1,
          approvalThreshold: 0.7,
          rejectionThreshold: 0.3,
          minVotesRequired: 3,
          alphaSmoothingFactor: 0.1,
          weightCorrect: 1.0,
          penaltyFalse: 2.0,
          minSampleBaseline: 5,
          minReliabilityThreshold: 50.0,
          consecutiveErrorLimit: 3,
          suspensionCooldownDays: 7,
          provisionalVoteWeight: 0.5,
        }),
      } as unknown as Repository<ConsensusConfig>;
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-pos-rej',
          status: CandidateStatus.PENDING_REVIEW,
          reviewRound: 1,
        }),
        update: jest.fn().mockResolvedValue(undefined),
      } as unknown as Repository<UnverifiedSignCandidate>;
      const reviewRepo = {
        find: jest.fn().mockResolvedValue([
          { reviewerId: 'r1', vote: 1, suggestedSignTypeId: 10 },
          { reviewerId: 'r2', vote: 1, suggestedSignTypeId: 10 },
          { reviewerId: 'r3', vote: -1, suggestedSignTypeId: null },
        ]),
      } as unknown as Repository<CandidateReview>;

      const service = new ConsensusService(
        configRepo,
        { create: jest.fn(), save: jest.fn() } as unknown as Repository<ConsensusLog>,
        candidateRepo,
        reviewRepo,
        { query: jest.fn().mockResolvedValue([]) } as unknown as DataSource,
        { creditUser: jest.fn() } as unknown as WalletService,
        { create: jest.fn() } as unknown as NotificationsService,
      );

      // Weighted score = 0.5 + 0.5 - 0.5 = +0.5 (< 0.7 approval, > -0.3 normalized rejection) => stays IN_CONSENSUS
      const res = await service.evaluate('cand-pos-rej');
      expect(res).toBeNull();
      expect(candidateRepo.update).toHaveBeenCalledWith('cand-pos-rej', {
        status: CandidateStatus.IN_CONSENSUS,
      });
    });

    it('keeps WAITING_FOR_GPS candidate pending until 3 distinct reviewers verify GPS even with SINGLE_VOTE_CONSENSUS enabled', async () => {
      const configRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 1,
          approvalThreshold: 0.5,
          rejectionThreshold: -0.5,
          minVotesRequired: 1,
          alphaSmoothingFactor: 0.1,
        }),
      } as unknown as Repository<ConsensusConfig>;
      const logRepo = {
        create: jest.fn((value) => value),
        save: jest.fn(async (value) => ({ ...value, id: 'log-gps' })),
      } as unknown as Repository<ConsensusLog>;
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-wait-gps',
          status: CandidateStatus.WAITING_FOR_GPS,
          predictedSignTypeId: 99,
          selectedSignTypeId: 99,
          reviewRound: 2,
          signCropUrl: 'sign.jpg',
          submissionId: 'sub-1',
        }),
        update: jest.fn().mockResolvedValue(undefined),
      } as unknown as Repository<UnverifiedSignCandidate>;
      const reviewRepo = {
        find: jest.fn().mockResolvedValue([
          { reviewerId: 'rev-1', vote: 1, reviewRound: 2 },
          { reviewerId: 'rev-2', vote: 1, reviewRound: 2 },
        ]),
      } as unknown as Repository<CandidateReview>;
      const systemSwitchService = {
        isEnabled: jest.fn().mockResolvedValue(true),
      };

      const service = new ConsensusService(
        configRepo,
        logRepo,
        candidateRepo,
        reviewRepo,
        { query: jest.fn().mockResolvedValue([]) } as unknown as DataSource,
        { resolveRewardAmount: jest.fn(), creditUser: jest.fn() } as unknown as WalletService,
        { createBulk: jest.fn() } as unknown as NotificationsService,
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
        systemSwitchService as any,
      );

      const res = await service.evaluate('cand-wait-gps');
      expect(res).toBeNull();
      expect(candidateRepo.update).not.toHaveBeenCalled();
      expect(logRepo.save).not.toHaveBeenCalled();
    });

    it('publishes WAITING_FOR_GPS candidate directly to VERIFIED + verified_traffic_signs when 3 GPS verifications succeed and uses reviewer GPS fallback', async () => {
      const configRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 1,
          approvalThreshold: 0.5,
          rejectionThreshold: -0.5,
          minVotesRequired: 3,
          alphaSmoothingFactor: 0.1,
        }),
      } as unknown as Repository<ConsensusConfig>;
      const logRepo = {
        create: jest.fn((value) => value),
        save: jest.fn(async (value) => ({ ...value, id: 'log-gps-3' })),
      } as unknown as Repository<ConsensusLog>;
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-wait-gps-ready',
          status: CandidateStatus.WAITING_FOR_GPS,
          predictedSignTypeId: 10,
          selectedSignTypeId: 99,
          reviewRound: 2,
          bountyCredits: 15,
          signCropUrl: 'sign.jpg',
          submissionId: 'sub-gps-1',
        }),
        update: jest.fn().mockResolvedValue(undefined),
      } as unknown as Repository<UnverifiedSignCandidate>;
      const reviewRepo = {
        find: jest.fn().mockResolvedValue([
          { reviewerId: 'rev-1', vote: 1, reviewRound: 2, suggestedSignTypeId: 10 },
          { reviewerId: 'rev-2', vote: 1, reviewRound: 2, suggestedSignTypeId: 10 },
          { reviewerId: 'rev-3', vote: 1, reviewRound: 2, suggestedSignTypeId: 10 },
        ]),
      } as unknown as Repository<CandidateReview>;
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('SELECT reliability_score')) {
          return [{ reliability_score: 100, is_provisional: false, total_correct_votes: 10, total_false_votes: 0 }];
        }
        if (sql.includes('FROM candidate_geo_estimations')) {
          return []; // initially missing candidate_geo_estimations
        }
        if (sql.includes('FROM candidate_reviews') && sql.includes('reviewer_location')) {
          return [
            { lon: 106.7001, lat: 10.7761 },
            { lon: 106.7002, lat: 10.7762 },
            { lon: 106.7003, lat: 10.7763 },
          ];
        }
        if (sql.includes('SELECT id FROM verified_traffic_signs')) {
          return [{ id: 'vsign-gps-3' }];
        }
        return [];
      });
      const wallet = {
        resolveRewardAmount: jest.fn().mockResolvedValue(5),
        creditUser: jest.fn().mockResolvedValue(undefined),
      } as unknown as WalletService;
      const notifications = {
        createBulk: jest.fn().mockResolvedValue(undefined),
      } as unknown as NotificationsService;

      const service = new ConsensusService(
        configRepo,
        logRepo,
        candidateRepo,
        reviewRepo,
        { query } as unknown as DataSource,
        wallet,
        notifications,
      );

      const res = await service.evaluate('cand-wait-gps-ready');

      expect(res).toMatchObject({
        id: 'log-gps-3',
        finalOutcome: 'APPROVED',
        verifiedSignTypeId: 99,
      });
      expect(candidateRepo.update).toHaveBeenCalledWith('cand-wait-gps-ready', {
        status: CandidateStatus.VERIFIED,
      });
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO candidate_geo_estimations'),
        ['cand-wait-gps-ready', 106.7002, 10.7762, null],
      );
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO verified_traffic_signs'),
        [99, 'cand-wait-gps-ready', 106.7002, 10.7762, null, null, 'sign.jpg', null, null, null],
      );
      expect(wallet.creditUser).toHaveBeenCalledTimes(3);
    });

    it('uses parameterized reviewer.gps_verification_required_count from SystemParametersService for WAITING_FOR_GPS consensus', async () => {
      const configRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 1,
          approvalThreshold: 0.5,
          rejectionThreshold: -0.5,
          minVotesRequired: 3,
          gpsVerificationRequiredCount: 3,
          alphaSmoothingFactor: 0.1,
        }),
      } as unknown as Repository<ConsensusConfig>;
      const logRepo = {
        create: jest.fn((value) => value),
        save: jest.fn(async (value) => ({ ...value, id: 'log-gps-param' })),
      } as unknown as Repository<ConsensusLog>;
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-wait-gps-param',
          status: CandidateStatus.WAITING_FOR_GPS,
          predictedSignTypeId: 10,
          selectedSignTypeId: 99,
          reviewRound: 2,
          bountyCredits: 15,
          signCropUrl: 'sign.jpg',
          submissionId: 'sub-gps-param',
        }),
        update: jest.fn().mockResolvedValue(undefined),
      } as unknown as Repository<UnverifiedSignCandidate>;
      const reviewRepo = {
        find: jest.fn().mockResolvedValue([
          { reviewerId: 'rev-1', vote: 1, reviewRound: 2, suggestedSignTypeId: null },
          { reviewerId: 'rev-2', vote: 1, reviewRound: 2, suggestedSignTypeId: null },
          { reviewerId: 'rev-3', vote: 1, reviewRound: 2, suggestedSignTypeId: null },
        ]),
      } as unknown as Repository<CandidateReview>;
      const paramService = {
        getNumber: jest.fn(async (key: string, def: number) =>
          key === 'reviewer.gps_verification_required_count' ? 4 : def,
        ),
        getBoolean: jest.fn().mockResolvedValue(false),
      };
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('SELECT reliability_score')) {
          return [{ reliability_score: 100, is_provisional: false, total_correct_votes: 10, total_false_votes: 0 }];
        }
        if (sql.includes('FROM candidate_geo_estimations')) {
          return [{ lat: 10.7762, lon: 106.7002 }];
        }
        if (sql.includes('SELECT id FROM verified_traffic_signs')) {
          return [{ id: 'vsign-gps-param' }];
        }
        return [];
      });

      const service = new ConsensusService(
        configRepo,
        logRepo,
        candidateRepo,
        reviewRepo,
        { query } as unknown as DataSource,
        { resolveRewardAmount: jest.fn().mockResolvedValue(5), creditUser: jest.fn() } as unknown as WalletService,
        { createBulk: jest.fn() } as unknown as NotificationsService,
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
        paramService as any,
      );

      // 3 distinct reviews is still below configured threshold 4 -> remains pending
      const pendingRes = await service.evaluate('cand-wait-gps-param');
      expect(pendingRes).toBeNull();
      expect(logRepo.save).not.toHaveBeenCalled();

      // 4th distinct review reaches configured threshold 4 -> approves
      (reviewRepo.find as jest.Mock).mockResolvedValueOnce([
        { reviewerId: 'rev-1', vote: 1, reviewRound: 2, suggestedSignTypeId: null },
        { reviewerId: 'rev-2', vote: 1, reviewRound: 2, suggestedSignTypeId: null },
        { reviewerId: 'rev-3', vote: 1, reviewRound: 2, suggestedSignTypeId: null },
        { reviewerId: 'rev-4', vote: 1, reviewRound: 2, suggestedSignTypeId: null },
      ]);

      const approvedRes = await service.evaluate('cand-wait-gps-param');
      expect(approvedRes).toMatchObject({
        id: 'log-gps-param',
        finalOutcome: 'APPROVED',
        calculatedScore: 4,
      });
    });

    it('releases open reports onto the bounty board when a provisional reviewer is auto-banned', async () => {
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('SELECT * FROM reviewer_profiles')) {
          return [
            {
              reliability_score: 0.0,
              total_correct_votes: 0,
              total_false_votes: 1,
              consecutive_errors: 1,
              total_reviews: 1,
              correct_reviews: 0,
            },
          ];
        }
        if (sql.includes('SELECT u.id, u.status')) {
          return [{ id: 'u-autoban-1', status: 'ACTIVE' }];
        }
        return [];
      });
      const moderationService = {
        releaseReportsForBannedUsers: jest.fn().mockResolvedValue({
          rejectedReports: 1,
          createdBountyCandidates: 1,
        }),
      };

      const service = new ConsensusService(
        { findOne: jest.fn() } as any,
        { create: jest.fn(), save: jest.fn() } as any,
        { findOne: jest.fn(), update: jest.fn() } as any,
        { find: jest.fn() } as any,
        { query } as unknown as DataSource,
        { resolveRewardAmount: jest.fn(), creditUser: jest.fn() } as unknown as WalletService,
        { create: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService,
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
        undefined,
        undefined,
        moderationService as any,
      );

      const result = await service.updateReviewerProfile(
        'u-autoban-1',
        0,
        {
          weightCorrect: 1.0,
          penaltyFalse: 2.0,
          minSampleBaseline: 5,
          minReliabilityThreshold: 50.0,
          consecutiveErrorLimit: 3,
          provisionalMinReliabilityThreshold: 40.0,
          provisionalConsecutiveErrorLimit: 2,
          provisionalAutoBanEnabled: true,
        } as any,
        'log-autoban-1',
      );

      expect(result.auto_banned).toBe(true);
      expect(moderationService.releaseReportsForBannedUsers).toHaveBeenCalledWith(
        ['u-autoban-1'],
        { reason: expect.stringContaining('Tự động khóa tài khoản mới') },
      );
    });
  });

  describe('revalidation CHANGED AI-pipeline linkage', () => {
    it('decommissions the linked expired revalidation sign and completes its revalidation task when replacement candidate is approved', async () => {
      const configRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 1,
          approvalThreshold: 0.5,
          rejectionThreshold: -0.5,
          minVotesRequired: 1,
          alphaSmoothingFactor: 0.1,
        }),
      } as unknown as Repository<ConsensusConfig>;
      const logRepo = {
        create: jest.fn((value) => value),
        save: jest.fn(async (value) => ({ ...value, id: 'log-reval-approve' })),
      } as unknown as Repository<ConsensusLog>;
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-reval-1',
          status: CandidateStatus.PENDING_REVIEW,
          predictedSignTypeId: 42,
          reviewRound: 1,
          bountyCredits: 10,
          signCropUrl: 'stm-sign-crops/revalidation/task-1/new-sign.jpg',
          submissionId: 'sub-reval-changed-1',
        }),
        update: jest.fn().mockResolvedValue(undefined),
      } as unknown as Repository<UnverifiedSignCandidate>;
      const reviewRepo = {
        find: jest.fn().mockResolvedValue([
          { reviewerId: 'rev-1', vote: 1, reviewRound: 1, suggestedSignTypeId: 42 },
        ]),
      } as unknown as Repository<CandidateReview>;
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('SELECT reliability_score')) {
          return [{ reliability_score: 100, is_provisional: false, total_correct_votes: 10, total_false_votes: 0 }];
        }
        if (sql.includes('FROM candidate_geo_estimations')) {
          return [{ sign_wkt: 'POINT(106.7009 10.77689)', traffic_direction: 90, cardinal_direction: 'E' }];
        }
        if (sql.includes('SELECT id FROM verified_traffic_signs WHERE origin_candidate_id=$1')) {
          return [{ id: 'new-vsign-1' }];
        }
        if (sql.includes('FROM revalidation_evidences ev') && sql.includes('ev.submission_id = $1')) {
          return [{ id: 'old-expired-sign-1', task_id: 'reval-task-1' }];
        }
        return [];
      });
      const questClaimRepo = {
        find: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue(undefined),
      };

      const service = new ConsensusService(
        configRepo,
        logRepo,
        candidateRepo,
        reviewRepo,
        { query } as unknown as DataSource,
        { resolveRewardAmount: jest.fn().mockResolvedValue(5), creditUser: jest.fn().mockResolvedValue(undefined) } as unknown as WalletService,
        { createBulk: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService,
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
        undefined,
        questClaimRepo as any,
      );

      const res = await service.evaluate('cand-reval-1');

      expect(res).toMatchObject({ id: 'log-reval-approve', finalOutcome: 'APPROVED' });
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("UPDATE verified_traffic_signs SET status = 'DECOMMISSIONED', freshness_score = 0"),
        ['old-expired-sign-1'],
      );
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("INSERT INTO sign_lifecycle_events (verified_sign_id, event_type, note) VALUES ($1, 'DECOMMISSIONED', $2)"),
        ['old-expired-sign-1', 'Revalidation CHANGED via AI pipeline: superseded by verified sign #new-vsign-1'],
      );
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO verified_sign_history'),
        ['old-expired-sign-1', 'REVALIDATION_CHANGED_SUPERSEDED'],
      );
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("UPDATE revalidation_tasks SET status = 'COMPLETED' WHERE verified_sign_id = $1"),
        ['old-expired-sign-1'],
      );
      expect(questClaimRepo.update).toHaveBeenCalled();
    });

    it('reopens linked EVALUATING revalidation task back to OPEN when candidate is rejected', async () => {
      const configRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 1,
          approvalThreshold: 0.5,
          rejectionThreshold: -0.5,
          minVotesRequired: 1,
          alphaSmoothingFactor: 0.1,
        }),
      } as unknown as Repository<ConsensusConfig>;
      const logRepo = {
        create: jest.fn((value) => value),
        save: jest.fn(async (value) => ({ ...value, id: 'log-reval-reject' })),
      } as unknown as Repository<ConsensusLog>;
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-reval-reject-1',
          status: CandidateStatus.PENDING_REVIEW,
          predictedSignTypeId: 42,
          reviewRound: 1,
          bountyCredits: 10,
          signCropUrl: 'stm-sign-crops/revalidation/task-1/bad-sign.jpg',
          submissionId: 'sub-reval-rejected-1',
        }),
        update: jest.fn().mockResolvedValue(undefined),
      } as unknown as Repository<UnverifiedSignCandidate>;
      const reviewRepo = {
        find: jest.fn().mockResolvedValue([
          { reviewerId: 'rev-1', vote: -1, reviewRound: 1, suggestedSignTypeId: null },
        ]),
      } as unknown as Repository<CandidateReview>;
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('SELECT reliability_score')) {
          return [{ reliability_score: 100, is_provisional: false, total_correct_votes: 10, total_false_votes: 0 }];
        }
        return [];
      });

      const service = new ConsensusService(
        configRepo,
        logRepo,
        candidateRepo,
        reviewRepo,
        { query } as unknown as DataSource,
        { resolveRewardAmount: jest.fn().mockResolvedValue(3), creditUser: jest.fn().mockResolvedValue(undefined) } as unknown as WalletService,
        { createBulk: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService,
      );

      const res = await service.evaluate('cand-reval-reject-1');

      expect(res).toMatchObject({ id: 'log-reval-reject', finalOutcome: 'REJECTED' });
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("UPDATE revalidation_tasks rt"),
        ['sub-reval-rejected-1'],
      );
    });
  });

  describe('surveyor reliability score updates', () => {
    it('deducts 0.1 from surveyor reliability score when a sign candidate is rejected by 3 reviewers', async () => {
      const configRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 1,
          approvalThreshold: 0.5,
          rejectionThreshold: -0.5,
          minVotesRequired: 3,
          alphaSmoothingFactor: 0.1,
          weightCorrect: 1.0,
          penaltyFalse: 2.0,
          minSampleBaseline: 5,
          minReliabilityThreshold: 50.0,
          consecutiveErrorLimit: 3,
          suspensionCooldownDays: 7,
          provisionalVoteWeight: 1.0,
        }),
      } as unknown as Repository<ConsensusConfig>;
      const logRepo = {
        create: jest.fn((value) => value),
        save: jest.fn(async (value) => ({ ...value, id: 'log-reject-3' })),
      } as unknown as Repository<ConsensusLog>;
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-reject-3',
          status: CandidateStatus.PENDING_REVIEW,
          predictedSignTypeId: 10,
          reviewRound: 1,
          bountyCredits: 10,
          signCropUrl: 'sign.jpg',
          submissionId: 'sub-surveyor-1',
        }),
        update: jest.fn().mockResolvedValue(undefined),
      } as unknown as Repository<UnverifiedSignCandidate>;
      const reviewRepo = {
        find: jest.fn().mockResolvedValue([
          { reviewerId: 'rev-1', vote: -1, reviewRound: 1, suggestedSignTypeId: null },
          { reviewerId: 'rev-2', vote: -1, reviewRound: 1, suggestedSignTypeId: null },
          { reviewerId: 'rev-3', vote: -1, reviewRound: 1, suggestedSignTypeId: null },
        ]),
      } as unknown as Repository<CandidateReview>;
      const submissionRepo = {
        findOne: jest.fn().mockResolvedValue({ surveyorId: 'surveyor-1' }),
      } as any;
      const surveyorProfile = {
        userId: 'surveyor-1',
        reliabilityScore: 0.8,
        totalVerifiedSigns: 2,
      };
      const surveyorProfileRepo = {
        findOne: jest.fn().mockResolvedValue(surveyorProfile),
        save: jest.fn(async (p) => p),
      } as any;
      const surveyorReputationRepo = {
        create: jest.fn((v) => v),
        save: jest.fn(async (v) => v),
      } as any;
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('SELECT reliability_score')) {
          return [{ reliability_score: 100, is_provisional: false, total_correct_votes: 10, total_false_votes: 0 }];
        }
        return [];
      });

      const service = new ConsensusService(
        configRepo,
        logRepo,
        candidateRepo,
        reviewRepo,
        { query } as unknown as DataSource,
        { resolveRewardAmount: jest.fn().mockResolvedValue(3), creditUser: jest.fn().mockResolvedValue(undefined) } as unknown as WalletService,
        { createBulk: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        submissionRepo,
        surveyorProfileRepo,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        surveyorReputationRepo,
      );

      await service.evaluate('cand-reject-3');

      expect(surveyorProfile.reliabilityScore).toBe(0.7);
      expect(surveyorProfileRepo.save).toHaveBeenCalledWith(expect.objectContaining({ userId: 'surveyor-1', reliabilityScore: 0.7 }));
      expect(surveyorReputationRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          surveyorId: 'surveyor-1',
          previousScore: 0.8,
          newScore: 0.7,
          delta: -0.1,
          changeReason: 'VALIDATION_SIGN_REJECTED',
          referenceEntityType: 'unverified_sign_candidates',
          referenceEntityId: 'cand-reject-3',
        }),
      );
    });

    it('adds 0.2 (clamped at 1.0) to surveyor reliability score when a sign candidate is verified by reviewers', async () => {
      const configRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 1,
          approvalThreshold: 0.5,
          rejectionThreshold: -0.5,
          minVotesRequired: 3,
          alphaSmoothingFactor: 0.1,
          weightCorrect: 1.0,
          penaltyFalse: 2.0,
          minSampleBaseline: 5,
          minReliabilityThreshold: 50.0,
          consecutiveErrorLimit: 3,
          suspensionCooldownDays: 7,
          provisionalVoteWeight: 1.0,
        }),
      } as unknown as Repository<ConsensusConfig>;
      const logRepo = {
        create: jest.fn((value) => value),
        save: jest.fn(async (value) => ({ ...value, id: 'log-approve-3' })),
      } as unknown as Repository<ConsensusLog>;
      const candidateRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'cand-approve-3',
          status: CandidateStatus.PENDING_REVIEW,
          predictedSignTypeId: 10,
          reviewRound: 1,
          bountyCredits: 10,
          signCropUrl: 'sign.jpg',
          submissionId: 'sub-surveyor-2',
        }),
        update: jest.fn().mockResolvedValue(undefined),
      } as unknown as Repository<UnverifiedSignCandidate>;
      const reviewRepo = {
        find: jest.fn().mockResolvedValue([
          { reviewerId: 'rev-1', vote: 1, reviewRound: 1, suggestedSignTypeId: null },
          { reviewerId: 'rev-2', vote: 1, reviewRound: 1, suggestedSignTypeId: null },
          { reviewerId: 'rev-3', vote: 1, reviewRound: 1, suggestedSignTypeId: null },
        ]),
      } as unknown as Repository<CandidateReview>;
      const submissionRepo = {
        findOne: jest.fn().mockResolvedValue({ surveyorId: 'surveyor-2' }),
      } as any;
      const surveyorProfile = {
        userId: 'surveyor-2',
        reliabilityScore: 0.75,
        totalVerifiedSigns: 4,
      };
      const surveyorProfileRepo = {
        findOne: jest.fn().mockResolvedValue(surveyorProfile),
        save: jest.fn(async (p) => p),
      } as any;
      const surveyorReputationRepo = {
        create: jest.fn((v) => v),
        save: jest.fn(async (v) => v),
      } as any;
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('SELECT reliability_score')) {
          return [{ reliability_score: 100, is_provisional: false, total_correct_votes: 10, total_false_votes: 0 }];
        }
        if (sql.includes('candidate_geo_estimations')) {
          return [{ sign_wkt: 'POINT(106.80 10.85)', traffic_direction: 90 }];
        }
        if (sql.includes('SELECT id FROM verified_traffic_signs')) {
          return [{ id: 'verified-sign-2' }];
        }
        return [];
      });

      const service = new ConsensusService(
        configRepo,
        logRepo,
        candidateRepo,
        reviewRepo,
        { query } as unknown as DataSource,
        { resolveRewardAmount: jest.fn().mockResolvedValue(5), creditUser: jest.fn().mockResolvedValue(undefined) } as unknown as WalletService,
        { createBulk: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        submissionRepo,
        surveyorProfileRepo,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        surveyorReputationRepo,
      );

      await service.evaluate('cand-approve-3');

      expect(surveyorProfile.reliabilityScore).toBe(0.95);
      expect(surveyorProfile.totalVerifiedSigns).toBe(5);
      expect(surveyorReputationRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          surveyorId: 'surveyor-2',
          previousScore: 0.75,
          newScore: 0.95,
          delta: 0.2,
          changeReason: 'VALIDATION_SIGN_VERIFIED',
          referenceEntityType: 'unverified_sign_candidates',
          referenceEntityId: 'cand-approve-3',
        }),
      );
    });
  });
});
