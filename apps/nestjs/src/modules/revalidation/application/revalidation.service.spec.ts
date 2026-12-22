import { HttpStatus } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { MinioStorageService } from '../../../integrations/minio/minio-storage.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { TransactionType } from '../../wallet/infrastructure/persistence/credit-transaction.entity';
import { WalletService } from '../../wallet/application/wallet.service';
import { RevalidationDecision } from '../infrastructure/persistence/revalidation-decision.entity';
import { RevalidationEvidence } from '../infrastructure/persistence/revalidation-evidence.entity';
import {
  RevalidationTask,
  TaskPriority,
  TaskStatus,
} from '../infrastructure/persistence/revalidation-task.entity';
import { QuestClaimStatus, QuestTargetType } from '../../reviews/infrastructure/persistence/reviewer-quest-claim.entity';
import { RevalidationService } from './revalidation.service';

describe('RevalidationService', () => {
  it('binds evidence IDs as an array when loading final decisions', async () => {
    const task = {
      id: 'task-id',
      verifiedSignId: 'verified-sign-id',
      status: TaskStatus.OPEN,
      rewardCredits: 10,
    } as RevalidationTask;
    const tasks = {
      findOne: jest.fn().mockResolvedValue(task),
      save: jest.fn(async (value) => value),
    } as unknown as Repository<RevalidationTask>;
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('SELECT verified_sign_id') && sql.includes('FROM revalidation_tasks')) {
        return [{ verified_sign_id: 'verified-sign-id' }];
      }
      if (sql.includes('FROM verified_traffic_signs') && sql.includes('FOR UPDATE')) {
        return [{ id: 'verified-sign-id' }];
      }
      if (sql.includes('FROM revalidation_tasks') && sql.includes('FOR UPDATE')) {
        return [{ id: 'task-id', verified_sign_id: 'verified-sign-id', reward_credits: 10, status: TaskStatus.OPEN }];
      }
      if (sql.includes('FROM revalidation_evidences')) {
        return [{ id: 'evidence-id', user_id: 'surveyor-id' }];
      }
      if (sql.includes('SELECT decision, reviewer_id, evidence_id')) {
        return [
          {
            decision: 'UNCHANGED',
            reviewer_id: 'reviewer-id',
            evidence_id: 'evidence-id',
          },
        ];
      }
      return [];
    });
    const dataSource = {
      query,
      transaction: jest.fn((callback: any) => callback({ query })),
    } as unknown as DataSource;
    const wallet = {
      resolveRewardAmount: jest.fn().mockResolvedValue(10),
      creditUser: jest.fn().mockResolvedValue(undefined),
    } as unknown as WalletService;
    const notifications = {
      createBulk: jest.fn().mockResolvedValue(undefined),
    } as unknown as NotificationsService;
    const service = new RevalidationService(
      tasks,
      {} as Repository<RevalidationEvidence>,
      {} as Repository<RevalidationDecision>,
      dataSource,
      {} as MinioStorageService,
      wallet,
      notifications,
    );

    await service.finalizeTask('task-id', 'staff-id');

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('evidence_id = ANY($1)'),
      [['evidence-id']],
    );
  });

  describe('createOrEscalateDisputeTask', () => {
    it('creates a new high-priority OPEN revalidation task when none exists', async () => {
      const tasks = {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn((val) => ({ ...val, id: 'new-dispute-task-id' })),
        save: jest.fn(async (val) => val),
      } as unknown as Repository<RevalidationTask>;

      const query = jest.fn().mockResolvedValue([]);
      const service = new RevalidationService(
        tasks,
        {} as Repository<RevalidationEvidence>,
        {} as Repository<RevalidationDecision>,
        { query } as unknown as DataSource,
        {} as MinioStorageService,
        {} as WalletService,
        {} as NotificationsService,
      );

      const task = await service.createOrEscalateDisputeTask(
        'sign-123',
        'user-456',
        'evidence/dispute.jpg',
        { latitude: 10.77, longitude: 106.69 },
        'Sign missing',
      );

      expect(task.id).toBe('new-dispute-task-id');
      expect(task.verifiedSignId).toBe('sign-123');
      expect(task.priority).toBe('HIGH');
      expect(task.urgency).toBe(1.0);
      expect(task.rewardCredits).toBe(15);
      expect(task.status).toBe('OPEN');
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO revalidation_evidences'),
        expect.arrayContaining(['new-dispute-task-id', 'user-456', 'https://s3.signmap.site/stm-sign-crops/evidence/dispute.jpg', 106.69, 10.77]),
      );
    });

    it('escalates an existing open task to HIGH priority and 15 credits', async () => {
      const existingTask = {
        id: 'existing-task-id',
        verifiedSignId: 'sign-123',
        priority: 'LOW',
        rewardCredits: 10,
        status: TaskStatus.OPEN,
      } as RevalidationTask;

      const tasks = {
        findOne: jest.fn().mockResolvedValue(existingTask),
        save: jest.fn(async (val) => val),
      } as unknown as Repository<RevalidationTask>;

      const service = new RevalidationService(
        tasks,
        {} as Repository<RevalidationEvidence>,
        {} as Repository<RevalidationDecision>,
        {} as DataSource,
        {} as MinioStorageService,
        {} as WalletService,
        {} as NotificationsService,
      );

      const task = await service.createOrEscalateDisputeTask('sign-123', 'user-456');

      expect(task.id).toBe('existing-task-id');
      expect(task.priority).toBe('HIGH');
      expect(task.urgency).toBe(1.0);
      expect(task.rewardCredits).toBe(15);
      expect(tasks.save).toHaveBeenCalledWith(existingTask);
    });

    it('dispatches missing sign notifications to surveyors when dispute task is created', async () => {
      const tasks = {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn((val) => ({ ...val, id: 'new-dispute-task-id' })),
        save: jest.fn(async (val) => val),
      } as unknown as Repository<RevalidationTask>;

      const query = jest.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('FROM surveyor_profiles')) {
          return [{ user_id: 'surveyor-1' }, { user_id: 'surveyor-2' }];
        }
        return [];
      });
      const notifications = {
        createBulk: jest.fn().mockResolvedValue([]),
      } as unknown as NotificationsService;

      const service = new RevalidationService(
        tasks,
        {} as Repository<RevalidationEvidence>,
        {} as Repository<RevalidationDecision>,
        {
          query,
          transaction: jest.fn((callback: any) => callback({ query })),
        } as unknown as DataSource,
        {} as MinioStorageService,
        {} as WalletService,
        notifications,
      );

      await service.createOrEscalateDisputeTask('sign-missing-123', 'user-456');

      expect(notifications.createBulk).toHaveBeenCalledWith([
        expect.objectContaining({
          userId: 'surveyor-1',
          type: 'SIGN_MISSING_DISPATCH',
          relatedEntityId: 'new-dispute-task-id',
        }),
        expect.objectContaining({
          userId: 'surveyor-2',
          type: 'SIGN_MISSING_DISPATCH',
          relatedEntityId: 'new-dispute-task-id',
        }),
      ]);
    });
  });

  describe('submitEvidence (Scenario #3 guardrails)', () => {
    function proximityHarness(
      distanceMeters: number,
      recentCount = 0,
      lockedStatus: TaskStatus = TaskStatus.OPEN,
    ) {
      const task = { id: 'task-id', verifiedSignId: 'sign-id', status: TaskStatus.OPEN, freshnessRuleId: null } as RevalidationTask;
      const tasks = { findOne: jest.fn().mockResolvedValue(task), save: jest.fn(async (v: any) => v) } as unknown as Repository<RevalidationTask>;
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('ST_DistanceSphere')) return [{ distance_meters: distanceMeters }];
        if (sql.includes('COUNT(*)' )) return [{ cnt: recentCount }];
        if (sql.includes('FROM revalidation_tasks') && sql.includes('FOR UPDATE')) return [{ status: lockedStatus }];
        return [];
      });
      const dataSource = {
        query,
        transaction: jest.fn((callback: any) => callback({ query })),
      } as unknown as DataSource;
      const service = new RevalidationService(
        tasks,
        { findOne: jest.fn().mockResolvedValue(null) } as unknown as Repository<RevalidationEvidence>,
        {} as Repository<RevalidationDecision>,
        dataSource,
        {} as MinioStorageService,
        {} as WalletService,
        {} as NotificationsService,
      );
      return { service, tasks, query, dataSource };
    }

    it('accepts evidence within the proximity guardrail and flips the task to EVALUATING', async () => {
      const { service, query } = proximityHarness(35.5);
      const result = await service.submitEvidence('task-id', 'surveyor-id', { latitude: 21.02851, longitude: 105.83419, mediaUrl: 'revalidation/task-id/fresh.jpg' });
      expect(result.distanceMeters).toBe(35.5);
      expect(result).toMatchObject({ maxProximityMeters: 50, dailySubmissionLimit: 3, remainingDailySubmissions: 2 });
      expect(query).toHaveBeenCalledWith(expect.stringContaining('ST_SetSRID(ST_MakePoint($1, $2), 4326)'), [105.83419, 21.02851, 'task-id']);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("SET status = 'EVALUATING'"),
        ['task-id'],
      );
    });

    it('accepts evidence within proximity guardrail with evidenceType REMOVED', async () => {
      const { service, query } = proximityHarness(20);
      const result = await service.submitEvidence('task-id', 'surveyor-id', {
        latitude: 21.02851,
        longitude: 105.83419,
        mediaUrl: 'revalidation/task-id/removed.jpg',
        evidenceType: 'REMOVED',
      });
      expect(result.evidenceType).toBe('REMOVED');
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('evidence_type'),
        expect.arrayContaining(['REMOVED']),
      );
    });

    it('records on-site live capture metadata (isLiveCapture, accuracyMeters, headingDegrees)', async () => {
      const { service, query } = proximityHarness(15.2);
      const result = await service.submitEvidence('task-id', 'surveyor-id', {
        latitude: 21.02851,
        longitude: 105.83419,
        mediaUrl: 'revalidation/task-id/live-camera.jpg',
        isLiveCapture: true,
        accuracyMeters: 4.8,
        headingDegrees: 180,
      });

      expect(result.isLiveCapture).toBe(true);
      expect(result.accuracyMeters).toBe(4.8);
      expect(result.headingDegrees).toBe(180);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('is_live_capture'),
        expect.arrayContaining([true, 4.8, 180]),
      );
    });

    it('accepts evidence within proximity guardrail with evidenceType CHANGED', async () => {
      const { service, query } = proximityHarness(20);
      const result = await service.submitEvidence('task-id', 'surveyor-id', {
        latitude: 21.02851,
        longitude: 105.83419,
        mediaUrl: 'revalidation/task-id/changed.jpg',
        evidenceType: 'CHANGED',
      });
      expect(result.evidenceType).toBe('CHANGED');
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('evidence_type'),
        expect.arrayContaining(['CHANGED']),
      );
    });

    it('accepts STILL_ACTIVE (no change) evidence without mediaUrl or uploaded file', async () => {
      const { service, query } = proximityHarness(15);
      const result = await service.submitEvidence('task-id', 'surveyor-id', {
        latitude: 21.02851,
        longitude: 105.83419,
        evidenceType: 'STILL_ACTIVE',
      });
      expect(result.evidenceType).toBe('STILL_ACTIVE');
      expect(result.mediaUrl).toBeNull();
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO revalidation_evidences'),
        expect.arrayContaining(['task-id', 'surveyor-id', null, 'STILL_ACTIVE']),
      );
    });

    it('accepts REMOVED evidence without mediaUrl or uploaded file', async () => {
      const { service, query } = proximityHarness(15);
      const result = await service.submitEvidence('task-id', 'surveyor-id', {
        latitude: 21.02851,
        longitude: 105.83419,
        evidenceType: 'REMOVED',
      });
      expect(result.evidenceType).toBe('REMOVED');
      expect(result.mediaUrl).toBeNull();
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO revalidation_evidences'),
        expect.arrayContaining(['task-id', 'surveyor-id', null, 'REMOVED']),
      );
    });

    it('rejects CHANGED evidence without mediaUrl or uploaded file', async () => {
      const { service } = proximityHarness(15);
      await expect(
        service.submitEvidence('task-id', 'surveyor-id', {
          latitude: 21.02851,
          longitude: 105.83419,
          evidenceType: 'CHANGED',
        }),
      ).rejects.toThrow('Provide mediaUrl or upload a file');
    });

    it('rejects evidence farther than the max proximity', async () => {
      const { service } = proximityHarness(142);
      await expect(service.submitEvidence('task-id', 'surveyor-id', { latitude: 21.02851, longitude: 105.83419 }))
        .rejects.toThrow('Submitted evidence is too far from target sign (distance: 142m, max allowed: 50m)');
    });

    it('Scenario DS-03b: rejects evidence 120m away when max limit is 50m with meaningful error', async () => {
      const { service } = proximityHarness(120);
      await expect(service.submitEvidence('task-id', 'surveyor-id', { latitude: 21.02851, longitude: 105.83419, mediaUrl: 'revalidation/task-id/outside.jpg' }))
        .rejects.toThrow('Submitted evidence is too far from target sign (distance: 120m, max allowed: 50m)');
    });

    it('Scenario DS-03c: detects ambiguous signs within 50m and requires human confirmation', async () => {
      const task = { id: 'task-id', verifiedSignId: 'sign-1', status: TaskStatus.OPEN, freshnessRuleId: null } as RevalidationTask;
      const tasks = { findOne: jest.fn().mockResolvedValue(task) } as unknown as Repository<RevalidationTask>;
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('ST_DistanceSphere') && sql.includes('revalidation_tasks')) return [{ distance_meters: 10 }];
        if (sql.includes('SELECT id, sign_type_id FROM verified_traffic_signs')) return [{ id: 'sign-1', sign_type_id: 42 }];
        if (sql.includes('vts.sign_type_id = $4') && sql.includes('ST_DWithin')) {
          return [{ id: 'sign-2', sign_code: 'P.102', sign_type_id: 42, distance_meters: 25.0 }];
        }
        if (sql.includes('COUNT(*)')) return [{ cnt: 0 }];
        return [];
      });
      const dataSource = { query, transaction: jest.fn() } as unknown as DataSource;
      const service = new RevalidationService(
        tasks,
        { findOne: jest.fn().mockResolvedValue({ id: 'ev-id', taskId: 'task-id', userId: 'surveyor-id' }) } as any,
        {} as any,
        dataSource,
        {} as any,
        {} as any,
        {} as any,
      );

      // Without confirmation -> throws CONFLICT
      await expect(
        service.submitEvidence('task-id', 'surveyor-id', {
          latitude: 21.02851,
          longitude: 105.83419,
          mediaUrl: 'revalidation/task-id/ambiguous.jpg',
        }),
      ).rejects.toMatchObject({
        status: HttpStatus.CONFLICT,
        response: expect.objectContaining({
          error: 'AMBIGUOUS_TARGET_SIGN',
          candidates: expect.arrayContaining([
            expect.objectContaining({ id: 'sign-1', distanceMeters: 10 }),
            expect.objectContaining({ id: 'sign-2', distanceMeters: 25 }),
          ]),
        }),
      });

      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('LEFT JOIN traffic_sign_types tst ON tst.id = vts.sign_type_id'),
        expect.any(Array),
      );

      // With explicit confirmation -> succeeds
      const txQuery = jest.fn(async (sql: string) => {
        if (sql.includes('FROM revalidation_tasks') && sql.includes('FOR UPDATE')) return [{ status: TaskStatus.OPEN }];
        if (sql.includes('COUNT(*)')) return [{ cnt: 0 }];
        return [];
      });
      dataSource.transaction = jest.fn((cb: any) => cb({ query: txQuery }));

      const confirmedResult = await service.submitEvidence('task-id', 'surveyor-id', {
        latitude: 21.02851,
        longitude: 105.83419,
        mediaUrl: 'revalidation/task-id/ambiguous.jpg',
        confirmedSignId: 'sign-1',
      });
      expect(confirmedResult.distanceMeters).toBe(10);
    });

    it('rejects a fourth submission within 24h with 429', async () => {
      const { service } = proximityHarness(5, 3);
      await expect(service.submitEvidence('task-id', 'surveyor-id', { latitude: 21.02851, longitude: 105.83419 }))
        .rejects.toMatchObject({ status: 429 });
    });

    it('rejects evidence when the task closes before the transaction acquires its lock', async () => {
      const { service, query } = proximityHarness(20, 0, TaskStatus.COMPLETED);
      await expect(service.submitEvidence('task-id', 'surveyor-id', {
        latitude: 21.02851,
        longitude: 105.83419,
        mediaUrl: 'revalidation/task-id/race.jpg',
      }))
        .rejects.toThrow('is not open for new evidence');
      expect(query).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO revalidation_evidences'), expect.anything());
    });

    it('advances REVALIDATE daily task progress upon submitting evidence', async () => {
      const { tasks, query } = proximityHarness(20);
      const mockDailyTasks = { recordProgress: jest.fn().mockResolvedValue([]) } as any;
      const service = new RevalidationService(
        tasks,
        { findOne: jest.fn().mockResolvedValue(null) } as unknown as Repository<RevalidationEvidence>,
        {} as Repository<RevalidationDecision>,
        {
          query,
          transaction: jest.fn((callback: any) => callback({ query })),
        } as unknown as DataSource,
        {} as MinioStorageService,
        {} as WalletService,
        {} as NotificationsService,
        undefined,
        mockDailyTasks,
      );
      await service.submitEvidence('task-id', 'surveyor-id', { latitude: 21.02851, longitude: 105.83419, mediaUrl: 'revalidation/task-id/fresh.jpg' });
      expect(mockDailyTasks.recordProgress).toHaveBeenCalledWith('surveyor-id', 'REVALIDATE', 1);
    });

    it('advances REVIEW daily task progress upon voting on evidence', async () => {
      const mockDailyTasks = { recordProgress: jest.fn().mockResolvedValue([]) } as any;
      const evidences = { findOne: jest.fn().mockResolvedValue({ id: 'ev-1', taskId: 'task-1', userId: 'author-1' }) } as any;
      const decisions = { findOne: jest.fn().mockResolvedValue(null), create: jest.fn((d) => d), save: jest.fn(async (d) => d) } as any;
      const service = new RevalidationService(
        { findOne: jest.fn().mockResolvedValue({ id: 'task-1', status: TaskStatus.EVALUATING }) } as any,
        evidences,
        decisions,
        {
          query: jest.fn().mockResolvedValue([]),
          transaction: jest.fn((callback: any) => callback({
            query: jest.fn().mockResolvedValue([{ status: TaskStatus.EVALUATING }]),
            findOne: jest.fn().mockResolvedValue(null),
            create: jest.fn((_entity: any, value: any) => value),
            save: jest.fn(async (_entity: any, value: any) => value),
          })),
        } as any,
        {} as MinioStorageService,
        {} as WalletService,
        {} as NotificationsService,
        undefined,
        mockDailyTasks,
      );
      await service.voteOnEvidence('ev-1', 'reviewer-1', { decision: 'STILL_ACTIVE' });
      expect(mockDailyTasks.recordProgress).toHaveBeenCalledWith('reviewer-1', 'REVIEW', 1);
    });

    it('rejects votes on a closed task under the task row lock', async () => {
      const evidences = { findOne: jest.fn().mockResolvedValue({ id: 'ev-1', taskId: 'task-1', userId: 'author-1' }) } as any;
      const manager = {
        query: jest.fn().mockResolvedValue([{ status: TaskStatus.COMPLETED }]),
        findOne: jest.fn(),
        create: jest.fn(),
        save: jest.fn(),
      };
      const service = new RevalidationService(
        {} as any,
        evidences,
        {} as any,
        { transaction: jest.fn((callback: any) => callback(manager)) } as any,
        {} as any,
        {} as any,
        {} as any,
      );

      await expect(service.voteOnEvidence('ev-1', 'reviewer-1', { decision: 'STILL_ACTIVE' }))
        .rejects.toThrow('Revalidation task is closed to new votes');
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('queues a SINGLE_IMAGE AI pipeline submission when submitting evidence of type CHANGED', async () => {
      const { tasks, query } = proximityHarness(20);
      const txQuery = jest.fn(async (sql: string, _params: any[] = []) => {
        if (sql.includes('FROM revalidation_tasks') && sql.includes('FOR UPDATE')) {
          return [{ status: TaskStatus.EVALUATING }];
        }
        if (sql.includes('COUNT(*)::int AS cnt')) {
          return [{ cnt: 0 }];
        }
        return [];
      });
      const service = new RevalidationService(
        tasks,
        { findOne: jest.fn().mockResolvedValue(null) } as unknown as Repository<RevalidationEvidence>,
        {} as Repository<RevalidationDecision>,
        {
          query,
          transaction: jest.fn((callback: any) => callback({
            query: txQuery,
            findOne: jest.fn().mockResolvedValue(null),
            create: jest.fn((_entity: any, value: any) => value),
            save: jest.fn(async (_entity: any, value: any) => value),
          })),
        } as unknown as DataSource,
        {} as MinioStorageService,
        {} as WalletService,
        {} as NotificationsService,
      );
      const result = await service.submitEvidence('task-id', 'surveyor-id', {
        latitude: 21.02851,
        longitude: 105.83419,
        capturedAt: '2026-12-08T04:00:00.000Z',
        headingDegrees: 90,
        mediaUrl: 'revalidation/task-id/changed-sign.jpg',
        evidenceType: 'CHANGED',
      });
      expect(result.evidenceType).toBe('CHANGED');
      expect(result.submissionId).toBeTruthy();

      const submissionCall = txQuery.mock.calls.find(([sql]) => sql.includes('INSERT INTO survey_submissions'));
      expect(submissionCall).toBeDefined();
      expect(submissionCall![0]).toContain("'SINGLE_IMAGE'::submission_type");
      expect(submissionCall![0]).toContain("'QUEUED'::submission_status");
      expect(submissionCall![1][0]).toBe(result.submissionId);
      expect(submissionCall![1][1]).toBe('surveyor-id');
      expect(submissionCall![1][2]).toEqual(new Date('2026-12-08T04:00:00.000Z'));
      expect(submissionCall![1][3]).toBe('E');
      expect(submissionCall![1][4]).toContain('GPS: 21.02851, 105.83419');

      const mediaCall = txQuery.mock.calls.find(([sql]) => sql.includes('INSERT INTO submission_media_files'));
      expect(mediaCall).toBeDefined();
      expect(mediaCall![1][1]).toBe(result.submissionId);
      expect(mediaCall![1][2]).toBe('stm-sign-crops/revalidation/task-id/changed-sign.jpg');

      const historyCall = txQuery.mock.calls.find(([sql]) => sql.includes('INSERT INTO submission_status_history'));
      expect(historyCall).toBeDefined();
      expect(historyCall![1][0]).toBe(result.submissionId);

      const evidenceCall = txQuery.mock.calls.find(([sql]) => sql.includes('INSERT INTO revalidation_evidences'));
      expect(evidenceCall).toBeDefined();
      expect(evidenceCall![1][10]).toBe(result.submissionId);
    });

    it('does not queue an AI pipeline submission for STILL_ACTIVE evidence', async () => {
      const { tasks, query } = proximityHarness(20);
      const txQuery = jest.fn(async (sql: string) => {
        if (sql.includes('FROM revalidation_tasks') && sql.includes('FOR UPDATE')) {
          return [{ status: TaskStatus.EVALUATING }];
        }
        if (sql.includes('COUNT(*)::int AS cnt')) {
          return [{ cnt: 0 }];
        }
        return [];
      });
      const service = new RevalidationService(
        tasks,
        { findOne: jest.fn().mockResolvedValue(null) } as unknown as Repository<RevalidationEvidence>,
        {} as Repository<RevalidationDecision>,
        {
          query,
          transaction: jest.fn((callback: any) => callback({
            query: txQuery,
            findOne: jest.fn().mockResolvedValue(null),
            create: jest.fn((_entity: any, value: any) => value),
            save: jest.fn(async (_entity: any, value: any) => value),
          })),
        } as unknown as DataSource,
        {} as MinioStorageService,
        {} as WalletService,
        {} as NotificationsService,
      );
      const result = await service.submitEvidence('task-id', 'surveyor-id', {
        latitude: 21.02851,
        longitude: 105.83419,
        mediaUrl: 'revalidation/task-id/active-sign.jpg',
        evidenceType: 'STILL_ACTIVE',
      });
      expect(result.evidenceType).toBe('STILL_ACTIVE');
      expect(result.submissionId).toBeNull();
      expect(txQuery.mock.calls.some(([sql]) => sql.includes('INSERT INTO survey_submissions'))).toBe(false);
    });

    it('rejects direct voteOnEvidence for CHANGED evidence already routed through the AI pipeline', async () => {
      const evidences = {
        findOne: jest.fn().mockResolvedValue({
          id: 'ev-changed-ai',
          taskId: 'task-id',
          userId: 'surveyor-id',
          evidenceType: 'CHANGED',
          submissionId: 'sub-ai-1',
        }),
      } as unknown as Repository<RevalidationEvidence>;
      const service = new RevalidationService(
        {} as Repository<RevalidationTask>,
        evidences,
        {} as Repository<RevalidationDecision>,
        { query: jest.fn() } as unknown as DataSource,
        {} as MinioStorageService,
        {} as WalletService,
        {} as NotificationsService,
      );

      await expect(
        service.voteOnEvidence('ev-changed-ai', 'reviewer-1', { decision: 'CHANGED', suggestedSignTypeId: 12 }),
      ).rejects.toThrow('This CHANGED evidence has been queued into the AI pipeline and must be reviewed through the candidate review queue');
    });

    it('excludes AI-routed CHANGED evidences (submission_id IS NOT NULL) from listEvidenceQueue', async () => {
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('COUNT(*)::int AS cnt')) return [{ cnt: 0 }];
        return [];
      });
      const service = new RevalidationService(
        {} as Repository<RevalidationTask>,
        {} as Repository<RevalidationEvidence>,
        {} as Repository<RevalidationDecision>,
        { query } as unknown as DataSource,
        {} as MinioStorageService,
        {} as WalletService,
        {} as NotificationsService,
      );

      await service.listEvidenceQueue('reviewer-1', 1, 20);
      expect(query).toHaveBeenCalledWith(expect.stringContaining('ev.submission_id IS NULL'), ['reviewer-1']);
    });

    it('excludes AI-pipeline-handed-off EVALUATING tasks from default listTasks and listTasksInBbox', async () => {
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('COUNT(*)::int AS cnt')) return [{ cnt: 0 }];
        return [];
      });
      const service = new RevalidationService(
        {} as Repository<RevalidationTask>,
        {} as Repository<RevalidationEvidence>,
        {} as Repository<RevalidationDecision>,
        { query } as unknown as DataSource,
        {} as MinioStorageService,
        {} as WalletService,
        {} as NotificationsService,
      );

      await service.listTasks(1, 20);
      expect(query).toHaveBeenCalledWith(expect.stringContaining('ev.submission_id IS NOT NULL'), []);

      query.mockClear();
      await service.listTasks(1, 20, undefined, 'distance', { lat: 10.83, lon: 106.81, radiusMeters: 15000 });
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('ev.submission_id IS NOT NULL'),
        [106.81, 10.83, 15000],
      );

      query.mockClear();
      await service.listTasksInBbox({ minLat: 10.8, minLon: 106.8, maxLat: 10.9, maxLon: 106.9 });
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('ev.submission_id IS NOT NULL'),
        [106.8, 10.8, 106.9, 10.9],
      );

      query.mockClear();
      await service.listTasks(1, 20, 'EVALUATING');
      expect(query).not.toHaveBeenCalledWith(expect.stringContaining('ev.submission_id IS NOT NULL'), expect.anything());
    });
  });

  describe('checkInEligibility (GPS Check-in pre-flight guardrail)', () => {
    function checkInHarness(
      distanceMeters: number,
      recentCount = 0,
      taskStatus = TaskStatus.OPEN,
    ) {
      const task = { id: 'task-100', verifiedSignId: 'sign-100', status: taskStatus, freshnessRuleId: null } as RevalidationTask;
      const tasks = { findOne: jest.fn().mockResolvedValue(task) } as unknown as Repository<RevalidationTask>;
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('ST_DistanceSphere')) {
          return [{
            distance_meters: distanceMeters,
            target_lat: 10.77689,
            target_lon: 106.70090,
            verified_sign_id: 'sign-100',
          }];
        }
        if (sql.includes('COUNT(*)')) return [{ cnt: recentCount }];
        return [];
      });
      const dataSource = { query } as unknown as DataSource;
      const service = new RevalidationService(
        tasks,
        { findOne: jest.fn().mockResolvedValue({ id: 'ev-id', taskId: 'task-id', userId: 'surveyor-id' }) } as any,
        {} as any,
        dataSource,
        {} as any,
        {} as any,
        {} as any,
      );
      return { service, tasks, query };
    }

    it('returns eligible=true and canCaptureLive=true when surveyor is within 50m and below daily limit', async () => {
      const { service } = checkInHarness(18.5, 1);
      const result = await service.checkInEligibility('task-100', 'surveyor-1', {
        latitude: 10.77680,
        longitude: 106.70085,
        accuracyMeters: 4.2,
      });

      expect(result.eligible).toBe(true);
      expect(result.canCaptureLive).toBe(true);
      expect(result.isWithinProximity).toBe(true);
      expect(result.distanceMeters).toBe(18.5);
      expect(result.remainingDistanceMeters).toBe(0);
      expect(result.dailyLimitReached).toBe(false);
      expect(result.remainingSubmissionsToday).toBe(2);
      expect(result.message).toContain('Vị trí hợp lệ để chụp ảnh');
    });

    it('returns eligible=false and remainingDistanceMeters when surveyor is farther than 50m', async () => {
      const { service } = checkInHarness(85.0, 0);
      const result = await service.checkInEligibility('task-100', 'surveyor-1', {
        latitude: 10.77600,
        longitude: 106.70000,
      });

      expect(result.eligible).toBe(false);
      expect(result.canCaptureLive).toBe(false);
      expect(result.isWithinProximity).toBe(false);
      expect(result.distanceMeters).toBe(85.0);
      expect(result.remainingDistanceMeters).toBe(35.0);
      expect(result.message).toContain('Bạn đang cách biển báo 85m');
    });

    it('returns eligible=false when 24h daily submission limit is reached', async () => {
      const { service } = checkInHarness(10.0, 3);
      const result = await service.checkInEligibility('task-100', 'surveyor-1', {
        latitude: 10.77689,
        longitude: 106.70090,
      });

      expect(result.eligible).toBe(false);
      expect(result.dailyLimitReached).toBe(true);
      expect(result.remainingSubmissionsToday).toBe(0);
      expect(result.message).toContain('đã đạt giới hạn nộp bằng chứng');
    });

    it('returns eligible=false when task is completed or closed', async () => {
      const { service } = checkInHarness(10.0, 0, TaskStatus.COMPLETED);
      const result = await service.checkInEligibility('task-100', 'surveyor-1', {
        latitude: 10.77689,
        longitude: 106.70090,
      });

      expect(result.eligible).toBe(false);
      expect(result.canCaptureLive).toBe(false);
      expect(result.message).toContain('không nhận bằng chứng mới');
    });
  });

  describe('evaluateRevalidationConsensus (Scenario #3 auto-finalize)', () => {
    function consensusHarness(decisionRows: any[], evidenceRows?: any[], mockAiService?: any) {
      const task = { id: 'task-id', verifiedSignId: 'sign-id', status: TaskStatus.EVALUATING, rewardCredits: 10, freshnessRuleId: null } as RevalidationTask;
      const tasks = { findOne: jest.fn().mockResolvedValue(task), save: jest.fn(async (v: any) => v) } as unknown as Repository<RevalidationTask>;
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('SELECT verified_sign_id') && sql.includes('FROM revalidation_tasks')) return [{ verified_sign_id: 'sign-id' }];
        if (sql.includes('FROM verified_traffic_signs') && sql.includes('FOR UPDATE')) return [{ id: 'sign-id' }];
        if (sql.includes('FROM revalidation_tasks') && sql.includes('FOR UPDATE')) {
          return [{
            id: 'task-id',
            verified_sign_id: 'sign-id',
            freshness_rule_id: null,
            reward_credits: 10,
            status: TaskStatus.EVALUATING,
          }];
        }
        if (sql.includes('FROM revalidation_evidences')) return evidenceRows ?? [{ id: 'evidence-id', user_id: 'surveyor-id', evidence_type: 'STILL_ACTIVE' }];
        if (sql.includes('SELECT decision, reviewer_id, evidence_id')) return decisionRows;
        if (sql.includes('min_votes_required')) return [];
        if (/SELECT sign_type_id.*FROM verified_traffic_signs/s.test(sql)) return [{ sign_type_id: 7, location: null, traffic_direction: null, sign_crop_url: null }];
        if (sql.includes('SELECT id FROM traffic_sign_types')) return [{ id: 99 }];
        return [];
      });
      const wallet = {
        resolveRewardAmount: jest.fn().mockResolvedValue(10),
        creditUser: jest.fn().mockResolvedValue(undefined),
      } as unknown as WalletService;
      const notifications = { createBulk: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService;
      const service = new RevalidationService(
        tasks,
        {} as Repository<RevalidationEvidence>,
        {} as Repository<RevalidationDecision>,
        {
          query,
          transaction: jest.fn((callback: any) => callback({ query })),
        } as unknown as DataSource,
        {} as MinioStorageService,
        wallet,
        notifications,
        undefined,
        undefined,
        mockAiService,
      );
      return { service, tasks, query, wallet };
    }

    it('UNCHANGED majority refreshes the sign, rewards the submitter and completes the task', async () => {
      const { service, query, wallet } = consensusHarness([
        { decision: 'UNCHANGED', reviewer_id: 'r1', evidence_id: 'evidence-id', suggested_sign_type_id: null },
        { decision: 'UNCHANGED', reviewer_id: 'r2', evidence_id: 'evidence-id', suggested_sign_type_id: null },
        { decision: 'UNCHANGED', reviewer_id: 'r3', evidence_id: 'evidence-id', suggested_sign_type_id: null },
      ]);
      const result = await service.evaluateRevalidationConsensus('task-id');
      expect(result).toMatchObject({ reason: 'CONSENSUS_REACHED', winningDecision: 'UNCHANGED', signAction: 'REFRESHED', creditedSubmitters: 1 });
      const signLockIndex = query.mock.calls.findIndex(([sql]) =>
        sql.includes('FROM verified_traffic_signs') && sql.includes('FOR UPDATE'),
      );
      const taskLockIndex = query.mock.calls.findIndex(([sql]) =>
        sql.includes('FROM revalidation_tasks') && sql.includes('FOR UPDATE'),
      );
      expect(signLockIndex).toBeGreaterThanOrEqual(0);
      expect(taskLockIndex).toBeGreaterThan(signLockIndex);
      expect(query).toHaveBeenCalledWith(expect.stringContaining("UPDATE verified_traffic_signs SET status='ACTIVE'"), ['sign-id']);
      expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO sign_lifecycle_events'), ['sign-id']);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("SET status = 'COMPLETED'"),
        ['task-id'],
      );
      expect(wallet.creditUser).toHaveBeenCalledWith(
        'surveyor-id',
        10,
        TransactionType.REVALIDATION_REWARD,
        'revalidation_task',
        'task-id',
        expect.any(String),
        { idempotencyKey: 'revalidation:task-id:REVALIDATION_REWARD:surveyor-id' },
      );
    });

    it('CHANGED majority updates the suggested sign type and records history', async () => {
      const { service, query } = consensusHarness([
        { decision: 'CHANGED', reviewer_id: 'r1', evidence_id: 'evidence-id', suggested_sign_type_id: 42 },
        { decision: 'CHANGED', reviewer_id: 'r2', evidence_id: 'evidence-id', suggested_sign_type_id: 42 },
        { decision: 'CHANGED', reviewer_id: 'r3', evidence_id: 'evidence-id', suggested_sign_type_id: 42 },
      ], [{ id: 'evidence-id', user_id: 'surveyor-id', media_url: 'changed.jpg', evidence_type: 'CHANGED' }]);
      const result = await service.evaluateRevalidationConsensus('task-id');
      expect(result).toMatchObject({ winningDecision: 'CHANGED', signAction: 'UPDATED_TYPE' });
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('SET sign_type_id = $1'),
        [42, 'sign-id', 'changed.jpg', null, null],
      );
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO verified_sign_history'),
        ['sign-id', 7, null, null, null],
      );
    });

    it('uses the newest CHANGED evidence rather than newer evidence of another type', async () => {
      const changedMediaUrl = 'https://s3.example.com/changed-evidence.jpg';
      const { service, query } = consensusHarness(
        [
          { decision: 'CHANGED', reviewer_id: 'r1', evidence_id: 'changed-evidence', suggested_sign_type_id: 42 },
          { decision: 'CHANGED', reviewer_id: 'r2', evidence_id: 'changed-evidence', suggested_sign_type_id: 42 },
        ],
        [
          {
            id: 'newer-active-evidence',
            user_id: 'active-surveyor',
            media_url: 'https://s3.example.com/newer-active.jpg',
            evidence_type: 'STILL_ACTIVE',
            latitude: 10,
            longitude: 20,
          },
          {
            id: 'changed-evidence',
            user_id: 'changed-surveyor',
            media_url: changedMediaUrl,
            evidence_type: 'CHANGED',
            latitude: 11,
            longitude: 21,
          },
        ],
      );

      const result = await service.evaluateRevalidationConsensus('task-id');

      expect(result).toMatchObject({ winningDecision: 'CHANGED', signAction: 'UPDATED_TYPE' });
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('SET sign_type_id = $1'),
        [42, 'sign-id', changedMediaUrl, 21, 11],
      );
    });

    it('does not mark a task complete or reward users when sign persistence fails', async () => {
      const { service, query, wallet } = consensusHarness([
        { decision: 'UNCHANGED', reviewer_id: 'reviewer-id', evidence_id: 'evidence-id', suggested_sign_type_id: null },
      ]);
      const executeQuery = query.getMockImplementation();
      query.mockImplementation(async (sql: string) => {
        if (sql.includes('UPDATE verified_traffic_signs')) throw new Error('sign update failed');
        return executeQuery!(sql);
      });

      await expect(service.evaluateRevalidationConsensus('task-id')).rejects.toThrow('sign update failed');

      expect(wallet.creditUser).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalledWith(expect.stringContaining("SET status = 'COMPLETED'"), expect.anything());
    });

    it('uses stable idempotency keys and leaves the task incomplete when rewards fail', async () => {
      const { service, query, wallet } = consensusHarness([
        { decision: 'UNCHANGED', reviewer_id: 'reviewer-id', evidence_id: 'evidence-id', suggested_sign_type_id: null },
      ]);
      (wallet.creditUser as jest.Mock).mockRejectedValue(new Error('wallet unavailable'));

      await expect(service.evaluateRevalidationConsensus('task-id')).rejects.toThrow('wallet unavailable');

      expect(wallet.creditUser).toHaveBeenCalledWith(
        'surveyor-id',
        10,
        TransactionType.REVALIDATION_REWARD,
        'revalidation_task',
        'task-id',
        expect.any(String),
        { idempotencyKey: 'revalidation:task-id:REVALIDATION_REWARD:surveyor-id' },
      );
      expect(query).not.toHaveBeenCalledWith(expect.stringContaining("SET status = 'COMPLETED'"), expect.anything());
    });

    it('MISSING / REMOVED majority transitions sign to DECOMMISSIONED and awards SIGN_DECOMMISSION_REWARD', async () => {
      const { service, query, wallet } = consensusHarness([
        { decision: 'MISSING', reviewer_id: 'r1', evidence_id: 'evidence-id', suggested_sign_type_id: null },
        { decision: 'REMOVED', reviewer_id: 'r2', evidence_id: 'evidence-id', suggested_sign_type_id: null },
        { decision: 'MISSING', reviewer_id: 'r3', evidence_id: 'evidence-id', suggested_sign_type_id: null },
      ]);
      const result = await service.evaluateRevalidationConsensus('task-id');
      expect(result).toMatchObject({ winningDecision: 'MISSING', signAction: 'DECOMMISSIONED' });
      expect(query).toHaveBeenCalledWith(expect.stringContaining("UPDATE verified_traffic_signs SET status='DECOMMISSIONED'"), ['sign-id']);
      expect(wallet.creditUser).toHaveBeenCalledWith(
        'surveyor-id',
        10,
        TransactionType.SIGN_DECOMMISSION_REWARD,
        'revalidation_task',
        'task-id',
        expect.any(String),
        { idempotencyKey: 'revalidation:task-id:SIGN_DECOMMISSION_REWARD:surveyor-id' },
      );
    });

    it('STILL_ACTIVE majority refreshes the sign and awards REVALIDATION_REWARD', async () => {
      const { service, query, wallet } = consensusHarness([
        { decision: 'STILL_ACTIVE', reviewer_id: 'r1', evidence_id: 'evidence-id', suggested_sign_type_id: null },
        { decision: 'STILL_ACTIVE', reviewer_id: 'r2', evidence_id: 'evidence-id', suggested_sign_type_id: null },
        { decision: 'UNCHANGED', reviewer_id: 'r3', evidence_id: 'evidence-id', suggested_sign_type_id: null },
      ]);
      const result = await service.evaluateRevalidationConsensus('task-id');
      expect(result).toMatchObject({ winningDecision: 'STILL_ACTIVE', signAction: 'REFRESHED' });
      expect(query).toHaveBeenCalledWith(expect.stringContaining("UPDATE verified_traffic_signs SET status='ACTIVE'"), ['sign-id']);
      expect(wallet.creditUser).toHaveBeenCalledWith(
        'surveyor-id',
        10,
        TransactionType.REVALIDATION_REWARD,
        'revalidation_task',
        'task-id',
        expect.any(String),
        { idempotencyKey: 'revalidation:task-id:REVALIDATION_REWARD:surveyor-id' },
      );
    });

    it('updates sign_crop_url with latest evidence media_url when STILL_ACTIVE is confirmed', async () => {
      const { service, query } = consensusHarness(
        [
          { decision: 'STILL_ACTIVE', reviewer_id: 'r1', evidence_id: 'evidence-id', suggestedSignTypeId: null },
          { decision: 'STILL_ACTIVE', reviewer_id: 'r2', evidence_id: 'evidence-id', suggestedSignTypeId: null },
        ],
        [{ id: 'evidence-id', user_id: 'surveyor-id', media_url: 'https://s3.example.com/updated-sign.jpg' }],
      );
      const result = await service.evaluateRevalidationConsensus('task-id');
      expect(result).toMatchObject({ winningDecision: 'STILL_ACTIVE', signAction: 'REFRESHED' });
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("SET status = 'ACTIVE', freshness_score = 1, sign_crop_url = $2"),
        ['sign-id', 'https://s3.example.com/updated-sign.jpg', null, null],
      );
    });

    it('updates sign_crop_url and sign_type_id when CHANGED is confirmed with evidence media_url', async () => {
      const { service, query } = consensusHarness(
        [
          { decision: 'CHANGED', reviewer_id: 'r1', evidence_id: 'evidence-id', suggested_sign_type_id: 42 },
          { decision: 'CHANGED', reviewer_id: 'r2', evidence_id: 'evidence-id', suggested_sign_type_id: 42 },
        ],
        [{ id: 'evidence-id', user_id: 'surveyor-id', media_url: 'https://s3.example.com/changed-sign.jpg', evidence_type: 'CHANGED' }],
      );
      const result = await service.evaluateRevalidationConsensus('task-id');
      expect(result).toMatchObject({ winningDecision: 'CHANGED', signAction: 'UPDATED_TYPE' });
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("SET sign_type_id = $1, status = 'ACTIVE', freshness_score = 1, sign_crop_url = $3"),
        [42, 'sign-id', 'https://s3.example.com/changed-sign.jpg', null, null],
      );
    });

    it('sends new changed image to AI server for early classification when CHANGED is confirmed', async () => {
      const mockAiService = {
        classifyEarly: jest.fn().mockResolvedValue({
          status: 'success',
          classId: 42,
          className: 'No_entry',
          standardCode: 'P.102',
          confidence: 0.98,
        }),
      };
      const { service, query } = consensusHarness(
        [
          { decision: 'CHANGED', reviewer_id: 'r1', evidence_id: 'evidence-id', suggested_sign_type_id: 42 },
          { decision: 'CHANGED', reviewer_id: 'r2', evidence_id: 'evidence-id', suggested_sign_type_id: 42 },
        ],
        [{ id: 'evidence-id', user_id: 'surveyor-id', media_url: 'https://s3.example.com/changed-sign.jpg', evidence_type: 'CHANGED' }],
        mockAiService,
      );
      const result = await service.evaluateRevalidationConsensus('task-id');
      expect(result).toMatchObject({ winningDecision: 'CHANGED', signAction: 'UPDATED_TYPE' });
      expect(mockAiService.classifyEarly).toHaveBeenCalledWith({
        mediaUrl: 'https://s3.example.com/changed-sign.jpg',
        signId: 'sign-id',
        taskId: 'task-id',
      });
      expect(result.earlyClassification).toEqual(expect.objectContaining({
        standardCode: 'P.102',
        confidence: 0.98,
      }));
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO sign_lifecycle_events'),
        expect.arrayContaining(['sign-id', expect.stringContaining('AI early classification: P.102')]),
      );
    });

    it('resolves suggestedSignTypeId using AI early classification when reviewers provide none', async () => {
      const mockAiService = {
        classifyEarly: jest.fn().mockResolvedValue({
          status: 'success',
          classId: 99,
          className: 'Speed_limit_50',
          standardCode: 'P.127',
          confidence: 0.95,
        }),
      };
      const { service, query } = consensusHarness(
        [
          { decision: 'CHANGED', reviewer_id: 'r1', evidence_id: 'evidence-id', suggested_sign_type_id: null },
          { decision: 'CHANGED', reviewer_id: 'r2', evidence_id: 'evidence-id', suggested_sign_type_id: null },
        ],
        [{ id: 'evidence-id', user_id: 'surveyor-id', media_url: 'https://s3.example.com/new-speed-limit.jpg', evidence_type: 'CHANGED' }],
        mockAiService,
      );
      const result = await service.evaluateRevalidationConsensus('task-id');
      expect(result).toMatchObject({ winningDecision: 'CHANGED', signAction: 'UPDATED_TYPE' });
      expect(mockAiService.classifyEarly).toHaveBeenCalled();
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('SET sign_type_id = $1'),
        [99, 'sign-id', 'https://s3.example.com/new-speed-limit.jpg', null, null],
      );
      expect(query).toHaveBeenCalledWith(expect.stringContaining("SET status = 'COMPLETED'"), ['task-id']);
    });

    it('falls back to moderation if reviewers provide no type and AI early classification fails', async () => {
      const mockAiService = {
        classifyEarly: jest.fn().mockResolvedValue(null),
      };
      const { service, query } = consensusHarness(
        [
          { decision: 'CHANGED', reviewer_id: 'r1', evidence_id: 'evidence-id', suggested_sign_type_id: null },
          { decision: 'CHANGED', reviewer_id: 'r2', evidence_id: 'evidence-id', suggested_sign_type_id: null },
        ],
        [{ id: 'evidence-id', user_id: 'surveyor-id', media_url: 'https://s3.example.com/unclear.jpg', evidence_type: 'CHANGED' }],
        mockAiService,
      );
      const result = await service.evaluateRevalidationConsensus('task-id');
      expect(result).toMatchObject({ reason: 'CHANGED_WITHOUT_TYPE', escalatedToModeration: true });
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("SET status = 'ESCALATED_MODERATION'"),
        ['task-id'],
      );
    });

    it('escalates a tie to moderation instead of arbitrarily picking a winner', async () => {
      const { service, query } = consensusHarness([
        { decision: 'UNCHANGED', reviewer_id: 'r1', evidence_id: 'evidence-id', suggested_sign_type_id: null },
        { decision: 'MISSING', reviewer_id: 'r2', evidence_id: 'evidence-id', suggested_sign_type_id: null },
        { decision: 'CHANGED', reviewer_id: 'r3', evidence_id: 'evidence-id', suggested_sign_type_id: 42 },
      ]);
      const result = await service.evaluateRevalidationConsensus('task-id');
      expect(result).toMatchObject({ reason: 'CONFLICT', escalatedToModeration: true });
      expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO moderation_cases'), ['task-id', expect.stringContaining('tie')]);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("SET status = 'ESCALATED_MODERATION'"),
        ['task-id'],
      );
    });

    it('escalates to moderation when UNCLEAR/INVALID votes form the majority over valid votes', async () => {
      const { service, query, wallet } = consensusHarness([
        { decision: 'UNCLEAR', reviewer_id: 'r1', evidence_id: 'evidence-id', suggested_sign_type_id: null },
        { decision: 'INVALID', reviewer_id: 'r2', evidence_id: 'evidence-id', suggested_sign_type_id: null },
        { decision: 'STILL_ACTIVE', reviewer_id: 'r3', evidence_id: 'evidence-id', suggested_sign_type_id: null },
      ]);
      const result = await service.evaluateRevalidationConsensus('task-id');
      expect(result).toMatchObject({ reason: 'CONFLICT', escalatedToModeration: true });
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO moderation_cases'),
        ['task-id', expect.stringContaining('UNCLEAR/INVALID')],
      );
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("SET status = 'ESCALATED_MODERATION'"),
        ['task-id'],
      );
      expect(wallet.creditUser).not.toHaveBeenCalled();
    });
  });

  describe('Phase 5 Route-Aware Freshness & Spatial Tasks', () => {
    it('queries revalidation tasks with PostGIS spatial radius filter', async () => {
      const query = jest.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('COUNT(*)')) {
          return [{ cnt: 1 }];
        }
        if (sql.includes('SELECT rt.id')) {
          return [
            {
              id: 'task-1',
              signId: 'sign-1',
              bounty: 75,
              rewardCredits: 75,
              urgency: 0.55,
              priority: 'MEDIUM',
              status: 'OPEN',
              expiresAt: new Date(),
              createdAt: new Date(),
              lat: 10.8231,
              lon: 106.6297,
              distance_meters: 120,
            },
          ];
        }
        return [];
      });

      const service = new RevalidationService(
        {} as any,
        {} as any,
        {} as any,
        { query } as unknown as DataSource,
        {} as any,
        {} as any,
        {} as any,
      );

      const result = await service.listTasks(1, 10, 'OPEN', 'urgency', {
        lat: 10.823,
        lon: 106.629,
        radiusMeters: 1000,
      });

      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        id: 'task-1',
        signId: 'sign-1',
        bounty: 75,
        urgency: 0.55,
        location: { lat: 10.8231, lon: 106.6297 },
      });
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('ST_DWithin(vts.location::geography'),
        expect.arrayContaining([106.629, 10.823, 1000]),
      );
    });

    it('queries non-spatial revalidation tasks with sign metadata and status filter', async () => {
      const query = jest.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('COUNT(*)')) {
          return [{ cnt: 1 }];
        }
        if (sql.includes('FROM revalidation_tasks rt')) {
          return [
            {
              id: 'task-non-spatial',
              verified_sign_id: 'sign-1',
              reward_credits: 50,
              urgency: 0.8,
              status: 'OPEN',
              sign_code: 'P.102',
              name_en: 'No Entry',
              name_vi: 'Cấm đi ngược chiều',
              longitude: 106.7,
              latitude: 10.77,
            },
          ];
        }
        return [];
      });

      const service = new RevalidationService(
        {} as any,
        {} as any,
        {} as any,
        { query } as unknown as DataSource,
        {} as any,
        {} as any,
        {} as any,
      );

      const result = await service.listTasks(1, 20, 'OPEN', 'reward');
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        id: 'task-non-spatial',
        sign_code: 'P.102',
        name_en: 'No Entry',
      });
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('JOIN verified_traffic_signs vts'),
        expect.arrayContaining(['OPEN', 20, 0]),
      );
    });

    it('queries tasks in bbox without ST_Within when coordinates are omitted', async () => {
      const query = jest.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('COUNT(*)')) return [{ cnt: 0 }];
        return [];
      });

      const service = new RevalidationService(
        {} as any,
        {} as any,
        {} as any,
        { query } as unknown as DataSource,
        {} as any,
        {} as any,
        {} as any,
      );

      const result = await service.listTasksInBbox({ status: 'OPEN' });
      expect(result.items).toEqual([]);
      expect(query).toHaveBeenCalledWith(
        expect.not.stringContaining('ST_Within'),
        expect.arrayContaining(['OPEN', 20, 0]),
      );
    });

    it('attaches location and bounty to getTask response', async () => {
      const task = {
        id: 'task-1',
        verifiedSignId: 'sign-1',
        rewardCredits: 90,
        urgency: 0.7,
        status: TaskStatus.OPEN,
      } as RevalidationTask;
      const tasks = {
        findOne: jest.fn().mockResolvedValue(task),
      } as unknown as Repository<RevalidationTask>;
      const query = jest.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('FROM revalidation_evidences')) return [];
        if (sql.includes('FROM verified_traffic_signs')) {
          return [{ lat: 10.772, lon: 106.698 }];
        }
        return [];
      });

      const service = new RevalidationService(
        tasks,
        {} as any,
        {} as any,
        { query } as unknown as DataSource,
        {} as any,
        {} as any,
        {} as any,
      );

      const result = await service.getTask('task-1');
      expect(result.bounty).toBe(90);
      expect(result.location).toEqual({ lat: 10.772, lon: 106.698 });
    });

    it('returns sign trafficDirection and cardinalDirection from verified_traffic_signs', async () => {
      const task = {
        id: 'task-dir-1',
        verifiedSignId: 'sign-dir-1',
        rewardCredits: 40,
        urgency: 0.5,
        status: TaskStatus.OPEN,
      } as RevalidationTask;
      const tasks = {
        findOne: jest.fn().mockResolvedValue(task),
      } as unknown as Repository<RevalidationTask>;
      const query = jest.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('FROM revalidation_evidences')) return [];
        if (sql.includes('FROM verified_traffic_signs')) {
          return [{ lat: 10.772, lon: 106.698, traffic_direction: 135, cardinal_direction: 'SE' }];
        }
        return [];
      });

      const service = new RevalidationService(
        tasks,
        {} as any,
        {} as any,
        { query } as unknown as DataSource,
        {} as any,
        {} as any,
        {} as any,
      );

      const result = await service.getTask('task-dir-1');
      expect(result.trafficDirection).toBe(135);
      expect(result.cardinalDirection).toBe('SE');
    });

    it('derives cardinalDirection from trafficDirection when cardinal_direction is null', async () => {
      const task = {
        id: 'task-dir-2',
        verifiedSignId: 'sign-dir-2',
        rewardCredits: 40,
        urgency: 0.5,
        status: TaskStatus.OPEN,
      } as RevalidationTask;
      const tasks = {
        findOne: jest.fn().mockResolvedValue(task),
      } as unknown as Repository<RevalidationTask>;
      const query = jest.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('FROM revalidation_evidences')) return [];
        if (sql.includes('FROM verified_traffic_signs')) {
          return [{ lat: 10.772, lon: 106.698, traffic_direction: 270, cardinal_direction: null }];
        }
        return [];
      });

      const service = new RevalidationService(
        tasks,
        {} as any,
        {} as any,
        { query } as unknown as DataSource,
        {} as any,
        {} as any,
        {} as any,
      );

      const result = await service.getTask('task-dir-2');
      expect(result.trafficDirection).toBe(270);
      expect(result.cardinalDirection).toBe('W');
    });
  });

  describe('triggerEarlyClassification', () => {
    it('fetches latest evidence and triggers early classification', async () => {
      const task = { id: 'task-1', verifiedSignId: 'sign-1', status: TaskStatus.OPEN } as RevalidationTask;
      const tasks = { findOne: jest.fn().mockResolvedValue(task) } as unknown as Repository<RevalidationTask>;
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('FROM revalidation_evidences')) {
          return [{ media_url: 'https://s3.example.com/crop.jpg', evidence_type: 'CHANGED' }];
        }
        if (sql.includes('FROM traffic_sign_types')) {
          return [{ id: 101 }];
        }
        return [];
      });
      const mockAiService = {
        classifyEarly: jest.fn().mockResolvedValue({
          status: 'success',
          standardCode: 'P.102',
          className: 'No_entry',
          confidence: 0.98,
        }),
      };
      const service = new RevalidationService(
        tasks,
        {} as any,
        {} as any,
        { query } as unknown as DataSource,
        {} as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        mockAiService as any,
      );

      const res = await service.triggerEarlyClassification('task-1');
      expect(res.taskId).toBe('task-1');
      expect(res.signId).toBe('sign-1');
      expect(res.resolvedSignTypeId).toBe(101);
      expect(mockAiService.classifyEarly).toHaveBeenCalledWith({
        mediaUrl: 'https://s3.example.com/crop.jpg',
        signId: 'sign-1',
        taskId: 'task-1',
      });
    });
  });

  describe('requestEvidenceRecapture', () => {
    it('throws NotFoundException when evidence does not exist', async () => {
      const evidences = {
        findOne: jest.fn().mockResolvedValue(null),
      } as unknown as Repository<RevalidationEvidence>;
      const service = new RevalidationService(
        { findOne: jest.fn().mockResolvedValue({ id: 'task-1', status: TaskStatus.OPEN }) } as any,
        evidences,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );

      await expect(
        service.requestEvidenceRecapture('non-existent', 'rev-1', { reason: 'BLURRY' }),
      ).rejects.toThrow('RevalidationEvidence non-existent not found');
    });

    it('throws ForbiddenException when reviewer is the submitter of the evidence', async () => {
      const evidences = {
        findOne: jest.fn().mockResolvedValue({ id: 'ev-1', userId: 'user-1' }),
      } as unknown as Repository<RevalidationEvidence>;
      const service = new RevalidationService(
        { findOne: jest.fn().mockResolvedValue({ id: 'task-1', status: TaskStatus.OPEN }) } as any,
        evidences,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );

      await expect(
        service.requestEvidenceRecapture('ev-1', 'user-1', { reason: 'BLURRY' }),
      ).rejects.toThrow('You cannot request recapture on your own submitted evidence');
    });

    it('creates UNCLEAR decision, dispatches notification, and records daily task progress', async () => {
      const evidences = {
        findOne: jest.fn().mockResolvedValue({ id: 'ev-1', userId: 'surv-1', taskId: 'task-uuid-1234' }),
      } as unknown as Repository<RevalidationEvidence>;
      const decisions = {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn((val) => val),
        save: jest.fn(async (val) => val),
      } as unknown as Repository<RevalidationDecision>;
      const notifications = {
        create: jest.fn().mockResolvedValue({ id: 'notif-1' }),
      } as unknown as NotificationsService;
      const dailyTasks = {
        recordProgress: jest.fn().mockResolvedValue(undefined),
      };
      const manager = {
        query: jest.fn().mockResolvedValue([{ status: TaskStatus.OPEN }]),
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn((_entity: any, value: any) => value),
        save: jest.fn(async (_entity: any, value: any) => value),
      };

      const service = new RevalidationService(
        {} as any,
        evidences,
        decisions,
        { transaction: jest.fn((callback: any) => callback(manager)) } as any,
        {} as any,
        {} as any,
        notifications,
        undefined,
        dailyTasks as any,
      );

      const res = await service.requestEvidenceRecapture('ev-1', 'rev-1', {
        reason: 'BLURRY',
        note: 'Tree branch covering sign',
      });

      expect(res.success).toBe(true);
      expect(res.evidenceId).toBe('ev-1');
      expect(res.surveyorId).toBe('surv-1');
      expect(res.notificationSent).toBe(true);
      expect(manager.save).toHaveBeenCalledWith(
        RevalidationDecision,
        expect.objectContaining({
          evidenceId: 'ev-1',
          reviewerId: 'rev-1',
          decision: 'UNCLEAR',
          note: 'Recapture requested: BLURRY - Tree branch covering sign',
        }),
      );
      expect(notifications.create).toHaveBeenCalledWith(
        'surv-1',
        'REVALIDATION_RECAPTURE_REQUESTED',
        'Yêu cầu chụp lại ảnh xác thực biển báo',
        expect.stringContaining('BLURRY: Tree branch covering sign'),
        'revalidation_evidence',
        'ev-1',
      );
      expect(dailyTasks.recordProgress).toHaveBeenCalledWith('rev-1', 'REVIEW', 1);
    });

    it('rejects recapture requests when the locked task is closed', async () => {
      const evidences = {
        findOne: jest.fn().mockResolvedValue({ id: 'ev-1', userId: 'surv-1', taskId: 'task-uuid-1234' }),
      } as unknown as Repository<RevalidationEvidence>;
      const manager = {
        query: jest.fn().mockResolvedValue([{ status: TaskStatus.COMPLETED }]),
      };
      const service = new RevalidationService(
        {} as any,
        evidences,
        {} as any,
        { transaction: jest.fn((callback: any) => callback(manager)) } as any,
        {} as any,
        {} as any,
        {} as any,
      );

      await expect(
        service.requestEvidenceRecapture('ev-1', 'reviewer-id', { reason: 'BLURRY' }),
      ).rejects.toThrow('Revalidation task is closed to recapture requests');
      expect(manager.query).toHaveBeenCalledWith(expect.stringContaining('FOR UPDATE OF rt'), ['ev-1']);
    });
  });

  describe('Phase 2 Governance: media validation, duplicate prevention, full history, reward policies & driver credit', () => {
    it('rejects duplicate active evidence submission from the same surveyor on the same task', async () => {
      const tasks = {
        findOne: jest.fn().mockResolvedValue({ id: 'task-dup', verifiedSignId: 'sign-1', status: TaskStatus.EVALUATING }),
      } as unknown as Repository<RevalidationTask>;
      const dataSource = {
        query: jest.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('ST_DWithin')) return [];
          if (sql.includes('ST_DistanceSphere')) return [{ distance_meters: 10 }];
          if (sql.includes('SELECT id, sign_type_id FROM verified_traffic_signs')) return [{ id: 'sign-1', sign_type_id: 1 }];
          if (sql.includes('COUNT(*)::int AS cnt')) return [{ cnt: 1 }];
          if (sql.includes('FROM revalidation_evidences ev')) return [{ id: 'existing-ev-1' }];
          return [];
        }),
      } as any;
      const service = new RevalidationService(tasks, {} as any, {} as any, dataSource, {} as any, {} as any, {} as any);

      await expect(
        service.submitEvidence('task-dup', 'surv-1', { latitude: 10.77, longitude: 106.69, mediaUrl: 'crops/a.jpg' }),
      ).rejects.toThrow('already submitted active evidence');
    });

    it('rejects uploaded evidence file with invalid image magic signature', async () => {
      const tasks = {
        findOne: jest.fn().mockResolvedValue({ id: 'task-sig', verifiedSignId: 'sign-1', status: TaskStatus.OPEN }),
      } as unknown as Repository<RevalidationTask>;
      const dataSource = {
        query: jest.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('ST_DWithin')) return [];
          if (sql.includes('ST_DistanceSphere')) return [{ distance_meters: 5 }];
          if (sql.includes('SELECT id, sign_type_id FROM verified_traffic_signs')) return [{ id: 'sign-1', sign_type_id: 1 }];
          if (sql.includes('COUNT(*)::int AS cnt')) return [{ cnt: 0 }];
          return [];
        }),
      } as any;
      const service = new RevalidationService(tasks, {} as any, {} as any, dataSource, { putObject: jest.fn() } as any, {} as any, {} as any);
      const fakeFile = {
        originalname: 'fake.jpg',
        mimetype: 'image/jpeg',
        size: 16,
        buffer: Buffer.from('not-an-image-buf'),
      } as Express.Multer.File;

      await expect(
        service.submitEvidence('task-sig', 'surv-1', { latitude: 10.77, longitude: 106.69 }, fakeFile),
      ).rejects.toThrow('accepted image signature');
    });

    it('snapshots full previous sign state into verified_sign_history on REMOVED and rewards original Driver reporter', async () => {
      const wallet = {
        resolveRewardAmount: jest.fn().mockResolvedValue(30),
        creditUser: jest.fn().mockResolvedValue({}),
      } as any;
      const notifications = { createBulk: jest.fn().mockResolvedValue(undefined) } as any;
      const paramService = {
        getString: jest.fn().mockResolvedValue('SPLIT_EQUAL'),
        getNumber: jest.fn().mockResolvedValue(15),
      } as any;

      const managerQuery = jest.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT verified_sign_id')) return [{ verified_sign_id: 'sign-rm' }];
        if (sql.includes('FROM verified_traffic_signs') && sql.includes('FOR UPDATE')) return [{ id: 'sign-rm' }];
        if (sql.includes('FROM revalidation_tasks') && sql.includes('FOR UPDATE')) {
          return [{ id: 'task-rm', verified_sign_id: 'sign-rm', freshness_rule_id: null, reward_credits: 30, status: TaskStatus.EVALUATING }];
        }
        if (sql.includes('FROM revalidation_evidences')) {
          return [
            { id: 'ev-2', user_id: 'surv-2', media_url: 'crops/r2.jpg', evidence_type: 'REMOVED' },
            { id: 'ev-1', user_id: 'surv-1', media_url: 'crops/r1.jpg', evidence_type: 'REMOVED' },
            { id: 'ev-0', user_id: 'surv-wrong', media_url: 'crops/w.jpg', evidence_type: 'STILL_ACTIVE' },
          ];
        }
        if (sql.includes('FROM revalidation_decisions')) {
          return [{ decision: 'REMOVED', reviewer_id: 'rev-1', evidence_id: 'ev-1', suggested_sign_type_id: null }];
        }
        if (sql.includes('SELECT sign_type_id, location, traffic_direction, sign_crop_url')) {
          return [{ sign_type_id: 5, location: 'POINT(106.69 10.77)', traffic_direction: 90, sign_crop_url: 'crops/orig.jpg' }];
        }
        return [];
      });

      const dataSource = {
        query: jest.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('min_votes_required')) return [{ min_votes_required: 1 }];
          if (sql.includes('FROM sign_confirmations')) return [{ user_id: 'driver-reporter-1' }];
          return [];
        }),
        transaction: jest.fn(async (cb: any) => cb({ query: managerQuery })),
      } as any;

      const service = new RevalidationService(
        {} as any,
        {} as any,
        {} as any,
        dataSource,
        {} as any,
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
        paramService,
      );

      const summary = await service.evaluateRevalidationConsensus('task-rm');

      expect(summary.signAction).toBe('DECOMMISSIONED');
      expect(summary.rewardPolicy).toBe('SPLIT_EQUAL');
      expect(summary.creditedSubmitters).toBe(2); // only surv-1 & surv-2 (aligned REMOVED), NOT surv-wrong
      expect(summary.rewardPerSubmitter).toBe(15); // 30 split equally among 2
      expect(summary.creditedReporters).toBe(1); // driver-reporter-1
      expect(managerQuery).toHaveBeenCalledWith(
        expect.stringContaining('previous_crop_url'),
        ['sign-rm', 5, 'POINT(106.69 10.77)', 90, 'crops/orig.jpg'],
      );
      expect(wallet.creditUser).toHaveBeenCalledWith(
        'driver-reporter-1',
        15,
        'REVALIDATION_REWARD',
        'revalidation_task',
        'task-rm',
        expect.stringContaining('Driver outdated/missing sign report verified'),
        { idempotencyKey: 'revalidation-reporter:task-rm:driver-reporter-1' },
      );
    });

    it('awards only the earliest aligned submitter under FIRST_VALID policy', async () => {
      const wallet = {
        resolveRewardAmount: jest.fn().mockResolvedValue(20),
        creditUser: jest.fn().mockResolvedValue({}),
      } as any;
      const paramService = {
        getString: jest.fn().mockResolvedValue('FIRST_VALID'),
        getNumber: jest.fn().mockResolvedValue(0),
      } as any;
      const managerQuery = jest.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT verified_sign_id')) return [{ verified_sign_id: 'sign-fv' }];
        if (sql.includes('FROM verified_traffic_signs') && sql.includes('FOR UPDATE')) return [{ id: 'sign-fv' }];
        if (sql.includes('FROM revalidation_tasks') && sql.includes('FOR UPDATE')) {
          return [{ id: 'task-fv', verified_sign_id: 'sign-fv', freshness_rule_id: null, reward_credits: 20, status: TaskStatus.EVALUATING }];
        }
        if (sql.includes('FROM revalidation_evidences')) {
          // Ordered DESC by submitted_at, so surv-first is last in array (earliest chronologically)
          return [
            { id: 'ev-2', user_id: 'surv-second', media_url: 'crops/2.jpg', evidence_type: 'STILL_ACTIVE' },
            { id: 'ev-1', user_id: 'surv-first', media_url: 'crops/1.jpg', evidence_type: 'STILL_ACTIVE' },
          ];
        }
        if (sql.includes('FROM revalidation_decisions')) {
          return [{ decision: 'UNCHANGED', reviewer_id: 'rev-1', evidence_id: 'ev-1', suggested_sign_type_id: null }];
        }
        return [];
      });
      const dataSource = {
        query: jest.fn().mockResolvedValue([]),
        transaction: jest.fn(async (cb: any) => cb({ query: managerQuery })),
      } as any;

      const service = new RevalidationService(
        {} as any,
        {} as any,
        {} as any,
        dataSource,
        {} as any,
        wallet,
        { createBulk: jest.fn().mockResolvedValue(undefined) } as any,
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

      const summary = await service.evaluateRevalidationConsensus('task-fv');
      expect(summary.rewardPolicy).toBe('FIRST_VALID');
      expect(summary.creditedSubmitters).toBe(1);
      expect(wallet.creditUser).toHaveBeenCalledWith(
        'surv-first',
        20,
        'REVALIDATION_REWARD',
        'revalidation_task',
        'task-fv',
        expect.any(String),
        { idempotencyKey: 'revalidation:task-fv:REVALIDATION_REWARD:surv-first' },
      );
    });

    it('creates or escalates a HIGH-priority revalidation task via triggerDetectedChangeTask', async () => {
      const tasks = {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn((v) => ({ id: 'task-det-1', ...v })),
        save: jest.fn(async (v) => v),
      } as any;
      const dataSource = { query: jest.fn().mockResolvedValue([]) } as any;
      const service = new RevalidationService(tasks, {} as any, {} as any, dataSource, {} as any, {} as any, {} as any);

      const task = await service.triggerDetectedChangeTask('sign-99', 42, 'AI observed P.127 instead of P.102');
      expect(task.priority).toBe(TaskPriority.HIGH);
      expect(task.status).toBe(TaskStatus.OPEN);
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('CHANGE_DETECTED'),
        ['sign-99', 'AI observed P.127 instead of P.102'],
      );
    });

    it('lists evidences for task, sign, reviewer queue, and decisions with full metadata mapping', async () => {
      const validUuid = '11111111-2222-4333-8444-555555555555';
      const tasks = {
        findOne: jest.fn().mockResolvedValue({ id: validUuid, verifiedSignId: validUuid, status: TaskStatus.EVALUATING }),
      } as any;
      const evidences = {
        findOne: jest.fn().mockResolvedValue({ id: 'ev-1', taskId: validUuid }),
      } as any;
      const decisions = {
        find: jest.fn().mockResolvedValue([]),
      } as any;
      const dataSource = {
        query: jest.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('COUNT(*)::int AS cnt')) return [{ cnt: 1 }];
          if (sql.includes('FROM revalidation_evidences ev') && sql.includes('vts.sign_crop_url')) {
            return [{ evidence_id: 'ev-1', task_id: validUuid, user_id: 'u-1', media_url: 'revalidation/a.jpg', evidence_type: 'STILL_ACTIVE', is_live_capture: true, accuracy_meters: 5, heading_degrees: 90, submitted_at: new Date(), latitude: 10.77, longitude: 106.69, distance_meters: 3.2, task_status: 'EVALUATING', reward_credits: 20, verified_sign_id: validUuid, sign_crop_url: 'crops/s.jpg', sign_code: 'P.102', name_vi: 'Cấm', name_en: 'No Entry', current_vote_count: 1 }];
          }
          if (sql.includes('FROM revalidation_evidences ev') && sql.includes('rt.verified_sign_id')) {
            return [{ id: 'ev-1', task_id: validUuid, user_id: 'u-1', surveyor_name: 'Surv A', surveyor_email: 'a@stm.dev', media_url: 'revalidation/a.jpg', evidence_type: 'STILL_ACTIVE', is_live_capture: true, accuracy_meters: 4.5, heading_degrees: 90 }];
          }
          if (sql.includes('FROM revalidation_evidences ev')) {
            return [{ id: 'ev-1', task_id: validUuid, user_id: 'u-1', surveyor_name: 'Surv A', surveyor_email: 'a@stm.dev', media_url: 'revalidation/a.jpg', evidence_type: 'STILL_ACTIVE', is_live_capture: true, accuracy_meters: 4.5, heading_degrees: 90 }];
          }
          if (sql.includes('FROM revalidation_decisions rd')) {
            return [{ id: 'd-1', evidence_id: 'ev-1', reviewer_id: 'rev-1', reviewer_name: 'Rev A', reviewer_email: 'r@stm.dev', decision: 'UNCHANGED', suggested_sign_type_id: null, note: 'Clear', decided_at: new Date() }];
          }
          return [];
        }),
      } as any;
      const service = new RevalidationService(tasks, evidences, decisions, dataSource, { getPublicUrl: (_b: string, k: string) => `https://s3.test/${k}` } as any, {} as any, {} as any);

      const byTask = await service.listEvidencesForTask(validUuid);
      expect(byTask).toHaveLength(1);
      expect(byTask[0].decisions).toHaveLength(1);

      const bySign = await service.listEvidencesForSign(validUuid);
      expect(bySign).toHaveLength(1);

      const queue = await service.listEvidenceQueue('rev-2', 1, 10);
      expect(queue.total).toBe(1);
      expect(queue.items[0].evidenceId).toBe('ev-1');

      const decs = await service.listDecisions('ev-1');
      expect(decs).toHaveLength(1);
      expect(decs[0].decision).toBe('UNCHANGED');
    });
  });

  describe('Revalidation Quest Timeout & Completion', () => {
    it('submitEvidence() rejects and marks claim EXPIRED when expiresAt is in the past', async () => {
      const task = { id: 'task-exp', status: TaskStatus.OPEN, verifiedSignId: 'sign-1' };
      const tasks = { findOne: jest.fn().mockResolvedValue(task) } as any;
      const expiredClaim = {
        id: 'claim-reval-exp',
        reviewerId: 'user-late',
        targetId: 'task-exp',
        targetType: QuestTargetType.REVALIDATION_TASK,
        status: QuestClaimStatus.CLAIMED,
        timeLimitMinutes: 120,
        expiresAt: new Date(Date.now() - 60000),
        penaltyApplied: false,
      };
      const questClaims = {
        findOne: jest.fn().mockResolvedValue(expiredClaim),
        save: jest.fn().mockResolvedValue(expiredClaim),
      } as any;
      const dataSource = {
        query: jest.fn().mockResolvedValue([]),
      } as any;
      const paramService = {
        getNumber: jest.fn().mockResolvedValue(5.0),
        getString: jest.fn().mockResolvedValue('ALIGNED_ONLY'),
      } as any;

      const service = new RevalidationService(
        tasks,
        {} as any,
        {} as any,
        dataSource,
        {} as any,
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
        paramService,
        questClaims,
      );

      await expect(
        service.submitEvidence('task-exp', 'user-late', {
          latitude: 10.77,
          longitude: 106.69,
          questClaimId: 'claim-reval-exp',
        }),
      ).rejects.toThrow('Quest claim has expired. You cannot submit late results.');

      expect(expiredClaim.status).toBe(QuestClaimStatus.EXPIRED);
      expect(expiredClaim.penaltyApplied).toBe(true);
      expect(questClaims.save).toHaveBeenCalledWith(expiredClaim);
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE reviewer_profiles'),
        [5.0, 'user-late'],
      );
    });

    it('submitEvidence() completes active quest claim on-time', async () => {
      const task = { id: 'task-good', status: TaskStatus.OPEN, verifiedSignId: 'sign-1' };
      const tasks = { findOne: jest.fn().mockResolvedValue(task) } as any;
      const validClaim = {
        id: 'claim-reval-good',
        reviewerId: 'user-good',
        targetId: 'task-good',
        targetType: QuestTargetType.REVALIDATION_TASK,
        status: QuestClaimStatus.CLAIMED,
        timeLimitMinutes: 120,
        expiresAt: new Date(Date.now() + 600000),
        completedAt: null,
      };
      const questClaims = {
        findOne: jest.fn().mockResolvedValue(validClaim),
        save: jest.fn().mockResolvedValue(validClaim),
      } as any;
      const managerQuery = jest.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('FROM revalidation_tasks') && sql.includes('FOR UPDATE')) {
          return [{ id: 'task-good', status: TaskStatus.OPEN }];
        }
        if (sql.includes('COUNT(*)::int AS cnt')) return [{ cnt: 0 }];
        return [];
      });
      const dataSource = {
        query: jest.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('ST_DistanceSphere')) return [{ distance_meters: 10 }];
          return [];
        }),
        transaction: jest.fn(async (cb: any) => cb({ query: managerQuery })),
      } as any;
      const evidences = {
        findOne: jest.fn().mockResolvedValue({ id: 'ev-saved', taskId: 'task-good' }),
      } as any;

      const service = new RevalidationService(
        tasks,
        evidences,
        {} as any,
        dataSource,
        { uploadDirect: jest.fn() } as any,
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
        questClaims,
      );

      const res = await service.submitEvidence('task-good', 'user-good', {
        latitude: 10.77,
        longitude: 106.69,
        mediaUrl: 'https://storage/img.jpg',
        questClaimId: 'claim-reval-good',
      });

      expect(res).toBeDefined();
      expect(validClaim.status).toBe(QuestClaimStatus.COMPLETED);
      expect(validClaim.completedAt).toBeInstanceOf(Date);
      expect(questClaims.save).toHaveBeenCalledWith(validClaim);
    });

    it('listEvidenceQueue restricts to tasks claimed by the reviewer and filters by taskId', async () => {
      const dataSource = {
        query: jest.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('COUNT(*)::int AS cnt')) return [{ cnt: 1 }];
          return [];
        }),
      } as any;
      const service = new RevalidationService(
        {} as any,
        {} as any,
        {} as any,
        dataSource,
        {} as any,
        {} as any,
        {} as any,
      );

      await service.listEvidenceQueue('rev-1', 1, 10, 'task-target-1');

      expect(dataSource.query).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining("rqc.target_type = 'REVALIDATION_TASK'"),
        ['rev-1', 'task-target-1'],
      );
      expect(dataSource.query).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('rqc.reviewer_id = $1'),
        ['rev-1', 'task-target-1'],
      );
      expect(dataSource.query).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('ev.task_id = $2'),
        ['rev-1', 'task-target-1'],
      );
      expect(dataSource.query).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('mine_claim.reviewer_id = $1'),
        ['rev-1', 'task-target-1', 10, 0],
      );
    });

    it('voteOnEvidence rejects mismatched questClaimId, blocks voting claimed by another reviewer, and rejects unclaimed tasks', async () => {
      const evidences = {
        findOne: jest.fn().mockResolvedValue({ id: 'ev-1', taskId: 'task-1', userId: 'surv-1' }),
      } as any;
      const questClaims = {
        findOne: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'claim-other-task',
            reviewerId: 'rev-1',
            targetType: QuestTargetType.REVALIDATION_TASK,
            targetId: 'task-other',
            status: QuestClaimStatus.CLAIMED,
            expiresAt: new Date(Date.now() + 60000),
          })
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({
            id: 'claim-held-by-other',
            reviewerId: 'rev-2',
            targetType: QuestTargetType.REVALIDATION_TASK,
            targetId: 'task-1',
            status: QuestClaimStatus.CLAIMED,
            expiresAt: new Date(Date.now() + 60000),
          })
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null),
      } as any;

      const service = new RevalidationService(
        {} as any,
        evidences,
        {} as any,
        {} as any,
        {} as any,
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
        questClaims,
      );

      await expect(
        service.voteOnEvidence('ev-1', 'rev-1', {
          decision: 'STILL_ACTIVE',
          questClaimId: 'claim-other-task',
        }),
      ).rejects.toThrow('does not match revalidation task');

      await expect(
        service.voteOnEvidence('ev-1', 'rev-1', {
          decision: 'STILL_ACTIVE',
        }),
      ).rejects.toThrow('currently claimed by another reviewer');

      await expect(
        service.voteOnEvidence('ev-1', 'rev-1', {
          decision: 'STILL_ACTIVE',
        }),
      ).rejects.toThrow('accepted a quest for');
    });
  });

  describe('surveyor reliability score updates', () => {
    it('adds 0.2 to aligned surveyor and deducts 0.1 from contradicting surveyor when revalidation reaches verified consensus', async () => {
      const profiles: Record<string, any> = {
        'surveyor-good': { userId: 'surveyor-good', reliabilityScore: 0.7 },
        'surveyor-wrong': { userId: 'surveyor-wrong', reliabilityScore: 0.8 },
      };
      const surveyorProfiles = {
        findOne: jest.fn(async ({ where }: any) => profiles[where.userId] ?? null),
        save: jest.fn(async (p: any) => {
          profiles[p.userId] = p;
          return p;
        }),
      } as any;
      const surveyorReputationRepo = {
        create: jest.fn((v: any) => v),
        save: jest.fn(async (v: any) => v),
      } as any;
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('SELECT verified_sign_id') && sql.includes('FROM revalidation_tasks')) {
          return [{ verified_sign_id: 'sign-1' }];
        }
        if (sql.includes('FROM verified_traffic_signs') && sql.includes('FOR UPDATE')) {
          return [{ id: 'sign-1' }];
        }
        if (sql.includes('FROM revalidation_tasks') && sql.includes('FOR UPDATE')) {
          return [{ id: 'task-reval-1', verified_sign_id: 'sign-1', reward_credits: 10, status: TaskStatus.EVALUATING }];
        }
        if (sql.includes('FROM revalidation_evidences')) {
          return [
            { id: 'ev-1', user_id: 'surveyor-good', evidence_type: 'STILL_ACTIVE' },
            { id: 'ev-2', user_id: 'surveyor-wrong', evidence_type: 'REMOVED' },
          ];
        }
        if (sql.includes('SELECT decision, reviewer_id, evidence_id')) {
          return [
            { decision: 'STILL_ACTIVE', reviewer_id: 'rev-1', evidence_id: 'ev-1', suggested_sign_type_id: null },
            { decision: 'STILL_ACTIVE', reviewer_id: 'rev-2', evidence_id: 'ev-1', suggested_sign_type_id: null },
            { decision: 'STILL_ACTIVE', reviewer_id: 'rev-3', evidence_id: 'ev-1', suggested_sign_type_id: null },
          ];
        }
        return [];
      });
      const dataSource = {
        query,
        transaction: jest.fn((cb: any) => cb({ query })),
      } as unknown as DataSource;

      const service = new RevalidationService(
        {} as any,
        {} as any,
        {} as any,
        dataSource,
        {} as MinioStorageService,
        { resolveRewardAmount: jest.fn().mockResolvedValue(10), creditUser: jest.fn().mockResolvedValue(undefined) } as unknown as WalletService,
        { createBulk: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        surveyorProfiles,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        surveyorReputationRepo,
      );

      const res = await service.evaluateRevalidationConsensus('task-reval-1');

      expect(res.reason).toBe('CONSENSUS_REACHED');
      expect(profiles['surveyor-good'].reliabilityScore).toBe(0.9);
      expect(profiles['surveyor-wrong'].reliabilityScore).toBe(0.7);
      expect(surveyorReputationRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          surveyorId: 'surveyor-good',
          previousScore: 0.7,
          newScore: 0.9,
          delta: 0.2,
          changeReason: 'REVALIDATION_SIGN_VERIFIED',
          referenceEntityType: 'revalidation_tasks',
          referenceEntityId: 'task-reval-1',
        }),
      );
      expect(surveyorReputationRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          surveyorId: 'surveyor-wrong',
          previousScore: 0.8,
          newScore: 0.7,
          delta: -0.1,
          changeReason: 'REVALIDATION_EVIDENCE_REJECTED',
          referenceEntityType: 'revalidation_tasks',
          referenceEntityId: 'task-reval-1',
        }),
      );
    });

    it('deducts 0.1 from surveyor reliability score when 3 reviewers reject revalidation evidence as INVALID', async () => {
      const profile = { userId: 'surveyor-bad', reliabilityScore: 0.6 };
      const surveyorProfiles = {
        findOne: jest.fn().mockResolvedValue(profile),
        save: jest.fn(async (p: any) => p),
      } as any;
      const surveyorReputationRepo = {
        create: jest.fn((v: any) => v),
        save: jest.fn(async (v: any) => v),
      } as any;
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('SELECT verified_sign_id') && sql.includes('FROM revalidation_tasks')) {
          return [{ verified_sign_id: 'sign-2' }];
        }
        if (sql.includes('FROM verified_traffic_signs') && sql.includes('FOR UPDATE')) {
          return [{ id: 'sign-2' }];
        }
        if (sql.includes('FROM revalidation_tasks') && sql.includes('FOR UPDATE')) {
          return [{ id: 'task-reval-reject', verified_sign_id: 'sign-2', reward_credits: 10, status: TaskStatus.EVALUATING }];
        }
        if (sql.includes('FROM revalidation_evidences')) {
          return [{ id: 'ev-bad', user_id: 'surveyor-bad', evidence_type: 'STILL_ACTIVE' }];
        }
        if (sql.includes('SELECT decision, reviewer_id, evidence_id')) {
          return [
            { decision: 'INVALID', reviewer_id: 'rev-1', evidence_id: 'ev-bad', suggested_sign_type_id: null },
            { decision: 'INVALID', reviewer_id: 'rev-2', evidence_id: 'ev-bad', suggested_sign_type_id: null },
            { decision: 'INVALID', reviewer_id: 'rev-3', evidence_id: 'ev-bad', suggested_sign_type_id: null },
          ];
        }
        return [];
      });
      const dataSource = {
        query,
        transaction: jest.fn((cb: any) => cb({ query })),
      } as unknown as DataSource;

      const service = new RevalidationService(
        {} as any,
        {} as any,
        {} as any,
        dataSource,
        {} as MinioStorageService,
        { resolveRewardAmount: jest.fn().mockResolvedValue(10), creditUser: jest.fn().mockResolvedValue(undefined) } as unknown as WalletService,
        { createBulk: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        surveyorProfiles,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        surveyorReputationRepo,
      );

      const res = await service.evaluateRevalidationConsensus('task-reval-reject');

      expect(res.escalatedToModeration).toBe(true);
      expect(profile.reliabilityScore).toBe(0.5);
      expect(surveyorReputationRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          surveyorId: 'surveyor-bad',
          previousScore: 0.6,
          newScore: 0.5,
          delta: -0.1,
          changeReason: 'REVALIDATION_EVIDENCE_REJECTED',
          referenceEntityType: 'revalidation_tasks',
          referenceEntityId: 'task-reval-reject',
        }),
      );
    });
  });
});
