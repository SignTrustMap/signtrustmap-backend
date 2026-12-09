import { DataSource, EntityManager, ObjectLiteral, Repository } from 'typeorm';

export type MockRepository<T extends ObjectLiteral = any> = Partial<
  Record<keyof Repository<T>, jest.Mock>
>;

export interface MockQueryBuilder {
  select: jest.Mock;
  addSelect: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  orWhere: jest.Mock;
  orderBy: jest.Mock;
  addOrderBy: jest.Mock;
  groupBy: jest.Mock;
  having: jest.Mock;
  limit: jest.Mock;
  offset: jest.Mock;
  take: jest.Mock;
  skip: jest.Mock;
  insert: jest.Mock;
  into: jest.Mock;
  values: jest.Mock;
  orIgnore: jest.Mock;
  orUpdate: jest.Mock;
  onConflict: jest.Mock;
  update: jest.Mock;
  set: jest.Mock;
  delete: jest.Mock;
  from: jest.Mock;
  setLock: jest.Mock;
  setParameter: jest.Mock;
  setParameters: jest.Mock;
  leftJoin: jest.Mock;
  leftJoinAndSelect: jest.Mock;
  innerJoin: jest.Mock;
  innerJoinAndSelect: jest.Mock;
  getMany: jest.Mock;
  getOne: jest.Mock;
  getRawOne: jest.Mock;
  getRawMany: jest.Mock;
  getManyAndCount: jest.Mock;
  getCount: jest.Mock;
  execute: jest.Mock;
}

export const createMockQueryBuilder = (): MockQueryBuilder => ({
  select: jest.fn().mockReturnThis(),
  addSelect: jest.fn().mockReturnThis(),
  where: jest.fn().mockReturnThis(),
  andWhere: jest.fn().mockReturnThis(),
  orWhere: jest.fn().mockReturnThis(),
  orderBy: jest.fn().mockReturnThis(),
  addOrderBy: jest.fn().mockReturnThis(),
  groupBy: jest.fn().mockReturnThis(),
  having: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  offset: jest.fn().mockReturnThis(),
  take: jest.fn().mockReturnThis(),
  skip: jest.fn().mockReturnThis(),
  insert: jest.fn().mockReturnThis(),
  into: jest.fn().mockReturnThis(),
  values: jest.fn().mockReturnThis(),
  orIgnore: jest.fn().mockReturnThis(),
  orUpdate: jest.fn().mockReturnThis(),
  onConflict: jest.fn().mockReturnThis(),
  update: jest.fn().mockReturnThis(),
  set: jest.fn().mockReturnThis(),
  delete: jest.fn().mockReturnThis(),
  from: jest.fn().mockReturnThis(),
  setLock: jest.fn().mockReturnThis(),
  setParameter: jest.fn().mockReturnThis(),
  setParameters: jest.fn().mockReturnThis(),
  leftJoin: jest.fn().mockReturnThis(),
  leftJoinAndSelect: jest.fn().mockReturnThis(),
  innerJoin: jest.fn().mockReturnThis(),
  innerJoinAndSelect: jest.fn().mockReturnThis(),
  getMany: jest.fn().mockResolvedValue([]),
  getOne: jest.fn().mockResolvedValue(null),
  getRawOne: jest.fn().mockResolvedValue(null),
  getRawMany: jest.fn().mockResolvedValue([]),
  getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
  getCount: jest.fn().mockResolvedValue(0),
  execute: jest.fn().mockResolvedValue({ affected: 1, raw: [] }),
});

/**
 * Standard TypeORM Mock Repository Factory for Jest test suites.
 * Eliminates the need for services to write fallback `dataSource.query(...)` branches.
 */
export const createMockRepository = <T extends ObjectLiteral = any>(): MockRepository<T> => {
  const qb = createMockQueryBuilder();
  return {
    find: jest.fn().mockResolvedValue([]),
    findOne: jest.fn().mockResolvedValue(null),
    findBy: jest.fn().mockResolvedValue([]),
    findOneBy: jest.fn().mockResolvedValue(null),
    save: jest.fn().mockImplementation((entity) => Promise.resolve(entity)),
    create: jest.fn().mockImplementation((dto) => dto),
    update: jest.fn().mockResolvedValue({ affected: 1, raw: [] }),
    delete: jest.fn().mockResolvedValue({ affected: 1, raw: [] }),
    remove: jest.fn().mockImplementation((entity) => Promise.resolve(entity)),
    count: jest.fn().mockResolvedValue(0),
    exist: jest.fn().mockResolvedValue(false),
    upsert: jest.fn().mockResolvedValue({ raw: [], identifiers: [] }),
    createQueryBuilder: jest.fn().mockReturnValue(qb),
  };
};

export interface MockEntityManager {
  getRepository: jest.Mock;
  findOne: jest.Mock;
  find: jest.Mock;
  create: jest.Mock;
  save: jest.Mock;
  update: jest.Mock;
  delete: jest.Mock;
  createQueryBuilder: jest.Mock;
  query: jest.Mock;
}

export const createMockEntityManager = (
  repoMap: Map<unknown, MockRepository> = new Map(),
): MockEntityManager => {
  const defaultQb = createMockQueryBuilder();
  return {
    getRepository: jest.fn((entity: unknown) => {
      if (!repoMap.has(entity)) {
        repoMap.set(entity, createMockRepository());
      }
      return repoMap.get(entity);
    }),
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockImplementation((_entity: unknown, dto: unknown) => dto),
    save: jest.fn().mockImplementation((entity: unknown) => Promise.resolve(entity)),
    update: jest.fn().mockResolvedValue({ affected: 1, raw: [] }),
    delete: jest.fn().mockResolvedValue({ affected: 1, raw: [] }),
    createQueryBuilder: jest.fn().mockReturnValue(defaultQb),
    query: jest.fn().mockResolvedValue([]),
  };
};

export type MockDataSource = Partial<Record<Exclude<keyof DataSource, 'manager'>, jest.Mock>> & {
  manager: MockEntityManager;
};

export const createMockDataSource = (
  repoMap: Map<unknown, MockRepository> = new Map(),
): MockDataSource => {
  const manager = createMockEntityManager(repoMap);
  return {
    manager,
    getRepository: manager.getRepository,
    createQueryBuilder: manager.createQueryBuilder,
    query: jest.fn().mockResolvedValue([]),
    transaction: jest.fn().mockImplementation((fn: (em: EntityManager) => unknown) =>
      fn(manager as unknown as EntityManager),
    ),
  };
};
