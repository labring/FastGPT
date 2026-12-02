import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type {
  S3UploadSessionDomainDTO,
  S3UploadSessionRepository
} from '@fastgpt/dal/db/repos/s3UploadSession/repo.type';
import { S3UploadSessionService } from '@fastgpt/service/common/s3/accessLink/uploadSession/sessionService';
import { createS3UploadSessionStore } from '@fastgpt/service/common/s3/accessLink/uploadSession/store';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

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

  const repo: S3UploadSessionRepository = {
    create,
    findByTokenHash,
    markUsed,
    markMultipartCompleting,
    markMultipartCompleted,
    markMultipartCompleteFailed,
    markMultipartAborted,
    revoke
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
    revoke
  };
};

describe('S3UploadSessionService (DI unit tests)', () => {
  it('delegates create, reads, CAS state transitions, and tx forwarding to repository', async () => {
    const mocks = createMockRepo();
    const service = new S3UploadSessionService({ s3UploadSessionRepo: mocks.repo });
    const fakeTx = createTestDbSession();
    const fixedNow = new Date('2026-12-01T12:00:00.000Z');
    const leaseMs = 300_000;
    const expiresAt = new Date('2026-12-01T13:00:00.000Z');

    const created = await service.create({
      data: {
        tokenHash: 'b'.repeat(64),
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team-1/large.bin',
        maxSize: 10 * 1024 * 1024,
        uploadPolicy: { defaultContentType: 'application/octet-stream' },
        metadata: { fastgptMultipartMarker: 'marker-1', extraKey: 'keep-me' },
        expiresAt,
        multipart: {
          uploadId: 'upload-1',
          partSize: 5 * 1024 * 1024,
          totalSize: 8 * 1024 * 1024,
          status: 'active'
        }
      },
      tx: fakeTx
    });
    expect(created.tokenHash).toBe('b'.repeat(64));
    expect(created.metadata).toEqual({ fastgptMultipartMarker: 'marker-1', extraKey: 'keep-me' });
    expect(mocks.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ tokenHash: 'b'.repeat(64) }),
      tx: fakeTx
    });

    mocks.findByTokenHash.mockResolvedValueOnce(created);
    expect(
      await service.findByTokenHash({
        tokenHash: 'b'.repeat(64),
        tx: fakeTx,
        useReadReplica: true
      })
    ).toBe(created);
    expect(mocks.findByTokenHash).toHaveBeenCalledWith({
      tokenHash: 'b'.repeat(64),
      tx: fakeTx,
      useReadReplica: true
    });

    expect(
      await service.markUsed({ tokenHash: 'b'.repeat(64), usedAt: fixedNow, tx: fakeTx })
    ).toBe(true);
    expect(mocks.markUsed).toHaveBeenCalledWith({
      tokenHash: 'b'.repeat(64),
      usedAt: fixedNow,
      tx: fakeTx
    });

    expect(
      await service.markMultipartCompleting({
        tokenHash: 'b'.repeat(64),
        completionAttemptId: 'attempt-1',
        leaseMs,
        tx: fakeTx
      })
    ).toBe('attempt-1');
    expect(mocks.markMultipartCompleting).toHaveBeenCalledWith({
      tokenHash: 'b'.repeat(64),
      completionAttemptId: 'attempt-1',
      leaseMs,
      tx: fakeTx
    });

    expect(
      await service.markMultipartCompleted({
        tokenHash: 'b'.repeat(64),
        completionAttemptId: 'attempt-1',
        completedAt: fixedNow,
        tx: fakeTx
      })
    ).toBe(true);
    expect(mocks.markMultipartCompleted).toHaveBeenCalledWith({
      tokenHash: 'b'.repeat(64),
      completionAttemptId: 'attempt-1',
      completedAt: fixedNow,
      tx: fakeTx
    });

    mocks.markMultipartCompleteFailed.mockResolvedValueOnce(false);
    expect(
      await service.markMultipartCompleteFailed({
        tokenHash: 'b'.repeat(64),
        completionAttemptId: 'stale-attempt',
        abortedAt: fixedNow,
        tx: fakeTx
      })
    ).toBe(false);
    expect(mocks.markMultipartCompleteFailed).toHaveBeenCalledWith({
      tokenHash: 'b'.repeat(64),
      completionAttemptId: 'stale-attempt',
      abortedAt: fixedNow,
      tx: fakeTx
    });

    expect(
      await service.markMultipartAborted({
        tokenHash: 'b'.repeat(64),
        abortedAt: fixedNow,
        tx: fakeTx
      })
    ).toBe(true);
    expect(mocks.markMultipartAborted).toHaveBeenCalledWith({
      tokenHash: 'b'.repeat(64),
      abortedAt: fixedNow,
      tx: fakeTx
    });

    expect(
      await service.revoke({ tokenHash: 'b'.repeat(64), revokedAt: fixedNow, tx: fakeTx })
    ).toBe(true);
    expect(mocks.revoke).toHaveBeenCalledWith({
      tokenHash: 'b'.repeat(64),
      revokedAt: fixedNow,
      tx: fakeTx
    });
  });

  it('adapts service DTOs to SDK S3UploadSessionStore without leaking _id and propagates repository errors', async () => {
    const mocks = createMockRepo();
    const service = new S3UploadSessionService({ s3UploadSessionRepo: mocks.repo });
    const store = createS3UploadSessionStore(service);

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
});
