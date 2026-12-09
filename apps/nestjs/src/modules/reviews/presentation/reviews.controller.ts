import { Controller, Body, Param, ParseUUIDPipe, Post, Put, Query, Get, Patch, Delete, UseGuards, UseInterceptors, UploadedFiles, ForbiddenException, BadRequestException, Optional } from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Public } from '../../../common/decorators/public.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { ReviewsService } from '../application/reviews.service';
import { SystemSwitchService } from '../../admin/system-switch.service';
import {
  VoteDto,
  ReportDto,
  TestReviewDto,
  TestAssignDto,
  RequestRecaptureDto,
  SubmitRecaptureDto,
  SelectSignRemedyDto,
  SetActiveLearningPriorityDto,
  SetBulkActiveLearningPrioritiesDto,
  ReviewQueueQueryDto,
  CanNotIdentifyDto,
  ReviewerCandidatesQueryDto,
} from './dto/vote.dto';
import { UpdateVoteDto, CheckInCandidateDto } from './dto/bounty-board.dto';
import { InternalTokenGuard } from '../../../common/guards/internal-token.guard';

@ApiTags('Reviews')
@Controller('reviews')
export class ReviewsController {
  constructor(
    private readonly reviewsService: ReviewsService,
    @Optional() private readonly systemSwitchService?: SystemSwitchService,
  ) {}

  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get AI sign replacement suggestions',
    description: 'Return up to five AI-ranked traffic sign types that may replace the candidate label',
  })
  @Get('candidates/:candidateId/sign-remedies')
  getSignRemedies(@Param('candidateId', ParseUUIDPipe) candidateId: string) {
    return this.reviewsService.getSignRemedies(candidateId);
  }

  @ApiBearerAuth()
  @Roles('REVIEWER', 'ADMIN', 'STAFF')
  @ApiOperation({ summary: 'Select an AI sign replacement suggestion', description: 'Persist the active AI top-five suggestion selected by the reviewer for this candidate' })
  @Post('candidates/:candidateId/sign-remedies/select')
  selectSignRemedy(
    @CurrentUser() user: any,
    @Param('candidateId', ParseUUIDPipe) candidateId: string,
    @Body() dto: SelectSignRemedyDto,
  ) {
    return this.reviewsService.selectSignRemedy(user.id, candidateId, dto);
  }

  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get my review history', description: 'Paginated list of previous sign reviews and consensus verdicts. For Admin/Staff, omitting reviewerId returns history across all users regardless of the person involved.' })
  @Get('me/history')
  async myHistory(
    @CurrentUser() user: any,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('surveyorId') surveyorId?: string,
    @Query('reviewerId') reviewerId?: string,
  ) {
    const p = page ? parseInt(page, 10) : 1;
    const ps = pageSize ? parseInt(pageSize, 10) : 20;
    const isAdmin =
      user?.role === 'ADMIN' ||
      user?.role === 'STAFF' ||
      (Array.isArray(user?.roles) && (user.roles.includes('ADMIN') || user.roles.includes('STAFF')));

    const targetReviewerId = isAdmin
      ? (reviewerId && reviewerId !== 'all' ? reviewerId : undefined)
      : user?.id;

    return this.reviewsService.getMyHistory(targetReviewerId, Number.isNaN(p) ? 1 : p, Number.isNaN(ps) ? 20 : ps, status, search, surveyorId);
  }

  @ApiBearerAuth()
  @Roles('ADMIN', 'STAFF')
  @ApiOperation({ summary: 'Get global review history (Admin/Staff)', description: 'Review history of candidates across all reviewers and surveyors regardless of the person involved.' })
  @Get('history')
  async allHistory(
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('surveyorId') surveyorId?: string,
    @Query('reviewerId') reviewerId?: string,
  ) {
    const p = page ? parseInt(page, 10) : 1;
    const ps = pageSize ? parseInt(pageSize, 10) : 20;
    const targetReviewerId = reviewerId && reviewerId !== 'all' ? reviewerId : undefined;
    return this.reviewsService.getMyHistory(targetReviewerId, Number.isNaN(p) ? 1 : p, Number.isNaN(ps) ? 20 : ps, status, search, surveyorId);
  }

  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get reviewer statistics', description: 'Review accuracy rate, total votes cast, and consensus agreement score' })
  @Get('me/stats')
  async myStats(@CurrentUser() user: any) {
    return this.reviewsService.getMyStats(user.id);
  }

  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get reviewer governance statistics', description: 'Reviewer reliability score, correct/false votes, provisional status, and suspension flag' })
  @Get('stats')
  async stats(@CurrentUser() user: any) {
    return this.reviewsService.getMyStats(user.id);
  }

  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get reviewed candidates history for reviewer',
    description:
      'Paginated list of candidates reviewed by the reviewer, filterable and sortable by 4 status tags: all, unprocessed (Chưa xử lý), in_review (Đang xem xét), reviewed (Đã giải quyết). For ADMIN / STAFF, omitting reviewerId returns candidates across all users regardless of the person involved.',
  })
  @Get('candidates')
  async getReviewedCandidates(
    @CurrentUser() user: any,
    @Query() query?: ReviewerCandidatesQueryDto,
  ) {
    const isAdmin =
      user?.role === 'ADMIN' ||
      user?.role === 'STAFF' ||
      (Array.isArray(user?.roles) && (user.roles.includes('ADMIN') || user.roles.includes('STAFF')));

    const targetReviewerId = isAdmin
      ? (query?.reviewerId && query.reviewerId !== 'all' ? query.reviewerId : undefined)
      : user?.id;

    const p = query?.page ? parseInt(String(query.page), 10) : 1;
    const ps = query?.pageSize ? parseInt(String(query.pageSize), 10) : 20;
    const status = query?.status || query?.tag;
    const sortBy = query?.sortBy || 'reviewedAt';
    const sortOrder = (query?.sortOrder?.toUpperCase() === 'ASC' ? 'ASC' : 'DESC') as 'ASC' | 'DESC';

    return this.reviewsService.getReviewedCandidates(
      targetReviewerId,
      Number.isNaN(p) ? 1 : p,
      Number.isNaN(ps) ? 20 : ps,
      status,
      query?.search,
      query?.surveyorId,
      sortBy,
      sortOrder,
    );
  }

  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get my reviewed candidates history',
    description:
      'Paginated list of candidates reviewed by current reviewer, filterable and sortable by 4 status tags: all, unprocessed (Chưa xử lý), in_review (Đang xem xét), reviewed (Đã giải quyết)',
  })
  @Get('me/candidates')
  async getMyReviewedCandidates(
    @CurrentUser() user: any,
    @Query() query?: ReviewerCandidatesQueryDto,
  ) {
    return this.getReviewedCandidates(user, query);
  }

  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get candidate sign detail', description: 'Retrieve crop image, AI confidence, and sign classification for review' })
  @Get('candidates/:candidateId')
  async getCandidate(@Param('candidateId', ParseUUIDPipe) candidateId: string) {
    return this.reviewsService.getCandidateDetail(candidateId);
  }

  @ApiBearerAuth()
  @Roles('REVIEWER', 'ADMIN')
  @ApiOperation({
    summary: 'Check on-site check-in eligibility for sign candidate',
    description: 'Verify if reviewer GPS position is within allowed proximity of target sign candidate before unlocking live camera capture/voting',
  })
  @Post('candidates/:candidateId/check-in')
  checkInEligibility(
    @Param('candidateId', ParseUUIDPipe) candidateId: string,
    @CurrentUser() user: any,
    @Body() dto: CheckInCandidateDto,
  ) {
    return this.reviewsService.checkInEligibility(candidateId, user.id, dto);
  }

  @ApiBearerAuth()
  @Roles('REVIEWER', 'ADMIN')
  @ApiOperation({
    summary: 'Query on-site check-in eligibility for sign candidate via GET',
    description: 'Poll whether current device coordinates are within allowed proximity of target sign candidate to enable camera capture button',
  })
  @Get('candidates/:candidateId/check-in')
  queryCheckInEligibility(
    @Param('candidateId', ParseUUIDPipe) candidateId: string,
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
    return this.reviewsService.checkInEligibility(candidateId, user.id, {
      latitude: parsedLat,
      longitude: parsedLon,
      accuracyMeters: parsedAcc && !Number.isNaN(parsedAcc) ? parsedAcc : undefined,
    });
  }

  @ApiBearerAuth()
  @ApiOperation({ summary: 'Report candidate sign', description: 'Flag a candidate sign for spam, inappropriate content, or poor image quality' })
  @Post('candidates/:candidateId/report')
  async report(@CurrentUser() user: any, @Param('candidateId', ParseUUIDPipe) candidateId: string, @Body() dto: ReportDto) {
    return this.reviewsService.reportCandidate(user.id, candidateId, dto);
  }

  @ApiBearerAuth()
  @Roles('REVIEWER', 'ADMIN')
  @ApiOperation({ summary: 'Skip candidate sign', description: 'Skip a difficult or ambiguous candidate without voting, temporarily removing it from queue' })
  @Post('candidates/:candidateId/skip')
  async skipCandidate(@CurrentUser() user: any, @Param('candidateId', ParseUUIDPipe) candidateId: string) {
    return this.reviewsService.skipCandidate(user.id, candidateId);
  }

  @ApiBearerAuth()
  @Roles('REVIEWER', 'ADMIN')
  @ApiOperation({ summary: 'Mark sign as unidentifiable', description: 'Skip candidate and mark as cannot identify when sign is obscured or ambiguous' })
  @Post('candidates/:candidateId/can-not-identify')
  async canNotIdentify(@CurrentUser() user: any, @Param('candidateId', ParseUUIDPipe) candidateId: string, @Body() body?: CanNotIdentifyDto) {
    return this.reviewsService.canNotIdentify(user.id, candidateId, body?.note);
  }

  @ApiBearerAuth()
  @Roles('REVIEWER', 'ADMIN', 'STAFF')
  @ApiOperation({
    summary: 'Request image recapture from surveyor',
    description: 'Reviewer or Admin requests original surveyor to capture a clearer image because the existing image is too hard to verify (e.g. blurry, poor lighting, obscured, bad angle)',
  })
  @Post('candidates/:candidateId/request-recapture')
  async requestRecapture(
    @CurrentUser() user: any,
    @Param('candidateId', ParseUUIDPipe) candidateId: string,
    @Body() dto: RequestRecaptureDto,
  ) {
    const isSelfAllowed = this.systemSwitchService
      ? await this.systemSwitchService.isEnabled('ALLOW_SELF_REVIEW')
      : process.env.ALLOW_SELF_REVIEW === 'true';
    const allowSelf = user?.role === 'ADMIN' || isSelfAllowed;
    return this.reviewsService.requestRecapture(user.id, candidateId, dto, allowSelf);
  }

  @ApiBearerAuth()
  @Roles('SURVEYOR', 'ADMIN')
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Submit surveyor recapture evidence', description: 'Upload replacement sign crop and best-frame evidence for an assigned recapture request' })
  @Post('candidates/:candidateId/recapture')
  @UseInterceptors(FileFieldsInterceptor([
    { name: 'signCrop', maxCount: 1 },
    { name: 'bestFrame', maxCount: 1 },
  ], { limits: { fileSize: 50 * 1024 * 1024 } }))
  async submitRecapture(
    @CurrentUser() user: any,
    @Param('candidateId', ParseUUIDPipe) candidateId: string,
    @Body() dto: SubmitRecaptureDto,
    @UploadedFiles() files: { signCrop?: Express.Multer.File[]; bestFrame?: Express.Multer.File[] },
  ) {
    return this.reviewsService.submitRecapture(user.id, candidateId, dto, files);
  }

  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get recapture requests for candidate',
    description: 'Retrieve history of recapture requests and reviewer feedback submitted for this candidate sign',
  })
  @Get('candidates/:candidateId/recaptures')
  async getCandidateRecaptures(
    @Param('candidateId', ParseUUIDPipe) candidateId: string,
  ) {
    return this.reviewsService.getRecapturesForCandidate(candidateId);
  }

  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get my pending recapture requests as surveyor',
    description: 'List assigned recapture requests and open quests within 5 km of the supplied GPS coordinates',
  })
  @Get('me/recaptures')
  async getMyRecaptures(
    @CurrentUser() user: any,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('latitude') latitude?: string,
    @Query('longitude') longitude?: string,
  ) {
    const p = page ? parseInt(page, 10) : 1;
    const ps = pageSize ? parseInt(pageSize, 10) : 20;
    const lat = latitude === undefined ? undefined : Number.parseFloat(latitude);
    const lon = longitude === undefined ? undefined : Number.parseFloat(longitude);
    return this.reviewsService.getMyRecaptures(
      user.id,
      Number.isNaN(p) ? 1 : p,
      Number.isNaN(ps) ? 20 : ps,
      lat,
      lon,
    );
  }

  @ApiBearerAuth()
  @Roles('REVIEWER', 'ADMIN')
  @ApiOperation({ summary: 'Undo vote on candidate', description: 'Retract a previously cast vote on an unresolved candidate sign' })
  @Delete(':candidateId/vote')
  async undoVote(@CurrentUser() user: any, @Param('candidateId', ParseUUIDPipe) candidateId: string) {
    return this.reviewsService.undoVote(user.id, candidateId);
  }

  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get review queue', description: 'Fetch prioritized list of candidate traffic signs awaiting community peer review' })
  @Get('queue')
  async queue(
    @CurrentUser() user: any,
    @Query() queryDto?: ReviewQueueQueryDto | any,
    @Query('pageSize') legacyPageSize?: string,
    @Query('includeOwnSubmissions') legacyIncludeOwnSubmissions?: string,
  ) {
    let p = 1;
    let ps = 20;
    let allowSelf = false;

    if (typeof queryDto === 'string' || typeof queryDto === 'number') {
      p = parseInt(String(queryDto), 10);
      ps = legacyPageSize ? parseInt(legacyPageSize, 10) : 20;
      allowSelf = legacyIncludeOwnSubmissions === 'true' || legacyIncludeOwnSubmissions === '1' || user?.role === 'ADMIN';
    } else if (queryDto && typeof queryDto === 'object') {
      p = queryDto.page ? Number(queryDto.page) : 1;
      ps = queryDto.pageSize ? Number(queryDto.pageSize) : 20;
      allowSelf = (
        queryDto.includeOwnSubmissions === true ||
        queryDto.includeOwnSubmissions === 'true' ||
        queryDto.includeOwnSubmissions === '1' ||
        user?.role === 'ADMIN'
      );
    }

    const isSelfAllowed = this.systemSwitchService
      ? await this.systemSwitchService.isEnabled('ALLOW_SELF_REVIEW')
      : false;
    allowSelf = allowSelf || isSelfAllowed;

    return this.reviewsService.queue(
      user?.id,
      Number.isNaN(p) ? 1 : p,
      Number.isNaN(ps) ? 20 : ps,
      allowSelf,
    );
  }

  @ApiBearerAuth()
  @Roles('ADMIN')
  @ApiOperation({
    summary: 'Test review candidate sign (Admin Testing)',
    description: 'Submit review for a candidate with 1 specific reviewer and immediately evaluate consensus. Gated by ENABLE_TEST_UTILITY_ENDPOINTS.',
  })
  @Post('test-review')
  async testReview(@CurrentUser() user: any, @Body() dto: TestReviewDto) {
    if (this.systemSwitchService && !(await this.systemSwitchService.isEnabled('ENABLE_TEST_UTILITY_ENDPOINTS'))) {
      throw new ForbiddenException('Testing utility endpoints are disabled in production mode. Enable via Admin System Switches.');
    }
    const targetReviewerId = dto.reviewerId || user.id;
    return this.reviewsService.testReviewCandidate(dto.candidateId, targetReviewerId, {
      vote: dto.vote,
      suggestedSignTypeId: dto.suggestedSignTypeId,
      declineReason: dto.declineReason,
      declineNote: dto.declineNote,
    });
  }

  @ApiBearerAuth()
  @Roles('ADMIN')
  @ApiOperation({
    summary: 'Direct/Assign candidates to 1 specific reviewer for testing (Admin Testing)',
    description: 'Clear previous skipped/reviewed flags or prepare pending candidates for a specific reviewer queue. Gated by ENABLE_TEST_UTILITY_ENDPOINTS.',
  })
  @Post('test-assign')
  async testAssign(@CurrentUser() user: any, @Body() dto: TestAssignDto) {
    if (this.systemSwitchService && !(await this.systemSwitchService.isEnabled('ENABLE_TEST_UTILITY_ENDPOINTS'))) {
      throw new ForbiddenException('Testing utility endpoints are disabled in production mode. Enable via Admin System Switches.');
    }
    const targetReviewerId = dto.reviewerId || user.id;
    return this.reviewsService.directCandidatesToReviewer(targetReviewerId, dto.candidateIds);
  }

  // -- Flow 14: Active Learning orchestration hooks (internal) --
  // Backend dev provides the shell; AI teammate calls these after scoring candidates.
  // Single-candidate: PATCH /reviews/internal/:candidateId/active-learning-priority
  // Bulk: POST /reviews/internal/active-learning-priorities  { items: [{candidateId, priority}, ...] }
  // List unscored: GET /reviews/internal/unscored-candidates?limit=50

  @Public()
  @UseGuards(InternalTokenGuard)
  @ApiOperation({ summary: 'Internal list unscored candidates', description: 'Fetch candidates without active learning uncertainty scores' })
  @Get('internal/unscored-candidates')
  async getUnscored(@Query('limit') limit?: string) {
    const n = limit ? parseInt(limit, 10) : 50;
    return this.reviewsService.getUnscoredCandidates(Number.isNaN(n) ? 50 : n);
  }

  @Public()
  @UseGuards(InternalTokenGuard)
  @ApiOperation({ summary: 'Internal set active learning priority', description: 'Update review queue priority based on AI model uncertainty score' })
  @Patch('internal/:candidateId/active-learning-priority')
  async setPriority(@Param('candidateId', ParseUUIDPipe) candidateId: string, @Body() body: SetActiveLearningPriorityDto) {
    return this.reviewsService.setActiveLearningPriority(candidateId, body.priority);
  }

  @Public()
  @UseGuards(InternalTokenGuard)
  @ApiOperation({ summary: 'Internal set bulk active learning priorities', description: 'Batch update review queue priorities from AI service' })
  @Post('internal/active-learning-priorities')
  async setBulkPriorities(@Body() body: SetBulkActiveLearningPrioritiesDto) {
    return this.reviewsService.setBulkActiveLearningPriorities(body.items);
  }

  @Public()
  @UseGuards(InternalTokenGuard)
  @ApiOperation({ summary: 'Internal list verified candidates for AI training sync', description: 'Returns verified traffic signs mapped to origin candidate_id and crop s3_key' })
  @Get('internal/verified-candidates')
  async getInternalVerifiedCandidates() {
    return this.reviewsService.getInternalVerifiedCandidates();
  }

  @ApiBearerAuth()
  @Roles('REVIEWER', 'ADMIN')
  @ApiOperation({ summary: 'Cast vote on candidate sign', description: 'Submit confirmation or correction vote for a traffic sign candidate' })
  @Post(':candidateId/vote')
  async vote(@CurrentUser() user: any, @Param('candidateId', ParseUUIDPipe) candidateId: string, @Body() dto: VoteDto) {
    return this.reviewsService.vote(user.id, candidateId, dto);
  }

  @ApiBearerAuth()
  @Roles('REVIEWER', 'ADMIN')
  @ApiOperation({
    summary: 'Update vote before consensus',
    description: 'Allows reviewer to update their vote on a pending candidate within the configured time window.',
  })
  @Put(':candidateId/vote')
  async updateVote(
    @CurrentUser() user: any,
    @Param('candidateId', ParseUUIDPipe) candidateId: string,
    @Body() dto: UpdateVoteDto,
  ) {
    return this.reviewsService.updateVote(candidateId, user.id, dto);
  }

  @ApiBearerAuth()
  @Roles('REVIEWER', 'ADMIN')
  @ApiOperation({
    summary: 'Update vote before consensus (candidates alias path)',
    description: 'Allows reviewer to update their vote on a pending candidate within the configured time window.',
  })
  @Put('candidates/:candidateId/vote')
  async updateCandidateVote(
    @CurrentUser() user: any,
    @Param('candidateId', ParseUUIDPipe) candidateId: string,
    @Body() dto: UpdateVoteDto,
  ) {
    return this.reviewsService.updateVote(candidateId, user.id, dto);
  }
}
