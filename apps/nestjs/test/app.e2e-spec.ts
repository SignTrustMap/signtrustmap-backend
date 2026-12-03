import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import * as classTransformer from 'class-transformer';
import * as classValidator from 'class-validator';
import * as request from 'supertest';
import { QueryFailedError } from 'typeorm';
import { IS_PUBLIC_KEY } from '../src/common/decorators/public.decorator';
import { TypeOrmExceptionFilter } from '../src/common/filters/typeorm-exception.filter';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { HealthController } from '../src/modules/health/presentation/health.controller';
import { HealthService } from '../src/modules/health/application/health.service';
import { ModerationController } from '../src/modules/moderation/presentation/moderation.controller';
import { ModerationService } from '../src/modules/moderation/application/moderation.service';
import { SystemParametersController } from '../src/modules/system-parameters/system-parameters.controller';
import { SystemParametersService } from '../src/modules/system-parameters/system-parameters.service';
import { BountyBoardController } from '../src/modules/reviews/presentation/bounty-board.controller';
import { BountyBoardService } from '../src/modules/reviews/application/bounty-board.service';
import { SystemMetricsController } from '../src/modules/admin/system-metrics.controller';
import { SystemMetricsService } from '../src/modules/admin/system-metrics.service';

class HeaderMockAuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest();
    const roleHeader = req.headers['x-test-roles'];
    const userId = req.headers['x-test-user-id'];
    if (!roleHeader || !userId) {
      throw new UnauthorizedException('Authentication required');
    }
    const roles = String(roleHeader)
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean);
    req.user = { id: String(userId), roles, role: roles[0] };
    return true;
  }
}

describe('NestJS HTTP Pipeline (E2E)', () => {
  let app: INestApplication;
  const healthService = {
    liveness: jest.fn(() => ({ status: 'ok', service: 'stm-nestjs' })),
    readiness: jest.fn(async () => ({ status: 'ok', database: 'up' })),
  };
  const moderationService = {
    updateNewSignReport: jest.fn(),
    applyAdminNewSignReportAction: jest.fn(),
  };
  const paramService = {
    getAll: jest.fn(),
    get: jest.fn(),
    update: jest.fn(),
    getAuditHistory: jest.fn(),
    rollback: jest.fn(),
  };
  const bountyService = {
    getAvailableQuests: jest.fn(),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        HealthController,
        ModerationController,
        SystemParametersController,
        BountyBoardController,
        SystemMetricsController,
      ],
      providers: [
        { provide: HealthService, useValue: healthService },
        { provide: ModerationService, useValue: moderationService },
        { provide: SystemParametersService, useValue: paramService },
        { provide: BountyBoardService, useValue: bountyService },
        SystemMetricsService,
        {
          provide: APP_GUARD,
          inject: [Reflector],
          useFactory: (reflector: Reflector) => new HeaderMockAuthGuard(reflector),
        },
        {
          provide: APP_GUARD,
          inject: [Reflector],
          useFactory: (reflector: Reflector) => new RolesGuard(reflector),
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication(new ExpressAdapter());
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
        validatorPackage: classValidator,
        transformerPackage: classTransformer,
      }),
    );
    app.useGlobalFilters(new TypeOrmExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('allows unauthenticated access to @Public() health probe', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health').expect(200);
    expect(res.body).toEqual({ status: 'ok', service: 'stm-nestjs' });
  });

  it('enforces 401 unauthenticated and 403 RBAC across ADMIN and STAFF endpoints', async () => {
    await request(app.getHttpServer()).get('/api/v1/admin/system-parameters').expect(401);

    await request(app.getHttpServer())
      .get('/api/v1/admin/system-parameters')
      .set('x-test-user-id', '11111111-1111-4111-8111-111111111111')
      .set('x-test-roles', 'REVIEWER')
      .expect(403);

    await request(app.getHttpServer())
      .patch('/api/v1/moderation/new-signs/22222222-2222-4222-8222-222222222222/admin-action')
      .set('x-test-user-id', '11111111-1111-4111-8111-111111111111')
      .set('x-test-roles', 'STAFF')
      .send({ actionType: 'REJECT', reason: 'Invalid' })
      .expect(403);
  });

  it('protects the telemetry stream and delivers successive JSON events to admins', async () => {
    const base = '/api/v1/admin/system';
    await request(app.getHttpServer()).get(`${base}/stream`).expect(401);
    await request(app.getHttpServer()).get(`${base}/stream`)
      .set('x-test-user-id', 'staff')
      .set('x-test-roles', 'STAFF')
      .expect(403);

    await request(app.getHttpServer()).get(`${base}/metrics`)
      .set('x-test-user-id', 'admin')
      .set('x-test-roles', 'ADMIN')
      .expect(200)
      .expect(({ body }) => expect(body.memory.total_mb).toBeGreaterThan(0));

    await app.listen(0, '127.0.0.1');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetch(`${await app.getUrl()}${base}/stream`, {
        headers: { 'x-test-user-id': 'admin', 'x-test-roles': 'ADMIN' },
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      expect(response.headers.get('x-accel-buffering')).toBe('no');
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let eventData: string[] = [];
      while (eventData.length < 2) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        eventData = buffer.split('\n\n').slice(0, -1)
          .flatMap((event) => event.split('\n').filter((line) => line.startsWith('data: ')));
      }
      expect(eventData).toHaveLength(2);
      const [first, second] = eventData.map((event) => JSON.parse(event.slice(6)));
      expect(first.cpu.core_count).toBeGreaterThan(0);
      expect(second.timestamp > first.timestamp).toBe(true);
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  });

  it('rejects invalid UUID params and non-whitelisted DTO payloads with 400 (never 500)', async () => {
    await request(app.getHttpServer())
      .patch('/api/v1/moderation/new-signs/not-a-uuid')
      .set('x-test-user-id', '11111111-1111-4111-8111-111111111111')
      .set('x-test-roles', 'STAFF')
      .send({ actionType: 'REJECT' })
      .expect(400);

    await request(app.getHttpServer())
      .patch('/api/v1/moderation/new-signs/22222222-2222-4222-8222-222222222222')
      .set('x-test-user-id', '11111111-1111-4111-8111-111111111111')
      .set('x-test-roles', 'STAFF')
      .send({ actionType: 'REJECT', unexpectedField: true })
      .expect(400);

    await request(app.getHttpServer())
      .patch('/api/v1/moderation/new-signs/22222222-2222-4222-8222-222222222222/admin-action')
      .set('x-test-user-id', '11111111-1111-4111-8111-111111111111')
      .set('x-test-roles', 'ADMIN')
      .send({ actionType: 'REJECT', reason: '' })
      .expect(400);
  });

  it('maps TypeORM unique violations through TypeOrmExceptionFilter to 409 Conflict', async () => {
    const pgConflict = Object.assign(
      new QueryFailedError('UPDATE ...', [], new Error('duplicate key')),
      { code: '23505', detail: 'Key already exists' },
    );
    paramService.update.mockRejectedValueOnce(pgConflict);

    const res = await request(app.getHttpServer())
      .put('/api/v1/admin/system-parameters/consensus.min_votes_required')
      .set('x-test-user-id', '11111111-1111-4111-8111-111111111111')
      .set('x-test-roles', 'ADMIN')
      .send({ value: '5', changeReason: 'Test conflict handling' })
      .expect(409);

    expect(res.body).toEqual({
      statusCode: 409,
      message: 'Key already exists',
      error: 'Conflict',
    });
  });

  it('processes valid moderation rejection and bounty-board listing end-to-end', async () => {
    const reportId = '22222222-2222-4222-8222-222222222222';
    moderationService.updateNewSignReport.mockResolvedValueOnce({
      id: reportId,
      status: 'REJECTED',
    });

    const modRes = await request(app.getHttpServer())
      .patch(`/api/v1/moderation/new-signs/${reportId}`)
      .set('x-test-user-id', '33333333-3333-4333-8333-333333333333')
      .set('x-test-roles', 'STAFF')
      .send({ actionType: 'REJECT', staffNotes: 'Sign already in catalog' })
      .expect(200);

    expect(modRes.body).toEqual({ id: reportId, status: 'REJECTED' });
    expect(moderationService.updateNewSignReport).toHaveBeenCalledWith(
      reportId,
      '33333333-3333-4333-8333-333333333333',
      { actionType: 'REJECT', staffNotes: 'Sign already in catalog' },
    );

    bountyService.getAvailableQuests.mockResolvedValueOnce([
      {
        targetType: 'CANDIDATE_VALIDATION',
        targetId: '44444444-4444-4444-8444-444444444444',
        targetStatus: 'PENDING_REVIEW',
        totalRewardCredits: 15,
      },
    ]);

    const bountyRes = await request(app.getHttpServer())
      .get('/api/v1/reviews/bounty-board/available?latitude=10.77&longitude=106.7')
      .set('x-test-user-id', '55555555-5555-4555-8555-555555555555')
      .set('x-test-roles', 'REVIEWER')
      .expect(200);

    expect(bountyRes.body).toHaveLength(1);
    expect(bountyRes.body[0].targetStatus).toBe('PENDING_REVIEW');
  });
});
