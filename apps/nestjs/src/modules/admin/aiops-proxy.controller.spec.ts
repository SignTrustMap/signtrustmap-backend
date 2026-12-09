import { HttpException, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AdminAiopsProxyController } from './aiops-proxy.controller';

describe('AdminAiopsProxyController', () => {
  let controller: AdminAiopsProxyController;
  let configService: { get: jest.Mock };
  const originalFetch = global.fetch;

  beforeEach(async () => {
    configService = {
      get: jest.fn((key: string) => {
        if (key === 'aiInference.baseUrl') return 'http://ai-node.local:8001/';
        if (key === 'aiInference.internalToken') return 'token-123';
        return undefined;
      }),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [AdminAiopsProxyController],
      providers: [{ provide: ConfigService, useValue: configService }],
    }).compile();

    controller = moduleRef.get(AdminAiopsProxyController);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('proxies getAiConfig with X-Internal-Token', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({ detector: { conf: 0.5 } }),
    }) as unknown as typeof fetch;

    const result = await controller.getAiConfig();
    expect(result).toEqual({ detector: { conf: 0.5 } });
    expect(global.fetch).toHaveBeenCalledWith('http://ai-node.local:8001/api/v1/config', {
      headers: { 'X-Internal-Token': 'token-123' },
    });
  });

  it('propagates upstream HTTP errors and maps network failures to 502 BAD_GATEWAY', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
    }) as unknown as typeof fetch;

    await expect(controller.getAiConfig()).rejects.toMatchObject({
      status: 403,
    });

    global.fetch = jest.fn().mockRejectedValueOnce(new Error('ECONNREFUSED')) as unknown as typeof fetch;
    await expect(controller.getAiConfig()).rejects.toMatchObject({
      status: HttpStatus.BAD_GATEWAY,
    });
  });

  it('proxies updateAiConfigGroup and resetAiConfig with proper payloads and error handling', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValue({ updated: true }),
    }) as unknown as typeof fetch;

    await expect(controller.updateAiConfigGroup('detector/v1', { threshold: 0.6 })).resolves.toEqual({
      updated: true,
    });
    expect(global.fetch).toHaveBeenCalledWith(
      'http://ai-node.local:8001/api/v1/config/detector%2Fv1',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Token': 'token-123',
        },
        body: JSON.stringify({ threshold: 0.6 }),
      },
    );

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      text: jest.fn().mockResolvedValue('Invalid group'),
    }) as unknown as typeof fetch;
    await expect(controller.updateAiConfigGroup('bad', {})).rejects.toBeInstanceOf(HttpException);

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValue({ reset: true }),
    }) as unknown as typeof fetch;
    await expect(controller.resetAiConfig()).resolves.toEqual({ reset: true });

    global.fetch = jest.fn().mockRejectedValueOnce(new Error('timeout')) as unknown as typeof fetch;
    await expect(controller.resetAiConfig()).rejects.toMatchObject({
      status: HttpStatus.BAD_GATEWAY,
    });
  });
});
