import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Request } from 'express';
import { SystemParametersController } from './system-parameters.controller';
import { SystemParametersService } from './system-parameters.service';

describe('SystemParametersController', () => {
  let controller: SystemParametersController;
  let paramService: jest.Mocked<Pick<SystemParametersService, 'getAll' | 'get' | 'update' | 'getAuditHistory' | 'rollback'>>;

  beforeEach(async () => {
    paramService = {
      getAll: jest.fn(),
      get: jest.fn(),
      update: jest.fn(),
      getAuditHistory: jest.fn(),
      rollback: jest.fn(),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [SystemParametersController],
      providers: [{ provide: SystemParametersService, useValue: paramService }],
    }).compile();

    controller = moduleRef.get(SystemParametersController);
  });

  it('listParameters forwards category and search filters', async () => {
    paramService.getAll.mockResolvedValue([{ key: 'consensus.min_votes_required' }] as never);

    const res = await controller.listParameters({ category: 'CONSENSUS' as never, search: 'votes' });
    expect(paramService.getAll).toHaveBeenCalledWith('CONSENSUS', 'votes');
    expect(res).toEqual([{ key: 'consensus.min_votes_required' }]);
  });

  it('getParameter returns parameter or throws NotFoundException when missing', async () => {
    paramService.get.mockResolvedValueOnce({ key: 'reviewer.quest_time_limit_minutes' } as never);
    await expect(controller.getParameter('reviewer.quest_time_limit_minutes')).resolves.toEqual({
      key: 'reviewer.quest_time_limit_minutes',
    });

    paramService.get.mockResolvedValueOnce(null);
    await expect(controller.getParameter('missing.key')).rejects.toThrow(NotFoundException);
  });

  it('updateParameter extracts client IP and user-agent before delegating', async () => {
    paramService.update.mockResolvedValue({ key: 'consensus.min_votes_required', value: '5' } as never);
    const req = {
      headers: { 'x-forwarded-for': '203.0.113.10', 'user-agent': 'AdminPortal/1.0' },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as Request;

    await controller.updateParameter(
      'consensus.min_votes_required',
      { value: '5', changeReason: 'Increase quorum', description: 'Updated' },
      { id: 'admin-1' },
      req,
    );

    expect(paramService.update).toHaveBeenCalledWith(
      'consensus.min_votes_required',
      '5',
      'Increase quorum',
      'admin-1',
      '203.0.113.10',
      'AdminPortal/1.0',
      'Updated',
    );
  });

  it('getAuditHistory parses limit query and defaults to 50', async () => {
    paramService.getAuditHistory.mockResolvedValue([]);

    await controller.getAuditHistory('k1', '15');
    expect(paramService.getAuditHistory).toHaveBeenCalledWith('k1', 15);

    await controller.getAuditHistory('k1', undefined);
    expect(paramService.getAuditHistory).toHaveBeenLastCalledWith('k1', 50);
  });

  it('rollbackParameter delegates with socket fallback IP', async () => {
    paramService.rollback.mockResolvedValue({ key: 'k1', value: '3' } as never);
    const req = {
      headers: {},
      socket: { remoteAddress: '10.0.0.5' },
    } as unknown as Request;

    await controller.rollbackParameter(
      'k1',
      { targetAuditId: '42', changeReason: 'Revert faulty threshold' },
      { id: 'admin-2' },
      req,
    );

    expect(paramService.rollback).toHaveBeenCalledWith(
      'k1',
      '42',
      'Revert faulty threshold',
      'admin-2',
      '10.0.0.5',
      null,
    );
  });
});
