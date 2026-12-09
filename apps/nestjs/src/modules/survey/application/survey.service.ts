import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'crypto';
import * as sharpNs from 'sharp';
const sharp = ((sharpNs as any).default ?? sharpNs) as typeof sharpNs.default;
import { DataSource, EntityManager, MoreThanOrEqual, Repository } from 'typeorm';
import {
  MediaFileType,
  SubmissionMediaFile,
} from '../infrastructure/persistence/submission-media-file.entity';
import {
  SubmissionStatus,
  SurveySubmission,
} from '../infrastructure/persistence/survey-submission.entity';
import {
  CoordinateSource,
  CorrectionRequirementCode,
  MEDIA_SIZE_LIMITS,
  MAX_CHUNK_SIZE_BYTES,
  MAX_CHUNKS_PER_SESSION,
  REJECTED_VALIDATION_CODES,
  SUBMISSION_TYPE_CONTRACTS,
  SubmissionContractIssue,
  SubmissionType,
  SubmissionValidationCode,
} from '../domain/submission-contract';
import {
  decodeMedia,
  parseGpx,
  validateFileSignature,
  validateGpxAndTrajectory,
} from '../domain/media-validator';
import { UploadChunk } from '../infrastructure/persistence/upload-chunk.entity';
import { UploadSession, UploadStatus } from '../infrastructure/persistence/upload-session.entity';
import { SubmissionStatusHistory } from '../infrastructure/persistence/submission-status-history.entity';
import { SurveyorProfile } from '../infrastructure/persistence/surveyor-profile.entity';
import { UnverifiedSignCandidate, CandidateStatus, SpatialConfidenceLevel } from '../infrastructure/persistence/unverified-sign-candidate.entity';
import { ModerationCase, ModerationStatus, ModerationType } from '../../moderation/infrastructure/persistence/moderation-case.entity';
import { SurveyorReputationHistory } from '../infrastructure/persistence/surveyor-reputation-history.entity';
import {
  BoundingBoxDto,
  ManualAnnotationItemDto,
  SubmitManualAnnotationDto,
  ConfirmNegativeSubmissionDto,
} from '../presentation/dto/manual-annotation.dto';
import { SystemParametersService } from '../../system-parameters/system-parameters.service';
import { DailyTask } from '../../daily-tasks/daily-task.entity';
import { RevalidationTask } from '../../revalidation/infrastructure/persistence/revalidation-task.entity';
import { TransactionType } from '../../wallet/infrastructure/persistence/credit-transaction.entity';
import { NotificationsService } from '../../notifications/notifications.service';
import { MinioStorageService, STM_BUCKETS } from '../../../integrations/minio/minio-storage.service';
import type { StoredObjectReference } from '../../../integrations/minio/minio-storage.service';
import { WalletService } from '../../wallet/application/wallet.service';
import { DailyTasksService } from '../../daily-tasks/daily-tasks.service';
import { InitializeUploadDto } from '../presentation/dto/initialize-upload.dto';
import { UploadChunkBodyDto } from '../presentation/dto/upload-chunk.dto';
import { CreateSubmissionDto } from '../presentation/dto/create-submission.dto';
import { UpdateSubmissionDto } from '../presentation/dto/update-submission.dto';
import { CreateFrameBatchSessionDto } from '../presentation/dto/create-frame-batch.dto';
import {
  bearingToCardinalDirection,
  cardinalDirectionToBearing,
  normalizeCardinalDirection,
} from '../../sign-map/domain/cardinal-direction';
@Injectable()
export class SurveyService {
  private readonly logger = new Logger(SurveyService.name);
  constructor(
    @InjectRepository(UploadSession) private readonly sessionRepo: Repository<UploadSession>,
    @InjectRepository(UploadChunk) private readonly chunkRepo: Repository<UploadChunk>,
    @InjectRepository(SurveySubmission) private readonly submissionRepo: Repository<SurveySubmission>,
    private readonly storageService: MinioStorageService,
    private readonly dataSource: DataSource,
    private readonly walletService: WalletService,
    private readonly notificationsService: NotificationsService,
    @Optional() private readonly dailyTasksService?: DailyTasksService,
    @Optional()
    @InjectRepository(SubmissionStatusHistory)
    private readonly statusHistoryRepo?: Repository<SubmissionStatusHistory>,
    @Optional()
    @InjectRepository(SurveyorProfile)
    private readonly surveyorProfileRepo?: Repository<SurveyorProfile>,
    @Optional()
    @InjectRepository(SubmissionMediaFile)
    private readonly mediaFileRepo?: Repository<SubmissionMediaFile>,
    @Optional()
    @InjectRepository(UnverifiedSignCandidate)
    private readonly candidateRepo?: Repository<UnverifiedSignCandidate>,
    @Optional()
    @InjectRepository(ModerationCase)
    private readonly moderationCaseRepo?: Repository<ModerationCase>,
    @Optional()
    @InjectRepository(SurveyorReputationHistory)
    private readonly surveyorReputationRepo?: Repository<SurveyorReputationHistory>,
    @Optional()
    private readonly paramService?: SystemParametersService,
  ) {}

  private validateCapturedAt(capturedAt: string) {
    const captured = new Date(capturedAt);
    if (Number.isNaN(captured.getTime())) {
      throw new BadRequestException('capturedAt must be a valid ISO8601 date string');
    }
    if (captured.getTime() > Date.now() + 5 * 60 * 1000) {
      throw new BadRequestException('capturedAt cannot be more than five minutes in the future');
    }
    if (captured.getTime() < Date.now() - 30 * 86400 * 1000) {
      throw new BadRequestException('capturedAt cannot be older than 30 days');
    }
  }

  private validateCoordinates(latitude?: number, longitude?: number) {
    if (latitude !== undefined && longitude !== undefined) {
      const inVietnam = latitude >= 6.5 && latitude <= 23.39 && longitude >= 102.14 && longitude <= 117.8;
      if (!inVietnam) {
        throw new BadRequestException('Coordinates fall outside Vietnam territory bounds (lat: 6.5-23.39, lon: 102.14-117.8)');
      }
    }
  }

  async createSubmission(userId: string, dto: CreateSubmissionDto) {
    const idempotencyKey = dto.idempotencyKey?.trim() || null;
    if (idempotencyKey) {
      const existing = await this.submissionRepo.findOne({
        where: { surveyorId: userId, idempotencyKey },
      });
      if (existing) return this.submissionResponse(existing);
    }
    this.validateCapturedAt(dto.capturedAt);
    this.validateCoordinates(dto.latitude, dto.longitude);

    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const countToday = await this.submissionRepo.count({
      where: {
        surveyorId: userId,
        createdAt: MoreThanOrEqual(startOfDay),
      } as any,
    });
    if (countToday >= 30) {
      throw new BadRequestException('Daily submission quota exceeded (maximum 30 submissions per day). Please try again tomorrow.');
    }

    let formattedNote = dto.note ?? null;
    if (dto.latitude !== undefined && dto.longitude !== undefined) {
      formattedNote = `GPS: ${dto.latitude}, ${dto.longitude}${dto.note ? '\n' + dto.note : ''}`;
    }
    const submission = this.submissionRepo.create({
      surveyorId: userId,
      submissionType: dto.submissionType,
      status: SubmissionStatus.DRAFT,
      capturedAt: new Date(dto.capturedAt),
      coordinateSource: dto.coordinateSource,
      cameraProfileId: dto.cameraProfileId ?? null,
      cardinalDirection: normalizeCardinalDirection(dto.cardinalDirection),
      note: formattedNote,
      validationErrors: [],
      correctionRequirements: [],
      idempotencyKey,
    });
    let saved: SurveySubmission;
    try {
      saved = await this.submissionRepo.save(submission);
    } catch (error: any) {
      if (error?.code !== '23505' || !idempotencyKey) throw error;
      const existing = await this.submissionRepo.findOne({
        where: { surveyorId: userId, idempotencyKey },
      });
      if (!existing) throw error;
      return this.submissionResponse(existing);
    }
    await this.recordStatusChange(saved.id, null, SubmissionStatus.DRAFT, 'Submission created');
    return this.submissionResponse(saved);
  }

  async updateSubmission(userId: string, submissionId: string, dto: UpdateSubmissionDto) {
    const submission = await this.findOwnedSubmission(userId, submissionId);
    this.assertEditableSubmission(submission);

    if (dto.capturedAt !== undefined) {
      this.validateCapturedAt(dto.capturedAt);
      submission.capturedAt = new Date(dto.capturedAt);
    }
    if (dto.coordinateSource !== undefined) submission.coordinateSource = dto.coordinateSource;
    if (dto.cameraProfileId !== undefined) submission.cameraProfileId = dto.cameraProfileId;
    if (dto.cardinalDirection !== undefined) {
      submission.cardinalDirection =
        dto.cardinalDirection === null
          ? null
          : normalizeCardinalDirection(dto.cardinalDirection);
    }

    if (dto.latitude !== undefined && dto.longitude !== undefined) {
      this.validateCoordinates(dto.latitude, dto.longitude);
      const existingUserNote = dto.note !== undefined
        ? dto.note
        : (submission.note?.match(/^GPS:\s*[-\d.]+,\s*[-\d.]+(?:\n([\s\S]*))?$/)?.[1] ?? submission.note ?? '');
      submission.note = `GPS: ${dto.latitude}, ${dto.longitude}${existingUserNote ? '\n' + existingUserNote : ''}`;
    } else if (dto.note !== undefined) {
      const match = submission.note?.match(/^(GPS:\s*[-\d.]+,\s*[-\d.]+)(?:\n[\s\S]*)?$/);
      if (match) {
        submission.note = `${match[1]}${dto.note ? '\n' + dto.note : ''}`;
      } else {
        submission.note = dto.note;
      }
    }

    const saved = await this.submissionRepo.save(submission);
    return this.submissionResponse(saved);
  }

  async createFrameBatchSession(userId: string, dto: CreateFrameBatchSessionDto) {
    this.validateCapturedAt(dto.capturedAt);
    if (!dto.frames || dto.frames.length === 0) {
      throw new BadRequestException('At least one frame is required in a frame batch session');
    }

    const firstFrame = dto.frames[0];
    this.validateCoordinates(firstFrame.latitude, firstFrame.longitude);

    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const countToday = await this.submissionRepo.count({
      where: {
        surveyorId: userId,
        createdAt: MoreThanOrEqual(startOfDay),
      } as any,
    });
    if (countToday >= 30) {
      throw new BadRequestException('Daily submission quota exceeded (maximum 30 submissions per day). Please try again tomorrow.');
    }

    const sortedFrames = [...dto.frames].sort((a, b) => a.frameIndex - b.frameIndex);
    const firstSortedFrame = sortedFrames[0];
    const resolvedCardinalDirection =
      normalizeCardinalDirection(dto.cardinalDirection) ??
      normalizeCardinalDirection(firstSortedFrame?.cardinalDirection) ??
      bearingToCardinalDirection(firstSortedFrame?.bearing);
    const formattedNote = `GPS: ${firstFrame.latitude}, ${firstFrame.longitude}\n[FrameBatch: ${sortedFrames.length} frames, fps=${dto.fps ?? 5}]${dto.note ? '\n' + dto.note : ''}`;

    return this.dataSource.transaction(async (manager) => {
      const submission = manager.create(SurveySubmission, {
        surveyorId: userId,
        submissionType: SubmissionType.FRAME_BATCH,
        status: SubmissionStatus.DRAFT,
        capturedAt: new Date(dto.capturedAt),
        coordinateSource: dto.coordinateSource ?? CoordinateSource.DEVICE_GPS,
        cameraProfileId: dto.cameraProfileId ?? null,
        cardinalDirection: resolvedCardinalDirection,
        note: formattedNote,
        validationErrors: [],
        correctionRequirements: [],
      });
      const savedSubmission = await manager.save(SurveySubmission, submission);

      const manifestPayload = {
        submissionId: savedSubmission.id,
        fps: dto.fps ?? 5.0,
        totalFrames: sortedFrames.length,
        frames: sortedFrames,
      };
      const manifestJson = JSON.stringify(manifestPayload, null, 2);
      const manifestBuffer = Buffer.from(manifestJson, 'utf-8');
      const manifestChecksum = createHash('sha256').update(manifestBuffer).digest('hex');

      const bucket = this.storageService.bucketForMediaType(MediaFileType.FRAME_SEQUENCE);
      const objectName = `uploads/${userId}/${savedSubmission.id}/frame_manifest.json`;
      const storageKey = `${bucket}/${objectName}`;

      try {
        await this.storageService.putObject(bucket, objectName, manifestBuffer, 'application/json');
      } catch (err: any) {
        this.logger.warn(`Failed to store frame manifest in MinIO: ${err?.message}`);
      }

      const session = manager.create(UploadSession, {
        submissionId: savedSubmission.id,
        userId,
        originalFilename: 'frame_manifest.json',
        mediaType: MediaFileType.FRAME_SEQUENCE,
        totalSizeBytes: String(manifestBuffer.length),
        totalChunks: 1,
        receivedChunks: 1,
        storageKey,
        checksumExpected: manifestChecksum,
        status: UploadStatus.COMPLETED,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      } as any);
      const savedSession = await manager.save(UploadSession, session) as unknown as UploadSession;

      const media = manager.create(SubmissionMediaFile, {
        submissionId: savedSubmission.id,
        uploadSessionId: savedSession.id,
        mediaType: MediaFileType.FRAME_SEQUENCE,
        fileUrl: storageKey,
        fileSizeBytes: String(manifestBuffer.length),
        durationSeconds: sortedFrames.length / (dto.fps ?? 5.0),
        checksum: manifestChecksum,
      });
      const savedMedia = await manager.save(SubmissionMediaFile, media);

      if (typeof manager.getRepository === 'function') {
        const historyRepo = manager.getRepository(SubmissionStatusHistory);
        await historyRepo.save(
          historyRepo.create({
            submissionId: savedSubmission.id,
            oldStatus: null,
            newStatus: SubmissionStatus.DRAFT,
            note: 'Frame batch submission session created',
          }),
        );
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await manager.query(
          'INSERT INTO submission_status_history (submission_id, old_status, new_status, note) VALUES ($1, NULL, $2::submission_status, $3)',
          [savedSubmission.id, SubmissionStatus.DRAFT, 'Frame batch submission session created'],
        );
      }

      return {
        sessionId: savedSession.id,
        submissionId: savedSubmission.id,
        mediaFileId: savedMedia.id,
        totalFrames: sortedFrames.length,
        fps: dto.fps ?? 5.0,
        status: savedSubmission.status,
        submission: this.submissionResponse(savedSubmission),
      };
    });
  }

  async initialize(userId: string, submissionId: string, dto: InitializeUploadDto) {
    const submission = await this.findOwnedSubmission(userId, submissionId);
    this.assertEditableSubmission(submission);
    const contract = SUBMISSION_TYPE_CONTRACTS[submission.submissionType];
    if (!contract.requiredMediaTypes.includes(dto.mediaType)) {
      throw new BadRequestException(
        `${dto.mediaType} media is not accepted for ${submission.submissionType}`,
      );
    }

    const limits = MEDIA_SIZE_LIMITS[dto.mediaType];
    let maxAllowedBytes = limits.maxBytes;
    if (this.paramService) {
      if (dto.mediaType === MediaFileType.IMAGE) {
        const mb = await this.paramService.getNumber('survey.max_image_size_mb', 50);
        maxAllowedBytes = mb * 1024 * 1024;
      } else if (dto.mediaType === MediaFileType.VIDEO) {
        const mb = await this.paramService.getNumber('survey.max_video_size_mb', 2048);
        maxAllowedBytes = mb * 1024 * 1024;
      } else if (dto.mediaType === MediaFileType.GPX) {
        const mb = await this.paramService.getNumber('survey.max_gpx_size_mb', 20);
        maxAllowedBytes = mb * 1024 * 1024;
      }
    }

    let maxChunkBytes = MAX_CHUNK_SIZE_BYTES;
    if (this.paramService) {
      const chunkMb = await this.paramService.getNumber('survey.max_chunk_size_mb', 50);
      maxChunkBytes = chunkMb * 1024 * 1024;
    }

    if (dto.totalSizeBytes <= 0 || dto.totalSizeBytes > maxAllowedBytes) {
      throw new BadRequestException(
        `Total file size ${dto.totalSizeBytes} bytes is invalid for ${dto.mediaType}. Allowed range: 1 to ${maxAllowedBytes} bytes.`,
      );
    }
    if (dto.totalChunks < 1 || dto.totalChunks > MAX_CHUNKS_PER_SESSION) {
      throw new BadRequestException(
        `Total chunks ${dto.totalChunks} is invalid. Allowed range: 1 to ${MAX_CHUNKS_PER_SESSION}.`,
      );
    }
    if (dto.totalSizeBytes > dto.totalChunks * maxChunkBytes) {
      throw new BadRequestException(
        `Total file size cannot exceed totalChunks * ${maxChunkBytes} bytes.`,
      );
    }

    const idempotencyKey = dto.idempotencyKey?.trim() || null;
    if (idempotencyKey) {
      const existing = await this.sessionRepo.findOne({
        where: { userId, idempotencyKey },
      });
      if (existing) {
        if (existing.submissionId !== submissionId) {
          throw new ConflictException('Idempotency key is already used for another upload session');
        }
        return this.uploadSessionResponse(existing);
      }
    }

    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const session = this.sessionRepo.create({ submissionId, userId, originalFilename: dto.originalFilename, mediaType: dto.mediaType, totalSizeBytes: String(dto.totalSizeBytes), totalChunks: dto.totalChunks, receivedChunks: 0, checksumExpected: dto.checksumExpected ?? null, status: UploadStatus.INITIATED, expiresAt, idempotencyKey } as any);
    let saved: UploadSession;
    try {
      saved = await this.sessionRepo.save(session) as unknown as UploadSession;
    } catch (error: any) {
      if (error?.code !== '23505' || !idempotencyKey) throw error;
      const existing = await this.sessionRepo.findOne({ where: { userId, idempotencyKey } });
      if (!existing) throw error;
      if (existing.submissionId !== submissionId) {
        throw new ConflictException('Idempotency key is already used for another upload session');
      }
      return this.uploadSessionResponse(existing);
    }
    return this.uploadSessionResponse(saved);
  }

  private uploadSessionResponse(session: UploadSession) {
    return { sessionId: session.id, submissionId: session.submissionId, originalFilename: session.originalFilename, mediaType: session.mediaType, totalSizeBytes: session.totalSizeBytes, totalChunks: session.totalChunks, receivedChunks: session.receivedChunks, status: session.status, expiresAt: session.expiresAt, createdAt: session.createdAt };
  }
  async uploadChunk(userId: string, sessionId: string, body: UploadChunkBodyDto, file: Express.Multer.File) {
    if (!file) throw new BadRequestException('File chunk (form field "file") is required');
    if (file.size === 0) throw new BadRequestException('File chunk cannot be empty');
    if (file.size > MAX_CHUNK_SIZE_BYTES) {
      throw new BadRequestException(`Chunk size ${file.size} exceeds maximum allowed size of ${MAX_CHUNK_SIZE_BYTES} bytes`);
    }

    const session = await this.sessionRepo.findOne({ where: { id: sessionId } });
    if (!session) throw new NotFoundException('Upload session ' + sessionId + ' not found');
    if (session.userId !== userId) throw new BadRequestException('Session does not belong to the authenticated user');
    if (file.size > Number(session.totalSizeBytes)) {
      throw new BadRequestException('Chunk size exceeds total declared file size');
    }
    const submission = await this.findOwnedSubmission(userId, session.submissionId);
    this.assertEditableSubmission(submission);
    if (session.status === UploadStatus.COMPLETED) throw new BadRequestException('Upload session already completed');
    if (session.status === UploadStatus.ASSEMBLING) throw new ConflictException('Upload session is being completed');
    if (session.status === UploadStatus.EXPIRED) throw new BadRequestException('Upload session has expired');
    if (session.status === UploadStatus.FAILED) throw new BadRequestException('Upload session is in FAILED state');
    if (session.expiresAt && new Date(session.expiresAt).getTime() < Date.now()) { await this.sessionRepo.update(session.id, { status: UploadStatus.EXPIRED } as any); throw new BadRequestException('Upload session has expired'); }
    const { chunkIndex } = body;
    if (chunkIndex < 0 || chunkIndex >= session.totalChunks) throw new BadRequestException('chunkIndex ' + chunkIndex + ' is out of range (totalChunks=' + session.totalChunks + ')');
    const chunkChecksum = createHash('sha256').update(file.buffer).digest('hex');
    if (body.checksum && this.normalizeChecksum(body.checksum) !== chunkChecksum) {
      throw new BadRequestException('Chunk checksum does not match uploaded content');
    }
    const existing = await this.chunkRepo.findOne({ where: { sessionId: session.id, chunkIndex } });
    if (existing) {
      if (existing.sizeBytes !== file.size || existing.checksum !== chunkChecksum) {
        throw new ConflictException('Chunk ' + chunkIndex + ' already received with different content');
      }
      const receivedChunks = await this.chunkRepo.count({ where: { sessionId: session.id } });
      return {
        sessionId: session.id,
        chunkIndex,
        storageKey: existing.storageKey,
        sizeBytes: existing.sizeBytes,
        receivedChunks,
        totalChunks: session.totalChunks,
        status: session.status,
        readyToComplete: receivedChunks === session.totalChunks,
        isComplete: false,
        submissionId: session.submissionId,
      };
    }
    const bucket = this.storageService.bucketForMediaType(session.mediaType);
    // Include the checksum so concurrent retries with different content cannot
    // overwrite an object that another request has already persisted.
    const storageKey = 'chunks/' + userId + '/' + sessionId + '/' + String(chunkIndex).padStart(6, '0') + '-' + chunkChecksum;
    try { await this.storageService.putObject(bucket, storageKey, file.buffer, file.mimetype); } catch (err: any) { throw new BadRequestException('Failed to store chunk ' + chunkIndex + ': ' + (err?.message ?? 'unknown storage error')); }
    const chunk: UploadChunk = this.chunkRepo.create({ sessionId: session.id, chunkIndex, sizeBytes: file.size, storageKey: bucket + '/' + storageKey, checksum: chunkChecksum } as unknown as UploadChunk);
    try {
      await this.chunkRepo.save(chunk);
    } catch (error: any) {
      if (error?.code !== '23505') throw error;
      const concurrent = await this.chunkRepo.findOne({ where: { sessionId: session.id, chunkIndex } });
      if (!concurrent) throw error;
      if (concurrent.sizeBytes !== file.size || concurrent.checksum !== chunkChecksum) {
        if (concurrent.storageKey !== chunk.storageKey) {
          await this.storageService.removeObject({ bucket, objectName: storageKey }).catch(() => undefined);
        }
        throw new ConflictException('Chunk ' + chunkIndex + ' already received with different content');
      }
      const receivedChunks = await this.chunkRepo.count({ where: { sessionId: session.id } });
      return {
        sessionId: session.id,
        chunkIndex,
        storageKey: concurrent.storageKey,
        sizeBytes: concurrent.sizeBytes,
        receivedChunks,
        totalChunks: session.totalChunks,
        status: session.status,
        readyToComplete: receivedChunks === session.totalChunks,
        isComplete: false,
        submissionId: session.submissionId,
      };
    }
    const newReceived = await this.chunkRepo.count({ where: { sessionId: session.id } });
    await this.sessionRepo.update(session.id, {
      receivedChunks: newReceived,
      status: UploadStatus.UPLOADING,
    } as any);

    const updated = await this.sessionRepo.findOne({ where: { id: sessionId } });
    return { sessionId: updated!.id, chunkIndex, storageKey: chunk.storageKey, sizeBytes: chunk.sizeBytes, receivedChunks: updated!.receivedChunks, totalChunks: updated!.totalChunks, status: updated!.status, readyToComplete: updated!.receivedChunks === updated!.totalChunks, isComplete: false, submissionId: updated!.submissionId };
  }

  async completeUpload(userId: string, sessionId: string) {
    let chunkObjects: StoredObjectReference[] = [];
    let finalObject: StoredObjectReference | undefined;
    let result: {
      sessionId: string;
      submissionId: string;
      mediaFileId: string;
      status: UploadStatus;
      submissionStatus: SubmissionStatus;
      storageKey: string | null;
      sizeBytes: number;
      checksum: string | null;
    };

    try {
      result = await this.dataSource.transaction(async (manager) => {
      const session = await manager.findOne(UploadSession, {
        where: { id: sessionId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!session) throw new NotFoundException('Upload session ' + sessionId + ' not found');
      if (session.userId !== userId) throw new BadRequestException('Session does not belong to the authenticated user');

      if (session.status === UploadStatus.COMPLETED) {
        return this.completedUploadResult(manager, session);
      }

      const submission = await manager.findOne(SurveySubmission, {
        where: { id: session.submissionId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!submission) throw new ConflictException('Upload session has no valid submission');
      this.assertEditableSubmission(submission);

      if (session.status === UploadStatus.EXPIRED) throw new BadRequestException('Upload session has expired');
      if (session.status === UploadStatus.FAILED) throw new BadRequestException('Upload session is in FAILED state');
      if (session.expiresAt && new Date(session.expiresAt).getTime() < Date.now()) {
        session.status = UploadStatus.EXPIRED;
        await manager.save(UploadSession, session);
        throw new BadRequestException('Upload session has expired');
      }

      const chunks = await manager.find(UploadChunk, {
        where: { sessionId: session.id },
        order: { chunkIndex: 'ASC' },
      });
      this.validateChunks(session, chunks);

      session.status = UploadStatus.ASSEMBLING;
      await manager.save(UploadSession, session);

      chunkObjects = chunks.map((chunk) => this.parseStorageKey(chunk.storageKey));
      finalObject = {
        bucket: this.storageService.bucketForMediaType(session.mediaType),
        objectName: this.finalObjectName(session),
      };
      const expectedSizeBytes = Number(session.totalSizeBytes);
      const assembled = await this.storageService.assembleObjects(
        finalObject,
        chunkObjects,
        expectedSizeBytes,
        this.contentTypeFor(session),
      );

      if (assembled.sizeBytes !== expectedSizeBytes) {
        throw new BadRequestException(
          `Assembled file size ${assembled.sizeBytes} does not match expected size ${expectedSizeBytes}`,
        );
      }
      if (
        session.checksumExpected &&
        this.normalizeChecksum(session.checksumExpected) !== assembled.checksum
      ) {
        throw new BadRequestException('Assembled file checksum does not match expected checksum');
      }

      const storageKey = finalObject.bucket + '/' + finalObject.objectName;
      const media = manager.create(SubmissionMediaFile, {
        submissionId: submission.id,
        uploadSessionId: session.id,
        mediaType: session.mediaType,
        fileUrl: storageKey,
        fileSizeBytes: String(assembled.sizeBytes),
        durationSeconds: null,
        checksum: assembled.checksum,
      });
      const savedMedia = await manager.save(SubmissionMediaFile, media);

      session.receivedChunks = chunks.length;
      session.storageKey = storageKey;
      session.status = UploadStatus.COMPLETED;
      await manager.save(UploadSession, session);

      return {
        sessionId: session.id,
        submissionId: submission.id,
        mediaFileId: savedMedia.id,
        status: session.status,
        submissionStatus: submission.status,
        storageKey,
        sizeBytes: assembled.sizeBytes,
        checksum: assembled.checksum,
      };
      });
    } catch (error) {
      if (finalObject) await this.removeFinalObject(finalObject);
      throw error;
    }

    if (chunkObjects.length > 0 && finalObject) {
      try {
        await this.storageService.removeObjects(chunkObjects);
      } catch (error: any) {
        this.logger.warn('chunk cleanup failed for session ' + sessionId + ': ' + error?.message);
      }
    }

    return result;
  }

  private async completedUploadResult(manager: EntityManager, session: UploadSession) {
    if (!session.submissionId) {
      throw new ConflictException('Completed upload session has no linked submission');
    }
    const submission = await manager.findOne(SurveySubmission, {
      where: { id: session.submissionId },
    });
    const media = await manager.findOne(SubmissionMediaFile, {
      where: [
        { uploadSessionId: session.id },
        { submissionId: session.submissionId, mediaType: session.mediaType },
      ],
    });
    if (!submission || !media) {
      throw new ConflictException('Completed upload session is missing submission data');
    }
    return {
      sessionId: session.id,
      submissionId: submission.id,
      mediaFileId: media.id,
      status: session.status,
      submissionStatus: submission.status,
      storageKey: session.storageKey,
      sizeBytes: Number(media.fileSizeBytes),
      checksum: media.checksum,
    };
  }

  private validateChunks(session: UploadSession, chunks: UploadChunk[]) {
    if (chunks.length !== session.totalChunks) {
      throw new BadRequestException(
        `Upload is incomplete: received ${chunks.length} of ${session.totalChunks} chunks`,
      );
    }
    for (let index = 0; index < chunks.length; index += 1) {
      if (chunks[index].chunkIndex !== index) {
        throw new BadRequestException('Upload is incomplete: missing chunk ' + index);
      }
    }
    const uploadedSize = chunks.reduce((total, chunk) => total + chunk.sizeBytes, 0);
    if (uploadedSize !== Number(session.totalSizeBytes)) {
      throw new BadRequestException(
        `Uploaded chunk size ${uploadedSize} does not match expected size ${session.totalSizeBytes}`,
      );
    }
  }

  private parseStorageKey(storageKey: string): StoredObjectReference {
    const separator = storageKey.indexOf('/');
    if (separator <= 0 || separator === storageKey.length - 1) {
      throw new BadRequestException('Invalid chunk storage key');
    }
    return { bucket: storageKey.slice(0, separator), objectName: storageKey.slice(separator + 1) };
  }

  private finalObjectName(session: UploadSession): string {
    const filename = session.originalFilename.replace(/[^a-zA-Z0-9._-]/g, '_');
    return `uploads/${session.userId}/${session.submissionId}/${session.id}/${filename || 'upload'}`;
  }

  private contentTypeFor(session: UploadSession): string {
    if (session.mediaType === MediaFileType.IMAGE) {
      const extension = session.originalFilename.toLowerCase().split('.').pop();
      if (extension === 'png') return 'image/png';
      if (extension === 'webp') return 'image/webp';
      if (extension === 'heic' || extension === 'heif') return 'image/heic';
      return 'image/jpeg';
    }
    if (session.mediaType === MediaFileType.GPX) return 'application/gpx+xml';
    return 'video/mp4';
  }

  private normalizeChecksum(checksum: string): string {
    return checksum.toLowerCase().replace(/^sha-?256:/, '');
  }

  private async removeFinalObject(reference: StoredObjectReference) {
    try {
      await this.storageService.removeObject(reference);
    } catch (error: any) {
      this.logger.warn('assembled object cleanup failed: ' + error?.message);
    }
  }

  async submitSubmission(userId: string, submissionId: string) {
    return this.dataSource.transaction(async (manager) => {
      const submission = await manager.findOne(SurveySubmission, {
        where: { id: submissionId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!submission) throw new NotFoundException('SurveySubmission ' + submissionId + ' not found');
      if (submission.surveyorId !== userId) {
        throw new BadRequestException('Submission does not belong to the authenticated user');
      }
      this.assertEditableSubmission(submission);

      const mediaFiles = await manager.find(SubmissionMediaFile, {
        where: { submissionId },
        order: { uploadedAt: 'ASC' },
      });
      const uploadSessions = await manager.find(UploadSession, {
        where: { submissionId },
        order: { createdAt: 'ASC' },
      });
      const { validationErrors, correctionRequirements } = this.validateSubmissionContract(
        submission,
        mediaFiles,
        uploadSessions,
      );

      if (mediaFiles.length > 0) {
        const mediaValidation = await this.validateMediaFiles(submission, mediaFiles, manager);
        validationErrors.push(...mediaValidation.validationErrors);
        correctionRequirements.push(...mediaValidation.correctionRequirements);
      }

      const oldStatus = submission.status;
      const accepted = validationErrors.length === 0;
      const hasUnrepairableError = validationErrors.some((err) =>
        REJECTED_VALIDATION_CODES.has(err.code),
      );

      submission.validationErrors = validationErrors;
      submission.correctionRequirements = correctionRequirements;
      submission.status = accepted
        ? SubmissionStatus.QUEUED
        : hasUnrepairableError
          ? SubmissionStatus.REJECTED
          : SubmissionStatus.PENDING_CORRECTION;
      const saved = await manager.save(SurveySubmission, submission);
      const historyNote = accepted
        ? 'Submission contract validated'
        : hasUnrepairableError
          ? 'Submission rejected: invalid file format or corrupted media'
          : 'Submission requires correction';

      if (typeof manager.getRepository === 'function') {
        const historyRepo = manager.getRepository(SubmissionStatusHistory);
        await historyRepo.save(
          historyRepo.create({
            submissionId: saved.id,
            oldStatus,
            newStatus: saved.status,
            note: historyNote,
          }),
        );
      } else if (typeof manager.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await manager.query(
          'INSERT INTO submission_status_history (submission_id, old_status, new_status, note) VALUES ($1, $2::submission_status, $3::submission_status, $4)',
          [saved.id, oldStatus, saved.status, historyNote],
        );
      }

      if (accepted && this.dailyTasksService) {
        this.dailyTasksService.recordProgress(userId, 'SURVEY', 1).catch(() => {});
      }

      return {
        accepted,
        submission: this.submissionResponse(saved),
        mediaFiles,
        uploadSessions,
      };
    });
  }

  private async validateMediaFiles(
    submission: SurveySubmission,
    mediaFiles: SubmissionMediaFile[],
    manager: EntityManager,
  ): Promise<{
    validationErrors: SubmissionContractIssue[];
    correctionRequirements: SubmissionContractIssue[];
  }> {
    const validationErrors: SubmissionContractIssue[] = [];
    const correctionRequirements: SubmissionContractIssue[] = [];

    for (const mediaFile of mediaFiles) {
      if (!mediaFile.fileUrl) continue;

      let ref: StoredObjectReference;
      try {
        ref = this.parseStorageKey(mediaFile.fileUrl);
      } catch {
        continue;
      }

      let buffer: Buffer;
      try {
        if (!this.storageService.getObjectBuffer) {
          continue;
        }
        buffer = await this.storageService.getObjectBuffer(ref, 2 * 1024 * 1024);
      } catch (err: any) {
        this.logger.warn(`Failed to read media from storage [${mediaFile.fileUrl}]: ${err?.message}`);
        validationErrors.push({
          code: SubmissionValidationCode.CORRUPTED_FILE,
          field: 'mediaFiles',
          mediaType: mediaFile.mediaType,
          message: `Media file could not be read from storage: ${err?.message ?? 'unknown error'}`,
        });
        correctionRequirements.push({
          code: CorrectionRequirementCode.REPLACE_FILE,
          field: 'mediaFiles',
          mediaType: mediaFile.mediaType,
          message: `Re-upload the missing or corrupted ${mediaFile.mediaType} file`,
        });
        continue;
      }

      if (!buffer || buffer.length === 0) {
        validationErrors.push({
          code: SubmissionValidationCode.CORRUPTED_FILE,
          field: 'mediaFiles',
          mediaType: mediaFile.mediaType,
          message: `Media file ${mediaFile.fileUrl} is empty`,
        });
        correctionRequirements.push({
          code: CorrectionRequirementCode.REPLACE_FILE,
          field: 'mediaFiles',
          mediaType: mediaFile.mediaType,
          message: `Re-upload the missing or corrupted ${mediaFile.mediaType} file`,
        });
        continue;
      }

      // 1. File Signature Check
      const sigResult = validateFileSignature(mediaFile.mediaType, buffer);
      if (!sigResult.valid) {
        validationErrors.push({
          code: SubmissionValidationCode.INVALID_FILE_SIGNATURE,
          field: 'mediaFiles',
          mediaType: mediaFile.mediaType,
          message: sigResult.error || `File signature mismatch for declared type ${mediaFile.mediaType}`,
        });
        correctionRequirements.push({
          code: CorrectionRequirementCode.REPLACE_FILE,
          field: 'mediaFiles',
          mediaType: mediaFile.mediaType,
          message: `Upload a valid ${mediaFile.mediaType} file matching accepted file signatures`,
        });
        continue;
      }

      // 2. Media Decoding Check
      const decodeResult = decodeMedia(mediaFile.mediaType, buffer);
      if (!decodeResult.valid) {
        validationErrors.push({
          code: SubmissionValidationCode.MEDIA_DECODE_FAILED,
          field: 'mediaFiles',
          mediaType: mediaFile.mediaType,
          message: decodeResult.error || `Media decoding failed for ${mediaFile.mediaType}`,
        });
        correctionRequirements.push({
          code: CorrectionRequirementCode.REPLACE_FILE,
          field: 'mediaFiles',
          mediaType: mediaFile.mediaType,
          message: `Upload an intact, decodable ${mediaFile.mediaType} file`,
        });
        continue;
      }

      if (decodeResult.durationSeconds && !mediaFile.durationSeconds) {
        mediaFile.durationSeconds = decodeResult.durationSeconds;
        await manager.save(SubmissionMediaFile, mediaFile);
      }

      if (mediaFile.mediaType === MediaFileType.VIDEO) {
        const effectiveDuration = decodeResult.durationSeconds ?? mediaFile.durationSeconds;
        const maxVideoDurationSeconds = this.paramService
          ? await this.paramService.getNumber('survey.max_video_duration_seconds', 900)
          : 900;
        if (
          effectiveDuration != null &&
          Number.isFinite(effectiveDuration) &&
          effectiveDuration > maxVideoDurationSeconds
        ) {
          validationErrors.push({
            code: SubmissionValidationCode.VIDEO_DURATION_EXCEEDED,
            field: 'mediaFiles',
            mediaType: MediaFileType.VIDEO,
            message: `Video duration (${Math.round(effectiveDuration)}s) exceeds maximum allowed limit of ${maxVideoDurationSeconds}s`,
          });
          correctionRequirements.push({
            code: CorrectionRequirementCode.REPLACE_FILE,
            field: 'mediaFiles',
            mediaType: MediaFileType.VIDEO,
            message: `Upload a video shorter than or equal to ${maxVideoDurationSeconds} seconds`,
          });
          continue;
        }
      }

      // 3. GPX Trajectory Parsing, GPS Validation & Timestamp-Range Matching
      if (mediaFile.mediaType === MediaFileType.GPX) {
        const gpxParsed = parseGpx(buffer);
        if (!gpxParsed.valid || !gpxParsed.result) {
          validationErrors.push({
            code: SubmissionValidationCode.MEDIA_DECODE_FAILED,
            field: 'mediaFiles',
            mediaType: MediaFileType.GPX,
            message: gpxParsed.error || 'GPX XML parsing failed',
          });
          correctionRequirements.push({
            code: CorrectionRequirementCode.REPLACE_FILE,
            field: 'mediaFiles',
            mediaType: MediaFileType.GPX,
            message: 'Upload a valid XML GPX file',
          });
          continue;
        }

        const gpxIssues = validateGpxAndTrajectory(gpxParsed.result, submission.capturedAt);
        validationErrors.push(...gpxIssues.validationErrors);
        correctionRequirements.push(...gpxIssues.correctionRequirements);
      }
    }

    return { validationErrors, correctionRequirements };
  }

  private validateSubmissionContract(
    submission: SurveySubmission,
    mediaFiles: SubmissionMediaFile[],
    uploadSessions: UploadSession[],
  ): {
    validationErrors: SubmissionContractIssue[];
    correctionRequirements: SubmissionContractIssue[];
  } {
    const validationErrors: SubmissionContractIssue[] = [];
    const correctionRequirements: SubmissionContractIssue[] = [];
    const contract = SUBMISSION_TYPE_CONTRACTS[submission.submissionType];
    const completedMedia = new Set(mediaFiles.map((media) => media.mediaType));

    for (const mediaType of contract.requiredMediaTypes) {
      if (completedMedia.has(mediaType)) continue;
      const hasIncompleteUpload = uploadSessions.some(
        (session) => session.mediaType === mediaType && session.status !== UploadStatus.COMPLETED,
      );
      validationErrors.push({
        code: hasIncompleteUpload
          ? SubmissionValidationCode.INCOMPLETE_UPLOAD
          : SubmissionValidationCode.MISSING_MEDIA,
        field: 'mediaFiles',
        mediaType,
        message: hasIncompleteUpload
          ? `${mediaType} upload has not completed`
          : `${mediaType} media is required for ${submission.submissionType}`,
      });
      correctionRequirements.push({
        code: hasIncompleteUpload
          ? CorrectionRequirementCode.COMPLETE_UPLOAD
          : CorrectionRequirementCode.UPLOAD_MEDIA,
        field: 'mediaFiles',
        mediaType,
        message: hasIncompleteUpload
          ? `Complete the ${mediaType} upload`
          : `Upload the required ${mediaType} media`,
      });
    }

    if (!contract.allowedCoordinateSources.includes(submission.coordinateSource)) {
      validationErrors.push({
        code: SubmissionValidationCode.INVALID_COORDINATE_SOURCE,
        field: 'coordinateSource',
        message: `${submission.coordinateSource} is not valid for ${submission.submissionType}`,
      });
      correctionRequirements.push({
        code: CorrectionRequirementCode.CHANGE_COORDINATE_SOURCE,
        field: 'coordinateSource',
        message: `Use one of: ${contract.allowedCoordinateSources.join(', ')}`,
      });
    }

    if (submission.capturedAt.getTime() > Date.now() + 5 * 60 * 1000) {
      validationErrors.push({
        code: SubmissionValidationCode.CAPTURE_TIME_IN_FUTURE,
        field: 'capturedAt',
        message: 'Capture time cannot be more than five minutes in the future',
      });
      correctionRequirements.push({
        code: CorrectionRequirementCode.CONFIRM_CAPTURE_TIME,
        field: 'capturedAt',
        message: 'Correct or confirm the media capture time',
      });
    }

    return { validationErrors, correctionRequirements };
  }

  private async findOwnedSubmission(userId: string, submissionId: string) {
    const submission = await this.submissionRepo.findOne({ where: { id: submissionId } });
    if (!submission) throw new NotFoundException('SurveySubmission ' + submissionId + ' not found');
    if (submission.surveyorId !== userId) {
      throw new BadRequestException('Submission does not belong to the authenticated user');
    }
    return submission;
  }

  private assertEditableSubmission(submission: SurveySubmission) {
    if (![SubmissionStatus.DRAFT, SubmissionStatus.PENDING_CORRECTION, SubmissionStatus.FAILED].includes(submission.status)) {
      throw new ConflictException(`Submission cannot be edited while status is ${submission.status}`);
    }
  }

  private submissionResponse(submission: SurveySubmission) {
    const contract = SUBMISSION_TYPE_CONTRACTS[submission.submissionType];
    let latitude: number | null = null;
    let longitude: number | null = null;
    let cleanNote = submission.note;
    if (submission.note) {
      const match = submission.note.match(/^GPS:\s*([-\d.]+),\s*([-\d.]+)(?:\n([\s\S]*))?$/);
      if (match) {
        latitude = parseFloat(match[1]);
        longitude = parseFloat(match[2]);
        cleanNote = match[3] ?? null;
      }
    }
    return {
      ...submission,
      note: cleanNote,
      latitude,
      longitude,
      cardinalDirection: submission.cardinalDirection ?? null,
      trafficDirectionDegrees: cardinalDirectionToBearing(submission.cardinalDirection),
      gpsCoordinates: latitude !== null && longitude !== null ? { latitude, longitude } : null,
      requiredMediaTypes: contract.requiredMediaTypes,
      allowedCoordinateSources: contract.allowedCoordinateSources,
      validationErrors: submission.validationErrors ?? [],
      correctionRequirements: submission.correctionRequirements ?? [],
    };
  }

  private async recordStatusChange(
    submissionId: string,
    oldStatus: SubmissionStatus | null,
    newStatus: SubmissionStatus,
    note: string,
  ) {
    try {
      if (this.statusHistoryRepo) {
        await this.statusHistoryRepo.save(
          this.statusHistoryRepo.create({
            submissionId,
            oldStatus: oldStatus ? String(oldStatus) : null,
            newStatus: String(newStatus),
            note,
          }),
        );
      } else if (typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await this.dataSource.query(
          'INSERT INTO submission_status_history (submission_id, old_status, new_status, note) VALUES ($1, $2::submission_status, $3::submission_status, $4)',
          [submissionId, oldStatus, newStatus, note],
        );
      }
    } catch (error: any) {
      this.logger.warn('history insert failed: ' + error?.message);
    }
  }

  async getSession(userId: string, sessionId: string) {
    const session = await this.sessionRepo.findOne({ where: { id: sessionId } });
    if (!session) throw new NotFoundException('Upload session ' + sessionId + ' not found');
    if (session.userId !== userId) throw new BadRequestException('Session does not belong to the authenticated user');
    const chunks = await this.chunkRepo.find({ where: { sessionId: session.id }, order: { chunkIndex: 'ASC' } });
    const uploadedChunkIndices = chunks.map((c) => c.chunkIndex);
    const uploadedSet = new Set(uploadedChunkIndices);
    const missingChunkIndices: number[] = [];
    for (let i = 0; i < session.totalChunks; i++) {
      if (!uploadedSet.has(i)) missingChunkIndices.push(i);
    }
    const progressPercent = session.totalChunks > 0
      ? Math.round((uploadedChunkIndices.length / session.totalChunks) * 100)
      : 0;
    return {
      session,
      chunks,
      uploadedChunkIndices,
      missingChunkIndices,
      progressPercent,
      isResumable: session.status !== UploadStatus.COMPLETED && session.status !== UploadStatus.FAILED,
      readyToComplete: uploadedChunkIndices.length === session.totalChunks,
    };
  }
  async getMySubmissions(userId: string, page = 1, pageSize = 20) {
    const p = Math.max(1, page); const ps = Math.min(Math.max(1, pageSize), 100);
    const [items, total] = await this.submissionRepo.findAndCount({ where: { surveyorId: userId } as any, order: { createdAt: 'DESC' }, skip: (p - 1) * ps, take: ps });
    return { items: items.map((item) => this.submissionResponse(item)), total, page: p, pageSize: ps, totalPages: Math.ceil(total / ps) };
  }
  async getSubmissionStatus(userId: string, submissionId: string) {
    const sub = await this.submissionRepo.findOne({ where: { id: submissionId } as any });
    if (!sub) throw new NotFoundException('SurveySubmission ' + submissionId + ' not found');
    if (sub.surveyorId !== userId) throw new BadRequestException('Submission does not belong to the authenticated user');
    let history: any[] = [];
    let candidates: any[] = [];
    let sessions: any[] = [];
    let mediaFiles: any[] = [];
    try {
      if (this.statusHistoryRepo) {
        history = await this.statusHistoryRepo.find({
          where: { submissionId },
          order: { changedAt: 'ASC' },
        });
      } else if (typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        history = await this.dataSource.query('SELECT id, old_status, new_status, note, changed_at FROM submission_status_history WHERE submission_id=$1 ORDER BY changed_at ASC', [submissionId]);
      }
    } catch (e: any) { this.logger.warn('history query failed: ' + e?.message); }

    try {
      if (typeof this.dataSource?.createQueryBuilder === 'function') {
        const qb = this.dataSource
          .createQueryBuilder()
          .select([
            'c.id AS id',
            'c.predicted_sign_type_id AS predicted_sign_type_id',
            'c.status AS status',
            'c.confidence_score AS confidence_score',
            'c.best_frame_url AS best_frame_url',
            'c.sign_crop_url AS sign_crop_url',
            'c.spatial_confidence AS spatial_confidence',
            'c.active_learning_priority AS active_learning_priority',
            'c.created_at AS created_at',
            't.sign_code AS sign_code',
            't.name_vi AS name_vi',
            't.name_en AS name_en',
            'ST_AsGeoJSON(g.sign_location) AS sign_location_geojson',
            'ST_AsGeoJSON(g.vehicle_location) AS vehicle_location_geojson',
            'g.estimated_distance AS estimated_distance',
            'g.bearing_angle AS bearing_angle',
            'g.traffic_direction AS traffic_direction',
            'g.cardinal_direction AS cardinal_direction',
            'g.projection_method AS projection_method',
          ])
          .from('unverified_sign_candidates', 'c')
          .leftJoin('traffic_sign_types', 't', 't.id = c.predicted_sign_type_id')
          .leftJoin('candidate_geo_estimations', 'g', 'g.candidate_id = c.id')
          .where('c.submission_id = :submissionId', { submissionId })
          .orderBy('c.created_at', 'ASC');
        candidates = await qb.getRawMany();
      } else {
        throw new Error('No createQueryBuilder on dataSource');
      }
    } catch {
      try {
        if (this.candidateRepo) {
          candidates = await this.candidateRepo.find({
            where: { submissionId },
            order: { createdAt: 'ASC' },
          });
        } else if (typeof this.dataSource?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          candidates = await this.dataSource.query(
            'SELECT id, predicted_sign_type_id, status, confidence_score, best_frame_url, sign_crop_url, active_learning_priority, created_at FROM unverified_sign_candidates WHERE submission_id=$1 ORDER BY created_at ASC',
            [submissionId],
          );
        }
      } catch (e: any) {
        this.logger.warn('candidate query failed: ' + e?.message);
      }
    }
    try {
      if (typeof this.sessionRepo?.find === 'function') {
        sessions = await this.sessionRepo.find({
          where: { submissionId },
          order: { createdAt: 'ASC' },
        });
      } else if (typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        sessions = await this.dataSource.query('SELECT id, original_filename, media_type, total_chunks, received_chunks, status, created_at FROM upload_sessions WHERE submission_id=$1 ORDER BY created_at ASC', [submissionId]);
      }
    } catch {}
    try {
      if (this.mediaFileRepo) {
        mediaFiles = await this.mediaFileRepo.find({
          where: { submissionId },
          order: { uploadedAt: 'ASC' },
        });
      } else if (typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        mediaFiles = await this.dataSource.query('SELECT id, upload_session_id, media_type, file_url, file_size_bytes, duration_seconds, checksum, uploaded_at FROM submission_media_files WHERE submission_id=$1 ORDER BY uploaded_at ASC', [submissionId]);
      }
    } catch {}
    return { submission: this.submissionResponse(sub), history, candidates, totalCandidates: candidates.length, sessions, mediaFiles };
  }
  async getMyPendingCount(userId: string): Promise<{ total: number; pending: number; countsByStatus?: Record<string, number> }> {
    const total = await this.submissionRepo.count({ where: { surveyorId: userId } as any }).catch(() => 0);
    const nonPending = [
      SubmissionStatus.COMPLETED,
      SubmissionStatus.FAILED,
      SubmissionStatus.PARTIALLY_PROCESSED,
      SubmissionStatus.NO_SIGN_DETECTED,
      SubmissionStatus.REJECTED,
    ];
    let pending = 0;
    const countsByStatus: Record<string, number> = {};

    if (typeof this.submissionRepo.createQueryBuilder === 'function') {
      try {
        pending = await this.submissionRepo
          .createQueryBuilder('s')
          .where('s.surveyorId = :userId', { userId })
          .andWhere('s.status NOT IN (:...nonPending)', { nonPending })
          .getCount();
      } catch {
        pending = 0;
      }
      try {
        const rows = await this.submissionRepo
          .createQueryBuilder('s')
          .select('s.status', 'status')
          .addSelect('COUNT(*)::int', 'cnt')
          .where('s.surveyorId = :userId', { userId })
          .groupBy('s.status')
          .getRawMany();
        for (const r of rows) {
          countsByStatus[r.status] = Number(r.cnt);
        }
      } catch {}
    } else if (typeof this.dataSource?.query === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      pending = await this.dataSource.query(
        `SELECT COUNT(*)::int AS cnt FROM survey_submissions WHERE surveyor_id=$1 AND status NOT IN ('COMPLETED','FAILED','PARTIALLY_PROCESSED','NO_SIGN_DETECTED','REJECTED')`,
        [userId],
      )
        .then((rows: any[]) => rows[0]?.cnt ?? 0)
        .catch(() => 0);
      try {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const rows: any[] = await this.dataSource.query(
          'SELECT status, COUNT(*)::int AS cnt FROM survey_submissions WHERE surveyor_id=$1 GROUP BY status',
          [userId],
        );
        for (const r of rows) {
          countsByStatus[r.status] = Number(r.cnt);
        }
      } catch {}
    }

    return { total, pending, countsByStatus };
  }

  async getMyStats(userId: string) {
    const total = await this.submissionRepo.count({ where: { surveyorId: userId } as any }).catch(() => 0);
    const nonPending = [
      SubmissionStatus.COMPLETED,
      SubmissionStatus.FAILED,
      SubmissionStatus.PARTIALLY_PROCESSED,
      SubmissionStatus.NO_SIGN_DETECTED,
      SubmissionStatus.REJECTED,
    ];
    let pending = 0;
    if (typeof this.submissionRepo.createQueryBuilder === 'function') {
      try {
        pending = await this.submissionRepo
          .createQueryBuilder('s')
          .where('s.surveyorId = :userId', { userId })
          .andWhere('s.status NOT IN (:...nonPending)', { nonPending })
          .getCount();
      } catch {
        pending = 0;
      }
    } else if (typeof this.dataSource?.query === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      pending = await this.dataSource.query(
        `SELECT COUNT(*)::int AS cnt FROM survey_submissions WHERE surveyor_id=$1 AND status NOT IN ('COMPLETED','FAILED','PARTIALLY_PROCESSED','NO_SIGN_DETECTED','REJECTED')`,
        [userId],
      )
        .then((rows: any[]) => rows[0]?.cnt ?? 0)
        .catch(() => 0);
    }

    let creditScore: number | null = null;
    try {
      const walletRes = await this.walletService.getWallet(userId);
      if (walletRes?.wallet) creditScore = Number(walletRes.wallet.balance);
    } catch {
      try {
        if (typeof this.dataSource?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const rows: any[] = await this.dataSource.query('SELECT balance FROM wallets WHERE user_id=$1', [userId]);
          if (rows.length) creditScore = Number(rows[0].balance);
        }
      } catch {}
    }

    let dailyTasks: any[] = [];
    try {
      if (typeof this.dataSource?.getRepository === 'function') {
        dailyTasks = await this.dataSource.getRepository(DailyTask).find({
          where: { isActive: true },
          order: { id: 'ASC' },
          take: 20,
        });
      } else {
        throw new Error('No getRepository');
      }
    } catch {
      try {
        if (typeof this.dataSource?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          dailyTasks = await this.dataSource.query('SELECT * FROM daily_tasks WHERE is_active=true ORDER BY id ASC LIMIT 20');
        }
      } catch {}
    }

    let revalidationCount = 0;
    try {
      if (typeof this.dataSource?.getRepository === 'function') {
        revalidationCount = await this.dataSource
          .getRepository(RevalidationTask)
          .createQueryBuilder('rt')
          .innerJoin('verified_traffic_signs', 'vts', 'vts.id = rt.verifiedSignId')
          .where('rt.status = :status', { status: 'OPEN' })
          .getCount();
      } else {
        throw new Error('No getRepository');
      }
    } catch {
      try {
        if (typeof this.dataSource?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const rows: any[] = await this.dataSource.query(
            `SELECT COUNT(*)::int AS cnt FROM revalidation_tasks rt JOIN verified_traffic_signs vts ON vts.id=rt.verified_sign_id WHERE rt.status='OPEN'`,
          );
          revalidationCount = rows[0]?.cnt ?? 0;
        }
      } catch {}
    }

    return { userId, totalSubmissions: total, pendingSubmissions: pending, creditScore, revalidationAvailable: revalidationCount, dailyTasks };
  }

  async advanceSubmissionStatus(
    submissionId: string,
    newStatus: SubmissionStatus,
    note?: string,
    validationErrors?: SubmissionContractIssue[],
    correctionRequirements?: SubmissionContractIssue[],
  ) {
    const sub = await this.submissionRepo.findOne({ where: { id: submissionId } });
    if (!sub) throw new NotFoundException('SurveySubmission ' + submissionId + ' not found');
    const terminal: string[] = [
      SubmissionStatus.COMPLETED as string,
      SubmissionStatus.FAILED as string,
      SubmissionStatus.PARTIALLY_PROCESSED as string,
      SubmissionStatus.NO_SIGN_DETECTED as string,
      SubmissionStatus.REJECTED as string,
    ];
    if (terminal.includes(String(sub.status))) return { alreadyTerminal: true, submission: sub, status: sub.status };
    if (
      [SubmissionStatus.DRAFT, SubmissionStatus.PENDING_CORRECTION].includes(sub.status) &&
      newStatus !== SubmissionStatus.PENDING_CORRECTION &&
      newStatus !== SubmissionStatus.REJECTED
    ) {
      throw new ConflictException('Submission must pass contract validation before processing');
    }
    const oldStatus = sub.status;
    sub.status = newStatus;
    if (validationErrors !== undefined) sub.validationErrors = validationErrors;
    if (correctionRequirements !== undefined) sub.correctionRequirements = correctionRequirements;
    await this.submissionRepo.save(sub);
    await this.recordStatusChange(sub.id, oldStatus, newStatus, note ?? 'Status advanced to ' + newStatus);
    if (newStatus === SubmissionStatus.NO_SIGN_DETECTED) {
      try {
        await this.notificationsService.create(
          sub.surveyorId,
          'SURVEY_NO_SIGNS',
          'Không phát hiện biển báo',
          'Bản gửi ' + sub.id.slice(0, 8) + ' đã được xử lý nhưng không phát hiện biển báo giao thông nào.',
          'survey_submission',
          sub.id,
        );
      } catch {}
    }
    return { previousStatus: oldStatus, newStatus, submission: sub };
  }
  async markCompleted(submissionId: string, note?: string) {
    const sub = await this.submissionRepo.findOne({ where: { id: submissionId } });
    if (!sub) throw new NotFoundException('SurveySubmission ' + submissionId + ' not found');
    if (sub.status === SubmissionStatus.COMPLETED) return { alreadyCompleted: true, submission: sub };
    if ([SubmissionStatus.DRAFT, SubmissionStatus.PENDING_CORRECTION].includes(sub.status)) {
      throw new ConflictException('Submission must pass contract validation before completion');
    }
    const oldStatus = sub.status;
    sub.status = SubmissionStatus.COMPLETED;
    const candidatesCount = sub.totalCandidatesExtracted ?? 0;
    let rewardAmount = 0;
    if (candidatesCount > 0) {
      let surveyorReliability = 1.0;
      try {
        if (this.surveyorProfileRepo) {
          const profile = await this.surveyorProfileRepo.findOne({ where: { userId: sub.surveyorId } });
          if (profile && typeof profile.reliabilityScore === 'number') {
            surveyorReliability = profile.reliabilityScore;
          }
        } else if (typeof this.dataSource?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          const rows = await this.dataSource.query('SELECT reliability_score FROM surveyor_profiles WHERE user_id = $1', [sub.surveyorId]);
          if (rows[0]?.reliability_score !== undefined) {
            surveyorReliability = Number(rows[0].reliability_score);
          }
        }
      } catch {}

      rewardAmount = await this.walletService.resolveRewardAmount(
        TransactionType.SURVEY_REWARD,
        10,
        sub.surveyorId,
        { candidateCount: candidatesCount, reliabilityScore: surveyorReliability },
      );
      if (rewardAmount > 0) {
        try {
          await this.walletService.creditUser(
            sub.surveyorId,
            rewardAmount,
            TransactionType.SURVEY_REWARD,
            'survey_submission',
            sub.id,
            'Survey reward (submission ' + sub.id.slice(0, 8) + ' completed with ' + candidatesCount + ' candidate(s))',
            { idempotencyKey: `survey_reward:${sub.id}` },
          );
          sub.rewardStatus = 'PAID';
          sub.rewardAmount = rewardAmount;
        } catch (e: any) {
          this.logger.warn('survey reward credit failed ' + sub.surveyorId + ': ' + e?.message);
          sub.rewardStatus = 'APPROVED';
          sub.rewardAmount = rewardAmount;
        }
      } else {
        sub.rewardStatus = 'NONE';
        sub.rewardAmount = 0;
      }
    } else {
      sub.rewardStatus = 'REJECTED';
      sub.rewardAmount = 0;
    }
    await this.submissionRepo.save(sub);
    await this.recordStatusChange(sub.id, oldStatus, SubmissionStatus.COMPLETED, note ?? 'AI pipeline completed');
    if (rewardAmount > 0) {
      try {
        if (this.surveyorProfileRepo) {
          const surveyor = await this.surveyorProfileRepo.findOne({ where: { userId: sub.surveyorId } });
          if (!surveyor) {
            await this.surveyorProfileRepo.save(
              this.surveyorProfileRepo.create({
                userId: sub.surveyorId,
                totalSubmissions: 1,
                totalVerifiedSigns: 0,
                totalCreditsEarned: rewardAmount,
              }),
            );
          } else {
            await this.surveyorProfileRepo.update(
              { userId: sub.surveyorId },
              {
                totalSubmissions: () => 'total_submissions + 1',
                totalCreditsEarned: () => `total_credits_earned + ${rewardAmount}`,
              },
            );
          }
        } else if (typeof this.dataSource?.query === 'function') {
          // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
          await this.dataSource.query('INSERT INTO surveyor_profiles (user_id, total_submissions, total_verified_signs, total_credits_earned) VALUES ($1, 1, 0, $2) ON CONFLICT (user_id) DO UPDATE SET total_submissions = surveyor_profiles.total_submissions + 1, total_credits_earned = surveyor_profiles.total_credits_earned + $2', [sub.surveyorId, rewardAmount]);
        }
      } catch {}
      try { await this.notificationsService.create(sub.surveyorId, 'SURVEY_COMPLETED', 'Khảo sát đã hoàn tất', 'Bản gửi ' + sub.id.slice(0,8) + ' đã được xử lý. Bạn nhận được +' + rewardAmount + ' credits.', 'survey_submission', sub.id); } catch {}
    }
    return { alreadyCompleted: false, submission: sub, rewardAmount };
  }

  /**
   * Generates a direct-to-S3 presigned PUT upload URL for high-bandwidth telemetry files (dashcam MP4, GPX tracks).
   */
  async generatePresignedUploadUrl(
    userId: string,
    submissionId: string,
    dto: { mediaType: 'VIDEO' | 'GPX' | 'IMAGE'; fileName?: string; contentType?: string },
  ) {
    const sub = await this.submissionRepo.findOne({ where: { id: submissionId } });
    if (!sub) {
      throw new NotFoundException(`Survey submission #${submissionId} not found`);
    }
    if (sub.surveyorId !== userId) {
      throw new ForbiddenException('You do not have permission to upload for this submission');
    }

    const bucket = this.storageService.bucketForMediaType(dto.mediaType);
    const ext = dto.fileName
      ? dto.fileName.split('.').pop()
      : dto.mediaType === 'VIDEO'
        ? 'mp4'
        : dto.mediaType === 'GPX'
          ? 'gpx'
          : 'jpg';
    const safeName = dto.fileName
      ? dto.fileName.replace(/[^a-zA-Z0-9._-]/g, '_')
      : `${dto.mediaType.toLowerCase()}.${ext}`;
    const objectKey = `submissions/${submissionId}/${Date.now()}_${safeName}`;
    const expiresIn = 3600;

    const uploadUrl = await this.storageService.presignedPutObject(bucket, objectKey, expiresIn);

    return {
      uploadUrl,
      bucket,
      objectKey,
      expiresIn,
      mediaType: dto.mediaType,
    };
  }

  async submitManualAnnotation(
    surveyorId: string,
    submissionId: string,
    dto: SubmitManualAnnotationDto,
  ) {
    // 1. Verify feature enabled
    const isEnabled = this.paramService
      ? await this.paramService.getBoolean('survey.manual_annotation_enabled', true)
      : true;
    if (!isEnabled) {
      throw new ForbiddenException('Manual annotation feedback loop is currently disabled.');
    }

    // 2. Fetch submission & verify ownership and status
    const submission = await this.submissionRepo.findOne({ where: { id: submissionId } });
    if (!submission) throw new NotFoundException(`Survey submission ${submissionId} not found.`);
    if (submission.surveyorId !== surveyorId) {
      throw new ForbiddenException('You can only annotate your own survey submissions.');
    }
    if (submission.status !== SubmissionStatus.NO_SIGN_DETECTED) {
      throw new BadRequestException('Manual annotations can only be submitted for submissions with NO_SIGN_DETECTED status.');
    }

    // 3. Check review window limit
    const maxHours = this.paramService
      ? await this.paramService.getNumber('survey.negative_review_window_hours', 72)
      : 72;
    const updatedAt = submission.updatedAt ? new Date(submission.updatedAt).getTime() : Date.now();
    const expiryTime = new Date(updatedAt + maxHours * 3600 * 1000);
    if (new Date() > expiryTime) {
      throw new BadRequestException(`The review window for this submission has expired (${maxHours} hours limit).`);
    }

    // 4. Check surveyor reliability and suspension status
    let profile: SurveyorProfile | null = null;
    if (this.surveyorProfileRepo) {
      profile = await this.surveyorProfileRepo.findOne({ where: { userId: surveyorId } });
    } else if (typeof this.dataSource?.query === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const pRows = await this.dataSource.query('SELECT * FROM surveyor_profiles WHERE user_id = $1', [surveyorId]);
      if (pRows[0]) {
        profile = pRows[0] as any;
      }
    }

    if (profile?.isAnnotationSuspended) {
      if (profile.suspendedUntil && new Date(profile.suspendedUntil) > new Date()) {
        throw new ForbiddenException(`Manual annotation privileges suspended until ${new Date(profile.suspendedUntil).toISOString()}.`);
      }
      // Cooldown passed: lift suspension
      if (this.surveyorProfileRepo) {
        profile.isAnnotationSuspended = false;
        profile.consecutiveAnnotationErrors = 0;
        await this.surveyorProfileRepo.save(profile);
      } else if (typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        await this.dataSource.query(
          'UPDATE surveyor_profiles SET is_annotation_suspended = false, consecutive_annotation_errors = 0 WHERE user_id = $1',
          [surveyorId],
        );
      }
    }

    const minRel = this.paramService
      ? await this.paramService.getNumber('survey.manual_annotation_min_reliability_threshold', 0.4)
      : 0.4;
    const currentRel = profile ? Number(profile.reliabilityScore ?? 1.0) : 1.0;
    if (currentRel < minRel) {
      throw new ForbiddenException(`Surveyor reliability score (${currentRel}) is below minimum threshold (${minRel}).`);
    }

    // 5. Normalize and validate one or multiple bounding box annotations
    const annotationItems: ManualAnnotationItemDto[] = [];
    if (Array.isArray(dto.annotations) && dto.annotations.length > 0) {
      for (const item of dto.annotations) {
        annotationItems.push({
          signTypeId: item.signTypeId,
          boundingBox: item.boundingBox,
          notes: item.notes ?? dto.notes,
        });
      }
    } else if (dto.boundingBox && dto.signTypeId != null) {
      annotationItems.push({
        signTypeId: dto.signTypeId,
        boundingBox: dto.boundingBox,
        notes: dto.notes,
      });
    } else {
      throw new BadRequestException(
        'At least one bounding box annotation is required (provide `annotations` array or `signTypeId` + `boundingBox`).',
      );
    }

    for (let i = 0; i < annotationItems.length; i++) {
      const bb = annotationItems[i].boundingBox;
      if (!bb || bb.xmax <= bb.xmin || bb.ymax <= bb.ymin) {
        throw new BadRequestException(
          `Invalid bounding box coordinates at index ${i}: xmax/ymax must exceed xmin/ymin.`,
        );
      }
    }

    // 6. Get media file
    let mediaFile: SubmissionMediaFile | null = null;
    if (this.mediaFileRepo) {
      mediaFile = await this.mediaFileRepo.findOne({ where: { id: dto.mediaFileId, submissionId } });
    } else if (typeof this.dataSource?.query === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      const rows = await this.dataSource.query('SELECT * FROM submission_media_files WHERE id = $1 AND submission_id = $2', [dto.mediaFileId, submissionId]);
      if (rows[0]) mediaFile = rows[0];
    }
    if (!mediaFile) {
      throw new NotFoundException(`Media file ${dto.mediaFileId} not found in this submission.`);
    }

    const fileUrl = (mediaFile as any).fileUrl || (mediaFile as any).file_url || '';
    const bountyCredits = this.paramService
      ? await this.paramService.getNumber('survey.manual_annotation_reward_credits', 35)
      : 35;

    // Fetch & EXIF-orient the source image once so every bounding box produces a real cropped JPEG
    const orientedSource = fileUrl ? await this.loadOrientedSourceImage(fileUrl) : null;

    // 7 & 8. Create an unverified sign candidate + staff ModerationCase for each bounding box
    const createdItems: Array<{
      candidateId: string;
      caseId: string | null;
      signTypeId: number;
      signCropUrl: string;
      boundingBox: BoundingBoxDto;
    }> = [];

    for (const item of annotationItems) {
      const bb = item.boundingBox;
      const signCropUrl = await this.cropAndUploadManualBoundingBox(
        submissionId,
        orientedSource,
        fileUrl,
        bb,
      );

      let savedCandId: string;
      if (this.candidateRepo) {
        const cand = this.candidateRepo.create({
          submissionId,
          predictedSignTypeId: item.signTypeId,
          confidenceScore: 1.0,
          bestFrameUrl: fileUrl,
          signCropUrl,
          spatialConfidence: SpatialConfidenceLevel.HIGH,
          activeLearningPriority: 1.0,
          status: CandidateStatus.ESCALATED_MODERATION,
          isManualAnnotation: true,
          manualAnnotationBy: surveyorId,
          manualBoundingBox: bb,
          manualAnnotationNotes: item.notes ?? null,
          bountyCredits,
        });
        const saved = await this.candidateRepo.save(cand);
        savedCandId = saved.id;
      } else {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const candRows = await this.dataSource.query(
          `INSERT INTO unverified_sign_candidates (
             submission_id, predicted_sign_type_id, confidence_score, best_frame_url, sign_crop_url,
             spatial_confidence, active_learning_priority, status, is_manual_annotation,
             manual_annotation_by, manual_bounding_box, manual_annotation_notes, bounty_credits
           ) VALUES ($1, $2, 1.0, $3, $4, 'HIGH', 1.0, 'ESCALATED_MODERATION', true, $5, $6, $7, $8) RETURNING id`,
          [submissionId, item.signTypeId, fileUrl, signCropUrl, surveyorId, JSON.stringify(bb), item.notes ?? null, bountyCredits],
        );
        savedCandId = candRows[0].id;
      }

      let caseId: string | null = null;
      if (this.moderationCaseRepo) {
        const mc = this.moderationCaseRepo.create({
          caseType: ModerationType.MANUAL_SURVEY_ANNOTATION,
          targetEntityType: 'unverified_sign_candidates',
          targetEntityId: savedCandId,
          status: ModerationStatus.PENDING,
        });
        const savedCase = await this.moderationCaseRepo.save(mc);
        caseId = savedCase.id;
      } else if (typeof this.dataSource?.query === 'function') {
        // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
        const caseRows = await this.dataSource.query(
          `INSERT INTO moderation_cases (case_type, target_entity_type, target_entity_id, status)
           VALUES ($1, $2, $3, 'PENDING') RETURNING id`,
          ['MANUAL_SURVEY_ANNOTATION', 'unverified_sign_candidates', savedCandId],
        );
        caseId = caseRows[0]?.id ?? null;
      }

      createdItems.push({
        candidateId: savedCandId,
        caseId,
        signTypeId: item.signTypeId,
        signCropUrl,
        boundingBox: bb,
      });
    }

    // 9. Update submission status
    submission.hasManualAnnotation = true;
    submission.manualAnnotationStatus = 'PENDING_STAFF';
    await this.submissionRepo.save(submission);

    return {
      candidateId: createdItems[0].candidateId,
      caseId: createdItems[0].caseId,
      count: createdItems.length,
      items: createdItems,
      status: 'SUBMITTED_FOR_STAFF_VERIFICATION',
      message:
        createdItems.length > 1
          ? `${createdItems.length} manual annotations submitted successfully and queued for staff verification.`
          : 'Manual annotation submitted successfully and queued for staff verification.',
    };
  }

  private parseMediaFileUrlToObjectRef(fileUrl: string): StoredObjectReference | null {
    const trimmed = fileUrl.trim();
    if (!trimmed) return null;

    let pathPart = trimmed;
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        pathPart = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
      } catch {
        return null;
      }
    } else {
      pathPart = trimmed.replace(/^\/+/, '');
    }

    const slashIdx = pathPart.indexOf('/');
    if (slashIdx <= 0 || slashIdx === pathPart.length - 1) return null;
    return {
      bucket: pathPart.slice(0, slashIdx),
      objectName: pathPart.slice(slashIdx + 1),
    };
  }

  private async loadOrientedSourceImage(
    fileUrl: string,
  ): Promise<{ buffer: Buffer; width: number; height: number } | null> {
    let rawBuffer: Buffer | null = null;

    const ref = this.parseMediaFileUrlToObjectRef(fileUrl);
    if (ref && typeof this.storageService?.getObjectBuffer === 'function') {
      try {
        rawBuffer = await this.storageService.getObjectBuffer(ref);
      } catch (err: any) {
        this.logger.warn(`Failed to read source image from storage (${ref.bucket}/${ref.objectName}): ${err?.message}`);
      }
    }

    if (!rawBuffer && /^https?:\/\//i.test(fileUrl) && typeof fetch === 'function') {
      try {
        const res = await fetch(fileUrl, { signal: AbortSignal.timeout(10000) });
        if (res.ok) {
          rawBuffer = Buffer.from(await res.arrayBuffer());
        }
      } catch (err: any) {
        this.logger.warn(`Failed to fetch source image over HTTP (${fileUrl}): ${err?.message}`);
      }
    }

    if (!rawBuffer || rawBuffer.length === 0) return null;

    try {
      const { data, info } = await sharp(rawBuffer)
        .rotate()
        .toBuffer({ resolveWithObject: true });
      if (!info.width || !info.height) return null;
      return { buffer: data, width: info.width, height: info.height };
    } catch (err: any) {
      this.logger.warn(`Failed to decode source image for manual crop (${fileUrl}): ${err?.message}`);
      return null;
    }
  }

  private async cropAndUploadManualBoundingBox(
    submissionId: string,
    orientedSource: { buffer: Buffer; width: number; height: number } | null,
    fallbackUrl: string,
    bb: BoundingBoxDto,
  ): Promise<string> {
    if (
      !orientedSource ||
      typeof this.storageService?.putObject !== 'function' ||
      typeof this.storageService?.getPublicUrl !== 'function'
    ) {
      return fallbackUrl;
    }

    try {
      const { buffer, width, height } = orientedSource;
      const left = Math.max(0, Math.min(width - 1, Math.round(bb.xmin * width)));
      const top = Math.max(0, Math.min(height - 1, Math.round(bb.ymin * height)));
      const right = Math.max(left + 1, Math.min(width, Math.round(bb.xmax * width)));
      const bottom = Math.max(top + 1, Math.min(height, Math.round(bb.ymax * height)));
      const cropWidth = right - left;
      const cropHeight = bottom - top;

      const croppedBuffer = await sharp(buffer)
        .extract({ left, top, width: cropWidth, height: cropHeight })
        .jpeg({ quality: 90 })
        .toBuffer();

      const objectKey = `manual-crops/${submissionId}/${randomUUID()}.jpg`;
      await this.storageService.putObject(STM_BUCKETS.IMAGE, objectKey, croppedBuffer, 'image/jpeg');
      return this.storageService.getPublicUrl(STM_BUCKETS.IMAGE, objectKey);
    } catch (err: any) {
      this.logger.warn(`Failed to crop/upload manual bounding box for submission ${submissionId}: ${err?.message}`);
      return fallbackUrl;
    }
  }

  async confirmNegativeSubmission(
    surveyorId: string,
    submissionId: string,
    dto: ConfirmNegativeSubmissionDto,
  ) {
    const submission = await this.submissionRepo.findOne({ where: { id: submissionId } });
    if (!submission) throw new NotFoundException(`Survey submission ${submissionId} not found.`);
    if (submission.surveyorId !== surveyorId) {
      throw new ForbiddenException('You can only confirm your own survey submissions.');
    }
    if (submission.status !== SubmissionStatus.NO_SIGN_DETECTED) {
      throw new BadRequestException('Confirmation can only be applied to submissions with NO_SIGN_DETECTED status.');
    }

    submission.manualAnnotationStatus = 'CONFIRMED_NEGATIVE';
    if (dto.note) {
      submission.note = submission.note ? `${submission.note}; ${dto.note}` : dto.note;
    }
    await this.submissionRepo.save(submission);

    return {
      submissionId: submission.id,
      manualAnnotationStatus: submission.manualAnnotationStatus,
      message: 'Surveyor confirmed no traffic signs in submission.',
    };
  }

  async getSubmissionMediaFiles(submissionId: string, surveyorId?: string) {
    const submission = await this.submissionRepo.findOne({ where: { id: submissionId } });
    if (!submission) throw new NotFoundException(`Survey submission ${submissionId} not found.`);
    if (surveyorId && submission.surveyorId !== surveyorId) {
      throw new ForbiddenException('You do not have permission to view media for this submission.');
    }

    if (this.mediaFileRepo) {
      return this.mediaFileRepo.find({
        where: { submissionId },
        order: { uploadedAt: 'ASC' },
      });
    }

    if (typeof this.dataSource?.query === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- approved-raw-sql: legacy query pending ORM refactoring
      return this.dataSource.query(
        'SELECT * FROM submission_media_files WHERE submission_id = $1 ORDER BY uploaded_at ASC',
        [submissionId],
      );
    }
    return [];
  }
}
