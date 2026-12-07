import type { S3UploadSessionRecord, S3UploadSessionStore } from '@fastgpt-sdk/storage';
import { injectRepo } from '@fastgpt/dal/db/container';
import { S3UploadSessionRepoToken } from '@fastgpt/dal/db/repos/s3UploadSession/repo';
import type {
  S3UploadSessionDomainDTO,
  S3UploadSessionRepository
} from '@fastgpt/dal/db/repos/s3UploadSession/repo.type';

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

/** 构建基于 `S3UploadSessionRepository` 的 SDK `S3UploadSessionStore` 适配器（直连仓储，去除纯透传服务壳）。 */
export const createS3UploadSessionStore = (
  repo: S3UploadSessionRepository = injectRepo(S3UploadSessionRepoToken)
): S3UploadSessionStore => ({
  create: async (record) => {
    const created = await repo.create({ data: record });
    return toUploadSessionRecord(created);
  },
  findByTokenHash: async (tokenHash) => {
    const record = await repo.findByTokenHash({ tokenHash });
    return record ? toUploadSessionRecord(record) : null;
  },
  markUsed: async ({ tokenHash, usedAt }) => {
    await repo.markUsed({ tokenHash, usedAt });
  },
  markMultipartCompleting: async ({
    tokenHash,
    completionAttemptId,
    completingAt,
    reclaimBefore,
    leaseMs
  }) => {
    if (leaseMs !== undefined && (!Number.isSafeInteger(leaseMs) || leaseMs < 0)) {
      throw new RangeError('leaseMs must be a non-negative safe integer');
    }
    // 兼容旧绝对截止点 reclaimBefore：当 reclaimBefore >= completingAt 时折算为 0ms（允许立即抢占），与 SDK 内存 store 语义对齐。
    const resolvedLeaseMs =
      leaseMs !== undefined
        ? leaseMs
        : reclaimBefore !== undefined
          ? Math.max(0, completingAt.getTime() - reclaimBefore.getTime())
          : undefined;
    return repo.markMultipartCompleting({
      tokenHash,
      completionAttemptId,
      leaseMs: resolvedLeaseMs
    });
  },
  markMultipartCompleted: async ({ tokenHash, completionAttemptId, completedAt }) => {
    return repo.markMultipartCompleted({
      tokenHash,
      completionAttemptId,
      completedAt
    });
  },
  markMultipartCompleteFailed: async ({ tokenHash, completionAttemptId, abortedAt }) => {
    return repo.markMultipartCompleteFailed({
      tokenHash,
      completionAttemptId,
      abortedAt
    });
  },
  markMultipartAborted: async ({ tokenHash, abortedAt }) => {
    return repo.markMultipartAborted({ tokenHash, abortedAt });
  },
  revoke: async ({ tokenHash, revokedAt }) => {
    await repo.revoke({ tokenHash, revokedAt });
  }
});

export const s3UploadSessionStore = createS3UploadSessionStore();
