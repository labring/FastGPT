import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { PersistedDateSchema } from '../../parse';
import type { DbWriteOptions } from '../../types';

/**
 * S3 临时对象分片上传标记的读取契约（宽容校验）。
 * 保留缺失或空白 `uploadId` 的异常存量记录，由生命周期清理任务记录失败并等待人工或后续重试处理。
 */
export const S3MultipartTtlReadSchema = z.object({
  uploadId: optionalNullToUndefined(z.string()),
  objectMarker: optionalNullToUndefined(z.string()),
  totalSize: optionalNullToUndefined(z.number())
});
export type S3MultipartTtlDomainDTO = z.infer<typeof S3MultipartTtlReadSchema>;

/** S3 分片上传标记的写入校验契约。 */
export const S3MultipartTtlWriteSchema = z.object({
  uploadId: z.string().trim().min(1),
  objectMarker: z.string().trim().min(1).optional(),
  totalSize: z.number().finite().min(1).optional()
});
export type S3MultipartTtlWriteInput = z.input<typeof S3MultipartTtlWriteSchema>;

/** 单条批量删除 TTL 记录承载的最大 key 数量（远低于 BSON 16MB 与 S3 DeleteObjects 1000 上限）。 */
export const S3_TTL_BATCH_KEYS_CHUNK_SIZE = 500;

/** 前缀删除键校验：禁止空串、前导斜杠、路径穿越或顶层单段前缀，强制末尾 `/` 防止误删相邻 ID。 */
export const S3TtlPrefixKeySchema = z
  .string()
  .min(1)
  .refine((value) => value.endsWith('/'), 'prefixKey must end with "/"')
  .refine((value) => !value.startsWith('/'), 'prefixKey must not start with "/"')
  .refine((value) => {
    const segments = value.slice(0, -1).split('/');
    return (
      segments.length >= 2 &&
      segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
    );
  }, 'prefixKey must contain at least 2 valid path segments');

/** S3 临时对象与事务性删除意图（Outbox）的领域 DTO。 */
export const S3TtlDomainSchema = z
  .object({
    _id: EntityIdSchema,
    bucketName: z.string(),
    minioKey: optionalNullToUndefined(z.string()),
    keys: optionalNullToUndefined(z.array(z.string())),
    prefixKey: optionalNullToUndefined(z.string()),
    expiredTime: PersistedDateSchema,
    multipart: optionalNullToUndefined(S3MultipartTtlReadSchema)
  })
  .superRefine((doc, ctx) => {
    const hasMinioKey = typeof doc.minioKey === 'string' && doc.minioKey.length > 0;
    const hasKeys = Array.isArray(doc.keys) && doc.keys.length > 0;
    const hasPrefixKey = typeof doc.prefixKey === 'string' && doc.prefixKey.length > 0;
    const targetCount = Number(hasMinioKey) + Number(hasKeys) + Number(hasPrefixKey);
    if (targetCount !== 1) {
      ctx.addIssue({
        code: 'custom',
        message: 'S3 TTL record must have exactly one of minioKey, keys, or prefixKey'
      });
    }
    if (doc.multipart !== undefined && !hasMinioKey) {
      ctx.addIssue({
        code: 'custom',
        message: 'S3 multipart TTL record requires minioKey'
      });
    }
  });
export type S3TtlDomainDTO = z.infer<typeof S3TtlDomainSchema>;

export const S3TtlKeyInputSchema = z.object({
  bucketName: z.string().min(1),
  minioKey: z.string().min(1)
});
export type S3TtlKeyInput = z.input<typeof S3TtlKeyInputSchema>;

export const CreateS3TtlInputSchema = S3TtlKeyInputSchema.extend({
  expiredTime: PersistedDateSchema,
  multipart: S3MultipartTtlWriteSchema.optional()
});
export type CreateS3TtlInput = z.input<typeof CreateS3TtlInputSchema>;

export const CreateS3TtlBatchKeysInputSchema = z.object({
  bucketName: z.string().min(1),
  keys: z.array(z.string()).readonly(),
  expiredTime: PersistedDateSchema
});
export type CreateS3TtlBatchKeysInput = z.input<typeof CreateS3TtlBatchKeysInputSchema>;

export const CreateS3TtlPrefixInputSchema = z.object({
  bucketName: z.string().min(1),
  prefixKey: S3TtlPrefixKeySchema,
  expiredTime: PersistedDateSchema
});
export type CreateS3TtlPrefixInput = z.input<typeof CreateS3TtlPrefixInputSchema>;

export const CreateS3TtlPrefixesInputSchema = z.object({
  bucketName: z.string().min(1),
  prefixKeys: z.array(S3TtlPrefixKeySchema).readonly(),
  expiredTime: PersistedDateSchema
});
export type CreateS3TtlPrefixesInput = z.input<typeof CreateS3TtlPrefixesInputSchema>;

export const ExtendS3TtlExpirationInputSchema = S3TtlKeyInputSchema.extend({
  expiredTime: PersistedDateSchema
});
export type ExtendS3TtlExpirationInput = z.input<typeof ExtendS3TtlExpirationInputSchema>;

export const S3MultipartUploadKeyInputSchema = S3TtlKeyInputSchema.extend({
  uploadId: S3MultipartTtlWriteSchema.shape.uploadId
});
export type S3MultipartUploadKeyInput = z.input<typeof S3MultipartUploadKeyInputSchema>;

export type S3MultipartFinalizeStatus =
  | 'finalized'
  | 'already_finalized'
  | 'pending_multipart'
  | 'not_found';

export const S3TtlExpiredCursorSchema = z.object({
  expiredTime: PersistedDateSchema,
  id: EntityIdStringSchema
});
export type S3TtlExpiredCursor = z.infer<typeof S3TtlExpiredCursorSchema>;

export const FindExpiredS3TtlInputSchema = z.object({
  before: PersistedDateSchema.optional(),
  cursor: S3TtlExpiredCursorSchema.optional(),
  limit: z.number().int().positive().optional()
});
export type FindExpiredS3TtlInput = z.input<typeof FindExpiredS3TtlInputSchema>;

export type S3TtlExpiredBatchResult = {
  items: S3TtlDomainDTO[];
  serverTime: Date;
  nextCursor?: S3TtlExpiredCursor;
};

export const FindPendingS3TtlKeysInputSchema = z.object({
  bucketName: S3TtlKeyInputSchema.shape.bucketName,
  keys: z.array(z.string()).readonly()
});
export type FindPendingS3TtlKeysInput = z.input<typeof FindPendingS3TtlKeysInputSchema>;

export const FindS3TtlKeysByPrefixInputSchema = z.object({
  bucketName: S3TtlKeyInputSchema.shape.bucketName,
  prefix: z.union([S3TtlPrefixKeySchema, z.array(S3TtlPrefixKeySchema).min(1).max(100)]),
  afterKey: z.string().min(1).optional(),
  limit: z.number().int().positive().max(S3_TTL_BATCH_KEYS_CHUNK_SIZE).optional()
});
export type FindS3TtlKeysByPrefixInput = z.input<typeof FindS3TtlKeysByPrefixInputSchema>;

export type S3TtlKeysByPrefixPage = {
  keys: string[];
  nextAfterKey?: string;
};

export const DeleteS3TtlByKeysInputSchema = z.object({
  bucketName: S3TtlKeyInputSchema.shape.bucketName,
  minioKeys: z.array(z.string()).readonly()
});
export type DeleteS3TtlByKeysInput = z.input<typeof DeleteS3TtlByKeysInputSchema>;

export type S3TtlIdParams = {
  id: string;
} & DbWriteOptions;

/**
 * 业务转正（`removeS3TTL`）命中了已被回收调度器原子认领（`deleting: true`）的临时对象时抛出。
 * 区分于“原本就没有 TTL 的永久文件（返回 deletedCount = 0 幂等复用）”，阻止事务提交已注定被删除的文件引用。
 */
export class S3TtlClaimedForDeletionError extends Error {
  readonly bucketName: string;
  readonly keys: readonly string[];

  constructor(bucketName: string, keys: readonly string[]) {
    super(`S3 TTL already claimed for deletion in ${bucketName}: ${keys.join(', ')}`);
    this.name = 'S3TtlClaimedForDeletionError';
    this.bucketName = bucketName;
    this.keys = keys;
  }
}

export type S3TtlRepository = {
  create: (params: CreateS3TtlInput & DbWriteOptions) => Promise<S3TtlDomainDTO>;
  createBatchKeys: (
    params: CreateS3TtlBatchKeysInput & DbWriteOptions
  ) => Promise<S3TtlDomainDTO[]>;
  createPrefix: (params: CreateS3TtlPrefixInput & DbWriteOptions) => Promise<S3TtlDomainDTO>;
  createPrefixes: (params: CreateS3TtlPrefixesInput & DbWriteOptions) => Promise<S3TtlDomainDTO[]>;
  extendExpirationUpsert: (params: ExtendS3TtlExpirationInput & DbWriteOptions) => Promise<void>;
  expireNowUpsert: (params: ExtendS3TtlExpirationInput & DbWriteOptions) => Promise<S3TtlDomainDTO>;
  finalizeMultipartUpload: (
    params: S3MultipartUploadKeyInput & DbWriteOptions
  ) => Promise<S3MultipartFinalizeStatus>;
  findExpired: (
    params?: FindExpiredS3TtlInput & DbWriteOptions
  ) => Promise<S3TtlExpiredBatchResult>;
  findPendingKeys: (params: FindPendingS3TtlKeysInput & DbWriteOptions) => Promise<string[]>;
  findKeysByPrefix: (
    params: FindS3TtlKeysByPrefixInput & DbWriteOptions
  ) => Promise<S3TtlKeysByPrefixPage>;
  claimForDeletion: (params: S3TtlIdParams) => Promise<boolean>;
  deleteById: (params: S3TtlIdParams) => Promise<number>;
  deleteByKey: (params: S3TtlKeyInput & DbWriteOptions) => Promise<number>;
  deleteByKeys: (params: DeleteS3TtlByKeysInput & DbWriteOptions) => Promise<number>;
  deleteMultipartUpload: (params: S3MultipartUploadKeyInput & DbWriteOptions) => Promise<number>;
};
