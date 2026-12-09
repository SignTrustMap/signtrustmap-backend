import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  createMockDataSource,
  createMockRepository,
  MockDataSource,
  MockRepository,
} from '../../common/test/mock-repository';
import { AuditLog } from './audit-log.entity';
import { SystemFeatureFlag } from './system-feature-flag.entity';
import { SystemSwitchService } from './system-switch.service';

describe('SystemSwitchService', () => {
  let service: SystemSwitchService;
  let flagRepo: MockRepository<SystemFeatureFlag>;
  let auditRepo: MockRepository<AuditLog>;
  let dataSource: MockDataSource;

  beforeEach(async () => {
    flagRepo = createMockRepository<SystemFeatureFlag>();
    auditRepo = createMockRepository<AuditLog>();
    const repoMap = new Map<unknown, MockRepository>([
      [SystemFeatureFlag, flagRepo],
      [AuditLog, auditRepo],
    ]);
    dataSource = createMockDataSource(repoMap);

    const moduleRef = await Test.createTestingModule({
      providers: [
        SystemSwitchService,
        { provide: getRepositoryToken(SystemFeatureFlag), useValue: flagRepo },
        { provide: DataSource, useValue: dataSource },
      ],
    }).compile();

    service = moduleRef.get(SystemSwitchService);
    service.clearCache();
  });

  it('evaluates specific flag, caches result, and falls back to DEMO_MODE_ACTIVE', async () => {
    flagRepo.findOne!
      .mockResolvedValueOnce({
        key: 'ALLOW_SELF_REVIEW',
        isEnabled: false,
        metadata: {},
      })
      .mockResolvedValueOnce({
        key: 'DEMO_MODE_ACTIVE',
        isEnabled: true,
        metadata: { targetEmail: 'demo@stm.dev' },
      });

    await expect(service.isEnabled('ALLOW_SELF_REVIEW')).resolves.toBe(true);
    // Second call for DEMO_MODE_ACTIVE hits in-memory cache
    await expect(service.isEnabled('DEMO_MODE_ACTIVE')).resolves.toBe(true);
    expect(flagRepo.findOne).toHaveBeenCalledTimes(2);
  });

  it('returns false and safe fallback flag when DB throws or flag does not exist', async () => {
    flagRepo.findOne!.mockRejectedValueOnce(new Error('DB offline'));
    flagRepo.findOne!.mockResolvedValueOnce(null);

    await expect(service.isEnabled('BYPASS_RECAPTURE_GEOFENCE')).resolves.toBe(false);
    const meta = await service.getMetadata('BYPASS_RECAPTURE_GEOFENCE');
    expect(meta).toEqual({});
  });

  it('getAllFlags lists flags ordered by category and key and handles errors gracefully', async () => {
    flagRepo.find!.mockResolvedValueOnce([{ key: 'A' }, { key: 'B' }]);
    await expect(service.getAllFlags()).resolves.toEqual([{ key: 'A' }, { key: 'B' }]);

    flagRepo.find!.mockRejectedValueOnce(new Error('read error'));
    await expect(service.getAllFlags()).resolves.toEqual([]);
  });

  it('setFlag saves flag, updates cache, and writes audit log', async () => {
    flagRepo.findOne!.mockResolvedValueOnce({
      key: 'SINGLE_VOTE_CONSENSUS',
      name: 'Single Vote Consensus',
      description: null,
      category: 'DEMO',
      isEnabled: false,
      metadata: { old: true },
      updatedAt: new Date(),
      updatedBy: null,
    });

    const updated = await service.setFlag(
      'SINGLE_VOTE_CONSENSUS',
      true,
      { note: 'demo' },
      'admin-1',
      'Presentation mode',
      '127.0.0.1',
    );

    expect(flagRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'SINGLE_VOTE_CONSENSUS',
        isEnabled: true,
        metadata: { note: 'demo' },
        updatedBy: 'admin-1',
      }),
    );
    expect(auditRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'UPDATE_SYSTEM_FLAG',
        resourceId: 'SINGLE_VOTE_CONSENSUS',
        userId: 'admin-1',
        ipAddress: '127.0.0.1',
      }),
    );
    expect(updated.isEnabled).toBe(true);
  });

  it('enableDemoMode and disableDemoMode toggle all demo flags and refresh cache', async () => {
    flagRepo.findOne!.mockImplementation(async ({ where }: { where: { key: string } }) => ({
      key: where.key,
      name: where.key,
      description: null,
      category: 'DEMO',
      isEnabled: false,
      metadata: {},
      updatedAt: new Date(),
      updatedBy: null,
    }));
    flagRepo.find!.mockResolvedValue([{ key: 'DEMO_MODE_ACTIVE', isEnabled: true }]);

    const enabled = await service.enableDemoMode('presenter@stm.dev', 'admin-1');
    expect(enabled).toEqual([{ key: 'DEMO_MODE_ACTIVE', isEnabled: true }]);
    expect(flagRepo.save).toHaveBeenCalledTimes(6);

    flagRepo.find!.mockResolvedValue([{ key: 'DEMO_MODE_ACTIVE', isEnabled: false }]);
    const disabled = await service.disableDemoMode('admin-1');
    expect(disabled).toEqual([{ key: 'DEMO_MODE_ACTIVE', isEnabled: false }]);
    expect(flagRepo.save).toHaveBeenCalledTimes(12);
  });
});
