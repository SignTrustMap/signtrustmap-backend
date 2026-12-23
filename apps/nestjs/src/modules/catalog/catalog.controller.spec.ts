import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ExpressAdapter } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import * as classTransformer from 'class-transformer';
import * as classValidator from 'class-validator';
import * as request from 'supertest';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import { CatalogController } from './catalog.controller';
import { CatalogService } from './catalog.service';

describe('CatalogController', () => {
  const service = {
    listSignTypes: jest.fn(),
    checkSignCodeAvailability: jest.fn(),
    uploadRepresentativeImage: jest.fn(),
    deleteSignType: jest.fn(),
    hardDeleteSignType: jest.fn(),
  } as unknown as CatalogService;
  const controller = new CatalogController(service);

  beforeEach(() => jest.resetAllMocks());

  it('checks sign code availability through the catalog service', () => {
    controller.checkSignCode('P.110');

    expect(service.checkSignCodeAvailability).toHaveBeenCalledWith('P.110');
  });

  it('delegates soft deletion for admins', () => {
    controller.deleteSignType(42);

    expect(service.deleteSignType).toHaveBeenCalledWith(42);
    expect(Reflect.getMetadata(ROLES_KEY, CatalogController.prototype.deleteSignType)).toEqual(['ADMIN']);
  });

  it('delegates hard deletion for admins', () => {
    controller.hardDeleteSignType(42);

    expect(service.hardDeleteSignType).toHaveBeenCalledWith(42);
    expect(Reflect.getMetadata(ROLES_KEY, CatalogController.prototype.hardDeleteSignType)).toEqual(['ADMIN']);
  });

  it('maps Spring pagination and allows ADMIN to filter inactive signs', () => {
    controller.listSignTypes(
      {
        categoryId: 2,
        isActive: 'false',
        q: 'stop',
        page: 2,
        pageSize: 25,
      },
      { roles: ['ADMIN'] },
    );

    expect(service.listSignTypes).toHaveBeenCalledWith({
      categoryId: 2,
      isActive: false,
      search: 'stop',
      page: 2,
      size: 25,
    });
  });

  it('allows STAFF to view all signs when isActive filter is omitted', () => {
    controller.listSignTypes(
      {
        categoryId: 2,
        page: 0,
        pageSize: 10,
      },
      { roles: ['STAFF'] },
    );

    expect(service.listSignTypes).toHaveBeenCalledWith({
      categoryId: 2,
      isActive: undefined,
      search: undefined,
      page: 0,
      size: 10,
    });
  });

  it('restricts DRIVER, SURVEYOR, and REVIEWER to only active signs even if isActive=false requested', () => {
    for (const role of ['DRIVER', 'SURVEYOR', 'REVIEWER']) {
      jest.clearAllMocks();
      controller.listSignTypes(
        {
          categoryId: 2,
          isActive: 'false',
          q: 'speed',
        },
        { roles: [role] },
      );

      expect(service.listSignTypes).toHaveBeenCalledWith(
        expect.objectContaining({
          isActive: true,
        }),
      );
    }
  });

  it('defaults unauthenticated or general users to only active signs', () => {
    controller.listSignTypes({
      categoryId: 1,
      isActive: 'false',
    });

    expect(service.listSignTypes).toHaveBeenCalledWith(
      expect.objectContaining({
        isActive: true,
      }),
    );
  });

  it('keeps catalog reads authenticated and writes ADMIN-only', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, CatalogController)).toBeUndefined();
    expect(Reflect.getMetadata(ROLES_KEY, CatalogController.prototype.createSignType)).toEqual([
      'ADMIN',
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, CatalogController.prototype.updateSignType)).toEqual([
      'ADMIN',
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, CatalogController.prototype.uploadRepresentativeImage)).toEqual([
      'ADMIN',
    ]);
  });

  it('delegates addSupportShot to catalog service with id, dto, and file', () => {
    (service as any).addSupportShot = jest.fn().mockReturnValue({ id: 'img-1' });
    const file = { buffer: Buffer.from([]), mimetype: 'image/png' } as Express.Multer.File;
    const dto = { role: 'MEDOID', isPrimary: false };

    controller.addSupportShot(5, dto as any, file);

    expect((service as any).addSupportShot).toHaveBeenCalledWith(5, dto, file);
    expect(Reflect.getMetadata(ROLES_KEY, CatalogController.prototype.addSupportShot)).toEqual([
      'ADMIN',
      'STAFF',
    ]);
  });

  describe('HTTP pipeline for POST /api/v1/catalog/sign-types/:id/support-shots', () => {
    let app: INestApplication;
    const httpService = {
      addSupportShot: jest.fn(),
      syncInternalSupportShots: jest.fn(),
    };

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [CatalogController],
        providers: [{ provide: CatalogService, useValue: httpService }],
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
      await app.init();
    });

    afterAll(async () => {
      await app.close();
    });

    beforeEach(() => {
      httpService.addSupportShot.mockReset();
      httpService.syncInternalSupportShots.mockReset();
      process.env.INTERNAL_TOKEN = 'test-internal-token';
    });

    it('accepts multipart/form-data with file, role, and isPinned', async () => {
      httpService.addSupportShot.mockResolvedValueOnce({
        id: '101',
        signTypeId: 5,
        imageUrl: 'https://s3.signmap.site/stm-sign-crops/catalog/support-shots/P.102-shot.jpg',
        imageType: 'REAL_PHOTO',
        role: 'MEDOID',
        isPinned: false,
      });

      const jpegBuffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const res = await request(app.getHttpServer())
        .post('/api/v1/catalog/sign-types/5/support-shots')
        .field('role', 'MEDOID')
        .field('isPinned', 'false')
        .attach('file', jpegBuffer, { filename: 'shot.jpg', contentType: 'image/jpeg' })
        .expect(201);

      expect(res.body.id).toBe('101');
      expect(httpService.addSupportShot).toHaveBeenCalledWith(
        5,
        expect.objectContaining({ role: 'MEDOID', isPinned: false }),
        expect.objectContaining({ originalname: 'shot.jpg', mimetype: 'image/jpeg' }),
      );
    });

    it('accepts JSON payload with imageUrl, role, and isPinned', async () => {
      httpService.addSupportShot.mockResolvedValueOnce({
        id: '102',
        signTypeId: 5,
        imageUrl: 'https://s3.signmap.site/stm-sign-crops/catalog/support-shots/P.102-url.jpg',
        imageType: 'REAL_PHOTO',
        role: 'ANCHOR',
        isPinned: true,
      });

      const res = await request(app.getHttpServer())
        .post('/api/v1/catalog/sign-types/5/support-shots')
        .send({
          imageUrl: 'https://s3.signmap.site/stm-sign-crops/catalog/support-shots/P.102-url.jpg',
          role: 'ANCHOR',
          isPinned: true,
        })
        .expect(201);

      expect(res.body.id).toBe('102');
      expect(httpService.addSupportShot).toHaveBeenCalledWith(
        5,
        expect.objectContaining({
          imageUrl: 'https://s3.signmap.site/stm-sign-crops/catalog/support-shots/P.102-url.jpg',
          role: 'ANCHOR',
          isPinned: true,
        }),
        undefined,
      );
    });

    it('protects POST /api/v1/catalog/internal/support-shots/sync with InternalTokenGuard and validates nested DTO', async () => {
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, CatalogController.prototype.syncInternalSupportShots)).toBe(true);
      expect(Reflect.getMetadata(GUARDS_METADATA, CatalogController.prototype.syncInternalSupportShots)).toEqual([
        InternalTokenGuard,
      ]);

      await request(app.getHttpServer())
        .post('/api/v1/catalog/internal/support-shots/sync')
        .send({
          versionId: 42,
          versionTag: 'classifier-v2.2',
          classes: [],
        })
        .expect(401);

      httpService.syncInternalSupportShots.mockResolvedValueOnce({
        versionId: 42,
        versionTag: 'classifier-v2.2',
        replaceUnpinned: true,
        syncedClasses: 1,
        insertedCount: 1,
        updatedCount: 0,
        deletedUnpinnedCount: 0,
        preservedPinnedCount: 0,
        skippedCodes: [],
      });

      const res = await request(app.getHttpServer())
        .post('/api/v1/catalog/internal/support-shots/sync')
        .set('x-internal-token', 'test-internal-token')
        .send({
          versionId: 42,
          versionTag: 'classifier-v2.2',
          replaceUnpinned: false,
          classes: [
            {
              signCode: 'P.102',
              shots: [
                {
                  imageUrl: 'https://s3.signmap.site/stm-catalog-images/support_shots/P.102/sample_01.jpg',
                  role: 'ANCHOR',
                },
              ],
            },
          ],
        })
        .expect(201);

      expect(res.body.syncedClasses).toBe(1);
      expect(httpService.syncInternalSupportShots).toHaveBeenCalledWith(
        expect.objectContaining({
          versionId: 42,
          versionTag: 'classifier-v2.2',
          replaceUnpinned: false,
          classes: [
            expect.objectContaining({
              signCode: 'P.102',
              shots: [
                expect.objectContaining({
                  imageUrl: 'https://s3.signmap.site/stm-catalog-images/support_shots/P.102/sample_01.jpg',
                  role: 'ANCHOR',
                }),
              ],
            }),
          ],
        }),
      );
    });
  });
});
