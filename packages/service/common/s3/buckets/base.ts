import {
  type CreatePostPresignedUrlOptions,
  type CreatePostPresignedUrlParams,
  type CreateMultipartUploadAccessUrlOptions,
  type CreateMultipartUploadAccessUrlParams,
  type CreateMultipartUploadAccessUrlResult,
  type CreatePostPresignedUrlResult,
  type CreatePresignedPutUrlResult,
  type AbortMultipartUploadAccessParams,
  type CompleteMultipartUploadAccessParams,
  CreateMultipartUploadAccessUrlOptionsSchema,
  CreateMultipartUploadAccessUrlParamsSchema,
  type UploadMultipartPartAccessParams,
  type createPreviewUrlParams,
  CreateGetPresignedUrlParamsSchema,
  CreatePostPresignedUrlOptionsSchema,
  CreatePostPresignedUrlParamsSchema,
  type UploadFileByBodyParams,
  UploadFileByBodySchema
} from '../contracts/type';
import {
  getStorageFileUrlExpiredDays,
  getSystemMaxFileSize,
  MAX_MULTIPART_PART_COUNT,
  S3_MULTIPART_CONCURRENCY,
  S3_MULTIPART_COMPLETING_LEASE_MS,
  S3_MULTIPART_UPLOAD_THRESHOLD_BYTES,
  S3_MULTIPART_MAX_RETRY,
  S3_MULTIPART_PART_SIZE_BYTES,
  S3_MULTIPART_SESSION_EXPIRE_HOURS
} from '../config/constants';
import { S3ErrEnum } from '@fastgpt/global/common/error/code/s3';
import { createUploadPolicy } from '../uploadPolicy/service';
import {
  assertActiveMultipartSession,
  assertCompletableMultipartSession,
  assertCompleteMultipartParts,
  getExpectedMultipartPartLength,
  getStorageKeyCandidates,
  isFileNotFoundError,
  withStorageKeyFallback
} from '../utils/assert';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { getAbortError, throwIfAborted } from '@fastgpt/global/common/system/utils';
import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { addHours, addMinutes, differenceInHours, differenceInSeconds } from 'date-fns';
import { getLogger, LogCategories } from '../../logger';
import { flushS3TtlRecords } from '../lifecycle/dispatcher';
import type {
  CompleteMultipartUploadResult,
  UploadMultipartPartResult,
  IStorage
} from '@fastgpt-sdk/storage';
import {
  assertStorageObjectKey,
  isNoSuchMultipartUploadError,
  S3_DOWNLOAD_URL_BATCH_MAX_SIZE
} from '@fastgpt-sdk/storage';
import { getContentDisposition } from '@fastgpt/global/common/file/tools';
import {
  createS3DownloadAccessUrl,
  createS3UploadAccessUrl,
  markS3MultipartUploadAborted,
  markS3MultipartUploadCompleteFailed,
  markS3MultipartUploadCompleting,
  markS3MultipartUploadCompleted,
  retryS3MultipartUploadCompleting,
  verifyS3MultipartUploadSessionToken
} from '../accessLink';
import { createS3DownloadAccessUrls } from '../accessLink/downloadAlias/service';
import { s3DownloadAliasService } from '../accessLink/downloadAlias/aliasService';
import { resolveS3DownloadMimeFallbackExtension } from '../accessLink/utils';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { MULTIPART_OBJECT_MARKER_METADATA_KEY } from '@fastgpt/global/common/file/constants';
import { randomUUID } from 'node:crypto';
import { decodeS3Filename, encodeS3Filename, getS3UploadContentDisposition } from '../filename';

const logger = getLogger(LogCategories.INFRA.S3);

/** 预期的上传前置业务拒绝错误：按 info 记录并原样向上抛出，不归类为系统异常。 */
const expectedS3UploadRejectionSet = new Set<string>([
  S3ErrEnum.invalidUploadFileType,
  S3ErrEnum.uploadFileTypeMismatch,
  S3ErrEnum.emptyUploadFile,
  S3ErrEnum.entityTooLarge
]);

/** Decode an encoded key basename for download links when the caller has no original filename. */
const S3_STREAM_MULTIPART_PART_SIZE_BYTES = 5 * 1024 * 1024;
const getDownloadFilenameFromKey = (key: string) => {
  const filename = path.basename(key);
  try {
    return decodeURIComponent(filename) || 'file';
  } catch {
    return filename || 'file';
  }
};

const buildExternalDownloadAccessParams = (bucketName: string, params: createPreviewUrlParams) => {
  const parsed = CreateGetPresignedUrlParamsSchema.parse(params);

  const { key, expiredHours, responseContentType, filename, fallbackExtension } = parsed;
  const expires = expiredHours ? expiredHours * 60 * 60 : 30 * 60; // expires 的单位是秒 默认 30 分钟

  return {
    key,
    downloadParams: {
      objectKey: key,
      bucketName,
      ttlMs: Math.ceil(expires / 60) * 60 * 1000,
      filename: filename ?? getDownloadFilenameFromKey(key),
      responseContentType,
      ...(fallbackExtension ? { fallbackExtension } : {})
    }
  };
};

export class S3BaseBucket {
  constructor(
    private readonly _client: IStorage,
    private readonly _externalClient: IStorage | undefined
  ) {}

  get client(): IStorage {
    return this._client;
  }

  get externalClient(): IStorage {
    return this._externalClient ?? this._client;
  }

  get bucketName(): string {
    return this.client.bucketName;
  }

  async checkBucketHealth() {
    const key = `health-check/${Date.now()}-${Math.random().toString(36).slice(2)}.txt`;
    const filename = 'health-check.txt';

    await this.client.uploadObject({
      key,
      body: Buffer.from('ok'),
      contentType: 'text/plain',
      contentDisposition: getContentDisposition({ filename, type: 'attachment' }),
      metadata: {
        originFilename: filename,
        uploadTime: new Date().toISOString()
      }
    });

    try {
      await this.client.getObjectMetadata({ key });
      if (this._externalClient) {
        this._externalClient.checkObjectExists({ key }).catch((err) => {
          logger.warn('External S3 endpoint check failed, using internal only', {
            error: err?.message || String(err)
          });
        });
      }
    } finally {
      await this.client.deleteObject({ key }).catch((err) => {
        if (isFileNotFoundError(err)) {
          return Promise.resolve();
        }
        logger.warn('S3 health check cleanup failed', {
          key,
          code: err?.code,
          error: err
        });
      });
    }
  }

  /**
   * 服务端同桶拷贝对象。
   * 默认写入 24h 临时 TTL，需在数据库事务内通过 `removeS3TTL` 转正，防止事务回滚泄漏孤儿对象。
   */
  async copy({
    from,
    to,
    options
  }: {
    from: string;
    to: string;
    options?: {
      temporary?: boolean;
    };
  }) {
    assertStorageObjectKey(to, 'targetKey');
    const targetKey = to;
    if (options?.temporary ?? true) {
      await injectRepo(S3TtlRepoToken).create({
        minioKey: targetKey,
        bucketName: this.bucketName,
        expiredTime: addHours(new Date(), 24)
      });
    }
    return withStorageKeyFallback(from, (sourceKey) =>
      this.client.copyObjectInSelfBucket({ sourceKey, targetKey })
    );
  }

  async removeObject(objectKey: string): Promise<void> {
    const resolvedKey = await this.resolveExistingObjectKey(objectKey);
    if (resolvedKey) {
      await this.client.deleteObject({ key: resolvedKey }).catch((err) => {
        if (!isFileNotFoundError(err)) {
          logger.error('S3 delete object failed', {
            key: resolvedKey,
            code: err?.code,
            error: err
          });
          throw err;
        }
      });
    }

    s3DownloadAliasService
      .deleteByObjects({
        bucketName: this.bucketName,
        objectKeys: resolvedKey ? [resolvedKey] : getStorageKeyCandidates(objectKey)
      })
      .catch((err) => {
        logger.warn('S3 download alias cleanup failed after object delete', {
          key: resolvedKey ?? objectKey,
          bucketName: this.bucketName,
          error: err
        });
      });
  }

  /** 通过 session marker 和 Content-Length 判断对象是否属于当前 Multipart session。 */
  private async isOwnedMultipartObject({
    key,
    objectMarker,
    totalSize
  }: {
    key: string;
    objectMarker: string;
    totalSize: number;
  }) {
    const metadata = await this.client.getObjectMetadata({ key });
    return (
      metadata.metadata[MULTIPART_OBJECT_MARKER_METADATA_KEY] === objectMarker &&
      metadata.contentLength === totalSize
    );
  }

  /** 仅删除能通过当前 Multipart marker 归属校验的最终对象，避免误删旧对象。 */
  private async scheduleOwnedMultipartObjectCleanup({
    key,
    objectMarker,
    totalSize
  }: {
    key: string;
    objectMarker: string;
    totalSize: number;
  }) {
    let ownedObject = false;
    try {
      ownedObject = await this.isOwnedMultipartObject({
        key,
        objectMarker,
        totalSize
      });
    } catch (error) {
      if (!isFileNotFoundError(error)) throw error;
    }

    if (ownedObject) {
      const record = await injectRepo(S3TtlRepoToken).expireNowUpsert({
        minioKey: key,
        bucketName: this.bucketName,
        expiredTime: new Date()
      });
      await flushS3TtlRecords([record]);
    }
  }

  /** 将已完成的 Multipart TTL 转为普通对象 TTL；失败必须向上抛出以便后续重试。 */
  private async finalizeMultipartTtl({ key, uploadId }: { key: string; uploadId: string }) {
    const status = await injectRepo(S3TtlRepoToken).finalizeMultipartUpload({
      minioKey: key,
      bucketName: this.bucketName,
      uploadId
    });

    // completion 可以重复调用；如果 TTL 已经被成功转换，直接视为幂等成功。
    if (status === 'finalized' || status === 'already_finalized') {
      return;
    }
    if (status === 'pending_multipart') {
      throw new Error('Multipart TTL finalization did not remove the Multipart marker');
    }
    throw new Error('Multipart TTL record not found during finalization');
  }

  async isObjectExists(key: string) {
    return !!(await this.resolveExistingObjectKey(key));
  }

  /** 返回实际存在的 canonical 或 legacy key，供后续操作复用同一次 fallback 决策。 */
  async resolveExistingObjectKey(key: string): Promise<string | undefined> {
    const candidates = getStorageKeyCandidates(key);
    for (const candidate of candidates) {
      const { exists } = await this.client.checkObjectExists({ key: candidate });
      if (exists) return candidate;
    }
  }

  /**
   * 根据文件大小统一选择单 PUT 或 S3 Multipart 上传。
   * 未提供文件大小或文件小于阈值时返回 single；大文件创建 Multipart session。
   */
  async createUploadAccessUrl(
    params: CreatePostPresignedUrlParams,
    options: CreatePostPresignedUrlOptions = {}
  ): Promise<CreatePostPresignedUrlResult> {
    const parsedParams = CreatePostPresignedUrlParamsSchema.parse(params);
    const { size } = parsedParams;

    if (size !== undefined && size >= S3_MULTIPART_UPLOAD_THRESHOLD_BYTES) {
      return this.createMultipartUploadAccessUrl(
        {
          ...parsedParams,
          size
        },
        options
      );
    }

    return this.createPresignedPutUrl(parsedParams, options);
  }

  async createPresignedPutUrl(
    params: CreatePostPresignedUrlParams,
    options: CreatePostPresignedUrlOptions = {}
  ): Promise<CreatePresignedPutUrlResult> {
    try {
      const {
        expiredHours,
        maxFileSize = getSystemMaxFileSize(),
        uploadPolicy
      } = CreatePostPresignedUrlOptionsSchema.parse(options);
      const parsedParams = CreatePostPresignedUrlParamsSchema.parse(params);
      const formatMaxFileSize = maxFileSize * 1024 * 1024;
      if (parsedParams.size !== undefined && parsedParams.size > formatMaxFileSize) {
        throw new Error(S3ErrEnum.entityTooLarge);
      }
      const filename = parsedParams.filename;
      const resolvedFilename = parsedParams.declaredFilename || filename;
      const fileHint = {
        filename,
        ...(parsedParams.contentType ? { contentType: parsedParams.contentType } : {}),
        ...(parsedParams.declaredExtension
          ? { declaredExtension: parsedParams.declaredExtension }
          : {}),
        ...(parsedParams.declaredFilename
          ? { declaredFilename: parsedParams.declaredFilename }
          : {}),
        ...(parsedParams.source ? { source: parsedParams.source } : {}),
        ...(parsedParams.size !== undefined ? { size: parsedParams.size } : {})
      };
      const resolvedUploadPolicy = uploadPolicy ?? createUploadPolicy({ hint: fileHint });
      const expiredSeconds = differenceInSeconds(addMinutes(new Date(), 10), new Date());
      const metadata = {
        ...parsedParams.metadata,
        contentDisposition: getS3UploadContentDisposition({
          filename: resolvedFilename,
          type: 'attachment'
        }),
        originFilename: encodeS3Filename(resolvedFilename),
        uploadTime: new Date().toISOString()
      };

      if (expiredHours) {
        await injectRepo(S3TtlRepoToken).create({
          minioKey: parsedParams.rawKey,
          bucketName: this.bucketName,
          expiredTime: addHours(new Date(), expiredHours)
        });
      }

      const { url: previewUrl } = await this.createExternalUrl({
        key: parsedParams.rawKey,
        expiredHours,
        filename: resolvedFilename
      });

      return {
        url: await createS3UploadAccessUrl({
          objectKey: parsedParams.rawKey,
          bucketName: this.bucketName,
          expiredTime: addMinutes(new Date(), Math.ceil(expiredSeconds / 60)),
          maxSize: formatMaxFileSize,
          uploadPolicy: resolvedUploadPolicy,
          fileHint,
          metadata
        }),
        key: parsedParams.rawKey,
        headers: {
          'content-type': resolvedUploadPolicy.defaultContentType
        },
        previewUrl,
        maxSize: formatMaxFileSize,
        uploadMode: 'single'
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      if (expectedS3UploadRejectionSet.has(message)) {
        logger.info('Rejected S3 upload request', {
          key: params.rawKey,
          filename: params.filename,
          message
        });
        return Promise.reject(error);
      }

      logger.error('Failed to create S3 upload URL', {
        key: params.rawKey,
        filename: params.filename,
        error
      });

      return Promise.reject('Failed to create presigned put url');
    }
  }

  /**
   * 初始化知识库 Multipart 上传并创建服务端 upload session。
   *
   * uploadId 只保存在服务端 session 和 TTL，不返回给浏览器。对象存储初始化成功后，任意
   * session/TTL 创建失败都会尽力 abort；若 abort 失败，TTL 会保留 uploadId 供 cron 重试。
   */
  async createMultipartUploadAccessUrl(
    params: CreateMultipartUploadAccessUrlParams,
    options: CreateMultipartUploadAccessUrlOptions = {}
  ): Promise<CreateMultipartUploadAccessUrlResult> {
    return this.createMultipartUploadAccessUrlInternal(params, options);
  }

  private async createMultipartUploadAccessUrlInternal(
    params: CreateMultipartUploadAccessUrlParams,
    options: CreateMultipartUploadAccessUrlOptions = {}
  ): Promise<CreateMultipartUploadAccessUrlResult> {
    let multipartUpload: Awaited<ReturnType<IStorage['createMultipartUpload']>> | undefined;
    let multipartTtlCreated = false;

    try {
      const {
        expiredHours = S3_MULTIPART_SESSION_EXPIRE_HOURS,
        maxFileSize = getSystemMaxFileSize(),
        uploadPolicy,
        partSize = S3_MULTIPART_PART_SIZE_BYTES,
        concurrency = S3_MULTIPART_CONCURRENCY,
        maxRetry = S3_MULTIPART_MAX_RETRY
      } = CreateMultipartUploadAccessUrlOptionsSchema.parse(options);
      const parsedParams = CreateMultipartUploadAccessUrlParamsSchema.parse(params);
      const formatMaxFileSize = maxFileSize * 1024 * 1024;

      if (parsedParams.size > formatMaxFileSize) {
        throw new Error(S3ErrEnum.entityTooLarge);
      }

      if (Math.ceil(parsedParams.size / partSize) > MAX_MULTIPART_PART_COUNT) {
        throw new Error(`Multipart upload cannot exceed ${MAX_MULTIPART_PART_COUNT} parts`);
      }

      const resolvedFilename = parsedParams.declaredFilename || parsedParams.filename;
      const fileHint = {
        filename: parsedParams.filename,
        ...(parsedParams.contentType ? { contentType: parsedParams.contentType } : {}),
        ...(parsedParams.declaredExtension
          ? { declaredExtension: parsedParams.declaredExtension }
          : {}),
        ...(parsedParams.declaredFilename
          ? { declaredFilename: parsedParams.declaredFilename }
          : {}),
        ...(parsedParams.source ? { source: parsedParams.source } : {}),
        size: parsedParams.size
      };
      const resolvedUploadPolicy = uploadPolicy ?? createUploadPolicy({ hint: fileHint });
      const multipartObjectMarker = randomUUID();
      const metadata = {
        ...parsedParams.metadata,
        contentDisposition: getS3UploadContentDisposition({
          filename: resolvedFilename,
          type: 'attachment'
        }),
        originFilename: encodeS3Filename(resolvedFilename),
        uploadTime: new Date().toISOString(),
        [MULTIPART_OBJECT_MARKER_METADATA_KEY]: multipartObjectMarker
      };

      multipartUpload = await this.client.createMultipartUpload({
        key: parsedParams.rawKey,
        contentType: resolvedUploadPolicy.defaultContentType,
        contentDisposition: metadata.contentDisposition,
        metadata
      });

      // 先保存 uploadId，再创建 session。若进程在 session 创建前退出，cron 仍能凭 TTL Abort 分片。
      await injectRepo(S3TtlRepoToken).create({
        minioKey: parsedParams.rawKey,
        bucketName: this.bucketName,
        expiredTime: addHours(new Date(), expiredHours),
        multipart: {
          uploadId: multipartUpload.uploadId,
          objectMarker: multipartObjectMarker,
          totalSize: parsedParams.size
        }
      });
      multipartTtlCreated = true;

      const uploadUrl = await createS3UploadAccessUrl({
        objectKey: parsedParams.rawKey,
        bucketName: this.bucketName,
        expiredTime: addHours(new Date(), expiredHours),
        maxSize: formatMaxFileSize,
        uploadPolicy: resolvedUploadPolicy,
        fileHint,
        metadata,
        multipart: {
          uploadId: multipartUpload.uploadId,
          partSize,
          totalSize: parsedParams.size,
          status: 'active'
        }
      });

      const { url: previewUrl } = await this.createExternalUrl({
        key: parsedParams.rawKey,
        expiredHours,
        filename: resolvedFilename
      });

      return {
        uploadMode: 'multipart',
        url: uploadUrl,
        completeUrl: `${uploadUrl}/complete`,
        abortUrl: `${uploadUrl}/abort`,
        key: parsedParams.rawKey,
        headers: {
          'content-type': resolvedUploadPolicy.defaultContentType
        },
        previewUrl,
        maxSize: formatMaxFileSize,
        partSize,
        concurrency,
        maxRetry
      };
    } catch (error) {
      if (multipartUpload) {
        let providerAbortConfirmed = false;
        try {
          await this.client.abortMultipartUpload({
            key: multipartUpload.key,
            uploadId: multipartUpload.uploadId
          });
          providerAbortConfirmed = true;
        } catch (abortError) {
          providerAbortConfirmed = isNoSuchMultipartUploadError(abortError);
          logger.error('Failed to abort Multipart upload after initialization error', {
            key: multipartUpload.key,
            error: abortError
          });
        }

        if (multipartTtlCreated && providerAbortConfirmed) {
          await injectRepo(S3TtlRepoToken)
            .deleteMultipartUpload({
              minioKey: multipartUpload.key,
              bucketName: this.bucketName,
              uploadId: multipartUpload.uploadId
            })
            .catch((ttlError) => {
              logger.error('Failed to remove Multipart TTL after initialization cleanup', {
                key: multipartUpload?.key,
                error: ttlError
              });
            });
        }
      }

      const message = error instanceof Error ? error.message : String(error);
      if (expectedS3UploadRejectionSet.has(message)) {
        logger.info('Rejected S3 multipart upload request', {
          key: params.rawKey,
          filename: params.filename,
          message
        });
        return Promise.reject(error);
      }

      logger.error('Failed to create Multipart upload URL', {
        key: params.rawKey,
        filename: params.filename,
        error
      });
      return Promise.reject(error);
    }
  }

  /**
   * 将一个 HTTP 分片流直接转发到对象存储，并返回该分片的 ETag。
   *
   * 每个分片都会重新验证短 token，但不会把请求体读入 Buffer；除最后一个分片外，长度
   * 必须严格等于 session 中的 partSize，避免完成时形成不完整对象。
   */
  async uploadMultipartPart(
    params: UploadMultipartPartAccessParams
  ): Promise<UploadMultipartPartResult> {
    return this.uploadMultipartPartInternal(params);
  }

  private async uploadMultipartPartInternal(
    params: UploadMultipartPartAccessParams
  ): Promise<UploadMultipartPartResult> {
    const payload = await verifyS3MultipartUploadSessionToken(params.token);
    const multipart = payload.multipart;
    if (!multipart) {
      throw new Error('Not a multipart upload session');
    }
    assertActiveMultipartSession(multipart.status);

    const expectedLength = getExpectedMultipartPartLength({
      partNumber: params.partNumber,
      totalSize: multipart.totalSize,
      partSize: multipart.partSize
    });
    if (params.contentLength !== expectedLength) {
      throw new Error('Multipart part length does not match session');
    }

    return this.client.uploadMultipartPart({
      key: payload.objectKey,
      uploadId: multipart.uploadId,
      partNumber: params.partNumber,
      body: params.body,
      contentLength: params.contentLength,
      ...(params.abortSignal ? { abortSignal: params.abortSignal } : {})
    });
  }

  /**
   * 合并客户端提交的分片清单，并在成功后原子地结束 upload session。
   *
   * 先以 CAS 占用 completing 状态，避免 abort 与重复 complete 并发操作同一个 uploadId；
   * provider complete 成功后不再反向 abort，避免删除已经生成的最终对象。
   */
  async completeMultipartUpload(
    params: CompleteMultipartUploadAccessParams
  ): Promise<CompleteMultipartUploadResult> {
    return this.completeMultipartUploadInternal(params);
  }

  private async completeMultipartUploadInternal(
    params: CompleteMultipartUploadAccessParams
  ): Promise<CompleteMultipartUploadResult> {
    const payload = await verifyS3MultipartUploadSessionToken(params.token);
    const multipart = payload.multipart;
    if (!multipart) {
      throw new Error('Not a multipart upload session');
    }

    if (multipart.status === 'completed') {
      await this.finalizeMultipartTtl({
        key: payload.objectKey,
        uploadId: multipart.uploadId
      });
      return {
        bucket: payload.bucketName,
        key: payload.objectKey
      };
    }
    assertCompletableMultipartSession(multipart.status);
    assertCompleteMultipartParts({
      parts: params.parts,
      totalSize: multipart.totalSize,
      partSize: multipart.partSize
    });

    let completionAttemptId: string | null = null;

    /** provider complete 成功或可确认最终对象已存在后，统一收敛 session 和 TTL 状态。 */
    const finalizeCompletedUpload = async (result: CompleteMultipartUploadResult) => {
      if (!completionAttemptId) {
        throw new Error('Multipart completion attempt is missing');
      }

      const markedCompleted = await markS3MultipartUploadCompleted({
        token: params.token,
        completionAttemptId
      });
      if (!markedCompleted) {
        throw new Error('Multipart upload session state changed during complete');
      }

      try {
        await this.finalizeMultipartTtl({
          key: payload.objectKey,
          uploadId: multipart.uploadId
        });
      } catch (ttlError) {
        logger.error('Failed to finalize Multipart TTL after provider complete', {
          key: payload.objectKey,
          error: ttlError
        });
        throw ttlError;
      }
      return result;
    };

    completionAttemptId = await markS3MultipartUploadCompleting(params.token);
    if (!completionAttemptId) {
      const currentPayload = await verifyS3MultipartUploadSessionToken(params.token);
      const currentMultipart = currentPayload.multipart;
      if (!currentMultipart) {
        throw new Error('Multipart upload session is invalid');
      }
      const currentStatus = currentMultipart.status;
      if (currentStatus === 'completed') {
        await this.finalizeMultipartTtl({
          key: currentPayload.objectKey,
          uploadId: currentMultipart.uploadId
        });
        return {
          bucket: payload.bucketName,
          key: payload.objectKey
        };
      }

      if (currentStatus === 'completing') {
        completionAttemptId = await retryS3MultipartUploadCompleting(
          params.token,
          S3_MULTIPART_COMPLETING_LEASE_MS
        );
      }

      if (!completionAttemptId) {
        const latestPayload = await verifyS3MultipartUploadSessionToken(params.token);
        if (latestPayload.multipart?.status === 'completed') {
          await this.finalizeMultipartTtl({
            key: latestPayload.objectKey,
            uploadId: latestPayload.multipart.uploadId
          });
          return {
            bucket: payload.bucketName,
            key: payload.objectKey
          };
        }
        throw new Error(
          `Multipart upload session is ${latestPayload.multipart?.status ?? 'invalid'}`
        );
      }
    }

    if (!completionAttemptId) {
      throw new Error('Multipart completion attempt is missing');
    }
    const activeCompletionAttemptId = completionAttemptId;

    let providerCompleted = false;
    try {
      const result = await this.client.completeMultipartUpload({
        key: payload.objectKey,
        uploadId: multipart.uploadId,
        parts: params.parts
      });
      providerCompleted = true;
      return finalizeCompletedUpload(result);
    } catch (error) {
      const reconcileFinalObject = async () => {
        try {
          const objectMarker = payload.metadata?.[MULTIPART_OBJECT_MARKER_METADATA_KEY];
          if (!objectMarker) return 'unmatched' as const;

          const owned = await this.isOwnedMultipartObject({
            key: payload.objectKey,
            objectMarker,
            totalSize: multipart.totalSize
          });
          return owned ? ('exists' as const) : ('unmatched' as const);
        } catch (reconcileError) {
          if (isFileNotFoundError(reconcileError)) return 'missing' as const;

          logger.warn('Failed to reconcile final object after Multipart complete failure', {
            key: payload.objectKey,
            error: reconcileError
          });
          return 'unknown' as const;
        }
      };

      if (providerCompleted) {
        logger.error('Multipart session state update failed after provider complete', {
          key: payload.objectKey,
          error
        });
        throw error;
      }

      const finalObjectState = await reconcileFinalObject();
      if (finalObjectState === 'exists') {
        providerCompleted = true;
        return await finalizeCompletedUpload({
          bucket: payload.bucketName,
          key: payload.objectKey
        });
      }
      if (finalObjectState === 'unknown') {
        // provider 状态不明确时不能 Abort，也不能让当前 attempt 覆盖后续恢复任务。
        throw error;
      }

      // 先用 attempt CAS 结束当前 completion 权，再执行 provider Abort。
      // 如果 worker 已被 reclaim，CAS 失败时必须直接退出，禁止 stale worker Abort 共享 uploadId。
      const markedAborted = await markS3MultipartUploadCompleteFailed({
        token: params.token,
        completionAttemptId: activeCompletionAttemptId
      });
      if (!markedAborted) {
        logger.warn('Multipart completion lease lost before abort', {
          key: payload.objectKey,
          completionAttemptId: activeCompletionAttemptId
        });
        throw error;
      }

      let providerAbortConfirmed = false;
      let providerUploadWasMissing = false;
      try {
        await this.client.abortMultipartUpload({
          key: payload.objectKey,
          uploadId: multipart.uploadId
        });
        providerAbortConfirmed = true;
      } catch (abortError) {
        if (isNoSuchMultipartUploadError(abortError)) {
          providerAbortConfirmed = true;
          providerUploadWasMissing = true;
          logger.warn('Multipart upload disappeared while handling complete failure', {
            key: payload.objectKey,
            error: abortError
          });
        } else {
          logger.warn('Failed to abort Multipart upload after complete error', {
            key: payload.objectKey,
            error: abortError
          });
        }
      }

      if (providerAbortConfirmed) {
        const objectMarker = payload.metadata?.[MULTIPART_OBJECT_MARKER_METADATA_KEY];
        if (providerUploadWasMissing && objectMarker) {
          await this.scheduleOwnedMultipartObjectCleanup({
            key: payload.objectKey,
            objectMarker,
            totalSize: multipart.totalSize
          });
        }
        await injectRepo(S3TtlRepoToken).deleteMultipartUpload({
          minioKey: payload.objectKey,
          bucketName: payload.bucketName,
          uploadId: multipart.uploadId
        });
      }
      throw error;
    }
  }

  /**
   * 取消 Multipart 并清理未完成分片。
   *
   * 必须先用 CAS 占用 active -> aborted，再调用 provider Abort，避免 abort 已经读到 active
   * 后被并发 complete 抢到 completing。provider Abort 失败时保留 TTL，之后仍可用 cron 或
   * 客户端重试；已处于 aborted 的重试也会再次调用 provider Abort。
   */
  async abortMultipartUpload(
    params: AbortMultipartUploadAccessParams
  ): Promise<{ bucket: string; key: string }> {
    return this.abortMultipartUploadInternal(params);
  }

  private async abortMultipartUploadInternal(
    params: AbortMultipartUploadAccessParams
  ): Promise<{ bucket: string; key: string }> {
    const payload = await verifyS3MultipartUploadSessionToken(params.token);
    const multipart = payload.multipart;
    if (!multipart) {
      throw new Error('Not a multipart upload session');
    }

    if (multipart.status === 'completing' || multipart.status === 'completed') {
      return {
        bucket: payload.bucketName,
        key: payload.objectKey
      };
    }

    const markedAborted = await markS3MultipartUploadAborted(params.token);
    if (!markedAborted) {
      const currentPayload = await verifyS3MultipartUploadSessionToken(params.token);
      const currentStatus = currentPayload.multipart?.status;

      if (currentStatus === 'completing' || currentStatus === 'completed') {
        return {
          bucket: payload.bucketName,
          key: payload.objectKey
        };
      }

      if (currentStatus !== 'aborted') {
        throw new Error(`Multipart upload session is ${currentStatus ?? 'invalid'}`);
      }
    }

    try {
      await this.client.abortMultipartUpload({
        key: payload.objectKey,
        uploadId: multipart.uploadId
      });
    } catch (error) {
      if (!isNoSuchMultipartUploadError(error)) throw error;
    }
    await injectRepo(S3TtlRepoToken).deleteMultipartUpload({
      minioKey: payload.objectKey,
      bucketName: payload.bucketName,
      uploadId: multipart.uploadId
    });

    return {
      bucket: payload.bucketName,
      key: payload.objectKey
    };
  }

  /**
   * 清理没有可用 upload session token 的过期 Multipart upload。
   * 对象存储返回 upload 不存在时按幂等成功处理，便于 TTL 任务重复执行。
   */
  async abortMultipartUploadByUploadId({
    key,
    uploadId,
    objectMarker,
    totalSize
  }: {
    key: string;
    uploadId: string;
    objectMarker?: string;
    totalSize?: number;
  }): Promise<void> {
    return this.abortMultipartUploadByUploadIdInternal({
      key,
      uploadId,
      objectMarker,
      totalSize
    });
  }

  private async abortMultipartUploadByUploadIdInternal({
    key,
    uploadId,
    objectMarker,
    totalSize
  }: {
    key: string;
    uploadId: string;
    objectMarker?: string;
    totalSize?: number;
  }): Promise<void> {
    try {
      await this.client.abortMultipartUpload({ key, uploadId });
    } catch (error) {
      if (!isNoSuchMultipartUploadError(error)) throw error;
    }

    if (objectMarker && totalSize !== undefined) {
      await this.scheduleOwnedMultipartObjectCleanup({
        key,
        objectMarker,
        totalSize
      });
    }
  }

  /**
   * 为对象 key 生成外部可访问 URL。
   *
   * 该方法只负责存储层签名，不做 team/app/dataset/user 的业务归属校验。任何 API 边界或
   * 用户可控 key 调用到这里前，必须先使用对应 S3 source 的 key helper 校验 key
   * 属于当前已鉴权资源。
   */
  async createExternalUrl(params: createPreviewUrlParams) {
    const { key, downloadParams } = buildExternalDownloadAccessParams(this.bucketName, params);

    return {
      bucket: this.bucketName,
      key,
      url: await createS3DownloadAccessUrl(downloadParams)
    };
  }

  /**
   * 批量为多个对象 key 生成外部可访问 URL，按 `S3_DOWNLOAD_URL_BATCH_MAX_SIZE` 分片调用批量签发接口，
   * 将多文件并发查询收敛为单次（或按上限分片）数据库往返。
   *
   * 该方法只负责存储层签名，不做业务归属校验；调用方必须在进入前确认所有 key 归属当前已鉴权资源。
   */
  async createExternalUrls(paramsList: readonly createPreviewUrlParams[]) {
    if (paramsList.length === 0) return [];

    const prepared = paramsList.map((params) =>
      buildExternalDownloadAccessParams(this.bucketName, params)
    );
    const results: Array<{ bucket: string; key: string; url: string }> = [];

    for (let index = 0; index < prepared.length; index += S3_DOWNLOAD_URL_BATCH_MAX_SIZE) {
      const batch = prepared.slice(index, index + S3_DOWNLOAD_URL_BATCH_MAX_SIZE);
      const urls = await createS3DownloadAccessUrls(batch.map((item) => item.downloadParams));

      batch.forEach((item, batchIndex) => {
        results.push({
          bucket: this.bucketName,
          key: item.key,
          url: urls[batchIndex]!
        });
      });
    }

    return results;
  }

  async createPreviewUrl(params: createPreviewUrlParams) {
    const parsed = CreateGetPresignedUrlParamsSchema.parse(params);

    const { key, expiredHours, responseContentType } = parsed;
    const expires = expiredHours ? expiredHours * 60 * 60 : 30 * 60; // expires 的单位是秒 默认 30 分钟

    return await this.client.generatePresignedGetUrl({
      key,
      expiredSeconds: expires,
      ...(responseContentType ? { responseContentType } : {})
    });
  }

  protected async uploadObjectWithTTL(params: {
    key: string;
    body: string | Buffer | Readable;
    filename: string;
    contentType?: string;
    contentLength?: number;
    expiredTime?: Date | null;
    signal?: AbortSignal;
  }): Promise<void> {
    assertStorageObjectKey(params.key);
    throwIfAborted(params.signal);

    if (params.expiredTime) {
      await injectRepo(S3TtlRepoToken).create({
        minioKey: params.key,
        bucketName: this.bucketName,
        expiredTime: params.expiredTime
      });
      throwIfAborted(params.signal);
    }

    await this.client.uploadObject({
      key: params.key,
      body: params.body,
      contentType: params.contentType ?? 'application/octet-stream',
      contentLength: params.contentLength,
      contentDisposition: getS3UploadContentDisposition({
        filename: params.filename,
        type: 'attachment'
      }),
      metadata: {
        originFilename: encodeS3Filename(params.filename),
        uploadTime: new Date().toISOString()
      },
      ...(params.signal ? { abortSignal: params.signal } : {})
    });
  }

  async uploadFileByBody(params: UploadFileByBodyParams) {
    const {
      key,
      body,
      filename,
      contentType,
      contentLength,
      expiredTime: rawExpiredTime
    } = UploadFileByBodySchema.parse(params);

    // undefined 默认写入 1h TTL；显式传 null 表示不过期（不写 s3_ttls），短链有效期回退系统默认天数。
    const expiredTime = rawExpiredTime === undefined ? addHours(new Date(), 1) : rawExpiredTime;

    await this.uploadObjectWithTTL({
      key,
      body,
      filename,
      contentType,
      contentLength,
      expiredTime
    });

    const fallbackExtension = resolveS3DownloadMimeFallbackExtension(contentType);
    const expiredHours = expiredTime
      ? Math.max(1, differenceInHours(expiredTime, new Date()))
      : Math.max(1, Math.ceil(getStorageFileUrlExpiredDays() * 24));

    return {
      key,
      accessUrl: await this.createExternalUrl({
        key,
        expiredHours,
        filename,
        ...(fallbackExtension ? { fallbackExtension } : {})
      })
    };
  }

  async getFileMetadata(key: string) {
    const metadataResponse = await withStorageKeyFallback(key, (candidate) =>
      this.client.getObjectMetadata({ key: candidate })
    ).catch((error) => {
      if (isFileNotFoundError(error)) {
        throw CommonErrEnum.fileNotFound;
      }
      throw error;
    });
    if (!metadataResponse) return;

    const contentLength = metadataResponse.contentLength;
    const keyFilename = getDownloadFilenameFromKey(key);
    const filename = decodeS3Filename(metadataResponse.metadata.originFilename) || keyFilename;
    // originFilename 是解码后的纯文件名（不是 URL），直接用 path.extname 解析，
    // 避免 # / ? 等文件名合法字符被当作 URL fragment/query 截断导致扩展名丢失。
    const extension =
      path.extname(filename).replace(/^\./, '').toLowerCase() ||
      path.extname(keyFilename).replace(/^\./, '').toLowerCase();
    const contentType: string = metadataResponse.contentType || 'application/octet-stream';

    return {
      filename,
      extension,
      contentType,
      contentLength
    };
  }

  async getFileStream(
    key: string,
    options?: { abortSignal?: AbortSignal; range?: { start: number; end: number } }
  ) {
    const downloadResponse = await withStorageKeyFallback(key, (candidate) =>
      this.client.downloadObject({
        key: candidate,
        ...(options?.range ? { range: options.range } : {}),
        ...(options?.abortSignal ? { abortSignal: options.abortSignal } : {})
      })
    );
    if (!downloadResponse) return;

    return downloadResponse.body;
  }

  /**
   * 未知总长流的自适应分片上传：
   * - 总大小 `<= 5 MiB` 走单次 `uploadObject`；
   * - `> 5 MiB` 自动走多厂商统一的 S3 Multipart Upload，按分片实时推流并在失败/中断时主动 abort；
   * - 若提供 `expiredTime`，会先登记 S3 TTL 以便失败或未提交的孤立对象由清理任务自动回收。
   */
  protected async uploadStreamWithMultipart(params: {
    key: string;
    body: Readable;
    contentType: string;
    filename?: string;
    expiredTime?: Date;
    signal?: AbortSignal;
  }): Promise<{ sizeBytes: number }> {
    // 1. 在任何校验或异步数据库写入（如 injectRepo(S3TtlRepoToken).create）之前立即接管上游流错误与中断信号，避免前置窗口泄漏流或抛出 uncaughtException。
    let bodyError: Error | undefined;
    const onBodyError = (error: unknown) => {
      if (!bodyError) {
        bodyError = error instanceof Error ? error : new Error(String(error));
      }
    };
    params.body.on('error', onBodyError);

    const onAbort = () => {
      if (!params.body.destroyed) {
        params.body.destroy(getAbortError(params.signal!));
      }
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });

    let uploadId: string | undefined;
    // 分片上传追踪记录与对象 Write-Ahead TTL 严格拆分为两条独立记录：
    // 即使在 completeMultipartUpload 之后、删除 multipartTtlId 之前进程中断，
    // 独立的 Write-Ahead 对象 TTL 依然存在，确保已完成但未转正的对象可被 Cron 回收，不会因 NoSuchUpload 丢失最后一条清理记录。
    let multipartTtlId: string | undefined;

    const removeMultipartTtlRecord = async () => {
      if (!multipartTtlId) return;
      await injectRepo(S3TtlRepoToken)
        .deleteById({ id: multipartTtlId })
        .catch(() => undefined);
    };

    try {
      assertStorageObjectKey(params.key);
      throwIfAborted(params.signal);

      const partSizeBytes = S3_STREAM_MULTIPART_PART_SIZE_BYTES;
      if (params.expiredTime) {
        await injectRepo(S3TtlRepoToken).create({
          minioKey: params.key,
          bucketName: this.bucketName,
          expiredTime: params.expiredTime
        });
      }

      throwIfAborted(params.signal);
      if (bodyError) throw bodyError;

      const contentDisposition = params.filename
        ? getS3UploadContentDisposition({ filename: params.filename, type: 'attachment' })
        : undefined;
      const metadata = params.filename
        ? {
            uploadTime: new Date().toISOString(),
            originFilename: encodeS3Filename(params.filename)
          }
        : undefined;

      const pendingChunks: Buffer[] = [];
      let pendingBytes = 0;
      let totalBytes = 0;
      let partNumber = 0;
      const parts: Array<{ partNumber: number; etag: string }> = [];

      const toChunkBuffer = (rawChunk: unknown): Buffer => {
        if (Buffer.isBuffer(rawChunk)) return rawChunk;
        if (rawChunk instanceof Uint8Array) {
          return Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength);
        }
        if (typeof rawChunk === 'string') return Buffer.from(rawChunk, 'utf8');
        throw new TypeError('Unsupported upload stream chunk type');
      };

      const combinePendingChunks = (): Buffer =>
        pendingBytes === 0
          ? Buffer.alloc(0)
          : pendingChunks.length === 1
            ? pendingChunks[0]
            : Buffer.concat(pendingChunks, pendingBytes);

      const pullPartBuffer = (targetSize: number): Buffer => {
        const combined = combinePendingChunks();
        const part = combined.subarray(0, targetSize);
        const rest = combined.subarray(targetSize);
        pendingChunks.length = 0;
        // 复制剩余切片，避免在整块传完后继续引用上一个 5 MiB slab。
        if (rest.length > 0) pendingChunks.push(Buffer.from(rest));
        pendingBytes = rest.length;
        return part;
      };

      // 2. 逐块推流：<= partSizeBytes 单次上传，超出后自动切换 S3 Multipart Upload。
      for await (const rawChunk of params.body) {
        throwIfAborted(params.signal);
        if (bodyError) throw bodyError;
        const buf = toChunkBuffer(rawChunk);
        if (buf.length === 0) continue;

        pendingChunks.push(buf);
        pendingBytes += buf.length;
        totalBytes += buf.length;

        while (pendingBytes > partSizeBytes) {
          throwIfAborted(params.signal);
          if (!uploadId) {
            const initiated = await this.client.createMultipartUpload({
              key: params.key,
              contentType: params.contentType,
              ...(contentDisposition ? { contentDisposition } : {}),
              ...(metadata ? { metadata } : {})
            });
            uploadId = initiated.uploadId;

            try {
              const tempTtlDoc = await injectRepo(S3TtlRepoToken).create({
                minioKey: params.key,
                bucketName: this.bucketName,
                expiredTime: addHours(new Date(), S3_MULTIPART_SESSION_EXPIRE_HOURS),
                multipart: { uploadId }
              });
              multipartTtlId = tempTtlDoc._id;
            } catch (ttlError) {
              logger.warn('Failed to persist temporary multipart TTL record', {
                key: params.key,
                uploadId,
                error: ttlError
              });
            }
          }

          partNumber += 1;
          const partBuffer = pullPartBuffer(partSizeBytes);
          const uploaded = await this.client.uploadMultipartPart({
            key: params.key,
            uploadId,
            partNumber,
            body: partBuffer,
            contentLength: partBuffer.length,
            ...(params.signal ? { abortSignal: params.signal } : {})
          });
          parts.push({ partNumber, etag: uploaded.etag });
        }
      }

      throwIfAborted(params.signal);
      if (bodyError) throw bodyError;

      if (!uploadId) {
        const singleBuffer = combinePendingChunks();
        await this.client.uploadObject({
          key: params.key,
          body: singleBuffer,
          contentType: params.contentType,
          contentLength: singleBuffer.length,
          ...(contentDisposition ? { contentDisposition } : {}),
          ...(metadata ? { metadata } : {}),
          ...(params.signal ? { abortSignal: params.signal } : {})
        });
        return { sizeBytes: totalBytes };
      }

      if (pendingBytes > 0) {
        partNumber += 1;
        const tailBuffer = combinePendingChunks();
        const uploadedTail = await this.client.uploadMultipartPart({
          key: params.key,
          uploadId,
          partNumber,
          body: tailBuffer,
          contentLength: tailBuffer.length,
          ...(params.signal ? { abortSignal: params.signal } : {})
        });
        parts.push({ partNumber, etag: uploadedTail.etag });
      }

      await this.client.completeMultipartUpload({
        key: params.key,
        uploadId,
        parts
      });
      await removeMultipartTtlRecord();
      return { sizeBytes: totalBytes };
    } catch (error) {
      if (uploadId) {
        let abortedOnProvider = false;
        try {
          await this.client.abortMultipartUpload({ key: params.key, uploadId });
          abortedOnProvider = true;
        } catch (abortError) {
          if (isNoSuchMultipartUploadError(abortError)) {
            abortedOnProvider = true;
          } else {
            logger.warn('Failed to abort streaming multipart upload; keeping TTL marker for GC', {
              key: params.key,
              uploadId,
              error: abortError
            });
          }
        }
        if (abortedOnProvider) {
          await removeMultipartTtlRecord();
        }
      }
      throw error;
    } finally {
      params.signal?.removeEventListener('abort', onAbort);
      if (!params.body.destroyed) {
        params.body.destroy();
      }
    }
  }
}
