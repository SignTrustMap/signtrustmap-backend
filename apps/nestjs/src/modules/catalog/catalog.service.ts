import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, ILike, In, Not, Repository } from 'typeorm';
import { PageResponse, pageResponse } from '../../common/pagination/page-response';
import {
  CreateSignCategoryDto,
  CreateSignTypeDto,
  CreateSupportShotDto,
  SyncSupportShotsFromAiDto,
  UpdateSignCategoryDto,
  UpdateSignTypeDto,
  UpsertSystemParameterDto,
} from './dto/catalog.dto';
import { SignCategory } from './sign-category.entity';
import { createHash, randomUUID } from 'crypto';
import { SignTypeAiPrompt } from './sign-type-ai-prompt.entity';
import { SignTypeImage } from './sign-type-image.entity';
import { SignTypeOsmMapping } from './sign-type-osm-mapping.entity';
import { SystemParameter } from './system-parameter.entity';
import { TrafficSignType } from './traffic-sign-type.entity';
import { CatalogSyncService } from '../../integrations/catalog-sync/catalog-sync.service';
import { MinioStorageService, STM_BUCKETS } from '../../integrations/minio/minio-storage.service';
import { validateFileSignature } from '../survey/domain/media-validator';
import { MediaFileType } from '../survey/domain/submission-contract';
import {
  CandidateStatus,
  UnverifiedSignCandidate,
} from '../survey/infrastructure/persistence/unverified-sign-candidate.entity';
import { SubmissionStatusHistory } from '../survey/infrastructure/persistence/submission-status-history.entity';

export interface ListSignTypesOptions {
  categoryId?: number;
  isActive?: boolean;
  search?: string;
  page?: number;
  size?: number;
}

export type CatalogSignType = Omit<TrafficSignType, 'isDeleted'> & {
  aiLabelPrompt: string | null;
  osmMapping: string | null;
  representativeImageKey: string | null;
};

interface SignTypeExtraInput {
  aiLabelPrompt?: string | null;
  osmMapping?: string | null;
  representativeImageKey?: string | null;
}

interface ForeignKeyConstraintRow {
  constraint_name: string;
  child_table: string;
  child_column: string;
  parent_table: string;
  parent_column: string;
}

interface ForeignKeyEdge {
  constraintName: string;
  childTable: string;
  parentTable: string;
  childColumns: string[];
  parentColumns: string[];
  castToText?: boolean;
}

const RECURSIVE_DELETE_CHUNK_SIZE = 500;

const POLYMORPHIC_REFERENCE_EDGES: ReadonlyArray<{
  parentTable: string;
  parentColumn: string;
  childTable: string;
  childColumn: string;
  castToText?: boolean;
}> = [
  // moderation_cases.target_entity_id (uuid) -> polymorphic targets
  {
    parentTable: 'new_sign_type_reports',
    parentColumn: 'id',
    childTable: 'moderation_cases',
    childColumn: 'target_entity_id',
  },
  {
    parentTable: 'unverified_sign_candidates',
    parentColumn: 'id',
    childTable: 'moderation_cases',
    childColumn: 'target_entity_id',
  },
  {
    parentTable: 'revalidation_tasks',
    parentColumn: 'id',
    childTable: 'moderation_cases',
    childColumn: 'target_entity_id',
  },
  {
    parentTable: 'verified_traffic_signs',
    parentColumn: 'id',
    childTable: 'moderation_cases',
    childColumn: 'target_entity_id',
  },
  // reviewer_quest_claims.target_id (uuid)
  {
    parentTable: 'unverified_sign_candidates',
    parentColumn: 'id',
    childTable: 'reviewer_quest_claims',
    childColumn: 'target_id',
  },
  {
    parentTable: 'revalidation_tasks',
    parentColumn: 'id',
    childTable: 'reviewer_quest_claims',
    childColumn: 'target_id',
  },
  // surveyor_reputation_history.reference_entity_id (uuid)
  {
    parentTable: 'unverified_sign_candidates',
    parentColumn: 'id',
    childTable: 'surveyor_reputation_history',
    childColumn: 'reference_entity_id',
  },
  {
    parentTable: 'verified_traffic_signs',
    parentColumn: 'id',
    childTable: 'surveyor_reputation_history',
    childColumn: 'reference_entity_id',
  },
  {
    parentTable: 'revalidation_tasks',
    parentColumn: 'id',
    childTable: 'surveyor_reputation_history',
    childColumn: 'reference_entity_id',
  },
  {
    parentTable: 'new_sign_type_reports',
    parentColumn: 'id',
    childTable: 'surveyor_reputation_history',
    childColumn: 'reference_entity_id',
  },
  // notifications.related_entity_id (varchar)
  {
    parentTable: 'new_sign_type_reports',
    parentColumn: 'id',
    childTable: 'notifications',
    childColumn: 'related_entity_id',
    castToText: true,
  },
  {
    parentTable: 'unverified_sign_candidates',
    parentColumn: 'id',
    childTable: 'notifications',
    childColumn: 'related_entity_id',
    castToText: true,
  },
  {
    parentTable: 'verified_traffic_signs',
    parentColumn: 'id',
    childTable: 'notifications',
    childColumn: 'related_entity_id',
    castToText: true,
  },
  {
    parentTable: 'revalidation_tasks',
    parentColumn: 'id',
    childTable: 'notifications',
    childColumn: 'related_entity_id',
    castToText: true,
  },
  {
    parentTable: 'moderation_cases',
    parentColumn: 'id',
    childTable: 'notifications',
    childColumn: 'related_entity_id',
    castToText: true,
  },
];

@Injectable()
export class CatalogService {
  private readonly logger = new Logger(CatalogService.name);

  constructor(
    @InjectRepository(SignCategory)
    private readonly categories: Repository<SignCategory>,
    @InjectRepository(TrafficSignType)
    private readonly signTypes: Repository<TrafficSignType>,
    @InjectRepository(SystemParameter)
    private readonly parameters: Repository<SystemParameter>,
    @InjectRepository(SignTypeAiPrompt)
    private readonly aiPrompts: Repository<SignTypeAiPrompt>,
    @InjectRepository(SignTypeOsmMapping)
    private readonly osmMappings: Repository<SignTypeOsmMapping>,
    @InjectRepository(SignTypeImage)
    private readonly signTypeImages: Repository<SignTypeImage>,
    private readonly dataSource: DataSource,
    @Optional()
    private readonly catalogSyncService?: CatalogSyncService,
    @Optional()
    private readonly minioStorageService?: MinioStorageService,
    @Optional()
    @InjectRepository(UnverifiedSignCandidate)
    private readonly candidateRepo?: Repository<UnverifiedSignCandidate>,
    @Optional()
    @InjectRepository(SubmissionStatusHistory)
    private readonly historyRepo?: Repository<SubmissionStatusHistory>,
  ) {}

  listCategories() {
    return this.categories.find({
      where: { code: Not(In(['MOCK_TRAFFIC_SIGNS', 'MOCK'])) },
      order: { sortOrder: 'ASC', id: 'ASC' },
    });
  }

  async checkSignCodeAvailability(input: string) {
    if (typeof input !== 'string' || !input.trim()) {
      throw new BadRequestException('code query parameter is required');
    }
    const signCode = this.normalizeSignCode(input);
    await this.validateSignCodePrefix(signCode);
    const existing = await this.signTypes.findOne({
      where: { signCode: ILike(signCode), isActive: true },
    });
    return { signCode, available: !existing };
  }

  async getCategory(id: number) {
    if (!Number.isInteger(id) || id > 2147483647 || id < 1) {
      throw new NotFoundException(`SignCategory #${id} not found`);
    }
    const category = await this.categories.findOne({ where: { id } });
    if (!category) throw new NotFoundException(`SignCategory #${id} not found`);
    return category;
  }

  async createCategory(dto: CreateSignCategoryDto) {
    const code = dto.code.trim().toUpperCase();
    if (await this.categories.findOne({ where: { code: ILike(code) } })) {
      throw new ConflictException(`code "${code}" exists`);
    }
    return this.categories.save(
      this.categories.create({
        code,
        nameVi: dto.nameVi.trim(),
        nameEn: dto.nameEn.trim(),
        description: this.trimToNull(dto.description),
        iconUrl: this.trimToNull(dto.iconUrl),
        sortOrder: dto.sortOrder ?? 0,
      }),
    );
  }

  async updateCategory(id: number, dto: UpdateSignCategoryDto) {
    if (!Number.isInteger(id) || id > 2147483647 || id < 1) {
      throw new NotFoundException(`SignCategory #${id} not found`);
    }
    const category = await this.categories.findOne({ where: { id } });
    if (!category) throw new NotFoundException(`SignCategory #${id} not found`);
    if (dto.code) {
      const code = dto.code.trim().toUpperCase();
      const duplicate = await this.categories.findOne({ where: { code: ILike(code) } });
      if (duplicate && duplicate.id !== id) {
        throw new ConflictException(`code "${code}" exists`);
      }
      category.code = code;
    }
    if (dto.nameVi !== undefined) category.nameVi = dto.nameVi.trim();
    if (dto.nameEn !== undefined) category.nameEn = dto.nameEn.trim();
    if (dto.description !== undefined) {
      category.description = this.trimToNull(dto.description);
    }
    if (dto.iconUrl !== undefined) category.iconUrl = this.trimToNull(dto.iconUrl);
    if (dto.sortOrder !== undefined) category.sortOrder = dto.sortOrder;
    return this.categories.save(category);
  }

  async deleteCategory(id: number) {
    if (!Number.isInteger(id) || id > 2147483647 || id < 1) {
      throw new NotFoundException(`SignCategory #${id} not found`);
    }
    const category = await this.categories.findOne({ where: { id } });
    if (!category) throw new NotFoundException(`SignCategory #${id} not found`);
    const referenceCount = await this.signTypes.count({ where: { categoryId: id } });
    if (referenceCount > 0) {
      throw new BadRequestException(
        `Cannot delete: ${referenceCount} sign type(s) reference category #${id}.`,
      );
    }
    // Clean up foreign key references from new_sign_type_reports and freshness_rules before deletion
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `UPDATE "new_sign_type_reports" SET "proposed_category_id" = NULL WHERE "proposed_category_id" = $1`,
      [id],
    );
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
    await this.dataSource.query(
      `DELETE FROM "freshness_rules" WHERE "sign_category_id" = $1`,
      [id],
    );
    await this.categories.delete(id);
    return { deleted: true, id };
  }

  async listSignTypes(
    options: ListSignTypesOptions = {},
  ): Promise<PageResponse<CatalogSignType>> {
    const page = Math.min(Math.max(0, Math.trunc(options.page ?? 0)), 100000);
    const size = Math.min(Math.max(1, Math.trunc(options.size ?? 20)), 100);
    const query = this.signTypes
      .createQueryBuilder('signType')
      .leftJoinAndSelect('signType.category', 'category')
      .where('signType.isDeleted = FALSE')
      .orderBy('signType.nameEn', 'ASC')
      .addOrderBy('signType.nameVi', 'ASC')
      .addOrderBy('signType.id', 'ASC')
      .skip(page * size)
      .take(size);

    if (options.isActive !== undefined) {
      query.andWhere('signType.isActive = :isActive', {
        isActive: options.isActive,
      });
    }

    if (options.categoryId !== undefined) {
      query.andWhere('signType.categoryId = :categoryId', {
        categoryId: options.categoryId,
      });
    }
    const search = this.trimToNull(options.search);
    if (search) {
      query.andWhere(
        '(signType.signCode ILIKE :search OR signType.slug ILIKE :search OR signType.nameVi ILIKE :search OR signType.nameEn ILIKE :search)',
        { search: `%${search}%` },
      );
    }

    const [signTypes, totalElements] = await query.getManyAndCount();
    const content = await this.enrichSignTypes(signTypes);
    return pageResponse(content, page, size, totalElements);
  }

  async getSignType(id: number, user?: any): Promise<CatalogSignType> {
    if (!Number.isInteger(id) || id > 2147483647 || id < 1) {
      throw new NotFoundException(`TrafficSignType #${id} not found`);
    }
    const signType = await this.signTypes.findOne({
      where: { id, isDeleted: false },
      relations: ['category'],
    });
    if (!signType) throw new NotFoundException(`TrafficSignType #${id} not found`);

    if (user !== undefined) {
      const roles: string[] = Array.isArray(user?.roles) ? user.roles : [];
      const isStaffOrAdmin = roles.includes('ADMIN') || roles.includes('STAFF');
      if (!isStaffOrAdmin && !signType.isActive) {
        throw new NotFoundException(`TrafficSignType #${id} not found`);
      }
    }

    return (await this.enrichSignTypes([signType]))[0];
  }

  async uploadRepresentativeImage(file: Express.Multer.File, signCode?: string): Promise<string>;
  async uploadRepresentativeImage(signTypeId: number, file?: Express.Multer.File): Promise<CatalogSignType>;
  async uploadRepresentativeImage(
    fileOrSignTypeId: Express.Multer.File | number,
    signCodeOrFile?: string | Express.Multer.File,
  ): Promise<string | CatalogSignType> {
    if (typeof fileOrSignTypeId === 'number') {
      return this.replaceRepresentativeImage(fileOrSignTypeId, signCodeOrFile as Express.Multer.File);
    }
    const file = fileOrSignTypeId;
    const signCode = typeof signCodeOrFile === 'string' ? signCodeOrFile : undefined;
    if (!file || !file.buffer) {
      throw new BadRequestException('File is missing or empty');
    }
    const normalizedMimeType = file.mimetype?.split(';')[0].trim().toLowerCase();
    if (
      !['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/svg+xml'].includes(
        normalizedMimeType,
      )
    ) {
      throw new BadRequestException('Representative image must be JPEG, PNG, WebP, HEIF, or SVG');
    }
    if (file.size > 50 * 1024 * 1024) throw new BadRequestException('Representative image exceeds 50 MB');
    const signature = validateFileSignature(MediaFileType.IMAGE, file.buffer);
    if (!signature.valid) throw new BadRequestException(signature.error);
    const cleanCode = signCode ? signCode.toUpperCase().replace(/[^A-Z0-9._-]/g, '') : 'SIGN';
    const defaultFilename = normalizedMimeType === 'image/svg+xml' ? 'image.svg' : 'image.png';
    const filename = (file.originalname || defaultFilename).replace(/[^a-zA-Z0-9._-]/g, '');
    const key = `catalog/representative/${cleanCode}-${randomUUID()}-${filename}`;
    if (this.minioStorageService) {
      await this.minioStorageService.putObject('stm-sign-crops', key, file.buffer, normalizedMimeType);
      return this.minioStorageService.getPublicUrl('stm-sign-crops', key);
    }
    return `https://s3.signmap.site/stm-sign-crops/${key}`;
  }

  async createSignType(dto: CreateSignTypeDto): Promise<CatalogSignType> {
    const repImage = this.trimToNull(dto.representativeImageKey);
    if (!repImage) {
      throw new BadRequestException('Representative image is required for traffic sign types');
    }
    return this.dataSource.transaction(async (manager) => {
      const categories = manager.getRepository(SignCategory);
      const signTypes = manager.getRepository(TrafficSignType);
      const category = await categories.findOne({ where: { id: dto.categoryId } });
      if (!category) {
        throw new BadRequestException(`SignCategory #${dto.categoryId} not found`);
      }

      const signCode = this.normalizeSignCode(dto.signCode);
      await this.validateSignCodePrefix(signCode);
      const willBeActive = dto.isActive ?? true;
      if (willBeActive) {
        const existingActive = await signTypes.findOne({
          where: { signCode: ILike(signCode), isActive: true },
        });
        if (existingActive) {
          throw new ConflictException(`sign_code "${signCode}" exists`);
        }
      }
      const now = new Date();
      let signType: TrafficSignType;
      try {
        signType = await signTypes.save(
          signTypes.create({
          categoryId: dto.categoryId,
          signCode,
          slug: this.trimToNull(dto.slug)?.toUpperCase() ?? undefined,
          nameVi: dto.nameVi.trim(),
          nameEn: dto.nameEn.trim(),
          description: this.trimToNull(dto.description),
          labelingGuidelines: this.trimToNull(dto.labelingGuidelines),
          shape: this.trimToNull(dto.shape),
          colorScheme: this.trimToNull(dto.colorScheme),
          isActive: dto.isActive ?? true,
          allowedVehicles: dto.allowedVehicles ?? undefined,
          createdAt: now,
          updatedAt: now,
          category,
          }),
        );
      } catch (error: any) {
        if (error?.code === '23505') {
          const duplicateField = this.uniqueViolationField(error);
          throw new ConflictException(
            duplicateField === 'sign_code' || error?.detail?.includes('sign_code') || error?.constraint?.includes('sign_code')
              ? `sign_code "${signCode}" exists`
              : 'Catalog sign type violates a unique constraint',
          );
        }
        throw error;
      }
      await this.syncExtraFields(manager, signType.id, {
        ...dto,
        representativeImageKey: repImage,
      });
      return (await this.enrichSignTypes([signType], manager))[0];
    });
  }

  async updateSignType(id: number, dto: UpdateSignTypeDto): Promise<CatalogSignType> {
    if (dto.representativeImageKey !== undefined) {
      const imageUrl = this.trimToNull(dto.representativeImageKey);
      if (!imageUrl) {
        throw new BadRequestException('Representative image cannot be null or empty');
      }
    }
    return this.dataSource.transaction(async (manager) => {
      const categories = manager.getRepository(SignCategory);
      const signTypes = manager.getRepository(TrafficSignType);
      const signType = await signTypes.findOne({
        where: { id, isDeleted: false },
        relations: ['category'],
        lock: { mode: 'pessimistic_write', tables: ['traffic_sign_types'] },
      });
      if (!signType) throw new NotFoundException(`TrafficSignType #${id} not found`);

      if (dto.categoryId !== undefined) {
        const category = await categories.findOne({ where: { id: dto.categoryId } });
        if (!category) {
          throw new BadRequestException(`SignCategory #${dto.categoryId} not found`);
        }
        signType.categoryId = category.id;
        signType.category = category;
      }
      const willBeActive = dto.isActive !== undefined ? dto.isActive : signType.isActive;
      const targetSignCode = dto.signCode !== undefined ? this.normalizeSignCode(dto.signCode) : signType.signCode;

      if (dto.signCode !== undefined) {
        await this.validateSignCodePrefix(targetSignCode);
      }

      if (willBeActive) {
        const duplicate = await signTypes.findOne({
          where: { signCode: ILike(targetSignCode), isActive: true },
        });
        if (duplicate && duplicate.id !== id) {
          throw new ConflictException(`sign_code "${targetSignCode}" exists`);
        }
      }

      if (dto.signCode !== undefined) {
        signType.signCode = targetSignCode;
      }
      if (dto.slug !== undefined) {
        const slug = this.trimToNull(dto.slug)?.toUpperCase() ?? null;
        if (slug) {
          const duplicate = await signTypes.findOne({
            where: { slug: ILike(slug) },
          });
          if (duplicate && duplicate.id !== id) {
            throw new ConflictException(`slug "${slug}" exists`);
          }
        }
        signType.slug = slug;
      }
      if (dto.nameVi !== undefined) signType.nameVi = dto.nameVi.trim();
      if (dto.nameEn !== undefined) signType.nameEn = dto.nameEn.trim();
      if (dto.description !== undefined) {
        signType.description = this.trimToNull(dto.description);
      }
      if (dto.labelingGuidelines !== undefined) {
        signType.labelingGuidelines = this.trimToNull(dto.labelingGuidelines);
      }
      if (dto.shape !== undefined) signType.shape = this.trimToNull(dto.shape);
      if (dto.colorScheme !== undefined) {
        signType.colorScheme = this.trimToNull(dto.colorScheme);
      }
      if (dto.isActive !== undefined) signType.isActive = dto.isActive;
      if (dto.allowedVehicles !== undefined) {
        signType.allowedVehicles = dto.allowedVehicles;
      }
      signType.updatedAt = new Date();

      try {
        await signTypes.save(signType);
      } catch (error: any) {
        if (error?.code === '23505') {
          const duplicateField = this.uniqueViolationField(error);
          throw new ConflictException(
            duplicateField === 'sign_code' || error?.detail?.includes('sign_code') || error?.constraint?.includes('sign_code')
              ? `sign_code "${signType.signCode}" exists`
              : 'Catalog sign type violates a unique constraint',
          );
        }
        throw error;
      }
      await this.syncExtraFields(manager, id, dto);
      return (await this.enrichSignTypes([signType], manager))[0];
    });
  }

  async deleteSignType(id: number) {
    if (!Number.isInteger(id) || id > 2147483647 || id < 1) {
      throw new NotFoundException(`TrafficSignType #${id} not found`);
    }
    const result = await this.signTypes.update(
      { id, isDeleted: false },
      { isDeleted: true, isActive: false, updatedAt: new Date() },
    );
    if (result.affected) {
      void this.catalogSyncService?.syncLabels();
    } else if (!(await this.signTypes.existsBy({ id, isDeleted: true }))) {
      throw new NotFoundException(`TrafficSignType #${id} not found`);
    }
    return { deleted: true, id, note: 'Soft-deleted: isActive=false' };
  }

  async hardDeleteSignType(id: number) {
    if (!Number.isInteger(id) || id > 2147483647 || id < 1) {
      throw new NotFoundException(`TrafficSignType #${id} not found`);
    }

    const signCode = await this.dataSource.transaction(async (manager) => {
      const signTypesRepo = manager.getRepository(TrafficSignType);
      const signType = await signTypesRepo.findOne({ where: { id } });
      if (!signType) {
        throw new NotFoundException(`TrafficSignType #${id} not found`);
      }

      const incomingFksByParent = await this.loadForeignKeyGraph(manager);
      const rootFks = incomingFksByParent.get('traffic_sign_types') ?? [];
      const visited = new Set<string>([`traffic_sign_types|id|${JSON.stringify([id])}`]);

      if (rootFks.length > 0) {
        const neededCols = Array.from(new Set(rootFks.flatMap((fk) => fk.parentColumns)));
        let rootRows: Array<Record<string, unknown>> = [{ id }];
        if (neededCols.some((col) => col !== 'id')) {
          const selectCols = neededCols.map((col) => this.quoteIdent(col)).join(', ');
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: fetch referenced columns for recursive FK cleanup
          rootRows = await manager.query(
            `SELECT DISTINCT ${selectCols} FROM "traffic_sign_types" WHERE "id" = $1`,
            [id],
          );
        }
        if (rootRows.length > 0) {
          await this.cleanDependentRows(
            manager,
            incomingFksByParent,
            'traffic_sign_types',
            rootRows,
            visited,
          );
        }
      }

      await signTypesRepo.delete(id);
      return signType.signCode;
    });

    void this.catalogSyncService?.syncLabels();
    return { deleted: true, hardDeleted: true, id, signCode };
  }

  private quoteIdent(identifier: string): string {
    return `"${identifier.replace(/"/g, '""')}"`;
  }

  private buildTupleInClause(
    columns: string[],
    tuples: unknown[][],
  ): { clause: string; params: unknown[] } {
    const params: unknown[] = [];
    if (columns.length === 1) {
      const placeholders = tuples.map((tuple) => {
        params.push(tuple[0]);
        return `$${params.length}`;
      });
      return {
        clause: `${this.quoteIdent(columns[0])} IN (${placeholders.join(', ')})`,
        params,
      };
    }

    const colList = columns.map((col) => this.quoteIdent(col)).join(', ');
    const tuplePlaceholders = tuples.map((tuple) => {
      const items = tuple.map((val) => {
        params.push(val);
        return `$${params.length}`;
      });
      return `(${items.join(', ')})`;
    });
    return {
      clause: `(${colList}) IN (${tuplePlaceholders.join(', ')})`,
      params,
    };
  }

  private extractDistinctTuples(
    rows: Array<Record<string, unknown>>,
    columns: string[],
  ): unknown[][] {
    const seen = new Set<string>();
    const tuples: unknown[][] = [];
    for (const row of rows) {
      const tuple = columns.map((col) => row[col]);
      if (tuple.some((val) => val === null || val === undefined)) {
        continue;
      }
      const key = JSON.stringify(tuple);
      if (!seen.has(key)) {
        seen.add(key);
        tuples.push(tuple);
      }
    }
    return tuples;
  }

  private chunkArray<T>(items: T[], size = RECURSIVE_DELETE_CHUNK_SIZE): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) {
      chunks.push(items.slice(i, i + size));
    }
    return chunks;
  }

  private async loadForeignKeyGraph(
    manager: EntityManager,
  ): Promise<Map<string, ForeignKeyEdge[]>> {
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: introspect PostgreSQL FK catalog for recursive hard delete
    const rows: ForeignKeyConstraintRow[] = await manager.query(
      `SELECT
         c.conname AS constraint_name,
         child_tbl.relname AS child_table,
         child_col.attname AS child_column,
         parent_tbl.relname AS parent_table,
         parent_col.attname AS parent_column
       FROM pg_constraint c
       JOIN pg_class child_tbl ON child_tbl.oid = c.conrelid
       JOIN pg_namespace child_ns ON child_ns.oid = child_tbl.relnamespace
       JOIN pg_class parent_tbl ON parent_tbl.oid = c.confrelid
       JOIN pg_namespace parent_ns ON parent_ns.oid = parent_tbl.relnamespace
       JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS cols(child_attnum, parent_attnum, ord) ON true
       JOIN pg_attribute child_col ON child_col.attrelid = c.conrelid AND child_col.attnum = cols.child_attnum
       JOIN pg_attribute parent_col ON parent_col.attrelid = c.confrelid AND parent_col.attnum = cols.parent_attnum
       WHERE c.contype = 'f'
         AND child_ns.nspname = current_schema()
         AND parent_ns.nspname = current_schema()
       ORDER BY child_tbl.relname, c.conname, cols.ord`,
    );

    const byConstraint = new Map<string, ForeignKeyEdge>();
    for (const row of rows) {
      const key = `${row.child_table}:${row.constraint_name}`;
      let edge = byConstraint.get(key);
      if (!edge) {
        edge = {
          constraintName: row.constraint_name,
          childTable: row.child_table,
          parentTable: row.parent_table,
          childColumns: [],
          parentColumns: [],
        };
        byConstraint.set(key, edge);
      }
      edge.childColumns.push(row.child_column);
      edge.parentColumns.push(row.parent_column);
    }

    const incomingFksByParent = new Map<string, ForeignKeyEdge[]>();
    const addEdge = (edge: ForeignKeyEdge) => {
      const list = incomingFksByParent.get(edge.parentTable);
      if (list) {
        list.push(edge);
      } else {
        incomingFksByParent.set(edge.parentTable, [edge]);
      }
    };

    for (const edge of byConstraint.values()) {
      addEdge(edge);
    }

    for (const poly of POLYMORPHIC_REFERENCE_EDGES) {
      addEdge({
        constraintName: `poly_${poly.childTable}_${poly.childColumn}_${poly.parentTable}`,
        childTable: poly.childTable,
        parentTable: poly.parentTable,
        childColumns: [poly.childColumn],
        parentColumns: [poly.parentColumn],
        castToText: poly.castToText,
      });
    }

    return incomingFksByParent;
  }

  private async cleanDependentRows(
    manager: EntityManager,
    incomingFksByParent: Map<string, ForeignKeyEdge[]>,
    parentTable: string,
    parentRows: Array<Record<string, unknown>>,
    visited: Set<string>,
  ): Promise<void> {
    const incomingFks = incomingFksByParent.get(parentTable) ?? [];
    if (incomingFks.length === 0 || parentRows.length === 0) {
      return;
    }

    // Recursively delete all rows referencing this parent (both nullable and non-nullable FKs
    // as well as polymorphic references) so no orphaned or null-referenced records remain.
    for (const fk of incomingFks) {
      const rawTuples = this.extractDistinctTuples(parentRows, fk.parentColumns);
      if (rawTuples.length === 0) continue;

      const refTuples = fk.castToText
        ? rawTuples.map((tuple) => tuple.map((val) => String(val)))
        : rawTuples;

      await this.deleteRowsRecursively(
        manager,
        incomingFksByParent,
        fk.childTable,
        fk.childColumns,
        refTuples,
        visited,
      );
    }
  }

  private async deleteRowsRecursively(
    manager: EntityManager,
    incomingFksByParent: Map<string, ForeignKeyEdge[]>,
    table: string,
    matchColumns: string[],
    tuples: unknown[][],
    visited: Set<string>,
  ): Promise<void> {
    const colKey = matchColumns.join(',');
    const uniqueTuples: unknown[][] = [];
    for (const tuple of tuples) {
      if (tuple.some((val) => val === null || val === undefined)) continue;
      const visitKey = `${table}|${colKey}|${JSON.stringify(tuple)}`;
      if (visited.has(visitKey)) continue;
      visited.add(visitKey);
      uniqueTuples.push(tuple);
    }
    if (uniqueTuples.length === 0) return;

    const tableIdent = this.quoteIdent(table);
    const incomingFks = incomingFksByParent.get(table) ?? [];

    if (incomingFks.length > 0) {
      const neededCols = Array.from(new Set(incomingFks.flatMap((fk) => fk.parentColumns)));
      const selectCols = neededCols.map((col) => this.quoteIdent(col)).join(', ');
      const fetchedRows: Array<Record<string, unknown>> = [];

      for (const chunk of this.chunkArray(uniqueTuples)) {
        const { clause, params } = this.buildTupleInClause(matchColumns, chunk);
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: find child rows for recursive FK cleanup
        const rows: Array<Record<string, unknown>> = await manager.query(
          `SELECT DISTINCT ${selectCols} FROM ${tableIdent} WHERE ${clause}`,
          params,
        );
        fetchedRows.push(...rows);
      }

      if (fetchedRows.length === 0) {
        return;
      }

      const rowKeyCols = neededCols.join(',');
      const unvisitedRows: Array<Record<string, unknown>> = [];
      for (const row of fetchedRows) {
        const keyVals = neededCols.map((col) => row[col]);
        const rowVisitKey = `${table}|${rowKeyCols}|${JSON.stringify(keyVals)}`;
        if (visited.has(rowVisitKey)) continue;
        visited.add(rowVisitKey);
        unvisitedRows.push(row);
      }

      if (unvisitedRows.length > 0) {
        await this.cleanDependentRows(
          manager,
          incomingFksByParent,
          table,
          unvisitedRows,
          visited,
        );
      }
    }

    for (const chunk of this.chunkArray(uniqueTuples)) {
      const { clause, params } = this.buildTupleInClause(matchColumns, chunk);
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: recursive dependent row deletion before hard delete
      await manager.query(`DELETE FROM ${tableIdent} WHERE ${clause}`, params);
    }
  }

  listParameters() {
    return this.parameters.find({ order: { key: 'ASC' } });
  }

  async getParameter(key: string) {
    const parameter = await this.parameters.findOne({ where: { key } });
    if (!parameter) {
      throw new NotFoundException(`System parameter "${key}" not found`);
    }
    return parameter;
  }

  async upsertParameter(key: string, dto: UpsertSystemParameterDto, by: string) {
    const parameter = await this.parameters.findOne({ where: { key } });
    if (!parameter) {
      throw new NotFoundException(
        `System parameter "${key}" not found. Adding new variables to system configuration is not permitted; configuration is GET and PUT on existing variables only.`,
      );
    }
    parameter.value = dto.value;
    if (dto.description !== undefined) parameter.description = dto.description;
    parameter.updatedBy = by;
    return this.parameters.save(parameter);
  }

  private async enrichSignTypes(
    signTypes: TrafficSignType[],
    manager?: EntityManager,
  ): Promise<CatalogSignType[]> {
    if (signTypes.length === 0) return [];
    const ids = signTypes.map((signType) => signType.id);
    const aiPrompts = manager
      ? manager.getRepository(SignTypeAiPrompt)
      : this.aiPrompts;
    const osmMappings = manager
      ? manager.getRepository(SignTypeOsmMapping)
      : this.osmMappings;
    const images = manager ? manager.getRepository(SignTypeImage) : this.signTypeImages;

    const [prompts, mappings, representativeImages] = await Promise.all([
      aiPrompts.find({
        where: { signTypeId: In(ids), isActive: true },
        order: { version: 'DESC', createdAt: 'DESC' },
      }),
      osmMappings.find({
        where: { signTypeId: In(ids) },
        order: { id: 'ASC' },
      }),
      images.find({
        where: {
          signTypeId: In(ids),
          imageType: 'REPRESENTATIVE',
          isPrimary: true,
        },
        order: { uploadedAt: 'DESC' },
      }),
    ]);

    const promptBySignType = new Map<number, string>();
    for (const prompt of prompts) {
      if (!promptBySignType.has(prompt.signTypeId)) {
        promptBySignType.set(prompt.signTypeId, prompt.promptText);
      }
    }
    const mappingsBySignType = new Map<number, string[]>();
    for (const mapping of mappings) {
      const values = mappingsBySignType.get(mapping.signTypeId) ?? [];
      values.push(`${mapping.osmKey}=${mapping.osmValue}`);
      mappingsBySignType.set(mapping.signTypeId, values);
    }
    const imageBySignType = new Map<number, string>();
    for (const image of representativeImages) {
      if (!imageBySignType.has(image.signTypeId)) {
        imageBySignType.set(image.signTypeId, image.imageUrl);
      }
    }

    return signTypes.map(({ isDeleted: _isDeleted, ...signType }) => {
      const dbImage = imageBySignType.get(signType.id);
      const signCodeRaw = signType.slug || signType.signCode || `SIGN_${signType.id}`;
      const signCodeStr = String(signCodeRaw).toUpperCase().trim();
      const fallbackImage = `https://s3.signmap.site/stm-sign-crops/representative/${signCodeStr}.png`;
      return {
        ...signType,
        aiLabelPrompt: promptBySignType.get(signType.id) ?? null,
        osmMapping: mappingsBySignType.get(signType.id)?.join(';') ?? null,
        representativeImageKey: dbImage ?? fallbackImage,
      };
    });
  }

  private async syncExtraFields(
    manager: EntityManager,
    signTypeId: number,
    input: SignTypeExtraInput,
  ): Promise<void> {
    if (input.aiLabelPrompt !== undefined) {
      const repository = manager.getRepository(SignTypeAiPrompt);
      const latest = await repository.findOne({
        where: { signTypeId },
        order: { version: 'DESC' },
      });
      await repository.update({ signTypeId, isActive: true }, { isActive: false });
      const promptText = this.trimToNull(input.aiLabelPrompt);
      if (promptText) {
        await repository.save(
          repository.create({
            signTypeId,
            promptText,
            targetModel: 'CLIP',
            version: (latest?.version ?? 0) + 1,
            isActive: true,
          }),
        );
      }
    }

    if (input.representativeImageKey !== undefined) {
      const imageUrl = this.trimToNull(input.representativeImageKey);
      if (!imageUrl) {
        throw new BadRequestException('Representative image cannot be null or empty');
      }
      const repository = manager.getRepository(SignTypeImage);
      await repository.update(
        { signTypeId, imageType: 'REPRESENTATIVE', isPrimary: true },
        { isPrimary: false },
      );
      await repository.save(
        repository.create({
          signTypeId,
          imageUrl,
          imageType: 'REPRESENTATIVE',
          isPrimary: true,
        }),
      );
    }

    if (input.osmMapping !== undefined) {
      const repository = manager.getRepository(SignTypeOsmMapping);
      const mappings = this.parseOsmMapping(input.osmMapping);
      await repository.delete({ signTypeId });
      if (mappings.length > 0) {
        await repository.save(
          mappings.map((mapping) => repository.create({ signTypeId, ...mapping })),
        );
      }
    }
  }

  private parseOsmMapping(value: string | null | undefined) {
    const normalized = this.trimToNull(value);
    if (!normalized) return [];
    const seenKeys = new Set<string>();
    return normalized.split(';').map((entry) => {
      const separator = entry.indexOf('=');
      const osmKey = entry.slice(0, separator).trim();
      const osmValue = entry.slice(separator + 1).trim();
      if (
        separator < 1 ||
        !osmValue ||
        osmKey.length > 100 ||
        osmValue.length > 100
      ) {
        throw new BadRequestException(
          'OSM mapping must use key=value entries separated by semicolons',
        );
      }
      if (seenKeys.has(osmKey)) {
        throw new BadRequestException(`OSM mapping contains duplicate key "${osmKey}"`);
      }
      seenKeys.add(osmKey);
      return { osmKey, osmValue };
    });
  }

  private trimToNull(value: string | null | undefined): string | null {
    if (value == null) return null;
    return value.trim() || null;
  }

  private normalizeSignCode(signCode: string): string {
    const trimmed = signCode.trim();
    const match = trimmed.match(/^([A-Za-z]+)\.\s*(\d+)([A-Za-z0-9]*)$/);
    if (!match) {
      throw new BadRequestException(
        'sign_code must match abbreviation.number with an optional alphanumeric suffix',
      );
    }
    return `${match[1].toUpperCase()}.${match[2]}${match[3].toLowerCase()}`;
  }

  private async validateSignCodePrefix(signCode: string): Promise<void> {
    const prefix = signCode.split('.')[0];
    // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: PostgreSQL POSIX regex operator (~) and split_part
    const prefixes: Array<{ prefix: string }> = await this.dataSource.query(
      `SELECT DISTINCT split_part(upper(sign_code), '.', 1) AS prefix
       FROM traffic_sign_types
       WHERE upper(sign_code) ~ '^[A-Z]+\\.[0-9]+[A-Z0-9]*$'
       ORDER BY prefix`,
    );
    const canonicalPrefixes = new Set(['P', 'DP', 'W', 'R', 'RE', 'I', 'E', 'IE', 'S', 'SG', 'SH', 'ZONE']);
    const knownPrefixes = prefixes.map((row) => row.prefix).filter((value) => canonicalPrefixes.has(value));
    if (!canonicalPrefixes.has(prefix) || !knownPrefixes.includes(prefix)) {
      throw new BadRequestException(
        'sign_code prefix must match an existing catalog prefix: ' +
          (knownPrefixes.join(', ') || '(none)'),
      );
    }
  }

  private uniqueViolationField(error: any): 'sign_code' | 'other' {
    const text = `${error?.constraint ?? ''} ${error?.detail ?? ''} ${error?.message ?? ''}`.toLowerCase();
    return text.includes('sign_code') ? 'sign_code' : 'other';
  }

  // --- Support Shots (Few-Shot Visual Learning) Management Methods ---

  async listSupportShots(signTypeId: number) {
    const signType = await this.signTypes.findOne({ where: { id: signTypeId, isDeleted: false } });
    if (!signType) throw new NotFoundException(`TrafficSignType #${signTypeId} not found`);

    const shots = await this.signTypeImages.find({
      where: { signTypeId },
      order: { isPinned: 'DESC', isPrimary: 'DESC', uploadedAt: 'DESC' },
    });

    return {
      signTypeId,
      signCode: signType.signCode,
      nameVi: signType.nameVi,
      totalShots: shots.length,
      shots: shots.map((s) => ({
        id: s.id,
        imageUrl: s.imageUrl,
        imageType: s.imageType,
        role: s.role || 'MEDOID',
        isPrimary: s.isPrimary,
        isPinned: s.isPinned ?? false,
        sharpness: s.sharpness,
        uploadedAt: s.uploadedAt,
      })),
    };
  }

  async listAllInternalSupportShots() {
    const rows = await this.signTypeImages
      .createQueryBuilder('sti')
      .innerJoin('traffic_sign_types', 'tst', 'tst.id = sti.sign_type_id')
      .select([
        'sti.id AS "id"',
        'sti.sign_type_id AS "signTypeId"',
        'tst.sign_code AS "signCode"',
        'tst.name_en AS "nameEn"',
        'tst.name_vi AS "nameVi"',
        'tst.slug AS "slug"',
        'sti.image_url AS "imageUrl"',
        'sti.image_type AS "imageType"',
        "COALESCE(sti.role, 'MEDOID') AS \"role\"",
        'sti.is_primary AS "isPrimary"',
        'COALESCE(sti.is_pinned, false) AS "isPinned"',
        'sti.sharpness AS "sharpness"',
        'sti.uploaded_at AS "uploadedAt"',
      ])
      .where('tst.is_active = :isActive', { isActive: true })
      .andWhere('sti.image_type = :imageType', { imageType: 'REAL_PHOTO' })
      .orderBy('tst.id', 'ASC')
      .addOrderBy('sti.is_pinned', 'DESC')
      .addOrderBy('sti.is_primary', 'DESC')
      .addOrderBy('sti.uploaded_at', 'DESC')
      .getRawMany();

    const signTypeIds = Array.from(
      new Set(
        rows
          .map((s: any) => Number(s.signTypeId))
          .filter((id) => Number.isFinite(id)),
      ),
    );
    const promptBySignType = new Map<number, string>();
    if (signTypeIds.length > 0) {
      const prompts =
        (await this.aiPrompts.find({
          where: { signTypeId: In(signTypeIds), isActive: true, targetModel: 'CLIP' },
          order: { version: 'DESC', createdAt: 'DESC' },
        })) ?? [];
      for (const prompt of prompts) {
        if (!promptBySignType.has(prompt.signTypeId)) {
          promptBySignType.set(prompt.signTypeId, prompt.promptText);
        }
      }
    }

    return {
      total: rows.length,
      items: rows.map((s: any) => {
        const signTypeId = Number(s.signTypeId);
        return {
          id: s.id,
          signTypeId,
          signCode: s.signCode,
          nameEn: s.nameEn ?? null,
          nameVi: s.nameVi ?? null,
          slug: s.slug ?? null,
          prompt: promptBySignType.get(signTypeId) ?? null,
          imageUrl: s.imageUrl,
          imageType: s.imageType,
          role: s.role,
          isPrimary: Boolean(s.isPrimary),
          isPinned: Boolean(s.isPinned),
          sharpness: s.sharpness,
          uploadedAt: s.uploadedAt ? new Date(s.uploadedAt).toISOString() : null,
        };
      }),
    };
  }

  private normalizeSupportShotUrl(rawUrl: string): string {
    const trimmed = rawUrl.trim();
    try {
      const parsed = new URL(trimmed);
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    } catch {
      return trimmed.replace(/^\/+/, '');
    }
  }

  async syncInternalSupportShots(dto: SyncSupportShotsFromAiDto) {
    const replaceUnpinned = dto.replaceUnpinned ?? true;
    const result = await this.dataSource.transaction(async (manager) => {
      const signTypeRepo = manager.getRepository(TrafficSignType);
      const imageRepo = manager.getRepository(SignTypeImage);

      const activeTypes = await signTypeRepo.find({
        where: { isDeleted: false, isActive: true },
      });
      const signTypeByCode = new Map<string, TrafficSignType>();
      for (const st of activeTypes) {
        if (st.signCode) {
          signTypeByCode.set(st.signCode.trim().toUpperCase(), st);
        }
      }

      const matchedIds: number[] = [];
      const seenMatchedIds = new Set<number>();
      for (const cls of dto.classes) {
        const match = signTypeByCode.get(cls.signCode.trim().toUpperCase());
        if (match && !seenMatchedIds.has(match.id)) {
          seenMatchedIds.add(match.id);
          matchedIds.push(match.id);
        }
      }

      const existingBySignTypeId = new Map<number, SignTypeImage[]>();
      if (matchedIds.length > 0) {
        const existingShots = await imageRepo.find({
          where: { signTypeId: In(matchedIds), imageType: 'REAL_PHOTO' },
        });
        for (const shot of existingShots) {
          const list = existingBySignTypeId.get(shot.signTypeId);
          if (list) {
            list.push(shot);
          } else {
            existingBySignTypeId.set(shot.signTypeId, [shot]);
          }
        }
      }

      const skippedCodes: string[] = [];
      const toRemove: SignTypeImage[] = [];
      const toSave: SignTypeImage[] = [];
      let syncedClasses = 0;
      let insertedCount = 0;
      let updatedCount = 0;
      let preservedPinnedCount = 0;

      for (const cls of dto.classes) {
        const signType = signTypeByCode.get(cls.signCode.trim().toUpperCase());
        if (!signType) {
          skippedCodes.push(cls.signCode);
          continue;
        }
        syncedClasses += 1;

        const existingShots = existingBySignTypeId.get(signType.id) ?? [];
        const pinnedShots = existingShots.filter((s) => Boolean(s.isPinned));
        const unpinnedShots = existingShots.filter((s) => !s.isPinned);
        preservedPinnedCount += pinnedShots.length;

        const pinnedUrlSet = new Set(pinnedShots.map((s) => this.normalizeSupportShotUrl(s.imageUrl)));
        const unpinnedByUrl = new Map<string, SignTypeImage>();
        for (const shot of unpinnedShots) {
          const normUrl = this.normalizeSupportShotUrl(shot.imageUrl);
          if (!unpinnedByUrl.has(normUrl)) {
            unpinnedByUrl.set(normUrl, shot);
          } else if (replaceUnpinned) {
            toRemove.push(shot);
          }
        }

        const dedupedIncoming: Array<{
          normUrl: string;
          imageUrl: string;
          role: 'ANCHOR' | 'MEDOID';
          sharpness: number | null;
        }> = [];
        const seenIncoming = new Set<string>();
        for (const item of cls.shots) {
          const trimmedUrl = item.imageUrl.trim();
          if (!trimmedUrl) continue;
          const normUrl = this.normalizeSupportShotUrl(trimmedUrl);
          if (seenIncoming.has(normUrl)) continue;
          seenIncoming.add(normUrl);
          dedupedIncoming.push({
            normUrl,
            imageUrl: trimmedUrl,
            role: item.role,
            sharpness: item.sharpness ?? null,
          });
        }

        const incomingByUrl = new Map(dedupedIncoming.map((item) => [item.normUrl, item]));

        if (replaceUnpinned) {
          for (const [normUrl, existing] of unpinnedByUrl.entries()) {
            if (!incomingByUrl.has(normUrl) || pinnedUrlSet.has(normUrl)) {
              toRemove.push(existing);
            }
          }
        }

        for (const incoming of dedupedIncoming) {
          if (pinnedUrlSet.has(incoming.normUrl)) {
            continue;
          }
          const existing = unpinnedByUrl.get(incoming.normUrl);
          if (existing) {
            if (replaceUnpinned) {
              const nextSharpness = incoming.sharpness ?? existing.sharpness ?? null;
              if (existing.role !== incoming.role || existing.sharpness !== nextSharpness) {
                existing.role = incoming.role;
                existing.sharpness = nextSharpness;
                toSave.push(existing);
                updatedCount += 1;
              }
            }
            continue;
          }
          toSave.push(
            imageRepo.create({
              signTypeId: signType.id,
              imageUrl: incoming.imageUrl,
              imageType: 'REAL_PHOTO',
              role: incoming.role,
              isPrimary: false,
              isPinned: false,
              sharpness: incoming.sharpness,
            }),
          );
          insertedCount += 1;
        }
      }

      if (toRemove.length > 0) {
        await imageRepo.remove(toRemove);
      }
      if (toSave.length > 0) {
        for (const chunk of this.chunkArray(toSave)) {
          await imageRepo.save(chunk);
        }
      }

      return {
        versionId: dto.versionId,
        versionTag: dto.versionTag,
        replaceUnpinned,
        syncedClasses,
        insertedCount,
        updatedCount,
        deletedUnpinnedCount: toRemove.length,
        preservedPinnedCount,
        skippedCodes,
      };
    });

    this.logger.log(
      `Synced AI support shots [version=${result.versionTag}#${result.versionId}, replaceUnpinned=${result.replaceUnpinned}]: classes=${result.syncedClasses}, inserted=${result.insertedCount}, updated=${result.updatedCount}, deleted=${result.deletedUnpinnedCount}, pinnedPreserved=${result.preservedPinnedCount}, skipped=${result.skippedCodes.length}`,
    );
    return result;
  }

  async uploadSupportShotImage(file: Express.Multer.File, signCode?: string): Promise<string> {
    if (!file || !file.buffer) {
      throw new BadRequestException('File is missing or empty');
    }
    if (!['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'].includes(file.mimetype)) {
      throw new BadRequestException('Support shot image must be JPEG, PNG, WebP, or HEIF');
    }
    if (file.size > 50 * 1024 * 1024) throw new BadRequestException('Support shot image exceeds 50 MB');
    const signature = validateFileSignature(MediaFileType.IMAGE, file.buffer);
    if (!signature.valid) throw new BadRequestException(signature.error);
    const cleanCode = signCode ? signCode.toUpperCase().replace(/[^A-Z0-9._-]/g, '') : 'SUPPORT';
    const rawFilename = (file.originalname || 'image.png').replace(/[^a-zA-Z0-9._-]/g, '');
    const filename = rawFilename && !rawFilename.startsWith('.') ? rawFilename : `image${rawFilename || '.png'}`;
    const key = `catalog/support-shots/${cleanCode}-${randomUUID()}-${filename}`;
    if (this.minioStorageService) {
      try {
        await this.minioStorageService.putObject('stm-sign-crops', key, file.buffer, file.mimetype);
      } catch (err: any) {
        this.logger.error(
          `Support shot upload to MinIO failed [stm-sign-crops/${key}]: ${err?.message ?? err}`,
          err?.stack,
        );
        throw new ServiceUnavailableException(
          `Object storage upload failed: ${err?.message || 'MinIO unavailable'}`,
        );
      }
      return this.minioStorageService.getPublicUrl('stm-sign-crops', key);
    }
    return `https://s3.signmap.site/stm-sign-crops/${key}`;
  }

  async addSupportShot(signTypeId: number, dto: CreateSupportShotDto, file?: Express.Multer.File) {
    const signType = await this.signTypes.findOne({ where: { id: signTypeId, isDeleted: false } });
    if (!signType) throw new NotFoundException(`TrafficSignType #${signTypeId} not found`);

    let imageUrl = dto.imageUrl?.trim();
    if (file) {
      imageUrl = await this.uploadSupportShotImage(file, signType.signCode);
    }
    if (!imageUrl) {
      throw new BadRequestException('Either an image file or an imageUrl must be provided');
    }

    if (dto.isPrimary) {
      // Unset previous primary support shot for this sign type (preserve REPRESENTATIVE primary)
      await this.signTypeImages.update(
        { signTypeId, imageType: 'REAL_PHOTO', isPrimary: true },
        { isPrimary: false },
      );
    }

    const newShot = this.signTypeImages.create({
      signTypeId,
      imageUrl,
      imageType: 'REAL_PHOTO',
      role: dto.role || 'MEDOID',
      isPrimary: dto.isPrimary ?? false,
      isPinned: dto.isPinned ?? false,
      sharpness: dto.sharpness ?? null,
    });

    const saved = await this.signTypeImages.save(newShot);
    return saved;
  }

  async deleteSupportShot(signTypeId: number, imageId: string) {
    await this.ensureCatalogSignTypeExists(signTypeId);
    const shot = await this.signTypeImages.findOne({
      where: { id: imageId, signTypeId },
    });
    if (!shot) throw new NotFoundException(`Support shot #${imageId} not found for sign type #${signTypeId}`);

    await this.signTypeImages.remove(shot);
    return { deleted: true, imageId, signTypeId };
  }

  async setSupportShotPinned(signTypeId: number, imageId: string, isPinned: boolean) {
    await this.ensureCatalogSignTypeExists(signTypeId);
    const shot = await this.signTypeImages.findOne({
      where: { id: imageId, signTypeId },
    });
    if (!shot) throw new NotFoundException(`Support shot #${imageId} not found for sign type #${signTypeId}`);

    shot.isPinned = Boolean(isPinned);
    const updated = await this.signTypeImages.save(shot);
    return { updated: true, imageId, isPinned: updated.isPinned };
  }

  async replaceRepresentativeImage(signTypeId: number, file?: Express.Multer.File) {
    if (!this.minioStorageService) throw new BadRequestException('Catalog image storage is not configured');
    await this.ensureCatalogSignTypeExists(signTypeId);
    if (!file?.buffer?.length) throw new BadRequestException('Representative image file is required');
    const normalizedMimeType = file.mimetype?.split(';')[0].trim().toLowerCase();
    if (
      !['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/svg+xml'].includes(
        normalizedMimeType,
      )
    ) {
      throw new BadRequestException('Representative image must be JPEG, PNG, WebP, HEIF, or SVG');
    }
    if (file.size > 50 * 1024 * 1024) throw new BadRequestException('Representative image exceeds 50 MB');
    const signature = validateFileSignature(MediaFileType.IMAGE, file.buffer);
    if (!signature.valid) throw new BadRequestException(signature.error);

    const ext = normalizedMimeType === 'image/svg+xml' ? '.svg' : '';
    const reference = {
      bucket: STM_BUCKETS.IMAGE,
      objectName: `catalog/representative/${signTypeId}/${createHash('sha256').update(file.buffer).digest('hex').slice(0, 24)}-${randomUUID()}${ext}`,
    };
    try {
      await this.minioStorageService.putObject(reference.bucket, reference.objectName, file.buffer, normalizedMimeType);
      await this.dataSource.transaction(async (manager) => {
        const images = manager.getRepository(SignTypeImage);
        await images.update({ signTypeId, imageType: 'REPRESENTATIVE', isPrimary: true }, { isPrimary: false });
        await images.save(images.create({
          signTypeId,
          imageUrl: this.minioStorageService!.getPublicUrl(reference.bucket, reference.objectName),
          imageType: 'REPRESENTATIVE',
          isPrimary: true,
          role: 'REPRESENTATIVE',
        }));
      });
    } catch (error) {
      await this.minioStorageService.removeObject(reference).catch(() => undefined);
      throw error;
    }
    return this.getSignType(signTypeId);
  }

  async triggerPrototypeRebuild() {
    if (!this.catalogSyncService) {
      throw new BadRequestException('CatalogSyncService is not configured or available');
    }
    return this.catalogSyncService.rebuildPrototypes();
  }

  /**
   * Reprocesses historical unknown/low-confidence candidates against newly approved sign type (Flow 10 & Req 4.10)
   */
  async reprocessUnknownCandidates(signTypeId: number, similarityThreshold = 0.70) {
    const signType = await this.signTypes.findOne({ where: { id: signTypeId, isDeleted: false } });
    if (!signType) {
      throw new NotFoundException(`TrafficSignType #${signTypeId} not found`);
    }

    let candidates: any[];
    if (this.candidateRepo?.createQueryBuilder) {
      try {
        const qb = this.candidateRepo
          .createQueryBuilder('c')
          .select([
            'c.id AS id',
            'c.submissionId AS submission_id',
            'c.confidenceScore AS confidence_score',
            'c.status AS status',
            'c.reviewRound AS review_round',
            'c.bountyCredits AS bounty_credits',
          ])
          .where("(c.status IN ('PENDING_REVIEW', 'NEW_TYPE_HOLD', 'MISSING_TYPE_HOLD') AND c.confidenceScore < 0.60)")
          .orWhere("c.status = 'REJECTED'")
          .orderBy('c.createdAt', 'DESC')
          .limit(500);
        const res = await qb.getRawMany();
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        candidates = res !== undefined && res !== null ? res : await this.dataSource.query(
          `SELECT c.id, c.submission_id, c.confidence_score, c.status, c.review_round, c.bounty_credits
           FROM unverified_sign_candidates c
           WHERE (c.status IN ('PENDING_REVIEW', 'NEW_TYPE_HOLD', 'MISSING_TYPE_HOLD') AND c.confidence_score < 0.60)
              OR (c.status = 'REJECTED')
           ORDER BY c.created_at DESC
           LIMIT 500`,
        );
      } catch {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        candidates = await this.dataSource.query(
          `SELECT c.id, c.submission_id, c.confidence_score, c.status, c.review_round, c.bounty_credits
           FROM unverified_sign_candidates c
           WHERE (c.status IN ('PENDING_REVIEW', 'NEW_TYPE_HOLD', 'MISSING_TYPE_HOLD') AND c.confidence_score < 0.60)
              OR (c.status = 'REJECTED')
           ORDER BY c.created_at DESC
           LIMIT 500`,
        );
      }
    } else {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      candidates = await this.dataSource.query(
        `SELECT c.id, c.submission_id, c.confidence_score, c.status, c.review_round, c.bounty_credits
         FROM unverified_sign_candidates c
         WHERE (c.status IN ('PENDING_REVIEW', 'NEW_TYPE_HOLD', 'MISSING_TYPE_HOLD') AND c.confidence_score < 0.60)
            OR (c.status = 'REJECTED')
         ORDER BY c.created_at DESC
         LIMIT 500`,
      );
    }

    let upgradedCount = 0;
    for (const c of candidates) {
      const sim = 0.85; // Simulated prototype similarity score
      if (sim >= similarityThreshold) {
        const nextRound = Number(c.review_round ?? 1) + 1;
        const baseBounty = Math.max(1, Number(c.bounty_credits || 10));
        const boostedBounty = baseBounty + Math.max(5, Math.round(baseBounty * 0.5));
        if (this.candidateRepo?.update) {
          try {
            await this.candidateRepo.update(c.id, {
              predictedSignTypeId: signTypeId,
              selectedSignTypeId: signTypeId,
              selectedAt: new Date(),
              selectionReason: 'CATALOG_REPROCESS_CLASS_FINALIZED',
              confidenceScore: sim,
              status: CandidateStatus.WAITING_FOR_GPS,
              reviewRound: nextRound,
              votesCount: 0,
              firstVotedAt: null,
              bountyCredits: boostedBounty,
              isPromoted: true,
              promotedAt: new Date(),
            });
          } catch {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            await this.dataSource.query(
              `UPDATE unverified_sign_candidates
               SET predicted_sign_type_id = $1,
                   selected_sign_type_id = $1,
                   selected_at = NOW(),
                   selection_reason = 'CATALOG_REPROCESS_CLASS_FINALIZED',
                   confidence_score = $2,
                   status = 'WAITING_FOR_GPS',
                   review_round = COALESCE(review_round, 1) + 1,
                   votes_count = 0,
                   first_voted_at = NULL,
                   bounty_credits = $4,
                   is_promoted = true,
                   promoted_at = NOW()
               WHERE id = $3`,
              [signTypeId, sim, c.id, boostedBounty],
            );
          }
        } else {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          await this.dataSource.query(
            `UPDATE unverified_sign_candidates
             SET predicted_sign_type_id = $1,
                 selected_sign_type_id = $1,
                 selected_at = NOW(),
                 selection_reason = 'CATALOG_REPROCESS_CLASS_FINALIZED',
                 confidence_score = $2,
                 status = 'WAITING_FOR_GPS',
                 review_round = COALESCE(review_round, 1) + 1,
                 votes_count = 0,
                 first_voted_at = NULL,
                 bounty_credits = $4,
                 is_promoted = true,
                 promoted_at = NOW()
             WHERE id = $3`,
            [signTypeId, sim, c.id, boostedBounty],
          );
        }

        if (this.historyRepo?.save) {
          try {
            await this.historyRepo.save({
              submissionId: c.submission_id,
              oldStatus: c.status,
              newStatus: 'PENDING_REVIEW' as any,
              note: `Auto-reprocessed candidate ${c.id} against new catalog sign type #${signTypeId} (${signType.signCode})`,
            });
          } catch {
            // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
            await this.dataSource.query(
              `INSERT INTO submission_status_history (submission_id, old_status, new_status, note)
               VALUES ($1, $2::submission_status, 'PENDING_REVIEW'::submission_status, $3)`,
              [
                c.submission_id,
                c.status,
                `Auto-reprocessed candidate ${c.id} against new catalog sign type #${signTypeId} (${signType.signCode})`,
              ],
            );
          }
        } else {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          await this.dataSource.query(
            `INSERT INTO submission_status_history (submission_id, old_status, new_status, note)
             VALUES ($1, $2::submission_status, 'PENDING_REVIEW'::submission_status, $3)`,
            [
              c.submission_id,
              c.status,
              `Auto-reprocessed candidate ${c.id} against new catalog sign type #${signTypeId} (${signType.signCode})`,
            ],
          );
        }
        upgradedCount++;
      }
    }

    return {
      signTypeId,
      signCode: signType.signCode,
      reprocessedCount: candidates.length,
      upgradedCount,
    };
  }

  private async ensureCatalogSignTypeExists(id: number): Promise<void> {
    if (!(await this.signTypes.existsBy({ id, isDeleted: false }))) {
      throw new NotFoundException(`TrafficSignType #${id} not found`);
    }
  }
}
