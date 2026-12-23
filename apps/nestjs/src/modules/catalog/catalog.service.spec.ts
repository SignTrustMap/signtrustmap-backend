import { DataSource, EntityManager, Repository, SelectQueryBuilder } from 'typeorm';
import { CatalogService } from './catalog.service';
import { SignCategory } from './sign-category.entity';
import { SignTypeAiPrompt } from './sign-type-ai-prompt.entity';
import { SignTypeImage } from './sign-type-image.entity';
import { SignTypeOsmMapping } from './sign-type-osm-mapping.entity';
import { SystemParameter } from './system-parameter.entity';
import { TrafficSignType } from './traffic-sign-type.entity';

describe('CatalogService', () => {
  const categories = repository<SignCategory>();
  const signTypes = repository<TrafficSignType>();
  const parameters = repository<SystemParameter>();
  const aiPrompts = repository<SignTypeAiPrompt>();
  const osmMappings = repository<SignTypeOsmMapping>();
  const images = repository<SignTypeImage>();
  const dataSource = { transaction: jest.fn(), query: jest.fn() } as unknown as DataSource;
  const service = new CatalogService(
    categories,
    signTypes,
    parameters,
    aiPrompts,
    osmMappings,
    images,
    dataSource,
  );

  beforeEach(() => {
    jest.resetAllMocks();
    dataSource.query = jest.fn().mockResolvedValue([{ prefix: 'P' }]) as any;
  });

  it('normalizes and checks a sign code against known prefixes and duplicates', async () => {
    dataSource.query = jest.fn().mockResolvedValue([{ prefix: 'P' }]) as any;
    signTypes.findOne.mockResolvedValue(null);

    await expect(service.checkSignCodeAvailability(' p. 110 ')).resolves.toEqual({
      signCode: 'P.110',
      available: true,
    });
    expect(signTypes.findOne).toHaveBeenCalledWith({
      where: { signCode: expect.anything(), isActive: true },
    });

    signTypes.findOne.mockResolvedValue(trafficSignType());
    await expect(service.checkSignCodeAvailability('P.110')).resolves.toEqual({
      signCode: 'P.110',
      available: false,
    });
  });

  it('rejects sign codes with prefixes outside the catalog', async () => {
    dataSource.query = jest.fn().mockResolvedValue([{ prefix: 'P' }]) as any;

    await expect(service.checkSignCodeAvailability('Z.110')).rejects.toThrow(
      'sign_code prefix must match an existing catalog prefix',
    );
    expect(signTypes.findOne).not.toHaveBeenCalled();
  });

  it('returns a zero-based page enriched with the Spring catalog fields', async () => {
    const type = trafficSignType();
    const query = queryBuilder([type], 23);
    signTypes.createQueryBuilder.mockReturnValue(query);
    aiPrompts.find.mockResolvedValue([
      entity<SignTypeAiPrompt>({
        signTypeId: type.id,
        promptText: 'red octagonal stop sign',
        version: 2,
        isActive: true,
      }),
    ]);
    osmMappings.find.mockResolvedValue([
      entity<SignTypeOsmMapping>({
        signTypeId: type.id,
        osmKey: 'traffic_sign',
        osmValue: 'stop',
      }),
      entity<SignTypeOsmMapping>({
        signTypeId: type.id,
        osmKey: 'highway',
        osmValue: 'stop',
      }),
    ]);
    images.find.mockResolvedValue([
      entity<SignTypeImage>({
        signTypeId: type.id,
        imageUrl: 'catalog/stop.png',
        imageType: 'REPRESENTATIVE',
        isPrimary: true,
      }),
    ]);

    const result = await service.listSignTypes({
      categoryId: 2,
      isActive: true,
      search: 'stop',
      page: 1,
      size: 10,
    });

    expect(query.where).toHaveBeenCalledWith('signType.isDeleted = FALSE');
    expect(query.andWhere).toHaveBeenCalledWith('signType.isActive = :isActive', {
      isActive: true,
    });
    expect(query.andWhere).toHaveBeenCalledWith(
      'signType.categoryId = :categoryId',
      { categoryId: 2 },
    );
    expect(query.skip).toHaveBeenCalledWith(10);
    expect(query.take).toHaveBeenCalledWith(10);
    expect(result).toEqual({
      content: [
        expect.objectContaining({
          id: type.id,
          aiLabelPrompt: 'red octagonal stop sign',
          osmMapping: 'traffic_sign=stop;highway=stop',
          representativeImageKey: 'catalog/stop.png',
        }),
      ],
      page: 1,
      size: 10,
      totalElements: 23,
      totalPages: 3,
    });
  });

  it('marks a sign type deleted and inactive without removing its record', async () => {
    signTypes.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });

    await expect(service.deleteSignType(42)).resolves.toMatchObject({ deleted: true, id: 42 });

    expect(signTypes.update).toHaveBeenCalledWith(
      { id: 42, isDeleted: false },
      { isDeleted: true, isActive: false, updatedAt: expect.any(Date) },
    );
    expect(signTypes.delete).not.toHaveBeenCalled();
    expect(signTypes.remove).not.toHaveBeenCalled();
  });

  it('allows retrying a soft delete and rejects an unknown sign type ID', async () => {
    signTypes.update.mockResolvedValue({ affected: 0, raw: [], generatedMaps: [] });
    signTypes.existsBy.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await expect(service.deleteSignType(42)).resolves.toMatchObject({ deleted: true, id: 42 });
    await expect(service.deleteSignType(43)).rejects.toThrow('TrafficSignType #43 not found');
    expect(signTypes.existsBy).toHaveBeenCalledWith({ id: 42, isDeleted: true });
  });

  it('hard-deletes a sign type by recursively deleting all FK and polymorphic dependents without leaving null/orphan rows', async () => {
    const typeRepository = repository<TrafficSignType>();
    typeRepository.findOne.mockResolvedValue(
      entity<TrafficSignType>({ id: 42, signCode: 'P.102', isDeleted: true }),
    );
    typeRepository.delete.mockResolvedValue({ affected: 1, raw: [] });

    const executedSql: string[] = [];
    const managerQuery = jest.fn(async (sql: string, params?: unknown[]) => {
      executedSql.push(sql);
      if (sql.includes('FROM pg_constraint')) {
        return [
          {
            constraint_name: 'fk_images_sign_type',
            child_table: 'sign_type_images',
            child_column: 'sign_type_id',
            parent_table: 'traffic_sign_types',
            parent_column: 'id',
          },
          {
            constraint_name: 'fk_candidates_predicted',
            child_table: 'unverified_sign_candidates',
            child_column: 'predicted_sign_type_id',
            parent_table: 'traffic_sign_types',
            parent_column: 'id',
          },
          {
            constraint_name: 'fk_reviews_candidate',
            child_table: 'candidate_reviews',
            child_column: 'candidate_id',
            parent_table: 'unverified_sign_candidates',
            parent_column: 'id',
          },
          {
            constraint_name: 'fk_flags_review',
            child_table: 'review_flags',
            child_column: 'review_id',
            parent_table: 'candidate_reviews',
            parent_column: 'id',
          },
          {
            constraint_name: 'fk_reports_merged',
            child_table: 'new_sign_type_reports',
            child_column: 'merged_into_sign_type_id',
            parent_table: 'traffic_sign_types',
            parent_column: 'id',
          },
          {
            constraint_name: 'fk_mod_actions_case',
            child_table: 'moderation_actions',
            child_column: 'case_id',
            parent_table: 'moderation_cases',
            parent_column: 'id',
          },
        ];
      }
      if (sql.startsWith('SELECT DISTINCT "id" FROM "unverified_sign_candidates"')) {
        expect(params).toEqual([42]);
        return [{ id: 'cand-1' }];
      }
      if (sql.startsWith('SELECT DISTINCT "id" FROM "candidate_reviews"')) {
        expect(params).toEqual(['cand-1']);
        return [{ id: 'rev-1' }];
      }
      if (sql.startsWith('SELECT DISTINCT "id" FROM "new_sign_type_reports"')) {
        expect(params).toEqual([42]);
        return [{ id: 'report-1' }];
      }
      if (sql.startsWith('SELECT DISTINCT "id" FROM "moderation_cases"')) {
        if (params?.[0] === 'report-1') return [{ id: 'case-1' }];
        return [];
      }
      return [];
    });
    const manager = {
      getRepository: jest.fn(() => typeRepository),
      query: managerQuery,
    } as unknown as EntityManager;
    (dataSource.transaction as jest.Mock).mockImplementation(
      (callback: (transactionManager: EntityManager) => unknown) => callback(manager),
    );

    const res = await service.hardDeleteSignType(42);

    expect(res).toEqual({ deleted: true, hardDeleted: true, id: 42, signCode: 'P.102' });
    expect(typeRepository.findOne).toHaveBeenCalledWith({ where: { id: 42 } });
    // Never leaves orphaned rows by setting nullable FKs to NULL
    expect(executedSql.some((s) => s.startsWith('UPDATE '))).toBe(false);
    expect(managerQuery).toHaveBeenCalledWith(
      'DELETE FROM "sign_type_images" WHERE "sign_type_id" IN ($1)',
      [42],
    );
    expect(managerQuery).toHaveBeenCalledWith(
      'DELETE FROM "review_flags" WHERE "review_id" IN ($1)',
      ['rev-1'],
    );
    expect(managerQuery).toHaveBeenCalledWith(
      'DELETE FROM "candidate_reviews" WHERE "candidate_id" IN ($1)',
      ['cand-1'],
    );
    expect(managerQuery).toHaveBeenCalledWith(
      'DELETE FROM "unverified_sign_candidates" WHERE "predicted_sign_type_id" IN ($1)',
      [42],
    );
    // Polymorphic moderation cases + their FK actions + notifications are deleted before the report
    expect(managerQuery).toHaveBeenCalledWith(
      'DELETE FROM "moderation_actions" WHERE "case_id" IN ($1)',
      ['case-1'],
    );
    expect(managerQuery).toHaveBeenCalledWith(
      'DELETE FROM "notifications" WHERE "related_entity_id" IN ($1)',
      ['case-1'],
    );
    expect(managerQuery).toHaveBeenCalledWith(
      'DELETE FROM "moderation_cases" WHERE "target_entity_id" IN ($1)',
      ['report-1'],
    );
    expect(managerQuery).toHaveBeenCalledWith(
      'DELETE FROM "new_sign_type_reports" WHERE "merged_into_sign_type_id" IN ($1)',
      [42],
    );
    // Grandchildren must be deleted before children, and children before parent
    const deleteFlagsIdx = executedSql.findIndex((s) => s.startsWith('DELETE FROM "review_flags"'));
    const deleteReviewsIdx = executedSql.findIndex((s) =>
      s.startsWith('DELETE FROM "candidate_reviews"'),
    );
    const deleteCandidatesIdx = executedSql.findIndex((s) =>
      s.startsWith('DELETE FROM "unverified_sign_candidates"'),
    );
    const deleteActionsIdx = executedSql.findIndex((s) =>
      s.startsWith('DELETE FROM "moderation_actions"'),
    );
    const deleteCasesIdx = executedSql.findIndex((s) =>
      s.startsWith('DELETE FROM "moderation_cases"'),
    );
    const deleteReportsIdx = executedSql.findIndex((s) =>
      s.startsWith('DELETE FROM "new_sign_type_reports"'),
    );
    expect(deleteFlagsIdx).toBeGreaterThan(-1);
    expect(deleteFlagsIdx).toBeLessThan(deleteReviewsIdx);
    expect(deleteReviewsIdx).toBeLessThan(deleteCandidatesIdx);
    expect(deleteActionsIdx).toBeGreaterThan(-1);
    expect(deleteActionsIdx).toBeLessThan(deleteCasesIdx);
    expect(deleteCasesIdx).toBeLessThan(deleteReportsIdx);
    expect(typeRepository.delete).toHaveBeenCalledWith(42);
  });

  it('rejects hard-deleting an unknown or invalid sign type ID', async () => {
    const typeRepository = repository<TrafficSignType>();
    typeRepository.findOne.mockResolvedValue(null);
    const manager = {
      getRepository: jest.fn(() => typeRepository),
      query: jest.fn(),
    } as unknown as EntityManager;
    (dataSource.transaction as jest.Mock).mockImplementation(
      (callback: (transactionManager: EntityManager) => unknown) => callback(manager),
    );

    await expect(service.hardDeleteSignType(0)).rejects.toThrow('TrafficSignType #0 not found');
    await expect(service.hardDeleteSignType(999)).rejects.toThrow('TrafficSignType #999 not found');
  });

  it('excludes deleted sign types from admin detail requests', async () => {
    signTypes.findOne.mockResolvedValue(null);

    await expect(service.getSignType(42, { roles: ['ADMIN'] })).rejects.toThrow('TrafficSignType #42 not found');
    expect(signTypes.findOne).toHaveBeenCalledWith({
      where: { id: 42, isDeleted: false },
      relations: ['category'],
    });
  });

  it('creates a sign type and its extra fields in one transaction', async () => {
    const category = entity<SignCategory>({ id: 2, code: 'REGULATORY' });
    const typeRepository = repository<TrafficSignType>();
    const categoryRepository = repository<SignCategory>();
    const promptRepository = repository<SignTypeAiPrompt>();
    const mappingRepository = repository<SignTypeOsmMapping>();
    const imageRepository = repository<SignTypeImage>();
    const manager = {
      getRepository: jest.fn((target) => {
        if (target === SignCategory) return categoryRepository;
        if (target === TrafficSignType) return typeRepository;
        if (target === SignTypeAiPrompt) return promptRepository;
        if (target === SignTypeOsmMapping) return mappingRepository;
        if (target === SignTypeImage) return imageRepository;
        throw new Error('Unexpected repository');
      }),
    } as unknown as EntityManager;

    categoryRepository.findOne.mockResolvedValue(category);
    typeRepository.findOne.mockResolvedValue(null);
    typeRepository.create.mockImplementation((value) => value as TrafficSignType);
    typeRepository.save.mockImplementation(async (value) => ({
      ...(value as TrafficSignType),
      id: 12,
    }));
    promptRepository.findOne.mockResolvedValue(null);
    promptRepository.create.mockImplementation((value) => value as SignTypeAiPrompt);
    promptRepository.find.mockResolvedValue([
      entity<SignTypeAiPrompt>({
        signTypeId: 12,
        promptText: 'stop prompt',
        version: 1,
        isActive: true,
      }),
    ]);
    mappingRepository.create.mockImplementation((value) => value as SignTypeOsmMapping);
    mappingRepository.find.mockResolvedValue([
      entity<SignTypeOsmMapping>({
        signTypeId: 12,
        osmKey: 'traffic_sign',
        osmValue: 'stop',
      }),
    ]);
    imageRepository.create.mockImplementation((value) => value as SignTypeImage);
    imageRepository.find.mockResolvedValue([
      entity<SignTypeImage>({
        signTypeId: 12,
        imageUrl: 'catalog/stop.png',
        imageType: 'REPRESENTATIVE',
        isPrimary: true,
      }),
    ]);
    (dataSource.transaction as jest.Mock).mockImplementation(
      (callback: (transactionManager: EntityManager) => unknown) => callback(manager),
    );

    const created = await service.createSignType({
      categoryId: 2,
      signCode: ' p. 101A ',
      nameVi: ' Dung lai ',
      nameEn: ' Stop ',
      aiLabelPrompt: ' stop prompt ',
      osmMapping: 'traffic_sign=stop',
      representativeImageKey: 'catalog/stop.png',
    });

    expect(typeRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({ signCode: 'P.101a', nameVi: 'Dung lai', nameEn: 'Stop' }),
    );
    expect(promptRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({ promptText: 'stop prompt', version: 1, isActive: true }),
    );
    expect(mappingRepository.save).toHaveBeenCalledWith([
      expect.objectContaining({ osmKey: 'traffic_sign', osmValue: 'stop' }),
    ]);
    expect(imageRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({ imageUrl: 'catalog/stop.png', isPrimary: true }),
    );
    expect(created).toEqual(
      expect.objectContaining({
        id: 12,
        aiLabelPrompt: 'stop prompt',
        osmMapping: 'traffic_sign=stop',
        representativeImageKey: 'catalog/stop.png',
      }),
    );
  });

  it('creates a sign type with a canonical catalog sign code prefix', async () => {
    const typeRepository = repository<TrafficSignType>();
    const categoryRepository = repository<SignCategory>();
    const promptRepository = repository<SignTypeAiPrompt>();
    const mappingRepository = repository<SignTypeOsmMapping>();
    const imageRepository = repository<SignTypeImage>();
    const manager = {
      getRepository: jest.fn((target) => {
        if (target === SignCategory) return categoryRepository;
        if (target === TrafficSignType) return typeRepository;
        if (target === SignTypeAiPrompt) return promptRepository;
        if (target === SignTypeOsmMapping) return mappingRepository;
        if (target === SignTypeImage) return imageRepository;
        return repository<any>();
      }),
    } as unknown as EntityManager;
    categoryRepository.findOne.mockResolvedValue(entity<SignCategory>({ id: 2 }));
    typeRepository.findOne.mockResolvedValue(null);
    typeRepository.create.mockImplementation((value) => value as TrafficSignType);
    typeRepository.save.mockImplementation(async (value) => ({
      ...(value as TrafficSignType),
      id: 99,
    }));
    typeRepository.find.mockResolvedValue([]);
    promptRepository.find.mockResolvedValue([]);
    mappingRepository.find.mockResolvedValue([]);
    imageRepository.find.mockResolvedValue([]);
    (dataSource.transaction as jest.Mock).mockImplementation(
      (callback: (transactionManager: EntityManager) => unknown) => callback(manager),
    );

    const created = await service.createSignType({
      categoryId: 2,
      signCode: ' p. 110 ',
      nameVi: 'Biển test T.xxx',
      nameEn: 'Test Sign T.xxx',
      representativeImageKey: 'catalog/test.png',
    });

    expect(typeRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({ signCode: 'P.110', nameVi: 'Biển test T.xxx' }),
    );
    expect(created).toEqual(expect.objectContaining({ id: 99 }));
  });

  it('rejects a sign code that is not abbreviation.number with an optional alphanumeric suffix', async () => {
    const typeRepository = repository<TrafficSignType>();
    const categoryRepository = repository<SignCategory>();
    const manager = {
      getRepository: jest.fn((target) => {
        if (target === SignCategory) return categoryRepository;
        if (target === TrafficSignType) return typeRepository;
        return repository<any>();
      }),
    } as unknown as EntityManager;
    categoryRepository.findOne.mockResolvedValue(entity<SignCategory>({ id: 2 }));
    typeRepository.create.mockImplementation((value) => value as TrafficSignType);
    typeRepository.save.mockImplementation(async (value) => ({
      ...(value as TrafficSignType),
      id: 12,
    }));
    typeRepository.find.mockResolvedValue([]);
    (dataSource.transaction as jest.Mock).mockImplementation(
      (callback: (transactionManager: EntityManager) => unknown) => callback(manager),
    );

    await expect(service.createSignType({
      categoryId: 2,
      signCode: 'P.127-40',
      nameVi: 'Tốc độ',
      nameEn: 'Speed',
      representativeImageKey: 'existing-image.png',
    })).rejects.toThrow('sign_code must match');
    expect(typeRepository.findOne).not.toHaveBeenCalled();
  });

  it('maps a database unique violation to a conflict during concurrent sign creation', async () => {
    const typeRepository = repository<TrafficSignType>();
    const categoryRepository = repository<SignCategory>();
    const manager = {
      getRepository: jest.fn((target) => {
        if (target === SignCategory) return categoryRepository;
        if (target === TrafficSignType) return typeRepository;
        return repository<any>();
      }),
    } as unknown as EntityManager;
    categoryRepository.findOne.mockResolvedValue(entity<SignCategory>({ id: 2 }));
    typeRepository.findOne.mockResolvedValue(null);
    typeRepository.create.mockImplementation((value) => value as TrafficSignType);
    typeRepository.save.mockRejectedValue(Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: 'UQ_traffic_sign_types_sign_code',
    }));
    (dataSource.transaction as jest.Mock).mockImplementation(
      (callback: (transactionManager: EntityManager) => unknown) => callback(manager),
    );

    await expect(service.createSignType({
      categoryId: 2,
      signCode: 'P.999',
      nameVi: 'Tốc độ',
      nameEn: 'Speed',
      representativeImageKey: 'existing-image.png',
    })).rejects.toThrow('sign_code "P.999" exists');
  });

  it('rejects malformed OSM mappings before replacing stored mappings', async () => {
    const typeRepository = repository<TrafficSignType>();
    const mappingRepository = repository<SignTypeOsmMapping>();
    const manager = {
      getRepository: jest.fn((target) => {
        if (target === TrafficSignType) return typeRepository;
        if (target === SignTypeOsmMapping) return mappingRepository;
        if (target === SignTypeAiPrompt) return repository<SignTypeAiPrompt>();
        if (target === SignTypeImage) return repository<SignTypeImage>();
        if (target === SignCategory) return repository<SignCategory>();
        throw new Error('Unexpected repository');
      }),
    } as unknown as EntityManager;
    const type = trafficSignType();
    typeRepository.findOne.mockResolvedValue(type);
    typeRepository.save.mockResolvedValue(type);
    (dataSource.transaction as jest.Mock).mockImplementation(
      (callback: (transactionManager: EntityManager) => unknown) => callback(manager),
    );

    await expect(service.updateSignType(type.id, { osmMapping: 'invalid' })).rejects.toThrow(
      'OSM mapping must use key=value entries separated by semicolons',
    );
    expect(mappingRepository.delete).not.toHaveBeenCalled();
  });

  it('rejects creation when representative image is missing or empty', async () => {
    await expect(
      service.createSignType({
        categoryId: 2,
        signCode: 'P.102',
        nameVi: 'Cam vao',
        nameEn: 'No Entry',
        representativeImageKey: '   ',
      }),
    ).rejects.toThrow('Representative image is required for traffic sign types');

    await expect(
      service.createSignType({
        categoryId: 2,
        signCode: 'P.102',
        nameVi: 'Cam vao',
        nameEn: 'No Entry',
        representativeImageKey: undefined as any,
      }),
    ).rejects.toThrow('Representative image is required for traffic sign types');
  });

  it('rejects updating representative image to empty or whitespace', async () => {
    await expect(
      service.updateSignType(12, {
        representativeImageKey: '   ',
      }),
    ).rejects.toThrow('Representative image cannot be null or empty');
  });

  it('allows updating representative image to a valid non-empty URL', async () => {
    const typeRepository = repository<TrafficSignType>();
    const imageRepository = repository<SignTypeImage>();
    const promptRepository = repository<SignTypeAiPrompt>();
    const mappingRepository = repository<SignTypeOsmMapping>();
    const manager = {
      getRepository: jest.fn((target) => {
        if (target === TrafficSignType) return typeRepository;
        if (target === SignTypeImage) return imageRepository;
        if (target === SignCategory) return repository<SignCategory>();
        if (target === SignTypeAiPrompt) return promptRepository;
        if (target === SignTypeOsmMapping) return mappingRepository;
        throw new Error('Unexpected repository');
      }),
    } as unknown as EntityManager;
    const type = trafficSignType();
    typeRepository.findOne.mockResolvedValue(type);
    typeRepository.save.mockResolvedValue(type);
    promptRepository.find.mockResolvedValue([]);
    mappingRepository.find.mockResolvedValue([]);
    imageRepository.create.mockImplementation((value) => value as SignTypeImage);
    imageRepository.find.mockResolvedValue([
      entity<SignTypeImage>({
        signTypeId: type.id,
        imageUrl: 'https://s3.signmap.site/stm-sign-crops/representative/new.png',
        imageType: 'REPRESENTATIVE',
        isPrimary: true,
      }),
    ]);
    (dataSource.transaction as jest.Mock).mockImplementation(
      (callback: (transactionManager: EntityManager) => unknown) => callback(manager),
    );

    const updated = await service.updateSignType(type.id, {
      representativeImageKey: 'https://s3.signmap.site/stm-sign-crops/representative/new.png',
    });

    expect(imageRepository.update).toHaveBeenCalledWith(
      { signTypeId: type.id, imageType: 'REPRESENTATIVE', isPrimary: true },
      { isPrimary: false },
    );
    expect(imageRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        signTypeId: type.id,
        imageUrl: 'https://s3.signmap.site/stm-sign-crops/representative/new.png',
        imageType: 'REPRESENTATIVE',
        isPrimary: true,
      }),
    );
    expect(updated.representativeImageKey).toBe(
      'https://s3.signmap.site/stm-sign-crops/representative/new.png',
    );
  });

  function trafficSignType(): TrafficSignType {
    return entity<TrafficSignType>({
      id: 12,
      categoryId: 2,
      signCode: 'P.101',
      nameVi: 'Dung lai',
      nameEn: 'Stop',
      description: null,
      labelingGuidelines: null,
      shape: 'OCTAGON',
      colorScheme: 'RED_WHITE',
      isActive: true,
      createdAt: new Date('2026-09-01T00:00:00Z'),
      updatedAt: new Date('2026-09-01T00:00:00Z'),
      category: entity<SignCategory>({ id: 2, code: 'REGULATORY' }),
    });
  }

  function queryBuilder(
    content: TrafficSignType[],
    total: number,
  ): jest.Mocked<SelectQueryBuilder<TrafficSignType>> {
    const query = {
      leftJoinAndSelect: jest.fn(),
      where: jest.fn(),
      orderBy: jest.fn(),
      addOrderBy: jest.fn(),
      skip: jest.fn(),
      take: jest.fn(),
      andWhere: jest.fn(),
      getManyAndCount: jest.fn().mockResolvedValue([content, total]),
    };
    for (const method of [
      'leftJoinAndSelect',
      'where',
      'orderBy',
      'addOrderBy',
      'skip',
      'take',
      'andWhere',
    ] as const) {
      query[method].mockReturnValue(query);
    }
    return query as unknown as jest.Mocked<SelectQueryBuilder<TrafficSignType>>;
  }

  describe('Support Shots & Active Learning', () => {
    it('listSupportShots throws NotFoundException if signType not found', async () => {
      signTypes.findOne.mockResolvedValueOnce(null);
      await expect(service.listSupportShots(999)).rejects.toThrow();
    });

    it('listSupportShots returns ordered shots list', async () => {
      signTypes.findOne.mockResolvedValueOnce(entity<TrafficSignType>({ id: 1, signCode: 'P.101', nameVi: 'Cam' }));
      images.find.mockResolvedValueOnce([
        entity<SignTypeImage>({
          id: 'img-1',
          imageUrl: 's3/img1.jpg',
          imageType: 'REAL_PHOTO',
          role: 'MEDOID',
          isPrimary: true,
          isPinned: true,
          sharpness: 95.0,
          uploadedAt: new Date(),
        }),
      ]);

      const res = await service.listSupportShots(1);
      expect(res.signTypeId).toBe(1);
      expect(res.totalShots).toBe(1);
      expect(res.shots[0].id).toBe('img-1');
      expect(res.shots[0].isPinned).toBe(true);
    });

    it('addSupportShot unsets previous primary if isPrimary is true', async () => {
      signTypes.findOne.mockResolvedValueOnce(entity<TrafficSignType>({ id: 1 }));
      images.create.mockReturnValue(entity<SignTypeImage>({ id: 'img-2', imageUrl: 's3/img2.jpg', isPrimary: true }));
      images.save.mockResolvedValue(entity<SignTypeImage>({ id: 'img-2', imageUrl: 's3/img2.jpg', isPrimary: true }));

      const res = await service.addSupportShot(1, { imageUrl: 's3/img2.jpg', isPrimary: true });
      expect(images.update).toHaveBeenCalledWith(
        { signTypeId: 1, imageType: 'REAL_PHOTO', isPrimary: true },
        { isPrimary: false },
      );
      expect(res.id).toBe('img-2');
    });

    it('deleteSupportShot checks existence and removes shot', async () => {
      signTypes.existsBy.mockResolvedValue(true);
      images.findOne.mockResolvedValueOnce(null);
      await expect(service.deleteSupportShot(1, 'img-missing')).rejects.toThrow();

      const shot = entity<SignTypeImage>({ id: 'img-1', signTypeId: 1 });
      images.findOne.mockResolvedValueOnce(shot);
      images.remove.mockResolvedValueOnce(shot);

      const res = await service.deleteSupportShot(1, 'img-1');
      expect(res).toEqual({ deleted: true, imageId: 'img-1', signTypeId: 1 });
      expect(images.remove).toHaveBeenCalledWith(shot);
    });

    it('setSupportShotPinned updates pin status', async () => {
      signTypes.existsBy.mockResolvedValue(true);
      images.findOne.mockResolvedValueOnce(null);
      await expect(service.setSupportShotPinned(1, 'img-missing', true)).rejects.toThrow();

      const shot = entity<SignTypeImage>({ id: 'img-1', signTypeId: 1, isPinned: false });
      images.findOne.mockResolvedValueOnce(shot);
      images.save.mockImplementation(async (s: any) => s);

      const res = await service.setSupportShotPinned(1, 'img-1', true);
      expect(res).toEqual({ updated: true, imageId: 'img-1', isPinned: true });
    });

    it('triggerPrototypeRebuild throws if catalogSyncService is missing', async () => {
      await expect(service.triggerPrototypeRebuild()).rejects.toThrow();
    });

    it('listAllInternalSupportShots returns catalog metadata and active CLIP prompts', async () => {
      const uploadedAt = new Date('2026-12-01T10:00:00.000Z');
      const qb = {
        innerJoin: jest.fn(),
        select: jest.fn(),
        where: jest.fn(),
        andWhere: jest.fn(),
        orderBy: jest.fn(),
        addOrderBy: jest.fn(),
        getRawMany: jest.fn().mockResolvedValue([
          {
            id: 'shot-1',
            signTypeId: '407',
            signCode: 'I.407b',
            nameEn: 'One way street',
            nameVi: 'Đường một chiều',
            slug: 'I.407B',
            imageUrl: 'catalog/support-shots/I.407b-1.jpg',
            imageType: 'REAL_PHOTO',
            role: 'ANCHOR',
            isPrimary: true,
            isPinned: true,
            sharpness: 88.5,
            uploadedAt,
          },
          {
            id: 'shot-2',
            signTypeId: '408',
            signCode: 'I.408a',
            nameEn: 'Parking lot',
            nameVi: 'Nơi đỗ xe',
            slug: 'I.408A',
            imageUrl: 'catalog/support-shots/I.408a-1.jpg',
            imageType: 'REAL_PHOTO',
            role: 'MEDOID',
            isPrimary: false,
            isPinned: false,
            sharpness: null,
            uploadedAt: null,
          },
        ]),
      };
      for (const m of ['innerJoin', 'select', 'where', 'andWhere', 'orderBy', 'addOrderBy'] as const) {
        (qb as any)[m].mockReturnValue(qb);
      }
      images.createQueryBuilder.mockReturnValue(qb as any);
      aiPrompts.find.mockResolvedValueOnce([
        entity<SignTypeAiPrompt>({
          id: '10',
          signTypeId: 407,
          promptText: 'a photo of a blue one way street traffic sign.',
          targetModel: 'CLIP',
          version: 2,
          isActive: true,
        }),
        entity<SignTypeAiPrompt>({
          id: '9',
          signTypeId: 407,
          promptText: 'older prompt',
          targetModel: 'CLIP',
          version: 1,
          isActive: true,
        }),
      ]);

      const res = await service.listAllInternalSupportShots();
      expect(res.total).toBe(2);
      expect(res.items).toEqual([
        {
          id: 'shot-1',
          signTypeId: 407,
          signCode: 'I.407b',
          nameEn: 'One way street',
          nameVi: 'Đường một chiều',
          slug: 'I.407B',
          prompt: 'a photo of a blue one way street traffic sign.',
          imageUrl: 'catalog/support-shots/I.407b-1.jpg',
          imageType: 'REAL_PHOTO',
          role: 'ANCHOR',
          isPrimary: true,
          isPinned: true,
          sharpness: 88.5,
          uploadedAt: '2026-12-01T10:00:00.000Z',
        },
        {
          id: 'shot-2',
          signTypeId: 408,
          signCode: 'I.408a',
          nameEn: 'Parking lot',
          nameVi: 'Nơi đỗ xe',
          slug: 'I.408A',
          prompt: null,
          imageUrl: 'catalog/support-shots/I.408a-1.jpg',
          imageType: 'REAL_PHOTO',
          role: 'MEDOID',
          isPrimary: false,
          isPinned: false,
          sharpness: null,
          uploadedAt: null,
        },
      ]);
    });

    it('syncInternalSupportShots backfills missing shots without removing existing ones when replaceUnpinned is false', async () => {
      const txSignTypes = repository<TrafficSignType>();
      const txImages = repository<SignTypeImage>();
      txSignTypes.find.mockResolvedValue([
        entity<TrafficSignType>({ id: 60, signCode: 'I.401', isActive: true, isDeleted: false }),
      ]);
      txImages.find.mockResolvedValue([
        entity<SignTypeImage>({
          id: 'existing-1',
          signTypeId: 60,
          imageUrl: 'https://s3.signmap.site/stm-catalog-images/support_shots/I.401/sample_01.jpg',
          imageType: 'REAL_PHOTO',
          role: 'ANCHOR',
          isPinned: false,
        }),
      ]);
      txImages.create.mockImplementation((v: any) => v as SignTypeImage);
      txImages.save.mockImplementation(async (v: any) => v);

      (dataSource.transaction as jest.Mock).mockImplementation(async (cb: any) => {
        const manager = {
          getRepository: (target: unknown) => {
            if (target === TrafficSignType) return txSignTypes;
            if (target === SignTypeImage) return txImages;
            throw new Error('Unexpected repo');
          },
        } as unknown as EntityManager;
        return cb(manager);
      });

      const res = await service.syncInternalSupportShots({
        versionId: 42,
        versionTag: 'classifier-v2.2',
        replaceUnpinned: false,
        classes: [
          {
            signCode: 'i.401',
            shots: [
              {
                imageUrl: 'https://s3.signmap.site/stm-catalog-images/support_shots/I.401/sample_01.jpg/',
                role: 'ANCHOR',
              },
              {
                imageUrl: 'https://s3.signmap.site/stm-catalog-images/support_shots/I.401/sample_02.jpg',
                role: 'MEDOID',
              },
            ],
          },
          {
            signCode: 'I.428',
            shots: [
              {
                imageUrl: 'https://s3.signmap.site/stm-catalog-images/support_shots/I.428/sample_01.jpg',
                role: 'ANCHOR',
              },
            ],
          },
        ],
      });

      expect(res).toEqual({
        versionId: 42,
        versionTag: 'classifier-v2.2',
        replaceUnpinned: false,
        syncedClasses: 1,
        insertedCount: 1,
        updatedCount: 0,
        deletedUnpinnedCount: 0,
        preservedPinnedCount: 0,
        skippedCodes: ['I.428'],
      });
      expect(txImages.remove).not.toHaveBeenCalled();
      expect(txImages.save).toHaveBeenCalledWith([
        expect.objectContaining({
          signTypeId: 60,
          imageUrl: 'https://s3.signmap.site/stm-catalog-images/support_shots/I.401/sample_02.jpg',
          imageType: 'REAL_PHOTO',
          role: 'MEDOID',
          isPinned: false,
        }),
      ]);
    });

    it('syncInternalSupportShots preserves pinned shots and replaces stale unpinned shots when replaceUnpinned is true', async () => {
      const txSignTypes = repository<TrafficSignType>();
      const txImages = repository<SignTypeImage>();
      txSignTypes.find.mockResolvedValue([
        entity<TrafficSignType>({ id: 3, signCode: 'P.102', isActive: true, isDeleted: false }),
      ]);
      const pinnedShot = entity<SignTypeImage>({
        id: 'pin-1',
        signTypeId: 3,
        imageUrl: 'https://s3.signmap.site/stm-sign-crops/catalog/support-shots/P.102-pinned.jpg',
        imageType: 'REAL_PHOTO',
        role: 'ANCHOR',
        isPinned: true,
      });
      const keepShot = entity<SignTypeImage>({
        id: 'keep-1',
        signTypeId: 3,
        imageUrl: 'https://s3.signmap.site/stm-catalog-images/support_shots/P.102/sample_01.jpg',
        imageType: 'REAL_PHOTO',
        role: 'MEDOID',
        isPinned: false,
        sharpness: null,
      });
      const staleShot = entity<SignTypeImage>({
        id: 'stale-1',
        signTypeId: 3,
        imageUrl: 'https://s3.signmap.site/stm-catalog-images/support_shots/P.102/old.jpg',
        imageType: 'REAL_PHOTO',
        role: 'MEDOID',
        isPinned: false,
      });
      txImages.find.mockResolvedValue([pinnedShot, keepShot, staleShot]);
      txImages.create.mockImplementation((v: any) => v as SignTypeImage);
      txImages.save.mockImplementation(async (v: any) => v);
      txImages.remove.mockResolvedValue([staleShot] as any);

      (dataSource.transaction as jest.Mock).mockImplementation(async (cb: any) => {
        const manager = {
          getRepository: (target: unknown) => {
            if (target === TrafficSignType) return txSignTypes;
            if (target === SignTypeImage) return txImages;
            throw new Error('Unexpected repo');
          },
        } as unknown as EntityManager;
        return cb(manager);
      });

      const res = await service.syncInternalSupportShots({
        versionId: 43,
        versionTag: 'classifier-v2.3',
        classes: [
          {
            signCode: 'P.102',
            shots: [
              {
                imageUrl: 'https://s3.signmap.site/stm-sign-crops/catalog/support-shots/P.102-pinned.jpg',
                role: 'MEDOID',
              },
              {
                imageUrl: 'https://s3.signmap.site/stm-catalog-images/support_shots/P.102/sample_01.jpg',
                role: 'ANCHOR',
                sharpness: 91.5,
              },
              {
                imageUrl: 'https://s3.signmap.site/stm-sign-crops/candidates/new-cand.jpg',
                role: 'MEDOID',
              },
            ],
          },
        ],
      });

      expect(res).toEqual({
        versionId: 43,
        versionTag: 'classifier-v2.3',
        replaceUnpinned: true,
        syncedClasses: 1,
        insertedCount: 1,
        updatedCount: 1,
        deletedUnpinnedCount: 1,
        preservedPinnedCount: 1,
        skippedCodes: [],
      });
      expect(pinnedShot.role).toBe('ANCHOR');
      expect(txImages.remove).toHaveBeenCalledWith([staleShot]);
      expect(txImages.save).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'keep-1', role: 'ANCHOR', sharpness: 91.5 }),
        expect.objectContaining({
          signTypeId: 3,
          imageUrl: 'https://s3.signmap.site/stm-sign-crops/candidates/new-cand.jpg',
          role: 'MEDOID',
        }),
      ]);
    });
  });

  describe('Representative image upload', () => {
    it('rejects an unsupported MIME type before touching storage', async () => {
      const storage = {
        putObject: jest.fn(),
        removeObject: jest.fn(),
      } as any;
      const uploadService = new CatalogService(
        categories,
        signTypes,
        parameters,
        aiPrompts,
        osmMappings,
        images,
        dataSource,
        undefined,
        storage,
      );
      signTypes.existsBy.mockResolvedValue(true);

      await expect(uploadService.uploadRepresentativeImage(12, {
        buffer: Buffer.from('not-an-image'),
        size: 12,
        mimetype: 'application/pdf',
      } as Express.Multer.File)).rejects.toThrow('must be JPEG');
      expect(storage.putObject).not.toHaveBeenCalled();
    });

    it('removes only the newly uploaded object when database persistence fails', async () => {
      const storage = {
        putObject: jest.fn().mockResolvedValue(undefined),
        removeObject: jest.fn().mockResolvedValue(undefined),
        getPublicUrl: jest.fn().mockReturnValue('https://s3.test/new.jpg'),
      } as any;
      const uploadDataSource = { transaction: jest.fn().mockRejectedValue(new Error('db down')) } as any;
      const uploadService = new CatalogService(
        categories,
        signTypes,
        parameters,
        aiPrompts,
        osmMappings,
        images,
        uploadDataSource,
        undefined,
        storage,
      );
      signTypes.existsBy.mockResolvedValue(true);
      const file = {
        buffer: Buffer.from([0xff, 0xd8, 0xff, 0x00]),
        size: 4,
        mimetype: 'image/jpeg',
      } as Express.Multer.File;

      await expect(uploadService.uploadRepresentativeImage(12, file)).rejects.toThrow('db down');
      expect(storage.putObject).toHaveBeenCalledTimes(1);
      expect(storage.removeObject).toHaveBeenCalledTimes(1);
      expect(storage.removeObject.mock.calls[0][0].bucket).toBe('stm-sign-crops');
    });

    it('accepts and stores an SVG representative image via direct upload', async () => {
      const storage = {
        putObject: jest.fn().mockResolvedValue(undefined),
        getPublicUrl: jest.fn().mockImplementation((bucket: string, key: string) => `https://s3.test/${bucket}/${key}`),
      } as any;
      const uploadService = new CatalogService(
        categories,
        signTypes,
        parameters,
        aiPrompts,
        osmMappings,
        images,
        dataSource,
        undefined,
        storage,
      );
      const svgBuffer = Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30"/></svg>',
        'utf8',
      );
      const url = await uploadService.uploadRepresentativeImage(
        {
          buffer: svgBuffer,
          size: svgBuffer.length,
          mimetype: 'image/svg+xml; charset=utf-8',
          originalname: 'P.102.svg',
        } as Express.Multer.File,
        'P.102',
      );

      expect(storage.putObject).toHaveBeenCalledWith(
        'stm-sign-crops',
        expect.stringMatching(/^catalog\/representative\/P\.102-.*-P\.102\.svg$/),
        svgBuffer,
        'image/svg+xml',
      );
      expect(url).toMatch(/^https:\/\/s3\.test\/stm-sign-crops\/catalog\/representative\/P\.102-.*\.svg$/);
    });

    it('accepts an SVG when replacing representative image for an existing sign type', async () => {
      const storage = {
        putObject: jest.fn().mockResolvedValue(undefined),
        removeObject: jest.fn().mockResolvedValue(undefined),
        getPublicUrl: jest.fn().mockImplementation((bucket: string, key: string) => `https://s3.test/${bucket}/${key}`),
      } as any;
      const txImages = {
        update: jest.fn().mockResolvedValue(undefined),
        create: jest.fn().mockImplementation((x) => x),
        save: jest.fn().mockResolvedValue(undefined),
      };
      const uploadDataSource = {
        transaction: jest.fn().mockImplementation(async (cb: any) =>
          cb({ getRepository: () => txImages }),
        ),
      } as any;
      const uploadService = new CatalogService(
        categories,
        signTypes,
        parameters,
        aiPrompts,
        osmMappings,
        images,
        uploadDataSource,
        undefined,
        storage,
      );
      signTypes.existsBy.mockResolvedValue(true);
      const getSignTypeSpy = jest.spyOn(uploadService, 'getSignType').mockResolvedValue({
        id: 12,
        representativeImageKey: 'https://s3.test/stm-sign-crops/catalog/representative/12/mock.svg',
      } as any);

      const svgBuffer = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>', 'utf8');
      const result = await uploadService.uploadRepresentativeImage(12, {
        buffer: svgBuffer,
        size: svgBuffer.length,
        mimetype: 'image/svg+xml',
        originalname: 'sign.svg',
      } as Express.Multer.File);

      expect(storage.putObject).toHaveBeenCalledWith(
        'stm-sign-crops',
        expect.stringMatching(/^catalog\/representative\/12\/.*\.svg$/),
        svgBuffer,
        'image/svg+xml',
      );
      expect(txImages.save).toHaveBeenCalledWith(
        expect.objectContaining({
          signTypeId: 12,
          imageUrl: expect.stringMatching(/\.svg$/),
          imageType: 'REPRESENTATIVE',
          isPrimary: true,
        }),
      );
      expect(getSignTypeSpy).toHaveBeenCalledWith(12);
      expect(result.representativeImageKey).toMatch(/\.svg$/);
    });

    it('rejects a spoofed image/svg+xml file with invalid SVG content', async () => {
      const storage = {
        putObject: jest.fn(),
        removeObject: jest.fn(),
      } as any;
      const uploadService = new CatalogService(
        categories,
        signTypes,
        parameters,
        aiPrompts,
        osmMappings,
        images,
        dataSource,
        undefined,
        storage,
      );

      await expect(
        uploadService.uploadRepresentativeImage({
          buffer: Buffer.from('not really an svg', 'utf8'),
          size: 17,
          mimetype: 'image/svg+xml',
          originalname: 'fake.svg',
        } as Express.Multer.File),
      ).rejects.toThrow('does not match any accepted image signature');
      expect(storage.putObject).not.toHaveBeenCalled();
    });
    it('listCategories excludes mock traffic sign categories', async () => {
      categories.find.mockResolvedValueOnce([
        entity<SignCategory>({ id: 2, code: 'WARNING', nameVi: 'Cảnh báo' }),
      ]);
      const result = await service.listCategories();
      expect(categories.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            code: expect.anything(),
          }),
        }),
      );
      expect(result).toHaveLength(1);
      expect(result[0].code).toBe('WARNING');
    });

    it('deleteCategory cleans up foreign key references before deleting', async () => {
      categories.findOne.mockResolvedValueOnce(entity<SignCategory>({ id: 99, code: 'OLD_CAT' }));
      signTypes.count.mockResolvedValueOnce(0);
      dataSource.query = jest.fn().mockResolvedValue([]);
      categories.delete.mockResolvedValueOnce({ raw: [], affected: 1 } as any);

      const result = await service.deleteCategory(99);
      expect(result).toEqual({ deleted: true, id: 99 });
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('new_sign_type_reports'),
        [99],
      );
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('freshness_rules'),
        [99],
      );
      expect(categories.delete).toHaveBeenCalledWith(99);
    });

    it('allows reusing a sign_code if the existing sign with that code is deactivated', async () => {
      // 1. Check code availability: no ACTIVE sign exists with 'P.102'
      signTypes.findOne.mockResolvedValueOnce(null);
      const avail = await service.checkSignCodeAvailability('P.102');
      expect(avail.available).toBe(true);

      // 2. Create sign type with duplicate code of inactive sign
      const categoryRepository = repository<SignCategory>();
      const typeRepository = repository<TrafficSignType>();
      const promptRepository = repository<SignTypeAiPrompt>();
      const mappingRepository = repository<SignTypeOsmMapping>();
      const imageRepository = repository<SignTypeImage>();
      const manager = {
        getRepository: jest.fn((target) => {
          if (target === SignCategory) return categoryRepository;
          if (target === TrafficSignType) return typeRepository;
          if (target === SignTypeAiPrompt) return promptRepository;
          if (target === SignTypeOsmMapping) return mappingRepository;
          if (target === SignTypeImage) return imageRepository;
          return repository<any>();
        }),
      } as unknown as EntityManager;

      categoryRepository.findOne.mockResolvedValue(entity<SignCategory>({ id: 2 }));
      typeRepository.findOne.mockResolvedValue(null);
      typeRepository.create.mockImplementation((value) => value as TrafficSignType);
      typeRepository.save.mockImplementation(async (value) => ({
        ...(value as TrafficSignType),
        id: 101,
      }));
      promptRepository.find.mockResolvedValue([]);
      mappingRepository.find.mockResolvedValue([]);
      imageRepository.find.mockResolvedValue([]);
      (dataSource.transaction as jest.Mock).mockImplementation(
        (callback: (transactionManager: EntityManager) => unknown) => callback(manager),
      );

      const created = await service.createSignType({
        categoryId: 2,
        signCode: 'P.102',
        nameVi: 'Cấm đi ngược chiều',
        nameEn: 'No entry',
        representativeImageKey: 'catalog/p102.png',
        isActive: true,
      });

      expect(created.id).toBe(101);
      expect(typeRepository.findOne).toHaveBeenCalledWith({
        where: { signCode: expect.anything(), isActive: true },
      });
    });

    it('rejects creating a sign type if another sign with the same code is ACTIVE', async () => {
      const categoryRepository = repository<SignCategory>();
      const typeRepository = repository<TrafficSignType>();
      const manager = {
        getRepository: jest.fn((target) => {
          if (target === SignCategory) return categoryRepository;
          if (target === TrafficSignType) return typeRepository;
          return repository<any>();
        }),
      } as unknown as EntityManager;

      categoryRepository.findOne.mockResolvedValue(entity<SignCategory>({ id: 2 }));
      typeRepository.findOne.mockResolvedValue(entity<TrafficSignType>({ id: 50, signCode: 'P.102', isActive: true }));
      (dataSource.transaction as jest.Mock).mockImplementation(
        (callback: (transactionManager: EntityManager) => unknown) => callback(manager),
      );

      await expect(
        service.createSignType({
          categoryId: 2,
          signCode: 'P.102',
          nameVi: 'Cấm đi ngược chiều',
          nameEn: 'No entry',
          representativeImageKey: 'catalog/p102.png',
          isActive: true,
        }),
      ).rejects.toThrow('sign_code "P.102" exists');
    });

    it('getSignType throws NotFoundException for non-staff when sign is deactivated', async () => {
      signTypes.findOne.mockResolvedValue(entity<TrafficSignType>({ id: 5, isActive: false }));

      await expect(service.getSignType(5, { roles: ['DRIVER'] })).rejects.toThrow(
        'TrafficSignType #5 not found',
      );
      await expect(service.getSignType(5, { roles: ['SURVEYOR'] })).rejects.toThrow(
        'TrafficSignType #5 not found',
      );
      await expect(service.getSignType(5, { roles: ['REVIEWER'] })).rejects.toThrow(
        'TrafficSignType #5 not found',
      );
    });

    it('getSignType allows ADMIN and STAFF to view deactivated sign', async () => {
      const inactiveSign = entity<TrafficSignType>({
        id: 5,
        isActive: false,
        signCode: 'P.102',
        nameVi: 'Cấm',
        nameEn: 'No',
      });
      signTypes.findOne.mockResolvedValue(inactiveSign);
      aiPrompts.find.mockResolvedValue([]);
      osmMappings.find.mockResolvedValue([]);
      images.find.mockResolvedValue([]);

      const adminView = await service.getSignType(5, { roles: ['ADMIN'] });
      expect(adminView.id).toBe(5);

      const staffView = await service.getSignType(5, { roles: ['STAFF'] });
      expect(staffView.id).toBe(5);
    });

    it('creates support shot from JSON imageUrl and unsets prior primary if isPrimary=true', async () => {
      signTypes.findOne.mockResolvedValue(entity<TrafficSignType>({ id: 10, signCode: 'P.102' }));
      images.update.mockResolvedValue({ affected: 1 } as any);
      images.create.mockImplementation((x: any) => x);
      images.save.mockImplementation(async (x: any) => ({ id: 'img-1', ...x }));

      const res = await service.addSupportShot(10, {
        imageUrl: 'https://s3.signmap.site/test.jpg',
        isPrimary: true,
        role: 'MEDOID',
      });

      expect(images.update).toHaveBeenCalledWith(
        { signTypeId: 10, imageType: 'REAL_PHOTO', isPrimary: true },
        { isPrimary: false },
      );
      expect(images.create).toHaveBeenCalledWith(
        expect.objectContaining({
          signTypeId: 10,
          imageUrl: 'https://s3.signmap.site/test.jpg',
          isPrimary: true,
          role: 'MEDOID',
        }),
      );
      expect(res).toMatchObject({ id: 'img-1', imageUrl: 'https://s3.signmap.site/test.jpg' });
    });

    it('uploads file to MinIO and creates support shot when file is provided', async () => {
      const storage = {
        putObject: jest.fn().mockResolvedValue(undefined),
        getPublicUrl: jest.fn().mockReturnValue('https://s3.signmap.site/stm-sign-crops/catalog/support-shots/test.jpg'),
      } as any;
      const uploadService = new CatalogService(
        categories,
        signTypes,
        parameters,
        aiPrompts,
        osmMappings,
        images,
        dataSource,
        undefined,
        storage,
      );

      signTypes.findOne.mockResolvedValue(entity<TrafficSignType>({ id: 10, signCode: 'P.102' }));
      images.create.mockImplementation((x: any) => x);
      images.save.mockImplementation(async (x: any) => ({ id: 'img-2', ...x }));

      const file = {
        buffer: Buffer.from([0xff, 0xd8, 0xff, 0x00]),
        size: 4,
        mimetype: 'image/jpeg',
        originalname: 'shot.jpg',
      } as Express.Multer.File;

      const res = await uploadService.addSupportShot(10, { role: 'ANCHOR' }, file);

      expect(storage.putObject).toHaveBeenCalledWith(
        'stm-sign-crops',
        expect.stringContaining('catalog/support-shots/P.102-'),
        file.buffer,
        file.mimetype,
      );
      expect(images.create).toHaveBeenCalledWith(
        expect.objectContaining({
          signTypeId: 10,
          imageUrl: 'https://s3.signmap.site/stm-sign-crops/catalog/support-shots/test.jpg',
          role: 'ANCHOR',
        }),
      );
      expect(res).toMatchObject({ id: 'img-2', imageUrl: 'https://s3.signmap.site/stm-sign-crops/catalog/support-shots/test.jpg' });
    });

    it('throws BadRequestException if neither file nor imageUrl is provided', async () => {
      signTypes.findOne.mockResolvedValue(entity<TrafficSignType>({ id: 10, signCode: 'P.102' }));

      await expect(service.addSupportShot(10, {})).rejects.toThrow(
        'Either an image file or an imageUrl must be provided',
      );
    });
  });

  function repository<T>(): jest.Mocked<Repository<T>> {
    return {
      find: jest.fn(),
      findOne: jest.fn(),
      existsBy: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      remove: jest.fn(),
      count: jest.fn(),
      createQueryBuilder: jest.fn(),
    } as unknown as jest.Mocked<Repository<T>>;
  }

  function entity<T>(value: Partial<T>): T {
    return value as T;
  }
});
