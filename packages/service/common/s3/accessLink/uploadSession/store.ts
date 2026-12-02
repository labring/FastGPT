import type { S3UploadSessionRecord, S3UploadSessionStore } from '@fastgpt-sdk/storage';
import type { S3UploadSessionDomainDTO } from '@fastgpt/dal/db/repos/s3UploadSession/repo.type';
import { s3UploadSessionService, type S3UploadSessionService } from './sessionService';

const toUploadSessionRecord = (dto: S3UploadSessionDomainDTO): S3UploadSessionRecord => ({
  tokenHash: dto.tokenHash,
  bucketName: dto.bucketName,
  objectKey: dto.objectKey,
  maxSize: dto.maxSize,
  uploadPolicy: dto.uploadPolicy,
  ...(dto.fileHint !== undefined ? { fileHint: dto.fileHint } : {}),
  ...(dto.metadata !== undefined ? { metadata: dto.metadata } : {}),
  createTime: dto.createTime,
  expiresAt: dto.expiresAt,
  ...(dto.usedAt !== undefined ? { usedAt: dto.usedAt } : {}),
  ...(dto.revokedAt !== undefined ? { revokedAt: dto.revokedAt } : {}),
  ...(dto.multipart !== undefined ? { multipart: dto.multipart } : {})
});

/** 构建基于 `S3UploadSessionService` 的 SDK `S3UploadSessionStore` 适配器。 */
export const createS3UploadSessionStore = (
  service: S3UploadSessionService = s3UploadSessionService
): S3UploadSessionStore => ({
  create: async (record) => {
    const created = await service.create({ data: record });
    return toUploadSessionRecord(created);
  },
  findByTokenHash: async (tokenHash) => {
    const record = await service.findByTokenHash({ tokenHash });
    return record ? toUploadSessionRecord(record) : null;
  },
  markUsed: async ({ tokenHash, usedAt }) => {
    await service.markUsed({ tokenHash, usedAt });
  },
  markMultipartCompleting: async ({
    tokenHash,
    completionAttemptId,
    completingAt,
    reclaimBefore,
    leaseMs
  }) => {
    const resolvedLeaseMs =
      leaseMs ??
      (reclaimBefore !== undefined
        ? Math.max(1, completingAt.getTime() - reclaimBefore.getTime())
        : undefined);
    return service.markMultipartCompleting({
      tokenHash,
      completionAttemptId,
      leaseMs: resolvedLeaseMs
    });
  },
  markMultipartCompleted: async ({ tokenHash, completionAttemptId, completedAt }) => {
    return service.markMultipartCompleted({
      tokenHash,
      completionAttemptId,
      completedAt
    });
  },
  markMultipartCompleteFailed: async ({ tokenHash, completionAttemptId, abortedAt }) => {
    return service.markMultipartCompleteFailed({
      tokenHash,
      completionAttemptId,
      abortedAt
    });
  },
  markMultipartAborted: async ({ tokenHash, abortedAt }) => {
    return service.markMultipartAborted({ tokenHash, abortedAt });
  },
  revoke: async ({ tokenHash, revokedAt }) => {
    await service.revoke({ tokenHash, revokedAt });
  }
});

export const s3UploadSessionStore = createS3UploadSessionStore();
