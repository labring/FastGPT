import type {
  CreateS3DownloadAliasRecord,
  CreateS3UploadSessionRecord,
  S3DownloadAliasRecord,
  S3UploadSessionRecord
} from './types';

export type S3DownloadAliasStore = {
  findByAliasKeys: (aliasKeys: string[]) => Promise<S3DownloadAliasRecord[]>;
  /** 单次往返查询别名并返回存储权威当前时刻，供签发与续租统一时钟。 */
  findByAliasKeysWithNow?: (aliasKeys: string[]) => Promise<{
    records: S3DownloadAliasRecord[];
    now: Date;
  }>;
  findByAliasId: (aliasId: string) => Promise<S3DownloadAliasRecord | null>;
  createMany: (records: CreateS3DownloadAliasRecord[]) => Promise<S3DownloadAliasRecord[]>;
  touchLeases: (params: { aliasId: string; purgeAt: Date; lastIssuedAt: Date }[]) => Promise<void>;
  disableByAliasId: (params: { aliasId: string; disabledAt: Date }) => Promise<void>;
  deleteByObject: (params: { bucketName: string; objectKey: string }) => Promise<void>;
  deleteByObjects: (params: { bucketName: string; objectKeys: string[] }) => Promise<void>;
};

export type S3UploadSessionStore = {
  create: (record: CreateS3UploadSessionRecord) => Promise<S3UploadSessionRecord>;
  findByTokenHash: (tokenHash: string) => Promise<S3UploadSessionRecord | null>;
  markUsed: (params: { tokenHash: string; usedAt: Date }) => Promise<void>;
  markMultipartCompleting: (params: {
    tokenHash: string;
    completionAttemptId: string;
    completingAt: Date;
    /** 兼容旧绝对抢占截止点；同时传入 `leaseMs` 时由 `leaseMs` 优先接管。 */
    reclaimBefore?: Date;
    /** 相对租期毫秒数；显式传入时优先于 `reclaimBefore`。 */
    leaseMs?: number;
  }) => Promise<string | null>;
  markMultipartCompleted: (params: {
    tokenHash: string;
    completionAttemptId: string;
    completedAt: Date;
  }) => Promise<boolean>;
  markMultipartCompleteFailed: (params: {
    tokenHash: string;
    completionAttemptId: string;
    abortedAt: Date;
  }) => Promise<boolean>;
  markMultipartAborted: (params: { tokenHash: string; abortedAt: Date }) => Promise<boolean>;
  revoke: (params: { tokenHash: string; revokedAt: Date }) => Promise<void>;
};
