import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import type {
  S3UploadSessionDomainDTO,
  S3UploadSessionRepository
} from '@fastgpt/dal/db/repos/s3UploadSession/repo.type';
import {
  CreateS3UploadAccessUrlParamsSchema,
  ParsedS3SignedDownloadAliasSchema,
  S3ProxyUploadPayloadSchema
} from '@fastgpt/service/common/s3/accessLink/type';
import { ChatFileUploadSchema } from '@fastgpt/service/common/s3/sources/chat/type';
import {
  ResolvedUploadFileSchema,
  UploadFileEvidenceSchema,
  UploadRejectReasonSchema
} from '@fastgpt/service/common/s3/uploadPolicy/type';
import { createS3UploadSessionStore } from '@fastgpt/service/common/s3/accessLink/uploadSession/store';

const createSampleDTO = (
  overrides: Partial<S3UploadSessionDomainDTO> = {}
): S3UploadSessionDomainDTO => {
  const baseTime = new Date('2026-12-01T10:00:00.000Z');
  return {
    _id: createEntityId(),
    tokenHash: 'a'.repeat(64),
    bucketName: 'fastgpt-private',
    objectKey: 'dataset/team-1/file.txt',
    maxSize: 1024 * 1024,
    uploadPolicy: {
      defaultContentType: 'text/plain',
      allowedExtensions: ['.txt'],
      extensionRules: [{ extension: '.txt', source: 'builtin', verification: 'text' }],
      allowedMimeTypes: ['text/plain'],
      fallbackExtension: '.txt',
      allowMissingExtension: false,
      textFallbackExtension: '.txt'
    },
    fileHint: {
      filename: 'file.txt',
      contentType: 'text/plain',
      declaredExtension: '.txt',
      declaredFilename: 'file.txt',
      source: 'local-file',
      size: 128
    },
    metadata: {
      originFilename: 'file.txt',
      customTag: 'alpha'
    },
    createTime: baseTime,
    expiresAt: new Date('2026-12-01T11:00:00.000Z'),
    ...overrides
  };
};

const createMockRepo = () => {
  const create = vi.fn<S3UploadSessionRepository['create']>(async ({ data }) =>
    createSampleDTO({
      _id: data._id ?? createEntityId(),
      tokenHash: data.tokenHash,
      bucketName: data.bucketName,
      objectKey: data.objectKey,
      maxSize: data.maxSize,
      uploadPolicy: data.uploadPolicy,
      fileHint: data.fileHint,
      metadata: data.metadata,
      createTime: data.createTime ?? new Date('2026-12-01T10:00:00.000Z'),
      expiresAt: data.expiresAt,
      usedAt: data.usedAt,
      revokedAt: data.revokedAt,
      multipart: data.multipart
    })
  );
  const findByTokenHash = vi.fn<S3UploadSessionRepository['findByTokenHash']>(async () => null);
  const markUsed = vi.fn<S3UploadSessionRepository['markUsed']>(async () => true);
  const markMultipartCompleting = vi.fn<S3UploadSessionRepository['markMultipartCompleting']>(
    async ({ completionAttemptId }) => completionAttemptId
  );
  const markMultipartCompleted = vi.fn<S3UploadSessionRepository['markMultipartCompleted']>(
    async () => true
  );
  const markMultipartCompleteFailed = vi.fn<
    S3UploadSessionRepository['markMultipartCompleteFailed']
  >(async () => true);
  const markMultipartAborted = vi.fn<S3UploadSessionRepository['markMultipartAborted']>(
    async () => true
  );
  const revoke = vi.fn<S3UploadSessionRepository['revoke']>(async () => true);
  const deleteExpiredBefore = vi.fn<S3UploadSessionRepository['deleteExpiredBefore']>(
    async () => 0
  );

  const repo: S3UploadSessionRepository = {
    create,
    findByTokenHash,
    markUsed,
    markMultipartCompleting,
    markMultipartCompleted,
    markMultipartCompleteFailed,
    markMultipartAborted,
    revoke,
    deleteExpiredBefore
  };

  return {
    repo,
    create,
    findByTokenHash,
    markUsed,
    markMultipartCompleting,
    markMultipartCompleted,
    markMultipartCompleteFailed,
    markMultipartAborted,
    revoke,
    deleteExpiredBefore
  };
};

describe('createS3UploadSessionStore & S3 upload schemas (DI unit tests)', () => {
  it('adapts repository DTOs to SDK S3UploadSessionStore without leaking _id and aligns reclaimBefore / leaseMs boundaries', async () => {
    const mocks = createMockRepo();
    const store = createS3UploadSessionStore(mocks.repo);

    const fixedNow = new Date('2026-12-01T12:00:00.000Z');
    const expiresAt = new Date('2026-12-01T13:00:00.000Z');
    const sampleWithOptionals = createSampleDTO({
      usedAt: fixedNow,
      revokedAt: fixedNow,
      multipart: {
        uploadId: 'upload-2',
        partSize: 1024,
        totalSize: 2048,
        status: 'completing',
        completionAttemptId: 'attempt-2',
        completingAt: fixedNow
      }
    });

    mocks.create.mockResolvedValueOnce(sampleWithOptionals);
    const createdRecord = await store.create({
      tokenHash: sampleWithOptionals.tokenHash,
      bucketName: sampleWithOptionals.bucketName,
      objectKey: sampleWithOptionals.objectKey,
      maxSize: sampleWithOptionals.maxSize,
      uploadPolicy: sampleWithOptionals.uploadPolicy,
      fileHint: sampleWithOptionals.fileHint,
      metadata: sampleWithOptionals.metadata,
      createTime: sampleWithOptionals.createTime,
      expiresAt,
      usedAt: fixedNow,
      revokedAt: fixedNow,
      multipart: sampleWithOptionals.multipart
    });

    expect('_id' in createdRecord).toBe(false);
    expect(createdRecord).toEqual({
      tokenHash: sampleWithOptionals.tokenHash,
      bucketName: sampleWithOptionals.bucketName,
      objectKey: sampleWithOptionals.objectKey,
      maxSize: sampleWithOptionals.maxSize,
      uploadPolicy: sampleWithOptionals.uploadPolicy,
      fileHint: sampleWithOptionals.fileHint,
      metadata: sampleWithOptionals.metadata,
      createTime: sampleWithOptionals.createTime,
      expiresAt: sampleWithOptionals.expiresAt,
      usedAt: fixedNow,
      revokedAt: fixedNow,
      multipart: sampleWithOptionals.multipart
    });

    const minimalDto = createSampleDTO({
      fileHint: undefined,
      metadata: undefined,
      usedAt: undefined,
      revokedAt: undefined,
      multipart: undefined
    });
    mocks.findByTokenHash.mockResolvedValueOnce(minimalDto).mockResolvedValueOnce(null);

    const foundRecord = await store.findByTokenHash(minimalDto.tokenHash);
    expect(foundRecord).not.toBeNull();
    expect('_id' in foundRecord!).toBe(false);
    expect('fileHint' in foundRecord!).toBe(false);
    expect('metadata' in foundRecord!).toBe(false);
    expect('usedAt' in foundRecord!).toBe(false);
    expect('revokedAt' in foundRecord!).toBe(false);
    expect('multipart' in foundRecord!).toBe(false);
    expect(await store.findByTokenHash('missing')).toBeNull();

    await expect(
      store.markUsed({ tokenHash: minimalDto.tokenHash, usedAt: fixedNow })
    ).resolves.toBeUndefined();
    expect(mocks.markUsed).toHaveBeenCalledWith({
      tokenHash: minimalDto.tokenHash,
      usedAt: fixedNow
    });

    await expect(
      store.markMultipartCompleting({
        tokenHash: minimalDto.tokenHash,
        completionAttemptId: 'attempt-3',
        completingAt: fixedNow,
        leaseMs: 300_000
      })
    ).resolves.toBe('attempt-3');
    expect(mocks.markMultipartCompleting).toHaveBeenLastCalledWith({
      tokenHash: minimalDto.tokenHash,
      completionAttemptId: 'attempt-3',
      leaseMs: 300_000
    });

    await expect(
      store.markMultipartCompleting({
        tokenHash: minimalDto.tokenHash,
        completionAttemptId: 'attempt-4',
        completingAt: fixedNow,
        reclaimBefore: new Date(fixedNow.getTime() - 120_000)
      })
    ).resolves.toBe('attempt-4');
    expect(mocks.markMultipartCompleting).toHaveBeenLastCalledWith({
      tokenHash: minimalDto.tokenHash,
      completionAttemptId: 'attempt-4',
      leaseMs: 120_000
    });

    // reclaimBefore >= completingAt 折算为 0ms（允许立即抢占），而非错误钳制为 1ms
    await expect(
      store.markMultipartCompleting({
        tokenHash: minimalDto.tokenHash,
        completionAttemptId: 'attempt-immediate',
        completingAt: fixedNow,
        reclaimBefore: new Date(fixedNow.getTime() + 5_000)
      })
    ).resolves.toBe('attempt-immediate');
    expect(mocks.markMultipartCompleting).toHaveBeenLastCalledWith({
      tokenHash: minimalDto.tokenHash,
      completionAttemptId: 'attempt-immediate',
      leaseMs: 0
    });

    // 非法 leaseMs（负数 / 浮点 / NaN）在边界立即抛 RangeError，不穿透到 DAL 抛未映射 ZodError
    for (const invalidLeaseMs of [-1, 1.5, Number.NaN]) {
      await expect(
        store.markMultipartCompleting({
          tokenHash: minimalDto.tokenHash,
          completionAttemptId: 'attempt-invalid',
          completingAt: fixedNow,
          leaseMs: invalidLeaseMs
        })
      ).rejects.toBeInstanceOf(RangeError);
    }

    await expect(
      store.markMultipartCompleting({
        tokenHash: minimalDto.tokenHash,
        completionAttemptId: 'attempt-5',
        completingAt: fixedNow,
        leaseMs: 300_000,
        reclaimBefore: new Date(fixedNow.getTime() - 30_000)
      })
    ).resolves.toBe('attempt-5');
    expect(mocks.markMultipartCompleting).toHaveBeenLastCalledWith({
      tokenHash: minimalDto.tokenHash,
      completionAttemptId: 'attempt-5',
      leaseMs: 300_000
    });

    await expect(
      store.markMultipartCompleted({
        tokenHash: minimalDto.tokenHash,
        completionAttemptId: 'attempt-3',
        completedAt: fixedNow
      })
    ).resolves.toBe(true);

    await expect(
      store.markMultipartCompleteFailed({
        tokenHash: minimalDto.tokenHash,
        completionAttemptId: 'attempt-3',
        abortedAt: fixedNow
      })
    ).resolves.toBe(true);

    await expect(
      store.markMultipartAborted({
        tokenHash: minimalDto.tokenHash,
        abortedAt: fixedNow
      })
    ).resolves.toBe(true);

    await expect(
      store.revoke({ tokenHash: minimalDto.tokenHash, revokedAt: fixedNow })
    ).resolves.toBeUndefined();

    const conflictErr = new DbUniqueConflictError({ table: 's3_upload_sessions' });
    mocks.create.mockRejectedValueOnce(conflictErr);
    await expect(
      store.create({
        tokenHash: 'dup'.padEnd(64, '0'),
        bucketName: 'fastgpt-private',
        objectKey: 'chat/dup.txt',
        maxSize: 1024,
        uploadPolicy: { defaultContentType: 'text/plain' },
        expiresAt
      })
    ).rejects.toBe(conflictErr);
  });

  it('tolerates legacy float maxSize/fileHint.size on S3ProxyUploadPayloadSchema while rejecting completionAttemptId on create', () => {
    // 历史记录中若存在浮点 maxSize / fileHint.size，读路径代理载荷必须无损解析不报 500
    const parsedProxy = S3ProxyUploadPayloadSchema.parse({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/legacy.txt',
      maxSize: 1024.5,
      uploadPolicy: { defaultContentType: 'text/plain' },
      fileHint: {
        filename: 'legacy.txt',
        size: 128.5
      }
    });
    expect(parsedProxy.maxSize).toBe(1024.5);
    expect(parsedProxy.fileHint?.size).toBe(128.5);

    // 写路径创建契约必须拒绝伪造的 completionAttemptId
    expect(
      CreateS3UploadAccessUrlParamsSchema.safeParse({
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team-1/file.bin',
        expiredTime: new Date('2026-12-01T13:00:00.000Z'),
        maxSize: 1024 * 1024,
        uploadPolicy: { defaultContentType: 'application/octet-stream' },
        multipart: {
          uploadId: 'u-1',
          partSize: 1024,
          totalSize: 2048,
          status: 'active',
          completionAttemptId: 'forged-attempt'
        }
      }).success
    ).toBe(false);
  });

  it('degrades unknown upload source enums on proxy read while failing closed on create write and security/protocol boundaries', () => {
    const parsedProxy = S3ProxyUploadPayloadSchema.parse({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/future.txt',
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'text/plain',
        extensionRules: [{ extension: '.txt', source: 'future-plugin', verification: 'text' }]
      },
      fileHint: {
        filename: 'future.txt',
        source: 'future-origin'
      }
    });
    expect(parsedProxy.uploadPolicy.extensionRules).toEqual([
      { extension: '.txt', source: 'builtin', verification: 'text' }
    ]);
    expect(parsedProxy.fileHint).toEqual({ filename: 'future.txt' });
    expect(parsedProxy.fileHint?.source).toBeUndefined();

    // 写路径创建契约对同一批未知来源必须逐字段拒绝，防止误接读契约静默降级
    const validCreateParams = {
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/future.txt',
      expiredTime: new Date('2026-12-01T13:00:00.000Z'),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'text/plain',
        extensionRules: [
          { extension: '.txt', source: 'builtin' as const, verification: 'text' as const }
        ]
      },
      fileHint: {
        filename: 'future.txt',
        source: 'local-file' as const
      }
    };
    expect(CreateS3UploadAccessUrlParamsSchema.safeParse(validCreateParams).success).toBe(true);

    const badRuleSource = CreateS3UploadAccessUrlParamsSchema.safeParse({
      ...validCreateParams,
      uploadPolicy: {
        ...validCreateParams.uploadPolicy,
        extensionRules: [{ extension: '.txt', source: 'future-plugin', verification: 'text' }]
      }
    });
    expect(badRuleSource.success).toBe(false);
    if (!badRuleSource.success) {
      expect(badRuleSource.error.issues[0]).toMatchObject({
        code: 'invalid_value',
        path: ['uploadPolicy', 'extensionRules', 0, 'source']
      });
    }

    const badHintSource = CreateS3UploadAccessUrlParamsSchema.safeParse({
      ...validCreateParams,
      fileHint: {
        ...validCreateParams.fileHint,
        source: 'future-origin'
      }
    });
    expect(badHintSource.success).toBe(false);
    if (!badHintSource.success) {
      expect(badHintSource.error.issues[0]).toMatchObject({
        code: 'invalid_value',
        path: ['fileHint', 'source']
      });
    }

    // 校验模式（verification）、下载签名协议版本、聊天文件 sourceType 与安全裁决契约均 fail-closed
    expect(
      S3ProxyUploadPayloadSchema.safeParse({
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team-1/bad.txt',
        maxSize: 1024,
        uploadPolicy: {
          defaultContentType: 'text/plain',
          extensionRules: [{ extension: '.txt', verification: 'future-scan' }]
        }
      }).success
    ).toBe(false);
    expect(
      ParsedS3SignedDownloadAliasSchema.safeParse({
        version: 'v3',
        aliasId: 'alias12345678',
        expMinute36: '12345',
        sig: 'signature12345678'
      }).success
    ).toBe(false);
    expect(
      ChatFileUploadSchema.safeParse({
        sourceType: 'future_source',
        sourceId: createEntityId(),
        chatId: 'chat-1',
        uId: 'u-1',
        filename: 'a.txt'
      }).success
    ).toBe(false);
    expect(UploadFileEvidenceSchema.safeParse({ isTextLike: true, source: 'future' }).success).toBe(
      false
    );
    expect(
      ResolvedUploadFileSchema.safeParse({
        filename: 'a.txt',
        contentType: 'text/plain',
        extension: '.txt',
        detectionSource: 'future',
        correctedFilename: false
      }).success
    ).toBe(false);
    expect(UploadRejectReasonSchema.safeParse('future-reason').success).toBe(false);
  });
});
