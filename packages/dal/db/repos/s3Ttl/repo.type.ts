import { z } from 'zod';
import { EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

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
export type S3MultipartTtlWriteInput = z.infer<typeof S3MultipartTtlWriteSchema>;

/** S3 临时对象过期回收记录的领域 DTO。 */
export const S3TtlDomainSchema = z.object({
  id: EntityIdStringSchema,
  bucketName: z.string(),
  minioKey: z.string(),
  expiredTime: PersistedDateSchema,
  multipart: optionalNullToUndefined(S3MultipartTtlReadSchema)
});
export type S3TtlDomainDTO = z.infer<typeof S3TtlDomainSchema>;

export const CreateS3TtlInputSchema = z.object({
  bucketName: z.string().min(1),
  minioKey: z.string().min(1),
  expiredTime: PersistedDateSchema,
  multipart: S3MultipartTtlWriteSchema.optional()
});
export type CreateS3TtlInput = z.infer<typeof CreateS3TtlInputSchema>;

export const ExtendS3TtlExpirationInputSchema = z.object({
  bucketName: z.string().min(1),
  minioKey: z.string().min(1),
  expiredTime: PersistedDateSchema
});
export type ExtendS3TtlExpirationInput = z.infer<typeof ExtendS3TtlExpirationInputSchema>;

export const MarkS3TtlMultipartInputSchema = z.object({
  id: z.string().min(1),
  uploadId: z.string().trim().min(1)
});
export type MarkS3TtlMultipartInput = z.infer<typeof MarkS3TtlMultipartInputSchema>;

export const FinalizeS3MultipartTtlInputSchema = z.object({
  bucketName: z.string().min(1),
  minioKey: z.string().min(1),
  uploadId: z.string().trim().min(1)
});
export type FinalizeS3MultipartTtlInput = z.infer<typeof FinalizeS3MultipartTtlInputSchema>;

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
export type FindExpiredS3TtlInput = z.infer<typeof FindExpiredS3TtlInputSchema>;

export type S3TtlExpiredBatchResult = {
  items: S3TtlDomainDTO[];
  serverTime: Date;
  nextCursor?: S3TtlExpiredCursor;
};

export const FindPendingS3TtlKeysInputSchema = z.object({
  bucketName: z.string().min(1),
  keys: z.array(z.string())
});
export type FindPendingS3TtlKeysInput = z.infer<typeof FindPendingS3TtlKeysInputSchema>;

export const DeleteS3TtlByKeyInputSchema = z.object({
  bucketName: z.string().min(1),
  minioKey: z.string().min(1)
});
export type DeleteS3TtlByKeyInput = z.infer<typeof DeleteS3TtlByKeyInputSchema>;

export const DeleteS3TtlByKeysInputSchema = z.object({
  bucketName: z.string().min(1),
  minioKeys: z.array(z.string())
});
export type DeleteS3TtlByKeysInput = z.infer<typeof DeleteS3TtlByKeysInputSchema>;

export const DeleteS3TtlMultipartInputSchema = z.object({
  bucketName: z.string().min(1),
  minioKey: z.string().min(1),
  uploadId: z.string().trim().min(1)
});
export type DeleteS3TtlMultipartInput = z.infer<typeof DeleteS3TtlMultipartInputSchema>;

export type S3TtlRepository = {
  create(input: CreateS3TtlInput, tx?: DbSession): Promise<S3TtlDomainDTO>;
  extendExpirationUpsert(input: ExtendS3TtlExpirationInput, tx?: DbSession): Promise<void>;
  markMultipartUploadById(input: MarkS3TtlMultipartInput, tx?: DbSession): Promise<boolean>;
  clearMultipartMarkerById(id: string, tx?: DbSession): Promise<boolean>;
  finalizeMultipartUpload(
    input: FinalizeS3MultipartTtlInput,
    tx?: DbSession
  ): Promise<S3MultipartFinalizeStatus>;
  findExpired(input?: FindExpiredS3TtlInput, tx?: DbSession): Promise<S3TtlExpiredBatchResult>;
  findPendingKeys(input: FindPendingS3TtlKeysInput, tx?: DbSession): Promise<string[]>;
  deleteById(id: string, tx?: DbSession): Promise<number>;
  deleteByKey(input: DeleteS3TtlByKeyInput, tx?: DbSession): Promise<number>;
  deleteByKeys(input: DeleteS3TtlByKeysInput, tx?: DbSession): Promise<number>;
  deleteMultipartUpload(input: DeleteS3TtlMultipartInput, tx?: DbSession): Promise<number>;
};
