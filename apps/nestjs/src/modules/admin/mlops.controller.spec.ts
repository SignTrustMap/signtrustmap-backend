import { Test } from '@nestjs/testing';
import { AdminService } from './admin.service';
import { MlopsController } from './mlops.controller';

describe('MlopsController', () => {
  let controller: MlopsController;
  let adminService: jest.Mocked<
    Pick<
      AdminService,
      'getPipelineStatus' | 'listTrainingJobs' | 'triggerModelRetraining' | 'getActiveLearningConfig' | 'updateActiveLearningConfig'
    >
  >;

  beforeEach(async () => {
    adminService = {
      getPipelineStatus: jest.fn(),
      listTrainingJobs: jest.fn(),
      triggerModelRetraining: jest.fn(),
      getActiveLearningConfig: jest.fn(),
      updateActiveLearningConfig: jest.fn(),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [MlopsController],
      providers: [{ provide: AdminService, useValue: adminService }],
    }).compile();

    controller = moduleRef.get(MlopsController);
  });

  it('delegates pipeline status and paginated retraining runs', async () => {
    adminService.getPipelineStatus.mockResolvedValue({ healthy: true } as never);
    await expect(controller.getPipelineStatus()).resolves.toEqual({ healthy: true });

    adminService.listTrainingJobs.mockResolvedValue({ items: [{ id: 'job-1' }], total: 1 } as never);
    await expect(controller.listRetrainingRuns('2', '10')).resolves.toEqual([{ id: 'job-1' }]);
    expect(adminService.listTrainingJobs).toHaveBeenCalledWith({ page: 2, pageSize: 10 });

    await controller.listRetrainingRuns(undefined, undefined);
    expect(adminService.listTrainingJobs).toHaveBeenLastCalledWith({ page: 1, pageSize: 20 });
  });

  it('delegates triggerRetrainingRun and active learning config endpoints', async () => {
    adminService.triggerModelRetraining.mockResolvedValue({ jobId: 'job-2' } as never);
    await expect(
      controller.triggerRetrainingRun({ modelType: 'DETECTOR' } as never, { id: 'admin-1' }),
    ).resolves.toEqual({ jobId: 'job-2' });
    expect(adminService.triggerModelRetraining).toHaveBeenCalledWith({ modelType: 'DETECTOR' }, 'admin-1');

    adminService.getActiveLearningConfig.mockResolvedValue({ strategy: 'r3_cec' } as never);
    await expect(controller.getActiveLearningConfig()).resolves.toEqual({ strategy: 'r3_cec' });

    adminService.updateActiveLearningConfig.mockResolvedValue({ strategy: 'entropy' } as never);
    await expect(
      controller.updateActiveLearningConfig(
        { strategy: 'entropy' } as never,
        { id: 'admin-1' },
        { ip: '10.0.0.1', headers: {} },
      ),
    ).resolves.toEqual({ strategy: 'entropy' });
    expect(adminService.updateActiveLearningConfig).toHaveBeenCalledWith(
      { strategy: 'entropy' },
      'admin-1',
      '10.0.0.1',
    );
  });
});
