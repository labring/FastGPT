import z from 'zod';
import { MAX_MULTIPART_PART_COUNT } from '@fastgpt/global/common/file/constants';
import {
  S3MultipartUploadStatusSchema,
  S3UploadExtensionRuleBaseSchema,
  S3UploadExtensionRuleSourceReadSchema,
  S3UploadExtensionRuleVerificationSchema,
  S3UploadFileHintSourceReadSchema,
  S3UploadPolicyBaseSchema,
  UploadFileHintSchema
} from '@fastgpt/global/common/file/s3/type';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

// Zod 4 的 z.number().int() 已内置 Number.isSafeInteger 约束。
const PositiveSafeIntegerSchema = z.number().int().positive();
const NonNegativeSafeIntegerSchema = z.number().int().nonnegative();

export const S3UploadExtensionRuleReadSchema = S3UploadExtensionRuleBaseSchema.extend({
  source: S3UploadExtensionRuleSourceReadSchema,
  verification: optionalNullToUndefined(S3UploadExtensionRuleVerificationSchema)
});
export type S3UploadExtensionRuleDTO = z.infer<typeof S3UploadExtensionRuleReadSchema>;

export const S3UploadPolicyReadSchema = S3UploadPolicyBaseSchema.extend({
  allowedExtensions: optionalNullToUndefined(z.array(z.string().min(1))),
  extensionRules: optionalNullToUndefined(z.array(S3UploadExtensionRuleReadSchema)),
  allowedMimeTypes: optionalNullToUndefined(z.array(z.string().min(1))),
  fallbackExtension: optionalNullToUndefined(z.string().min(1)),
  allowMissingExtension: optionalNullToUndefined(z.boolean()),
  allowAnyFileType: optionalNullToUndefined(z.boolean()),
  textFallbackExtension: optionalNullToUndefined(z.string().min(1))
});
export type S3UploadPolicyDTO = z.infer<typeof S3UploadPolicyReadSchema>;

export const S3UploadFileHintReadSchema = UploadFileHintSchema.extend({
  contentType: optionalNullToUndefined(z.string().min(1)),
  declaredExtension: optionalNullToUndefined(z.string().min(1)),
  declaredFilename: optionalNullToUndefined(z.string().min(1)),
  source: S3UploadFileHintSourceReadSchema,
  size: optionalNullToUndefined(z.number().finite().nonnegative())
});
export type S3UploadFileHintDTO = z.infer<typeof S3UploadFileHintReadSchema>;

export const S3MultipartUploadSessionReadSchema = z.object({
  uploadId: z.string().min(1),
  partSize: PositiveSafeIntegerSchema,
  totalSize: PositiveSafeIntegerSchema,
  status: S3MultipartUploadStatusSchema,
  completionAttemptId: optionalNullToUndefined(z.string().min(1)),
  completingAt: optionalNullToUndefined(PersistedDateSchema),
  completedAt: optionalNullToUndefined(PersistedDateSchema),
  abortedAt: optionalNullToUndefined(PersistedDateSchema)
});
export type S3MultipartUploadSessionDTO = z.infer<typeof S3MultipartUploadSessionReadSchema>;

export const S3MultipartUploadSessionWriteSchema = z
  .object({
    uploadId: z.string().min(1),
    partSize: PositiveSafeIntegerSchema,
    totalSize: PositiveSafeIntegerSchema,
    status: S3MultipartUploadStatusSchema,
    completionAttemptId: z.string().min(1).optional(),
    completingAt: PersistedDateSchema.optional(),
    completedAt: PersistedDateSchema.optional(),
    abortedAt: PersistedDateSchema.optional()
  })
  .superRefine(({ totalSize, partSize }, context) => {
    if (Math.ceil(totalSize / partSize) > MAX_MULTIPART_PART_COUNT) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['partSize'],
        message: `Multipart upload cannot exceed ${MAX_MULTIPART_PART_COUNT} parts`
      });
    }
  });
export type S3MultipartUploadSessionWriteInput = z.input<
  typeof S3MultipartUploadSessionWriteSchema
>;

/**
 * S3UploadSession 读路径归一化基准 Schema（兼容历史可选字段 `null`/缺省并保留动态 `metadata` 键值，
 * 持久化日期严格使用 `PersistedDateSchema` 以保持与 Mongo TTL/CAS 比较语义一致）。
 */
export const S3UploadSessionDomainReadSchema = z.object({
  _id: EntityIdSchema,
  tokenHash: z.string().min(1),
  bucketName: z.string().min(1),
  objectKey: z.string().min(1),
  maxSize: z.number().finite().positive(),
  uploadPolicy: S3UploadPolicyReadSchema,
  fileHint: optionalNullToUndefined(S3UploadFileHintReadSchema),
  metadata: optionalNullToUndefined(z.record(z.string(), z.string())),
  createTime: PersistedDateSchema,
  expiresAt: PersistedDateSchema,
  usedAt: optionalNullToUndefined(PersistedDateSchema),
  revokedAt: optionalNullToUndefined(PersistedDateSchema),
  multipart: optionalNullToUndefined(S3MultipartUploadSessionReadSchema)
});
export type S3UploadSessionDomainDTO = z.infer<typeof S3UploadSessionDomainReadSchema>;

export const CreateS3UploadSessionWriteSchema = z
  .object({
    _id: EntityIdStringSchema.optional(),
    tokenHash: z.string().min(1),
    bucketName: z.string().min(1),
    objectKey: z.string().min(1),
    maxSize: PositiveSafeIntegerSchema,
    uploadPolicy: S3UploadPolicyBaseSchema,
    fileHint: UploadFileHintSchema.optional(),
    // 与 Mongo/Mongoose 默认 minimize 一致：写入空对象 {} 时归一为 undefined，避免 OceanBase 落库 '{}' 后创建/回读出现 DTO 差异。
    metadata: z
      .record(z.string(), z.string())
      .transform((v) => (Object.keys(v).length === 0 ? undefined : v))
      .optional(),
    createTime: PersistedDateSchema.optional(),
    expiresAt: PersistedDateSchema,
    usedAt: PersistedDateSchema.optional(),
    revokedAt: PersistedDateSchema.optional(),
    multipart: S3MultipartUploadSessionWriteSchema.optional()
  })
  .superRefine(({ maxSize, multipart }, context) => {
    if (multipart && multipart.totalSize > maxSize) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['multipart', 'totalSize'],
        message: 'Multipart total size exceeds maxSize'
      });
    }
  });
export type CreateS3UploadSessionWriteInput = z.input<typeof CreateS3UploadSessionWriteSchema>;

export const MarkS3UploadSessionUsedWriteSchema = z.object({
  tokenHash: z.string().min(1),
  usedAt: PersistedDateSchema
});
export type MarkS3UploadSessionUsedWriteInput = z.input<typeof MarkS3UploadSessionUsedWriteSchema>;

export const MarkMultipartCompletingWriteSchema = z.object({
  tokenHash: z.string().min(1),
  completionAttemptId: z.string().min(1),
  // 允许 leaseMs === 0 表示立即抢占（对齐 SDK 内存 store 与 reclaimBefore >= completingAt 语义）。
  leaseMs: NonNegativeSafeIntegerSchema.optional()
});
export type MarkMultipartCompletingWriteInput = z.input<typeof MarkMultipartCompletingWriteSchema>;

export const MarkMultipartCompletedWriteSchema = z.object({
  tokenHash: z.string().min(1),
  completionAttemptId: z.string().min(1),
  completedAt: PersistedDateSchema
});
export type MarkMultipartCompletedWriteInput = z.input<typeof MarkMultipartCompletedWriteSchema>;

export const MarkMultipartCompleteFailedWriteSchema = z.object({
  tokenHash: z.string().min(1),
  completionAttemptId: z.string().min(1),
  abortedAt: PersistedDateSchema
});
export type MarkMultipartCompleteFailedWriteInput = z.input<
  typeof MarkMultipartCompleteFailedWriteSchema
>;

export const MarkMultipartAbortedWriteSchema = z.object({
  tokenHash: z.string().min(1),
  abortedAt: PersistedDateSchema
});
export type MarkMultipartAbortedWriteInput = z.input<typeof MarkMultipartAbortedWriteSchema>;

export const RevokeS3UploadSessionWriteSchema = z.object({
  tokenHash: z.string().min(1),
  revokedAt: PersistedDateSchema
});
export type RevokeS3UploadSessionWriteInput = z.input<typeof RevokeS3UploadSessionWriteSchema>;

export const DEFAULT_S3_UPLOAD_SESSION_DELETE_BATCH_LIMIT = 500;

export type S3UploadSessionRepository = {
  /** 创建上传会话；`tokenHash` 或 `_id` 唯一冲突统一映射为 `DbUniqueConflictError`。 */
  create: (params: {
    data: CreateS3UploadSessionWriteInput;
    tx?: DbSession;
  }) => Promise<S3UploadSessionDomainDTO>;
  /** 按 `tokenHash` 查询上传会话。 */
  findByTokenHash: (params: {
    tokenHash: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<S3UploadSessionDomainDTO | null>;
  /** 标记上传会话已使用。 */
  markUsed: (params: MarkS3UploadSessionUsedWriteInput & { tx?: DbSession }) => Promise<boolean>;
  /** 原子占用 Multipart 完成权并由数据库服务端时钟 `$$NOW` 记录 `completingAt`（未传 `leaseMs` 时仅匹配 `active`；传入时同时允许抢占超过租期或缺少有效 `completingAt` 的租约）。 */
  markMultipartCompleting: (
    params: MarkMultipartCompletingWriteInput & { tx?: DbSession }
  ) => Promise<string | null>;
  /** 按 `completionAttemptId` fencing token 将 `completing` 会话原子流转为 `completed`。 */
  markMultipartCompleted: (
    params: MarkMultipartCompletedWriteInput & { tx?: DbSession }
  ) => Promise<boolean>;
  /** 按 `completionAttemptId` fencing token 将完成失败的 `completing` 会话原子流转为 `aborted`。 */
  markMultipartCompleteFailed: (
    params: MarkMultipartCompleteFailedWriteInput & { tx?: DbSession }
  ) => Promise<boolean>;
  /** 将 `active` 状态的 Multipart 会话原子标记为 `aborted`。 */
  markMultipartAborted: (
    params: MarkMultipartAbortedWriteInput & { tx?: DbSession }
  ) => Promise<boolean>;
  /** 吊销指定 `tokenHash` 的上传会话。 */
  revoke: (params: RevokeS3UploadSessionWriteInput & { tx?: DbSession }) => Promise<boolean>;
  /** 按 `expiresAt <= before` 有界分批清理已过期上传会话（缺省 `before` 取数据库服务端时间，提前对齐无 TTL 引擎清理契约）。 */
  deleteExpiredBefore: (params?: {
    before?: Date;
    limit?: number;
    tx?: DbSession;
  }) => Promise<number>;
};
