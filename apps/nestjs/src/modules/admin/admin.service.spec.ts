import { DataSource } from 'typeorm';
import { NotFoundException, BadRequestException } from '@nestjs/common';
import { AdminService } from './admin.service';
import { User } from '../auth/infrastructure/persistence/user.entity';
import { AuditLog } from './audit-log.entity';
import { SignLifecycleEvent } from '../sign-map/infrastructure/persistence/sign-lifecycle-event.entity';
import { VerifiedSignOrmEntity } from '../sign-map/infrastructure/persistence/verified-sign.orm-entity';
import { RouteClassification } from '../revalidation/infrastructure/persistence/route-classification.entity';
import { TrafficSignType } from '../catalog/traffic-sign-type.entity';
import { FreshnessRule } from '../revalidation/infrastructure/persistence/freshness-rule.entity';

describe('AdminService', () => {
  let service: AdminService;
  let dataSource: any;
  let mockUserQueryBuilder: any;
  let mockAuditQueryBuilder: any;

  beforeEach(() => {
    mockUserQueryBuilder = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn(),
    };

    mockAuditQueryBuilder = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn(),
    };

    dataSource = {
      query: jest.fn(),
      getRepository: jest.fn().mockImplementation((entity) => {
        if (entity === User) {
          return {
            createQueryBuilder: jest.fn().mockReturnValue(mockUserQueryBuilder),
          };
        }
        if (entity === AuditLog) {
          return {
            createQueryBuilder: jest.fn().mockReturnValue(mockAuditQueryBuilder),
          };
        }
        return {
          createQueryBuilder: jest.fn().mockReturnValue(mockUserQueryBuilder),
        };
      }),
    };
    service = new AdminService(dataSource as unknown as DataSource);
  });

  describe('listUsers', () => {
    it('returns paginated users without filters', async () => {
      mockUserQueryBuilder.getManyAndCount.mockResolvedValueOnce([
        [
          { id: 'u1', email: 'user1@stm.dev', fullName: 'User 1', userRoles: [{ isActive: true, role: { code: 'ADMIN' } }] },
          { id: 'u2', email: 'user2@stm.dev', fullName: 'User 2', userRoles: [{ isActive: true, role: { code: 'DRIVER' } }] },
        ],
        2,
      ]);

      const result = await service.listUsers({});
      expect(mockUserQueryBuilder.orderBy).toHaveBeenCalledWith('u.createdAt', 'DESC');
      expect(result.total).toBe(2);
      expect(result.items.length).toBe(2);
      expect(result.page).toBe(1);
      expect(result.pageSize).toBe(20);
      expect(result.items[0].roles).toEqual(['ADMIN']);
      expect(result.items[1].roles).toEqual(['DRIVER']);
      expect(result.items[0].statistics).toBeDefined();
      expect(result.items[0].statistics.reviews.total).toBe(0);
      expect(result.items[0].statistics.surveys.accepted).toBe(0);
      expect(result.items[0].statistics.surveys.rejected).toBe(0);
      expect(result.items[0].statistics.surveys.failed).toBe(0);
      expect(result.items[0].statistics.surveys.noSignsDetected).toBe(0);
    });

    it('sorts the query with a stable tie-breaker before applying pagination', async () => {
      mockUserQueryBuilder.getManyAndCount.mockResolvedValueOnce([[], 0]);

      await service.listUsers({ sortBy: 'fullName', sortOrder: 'asc', page: 2, pageSize: 10 });

      expect(mockUserQueryBuilder.orderBy).toHaveBeenCalledWith('u.fullName', 'ASC');
      expect(mockUserQueryBuilder.addOrderBy).toHaveBeenCalledWith('u.id', 'ASC');
      expect(mockUserQueryBuilder.skip).toHaveBeenCalledWith(10);
      expect(mockUserQueryBuilder.take).toHaveBeenCalledWith(10);
    });

    it.each([{ sortBy: 'unsupported' }, { sortOrder: 'sideways' }])('rejects invalid sorting options %o', async (query) => {
      await expect(service.listUsers(query)).rejects.toThrow(BadRequestException);
      expect(mockUserQueryBuilder.getManyAndCount).not.toHaveBeenCalled();
    });

    it('omits statistics when includeStats is false', async () => {
      mockUserQueryBuilder.getManyAndCount.mockResolvedValueOnce([
        [
          { id: 'u1', email: 'user1@stm.dev', fullName: 'User 1', userRoles: [] },
        ],
        1,
      ]);

      const result = await service.listUsers({ includeStats: false });
      expect(result.items[0].statistics).toBeUndefined();
    });

    it('applies status, search, and role filters', async () => {
      mockUserQueryBuilder.getManyAndCount.mockResolvedValueOnce([
        [
          { id: 'u1', email: 'test@stm.dev', fullName: 'Test User', userRoles: [{ isActive: true, role: { code: 'STAFF' } }] },
        ],
        1,
      ]);

      const result = await service.listUsers({
        status: 'ACTIVE',
        search: 'test',
        role: 'STAFF',
        page: 2,
        pageSize: 10,
      });

      expect(result.total).toBe(1);
      expect(result.page).toBe(2);
      expect(result.pageSize).toBe(10);
      expect(mockUserQueryBuilder.andWhere).toHaveBeenCalledWith('u.status = :status', { status: 'ACTIVE' });
      expect(mockUserQueryBuilder.andWhere).toHaveBeenCalledWith(
        '(u.email ILIKE :search OR u.fullName ILIKE :search)',
        { search: '%test%' },
      );
      expect(mockUserQueryBuilder.andWhere).toHaveBeenCalledWith(
        expect.stringContaining('EXISTS'),
        { role: 'STAFF' },
      );
    });
  });

  describe('updateUserStatus', () => {
    it('throws NotFoundException if user not found', async () => {
      dataSource.query.mockResolvedValueOnce([]);
      await expect(
        service.updateUserStatus('non-existent', 'BANNED', 'Spam', 'admin-1'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException if user already has the new status', async () => {
      dataSource.query.mockResolvedValueOnce([{ id: 'u1', status: 'ACTIVE' }]);
      await expect(
        service.updateUserStatus('u1', 'ACTIVE', 'Same status', 'admin-1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('updates status and logs audit entry', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ id: 'u1', status: 'ACTIVE' }])
        .mockResolvedValueOnce([]) // update users
        .mockResolvedValueOnce([]) // insert user_status_history
        .mockResolvedValueOnce([]); // insert audit_logs

      const result = await service.updateUserStatus('u1', 'BANNED', 'Cheating', 'admin-1', '127.0.0.1');
      expect(result).toEqual({ userId: 'u1', oldStatus: 'ACTIVE', newStatus: 'BANNED' });
      expect(dataSource.query).toHaveBeenCalledTimes(4);
    });
  });

  describe('assignRole', () => {
    it('throws NotFoundException if user not found', async () => {
      dataSource.query.mockResolvedValueOnce([]);
      await expect(service.assignRole('u-none', 'STAFF', 'admin-1')).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException if role not found', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ id: 'u1' }])
        .mockResolvedValueOnce([]);
      await expect(service.assignRole('u1', 'NON_EXISTENT', 'admin-1')).rejects.toThrow(NotFoundException);
    });

    it('updates existing role assignment if already present', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ id: 'u1' }])
        .mockResolvedValueOnce([{ id: 2, code: 'STAFF' }])
        .mockResolvedValueOnce([{ id: 10, is_active: false }]) // existing
        .mockResolvedValueOnce([]) // update
        .mockResolvedValueOnce([]); // audit log

      const result = await service.assignRole('u1', 'STAFF', 'admin-1', true);
      expect(result).toEqual({ userId: 'u1', roleCode: 'STAFF', roleId: 2, isActive: true });
    });

    it('inserts new role assignment if not already present', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ id: 'u1' }])
        .mockResolvedValueOnce([{ id: 3, code: 'REVIEWER' }])
        .mockResolvedValueOnce([]) // not existing
        .mockResolvedValueOnce([]) // insert
        .mockResolvedValueOnce([]); // audit log

      const result = await service.assignRole('u1', 'REVIEWER', 'admin-1', true);
      expect(result).toEqual({ userId: 'u1', roleCode: 'REVIEWER', roleId: 3, isActive: true });
    });
  });

  describe('listAuditLogs', () => {
    it('returns filtered audit logs', async () => {
      mockAuditQueryBuilder.getManyAndCount.mockResolvedValueOnce([
        [{ id: '1', action: 'UPDATE_STATUS', resourceName: 'users', userId: 'admin-1', createdAt: new Date() }],
        1,
      ]);

      const result = await service.listAuditLogs({
        action: 'UPDATE_STATUS',
        resourceName: 'users',
        userId: 'admin-1',
        page: 1,
        pageSize: 10,
      });

      expect(result.total).toBe(1);
      expect(result.items.length).toBe(1);
      expect(result.items[0].action).toBe('UPDATE_STATUS');
      expect(mockAuditQueryBuilder.andWhere).toHaveBeenCalledWith('a.action = :action', { action: 'UPDATE_STATUS' });
      expect(mockAuditQueryBuilder.andWhere).toHaveBeenCalledWith('a.resourceName = :resourceName', { resourceName: 'users' });
      expect(mockAuditQueryBuilder.andWhere).toHaveBeenCalledWith('a.userId = :userId', { userId: 'admin-1' });
    });
  });

  describe('deleteSign', () => {
    const signId = '5d69460d-56b3-46e4-b911-8d0671ddf729';
    const adminId = '7ac8ae58-8411-4d10-8dd4-5a8151a544b2';
    const signs = { update: jest.fn(), existsBy: jest.fn() };
    const manager = { getRepository: jest.fn().mockReturnValue(signs), save: jest.fn() };

    beforeEach(() => {
      signs.update.mockReset();
      signs.existsBy.mockReset();
      manager.save.mockReset();
      dataSource.transaction = jest.fn((run) => run(manager));
    });

    it('sets the deletion flag and records who deleted the sign in the same transaction', async () => {
      signs.update.mockResolvedValue({ affected: 1 });

      await service.deleteSign(signId, adminId, '127.0.0.1');

      expect(signs.update).toHaveBeenCalledWith(
        { id: signId, isDeleted: false },
        { isDeleted: true, updatedAt: expect.any(Date) },
      );
      expect(manager.save).toHaveBeenCalledWith(AuditLog, expect.objectContaining({
        action: 'SOFT_DELETE_VERIFIED_SIGN',
        resourceId: signId,
        userId: adminId,
        ipAddress: '127.0.0.1',
      }));
    });

    it('accepts a repeated deletion without adding an audit entry', async () => {
      signs.update.mockResolvedValue({ affected: 0 });
      signs.existsBy.mockResolvedValue(true);

      await expect(service.deleteSign(signId, adminId)).resolves.toBeUndefined();
      expect(signs.existsBy).toHaveBeenCalledWith({ id: signId, isDeleted: true });
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('returns not found for an unknown sign', async () => {
      signs.update.mockResolvedValue({ affected: 0 });
      signs.existsBy.mockResolvedValue(false);

      await expect(service.deleteSign(signId, adminId)).rejects.toThrow(NotFoundException);
      expect(manager.save).not.toHaveBeenCalled();
    });
  });

  describe('updateSignFreshness', () => {
    const signId = '5d69460d-56b3-46e4-b911-8d0671ddf729';
    const adminId = '7ac8ae58-8411-4d10-8dd4-5a8151a544b2';
    const signs = { findOne: jest.fn(), update: jest.fn() };
    const routeClasses = { find: jest.fn() };
    const signTypes = { findOne: jest.fn() };
    const freshnessRules = { find: jest.fn() };
    const manager = {
      getRepository: jest.fn((entity) => {
        if (entity === VerifiedSignOrmEntity) return signs;
        if (entity === RouteClassification) return routeClasses;
        if (entity === TrafficSignType) return signTypes;
        if (entity === FreshnessRule) return freshnessRules;
        return signs;
      }),
      save: jest.fn(),
    };

    beforeEach(() => {
      signs.findOne.mockReset();
      signs.update.mockReset();
      routeClasses.find.mockReset();
      signTypes.findOne.mockReset();
      freshnessRules.find.mockReset();
      manager.save.mockReset();
      dataSource.transaction = jest.fn((run) => run(manager));
    });

    it('updates freshness score, shifts lastVerifiedAt using resolved lifetime, and writes audit & lifecycle records', async () => {
      const previousLastVerifiedAt = new Date('2026-10-01T00:00:00Z');
      signs.findOne.mockResolvedValue({
        id: signId,
        signTypeId: 12,
        freshnessScore: 0.9,
        status: 'ACTIVE',
        lastVerifiedAt: previousLastVerifiedAt,
        routeClassificationId: null,
        roadName: 'Nguyen Hue',
        updatedAt: previousLastVerifiedAt,
      });
      routeClasses.find.mockResolvedValue([
        { id: 1, roadType: 'URBAN', defaultLifetimeDays: 30 },
        { id: 2, roadType: 'HIGHWAY', defaultLifetimeDays: 180 },
      ]);
      signTypes.findOne.mockResolvedValue({
        id: 12,
        signCode: 'P.102',
        categoryId: 3,
        category: { nameEn: 'Prohibitory', nameVi: 'Bien cam' },
      });
      freshnessRules.find.mockResolvedValue([
        { id: 1, signCategoryId: 3, freshnessPeriodDays: 20, isActive: true },
      ]);
      signs.update.mockResolvedValue({ affected: 1 });

      const result = await service.updateSignFreshness(
        signId,
        { freshnessScore: 0.25, reason: 'Force revalidation check' },
        adminId,
        '127.0.0.1',
      );

      // l_max = min(URBAN 30d, category rule 20d) = 20d; age = (1 - 0.25) * 20d = 15d
      const expectedAgeMs = 15 * 86_400_000;
      const actualAgeMs = result.updatedAt.getTime() - result.lastVerifiedAt.getTime();
      expect(actualAgeMs).toBe(expectedAgeMs);

      expect(signs.update).toHaveBeenCalledWith(
        { id: signId, isDeleted: false },
        {
          freshnessScore: 0.25,
          lastVerifiedAt: result.lastVerifiedAt,
          updatedAt: result.updatedAt,
        },
      );
      expect(manager.save).toHaveBeenCalledWith(
        SignLifecycleEvent,
        expect.objectContaining({
          verifiedSignId: signId,
          eventType: 'FRESHNESS_ADJUSTED',
          triggeredBy: adminId,
          note: 'Admin adjusted freshness score from 0.9 to 0.25 (lifetime=20d): Force revalidation check',
        }),
      );
      expect(manager.save).toHaveBeenCalledWith(
        AuditLog,
        expect.objectContaining({
          action: 'UPDATE_VERIFIED_SIGN_FRESHNESS',
          resourceName: 'verified_traffic_signs',
          resourceId: signId,
          userId: adminId,
          oldValues: {
            freshness_score: 0.9,
            last_verified_at: previousLastVerifiedAt,
          },
          newValues: {
            freshness_score: 0.25,
            last_verified_at: result.lastVerifiedAt,
            lifetime_days: 20,
            reason: 'Force revalidation check',
          },
          ipAddress: '127.0.0.1',
        }),
      );
      expect(result).toEqual({
        id: signId,
        previousFreshnessScore: 0.9,
        freshnessScore: 0.25,
        previousLastVerifiedAt,
        lastVerifiedAt: expect.any(Date),
        lifetimeDays: 20,
        status: 'ACTIVE',
        updatedAt: expect.any(Date),
      });
    });

    it('uses explicit routeClassificationId lifetime when present and no shorter freshness rule applies', async () => {
      const previousLastVerifiedAt = new Date('2026-10-01T00:00:00Z');
      signs.findOne.mockResolvedValue({
        id: signId,
        signTypeId: 12,
        freshnessScore: 1,
        status: 'ACTIVE',
        lastVerifiedAt: previousLastVerifiedAt,
        routeClassificationId: 2,
        roadName: 'Local Road',
        updatedAt: previousLastVerifiedAt,
      });
      routeClasses.find.mockResolvedValue([
        { id: 1, roadType: 'URBAN', defaultLifetimeDays: 30 },
        { id: 2, roadType: 'HIGHWAY', defaultLifetimeDays: 180 },
      ]);
      signTypes.findOne.mockResolvedValue({
        id: 12,
        signCode: 'P.102',
        categoryId: 3,
        category: { nameEn: 'Prohibitory', nameVi: 'Bien cam' },
      });
      freshnessRules.find.mockResolvedValue([]);
      signs.update.mockResolvedValue({ affected: 1 });

      const result = await service.updateSignFreshness(
        signId,
        { freshnessScore: 0.5 },
        adminId,
      );

      expect(result.lifetimeDays).toBe(180);
      expect(result.updatedAt.getTime() - result.lastVerifiedAt.getTime()).toBe(90 * 86_400_000);
    });

    it('throws NotFoundException when sign does not exist or is soft-deleted', async () => {
      signs.findOne.mockResolvedValue(null);

      await expect(
        service.updateSignFreshness(signId, { freshnessScore: 0.5 }, adminId),
      ).rejects.toThrow(NotFoundException);
      expect(signs.update).not.toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
    });
  });

  describe('exportSigns', () => {
    it('returns raw rows when format is json', async () => {
      const mockRows = [{ id: 's1', sign_code: 'W.201', location: 'POINT(106 10)' }];
      dataSource.query.mockResolvedValueOnce(mockRows);

      const result = await service.exportSigns('json', 'ACTIVE');
      expect(result).toEqual(mockRows);
    });

    it('returns GeoJSON FeatureCollection when format is geojson', async () => {
      const mockRows = [
        {
          id: 's1',
          sign_type_id: 1,
          sign_code: 'W.201',
          name_en: 'Curve Right',
          name_vi: 'Cho ngoat ben phai',
          category_code: 'WARNING',
          status: 'ACTIVE',
          freshness_score: 0.9,
          traffic_direction: 45,
          sign_crop_url: 'https://s3/crop.jpg',
          last_verified_at: '2026-10-01',
          geojson: { type: 'Point', coordinates: [106.7, 10.8] },
        },
      ];
      dataSource.query.mockResolvedValueOnce(mockRows);

      const result: any = await service.exportSigns('geojson');
      expect(result.type).toBe('FeatureCollection');
      expect(result.features.length).toBe(1);
      expect(result.features[0].geometry).toEqual({ type: 'Point', coordinates: [106.7, 10.8] });
      expect(result.features[0].properties.signCode).toBe('W.201');
    });
  });

  describe('getConsensusConfig & updateConsensusConfig', () => {
    it('returns default consensus config if no active row exists', async () => {
      dataSource.query.mockResolvedValueOnce([]);
      const config = await service.getConsensusConfig();
      expect(config.approvalThreshold).toBe(2.0);
      expect(config.minVotesRequired).toBe(3);
      expect(config.maxVotesLimit).toBe(9);
    });

    it('returns existing consensus config when present', async () => {
      dataSource.query.mockResolvedValueOnce([
        {
          id: 5,
          approval_threshold: 2.5,
          rejection_threshold: -2.5,
          min_votes_required: 4,
          alpha_smoothing_factor: 0.1,
          weight_correct: 1.0,
          penalty_false: 2.0,
          min_sample_baseline: 5,
          min_reliability_threshold: 60.0,
          consecutive_error_limit: 3,
          suspension_cooldown_days: 7,
          provisional_vote_weight: 0.5,
          created_by: 'admin-1',
          is_active: true,
          effective_from: '2026-10-01',
        },
      ]);
      const config = await service.getConsensusConfig();
      expect(config.id).toBe(5);
      expect(config.approvalThreshold).toBe(2.5);
      expect(config.minVotesRequired).toBe(4);
    });

    it('updates consensus config and audits changes', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ id: 1, approval_threshold: 2.0, rejection_threshold: -2.0 }])
        .mockResolvedValueOnce([]) // deactivate previous
        .mockResolvedValueOnce([
          {
            id: 2,
            approval_threshold: 3.0,
            rejection_threshold: -3.0,
            min_votes_required: 5,
            alpha_smoothing_factor: 0.1,
            weight_correct: 1.0,
            penalty_false: 2.0,
            min_sample_baseline: 5,
            min_reliability_threshold: 50.0,
            consecutive_error_limit: 3,
            suspension_cooldown_days: 7,
            provisional_vote_weight: 0.5,
            created_by: 'admin-1',
            is_active: true,
            effective_from: new Date(),
          },
        ]) // insert returning
        .mockResolvedValueOnce([]); // audit log

      const result = await service.updateConsensusConfig(
        { approvalThreshold: 3.0, minVotesRequired: 5 },
        'admin-1',
        '10.0.0.1',
      );

      expect(result.id).toBe(2);
      expect(result.approvalThreshold).toBe(3.0);
      expect(result.minVotesRequired).toBe(5);
    });

    it('normalizes legacy positive rejection_threshold in getConsensusConfig and rejects non-negative values on update', async () => {
      dataSource.query.mockResolvedValueOnce([
        {
          id: 1,
          approval_threshold: 0.7,
          rejection_threshold: 0.3,
          min_votes_required: 3,
          alpha_smoothing_factor: 0.1,
          weight_correct: 1.0,
          penalty_false: 2.0,
          min_sample_baseline: 5,
          min_reliability_threshold: 50.0,
          consecutive_error_limit: 3,
          suspension_cooldown_days: 7,
          provisional_vote_weight: 0.5,
          is_active: true,
        },
      ]);

      const cfg = await service.getConsensusConfig();
      expect(cfg.rejectionThreshold).toBe(-0.3);

      await expect(
        service.updateConsensusConfig({ rejectionThreshold: 0.3 }, 'admin-1'),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.updateConsensusConfig({ rejectionThreshold: 0 }, 'admin-1'),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('getRouteMatrix & updateRouteMatrix', () => {
    it('returns mapped route matrix items', async () => {
      dataSource.query.mockResolvedValueOnce([
        {
          id: 1,
          name: 'Primary Highway',
          road_type: 'PRIMARY',
          default_lifetime_days: 90,
          revalidation_threshold_days: 60,
          spatial_buffer_meters: 15,
          created_at: new Date(),
        },
      ]);

      const matrix = await service.getRouteMatrix();
      expect(matrix.length).toBe(1);
      expect(matrix[0].name).toBe('Primary Highway');
      expect(matrix[0].spatialBufferMeters).toBe(15);
    });

    it('throws NotFoundException if route classification does not exist', async () => {
      dataSource.query.mockResolvedValueOnce([]);
      await expect(
        service.updateRouteMatrix(999, { defaultLifetimeDays: 120 }, 'admin-1'),
      ).rejects.toThrow(NotFoundException);
    });

    it('updates route matrix item and audits changes', async () => {
      dataSource.query
        .mockResolvedValueOnce([
          {
            id: 1,
            name: 'Motorway',
            road_type: 'MOTORWAY',
            default_lifetime_days: 60,
            revalidation_threshold_days: 45,
            spatial_buffer_meters: 20,
          },
        ])
        .mockResolvedValueOnce([]) // update
        .mockResolvedValueOnce([]); // audit log

      const result = await service.updateRouteMatrix(1, { defaultLifetimeDays: 120 }, 'admin-1', '127.0.0.1');
      expect(result.updated).toBe(true);
      expect(result.defaultLifetimeDays).toBe(120);
    });
  });

  describe('exportSigns (Multi-Format Exporter)', () => {
    const mockSignRows = [
      {
        id: 'sign-1',
        sign_type_id: 1,
        origin_candidate_id: 'cand-1',
        wkt: 'POINT(106.70 10.77)',
        geojson: { type: 'Point', coordinates: [106.70, 10.77] },
        lat: 10.77,
        lon: 106.70,
        traffic_direction: 90,
        sign_crop_url: 'https://s3/crop1.jpg',
        status: 'ACTIVE',
        freshness_score: 1.0,
        last_verified_at: new Date('2026-09-24T00:00:00Z'),
        created_at: new Date('2026-09-20T00:00:00Z'),
        sign_code: 'P.102',
        name_en: 'No Entry, Strictly Prohibited',
        name_vi: 'Cấm đi ngược chiều',
        category_code: 'PROHIBITORY',
      },
    ];

    it('exports signs in GeoJSON format', async () => {
      dataSource.query.mockResolvedValueOnce(mockSignRows);

      const res: any = await service.exportSigns('geojson', 'ACTIVE');
      expect(res.type).toBe('FeatureCollection');
      expect(res.features.length).toBe(1);
      expect(res.features[0].properties.signCode).toBe('P.102');
      expect(res.features[0].geometry.coordinates).toEqual([106.70, 10.77]);
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringMatching(/WHERE v\.is_deleted = FALSE\s+AND v\.status = \$1/),
        ['ACTIVE'],
      );
    });

    it('exports signs in CSV format escaping commas and retaining diacritics', async () => {
      dataSource.query.mockResolvedValueOnce(mockSignRows);

      const csv: any = await service.exportSigns('csv');
      expect(typeof csv).toBe('string');
      expect(csv).toContain('id,sign_code,name_en,name_vi,category_code');
      expect(csv).toContain('"No Entry, Strictly Prohibited"');
      expect(csv).toContain('Cấm đi ngược chiều');
      expect(csv).toContain('10.77,106.7');
    });

    it('exports signs in OSM XML format', async () => {
      dataSource.query.mockResolvedValueOnce(mockSignRows);

      const xml: any = await service.exportSigns('osm');
      expect(typeof xml).toBe('string');
      expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
      expect(xml).toContain('<osm version="0.6"');
      expect(xml).toContain('<node id="-1" lat="10.77" lon="106.7"');
      expect(xml).toContain('<tag k="traffic_sign" v="P.102"/>');
      expect(xml).toContain('<tag k="direction" v="90"/>');
    });

    it('exports signs in JSON format by default', async () => {
      dataSource.query.mockResolvedValueOnce(mockSignRows);

      const json: any = await service.exportSigns('json');
      expect(Array.isArray(json)).toBe(true);
      expect(json[0].id).toBe('sign-1');
    });
  });

  describe('Freshness Rules Management', () => {
    it('listFreshnessRules returns mapped rules with category info', async () => {
      dataSource.query.mockResolvedValueOnce([
        {
          id: 1,
          signCategoryId: 2,
          categoryCode: 'WARNING',
          categoryNameEn: 'Warning Signs',
          categoryNameVi: 'Biển cảnh báo',
          freshnessPeriodDays: 30,
          defaultPriority: 'MEDIUM',
          maxProximityMeters: 50,
          dailySubmissionLimit: 3,
          isActive: true,
          createdAt: new Date(),
        },
      ]);

      const rules = await service.listFreshnessRules();
      expect(rules.length).toBe(1);
      expect(rules[0].id).toBe(1);
      expect(rules[0].categoryCode).toBe('WARNING');
      expect(rules[0].maxProximityMeters).toBe(50);
      expect(rules[0].dailySubmissionLimit).toBe(3);
    });

    it('getFreshnessRule returns rule by ID or throws NotFoundException', async () => {
      dataSource.query.mockResolvedValueOnce([
        {
          id: 1,
          signCategoryId: 2,
          categoryCode: 'WARNING',
          freshnessPeriodDays: 30,
          defaultPriority: 'MEDIUM',
          maxProximityMeters: 50,
          dailySubmissionLimit: 3,
          isActive: true,
          createdAt: new Date(),
        },
      ]);

      const rule = await service.getFreshnessRule(1);
      expect(rule.id).toBe(1);

      dataSource.query.mockResolvedValueOnce([]);
      await expect(service.getFreshnessRule(999)).rejects.toThrow(NotFoundException);
    });

    it('createFreshnessRule inserts new rule and records audit log', async () => {
      dataSource.query
        .mockResolvedValueOnce([
          {
            id: 2,
            sign_category_id: 3,
            freshness_period_days: 60,
            default_priority: 'HIGH',
            max_proximity_meters: 60,
            daily_submission_limit: 5,
            is_active: true,
            created_at: new Date(),
          },
        ]) // insert returning
        .mockResolvedValueOnce([]); // audit log

      const result = await service.createFreshnessRule(
        {
          signCategoryId: 3,
          freshnessPeriodDays: 60,
          defaultPriority: 'HIGH' as any,
          maxProximityMeters: 60,
          dailySubmissionLimit: 5,
        },
        'admin-1',
        '127.0.0.1',
      );

      expect(result.id).toBe(2);
      expect(result.freshnessPeriodDays).toBe(60);
      expect(result.maxProximityMeters).toBe(60);
      expect(result.dailySubmissionLimit).toBe(5);
    });

    it('updateFreshnessRule updates parameters and records audit log', async () => {
      dataSource.query
        .mockResolvedValueOnce([
          {
            id: 1,
            sign_category_id: 2,
            freshness_period_days: 30,
            default_priority: 'MEDIUM',
            max_proximity_meters: 50,
            daily_submission_limit: 3,
            is_active: true,
          },
        ]) // select current
        .mockResolvedValueOnce([]) // update
        .mockResolvedValueOnce([]); // audit log

      const result = await service.updateFreshnessRule(
        1,
        { maxProximityMeters: 75, dailySubmissionLimit: 4 },
        'admin-1',
        '127.0.0.1',
      );

      expect(result.updated).toBe(true);
      expect(result.maxProximityMeters).toBe(75);
      expect(result.dailySubmissionLimit).toBe(4);
    });

    it('deleteFreshnessRule deactivates rule and records audit log', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ id: 1, is_active: true }])
        .mockResolvedValueOnce([]) // update is_active = false
        .mockResolvedValueOnce([]); // audit log

      const result = await service.deleteFreshnessRule(1, 'admin-1', '127.0.0.1');
      expect(result.deactivated).toBe(true);
    });
  });

  describe('Reward Rules Management', () => {
    it('listRewardRules returns mapped reward items', async () => {
      dataSource.query.mockResolvedValueOnce([
        {
          id: 1,
          activity_type: 'REVALIDATION_REWARD',
          base_amount: 20,
          daily_limit: 10,
          multiplier_config: { urgency_bonus: true },
          is_active: true,
          created_at: new Date(),
          updated_at: new Date(),
        },
      ]);

      const rules = await service.listRewardRules();
      expect(rules.length).toBe(1);
      expect(rules[0].activityType).toBe('REVALIDATION_REWARD');
      expect(rules[0].baseAmount).toBe(20);
    });

    it('getRewardRule returns rule by activity type or throws NotFoundException', async () => {
      dataSource.query.mockResolvedValueOnce([
        {
          id: 1,
          activity_type: 'REVALIDATION_REWARD',
          base_amount: 20,
          daily_limit: 10,
          multiplier_config: {},
          is_active: true,
        },
      ]);

      const rule = await service.getRewardRule('REVALIDATION_REWARD');
      expect(rule.activityType).toBe('REVALIDATION_REWARD');

      dataSource.query.mockResolvedValueOnce([]);
      await expect(service.getRewardRule('NON_EXISTENT')).rejects.toThrow(NotFoundException);
    });

    it('updateRewardRule updates rule and records audit log', async () => {
      dataSource.query
        .mockResolvedValueOnce([
          {
            id: 1,
            activity_type: 'REVALIDATION_REWARD',
            base_amount: 20,
            daily_limit: 10,
            multiplier_config: {},
            is_active: true,
          },
        ]) // select current
        .mockResolvedValueOnce([]) // update
        .mockResolvedValueOnce([]); // audit log

      const result = await service.updateRewardRule(
        'REVALIDATION_REWARD',
        { baseAmount: 25, dailyLimit: 15 },
        'admin-1',
        '127.0.0.1',
      );

      expect(result.updated).toBe(true);
      expect(result.baseAmount).toBe(25);
      expect(result.dailyLimit).toBe(15);
    });
  });

  describe('getUserStatistics', () => {
    it('throws NotFoundException if user does not exist', async () => {
      dataSource.getRepository.mockReturnValueOnce({
        findOne: jest.fn().mockResolvedValue(null),
      });

      await expect(service.getUserStatistics('missing-id')).rejects.toThrow(NotFoundException);
    });

    it('returns full user statistics breakdown when user exists', async () => {
      const mockUser = {
        id: 'u1',
        fullName: 'Test User',
        email: 'test@stm.dev',
        status: 'ACTIVE',
        userRoles: [{ isActive: true, role: { code: 'SURVEYOR' } }],
        createdAt: new Date('2026-01-01'),
      };
      dataSource.getRepository.mockReturnValueOnce({
        findOne: jest.fn().mockResolvedValue(mockUser),
      });

      dataSource.query.mockResolvedValue([]);

      const result = await service.getUserStatistics('u1');
      expect(result.userId).toBe('u1');
      expect(result.fullName).toBe('Test User');
      expect(result.roles).toEqual(['SURVEYOR']);
      expect(result.reviews).toBeDefined();
      expect(result.surveys).toBeDefined();
      expect(result.hazards).toBeDefined();
      expect(result.navigation).toBeDefined();
    });
  });

  describe('getUserById', () => {
    it('throws NotFoundException if user does not exist', async () => {
      dataSource.getRepository.mockReturnValueOnce({
        findOne: jest.fn().mockResolvedValue(null),
      });

      await expect(service.getUserById('missing-id')).rejects.toThrow(NotFoundException);
    });

    it('returns user profile with mapped roles and statistics', async () => {
      const mockUser = {
        id: 'u1',
        fullName: 'Test User',
        email: 'test@stm.dev',
        phone: '0901234567',
        avatarUrl: 'https://example.com/avatar.jpg',
        status: 'ACTIVE',
        userRoles: [{ isActive: true, role: { code: 'ADMIN' } }],
        createdAt: new Date('2026-01-01'),
        updatedAt: new Date('2026-01-02'),
      };
      dataSource.getRepository.mockReturnValueOnce({
        findOne: jest.fn().mockResolvedValue(mockUser),
      });
      dataSource.query.mockResolvedValue([]);

      const result = await service.getUserById('u1');
      expect(result.id).toBe('u1');
      expect(result.email).toBe('test@stm.dev');
      expect(result.fullName).toBe('Test User');
      expect(result.roles).toEqual(['ADMIN']);
      expect(result.statistics).toBeDefined();
    });
  });

  describe('getUsersSummaryStatistics', () => {
    it('aggregates platform metrics across users, reviews, and surveys', async () => {
      dataSource.query.mockImplementation((sql: string) => {
        if (sql.includes('FROM users GROUP BY status')) {
          return Promise.resolve([
            { status: 'ACTIVE', cnt: 10 },
            { status: 'SUSPENDED', cnt: 2 },
          ]);
        }
        if (sql.includes('FROM user_roles ur')) {
          return Promise.resolve([
            { code: 'SURVEYOR', cnt: 5 },
            { code: 'REVIEWER', cnt: 6 },
          ]);
        }
        return Promise.resolve([]);
      });

      const summary = await service.getUsersSummaryStatistics();
      expect(summary.totalUsers).toBe(12);
      expect(summary.usersByStatus.active).toBe(10);
      expect(summary.usersByStatus.suspended).toBe(2);
      expect(summary.usersByRole.surveyor).toBe(5);
      expect(summary.usersByRole.reviewer).toBe(6);
    });
  });

  describe('getTaskHistory', () => {
    const validTaskId = '7b925b4b-8486-4ba2-b2ee-1ff7d1cfae33';

    it('throws BadRequestException for invalid UUID format', async () => {
      await expect(service.getTaskHistory('not-a-uuid')).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException when task is not in revalidation or candidate tables', async () => {
      dataSource.query.mockResolvedValue([]);
      await expect(service.getTaskHistory(validTaskId)).rejects.toThrow(NotFoundException);
    });

    it('returns full participant history for a REVALIDATION task', async () => {
      dataSource.query.mockImplementation((sql: string) => {
        if (sql.includes('FROM revalidation_tasks rt')) {
          return Promise.resolve([
            {
              id: validTaskId,
              status: 'OPEN',
              priority: 'HIGH',
              reward_credits: 50,
              created_at: new Date('2026-03-01T10:00:00Z'),
              updated_at: new Date('2026-03-01T12:00:00Z'),
              verified_sign_id: 'sign-1',
              sign_code: 'W.201',
              sign_name_vi: 'Chỗ ngoặt nguy hiểm vòng bên trái',
            },
          ]);
        }
        if (sql.includes('FROM revalidation_evidences ev')) {
          return Promise.resolve([
            {
              id: 'ev-1',
              evidence_type: 'STILL_ACTIVE',
              media_url: 'https://s3/evidence-1.jpg',
              user_id: 'surveyor-uuid-1',
              surveyor_name: 'Nguyen Van Surveyor',
              surveyor_email: 'surveyor@stm.dev',
              submitted_at: new Date('2026-03-01T10:30:00Z'),
            },
          ]);
        }
        if (sql.includes('FROM revalidation_decisions rd')) {
          return Promise.resolve([
            {
              id: 'dec-1',
              evidence_id: 'ev-1',
              decision: 'STILL_ACTIVE',
              note: 'Sign is clearly visible and undamaged',
              reviewer_id: 'reviewer-uuid-1',
              reviewer_name: 'Tran Reviewer',
              reviewer_email: 'reviewer@stm.dev',
              decided_at: new Date('2026-03-01T11:00:00Z'),
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const result = await service.getTaskHistory(validTaskId);

      expect(result.taskId).toBe(validTaskId);
      expect(result.taskType).toBe('REVALIDATION');
      expect(result.status).toBe('OPEN');
      expect(result.surveyor).toEqual({
        id: 'surveyor-uuid-1',
        fullName: 'Nguyen Van Surveyor',
        email: 'surveyor@stm.dev',
      });
      expect(result.surveyorName).toBe('Nguyen Van Surveyor');
      expect(result.surveyorId).toBe('surveyor-uuid-1');
      expect(result.reviewer).toEqual({
        id: 'reviewer-uuid-1',
        fullName: 'Tran Reviewer',
        email: 'reviewer@stm.dev',
      });
      expect(result.reviewerName).toBe('Tran Reviewer');
      expect(result.reviewerId).toBe('reviewer-uuid-1');
      expect(result.surveyorRequests).toHaveLength(1);
      expect(result.reviews).toHaveLength(1);
      expect(result.timeline).toHaveLength(3);
      expect(result.timeline[0].actorRole).toBe('SYSTEM');
      expect(result.timeline[1].actorRole).toBe('SURVEYOR');
      expect(result.timeline[2].actorRole).toBe('REVIEWER');
    });

    it('returns full participant history for a CANDIDATE verification task', async () => {
      dataSource.query.mockImplementation((sql: string) => {
        if (sql.includes('FROM revalidation_tasks rt')) {
          return Promise.resolve([]);
        }
        if (sql.includes('FROM unverified_sign_candidates c')) {
          return Promise.resolve([
            {
              id: validTaskId,
              status: 'PENDING_REVIEW',
              confidence_score: 0.95,
              created_at: new Date('2026-03-02T08:00:00Z'),
              submission_id: 'sub-1',
              surveyor_id: 'surveyor-uuid-2',
              surveyor_name: 'Le Surveyor',
              surveyor_email: 'le@stm.dev',
            },
          ]);
        }
        if (sql.includes('FROM candidate_recapture_requests crr')) {
          return Promise.resolve([
            {
              id: 'crr-1',
              reason: 'BLURRY',
              note: 'Capture too dark',
              reviewer_id: 'reviewer-uuid-2',
              reviewer_name: 'Pham Reviewer',
              reviewer_email: 'pham@stm.dev',
              surveyor_id: 'surveyor-uuid-2',
              surveyor_name: 'Le Surveyor',
              surveyor_email: 'le@stm.dev',
              created_at: new Date('2026-03-02T09:00:00Z'),
              completed_at: null,
            },
          ]);
        }
        if (sql.includes('FROM candidate_reviews cr')) {
          return Promise.resolve([
            {
              id: 'cr-1',
              vote: 1,
              comment: 'Approved candidate',
              reviewer_id: 'reviewer-uuid-2',
              reviewer_name: 'Pham Reviewer',
              reviewer_email: 'pham@stm.dev',
              reviewed_at: new Date('2026-03-02T10:00:00Z'),
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const result = await service.getTaskHistory(validTaskId);

      expect(result.taskId).toBe(validTaskId);
      expect(result.taskType).toBe('CANDIDATE');
      expect(result.surveyor).toEqual({
        id: 'surveyor-uuid-2',
        fullName: 'Le Surveyor',
        email: 'le@stm.dev',
      });
      expect(result.reviewer).toEqual({
        id: 'reviewer-uuid-2',
        fullName: 'Pham Reviewer',
        email: 'pham@stm.dev',
      });
      expect(result.surveyorRequests).toHaveLength(2); // initial submission + recapture request
      expect(result.reviews).toHaveLength(1);
    });
  });

  describe('listTaskHistory', () => {
    it('aggregates and paginates history across candidate and revalidation tasks', async () => {
      dataSource.query.mockImplementation((sql: string) => {
        if (sql.includes('COUNT(*)')) {
          return Promise.resolve([{ cnt: 2 }]);
        }
        if (sql.includes('candidate_recapture_requests crr')) {
          return Promise.resolve([
            {
              request_id: 'req-1',
              activity_type: 'CANDIDATE_RECAPTURE',
              task_id: 'cand-uuid-1',
              reason: 'BLURRY',
              note: 'Request recapture',
              occurred_at: new Date('2026-03-01T12:00:00Z'),
              surveyor_id: 'surv-1',
              surveyor_name: 'Surveyor One',
              surveyor_email: 'surv1@stm.dev',
              reviewer_id: 'rev-1',
              reviewer_name: 'Reviewer One',
              reviewer_email: 'rev1@stm.dev',
            },
            {
              request_id: 'ev-1',
              activity_type: 'REVALIDATION_EVIDENCE',
              task_id: 'reval-uuid-1',
              reason: null,
              note: null,
              occurred_at: new Date('2026-03-01T11:00:00Z'),
              surveyor_id: 'surv-2',
              surveyor_name: 'Surveyor Two',
              surveyor_email: 'surv2@stm.dev',
              reviewer_id: null,
              reviewer_name: null,
              reviewer_email: null,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const result = await service.listTaskHistory({ page: 1, pageSize: 10 });

      expect(result.total).toBe(2);
      expect(result.items).toHaveLength(2);
      expect(result.items[0].surveyor).toEqual({
        id: 'surv-1',
        fullName: 'Surveyor One',
        email: 'surv1@stm.dev',
      });
      expect(result.items[0].reviewer).toEqual({
        id: 'rev-1',
        fullName: 'Reviewer One',
        email: 'rev1@stm.dev',
      });
      expect(result.items[0].surveyorName).toBe('Surveyor One');
      expect(result.items[0].reviewerName).toBe('Reviewer One');
    });
  });

  describe('listLowReliabilityUsers & executeBanWave', () => {
    it('lists low-reliability users below explicit threshold', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ cnt: 2 }])
        .mockResolvedValueOnce([
          {
            id: 'u-low-1',
            email: 'low1@stm.dev',
            full_name: 'Low One',
            avatar_url: null,
            status: 'ACTIVE',
            created_at: new Date(),
            reliability_score: 25.0,
            total_reviews: 6,
            correct_reviews: 2,
            total_correct_votes: 2,
            total_false_votes: 3,
            consecutive_errors: 3,
            is_provisional: false,
            is_review_suspended: true,
            suspension_reason: 'BELOW_MIN_RELIABILITY',
            last_reviewed_at: new Date(),
            roles: ['REVIEWER'],
          },
        ]);

      const result = await service.listLowReliabilityUsers({ threshold: 40, page: 1, pageSize: 20 });

      expect(result.threshold).toBe(40);
      expect(result.total).toBe(2);
      expect(result.items).toHaveLength(1);
      expect(result.items[0].id).toBe('u-low-1');
      expect(result.items[0].reliabilityScore).toBe(25.0);
      expect(result.items[0].isLowReliability).toBe(true);
    });

    it('previews ban wave targets without mutating DB when dryRun is true', async () => {
      dataSource.query.mockResolvedValueOnce([
        {
          id: 'u-low-1',
          email: 'low1@stm.dev',
          full_name: 'Low One',
          old_status: 'ACTIVE',
          reliability_score: 20.0,
          total_reviews: 5,
          consecutive_errors: 2,
          is_provisional: false,
        },
      ]);

      const result = await service.executeBanWave(
        { reliabilityThreshold: 35, dryRun: true },
        'admin-1',
        '127.0.0.1',
      );

      expect(result.dryRun).toBe(true);
      expect(result.matchedCount).toBe(1);
      expect(result.bannedCount).toBe(0);
      expect(result.bannedUsers[0].newStatus).toBe('ACTIVE');
      expect(dataSource.query).toHaveBeenCalledTimes(1);
    });

    it('executes bulk ban wave, records status history and audit log', async () => {
      dataSource.query
        .mockResolvedValueOnce([
          {
            id: 'u-low-1',
            email: 'low1@stm.dev',
            full_name: 'Low One',
            old_status: 'ACTIVE',
            reliability_score: 20.0,
            total_reviews: 5,
            consecutive_errors: 2,
            is_provisional: false,
          },
          {
            id: 'u-low-2',
            email: 'low2@stm.dev',
            full_name: 'Low Two',
            old_status: 'SUSPENDED',
            reliability_score: 10.0,
            total_reviews: 4,
            consecutive_errors: 3,
            is_provisional: true,
          },
        ])
        .mockResolvedValueOnce([]) // UPDATE users
        .mockResolvedValueOnce([]) // UPDATE reviewer_profiles
        .mockResolvedValueOnce([]) // INSERT user_status_history #1
        .mockResolvedValueOnce([]) // INSERT user_status_history #2
        .mockResolvedValueOnce([]); // INSERT audit_logs

      const result = await service.executeBanWave(
        { reliabilityThreshold: 35, reason: 'Monthly cleanup ban wave' },
        'admin-1',
        '10.0.0.5',
      );

      expect(result.dryRun).toBe(false);
      expect(result.matchedCount).toBe(2);
      expect(result.bannedCount).toBe(2);
      expect(result.bannedUsers[0].newStatus).toBe('BANNED');
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining("UPDATE users SET status = 'BANNED'"),
        [['u-low-1', 'u-low-2']],
      );
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining("VALUES ($1, 'BAN_WAVE', 'users', 'bulk'"),
        expect.arrayContaining(['admin-1', '10.0.0.5']),
      );
    });

    it('updates provisional autoban thresholds in updateConsensusConfig', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ id: 1, approval_threshold: 2.0, rejection_threshold: -2.0 }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: 3,
            approval_threshold: 2.0,
            rejection_threshold: -2.0,
            min_votes_required: 3,
            max_votes_limit: 9,
            alpha_smoothing_factor: 0.1,
            weight_correct: 1.0,
            penalty_false: 2.0,
            min_sample_baseline: 5,
            min_reliability_threshold: 50.0,
            consecutive_error_limit: 3,
            suspension_cooldown_days: 7,
            provisional_vote_weight: 0.5,
            provisional_min_reliability_threshold: 35.0,
            provisional_consecutive_error_limit: 2,
            provisional_auto_ban_enabled: true,
            created_by: 'admin-1',
            is_active: true,
            effective_from: new Date(),
          },
        ])
        .mockResolvedValueOnce([]);

      const result = await service.updateConsensusConfig(
        {
          provisionalMinReliabilityThreshold: 35.0,
          provisionalConsecutiveErrorLimit: 2,
          provisionalAutoBanEnabled: true,
        },
        'admin-1',
        '127.0.0.1',
      );

      expect(result.provisionalMinReliabilityThreshold).toBe(35.0);
      expect(result.provisionalConsecutiveErrorLimit).toBe(2);
      expect(result.provisionalAutoBanEnabled).toBe(true);
    });

    it('reads and updates gpsVerificationRequiredCount and syncs system parameter when paramService is present', async () => {
      const paramService = {
        getNumber: jest.fn().mockResolvedValue(5),
        update: jest.fn().mockResolvedValue(undefined),
      };
      const svcWithParams = new AdminService(
        dataSource as unknown as DataSource,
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

      dataSource.query
        .mockResolvedValueOnce([
          {
            id: 1,
            approval_threshold: 2.0,
            rejection_threshold: -2.0,
            min_votes_required: 3,
            gps_verification_required_count: 3,
            max_votes_limit: 9,
            alpha_smoothing_factor: 0.1,
            weight_correct: 1.0,
            penalty_false: 2.0,
            min_sample_baseline: 5,
            min_reliability_threshold: 50.0,
            consecutive_error_limit: 3,
            suspension_cooldown_days: 7,
            provisional_vote_weight: 0.5,
            is_active: true,
          },
        ])
        .mockResolvedValueOnce([]) // deactivate previous
        .mockResolvedValueOnce([
          {
            id: 4,
            approval_threshold: 2.0,
            rejection_threshold: -2.0,
            min_votes_required: 3,
            gps_verification_required_count: 6,
            max_votes_limit: 9,
            alpha_smoothing_factor: 0.1,
            weight_correct: 1.0,
            penalty_false: 2.0,
            min_sample_baseline: 5,
            min_reliability_threshold: 50.0,
            consecutive_error_limit: 3,
            suspension_cooldown_days: 7,
            provisional_vote_weight: 0.5,
            created_by: 'admin-uuid-1',
            is_active: true,
            effective_from: new Date(),
          },
        ])
        .mockResolvedValueOnce([]); // audit log

      const result = await svcWithParams.updateConsensusConfig(
        { gpsVerificationRequiredCount: 6, reason: 'Increase GPS checks' },
        'admin-uuid-1',
        '127.0.0.1',
      );

      expect(result.gpsVerificationRequiredCount).toBe(6);
      expect(paramService.getNumber).toHaveBeenCalledWith('reviewer.gps_verification_required_count', 3);
      expect(paramService.update).toHaveBeenCalledWith(
        'reviewer.gps_verification_required_count',
        '6',
        'Increase GPS checks',
        'admin-uuid-1',
        '127.0.0.1',
        null,
      );
    });
  });

  describe('banned user report bounty release integration', () => {
    it('releases open reports of a banned user onto the bounty board in updateUserStatus and skips on SUSPENDED', async () => {
      const moderationService = {
        releaseReportsForBannedUsers: jest.fn().mockResolvedValue({
          rejectedReports: 2,
          createdBountyCandidates: 2,
        }),
      };
      const svcWithMod = new AdminService(
        dataSource as unknown as DataSource,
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

      dataSource.query
        .mockResolvedValueOnce([{ id: 'u-suspend', status: 'ACTIVE' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      await svcWithMod.updateUserStatus('u-suspend', 'SUSPENDED', 'Cooldown', 'admin-1');
      expect(moderationService.releaseReportsForBannedUsers).not.toHaveBeenCalled();

      dataSource.query
        .mockResolvedValueOnce([{ id: 'u-ban', status: 'ACTIVE' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      await svcWithMod.updateUserStatus('u-ban', 'BANNED', 'Spam reports', 'admin-1', '127.0.0.1');
      expect(moderationService.releaseReportsForBannedUsers).toHaveBeenCalledWith(['u-ban'], {
        reason: 'Spam reports',
        actorId: 'admin-1',
      });
    });

    it('releases open reports for all banned accounts during executeBanWave', async () => {
      const moderationService = {
        releaseReportsForBannedUsers: jest.fn().mockResolvedValue({
          rejectedReports: 1,
          createdBountyCandidates: 1,
        }),
      };
      const svcWithMod = new AdminService(
        dataSource as unknown as DataSource,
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

      dataSource.query
        .mockResolvedValueOnce([
          {
            id: 'u-wave-1',
            email: 'w1@stm.dev',
            full_name: 'Wave One',
            old_status: 'ACTIVE',
            reliability_score: 15,
            total_reviews: 4,
            consecutive_errors: 3,
            is_provisional: true,
          },
          {
            id: 'u-wave-2',
            email: 'w2@stm.dev',
            full_name: 'Wave Two',
            old_status: 'ACTIVE',
            reliability_score: 20,
            total_reviews: 5,
            consecutive_errors: 2,
            is_provisional: false,
          },
        ])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);

      await svcWithMod.executeBanWave(
        { reliabilityThreshold: 35, reason: 'Ban wave cleanup' },
        'admin-1',
        '10.0.0.1',
      );

      expect(moderationService.releaseReportsForBannedUsers).toHaveBeenCalledWith(
        ['u-wave-1', 'u-wave-2'],
        {
          reason: 'Ban wave cleanup',
          actorId: 'admin-1',
        },
      );
    });
  });

  describe('listSignsNeedingRevalidation', () => {
    it('returns paginated stale signs enriched with sign type, route classification, revalidation task, evidences, and active claims', async () => {
      const futureExpiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      dataSource.query
        .mockResolvedValueOnce([
          {
            total: 1,
            stale_count: 1,
            inactive_count: 0,
            revalidation_required_count: 0,
            with_active_task_count: 1,
            without_active_task_count: 0,
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'vsign-stale-1',
            origin_candidate_id: 'cand-1',
            sign_type_id: 3,
            status: 'STALE',
            freshness_score: 0.12,
            confirmation_count: 2,
            last_verified_at: '2026-09-01T00:00:00Z',
            days_since_last_verified: 95.42,
            effective_lifetime_days: 90,
            lifetime_multiplier: 1.0,
            degraded_consensus_ratio: null,
            sign_crop_url: 'crops/vsign-stale-1.jpg',
            traffic_direction: 90,
            cardinal_direction: 'E',
            commune_code: '26734',
            road_name: 'Đường Lê Lợi',
            display_address: 'Đường Lê Lợi, Phường Bến Thành',
            latitude: 10.7769,
            longitude: 106.7009,
            created_at: '2026-06-01T00:00:00Z',
            updated_at: '2026-12-01T00:00:00Z',
            sign_code: 'P.102',
            sign_slug: 'NO_ENTRY',
            sign_name_vi: 'Cấm đi ngược chiều',
            sign_name_en: 'No entry',
            representative_image_url: 'https://s3.signmap.site/rep/P.102.svg',
            category_id: 6,
            category_code: 'PROHIBITION',
            category_name_vi: 'Biển báo cấm',
            category_name_en: 'Prohibition',
            route_classification_id: 2,
            route_classification_name: 'Provincial Roads',
            route_road_type: 'PROVINCIAL',
            route_default_lifetime_days: 90,
            route_revalidation_threshold_days: 21,
            task_id: 'rtask-1',
            task_status: 'EVALUATING',
            task_priority: 'HIGH',
            task_urgency: 0.88,
            task_reward_credits: 25,
            task_votes_count: 1,
            task_is_promoted: true,
            task_promoted_at: '2026-12-02T00:00:00Z',
            task_created_at: '2026-12-01T00:00:00Z',
            task_expired_at: '2026-12-10T00:00:00Z',
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'ev-1',
            task_id: 'rtask-1',
            user_id: 'surv-1',
            media_url: 'media/ev-1.jpg',
            evidence_type: 'STILL_ACTIVE',
            submitted_at: '2026-12-03T00:00:00Z',
            submitter_name: 'Surveyor A',
            submitter_email: 'surv@stm.dev',
          },
        ])
        .mockResolvedValueOnce([{ task_id: 'rtask-1', decision_count: 1 }])
        .mockResolvedValueOnce([
          {
            id: 'claim-r1',
            target_id: 'rtask-1',
            reviewer_id: 'rev-1',
            status: 'CLAIMED',
            claimed_at: '2026-12-05T00:00:00Z',
            expires_at: futureExpiry,
            base_reward_credits: 25,
            escalated_bonus_credits: 0,
            reviewer_name: 'Reviewer One',
            reviewer_email: 'rev1@stm.dev',
          },
        ]);

      const result = await service.listSignsNeedingRevalidation({
        status: 'STALE',
        hasActiveTask: true,
        page: 1,
        pageSize: 20,
      });

      expect(result.total).toBe(1);
      expect(result.summary).toEqual({
        totalNeedsRevalidation: 1,
        staleCount: 1,
        inactiveCount: 0,
        revalidationRequiredCount: 0,
        withActiveTaskCount: 1,
        withoutActiveTaskCount: 0,
      });
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        id: 'vsign-stale-1',
        status: 'STALE',
        freshnessScore: 0.12,
        daysSinceLastVerified: 95.4,
        signType: { id: 3, signCode: 'P.102', representativeImageUrl: 'https://s3.signmap.site/rep/P.102.svg' },
        routeClassification: { id: 2, roadType: 'PROVINCIAL', defaultLifetimeDays: 90 },
        revalidationTask: {
          id: 'rtask-1',
          status: 'EVALUATING',
          evidenceCount: 1,
          decisionCount: 1,
          activeClaimsCount: 1,
        },
      });
      expect(result.items[0].revalidationTask?.evidences).toHaveLength(1);
      expect(result.items[0].revalidationTask?.activeClaims[0]).toMatchObject({
        claimId: 'claim-r1',
        reviewerId: 'rev-1',
        reviewerName: 'Reviewer One',
      });
    });

    it('rejects invalid sortBy or sortOrder', async () => {
      await expect(service.listSignsNeedingRevalidation({ sortBy: 'invalidField' })).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.listSignsNeedingRevalidation({ sortOrder: 'sideways' })).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('listBountyBoard', () => {
    it('returns unified bounty board quests with rewards, active claims, submitters, and recent reviews', async () => {
      const futureExpiry = new Date(Date.now() + 3600_000).toISOString();
      dataSource.query
        .mockResolvedValueOnce([
          {
            total: 2,
            candidate_quests_count: 1,
            revalidation_quests_count: 1,
            promoted_count: 1,
            claimed_quests_count: 1,
            total_active_claims: 2,
          },
        ])
        .mockResolvedValueOnce([
          {
            target_type: 'CANDIDATE_VALIDATION',
            target_id: 'cand-b1',
            target_status: 'IN_CONSENSUS',
            is_promoted: true,
            promoted_at: '2026-12-04T00:00:00Z',
            created_at: '2026-12-03T00:00:00Z',
            base_reward_credits: 10,
            escalated_bonus_credits: 5,
            total_reward_credits: 15,
            votes_count: 1,
            required_votes: 3,
            review_round: 1,
            active_learning_priority: 0.75,
            priority: null,
            urgency: 0,
            expired_at: null,
            submission_id: 'sub-b1',
            verified_sign_id: null,
            sign_crop_url: 'crops/cand-b1.jpg',
            best_frame_url: 'frames/cand-b1.jpg',
            confidence_score: 0.89,
            spatial_confidence: 'HIGH',
            freshness_score: null,
            latitude: 10.77,
            longitude: 106.7,
            road_name: null,
            display_address: null,
            traffic_direction: 180,
            cardinal_direction: 'S',
            sign_type_id: 1,
            sign_code: 'W.224',
            sign_slug: 'PEDESTRIAN_CROSSING',
            sign_name_vi: 'Đoạn đường người đi bộ cắt ngang',
            sign_name_en: 'Pedestrian crossing',
            representative_image_url: 'https://s3.signmap.site/rep/W.224.svg',
            category_id: 2,
            category_code: 'WARNING',
            category_name_vi: 'Biển báo nguy hiểm',
            category_name_en: 'Warning',
            active_claims_count: 2,
          },
          {
            target_type: 'REVALIDATION_TASK',
            target_id: 'task-b1',
            target_status: 'EVALUATING',
            is_promoted: false,
            promoted_at: null,
            created_at: '2026-12-02T00:00:00Z',
            base_reward_credits: 20,
            escalated_bonus_credits: 0,
            total_reward_credits: 20,
            votes_count: 0,
            required_votes: 3,
            review_round: null,
            active_learning_priority: null,
            priority: 'HIGH',
            urgency: 0.9,
            expired_at: '2026-12-12T00:00:00Z',
            submission_id: null,
            verified_sign_id: 'vsign-b1',
            sign_crop_url: 'crops/vsign-b1.jpg',
            best_frame_url: null,
            confidence_score: null,
            spatial_confidence: null,
            freshness_score: 0.15,
            latitude: 10.78,
            longitude: 106.71,
            road_name: 'Nguyễn Huệ',
            display_address: 'Nguyễn Huệ, Quận 1',
            traffic_direction: 0,
            cardinal_direction: 'N',
            sign_type_id: 3,
            sign_code: 'P.102',
            sign_slug: 'NO_ENTRY',
            sign_name_vi: 'Cấm đi ngược chiều',
            sign_name_en: 'No entry',
            representative_image_url: null,
            category_id: 6,
            category_code: 'PROHIBITION',
            category_name_vi: 'Biển báo cấm',
            category_name_en: 'Prohibition',
            active_claims_count: 0,
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'claim-1',
            target_type: 'CANDIDATE_VALIDATION',
            target_id: 'cand-b1',
            reviewer_id: 'rev-1',
            status: 'CLAIMED',
            claimed_at: '2026-12-05T00:00:00Z',
            expires_at: futureExpiry,
            base_reward_credits: 10,
            escalated_bonus_credits: 5,
            reviewer_name: 'Rev 1',
            reviewer_email: 'rev1@stm.dev',
          },
          {
            id: 'claim-2',
            target_type: 'CANDIDATE_VALIDATION',
            target_id: 'cand-b1',
            reviewer_id: 'rev-2',
            status: 'CLAIMED',
            claimed_at: '2026-12-05T00:05:00Z',
            expires_at: futureExpiry,
            base_reward_credits: 10,
            escalated_bonus_credits: 5,
            reviewer_name: 'Rev 2',
            reviewer_email: 'rev2@stm.dev',
          },
        ])
        .mockResolvedValueOnce([
          { target_id: 'cand-b1', user_id: 'surv-1', full_name: 'Surveyor 1', email: 's1@stm.dev' },
        ])
        .mockResolvedValueOnce([
          {
            id: 'cr-1',
            target_id: 'cand-b1',
            reviewer_id: 'rev-0',
            vote: 1,
            suggested_sign_type_id: 1,
            review_round: 1,
            created_at: '2026-12-04T01:00:00Z',
            reviewer_name: 'Rev 0',
            reviewer_email: 'rev0@stm.dev',
          },
        ])
        .mockResolvedValueOnce([
          { target_id: 'task-b1', user_id: 'surv-2', full_name: 'Surveyor 2', email: 's2@stm.dev' },
        ])
        .mockResolvedValueOnce([]);

      const result = await service.listBountyBoard({ page: 1, pageSize: 20 });

      expect(result.total).toBe(2);
      expect(result.summary).toEqual({
        totalQuests: 2,
        candidateQuestsCount: 1,
        revalidationQuestsCount: 1,
        promotedCount: 1,
        claimedQuestsCount: 1,
        totalActiveClaims: 2,
      });
      expect(result.items[0]).toMatchObject({
        targetType: 'CANDIDATE_VALIDATION',
        targetId: 'cand-b1',
        totalRewardCredits: 15,
        remainingVotesNeeded: 2,
        activeClaimsCount: 2,
        reviewsCount: 1,
      });
      expect(result.items[0].activeClaims).toHaveLength(2);
      expect(result.items[0].submitters).toEqual([
        { userId: 'surv-1', fullName: 'Surveyor 1', email: 's1@stm.dev' },
      ]);
      expect(result.items[1]).toMatchObject({
        targetType: 'REVALIDATION_TASK',
        targetId: 'task-b1',
        verificationMode: 'REVALIDATION',
        freshnessScore: 0.15,
        roadName: 'Nguyễn Huệ',
      });
    });

    it('searches across target_id, submission_id, and verified_sign_id', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ total: 0 }])
        .mockResolvedValueOnce([]);

      await service.listBountyBoard({ search: '6e19d8b7-0b8e-58b6-aa5a-9d' });

      const [summarySql, summaryParams] = dataSource.query.mock.calls[0];
      expect(summarySql).toContain('b.target_id::text ILIKE $1');
      expect(summarySql).toContain('b.submission_id::text ILIKE $1');
      expect(summarySql).toContain('b.verified_sign_id::text ILIKE $1');
      expect(summaryParams).toEqual(['%6e19d8b7-0b8e-58b6-aa5a-9d%']);
    });

    it('rejects invalid targetType, sortBy, or sortOrder', async () => {
      await expect(service.listBountyBoard({ targetType: 'INVALID' })).rejects.toThrow(BadRequestException);
      await expect(service.listBountyBoard({ sortBy: 'nope' })).rejects.toThrow(BadRequestException);
      await expect(service.listBountyBoard({ sortOrder: 'up' })).rejects.toThrow(BadRequestException);
    });
  });
});
