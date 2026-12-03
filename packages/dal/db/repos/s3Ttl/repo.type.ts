import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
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

export const CreateS3TtlInputSchema = z.object({
  bucketName: z.string().min(1),
  minioKey: z.string().min(1),
  expiredTime: PersistedDateSchema,
  multipart: S3MultipartTtlWriteSchema.optional()
});
export type CreateS3TtlInput = z.input<typeof CreateS3TtlInputSchema>;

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

export type S3TtlExpiredBatchResult = {
  items: S3TtlDomainDTO[];
  serverTime: Date;
  nextCursor?: S3TtlExpiredCursor;
};

export type S3TtlRepository = {
  create: (params: CreateS3TtlInput & { tx?: DbSession }) => Promise<S3TtlDomainDTO>;
  extendExpirationUpsert: (params: {
    bucketName: string;
    minioKey: string;
    expiredTime: Date;
    tx?: DbSession;
  }) => Promise<void>;
  markMultipartUploadById: (params: {
    id: string;
    uploadId: string;
    tx?: DbSession;
  }) => Promise<boolean>;
  clearMultipartMarkerById: (params: { id: string; tx?: DbSession }) => Promise<boolean>;
  finalizeMultipartUpload: (params: {
    bucketName: string;
    minioKey: string;
    uploadId: string;
    tx?: DbSession;
  }) => Promise<S3MultipartFinalizeStatus>;
  findExpired: (params?: {
    before?: Date;
    cursor?: S3TtlExpiredCursor;
    limit?: number;
    tx?: DbSession;
  }) => Promise<S3TtlExpiredBatchResult>;
  findPendingKeys: (params: {
    bucketName: string;
    keys: readonly string[];
    tx?: DbSession;
  }) => Promise<string[]>;
  deleteById: (params: { id: string; tx?: DbSession }) => Promise<number>;
  deleteByKey: (params: {
    bucketName: string;
    minioKey: string;
    tx?: DbSession;
  }) => Promise<number>;
  deleteByKeys: (params: {
    bucketName: string;
    minioKeys: readonly string[];
    tx?: DbSession;
  }) => Promise<number>;
  deleteMultipartUpload: (params: {
    bucketName: string;
    minioKey: string;
    uploadId: string;
    tx?: DbSession;
  }) => Promise<number>;
};
