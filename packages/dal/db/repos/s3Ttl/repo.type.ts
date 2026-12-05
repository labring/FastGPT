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

/** S3 临时对象过期回收记录的领域 DTO。 */
export const S3TtlDomainSchema = z.object({
  _id: EntityIdSchema,
  bucketName: z.string(),
  minioKey: z.string(),
  expiredTime: PersistedDateSchema,
  multipart: optionalNullToUndefined(S3MultipartTtlReadSchema)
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

export const ExtendS3TtlExpirationInputSchema = S3TtlKeyInputSchema.extend({
  expiredTime: PersistedDateSchema
});
export type ExtendS3TtlExpirationInput = z.input<typeof ExtendS3TtlExpirationInputSchema>;

export const MarkS3TtlMultipartInputSchema = z.object({
  id: z.string().min(1),
  uploadId: S3MultipartTtlWriteSchema.shape.uploadId
});
export type MarkS3TtlMultipartInput = z.input<typeof MarkS3TtlMultipartInputSchema>;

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

export const DeleteS3TtlByKeysInputSchema = z.object({
  bucketName: S3TtlKeyInputSchema.shape.bucketName,
  minioKeys: z.array(z.string()).readonly()
});
export type DeleteS3TtlByKeysInput = z.input<typeof DeleteS3TtlByKeysInputSchema>;

export type S3TtlIdParams = {
  id: string;
} & DbWriteOptions;

export type S3TtlRepository = {
  create: (params: CreateS3TtlInput & DbWriteOptions) => Promise<S3TtlDomainDTO>;
  extendExpirationUpsert: (params: ExtendS3TtlExpirationInput & DbWriteOptions) => Promise<void>;
  markMultipartUploadById: (params: MarkS3TtlMultipartInput & DbWriteOptions) => Promise<boolean>;
  clearMultipartMarkerById: (params: S3TtlIdParams) => Promise<boolean>;
  finalizeMultipartUpload: (
    params: S3MultipartUploadKeyInput & DbWriteOptions
  ) => Promise<S3MultipartFinalizeStatus>;
  findExpired: (
    params?: FindExpiredS3TtlInput & DbWriteOptions
  ) => Promise<S3TtlExpiredBatchResult>;
  findPendingKeys: (params: FindPendingS3TtlKeysInput & DbWriteOptions) => Promise<string[]>;
  deleteById: (params: S3TtlIdParams) => Promise<number>;
  deleteByKey: (params: S3TtlKeyInput & DbWriteOptions) => Promise<number>;
  deleteByKeys: (params: DeleteS3TtlByKeysInput & DbWriteOptions) => Promise<number>;
  deleteMultipartUpload: (params: S3MultipartUploadKeyInput & DbWriteOptions) => Promise<number>;
};
