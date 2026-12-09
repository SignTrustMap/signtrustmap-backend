import { Controller, Get, Post, Body, Param, Query, ParseUUIDPipe, UseInterceptors, UploadedFile, BadRequestException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { RevalidationService } from '../application/revalidation.service';
import {
  SubmitEvidenceDto,
  EvidenceVoteDto,
  EarlyClassifyDto,
  RequestEvidenceRecaptureDto,
  CheckInEligibilityDto,
  CreateRevalidationTaskDto,
  ResolveRevalidationTaskDto,
} from './dto/revalidation.dto';

@ApiTags('Revalidation')
@Controller()
export class RevalidationController {
  constructor(private readonly svc: RevalidationService) {}

  @ApiOperation({ summary: 'List revalidation tasks in bounding box', description: 'Retrieve active on-site verification tasks inside a map bounding box' })
  @Get('revalidation/tasks/map')
  listTasksInBbox(
    @Query('min_lat') minLat?: string, @Query('min_lon') minLon?: string,
    @Query('max_lat') maxLat?: string, @Query('max_lon') maxLon?: string,
    @Query('status') status?: string, @Query('priority') priority?: string,
    @Query('page') page?: string, @Query('pageSize') pageSize?: string,
  ) {
    const anyBbox = minLat != null || minLon != null || maxLat != null || maxLon != null;
    let min_lat: number | undefined;
    let min_lon: number | undefined;
    let max_lat: number | undefined;
    let max_lon: number | undefined;

    if (anyBbox) {
      if (minLat == null || minLon == null || maxLat == null || maxLon == null) {
        throw new BadRequestException('min_lat, min_lon, max_lat, max_lon are required and must be numbers');
      }
      min_lat = parseFloat(minLat);
      min_lon = parseFloat(minLon);
      max_lat = parseFloat(maxLat);
      max_lon = parseFloat(maxLon);
      if ([min_lat, min_lon, max_lat, max_lon].some(v => Number.isNaN(v))) throw new BadRequestException('min_lat, min_lon, max_lat, max_lon must be numbers');
      if (min_lat < -90 || max_lat > 90 || min_lon < -180 || max_lon > 180) throw new BadRequestException('bbox out of range');
    }

    const p = page ? parseInt(page, 10) : 1, ps = pageSize ? parseInt(pageSize, 10) : 20;
    return this.svc.listTasksInBbox({
      minLat: min_lat,
      minLon: min_lon,
      maxLat: max_lat,
      maxLon: max_lon,
      status,
      priority,
      page: Number.isNaN(p) ? 1 : p,
      pageSize: Number.isNaN(ps) ? 20 : ps,
    });
  }

  @ApiOperation({ summary: 'List revalidation tasks', description: 'Paginated list of verification tasks filterable by status, priority, or spatial radius' })
  @Get('revalidation/tasks')
  listTasks(
    @Query('page') page?: string,
    @Query('pageSize') ps?: string,
    @Query('status') status?: string,
    @Query('sort') sort?: string,
    @Query('lat') lat?: string,
    @Query('lon') lon?: string,
    @Query('radiusMeters') radiusMeters?: string,
  ) {
    const p = page ? parseInt(page, 10) : 1, n = ps ? parseInt(ps, 10) : 20;
    const anySpatial = lat != null || lon != null;
    let spatial: { lat: number; lon: number; radiusMeters: number } | undefined;
    if (anySpatial) {
      if (lat == null || lon == null) {
        throw new BadRequestException('Both lat and lon query parameters are required for spatial filtering');
      }
      const parsedLat = parseFloat(lat);
      const parsedLon = parseFloat(lon);
      if (Number.isNaN(parsedLat) || Number.isNaN(parsedLon)) {
        throw new BadRequestException('lat and lon must be valid numbers');
      }
      if (parsedLat < -90 || parsedLat > 90 || parsedLon < -180 || parsedLon > 180) {
        throw new BadRequestException('lat must be between -90 and 90 and lon must be between -180 and 180');
      }
      const parsedRadius = radiusMeters != null ? parseFloat(radiusMeters) : 5000;
      if (Number.isNaN(parsedRadius) || parsedRadius <= 0) {
        throw new BadRequestException('radiusMeters must be a positive number');
      }
      spatial = { lat: parsedLat, lon: parsedLon, radiusMeters: parsedRadius };
    }

    return this.svc.listTasks(Number.isNaN(p) ? 1 : p, Number.isNaN(n) ? 20 : n, status, sort, spatial);
  }

  @ApiBearerAuth()
  @Roles('STAFF', 'ADMIN')
  @ApiOperation({
    summary: 'Create manual field revalidation task',
    description: 'Staff/Admin manually creates an ad-hoc revalidation task for a verified traffic sign (UC #32)',
  })
  @Post('revalidation/tasks')
  createTask(@CurrentUser() user: any, @Body() dto: CreateRevalidationTaskDto) {
    return this.svc.createManualTask(dto, user?.id);
  }

  @ApiBearerAuth()
  @Roles('STAFF', 'ADMIN')
  @ApiOperation({
    summary: 'Get operational KPI summary for revalidation tasks',
    description: 'Aggregates active, open, evaluating, escalated, completed, and critical stale (>180 days) task metrics for the Web Ops dashboard',
  })
  @Get('revalidation/tasks/summary')
  getTasksSummary() {
    return this.svc.getTasksSummary();
  }

  @ApiOperation({ summary: 'Get revalidation task detail', description: 'Fetch task coordinates, target sign, and current verification progress' })
  @Get('revalidation/tasks/:taskId')
  getTask(@Param('taskId', ParseUUIDPipe) taskId: string) { return this.svc.getTask(taskId); }

  @ApiOperation({ summary: 'List evidences for task', description: 'Retrieve surveyor evidence submissions and photos for a task' })
  @Get('revalidation/tasks/:taskId/evidences')
  listEvidences(@Param('taskId', ParseUUIDPipe) taskId: string) { return this.svc.listEvidencesForTask(taskId); }

  @ApiOperation({ summary: 'List evidences for sign', description: 'Retrieve surveyor evidence submissions and photos across all revalidations for a verified sign' })
  @Get('revalidation/signs/:signId/evidences')
  listEvidencesForSign(@Param('signId', ParseUUIDPipe) signId: string) { return this.svc.listEvidencesForSign(signId); }

  @ApiBearerAuth()
  @Roles('SURVEYOR', 'ADMIN', 'REVIEWER')
  @ApiOperation({
    summary: 'Check on-site check-in eligibility',
    description: 'Verify if surveyor GPS position is within allowed proximity of target sign before unlocking live camera capture',
  })
  @Post('revalidation/tasks/:taskId/check-in')
  checkInEligibility(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @CurrentUser() user: any,
    @Body() dto: CheckInEligibilityDto,
  ) {
    return this.svc.checkInEligibility(taskId, user.id, dto);
  }

  @ApiBearerAuth()
  @Roles('SURVEYOR', 'ADMIN', 'REVIEWER')
  @ApiOperation({
    summary: 'Query on-site check-in eligibility via GET',
    description: 'Poll whether current device coordinates are within allowed proximity of target sign to enable camera capture button',
  })
  @Get('revalidation/tasks/:taskId/check-in')
  queryCheckInEligibility(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @CurrentUser() user: any,
    @Query('lat') lat: string,
    @Query('lon') lon: string,
    @Query('accuracyMeters') accuracyMeters?: string,
  ) {
    const parsedLat = parseFloat(lat);
    const parsedLon = parseFloat(lon);
    if (Number.isNaN(parsedLat) || Number.isNaN(parsedLon) || parsedLat < -90 || parsedLat > 90 || parsedLon < -180 || parsedLon > 180) {
      throw new BadRequestException('lat and lon query parameters must be valid GPS coordinates');
    }
    const parsedAcc = accuracyMeters ? parseFloat(accuracyMeters) : undefined;
    return this.svc.checkInEligibility(taskId, user.id, {
      latitude: parsedLat,
      longitude: parsedLon,
      accuracyMeters: parsedAcc && !Number.isNaN(parsedAcc) ? parsedAcc : undefined,
    });
  }

  @ApiBearerAuth()
  @Roles('SURVEYOR', 'ADMIN', 'REVIEWER')
  @ApiOperation({ summary: 'Submit task evidence', description: 'Upload photo evidence and location verification from on-site inspection (photo optional when evidenceType is STILL_ACTIVE or REMOVED)' })
  @ApiConsumes('multipart/form-data')
  @Post('revalidation/tasks/:taskId/evidence')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 20 * 1024 * 1024 } }))
  submitEvidence(@Param('taskId', ParseUUIDPipe) taskId: string, @CurrentUser() user: any, @Body() dto: SubmitEvidenceDto, @UploadedFile() file?: Express.Multer.File) { return this.svc.submitEvidence(taskId, user.id, dto, file); }

  @ApiBearerAuth()
  @Roles('STAFF', 'ADMIN')
  @ApiOperation({ summary: 'Finalize revalidation task', description: 'Staff/Admin manually finalizes task status and awards bounty credits' })
  @Post('revalidation/tasks/:taskId/finalize')
  finalizeTask(@Param('taskId', ParseUUIDPipe) taskId: string, @CurrentUser() user: any) { return this.svc.finalizeTask(taskId, user.id); }

  @ApiBearerAuth()
  @Roles('STAFF', 'ADMIN')
  @ApiOperation({
    summary: 'Resolve disputed or escalated revalidation task',
    description: 'Staff/Admin records an authoritative verdict (STILL_ACTIVE, REMOVED, CHANGED, or INVALID) for an escalated or evaluating revalidation task and closes linked moderation cases (UC #33)',
  })
  @Post('revalidation/tasks/:taskId/resolve')
  resolveTask(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @CurrentUser() user: any,
    @Body() dto: ResolveRevalidationTaskDto,
  ) {
    return this.svc.resolveEscalatedTask(taskId, user.id, dto);
  }

  @ApiBearerAuth()
  @Roles('STAFF', 'ADMIN', 'REVIEWER')
  @ApiOperation({ summary: 'Trigger early classification for revalidation task', description: 'Send task evidence photo to AI server for early classification' })
  @Post('revalidation/tasks/:taskId/early-classify')
  earlyClassify(@Param('taskId', ParseUUIDPipe) taskId: string, @Body() dto?: EarlyClassifyDto) {
    return this.svc.triggerEarlyClassification(taskId, dto?.mediaUrl);
  }

  @ApiBearerAuth()
  @Roles('REVIEWER', 'ADMIN')
  @ApiOperation({ summary: 'Vote on evidence', description: 'Reviewers validate or reject submitted on-site evidence' })
  @Post('revalidation/evidence/:evidenceId/vote')
  vote(@Param('evidenceId', ParseUUIDPipe) evidenceId: string, @CurrentUser() user: any, @Body() dto: EvidenceVoteDto) { return this.svc.voteOnEvidence(evidenceId, user.id, dto); }

  @ApiBearerAuth()
  @Roles('REVIEWER', 'ADMIN')
  @ApiOperation({ summary: 'Reviewer evidence queue', description: 'Paginated queue of evidence awaiting decision, excluding items the reviewer has already judged' })
  @Get('revalidation/evidence/queue')
  evidenceQueue(
    @CurrentUser() user: any,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('taskId') taskId?: string,
  ) {
    const p = page ? parseInt(page, 10) : 1, n = pageSize ? parseInt(pageSize, 10) : 20;
    const safePage = Number.isNaN(p) ? 1 : p;
    const safeSize = Number.isNaN(n) ? 20 : n;
    if (taskId != null && taskId !== '') {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(taskId);
      if (!isUuid) {
        throw new BadRequestException('taskId must be a valid UUID');
      }
      return this.svc.listEvidenceQueue(user.id, safePage, safeSize, taskId);
    }
    return this.svc.listEvidenceQueue(user.id, safePage, safeSize);
  }

  @ApiOperation({ summary: 'List evidence decisions', description: 'Retrieve history of consensus decisions for a specific evidence item' })
  @Get('revalidation/evidence/:evidenceId/decisions')
  listDecisions(@Param('evidenceId', ParseUUIDPipe) evidenceId: string) { return this.svc.listDecisions(evidenceId); }

  @ApiBearerAuth()
  @Roles('REVIEWER', 'ADMIN', 'STAFF')
  @ApiOperation({
    summary: 'Request recapture on revalidation evidence',
    description: 'Reviewer or Admin requests surveyor to recapture on-site verification photo when submitted evidence is blurry, obscured, or inconclusive',
  })
  @Post('revalidation/evidence/:evidenceId/request-recapture')
  requestEvidenceRecapture(
    @Param('evidenceId', ParseUUIDPipe) evidenceId: string,
    @CurrentUser() user: any,
    @Body() dto: RequestEvidenceRecaptureDto,
  ) {
    return this.svc.requestEvidenceRecapture(evidenceId, user.id, dto);
  }
}
