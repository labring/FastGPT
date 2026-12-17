import z from 'zod';
import { MAX_MULTIPART_PART_COUNT } from '@fastgpt/global/common/file/constants';
import {
  S3MultipartUploadStatusSchema,
  UploadFileHintReadSchema,
  UploadFileHintSchema
} from '@fastgpt/global/common/file/s3/type';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { StorageObjectKeySchema } from '../contracts/type';
import { UploadPolicyReadSchema, UploadPolicySchema } from '../uploadPolicy/type';
import {
  S3_DOWNLOAD_URL_BATCH_MAX_SIZE,
  parseSignedS3DownloadAlias
} from '@fastgpt-sdk/storage/access-link';

const UrlSafeTokenSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);

const isValidSignedDownloadAliasFormat = (value: string) => {
  try {
    parseSignedS3DownloadAlias(value);
    return true;
  } catch {
    return false;
  }
};

export const S3AccessBucketNameSchema = z.string().min(1);
export const S3AccessObjectKeySchema = StorageObjectKeySchema;

export const S3DownloadAliasIdSchema = UrlSafeTokenSchema.min(12).max(32);
export const S3DownloadExpiresMinuteSchema = z
  .string()
  .min(1)
  .max(8)
  .regex(/^[0-9a-z]+$/);
export const S3DownloadSignatureSchema = UrlSafeTokenSchema.min(16).max(64);
/** 复用 SDK 协议解析作为单一格式真源，避免服务层与 SDK 各自维护正则导致漂移。 */
export const S3SignedDownloadAliasValueSchema = z
  .string()
  .refine(isValidSignedDownloadAliasFormat, 'Invalid signed download alias');

export const CreateS3DownloadAccessUrlParamsSchema = z
  .object({
    bucketName: S3AccessBucketNameSchema,
    objectKey: S3AccessObjectKeySchema,
    expiredTime: z.coerce.date().optional(),
    ttlMs: z.number().finite().positive().optional(),
    filename: z.string().min(1).optional(),
    responseContentType: z.string().min(1).optional(),
    fallbackExtension: z.string().min(1).optional()
  })
  .refine((data) => data.expiredTime !== undefined || data.ttlMs !== undefined, {
    message: 'Either expiredTime or ttlMs is required'
  });
export type CreateS3DownloadAccessUrlParams = z.infer<typeof CreateS3DownloadAccessUrlParamsSchema>;
export const CreateS3DownloadAccessUrlsParamsSchema = z
  .array(CreateS3DownloadAccessUrlParamsSchema)
  .max(S3_DOWNLOAD_URL_BATCH_MAX_SIZE);

export const ParsedS3SignedDownloadAliasSchema = z.object({
  version: strictEnum(['v1', 'v2'], {
    reason: '下载短链签名协议版本决定 HMAC 验签格式，未知版本必须拒绝并抛出 invalidSignedAlias'
  }),
  aliasId: S3DownloadAliasIdSchema,
  expMinute36: S3DownloadExpiresMinuteSchema,
  sig: S3DownloadSignatureSchema,
  extension: z.string().min(1).optional()
});
export type ParsedS3SignedDownloadAlias = z.infer<typeof ParsedS3SignedDownloadAliasSchema>;

export const S3ProxyDownloadPayloadSchema = z.object({
  bucketName: S3AccessBucketNameSchema,
  objectKey: S3AccessObjectKeySchema,
  filename: z.string().min(1).optional(),
  responseContentType: z.string().min(1).optional()
});
export type S3ProxyDownloadPayload = z.infer<typeof S3ProxyDownloadPayloadSchema>;

export const VerifiedS3DownloadAccessSchema = S3ProxyDownloadPayloadSchema.extend({
  expiresAt: z.coerce.date()
});
export type VerifiedS3DownloadAccess = z.infer<typeof VerifiedS3DownloadAccessSchema>;

export const S3UploadTokenSchema = UrlSafeTokenSchema.min(20).max(64);

// Zod 4 的 z.number().int() 已内置 Number.isSafeInteger 约束。
const PositiveSafeIntegerSchema = z.number().int().positive();

export const S3MultipartUploadSessionSchema = z.object({
  uploadId: z.string().min(1),
  partSize: PositiveSafeIntegerSchema,
  totalSize: PositiveSafeIntegerSchema,
  status: S3MultipartUploadStatusSchema,
  completionAttemptId: z.string().min(1).optional(),
  completingAt: z.coerce.date().optional(),
  completedAt: z.coerce.date().optional(),
  abortedAt: z.coerce.date().optional()
});
export type S3MultipartUploadSession = z.infer<typeof S3MultipartUploadSessionSchema>;

/** 创建 session 时只允许服务端初始化的 active 状态，禁止伪造完成/取消时间与 fencing token。 */
const CreateS3MultipartUploadSessionSchema = z
  .object({
    uploadId: z.string().min(1),
    partSize: PositiveSafeIntegerSchema,
    totalSize: PositiveSafeIntegerSchema,
    status: z.literal('active'),
    completionAttemptId: z.never().optional(),
    completingAt: z.never().optional(),
    completedAt: z.never().optional(),
    abortedAt: z.never().optional()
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

export const CreateS3UploadAccessUrlParamsSchema = z
  .object({
    bucketName: S3AccessBucketNameSchema,
    objectKey: S3AccessObjectKeySchema,
    expiredTime: z.coerce.date(),
    maxSize: PositiveSafeIntegerSchema,
    uploadPolicy: UploadPolicySchema,
    fileHint: UploadFileHintSchema.optional(),
    metadata: z.record(z.string(), z.string()).optional(),
    multipart: CreateS3MultipartUploadSessionSchema.optional()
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
export type CreateS3UploadAccessUrlParams = z.infer<typeof CreateS3UploadAccessUrlParamsSchema>;

/** 读路径代理载荷 Schema：容忍历史持久化记录中的浮点 maxSize、fileHint.size 与未知规则/提示来源（与 DAL ReadSchema & SDK 对齐）。 */
export const S3ProxyUploadPayloadSchema = z.object({
  bucketName: S3AccessBucketNameSchema,
  objectKey: S3AccessObjectKeySchema,
  maxSize: z.number().finite().positive(),
  uploadPolicy: UploadPolicyReadSchema,
  fileHint: UploadFileHintReadSchema.optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  multipart: S3MultipartUploadSessionSchema.optional()
});
export type S3ProxyUploadPayload = z.infer<typeof S3ProxyUploadPayloadSchema>;

export const S3DownloadAccessRouteQuerySchema = z.object({
  signedAlias: S3SignedDownloadAliasValueSchema
});

export const S3UploadAccessRouteQuerySchema = z.object({
  token: S3UploadTokenSchema
});
