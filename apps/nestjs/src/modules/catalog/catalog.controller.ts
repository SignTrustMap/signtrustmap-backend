import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CatalogService } from './catalog.service';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import {
  CreateSignCategoryDto,
  CreateSignTypeDto,
  CreateSupportShotDto,
  ListSignTypesQueryDto,
  ReprocessCandidatesDto,
  SetSupportShotPinDto,
  SyncSupportShotsFromAiDto,
  UpdateSignCategoryDto,
  UpdateSignTypeDto,
} from './dto/catalog.dto';

@ApiTags('Catalog')
@ApiBearerAuth()
@Controller()
export class CatalogController {
  constructor(private readonly svc: CatalogService) {}

  // Sign categories: authenticated read, ADMIN write.
  @ApiOperation({ summary: 'List sign categories', description: 'Retrieve all official traffic sign categories (e.g. Warning, Mandatory, Prohibitory)' })
  @Get('catalog/categories')
  listCategories() { return this.svc.listCategories(); }

  @ApiOperation({ summary: 'Get category by ID', description: 'Retrieve single sign category details' })
  @Get('catalog/categories/:id')
  getCategory(@Param('id', ParseIntPipe) id: number) { return this.svc.getCategory(id); }

  @Roles('ADMIN')
  @ApiOperation({ summary: 'Create sign category', description: 'Admin operation to create a new sign category' })
  @Post('catalog/categories')
  createCategory(@Body() dto: CreateSignCategoryDto) { return this.svc.createCategory(dto); }

  @Roles('ADMIN')
  @ApiOperation({ summary: 'Update sign category', description: 'Admin operation to update sign category name or properties' })
  @Patch('catalog/categories/:id')
  updateCategory(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateSignCategoryDto) { return this.svc.updateCategory(id, dto); }

  @Roles('ADMIN')
  @ApiOperation({ summary: 'Delete sign category', description: 'Admin operation to delete an unused sign category' })
  @Delete('catalog/categories/:id')
  deleteCategory(@Param('id', ParseIntPipe) id: number) { return this.svc.deleteCategory(id); }

  // Traffic sign types: authenticated read, ADMIN write.
  @ApiOperation({ summary: 'Check sign code availability', description: 'Validate a catalog sign code and check whether it is already in use' })
  @Get('catalog/signs/check-code')
  checkSignCode(@Query('code') code: string) {
    return this.svc.checkSignCodeAvailability(code);
  }

  @ApiOperation({ summary: 'List sign types', description: 'Search and filter catalog traffic signs by category, status, and code' })
  @Get('catalog/sign-types')
  listSignTypes(@Query() query: ListSignTypesQueryDto, @CurrentUser() user?: any) {
    const roles: string[] = Array.isArray(user?.roles) ? user.roles : [];
    const isStaffOrAdmin = roles.includes('ADMIN') || roles.includes('STAFF');

    let isActive: boolean | undefined;
    if (!isStaffOrAdmin) {
      // Driver, Surveyor, Reviewer and general users can only view active sign types
      isActive = true;
    } else {
      // Staff and Admin can view all, or filter by active/inactive if explicitly requested
      isActive = query.isActive !== undefined ? query.isActive === 'true' : undefined;
    }

    return this.svc.listSignTypes({
      categoryId: query.categoryId,
      isActive,
      search: query.search || query.q,
      page: query.page,
      size: query.size ?? query.pageSize,
    });
  }

  @ApiOperation({ summary: 'Get sign type by ID', description: 'Retrieve single traffic sign type definition, image, and description' })
  @Get('catalog/sign-types/:id')
  getSignType(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: any) {
    return this.svc.getSignType(id, user);
  }

  @Roles('ADMIN')
  @ApiOperation({ summary: 'Create sign type', description: 'Admin operation to define a new traffic sign in the catalog' })
  @ApiConsumes('multipart/form-data', 'application/json')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 20 * 1024 * 1024 } }))
  @Post('catalog/sign-types')
  async createSignType(
    @Body() dto: CreateSignTypeDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (file) {
      dto.representativeImageKey = await this.svc.uploadRepresentativeImage(file, dto.signCode);
    }
    return this.svc.createSignType(dto);
  }

  @Roles('ADMIN')
  @ApiOperation({ summary: 'Update sign type', description: 'Admin operation to modify sign code, standard name, or shape' })
  @ApiConsumes('multipart/form-data', 'application/json')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 20 * 1024 * 1024 } }))
  @Patch('catalog/sign-types/:id')
  async updateSignType(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateSignTypeDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (file) {
      dto.representativeImageKey = await this.svc.uploadRepresentativeImage(file, dto.signCode);
    }
    return this.svc.updateSignType(id, dto);
  }

  @Roles('ADMIN')
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' } }, required: ['file'] } })
  @ApiOperation({
    summary: 'Upload representative image for sign type',
    description: 'Admin-only multipart upload that replaces the primary representative image while retaining prior stored objects.',
  })
  @Post('catalog/sign-types/:id/representative-image')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 50 * 1024 * 1024 } }))
  uploadRepresentativeImage(
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.svc.uploadRepresentativeImage(id, file);
  }

  @Roles('ADMIN')
  @ApiOperation({
    summary: 'Soft-delete a catalog sign type',
    description: 'Hide a sign type from catalog access while retaining its record and references. Repeated requests return the same success response.',
  })
  @Delete('catalog/sign-types/:id')
  deleteSignType(@Param('id', ParseIntPipe) id: number) { return this.svc.deleteSignType(id); }

  @Roles('ADMIN')
  @ApiOperation({
    summary: 'Hard-delete a catalog sign type',
    description:
      'Permanently remove a sign type and recursively clean up or delete all foreign-key dependent rows across the database.',
  })
  @Delete('catalog/sign-types/:id/hard')
  hardDeleteSignType(@Param('id', ParseIntPipe) id: number) {
    return this.svc.hardDeleteSignType(id);
  }



  // --- Support Shots (Few-shot learning) Management: ADMIN / STAFF ---

  @Roles('ADMIN', 'STAFF')
  @ApiOperation({ summary: 'List support shots for sign type', description: 'Retrieve support shots (anchors & medoids) for a specific sign type' })
  @Get('catalog/sign-types/:id/support-shots')
  listSupportShots(@Param('id', ParseIntPipe) id: number) {
    return this.svc.listSupportShots(id);
  }

  @Public()
  @UseGuards(InternalTokenGuard)
  @ApiOperation({ summary: 'Internal list all catalog support shots for AI sync', description: 'Returns all active REAL_PHOTO support shots across all sign types' })
  @Get('catalog/internal/support-shots')
  listAllInternalSupportShots() {
    return this.svc.listAllInternalSupportShots();
  }

  @Public()
  @UseGuards(InternalTokenGuard)
  @ApiOperation({
    summary: 'Internal sync active AI support shots back into catalog sign_type_images',
    description: 'Syncs AI support shots into catalog sign_type_images while preserving pinned shots',
  })
  @Post('catalog/internal/support-shots/sync')
  syncInternalSupportShots(@Body() dto: SyncSupportShotsFromAiDto) {
    return this.svc.syncInternalSupportShots(dto);
  }

  @Roles('ADMIN', 'STAFF')
  @ApiOperation({ summary: 'Add support shot for sign type', description: 'Admin or Staff manually adds a real-photo support shot for a sign type' })
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiBody({
    description: 'Support shot payload. Accepts either multipart form with binary "file" or JSON with "imageUrl".',
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary', description: 'Support shot image file' },
        imageUrl: { type: 'string', description: 'Support shot image URL (if not uploading file)' },
        role: { type: 'string', enum: ['ANCHOR', 'MEDOID', 'REPRESENTATIVE'], default: 'MEDOID' },
        isPinned: { type: 'boolean', default: false },
        isPrimary: { type: 'boolean', default: false },
        sharpness: { type: 'number' },
      },
    },
  })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 50 * 1024 * 1024 } }))
  @Post('catalog/sign-types/:id/support-shots')
  addSupportShot(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateSupportShotDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.svc.addSupportShot(id, dto, file);
  }

  @Roles('ADMIN')
  @ApiOperation({ summary: 'Delete support shot', description: 'Admin deletes a noisy or incorrect support shot' })
  @Delete('catalog/sign-types/:id/support-shots/:imageId')
  deleteSupportShot(@Param('id', ParseIntPipe) id: number, @Param('imageId') imageId: string) {
    return this.svc.deleteSupportShot(id, imageId);
  }

  @Roles('ADMIN', 'STAFF')
  @ApiOperation({ summary: 'Toggle pin status of support shot', description: 'Pin or unpin a support shot to protect it from automatic replacement' })
  @Patch('catalog/sign-types/:id/support-shots/:imageId/pin')
  togglePinSupportShot(@Param('id', ParseIntPipe) id: number, @Param('imageId') imageId: string, @Body() body: SetSupportShotPinDto) {
    return this.svc.setSupportShotPinned(id, imageId, body.isPinned);
  }

  @Roles('ADMIN')
  @ApiOperation({ summary: 'Trigger ProtoFuse prototype rebuild', description: 'Admin triggers AI service to recompute ProtoFuse prototypes from database support shots' })
  @Post('catalog/rebuild-prototypes')
  rebuildPrototypes() {
    return this.svc.triggerPrototypeRebuild();
  }

  @Roles('ADMIN')
  @ApiOperation({
    summary: 'Reprocess unresolved candidates against sign type',
    description: 'Scans historical candidates marked unknown or low confidence and upgrades matching instances',
  })
  @Post('catalog/sign-types/:id/reprocess-candidates')
  reprocessCandidates(
    @Param('id', ParseIntPipe) id: number,
    @Body() body?: ReprocessCandidatesDto,
  ) {
    return this.svc.reprocessUnknownCandidates(id, body?.similarityThreshold);
  }
}
