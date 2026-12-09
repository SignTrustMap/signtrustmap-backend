import { ForbiddenException } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { ModerationCase, ModerationStatus, ModerationType } from '../infrastructure/persistence/moderation-case.entity';
import { ModerationAction } from '../infrastructure/persistence/moderation-action.entity';
import { MissingSignTypeReport, MissingTypeStatus } from '../infrastructure/persistence/missing-sign-type-report.entity';
import { SignCategory } from '../../catalog/sign-category.entity';
import { TrafficSignType } from '../../catalog/traffic-sign-type.entity';
import { UnverifiedSignCandidate, CandidateStatus } from '../../survey/infrastructure/persistence/unverified-sign-candidate.entity';
import { CandidateRecaptureRequest } from '../../reviews/infrastructure/persistence/candidate-recapture-request.entity';
import { User } from '../../auth/infrastructure/persistence/user.entity';
import { NotificationsService } from '../../notifications/notifications.service';
import { CatalogService } from '../../catalog/catalog.service';
import { CatalogSyncService } from '../../../integrations/catalog-sync/catalog-sync.service';
import { ModerationService } from './moderation.service';

describe('ModerationService (Scenario #4: missing sign type)', () => {
  function buildService() {
    const cases = { findOne: jest.fn(), findAndCount: jest.fn().mockResolvedValue([[], 0]), find: jest.fn().mockResolvedValue([]), save: jest.fn((v: any) => v), create: jest.fn((v: any) => v), createQueryBuilder: jest.fn() };
    const actions = { create: jest.fn((v: any) => v), save: jest.fn((v: any) => v), find: jest.fn().mockResolvedValue([]) };
    const missing = { findOne: jest.fn(), findAndCount: jest.fn().mockResolvedValue([[], 0]), save: jest.fn((v: any) => v), createQueryBuilder: jest.fn() };
    const catRepo = { findOne: jest.fn(), create: jest.fn((v: any) => v), save: jest.fn((v: any) => v) };
    const signTypeRepo = { findOne: jest.fn(), create: jest.fn((v: any) => v), save: jest.fn((v: any) => v) };
    const candRepo = { findOne: jest.fn(), update: jest.fn().mockResolvedValue(undefined), create: jest.fn((v: any) => v), save: jest.fn((v: any) => v) };
    const dataSource = {
      query: jest.fn().mockImplementation((sql: string) =>
        sql.includes('SELECT DISTINCT split_part')
          ? [{ prefix: 'P' }, { prefix: 'W' }, { prefix: 'I' }]
          : [],
      ),
      transaction: jest.fn(),
    };
    const notifications = { create: jest.fn().mockResolvedValue(undefined), createBulk: jest.fn().mockResolvedValue(undefined) };
    const catalogService = { createSignType: jest.fn() };
    const catalogSyncService = { syncLabels: jest.fn().mockResolvedValue(undefined) };
    const minioStorageService = {
      putObject: jest.fn().mockResolvedValue(undefined),
      getPublicUrl: jest.fn().mockImplementation((_bucket: string, objectName: string) => 'https://s3.test/' + objectName),
      removeObject: jest.fn().mockResolvedValue(undefined),
    };
    const service = new ModerationService(
      cases as unknown as Repository<ModerationCase>,
      actions as unknown as Repository<ModerationAction>,
      missing as unknown as Repository<MissingSignTypeReport>,
      catRepo as unknown as Repository<SignCategory>,
      signTypeRepo as unknown as Repository<TrafficSignType>,
      candRepo as unknown as Repository<UnverifiedSignCandidate>,
      dataSource as unknown as DataSource,
      notifications as unknown as NotificationsService,
      catalogService as unknown as CatalogService,
      catalogSyncService as unknown as CatalogSyncService,
      minioStorageService as any,
    );
    return { service, cases, actions, missing, catRepo, signTypeRepo, candRepo, dataSource, notifications, catalogService, catalogSyncService, minioStorageService };
  }

  function representativeImage(): Express.Multer.File {
    return {
      originalname: 'sign.jpg',
      mimetype: 'image/jpeg',
      buffer: Buffer.from([0xff, 0xd8, 0xff, 0x00]),
      size: 4,
    } as Express.Multer.File;
  }

  it('parks the candidate on MISSING_TYPE_HOLD when a reviewer reports a missing type', async () => {
    const { service, candRepo, missing, catRepo, dataSource } = buildService();
    catRepo.findOne.mockResolvedValue({ id: 1, code: 'PROHIBITORY' });
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([{ id: 'C1', status: CandidateStatus.PENDING_REVIEW }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'C1' }]),
      create: jest.fn((_e: any, d: any) => ({ ...d })),
      save: jest.fn(async (r: any) => ({ ...r, id: 'report-1' })),
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    const result = await service.reportMissingType('U1', {
      candidateId: 'C1',
      proposedCategoryId: 1,
    });

    expect(manager.query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('FOR UPDATE'),
      ['C1'],
    );
    expect(manager.create).toHaveBeenCalledWith(MissingSignTypeReport, expect.objectContaining({
      candidateId: 'C1',
      originalReporterId: 'U1',
      proposedName: null,
      proposedCategoryId: 1,
    }));
    expect(manager.query).toHaveBeenLastCalledWith(
      expect.stringContaining("SET status = $2"),
      ['C1', CandidateStatus.MISSING_TYPE_HOLD],
    );
    expect(candRepo.findOne).not.toHaveBeenCalled();
    expect(missing.findOne).not.toHaveBeenCalled();
    expect(result.id).toBe('report-1');
  });

  it('rejects a report without a candidate', async () => {
    const { service, dataSource } = buildService();

    await expect(service.reportMissingType('U1', {} as any)).rejects.toThrow(
      'candidateId is required',
    );

    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('rejects a name-only report without a candidate', async () => {
    const { service, dataSource } = buildService();
    await expect(service.reportMissingType('U1', { proposedName: 'No Horn' } as any))
      .rejects.toThrow('candidateId is required');
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('rejects duplicate active reports for a candidate', async () => {
    const { service, dataSource } = buildService();
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([{ id: 'C1', status: CandidateStatus.PENDING_REVIEW }])
        .mockResolvedValueOnce([{ id: 'report-existing' }]),
      create: jest.fn(),
      save: jest.fn(),
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    await expect(service.reportMissingType('U1', { candidateId: 'C1' })).rejects.toThrow(
      'An active new-sign report already exists for candidate C1',
    );

    expect(manager.create).not.toHaveBeenCalled();
    expect(manager.query).toHaveBeenCalledTimes(2);
  });

  it('rejecting a report marks the linked candidate REJECTED and notifies the reporter', async () => {
    const { service, missing, candRepo, dataSource, notifications } = buildService();
    missing.findOne.mockResolvedValue({ id: 'R1', status: MissingTypeStatus.PENDING, candidateId: 'C1', proposedName: 'No Horn', reporterId: 'U1' });
    candRepo.findOne.mockResolvedValue({ id: 'C1', status: CandidateStatus.MISSING_TYPE_HOLD });
    dataSource.query.mockResolvedValue([]);

    await service.updateMissingReport('R1', 'staff-1', { status: MissingTypeStatus.REJECTED });

    expect(candRepo.update).toHaveBeenCalledWith({ id: 'C1' }, { status: CandidateStatus.REJECTED });
    expect(notifications.create).toHaveBeenCalledWith('U1', 'MISSING_TYPE_REJECTED', expect.any(String), expect.any(String), 'missing_sign_type_report', 'R1');
  });

  it('rejects a staff action when the report is no longer actionable', async () => {
    const { service, missing } = buildService();
    missing.findOne.mockResolvedValue({ id: 'R1', status: MissingTypeStatus.MERGED });

    await expect(service.updateMissingReport('R1', 'staff-1', { actionType: 'REJECT' }))
      .rejects.toThrow('Report must be PENDING or INCOMPLETE');
    expect(missing.save).not.toHaveBeenCalled();
  });

  it('escalates a report with preliminary notes and records an audit action', async () => {
    const { service, missing, dataSource } = buildService();
    const report = {
      id: 'R1',
      status: MissingTypeStatus.PENDING,
      candidateId: null,
      reporterId: 'U1',
      proposedName: 'Unknown sign',
      staffNotes: null,
    };
    missing.findOne
      .mockResolvedValueOnce(report)
      .mockResolvedValueOnce({ ...report, status: MissingTypeStatus.ESCALATED_ADMIN });
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([{ id: 'R1', status: MissingTypeStatus.PENDING }])
        .mockResolvedValueOnce([{ id: 'R1' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'CASE1' }])
        .mockResolvedValueOnce([]),
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    await service.updateMissingReport('R1', 'staff-1', {
      actionType: 'ESCALATE_ADMIN',
      staffNotes: 'Possible regulatory sign; needs admin review.',
    });

    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('SET status = $2, staff_notes = $3'),
      ['R1', MissingTypeStatus.ESCALATED_ADMIN, 'Possible regulatory sign; needs admin review.', 'staff-1', MissingTypeStatus.PENDING],
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining("'ESCALATE_ADMIN'"),
      ['CASE1', 'staff-1', 'Possible regulatory sign; needs admin review.'],
    );
  });

  it('requires preliminary notes before escalating a report', async () => {
    const { service, missing, cases } = buildService();
    missing.findOne.mockResolvedValue({ id: 'R1', status: MissingTypeStatus.PENDING });

    await expect(service.updateMissingReport('R1', 'staff-1', { actionType: 'ESCALATE_ADMIN' }))
      .rejects.toThrow('staffNotes is required for ESCALATE_ADMIN');
    expect(cases.save).not.toHaveBeenCalled();
  });

  it('rejects a report and its held candidate atomically with an audit action', async () => {
    const { service, missing, dataSource, notifications } = buildService();
    const report = {
      id: 'R1',
      status: MissingTypeStatus.PENDING,
      candidateId: 'C1',
      reporterId: 'U1',
      proposedName: 'Unknown sign',
    };
    missing.findOne
      .mockResolvedValueOnce(report)
      .mockResolvedValueOnce({ ...report, status: MissingTypeStatus.REJECTED });
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([{
          id: 'R1',
          candidate_id: 'C1',
          reporter_id: 'U1',
          original_reporter_id: 'U1',
          proposed_name: 'Unknown sign',
          status: MissingTypeStatus.PENDING,
        }])
        .mockResolvedValueOnce([{ id: 'C1', status: CandidateStatus.MISSING_TYPE_HOLD }])
        .mockResolvedValueOnce([{ id: 'R1' }])
        .mockResolvedValueOnce([{ id: 'C1' }])
        .mockResolvedValueOnce([{ id: 'C2-BOUNTY' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'CASE1' }])
        .mockResolvedValueOnce([]),
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    await service.updateMissingReport('R1', 'staff-1', { actionType: 'REJECT' });

    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE unverified_sign_candidates'),
      ['C1', CandidateStatus.REJECTED, null, CandidateStatus.MISSING_TYPE_HOLD],
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO unverified_sign_candidates'),
      ['C1', CandidateStatus.PENDING_REVIEW, 15],
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO candidate_geo_estimations'),
      ['C2-BOUNTY', 'C1'],
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining("VALUES ($1, $2, $3, $4)"),
      ['CASE1', 'REJECT', 'staff-1', null],
    );
    expect(notifications.create).toHaveBeenCalledWith(
      'U1', 'MISSING_TYPE_REJECTED', expect.any(String), expect.any(String),
      'missing_sign_type_report', 'R1',
    );
  });

  it('preserves catalog merge semantics while applying the staff merge transactionally', async () => {
    const { service, missing, signTypeRepo, dataSource } = buildService();
    const report = {
      id: 'R1',
      status: MissingTypeStatus.PENDING,
      candidateId: 'C1',
      reporterId: 'U1',
      proposedName: 'Unknown sign',
    };
    missing.findOne
      .mockResolvedValueOnce(report)
      .mockResolvedValueOnce({ ...report, status: MissingTypeStatus.MERGED, mergedIntoSignTypeId: 42 });
    signTypeRepo.findOne.mockResolvedValue({ id: 42 });
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([{ id: 'R1', candidate_id: 'C1', reporter_id: 'U1', proposed_name: 'Unknown sign', status: MissingTypeStatus.PENDING }])
        .mockResolvedValueOnce([{ id: 'C1', status: CandidateStatus.MISSING_TYPE_HOLD }])
        .mockResolvedValueOnce([{ id: 'R1' }])
        .mockResolvedValueOnce([{ id: 'C1' }])
        .mockResolvedValueOnce([{ id: 'CASE1' }])
        .mockResolvedValueOnce([]),
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    await service.updateMissingReport('R1', 'staff-1', {
      actionType: 'MERGE',
      mergedSignTypeId: 42,
    });

    expect(signTypeRepo.findOne).toHaveBeenCalledWith({ where: { id: 42 } });
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('SET status = $2, predicted_sign_type_id'),
      ['C1', CandidateStatus.PENDING_REVIEW, 42, CandidateStatus.MISSING_TYPE_HOLD],
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining("VALUES ($1, $2, $3, $4)"),
      ['CASE1', 'MERGE', 'staff-1', null],
    );
  });

  it('requests a report-linked recapture and updates report, candidate, case, and audit atomically', async () => {
    const { service, missing, dataSource, notifications } = buildService();
    const report = {
      id: 'R1',
      status: MissingTypeStatus.INCOMPLETE,
      candidateId: 'C1',
      reporterId: 'U1',
      proposedName: null,
    };
    missing.findOne.mockResolvedValue(report);
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([{
          id: 'R1',
          candidate_id: 'C1',
          reporter_id: 'U1',
          proposed_name: null,
          status: MissingTypeStatus.PENDING,
        }])
        .mockResolvedValueOnce([{
          id: 'C1',
          status: CandidateStatus.MISSING_TYPE_HOLD,
        }])
        .mockResolvedValueOnce([]) // no active requests
        .mockResolvedValueOnce([{ id: 'SURV1', full_name: 'Surveyor One', status: 'ACTIVE' }]) // existing candidate surveyor
        .mockResolvedValueOnce([{ id: 'R1' }])
        .mockResolvedValueOnce([{ id: 'C1' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'CASE1' }])
        .mockResolvedValueOnce([]),
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    const result = await service.updateMissingReport('R1', 'staff-1', {
      actionType: 'REQUEST_RECAPTURE',
      actionNote: 'Please recapture from the same location.',
    });

    expect(result).toMatchObject({ id: 'R1', status: MissingTypeStatus.INCOMPLETE });
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('missing_type_report_id'),
      ['C1', 'staff-1', 'SURV1', 'R1', 'Please recapture from the same location.'],
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining("SET status = $2"),
      ['C1', CandidateStatus.RECAPTURE_REQUESTED, CandidateStatus.MISSING_TYPE_HOLD],
    );
    expect(notifications.create).toHaveBeenCalledWith(
      'SURV1',
      'IMAGE_RECAPTURE_REQUESTED',
      expect.any(String),
      expect.any(String),
      'candidate',
      'C1',
    );
    expect(notifications.create).toHaveBeenCalledWith(
      'U1',
      'MISSING_TYPE_INCOMPLETE',
      expect.any(String),
      expect.any(String),
      'missing_sign_type_report',
      'R1',
    );
    expect(notifications.create).toHaveBeenCalledTimes(2);
  });

  it('automatically selects and records 3 random active surveyors when report has no surveyor responsible', async () => {
    const { service, dataSource, missing, notifications } = buildService();
    missing.findOne.mockResolvedValue({
      id: 'R1',
      status: MissingTypeStatus.INCOMPLETE,
      candidateId: 'C1',
    });
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([{
          id: 'R1',
          candidate_id: 'C1',
          reporter_id: 'U1',
          proposed_name: null,
          status: MissingTypeStatus.PENDING,
        }])
        .mockResolvedValueOnce([{ id: 'C1', status: CandidateStatus.MISSING_TYPE_HOLD }])
        .mockResolvedValueOnce([]) // no active requests
        .mockResolvedValueOnce([]) // no existing surveyor found
        .mockResolvedValueOnce([
          { id: 'RANDOM_SURV_1', full_name: 'Random Surveyor 1', email: 'surv1@stm.dev' },
          { id: 'RANDOM_SURV_2', full_name: 'Random Surveyor 2', email: 'surv2@stm.dev' },
          { id: 'RANDOM_SURV_3', full_name: 'Random Surveyor 3', email: 'surv3@stm.dev' },
        ]) // 3 random surveyors chosen
        .mockResolvedValueOnce([{ id: 'R1' }])
        .mockResolvedValueOnce([{ id: 'C1' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'CASE1' }])
        .mockResolvedValueOnce([]),
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    const result = await service.updateMissingReport('R1', 'staff-1', {
      actionType: 'REQUEST_RECAPTURE',
      actionNote: 'Please recapture.',
    });

    expect(result).toMatchObject({ id: 'R1', status: MissingTypeStatus.INCOMPLETE });
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('candidate_recapture_requests'),
      expect.arrayContaining(['RANDOM_SURV_1']),
    );
    expect(notifications.create).toHaveBeenCalledWith(
      'RANDOM_SURV_1',
      'IMAGE_RECAPTURE_REQUESTED',
      expect.any(String),
      expect.any(String),
      'candidate',
      'C1',
    );
    expect(notifications.create).toHaveBeenCalledWith(
      'RANDOM_SURV_2',
      'IMAGE_RECAPTURE_REQUESTED',
      expect.any(String),
      expect.any(String),
      'candidate',
      'C1',
    );
    expect(notifications.create).toHaveBeenCalledWith(
      'RANDOM_SURV_3',
      'IMAGE_RECAPTURE_REQUESTED',
      expect.any(String),
      expect.any(String),
      'candidate',
      'C1',
    );
  });

  it('throws BadRequestException when no active surveyor can be found in the system', async () => {
    const { service, dataSource, missing } = buildService();
    missing.findOne.mockResolvedValue({
      id: 'R1',
      status: MissingTypeStatus.PENDING,
      candidateId: 'C1',
    });
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([{
          id: 'R1',
          candidate_id: 'C1',
          reporter_id: 'U1',
          proposed_name: null,
          status: MissingTypeStatus.PENDING,
        }])
        .mockResolvedValueOnce([{ id: 'C1', status: CandidateStatus.MISSING_TYPE_HOLD }])
        .mockResolvedValueOnce([]) // no active requests
        .mockResolvedValueOnce([]) // no existing surveyor found
        .mockResolvedValueOnce([]), // no random surveyor found in system
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    await expect(service.updateMissingReport('R1', 'staff-1', {
      actionType: 'REQUEST_RECAPTURE',
      actionNote: 'Please recapture.',
    })).rejects.toThrow('Không tìm thấy Surveyor nào đang hoạt động trong hệ thống để phân công nhiệm vụ chụp lại.');
  });

  it('assigns recapture request to specified surveyor when staff provides assignedSurveyorId', async () => {
    const { service, dataSource, missing } = buildService();
    missing.findOne.mockResolvedValue({
      id: 'R1',
      status: MissingTypeStatus.INCOMPLETE,
      candidateId: 'C1',
    });
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([{
          id: 'R1',
          candidate_id: 'C1',
          reporter_id: 'U1',
          proposed_name: null,
          status: MissingTypeStatus.PENDING,
        }])
        .mockResolvedValueOnce([{ id: 'C1', status: CandidateStatus.MISSING_TYPE_HOLD }])
        .mockResolvedValueOnce([]) // no active requests
        .mockResolvedValueOnce([{ id: 'SURV_EXPLICIT', full_name: 'Explicit Surveyor', status: 'ACTIVE' }]) // assigned surveyor validation
        .mockResolvedValueOnce([{ id: 'R1' }])
        .mockResolvedValueOnce([{ id: 'C1' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'CASE1' }])
        .mockResolvedValueOnce([]),
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    const result = await service.updateMissingReport('R1', 'staff-1', {
      actionType: 'REQUEST_RECAPTURE',
      actionNote: 'Please recapture from the same location.',
      assignedSurveyorId: 'SURV_EXPLICIT',
    });

    expect(result).toMatchObject({ id: 'R1', status: MissingTypeStatus.INCOMPLETE });
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO candidate_recapture_requests'),
      ['C1', 'staff-1', 'SURV_EXPLICIT', 'R1', 'Please recapture from the same location.'],
    );
  });

  it('rejects an escalated report through the admin decision path and records the action', async () => {
    const { service, missing, dataSource, notifications } = buildService();
    missing.findOne.mockResolvedValue({
      id: 'R1',
      status: MissingTypeStatus.REJECTED,
      candidateId: null,
      reporterId: 'REVIEWER1',
      proposedName: null,
    });
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([{
          id: 'R1',
          candidate_id: null,
          reporter_id: 'REVIEWER1',
          proposed_name: null,
          status: MissingTypeStatus.ESCALATED_ADMIN,
        }])
        .mockResolvedValueOnce([{ id: 'R1' }])
        .mockResolvedValueOnce([{ id: 'CASE1' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]),
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    const result = await service.applyAdminMissingReportAction('R1', 'ADMIN1', {
      actionType: 'REJECT',
      reason: 'Evidence does not support the report.',
    });

    if (!('status' in result)) throw new Error('Expected admin report rejection response');
    expect(result.status).toBe(MissingTypeStatus.REJECTED);
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO moderation_actions'),
      ['CASE1', 'REJECT', 'ADMIN1', 'Evidence does not support the report.'],
    );
    expect(notifications.create).toHaveBeenCalledWith(
      'REVIEWER1', 'MISSING_TYPE_REJECTED', expect.any(String), expect.any(String),
      'missing_sign_type_report', 'R1',
    );
  });

  it('requires a ban target and reason for admin ban decisions', async () => {
    const { service, dataSource } = buildService();

    await expect(service.applyAdminMissingReportAction('R1', 'ADMIN1', {
      actionType: 'BAN_USER',
      reason: 'Policy violation',
    })).rejects.toThrow('banTarget is required for BAN_USER');
    await expect(service.applyAdminMissingReportAction('R1', 'ADMIN1', {
      actionType: 'REJECT',
      reason: '   ',
    })).rejects.toThrow('reason is required for an admin decision');
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('bans the original reviewer selected for a new-sign report', async () => {
    const { service, missing, dataSource, notifications } = buildService();
    missing.findOne.mockResolvedValue({
      id: 'R1',
      status: MissingTypeStatus.REJECTED,
      candidateId: null,
      reporterId: 'REVIEWER1',
      proposedName: 'Unknown sign',
    });
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([{
          id: 'R1',
          candidate_id: null,
          reporter_id: 'REVIEWER1',
          original_reporter_id: 'ORIGINAL_REVIEWER',
          proposed_name: 'Unknown sign',
          status: MissingTypeStatus.ESCALATED_ADMIN,
          reviewed_by: 'STAFF1',
        }])
        .mockResolvedValueOnce([{ id: 'ORIGINAL_REVIEWER', status: 'ACTIVE' }])
        .mockResolvedValueOnce([{ id: 'R1' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'CASE1' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]),
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    const result = await service.applyAdminMissingReportAction('R1', 'ADMIN1', {
      actionType: 'BAN_USER',
      banTarget: 'REVIEWER',
      reason: 'Confirmed abuse of reporting.',
    });

    if (!('bannedUser' in result)) throw new Error('Expected admin ban response');
    expect(result.bannedUser).toEqual({ id: 'ORIGINAL_REVIEWER', oldStatus: 'ACTIVE', newStatus: 'BANNED' });
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM users u'),
      ['ORIGINAL_REVIEWER', 'REVIEWER'],
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_status_history'),
      ['ORIGINAL_REVIEWER', 'ACTIVE', 'Confirmed abuse of reporting.', 'ADMIN1'],
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('ADMIN_NEW_SIGN_USER_BAN'),
      [
        'ADMIN1',
        'ORIGINAL_REVIEWER',
        JSON.stringify({ status: 'ACTIVE' }),
        JSON.stringify({
          status: 'BANNED',
          reason: 'Confirmed abuse of reporting.',
          reportId: 'R1',
          targetRole: 'REVIEWER',
        }),
      ],
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO moderation_actions'),
      ['CASE1', 'BAN_USER', 'ADMIN1', 'REVIEWER user ORIGINAL_REVIEWER banned: Confirmed abuse of reporting.'],
    );
    expect(notifications.create).toHaveBeenCalled();
  });

  it('lets Admin request recapture from an escalated report and resolves the escalation case', async () => {
    const { service, missing, dataSource } = buildService();
    missing.findOne.mockResolvedValue({
      id: 'R1',
      status: MissingTypeStatus.INCOMPLETE,
      candidateId: 'C1',
      reporterId: 'REVIEWER1',
      proposedName: 'Unknown sign',
    });
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([{
          id: 'R1',
          candidate_id: 'C1',
          reporter_id: 'REVIEWER1',
          proposed_name: 'Unknown sign',
          status: MissingTypeStatus.ESCALATED_ADMIN,
        }])
        .mockResolvedValueOnce([{
          id: 'C1',
          status: CandidateStatus.MISSING_TYPE_HOLD,
        }])
        .mockResolvedValueOnce([]) // no active requests
        .mockResolvedValueOnce([{ id: 'SURV_ADMIN', full_name: 'Admin Surveyor', status: 'ACTIVE' }]) // surveyor validation
        .mockResolvedValueOnce([{ id: 'R1' }])
        .mockResolvedValueOnce([{ id: 'C1' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'ESCALATION_CASE' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]),
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    const result = await service.applyAdminMissingReportAction('R1', 'ADMIN1', {
      actionType: 'REQUEST_RECAPTURE',
      reason: 'Image evidence is insufficient.',
      assignedSurveyorId: 'SURV_ADMIN',
    });

    if (!('status' in result)) throw new Error('Expected admin recapture response');
    expect(result.status).toBe(MissingTypeStatus.INCOMPLETE);
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('WHERE id = $1 AND status = $5'),
      ['R1', MissingTypeStatus.INCOMPLETE, 'Image evidence is insufficient.', 'ADMIN1', MissingTypeStatus.ESCALATED_ADMIN],
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE moderation_cases'),
      ['ESCALATION_CASE', 'RESOLVED', 'Image evidence is insufficient.'],
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO candidate_recapture_requests'),
      ['C1', 'ADMIN1', 'SURV_ADMIN', 'R1', 'Image evidence is insufficient.'],
    );
  });

  it('returns reopened PENDING reports with replacement candidate evidence in the Staff queue', async () => {
    const { service, missing, dataSource } = buildService();
    missing.findAndCount.mockResolvedValue([[{ id: 'R1', status: MissingTypeStatus.PENDING, candidateId: 'C1' }], 1]);
    dataSource.query.mockResolvedValue([{
      id: 'C1', predicted_sign_type_id: 7, confidence_score: 0.9,
      best_frame_url: 'stm-sign-crops/recaptures/frame.jpg',
      sign_crop_url: 'stm-sign-crops/recaptures/crop.jpg', status: CandidateStatus.MISSING_TYPE_HOLD,
      longitude: 106.6, latitude: 10.7,
    }]);
    const result = await service.listMissingReports(MissingTypeStatus.PENDING, 1, 20);
    expect(result.items[0]).toMatchObject({
      id: 'R1', status: MissingTypeStatus.PENDING,
      candidate: expect.objectContaining({
        bestFrameUrl: 'stm-sign-crops/recaptures/frame.jpg',
        signCropUrl: 'stm-sign-crops/recaptures/crop.jpg',
        status: CandidateStatus.MISSING_TYPE_HOLD,
      }),
    });
  });

  it('creates an associated recapture request and resolves a moderation case transactionally', async () => {
    const { service, cases, dataSource } = buildService();
    cases.findOne.mockResolvedValue({ id: 'CASE1', status: 'IN_REVIEW', targetEntityType: 'candidate', targetEntityId: 'C1' });
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([{ id: 'CASE1', status: 'IN_REVIEW', target_entity_id: 'C1' }])
        .mockResolvedValueOnce([{ id: 'C1', status: CandidateStatus.MISSING_TYPE_HOLD }])
        .mockResolvedValueOnce([]) // no active requests
        .mockResolvedValueOnce([{ id: 'REPORT1' }])
        .mockResolvedValueOnce([{ id: 'STAFF_SURV', full_name: 'Staff Surveyor', status: 'ACTIVE' }]) // surveyor validation
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'CASE1', status: 'RESOLVED', target_entity_id: 'C1' }])
        .mockResolvedValueOnce([]),
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    const result = await service.resolveCase('CASE1', 'STAFF1', {
      actionType: 'REQUEST_RECAPTURE',
      resolutionNote: 'Please recapture',
      assignedSurveyorId: 'STAFF_SURV',
    } as any);

    expect(result.status).toBe('RESOLVED');
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('missing_type_report_id'),
      ['C1', 'STAFF1', 'STAFF_SURV', 'REPORT1', 'Please recapture'],
    );
  });

  it('rejects ambiguous moderation recapture association before changing case or candidate', async () => {
    const { service, cases, dataSource } = buildService();
    cases.findOne.mockResolvedValue({ id: 'CASE1', status: 'IN_REVIEW', targetEntityType: 'candidate', targetEntityId: 'C1' });
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([{ id: 'CASE1', status: 'IN_REVIEW', target_entity_id: 'C1' }])
        .mockResolvedValueOnce([{ id: 'C1', status: CandidateStatus.MISSING_TYPE_HOLD, surveyor_id: 'SURV1' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'REPORT1' }, { id: 'REPORT2' }]),
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    await expect(service.resolveCase('CASE1', 'STAFF1', { actionType: 'REQUEST_RECAPTURE' } as any))
      .rejects.toThrow('expected exactly one INCOMPLETE');
    expect(manager.query).not.toHaveBeenCalledWith(expect.stringContaining("SET status = 'RECAPTURE_REQUESTED'"), expect.anything());
  });

  it('throws ForbiddenException when non-admin staff attempts to resolveCase with APPROVED actionType', async () => {
    const { service, cases } = buildService();
    cases.findOne.mockResolvedValue({ id: 'CASE1', status: 'IN_REVIEW', targetEntityType: 'missing_sign_type_report', targetEntityId: 'R1' });

    await expect(service.resolveCase('CASE1', 'STAFF1', { actionType: 'APPROVED', reportId: 'R1' } as any, 'STAFF'))
      .rejects.toThrow(ForbiddenException);
  });

  it('allows resolveCase with APPROVED actionType when userRole is array containing ADMIN', async () => {
    const { service, cases, missing, catRepo, catalogService } = buildService();
    cases.findOne.mockResolvedValue({ id: 'CASE1', status: 'IN_REVIEW', targetEntityType: 'missing_sign_type_report', targetEntityId: 'R1' });
    missing.findOne.mockResolvedValue({ id: 'R1', status: MissingTypeStatus.PENDING, proposedCategoryId: 1 });
    catRepo.findOne.mockResolvedValue({ id: 1, code: 'PROHIBITORY' });
    catalogService.createSignType.mockResolvedValue({ id: 42, signCode: 'P.128a' });

    await service.resolveCase('CASE1', 'ADMIN1', { actionType: 'APPROVED', reportId: 'R1' } as any, ['ADMIN', 'STAFF']);
    expect(cases.save).toHaveBeenCalledWith(expect.objectContaining({ status: 'RESOLVED' }));
  });

  it('resolveCase returns idempotently when a CATALOG_PROPOSAL case is already RESOLVED and its report is APPROVED', async () => {
    const { service, cases, missing } = buildService();
    const resolvedCase = {
      id: 'CASE1',
      caseType: 'CATALOG_PROPOSAL',
      status: 'RESOLVED',
      targetEntityType: 'missing_sign_type_report',
      targetEntityId: 'R1',
    };
    cases.findOne.mockResolvedValue(resolvedCase);
    missing.findOne.mockResolvedValue({ id: 'R1', status: MissingTypeStatus.APPROVED });

    const res = await service.resolveCase('CASE1', 'ADMIN1', { actionType: 'APPROVED', reportId: 'R1' } as any, ['ADMIN']);
    expect(res).toBe(resolvedCase);
    expect(cases.save).not.toHaveBeenCalled();
  });

  it('approve-and-create-type automatically closes open moderation cases for the approved report', async () => {
    const { service, cases, actions, missing, catRepo, signTypeRepo, dataSource, catalogService } = buildService();
    const report = { id: 'R1', status: MissingTypeStatus.ESCALATED_ADMIN, candidateId: null, proposedName: 'No Horn', proposedCategoryId: 1, reporterId: 'U1' };
    const openCase = { id: 'CASE-OPEN', caseType: 'CATALOG_PROPOSAL', targetEntityType: 'missing_sign_type_report', targetEntityId: 'R1', status: 'PENDING', assignedStaffId: null };
    missing.findOne.mockResolvedValue(report);
    catRepo.findOne.mockResolvedValue({ id: 1, code: 'PROHIBITORY' });
    signTypeRepo.findOne.mockResolvedValue(null);
    catalogService.createSignType.mockResolvedValue({ id: 42, signCode: 'P.128a' });
    cases.find.mockResolvedValue([openCase]);
    dataSource.query.mockImplementation((sql: string) =>
      sql.includes('SELECT DISTINCT split_part') ? [{ prefix: 'P' }] : [],
    );

    await service.approveAndCreateType('R1', 'ADMIN1', {
      signCode: 'P.128a',
      nameVi: 'Cấm bấm còi',
      nameEn: 'No Horn',
      proposedCategoryId: 1,
      allowedVehicles: ['CAR'],
      staffNotes: 'ok',
    }, representativeImage());

    expect(cases.save).toHaveBeenCalledWith(expect.objectContaining({ id: 'CASE-OPEN', status: 'RESOLVED', resolutionNote: 'ok' }));
    expect(actions.save).toHaveBeenCalledWith(expect.objectContaining({ caseId: 'CASE-OPEN', actionType: 'APPROVED', performedBy: 'ADMIN1' }));
  });

  it('normalizes status OPEN to PENDING in listCases and excludes manual annotation cases', async () => {
    const { service, cases } = buildService();
    cases.findAndCount.mockResolvedValue([[], 0]);

    await service.listCases('OPEN', 1, 10);
    expect(cases.findAndCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'PENDING',
          caseType: expect.objectContaining({
            _type: 'not',
            _value: ModerationType.MANUAL_SURVEY_ANNOTATION,
          }),
        }),
      }),
    );
  });

  it('listManualAnnotationCases lists only MANUAL_SURVEY_ANNOTATION cases enriched with candidate image & bbox details', async () => {
    const { service, cases, dataSource } = buildService();
    cases.findAndCount.mockResolvedValue([
      [
        {
          id: 'case-ma-1',
          caseType: ModerationType.MANUAL_SURVEY_ANNOTATION,
          targetEntityType: 'unverified_sign_candidates',
          targetEntityId: 'cand-ma-1',
          status: 'PENDING',
          assignedStaffId: null,
        },
      ],
      1,
    ]);
    dataSource.query.mockResolvedValueOnce([
      {
        id: 'cand-ma-1',
        submission_id: 'sub-ma-1',
        candidate_status: 'ESCALATED_MODERATION',
        best_frame_url: 'https://s3.signmap.site/frame.jpg',
        sign_crop_url: 'https://s3.signmap.site/frame.jpg#box=0.1,0.2,0.5,0.6',
        manual_bounding_box: { xmin: 0.1, ymin: 0.2, xmax: 0.5, ymax: 0.6 },
        manual_annotation_notes: 'Hidden behind tree',
        manual_annotation_by: 'surveyor-1',
        predicted_sign_type_id: 102,
        sign_code: 'P.102',
        name_vi: 'Cấm đi ngược chiều',
        name_en: 'No Entry',
        surveyor_name: 'Surveyor One',
        surveyor_email: 's1@signmap.site',
        surveyor_avatar: null,
      },
    ]);

    const res = await service.listManualAnnotationCases('OPEN', 1, 10);
    expect(cases.findAndCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          caseType: ModerationType.MANUAL_SURVEY_ANNOTATION,
          status: 'PENDING',
        },
      }),
    );
    expect(res.total).toBe(1);
    expect(res.items[0]).toEqual(
      expect.objectContaining({
        id: 'case-ma-1',
        candidateId: 'cand-ma-1',
        bestFrameUrl: 'https://s3.signmap.site/frame.jpg',
        manualBoundingBox: { xmin: 0.1, ymin: 0.2, xmax: 0.5, ymax: 0.6 },
        predictedSignType: { id: 102, signCode: 'P.102', nameVi: 'Cấm đi ngược chiều', nameEn: 'No Entry' },
        surveyor: { id: 'surveyor-1', fullName: 'Surveyor One', email: 's1@signmap.site', avatarUrl: null },
      }),
    );
  });

  it('getManualAnnotationCase rejects non-manual-annotation cases with NotFoundException', async () => {
    const { service, cases } = buildService();
    cases.findOne.mockResolvedValue({
      id: 'case-esc-1',
      caseType: ModerationType.REVIEW_CONFLICT,
      targetEntityId: 'cand-1',
      status: 'PENDING',
    });

    await expect(service.getManualAnnotationCase('case-esc-1')).rejects.toThrow('Manual annotation case case-esc-1 not found');
  });

  it('approve-and-create-type provisions the sign type, bumps catalog version, releases the held candidate and triggers AI label sync', async () => {
    const { service, missing, catRepo, signTypeRepo, candRepo, dataSource, notifications, catalogService, catalogSyncService, minioStorageService } = buildService();
    const report = { id: 'R1', status: MissingTypeStatus.PENDING, candidateId: 'C1', proposedName: 'No Horn', proposedCategoryId: 1, reporterId: 'U1', suggestedShape: 'CIRCLE', suggestedColorScheme: null };
    missing.findOne.mockResolvedValue(report);
    catRepo.findOne.mockResolvedValue({ id: 1, code: 'PROHIBITORY' });
    signTypeRepo.findOne.mockResolvedValue(null);
    catalogService.createSignType.mockResolvedValue({ id: 42, signCode: 'P.128a' });
    dataSource.query.mockImplementation((sql: string) =>
      sql.includes('SELECT DISTINCT split_part')
        ? [{ prefix: 'P' }, { prefix: 'W' }, { prefix: 'I' }]
        : [],
    );

    const result = await service.approveAndCreateType('R1', 'staff-1', {
      signCode: 'P. 128A',
      nameVi: 'Cáº¥m báº¥m cÃ²i',
      nameEn: 'No Horn',
      proposedCategoryId: 1,
      aiLabelPrompt: 'a circular white sign with red border showing a crossed-out horn',
      allowedVehicles: ['CAR', 'MOTORCYCLE'],
    }, representativeImage());

    expect(catalogService.createSignType).toHaveBeenCalledWith(expect.objectContaining({
      signCode: 'P.128a',
      categoryId: 1,
      nameVi: 'Cáº¥m báº¥m cÃ²i',
      allowedVehicles: ['CAR', 'MOTORCYCLE'],
      representativeImageKey: expect.stringContaining('catalog/representative/P.128a-'),
    }));
    expect(minioStorageService.putObject).toHaveBeenCalledWith(
      'stm-sign-crops',
      expect.stringContaining('catalog/representative/P.128a-'),
      representativeImage().buffer,
      'image/jpeg',
    );
    expect(dataSource.query).toHaveBeenCalledWith(expect.stringContaining('SELECT DISTINCT split_part'));
    expect(dataSource.query).toHaveBeenCalledWith(expect.stringContaining('catalog_versions'), ['staff-1', expect.any(String), 42]);
    expect(candRepo.update).toHaveBeenCalledWith(
      { id: 'C1', status: CandidateStatus.MISSING_TYPE_HOLD },
      expect.objectContaining({
        predictedSignTypeId: 42,
        selectedSignTypeId: 42,
        selectedBy: 'staff-1',
        selectionReason: 'STAFF_ADMIN_CLASS_FINALIZED',
        status: CandidateStatus.WAITING_FOR_GPS,
        reviewRound: 2,
        votesCount: 0,
        firstVotedAt: null,
        bountyCredits: 15,
        isPromoted: true,
      }),
    );
    expect(missing.save).toHaveBeenCalledWith(expect.objectContaining({ status: MissingTypeStatus.APPROVED, mergedIntoSignTypeId: 42 }));
    expect(notifications.create).toHaveBeenCalledWith('U1', expect.stringContaining('MISSING_TYPE_APPROVED'), expect.any(String), expect.any(String), 'missing_sign_type_report', 'R1');
    expect(catalogSyncService.syncLabels).toHaveBeenCalledTimes(1);
    expect(result.createdSignType).toMatchObject({ id: 42, signCode: 'P.128a' });
    expect(result.report).toMatchObject({ status: MissingTypeStatus.APPROVED });
  });

  it('approve-and-create-type accepts canonical catalog sign code prefixes', async () => {
    const { service, missing, catRepo, signTypeRepo, dataSource, catalogService } = buildService();
    const report = { id: 'R1', status: MissingTypeStatus.PENDING, candidateId: 'C1', proposedName: 'Test Sign', proposedCategoryId: 1, reporterId: 'U1' };
    missing.findOne.mockResolvedValue(report);
    catRepo.findOne.mockResolvedValue({ id: 1, code: 'PROHIBITORY' });
    signTypeRepo.findOne.mockResolvedValue(null);
    catalogService.createSignType.mockResolvedValue({ id: 99, signCode: 'P.110' });
    dataSource.query.mockImplementation((sql: string) =>
      sql.includes('SELECT DISTINCT split_part') ? [{ prefix: 'P' }] : [],
    );

    const result = await service.approveAndCreateType('R1', 'staff-1', {
      signCode: ' p. 110 ',
      nameVi: 'Biá»ƒn kiá»ƒm thá»­',
      nameEn: 'Testing Sign',
      proposedCategoryId: 1,
      allowedVehicles: ['CAR'],
    }, representativeImage());

    expect(catalogService.createSignType).toHaveBeenCalledWith(expect.objectContaining({
      signCode: 'P.110',
      categoryId: 1,
      nameVi: 'Biá»ƒn kiá»ƒm thá»­',
      representativeImageKey: expect.stringContaining('catalog/representative/P.110-'),
    }));
    expect(result.createdSignType).toMatchObject({ id: 99, signCode: 'P.110' });
  });

  it('approve-and-create-type completes approval even if bumpCatalogVersion or candidate release throws', async () => {
    const { service, missing, catRepo, signTypeRepo, dataSource, catalogService, candRepo } = buildService();
    const report = { id: 'R1', status: MissingTypeStatus.PENDING, candidateId: 'C1', proposedName: 'No Horn', proposedCategoryId: 1, reporterId: 'U1' };
    missing.findOne.mockResolvedValue(report);
    catRepo.findOne.mockResolvedValue({ id: 1, code: 'PROHIBITORY' });
    signTypeRepo.findOne.mockResolvedValue(null);
    catalogService.createSignType.mockResolvedValue({ id: 42, signCode: 'P.128' });
    candRepo.update.mockRejectedValueOnce(new Error('PostgreSQL error'));
    dataSource.query.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT DISTINCT split_part')) return [{ prefix: 'P' }];
      if (sql.includes('catalog_versions') || sql.includes('UPDATE unverified_sign_candidates')) {
        throw new Error('PostgreSQL error');
      }
      return [];
    });

    const result = await service.approveAndCreateType('R1', 'staff-1', {
      signCode: 'P.128',
      nameVi: 'Cáº¥m báº¥m cÃ²i',
      nameEn: 'No Horn',
      proposedCategoryId: 1,
      allowedVehicles: ['CAR'],
    }, representativeImage());

    expect(missing.save).toHaveBeenCalledWith(expect.objectContaining({ status: MissingTypeStatus.APPROVED, mergedIntoSignTypeId: 42 }));
    expect(result.createdSignType).toMatchObject({ id: 42, signCode: 'P.128' });
    expect(result.report).toMatchObject({ status: MissingTypeStatus.APPROVED });
  });

  it('rejects an existing sign code instead of silently approving a different report into it', async () => {
    const { service, missing, catRepo, signTypeRepo, dataSource, catalogService } = buildService();
    const report = { id: 'R1', status: MissingTypeStatus.PENDING, candidateId: 'C1', proposedName: 'No Horn', proposedCategoryId: 1, reporterId: 'U1' };
    missing.findOne.mockResolvedValue(report);
    catRepo.findOne.mockResolvedValue({ id: 1, code: 'PROHIBITORY' });
    signTypeRepo.findOne.mockResolvedValue({ id: 751, signCode: 'P.128a' });
    dataSource.query.mockImplementation((sql: string) =>
      sql.includes('SELECT DISTINCT split_part') ? [{ prefix: 'P' }] : [],
    );

    await expect(service.approveAndCreateType('R1', 'staff-1', {
      signCode: 'P.128a',
      nameVi: 'Biá»ƒn P.128',
      nameEn: 'Sign P.128',
      proposedCategoryId: 1,
      allowedVehicles: ['CAR'],
    }, representativeImage())).rejects.toThrow('sign_code "P.128a" exists');

    expect(catalogService.createSignType).not.toHaveBeenCalled();
    expect(missing.save).not.toHaveBeenCalled();
    expect(dataSource.query).toHaveBeenCalledWith(expect.stringContaining('SELECT DISTINCT split_part'));
  });

  it('requires a valid image upload, sign-code prefix, and numbered sign-code format before creating a type', async () => {
    const { service, missing, catRepo, signTypeRepo, dataSource } = buildService();
    missing.findOne.mockResolvedValue({
      id: 'R1',
      status: MissingTypeStatus.PENDING,
      proposedName: 'Unknown sign',
    });
    catRepo.findOne.mockResolvedValue({ id: 1 });
    signTypeRepo.findOne.mockResolvedValue(null);

    await expect(service.approveAndCreateType('R1', 'ADMIN1', {
      signCode: 'P.128',
      allowedVehicles: ['CAR'],
    })).rejects.toThrow('Representative image upload is required');

    await expect(service.approveAndCreateType('R1', 'ADMIN1', {
      signCode: 'CUSTOM',
      allowedVehicles: ['CAR'],
    }, representativeImage())).rejects.toThrow('signCode must match PREFIX.number');

    await expect(service.approveAndCreateType('R1', 'ADMIN1', {
      signCode: 'X.128',
      allowedVehicles: ['CAR'],
    }, representativeImage())).rejects.toThrow('signCode prefix must match an existing catalog prefix');

    expect(dataSource.query).toHaveBeenCalledWith(expect.stringContaining('SELECT DISTINCT split_part'));
  });

  it('does not approve a report when catalog creation fails and removes the uploaded image', async () => {
    const { service, missing, catRepo, signTypeRepo, catalogService, minioStorageService } = buildService();
    missing.findOne.mockResolvedValue({
      id: 'R1',
      status: MissingTypeStatus.PENDING,
      proposedName: 'Unknown sign',
    });
    catRepo.findOne.mockResolvedValue({ id: 1 });
    signTypeRepo.findOne.mockResolvedValue(null);
    catalogService.createSignType.mockRejectedValue(new Error('catalog insert failed'));

    await expect(service.approveAndCreateType('R1', 'ADMIN1', {
      signCode: 'P.128a',
      allowedVehicles: ['CAR'],
    }, representativeImage())).rejects.toThrow('catalog insert failed');

    expect(missing.save).not.toHaveBeenCalled();
    expect(minioStorageService.putObject).toHaveBeenCalledTimes(1);
    expect(minioStorageService.removeObject).toHaveBeenCalledWith({
      bucket: 'stm-sign-crops',
      objectName: expect.stringContaining('catalog/representative/P.128a-'),
    });
  });

  it('syncs ModerationCase when a missing-type report is escalated to Admin and handles filter aliases', async () => {
    const { service, missing, cases, dataSource } = buildService();
    const report = { id: 'R-ESC', status: MissingTypeStatus.PENDING, candidateId: 'C1', staffNotes: 'Novel sign needing review' };
    missing.findOne.mockResolvedValue(report);
    cases.findOne.mockResolvedValue(null);
    cases.create.mockImplementation((c) => c);
    cases.save.mockImplementation(async (c) => c);
    missing.save.mockImplementation(async (r) => r);
    dataSource.query.mockResolvedValue([]);

    await service.updateMissingReport('R-ESC', 'staff-1', { status: 'IN_REVIEW', staffNotes: 'Escalated to admin' });

    expect(report.status).toBe(MissingTypeStatus.ESCALATED_ADMIN);
    expect(cases.create).toHaveBeenCalledWith(expect.objectContaining({
      caseType: 'CATALOG_PROPOSAL',
      targetEntityType: 'missing_sign_type_report',
      targetEntityId: 'R-ESC',
      assignedStaffId: 'staff-1',
      status: 'PENDING',
    }));
    expect(cases.save).toHaveBeenCalled();

    missing.findAndCount.mockResolvedValue([[ { id: 'R-ESC', status: MissingTypeStatus.ESCALATED_ADMIN, candidateId: 'C1' } ], 1]);
    const listResult = await service.listMissingReports('APPROVED', 1, 10);
    expect(listResult.items[0]).toMatchObject({
      id: 'R-ESC',
      status: 'IN_REVIEW',
      rawStatus: MissingTypeStatus.ESCALATED_ADMIN,
    });
  });

  it('listCases supports dynamic sorting (newest, oldest, A-Z, Z-A) with findAndCount', async () => {
    const { service, cases } = buildService();
    cases.findAndCount.mockResolvedValue([[], 0]);

    // Oldest
    await service.listCases('OPEN', 1, 10, undefined, 'oldest');
    expect(cases.findAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ order: { createdAt: 'ASC' } }),
    );

    // A - Z (by caseType)
    await service.listCases('OPEN', 1, 10, undefined, 'name', 'ASC');
    expect(cases.findAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ order: { caseType: 'ASC' } }),
    );

    // Z - A (by caseType)
    await service.listCases('OPEN', 1, 10, undefined, 'name', 'DESC');
    expect(cases.findAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ order: { caseType: 'DESC' } }),
    );

    // Newest
    await service.listCases('OPEN', 1, 10, undefined, 'newest');
    expect(cases.findAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ order: { createdAt: 'DESC' } }),
    );
  });

  it('listCases builds unaccent and staff join query when search query is provided', async () => {
    const { service, cases } = buildService();
    const qb = {
      leftJoin: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([
        [{ id: 'case-123', caseType: 'CATALOG_PROPOSAL', assignedStaffId: 'staff-1', status: 'PENDING' }],
        1,
      ]),
    };
    (cases as any).createQueryBuilder = jest.fn().mockReturnValue(qb);

    const res = await service.listCases('OPEN', 1, 10, 'Nguyen Long Vu', 'name', 'ASC');

    expect(cases.createQueryBuilder).toHaveBeenCalledWith('mc');
    expect(qb.leftJoin).toHaveBeenCalledWith(expect.anything(), 'staff', 'staff.id = mc.assigned_staff_id');
    expect(qb.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('unaccent(COALESCE(staff.full_name'),
      expect.objectContaining({ pattern: '%Nguyen Long Vu%' }),
    );
    expect(qb.orderBy).toHaveBeenCalledWith('mc.caseType', 'ASC');
    expect(res.items).toHaveLength(1);
    expect(res.total).toBe(1);
  });

  it('listNewSignReports supports dynamic sorting and unaccent search joining staff and reporter', async () => {
    const { service, missing } = buildService();
    const qb = {
      leftJoin: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([
        [{ id: 'r-1', proposedName: 'Đường cấm', status: MissingTypeStatus.PENDING }],
        1,
      ]),
    };
    (missing as any).createQueryBuilder = jest.fn().mockReturnValue(qb);

    const res = await service.listNewSignReports('OPEN', 1, 10, 'duong cam', 'name', 'ASC');

    expect(missing.createQueryBuilder).toHaveBeenCalledWith('r');
    expect(qb.leftJoin).toHaveBeenCalledWith(expect.anything(), 'staff', 'staff.id = r.reviewed_by');
    expect(qb.leftJoin).toHaveBeenCalledWith(expect.anything(), 'reporter', 'reporter.id = r.reporter_id');
    expect(qb.leftJoin).toHaveBeenCalledWith(expect.anything(), 'orig_reporter', 'orig_reporter.id = r.original_reporter_id');
    expect(qb.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('unaccent(COALESCE(r.proposed_name'),
      expect.objectContaining({ pattern: '%duong cam%' }),
    );
    expect(qb.orderBy).toHaveBeenCalledWith('r.proposedName', 'ASC');
    expect(res.items).toHaveLength(1);
  });

  it('listCases searches across relational user fields (assigned staff, reporter, action performer, surveyor)', async () => {
    const { service, cases, dataSource } = buildService();
    const qb = {
      leftJoin: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([
        [{
          id: 'case-user-test',
          caseType: 'CATALOG_PROPOSAL',
          assignedStaffId: 'staff-uuid-1',
          targetEntityType: 'new_sign_type_report',
          targetEntityId: 'report-uuid-1',
          status: 'PENDING',
        }],
        1,
      ]),
    };
    (cases as any).createQueryBuilder = jest.fn().mockReturnValue(qb);
    (dataSource as any).query = jest.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('FROM new_sign_type_reports')) {
        return [{
          id: 'report-uuid-1',
          proposed_name: 'Biển chỉ dẫn',
          status: 'PENDING',
          reporter_id: 'reporter-uuid-1',
          reporter_name: 'Trần Thị Mai',
          reporter_email: 'mai@stm.dev',
        }];
      }
      if (sql.includes('FROM users WHERE id = ANY')) {
        return [{
          id: 'staff-uuid-1',
          full_name: 'Lê Văn An',
          email: 'an.le@stm.dev',
        }];
      }
      return [];
    });

    const res = await service.listCases('OPEN', 1, 10, 'Trần Thị Mai', 'newest', 'DESC');

    expect(cases.createQueryBuilder).toHaveBeenCalledWith('mc');
    expect(qb.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('COALESCE(u.full_name'),
      expect.objectContaining({ pattern: '%Trần Thị Mai%' }),
    );
    expect(qb.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('COALESCE(ma_u.full_name'),
      expect.anything(),
    );
    expect(qb.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('COALESCE(surveyor.full_name'),
      expect.anything(),
    );
    expect(res.items).toHaveLength(1);
    expect(res.items[0].reporter).toEqual({
      id: 'reporter-uuid-1',
      fullName: 'Trần Thị Mai',
      email: 'mai@stm.dev',
    });
    expect(res.items[0].assignedStaff).toEqual({
      id: 'staff-uuid-1',
      fullName: 'Lê Văn An',
      email: 'an.le@stm.dev',
    });
  });

  it('listNewSignReports searches across reporter, reviewer, orig_reporter, and enriches user profiles', async () => {
    const { service, missing, dataSource } = buildService();
    const qb = {
      leftJoin: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([
        [{
          id: 'report-user-test',
          proposedName: 'Biển cấm dừng',
          status: MissingTypeStatus.PENDING,
          reporterId: 'user-reporter-1',
          reviewedBy: 'user-staff-1',
        }],
        1,
      ]),
    };
    (missing as any).createQueryBuilder = jest.fn().mockReturnValue(qb);
    (dataSource as any).query = jest.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('FROM users WHERE id = ANY')) {
        return [
          { id: 'user-reporter-1', full_name: 'Nguyễn Văn Bình', email: 'binh@stm.dev' },
          { id: 'user-staff-1', full_name: 'Phạm Minh Đức', email: 'duc@stm.dev' },
        ];
      }
      return [];
    });

    const res = await service.listNewSignReports('OPEN', 1, 10, 'Nguyễn Văn Bình', 'newest', 'DESC');

    expect(qb.leftJoin).toHaveBeenCalledWith(expect.anything(), 'staff', 'staff.id = r.reviewed_by');
    expect(qb.leftJoin).toHaveBeenCalledWith(expect.anything(), 'reporter', 'reporter.id = r.reporter_id');
    expect(qb.leftJoin).toHaveBeenCalledWith(expect.anything(), 'orig_reporter', 'orig_reporter.id = r.original_reporter_id');
    expect(qb.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('COALESCE(reporter.full_name'),
      expect.objectContaining({ pattern: '%Nguyễn Văn Bình%' }),
    );
    expect(res.items).toHaveLength(1);
    expect(res.items[0].reporter).toEqual({
      id: 'user-reporter-1',
      fullName: 'Nguyễn Văn Bình',
      email: 'binh@stm.dev',
    });
    expect(res.items[0].submittedBy).toBe('Nguyễn Văn Bình');
    expect(res.items[0].reviewer).toEqual({
      id: 'user-staff-1',
      fullName: 'Phạm Minh Đức',
      email: 'duc@stm.dev',
    });
    expect(res.items[0].reviewedByName).toBe('Phạm Minh Đức');
  });

  it('listCases falls back to standard ILIKE search when PostgreSQL unaccent extension is missing', async () => {
    const { service, cases } = buildService();
    let attempt = 0;
    const qb = {
      leftJoin: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockImplementation(async () => {
        attempt++;
        if (attempt === 1) {
          const err: any = new Error('function unaccent(text) does not exist');
          err.code = '42883';
          throw err;
        }
        return [[{ id: 'case-unaccent-fallback', caseType: 'CATALOG_PROPOSAL', status: 'PENDING' }], 1];
      }),
    };
    (cases as any).createQueryBuilder = jest.fn().mockReturnValue(qb);

    const res = await service.listCases('OPEN', 1, 10, 'de xuat', 'newest');

    expect(res.items).toHaveLength(1);
    expect(res.items[0].id).toBe('case-unaccent-fallback');
    // Verified fallback executed without unaccent
    expect(qb.andWhere).toHaveBeenLastCalledWith(
      expect.not.stringContaining('unaccent('),
      expect.objectContaining({ pattern: '%de xuat%' }),
    );
  });

  it('listNewSignReports falls back to standard ILIKE search when PostgreSQL unaccent extension is missing', async () => {
    const { service, missing } = buildService();
    let attempt = 0;
    const qb = {
      leftJoin: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockImplementation(async () => {
        attempt++;
        if (attempt === 1) {
          const err: any = new Error('function unaccent(text) does not exist');
          err.code = '42883';
          throw err;
        }
        return [[{ id: 'r-fallback', proposedName: 'Đường cấm', status: MissingTypeStatus.PENDING }], 1];
      }),
    };
    (missing as any).createQueryBuilder = jest.fn().mockReturnValue(qb);

    const res = await service.listNewSignReports('OPEN', 1, 10, 'duong cam', 'newest');

    expect(res.items).toHaveLength(1);
    expect(res.items[0].id).toBe('r-fallback');
    expect(qb.andWhere).toHaveBeenLastCalledWith(
      expect.not.stringContaining('unaccent('),
      expect.objectContaining({ pattern: '%duong cam%' }),
    );
  });
  it('uses pessimistic row lock without aggregate COUNT() when Admin requests recapture via TypeORM repositories', async () => {
    const { service, missing, dataSource } = buildService();
    missing.findOne.mockResolvedValue({
      id: 'R-REPO',
      status: MissingTypeStatus.INCOMPLETE,
      candidateId: 'C-REPO',
      reporterId: 'REV1',
    });

    const makeQb = (overrides: Record<string, any> = {}) => {
      const qb: any = {
        setLock: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
        getOne: jest.fn().mockResolvedValue(null),
        getMany: jest.fn().mockResolvedValue([]),
        getCount: jest.fn().mockImplementation(() => {
          throw new Error('FOR UPDATE is not allowed with aggregate functions');
        }),
        ...overrides,
      };
      return qb;
    };

    const reportLockQb = makeQb({
      getOne: jest.fn().mockResolvedValue({
        id: 'R-REPO',
        candidateId: 'C-REPO',
        reporterId: 'REV1',
        proposedName: 'TEst 6',
        status: MissingTypeStatus.PENDING,
      }),
    });
    const reportUpdateQb = makeQb();
    const candLockQb = makeQb({
      getOne: jest.fn().mockResolvedValue({
        id: 'C-REPO',
        status: CandidateStatus.PENDING_REVIEW,
      }),
    });
    const candUpdateQb = makeQb();
    const recCheckQb = makeQb({ getMany: jest.fn().mockResolvedValue([]) });
    const recRepo = {
      createQueryBuilder: jest.fn(() => recCheckQb),
      create: jest.fn((v: any) => v),
      save: jest.fn(async (v: any) => v),
    };
    const caseQb = makeQb({
      getOne: jest.fn().mockResolvedValue({ id: 'CASE-REPO', status: 'PENDING' }),
    });
    const caseRepo = {
      createQueryBuilder: jest.fn(() => caseQb),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      create: jest.fn((v: any) => v),
      save: jest.fn(async (v: any) => v),
    };
    const actionRepo = {
      create: jest.fn((v: any) => v),
      save: jest.fn(async (v: any) => v),
    };

    const manager = {
      getRepository: jest.fn((entity: any) => {
        if (entity === MissingSignTypeReport) {
          return {
            createQueryBuilder: jest.fn((alias?: string) => (alias ? reportLockQb : reportUpdateQb)),
          };
        }
        if (entity === UnverifiedSignCandidate) {
          return {
            createQueryBuilder: jest.fn((alias?: string) => (alias ? candLockQb : candUpdateQb)),
          };
        }
        if (entity === CandidateRecaptureRequest) return recRepo;
        if (entity === ModerationCase) return caseRepo;
        if (entity === ModerationAction) return actionRepo;
        if (entity === User) return { findOne: jest.fn().mockResolvedValue({ id: 'SURV-REPO', status: 'ACTIVE' }) };
        return {};
      }),
    };
    dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

    const result = await service.applyAdminMissingReportAction('R-REPO', 'ADMIN1', {
      actionType: 'REQUEST_RECAPTURE',
      reason: 'Need clearer field photo',
      assignedSurveyorId: 'SURV-REPO',
    });

    expect(result).toMatchObject({ id: 'R-REPO', status: MissingTypeStatus.INCOMPLETE });
    expect(recCheckQb.setLock).toHaveBeenCalledWith('pessimistic_write');
    expect(recCheckQb.select).toHaveBeenCalledWith(['r.id']);
    expect(recCheckQb.getMany).toHaveBeenCalled();
    expect(recCheckQb.getCount).not.toHaveBeenCalled();
    expect(recRepo.create).toHaveBeenCalledWith(expect.objectContaining({
      candidateId: 'C-REPO',
      missingTypeReportId: 'R-REPO',
      newSignTypeReportId: 'R-REPO',
      surveyorId: 'SURV-REPO',
    }));
    expect(caseRepo.update).toHaveBeenCalledWith('CASE-REPO', expect.objectContaining({
      status: 'RESOLVED',
      resolutionNote: 'Need clearer field photo',
    }));
  });

  it('strips leading # when searching listMissingReports and listCases by UUID or report name', async () => {
    const { service, missing, cases, dataSource } = buildService();
    const reportQb: any = {
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([
        [{ id: '288661b8-6eea-42af-8800-caf67895dbd3', status: MissingTypeStatus.PENDING, proposedName: 'TEst 6' }],
        1,
      ]),
    };
    (missing as any).createQueryBuilder = jest.fn(() => reportQb);

    const caseQb: any = {
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([
        [{
          id: 'case-1',
          caseType: 'CATALOG_PROPOSAL',
          targetEntityType: 'missing_sign_type_report',
          targetEntityId: '288661b8-6eea-42af-8800-caf67895dbd3',
          status: 'PENDING',
        }],
        1,
      ]),
    };
    (cases as any).createQueryBuilder = jest.fn(() => caseQb);
    dataSource.query.mockResolvedValue([
      {
        id: '288661b8-6eea-42af-8800-caf67895dbd3',
        proposed_name: 'TEst 6',
        status: 'ESCALATED_ADMIN',
        reporter_id: 'u-1',
        reporter_name: 'Demo User',
        reporter_email: 'demo@stm.dev',
      },
    ]);

    const repRes = await service.listMissingReports(undefined, 1, 20, '#288661b8');
    expect(repRes.total).toBe(1);
    expect(reportQb.andWhere).toHaveBeenCalledWith(expect.any(String), { pattern: '%288661b8%' });

    const caseRes = await service.listCases(undefined, 1, 20, '#288661b8-6eea-42af-8800-caf67895dbd3');
    expect(caseRes.total).toBe(1);
    expect(caseQb.andWhere).toHaveBeenCalledWith(expect.any(String), {
      pattern: '%288661b8-6eea-42af-8800-caf67895dbd3%',
    });
    expect(caseRes.items[0]).toMatchObject({
      proposedName: 'TEst 6',
      targetTitle: 'TEst 6',
    });
  });

  it('getEligibleSurveyors queries and returns active surveyors', async () => {
    const { service, dataSource } = buildService();
    (dataSource as any).query = jest.fn().mockResolvedValue([
      { id: 'surv-1', fullName: 'Nguyen Van A', email: 'a@stm.dev', avatarUrl: null },
    ]);
    const res = await service.getEligibleSurveyors('Nguyen');
    expect(dataSource.query).toHaveBeenCalledWith(
      expect.stringContaining("roles r ON r.id = ur.role_id AND r.code = 'SURVEYOR'"),
      ['%Nguyen%'],
    );
    expect(res).toEqual([{ id: 'surv-1', fullName: 'Nguyen Van A', email: 'a@stm.dev', avatarUrl: null }]);
  });

  it('approve-and-create-type increments reviewRound, boosts bountyCredits, clears skips, and abandons stale claims', async () => {
    const cases = { findOne: jest.fn(), findAndCount: jest.fn().mockResolvedValue([[], 0]), find: jest.fn().mockResolvedValue([]), save: jest.fn((v: any) => v), create: jest.fn((v: any) => v), createQueryBuilder: jest.fn() };
    const actions = { create: jest.fn((v: any) => v), save: jest.fn((v: any) => v), find: jest.fn().mockResolvedValue([]) };
    const report = { id: 'R-BOOST', status: MissingTypeStatus.PENDING, candidateId: 'C-BOOST', proposedName: 'New Sign', proposedCategoryId: 1, reporterId: 'U1' };
    const missing = { findOne: jest.fn().mockResolvedValue(report), save: jest.fn((v: any) => v) };
    const catRepo = { findOne: jest.fn().mockResolvedValue({ id: 1, code: 'PROHIBITORY' }) };
    const signTypeRepo = { findOne: jest.fn().mockResolvedValue(null) };
    const candRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 'C-BOOST',
        status: CandidateStatus.NEW_TYPE_HOLD,
        reviewRound: 1,
        bountyCredits: 10,
        votesCount: 2,
      }),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const dataSource = {
      query: jest.fn().mockImplementation((sql: string) =>
        sql.includes('SELECT DISTINCT split_part') ? [{ prefix: 'P' }] : [],
      ),
      transaction: jest.fn(),
    };
    const notifications = { create: jest.fn().mockResolvedValue(undefined) };
    const catalogService = { createSignType: jest.fn().mockResolvedValue({ id: 99, signCode: 'P.140' }) };
    const catalogSyncService = { syncLabels: jest.fn().mockResolvedValue(undefined) };
    const minioStorageService = {
      putObject: jest.fn().mockResolvedValue(undefined),
      getPublicUrl: jest.fn((_b: string, o: string) => 'https://s3.test/' + o),
      removeObject: jest.fn().mockResolvedValue(undefined),
    };
    const paramService = {
      getBoolean: jest.fn().mockResolvedValue(true),
      getNumber: jest.fn().mockResolvedValue(0.5),
    };
    const questClaimRepo = { update: jest.fn().mockResolvedValue({ affected: 1 }) };
    const skippedRepo = { delete: jest.fn().mockResolvedValue({ affected: 2 }) };

    const svc = new ModerationService(
      cases as any,
      actions as any,
      missing as any,
      catRepo as any,
      signTypeRepo as any,
      candRepo as any,
      dataSource as any,
      notifications as any,
      catalogService as any,
      catalogSyncService as any,
      minioStorageService as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      paramService as any,
      undefined,
      undefined,
      questClaimRepo as any,
      skippedRepo as any,
    );

    await svc.approveAndCreateType('R-BOOST', 'ADMIN1', {
      signCode: 'P.140',
      nameVi: 'Bien moi',
      nameEn: 'New Sign',
      proposedCategoryId: 1,
      allowedVehicles: ['CAR'],
    }, representativeImage());

    expect(candRepo.update).toHaveBeenCalledWith(
      { id: 'C-BOOST', status: CandidateStatus.NEW_TYPE_HOLD },
      expect.objectContaining({
        predictedSignTypeId: 99,
        selectedSignTypeId: 99,
        selectedBy: 'ADMIN1',
        selectionReason: 'STAFF_ADMIN_CLASS_FINALIZED',
        status: CandidateStatus.WAITING_FOR_GPS,
        reviewRound: 2,
        votesCount: 0,
        firstVotedAt: null,
        bountyCredits: 15,
        isPromoted: true,
        promotedAt: expect.any(Date),
      }),
    );
    expect(skippedRepo.delete).toHaveBeenCalledWith({ candidateId: 'C-BOOST' });
    expect(questClaimRepo.update).toHaveBeenCalledWith(
      {
        targetId: 'C-BOOST',
        targetType: 'CANDIDATE_VALIDATION',
        status: 'CLAIMED',
      },
      expect.objectContaining({ status: 'ABANDONED' }),
    );
  });

  describe('rejected new-sign report replacement bounty board & reviewer penalties', () => {
    function buildRichService(overrides?: {
      walletBalance?: number;
      reliabilityScore?: number;
      penaltyCredits?: number;
      penaltyScore?: number;
    }) {
      const cases = { findOne: jest.fn(), findAndCount: jest.fn().mockResolvedValue([[], 0]), find: jest.fn().mockResolvedValue([]), save: jest.fn((v: any) => ({ id: 'CASE-1', ...v })), create: jest.fn((v: any) => v), createQueryBuilder: jest.fn() };
      const actions = { create: jest.fn((v: any) => v), save: jest.fn((v: any) => v), find: jest.fn().mockResolvedValue([]) };
      const missing = { findOne: jest.fn(), findAndCount: jest.fn().mockResolvedValue([[], 0]), save: jest.fn((v: any) => v), createQueryBuilder: jest.fn() };
      const catRepo = { findOne: jest.fn() };
      const signTypeRepo = { findOne: jest.fn() };
      const candRepo = {
        findOne: jest.fn(),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        create: jest.fn((v: any) => ({ ...v })),
        save: jest.fn(async (v: any) => ({ id: 'C-NEW-1', ...v })),
      };
      const dataSource = {
        query: jest.fn().mockResolvedValue([]),
        transaction: jest.fn(),
      };
      const notifications = { create: jest.fn().mockResolvedValue(undefined) };
      const catalogService = { createSignType: jest.fn() };
      const catalogSyncService = { syncLabels: jest.fn().mockResolvedValue(undefined) };
      const walletService = {
        getWallet: jest.fn().mockResolvedValue({ wallet: { id: 'W1', balance: overrides?.walletBalance ?? 100 } }),
        deductUser: jest.fn().mockResolvedValue({ walletId: 'W1', newBalance: 80, txId: 'TX1' }),
      };
      const paramService = {
        getBoolean: jest.fn().mockResolvedValue(true),
        getNumber: jest.fn().mockImplementation(async (key: string, fallback: number) => {
          if (key === 'reviewer.new_sign_rejection_penalty_credits') return overrides?.penaltyCredits ?? 20;
          if (key === 'reviewer.new_sign_rejection_penalty_score') return overrides?.penaltyScore ?? 5.0;
          if (key === 'reviewer.bounty_escalation_multiplier') return 0.5;
          return fallback;
        }),
      };
      const questClaimRepo = { update: jest.fn().mockResolvedValue({ affected: 1 }) };
      const skippedRepo = { delete: jest.fn().mockResolvedValue({ affected: 0 }) };
      const geoEstimationRepo = { findOne: jest.fn(), create: jest.fn((v: any) => v), save: jest.fn((v: any) => v) };
      const reviewerProfileRepo = {
        findOne: jest.fn().mockResolvedValue({
          userId: 'REV-1',
          reliabilityScore: overrides?.reliabilityScore ?? 90.0,
        }),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        create: jest.fn((v: any) => v),
        save: jest.fn((v: any) => v),
      };
      const reviewerReliabilityHistoryRepo = {
        create: jest.fn((v: any) => v),
        save: jest.fn(async (v: any) => ({ id: '1', ...v })),
      };

      const service = new ModerationService(
        cases as any,
        actions as any,
        missing as any,
        catRepo as any,
        signTypeRepo as any,
        candRepo as any,
        dataSource as any,
        notifications as any,
        catalogService as any,
        catalogSyncService as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        walletService as any,
        paramService as any,
        undefined,
        undefined,
        questClaimRepo as any,
        skippedRepo as any,
        geoEstimationRepo as any,
        reviewerProfileRepo as any,
        reviewerReliabilityHistoryRepo as any,
      );

      return {
        service,
        cases,
        actions,
        missing,
        candRepo,
        dataSource,
        notifications,
        walletService,
        paramService,
        questClaimRepo,
        geoEstimationRepo,
        reviewerProfileRepo,
        reviewerReliabilityHistoryRepo,
      };
    }

    function makeTxManager(params: {
      report: any;
      candidate: any;
      replacementId?: string;
    }) {
      const reportQb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(params.report),
      };
      const reportUpdateQb = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      const reportRepo = {
        createQueryBuilder: jest.fn()
          .mockReturnValueOnce(reportQb)
          .mockReturnValueOnce(reportUpdateQb),
      };

      const candQb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(params.candidate),
      };
      const candUpdateQb = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      const candTxRepo = {
        createQueryBuilder: jest.fn()
          .mockReturnValueOnce(candQb)
          .mockReturnValueOnce(candUpdateQb),
        create: jest.fn((v: any) => ({ ...v })),
        save: jest.fn(async (v: any) => ({ id: params.replacementId ?? 'C-NEW-BOUNTY', ...v })),
      };

      const claimUpdateQb = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      const claimTxRepo = { createQueryBuilder: jest.fn().mockReturnValue(claimUpdateQb) };

      const recaptureUpdateQb = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 0 }),
      };
      const recaptureTxRepo = { createQueryBuilder: jest.fn().mockReturnValue(recaptureUpdateQb) };

      const existingCaseQb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(null),
      };
      const caseTxRepo = {
        createQueryBuilder: jest.fn().mockReturnValue(existingCaseQb),
        create: jest.fn((v: any) => v),
        save: jest.fn(async (v: any) => ({ id: 'CASE-TX-1', ...v })),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      const actionTxRepo = {
        create: jest.fn((v: any) => v),
        save: jest.fn(async (v: any) => v),
      };

      const manager: any = {
        query: jest.fn().mockResolvedValue([]),
        getRepository: jest.fn((entity: any) => {
          const name = entity?.name;
          if (name === 'NewSignTypeReport') return reportRepo;
          if (name === 'UnverifiedSignCandidate') return candTxRepo;
          if (name === 'ReviewerQuestClaim') return claimTxRepo;
          if (name === 'CandidateRecaptureRequest') return recaptureTxRepo;
          if (name === 'ModerationCase') return caseTxRepo;
          if (name === 'ModerationAction') return actionTxRepo;
          return {};
        }),
      };

      return { manager, candTxRepo, reportUpdateQb };
    }

    it('staff REJECT creates a new bounty board candidate at the same location, deducts reviewer credits, and reduces reliability score', async () => {
      const {
        service,
        missing,
        dataSource,
        walletService,
        reviewerProfileRepo,
        reviewerReliabilityHistoryRepo,
        notifications,
      } = buildRichService({ walletBalance: 100, reliabilityScore: 90.0 });

      const report = {
        id: 'R-STAFF-1',
        status: MissingTypeStatus.PENDING,
        candidateId: 'C-ORIG-1',
        reporterId: 'REV-1',
        originalReporterId: 'REV-1',
        proposedName: 'Fake New Sign',
      };
      const candidate = {
        id: 'C-ORIG-1',
        submissionId: 'SUB-1',
        predictedSignTypeId: 12,
        confidenceScore: 0.85,
        bestFrameUrl: 'frames/best.jpg',
        signCropUrl: 'crops/sign.jpg',
        spatialConfidence: 'HIGH',
        activeLearningPriority: 0.5,
        possibleSigns: [{ signTypeId: 12, confidence: 0.85 }],
        status: CandidateStatus.NEW_TYPE_HOLD,
        bountyCredits: 10,
      };
      missing.findOne
        .mockResolvedValueOnce(report)
        .mockResolvedValueOnce({ ...report, status: MissingTypeStatus.REJECTED });

      const { manager, candTxRepo } = makeTxManager({
        report,
        candidate,
        replacementId: 'C-BOUNTY-2',
      });
      dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

      await service.updateNewSignReport('R-STAFF-1', 'STAFF-1', {
        actionType: 'REJECT',
        staffNotes: 'Existing sign type in catalog',
      });

      expect(candTxRepo.create).toHaveBeenCalledWith(expect.objectContaining({
        submissionId: 'SUB-1',
        predictedSignTypeId: 12,
        bestFrameUrl: 'frames/best.jpg',
        signCropUrl: 'crops/sign.jpg',
        status: CandidateStatus.PENDING_REVIEW,
        bountyCredits: 15,
        isPromoted: true,
        votesCount: 0,
        reviewRound: 1,
      }));
      expect(candTxRepo.save).toHaveBeenCalled();
      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO candidate_geo_estimations'),
        ['C-BOUNTY-2', 'C-ORIG-1'],
      );
      expect(walletService.deductUser).toHaveBeenCalledWith(
        'REV-1',
        20,
        'MANUAL_ADJUSTMENT',
        'missing_sign_type_report',
        'R-STAFF-1',
        expect.stringContaining('Penalty for rejected new-sign report'),
        expect.objectContaining({ idempotencyKey: 'new_sign_report_rejected_penalty:R-STAFF-1' }),
      );
      expect(reviewerProfileRepo.update).toHaveBeenCalledWith(
        'REV-1',
        expect.objectContaining({ reliabilityScore: 85 }),
      );
      expect(reviewerReliabilityHistoryRepo.save).toHaveBeenCalledWith(expect.objectContaining({
        reviewerId: 'REV-1',
        consensusLogId: null,
        oldScore: 90,
        newScore: 85,
        alignmentValue: -1,
      }));
      expect(notifications.create).toHaveBeenCalledWith(
        'REV-1',
        'MISSING_TYPE_REJECTED',
        expect.any(String),
        expect.any(String),
        'missing_sign_type_report',
        'R-STAFF-1',
      );
    });

    it('admin REJECT on escalated report penalizes originalReporterId (even after recapture) and creates replacement bounty candidate', async () => {
      const {
        service,
        missing,
        dataSource,
        walletService,
        reviewerProfileRepo,
        reviewerReliabilityHistoryRepo,
      } = buildRichService({ walletBalance: 5, reliabilityScore: 3.0 });

      const report = {
        id: 'R-ADMIN-1',
        status: MissingTypeStatus.ESCALATED_ADMIN,
        candidateId: 'C-ORIG-2',
        reporterId: 'SURV-RECAPTURE',
        originalReporterId: 'REV-1',
        proposedName: 'Bogus Escalation',
      };
      const candidate = {
        id: 'C-ORIG-2',
        submissionId: 'SUB-2',
        predictedSignTypeId: 25,
        confidenceScore: 0.91,
        bestFrameUrl: 'frames/best2.jpg',
        signCropUrl: 'crops/sign2.jpg',
        spatialConfidence: 'HIGH',
        status: CandidateStatus.NEW_TYPE_HOLD,
        bountyCredits: 10,
      };
      missing.findOne.mockResolvedValue({ ...report, status: MissingTypeStatus.REJECTED });

      const { manager, candTxRepo } = makeTxManager({
        report,
        candidate,
        replacementId: 'C-BOUNTY-3',
      });
      dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

      await service.applyAdminNewSignReportAction('R-ADMIN-1', 'ADMIN-1', {
        actionType: 'REJECT',
        reason: 'Not a new sign type',
      });

      expect(candTxRepo.create).toHaveBeenCalledWith(expect.objectContaining({
        submissionId: 'SUB-2',
        predictedSignTypeId: 25,
        status: CandidateStatus.PENDING_REVIEW,
        bountyCredits: 15,
      }));
      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO candidate_geo_estimations'),
        ['C-BOUNTY-3', 'C-ORIG-2'],
      );
      // Wallet balance is 5 < 20 -> clamped to 5 and billed to REV-1 (originalReporterId), not SURV-RECAPTURE
      expect(walletService.deductUser).toHaveBeenCalledWith(
        'REV-1',
        5,
        'MANUAL_ADJUSTMENT',
        'missing_sign_type_report',
        'R-ADMIN-1',
        expect.stringContaining('Not a new sign type'),
        expect.objectContaining({ idempotencyKey: 'new_sign_report_rejected_penalty:R-ADMIN-1' }),
      );
      // Reliability score 3.0 - 5.0 -> clamped to 0
      expect(reviewerProfileRepo.update).toHaveBeenCalledWith(
        'REV-1',
        expect.objectContaining({ reliabilityScore: 0 }),
      );
      expect(reviewerReliabilityHistoryRepo.save).toHaveBeenCalledWith(expect.objectContaining({
        reviewerId: 'REV-1',
        oldScore: 3,
        newScore: 0,
        alignmentValue: -1,
      }));
    });

    it('direct status REJECTED update is idempotent and skips deduction when wallet balance is zero', async () => {
      const {
        service,
        missing,
        candRepo,
        dataSource,
        walletService,
        reviewerProfileRepo,
      } = buildRichService({ walletBalance: 0, reliabilityScore: 60.0 });

      const report = {
        id: 'R-DIRECT-1',
        status: MissingTypeStatus.PENDING,
        candidateId: 'C-ORIG-3',
        reporterId: 'REV-1',
        originalReporterId: 'REV-1',
        proposedName: 'Invalid Sign',
      };
      missing.findOne.mockResolvedValue(report);
      candRepo.findOne.mockResolvedValue({
        id: 'C-ORIG-3',
        submissionId: 'SUB-3',
        predictedSignTypeId: 7,
        confidenceScore: 0.77,
        bestFrameUrl: 'frames/3.jpg',
        signCropUrl: 'crops/3.jpg',
        status: CandidateStatus.NEW_TYPE_HOLD,
        bountyCredits: 10,
      });

      await service.updateNewSignReport('R-DIRECT-1', 'STAFF-1', {
        status: MissingTypeStatus.REJECTED,
        staffNotes: 'Already exists',
      });

      expect(candRepo.update).toHaveBeenCalledWith({ id: 'C-ORIG-3' }, { status: CandidateStatus.REJECTED });
      expect(candRepo.create).toHaveBeenCalledWith(expect.objectContaining({
        submissionId: 'SUB-3',
        status: CandidateStatus.PENDING_REVIEW,
        bountyCredits: 15,
      }));
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO candidate_geo_estimations'),
        ['C-NEW-1', 'C-ORIG-3'],
      );
      expect(walletService.deductUser).not.toHaveBeenCalled();
      expect(reviewerProfileRepo.update).toHaveBeenCalledWith(
        'REV-1',
        expect.objectContaining({ reliabilityScore: 55 }),
      );

      // Calling again on an already REJECTED report should not re-penalize or create another bounty candidate
      candRepo.create.mockClear();
      reviewerProfileRepo.update.mockClear();
      await service.updateNewSignReport('R-DIRECT-1', 'STAFF-1', {
        status: MissingTypeStatus.REJECTED,
      });
      expect(candRepo.create).not.toHaveBeenCalled();
      expect(reviewerProfileRepo.update).not.toHaveBeenCalled();
    });

    it('resolveCase with REJECT on CATALOG_PROPOSAL rejects report, creates bounty board, and penalizes reviewer', async () => {
      const {
        service,
        cases,
        missing,
        candRepo,
        walletService,
        reviewerProfileRepo,
      } = buildRichService({ walletBalance: 40, reliabilityScore: 80.0 });

      cases.findOne.mockResolvedValue({
        id: 'CASE-CAT-1',
        caseType: 'CATALOG_PROPOSAL',
        targetEntityType: 'missing_sign_type_report',
        targetEntityId: 'R-CAT-1',
        status: 'PENDING',
      });
      const reportObj = {
        id: 'R-CAT-1',
        status: MissingTypeStatus.ESCALATED_ADMIN,
        candidateId: 'C-CAT-1',
        reporterId: 'REV-1',
        originalReporterId: 'REV-1',
        proposedName: 'Test Sign',
      };
      missing.findOne.mockResolvedValue(reportObj);
      candRepo.findOne.mockResolvedValue({
        id: 'C-CAT-1',
        submissionId: 'SUB-CAT-1',
        predictedSignTypeId: 3,
        confidenceScore: 0.8,
        bestFrameUrl: 'frames/cat.jpg',
        signCropUrl: 'crops/cat.jpg',
        status: CandidateStatus.NEW_TYPE_HOLD,
        bountyCredits: 10,
      });

      await service.resolveCase('CASE-CAT-1', 'ADMIN-1', {
        actionType: 'REJECT',
        resolutionNote: 'Invalid proposal',
      });

      expect(reportObj.status).toBe(MissingTypeStatus.REJECTED);
      expect(candRepo.update).toHaveBeenCalledWith({ id: 'C-CAT-1' }, { status: CandidateStatus.REJECTED });
      expect(candRepo.create).toHaveBeenCalledWith(expect.objectContaining({
        submissionId: 'SUB-CAT-1',
        status: CandidateStatus.PENDING_REVIEW,
      }));
      expect(walletService.deductUser).toHaveBeenCalledWith(
        'REV-1',
        20,
        'MANUAL_ADJUSTMENT',
        'missing_sign_type_report',
        'R-CAT-1',
        expect.stringContaining('Invalid proposal'),
        expect.objectContaining({ idempotencyKey: 'new_sign_report_rejected_penalty:R-CAT-1' }),
      );
      expect(reviewerProfileRepo.update).toHaveBeenCalledWith(
        'REV-1',
        expect.objectContaining({ reliabilityScore: 75 }),
      );
    });

    it('admin BAN_USER on escalated report puts both the report location and other open reports of the banned user onto the bounty board', async () => {
      const { service, missing, dataSource } = buildRichService();

      const escalatedReport = {
        id: 'R-ESCALATED-1',
        status: MissingTypeStatus.ESCALATED_ADMIN,
        candidateId: 'C-ESC-1',
        reporterId: 'REV-BAD',
        originalReporterId: 'REV-BAD',
        proposedName: 'Fake Sign 1',
      };
      const otherOpenReport = {
        id: 'R-OTHER-1',
        status: MissingTypeStatus.PENDING,
        candidateId: 'C-OTHER-1',
        reporterId: 'REV-BAD',
        originalReporterId: 'REV-BAD',
        proposedName: 'Fake Sign 2',
      };
      const escCandidate = {
        id: 'C-ESC-1',
        submissionId: 'SUB-ESC-1',
        predictedSignTypeId: 10,
        confidenceScore: 0.88,
        bestFrameUrl: 'frames/esc.jpg',
        signCropUrl: 'crops/esc.jpg',
        spatialConfidence: 'HIGH',
        status: CandidateStatus.NEW_TYPE_HOLD,
        bountyCredits: 10,
      };
      const otherCandidate = {
        id: 'C-OTHER-1',
        submissionId: 'SUB-OTHER-1',
        predictedSignTypeId: 14,
        confidenceScore: 0.79,
        bestFrameUrl: 'frames/other.jpg',
        signCropUrl: 'crops/other.jpg',
        spatialConfidence: 'HIGH',
        status: CandidateStatus.RECAPTURE_REQUESTED,
        bountyCredits: 20,
      };
      missing.findOne.mockResolvedValue({ ...escalatedReport, status: MissingTypeStatus.REJECTED });

      const reportFetchQb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(escalatedReport),
      };
      const openReportsFetchQb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([otherOpenReport]),
      };
      const reportUpdateQb = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      const reportRepo = {
        createQueryBuilder: jest.fn()
          .mockReturnValueOnce(reportFetchQb)
          .mockReturnValueOnce(reportUpdateQb)
          .mockReturnValueOnce(openReportsFetchQb)
          .mockReturnValueOnce(reportUpdateQb),
      };

      const escCandQb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(escCandidate),
      };
      const otherCandQb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(otherCandidate),
      };
      const candUpdateQb = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      let saveCounter = 0;
      const candTxRepo = {
        createQueryBuilder: jest.fn()
          .mockReturnValueOnce(escCandQb)
          .mockReturnValueOnce(candUpdateQb)
          .mockReturnValueOnce(otherCandQb)
          .mockReturnValueOnce(candUpdateQb),
        create: jest.fn((v: any) => ({ ...v })),
        save: jest.fn(async (v: any) => ({ id: `C-BOUNTY-${++saveCounter}`, ...v })),
      };

      const userSelectQb = {
        setLock: jest.fn().mockReturnThis(),
        innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        setParameter: jest.fn().mockReturnThis(),
        subQuery: jest.fn().mockReturnValue({
          select: jest.fn().mockReturnThis(),
          from: jest.fn().mockReturnThis(),
          innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          getQuery: jest.fn().mockReturnValue('(SELECT 1)'),
        }),
        getOne: jest.fn().mockResolvedValue({ id: 'REV-BAD', status: 'ACTIVE' }),
      };
      const userTxRepo = {
        createQueryBuilder: jest.fn().mockReturnValue(userSelectQb),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      const statTxRepo = { create: jest.fn((v: any) => v), save: jest.fn(async (v: any) => v) };
      const audTxRepo = { create: jest.fn((v: any) => v), save: jest.fn(async (v: any) => v) };
      const claimUpdateQb = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      const recaptureUpdateQb = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      const existingCaseQb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(null),
      };
      const caseTxRepo = {
        createQueryBuilder: jest.fn().mockReturnValue(existingCaseQb),
        create: jest.fn((v: any) => v),
        save: jest.fn(async (v: any) => ({ id: 'CASE-BAN-1', ...v })),
        find: jest.fn().mockResolvedValue([]),
      };
      const actionTxRepo = { create: jest.fn((v: any) => v), save: jest.fn(async (v: any) => v) };

      const manager: any = {
        query: jest.fn().mockResolvedValue([]),
        getRepository: jest.fn((entity: any) => {
          const name = entity?.name;
          if (name === 'NewSignTypeReport') return reportRepo;
          if (name === 'UnverifiedSignCandidate') return candTxRepo;
          if (name === 'User') return userTxRepo;
          if (name === 'UserStatusHistory') return statTxRepo;
          if (name === 'AuditLog') return audTxRepo;
          if (name === 'ReviewerQuestClaim') return { createQueryBuilder: jest.fn().mockReturnValue(claimUpdateQb) };
          if (name === 'CandidateRecaptureRequest') return { createQueryBuilder: jest.fn().mockReturnValue(recaptureUpdateQb) };
          if (name === 'ModerationCase') return caseTxRepo;
          if (name === 'ModerationAction') return actionTxRepo;
          return {};
        }),
      };
      dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

      const res: any = await service.applyAdminNewSignReportAction('R-ESCALATED-1', 'ADMIN-1', {
        actionType: 'BAN_USER',
        banTarget: 'REVIEWER',
        reason: 'Abusive reporting',
      });

      expect(res.bannedUser).toEqual({ id: 'REV-BAD', oldStatus: 'ACTIVE', newStatus: 'BANNED' });
      expect(candTxRepo.create).toHaveBeenNthCalledWith(1, expect.objectContaining({
        submissionId: 'SUB-ESC-1',
        status: CandidateStatus.PENDING_REVIEW,
        bountyCredits: 15,
        isPromoted: true,
      }));
      expect(candTxRepo.create).toHaveBeenNthCalledWith(2, expect.objectContaining({
        submissionId: 'SUB-OTHER-1',
        status: CandidateStatus.PENDING_REVIEW,
        bountyCredits: 30,
        isPromoted: true,
      }));
      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO candidate_geo_estimations'),
        ['C-BOUNTY-1', 'C-ESC-1'],
      );
      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO candidate_geo_estimations'),
        ['C-BOUNTY-2', 'C-OTHER-1'],
      );
      expect(claimUpdateQb.execute).toHaveBeenCalledTimes(2);
    });

    it('releaseReportsForBannedUsers rejects open reports via raw SQL fallback and creates replacement bounty candidates', async () => {
      const { service, dataSource } = buildRichService();
      const manager = {
        query: jest.fn()
          .mockResolvedValueOnce([
            {
              id: 'R-RAW-1',
              candidate_id: 'C-RAW-1',
              reporter_id: 'U-BANNED',
              original_reporter_id: 'U-BANNED',
              proposed_name: 'Raw Sign',
              status: MissingTypeStatus.PENDING,
            },
          ])
          .mockResolvedValueOnce([{ id: 'R-RAW-1' }])
          .mockResolvedValueOnce([{ id: 'C-RAW-1', status: CandidateStatus.NEW_TYPE_HOLD, bounty_credits: 10 }])
          .mockResolvedValueOnce([{ id: 'C-RAW-1' }])
          .mockResolvedValueOnce([]) // candidate_recapture_requests
          .mockResolvedValueOnce([{ id: 'C-RAW-BOUNTY' }]) // INSERT replacement candidate
          .mockResolvedValueOnce([]) // INSERT candidate_geo_estimations
          .mockResolvedValueOnce([{ id: 'CASE-RAW-1' }]) // close moderation_cases
          .mockResolvedValueOnce([]), // INSERT moderation_actions
      };
      dataSource.transaction.mockImplementation((fn: (m: any) => any) => fn(manager));

      const summary = await service.releaseReportsForBannedUsers(['U-BANNED'], {
        reason: 'Banned via admin users page',
        actorId: 'ADMIN-1',
      });

      expect(summary).toEqual({ rejectedReports: 1, createdBountyCandidates: 1 });
      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO unverified_sign_candidates'),
        ['C-RAW-1', CandidateStatus.PENDING_REVIEW, 15],
      );
      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO candidate_geo_estimations'),
        ['C-RAW-BOUNTY', 'C-RAW-1'],
      );
      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO moderation_actions'),
        ['CASE-RAW-1', 'ADMIN-1', 'Banned via admin users page'],
      );
    });
  });

  describe('sign direction in getCase and getNewSignReport', () => {
    it('returns trafficDirection and cardinalDirection in getCase for a candidate-linked case', async () => {
      const { service, cases, actions, dataSource } = buildService();
      cases.findOne.mockResolvedValue({
        id: 'CASE-DIR-1',
        caseType: ModerationType.REVIEW_CONFLICT,
        targetEntityType: 'candidate',
        targetEntityId: 'CAND-DIR-1',
        status: ModerationStatus.PENDING,
        assignedStaffId: null,
      });
      actions.find.mockResolvedValue([]);
      dataSource.query.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM unverified_sign_candidates c') && sql.includes('candidate_geo_estimations')) {
          return [{ traffic_direction: 90, cardinal_direction: 'E' }];
        }
        return [];
      });

      const result = await service.getCase('CASE-DIR-1');
      expect(result.trafficDirection).toBe(90);
      expect(result.cardinalDirection).toBe('E');
    });

    it('returns trafficDirection and derived cardinalDirection in getCase for a revalidation_task case', async () => {
      const { service, cases, actions, dataSource } = buildService();
      cases.findOne.mockResolvedValue({
        id: 'CASE-DIR-2',
        caseType: ModerationType.REVIEW_CONFLICT,
        targetEntityType: 'revalidation_task',
        targetEntityId: 'TASK-DIR-1',
        status: ModerationStatus.PENDING,
        assignedStaffId: null,
      });
      actions.find.mockResolvedValue([]);
      dataSource.query.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM revalidation_tasks rt') && sql.includes('verified_traffic_signs')) {
          return [{ traffic_direction: 225, cardinal_direction: null }];
        }
        return [];
      });

      const result = await service.getCase('CASE-DIR-2');
      expect(result.trafficDirection).toBe(225);
      expect(result.cardinalDirection).toBe('SW');
    });

    it('enriches candidate and report detail with trafficDirection and cardinalDirection in getNewSignReport', async () => {
      const { service, missing, dataSource } = buildService();
      missing.findOne.mockResolvedValue({
        id: 'REP-DIR-1',
        candidateId: 'CAND-DIR-2',
        reporterId: 'USER-1',
        reviewedBy: null,
        status: MissingTypeStatus.PENDING,
      });
      dataSource.query.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM unverified_sign_candidates c') && sql.includes('candidate_geo_estimations')) {
          return [
            {
              id: 'CAND-DIR-2',
              predicted_sign_type_id: 10,
              confidence_score: 0.91,
              best_frame_url: 'https://cdn.example.com/frame.jpg',
              sign_crop_url: 'https://cdn.example.com/crop.jpg',
              status: CandidateStatus.NEW_TYPE_HOLD,
              longitude: 106.7,
              latitude: 10.77,
              traffic_direction: 315,
              cardinal_direction: 'NW',
              submission_cardinal_direction: null,
              submission_note: null,
              surveyor_id: null,
            },
          ];
        }
        return [];
      });

      const result = await service.getNewSignReport('REP-DIR-1');
      expect(result.trafficDirection).toBe(315);
      expect(result.cardinalDirection).toBe('NW');
      expect(result.candidate?.trafficDirection).toBe(315);
      expect(result.candidate?.cardinalDirection).toBe('NW');
    });
  });
});
