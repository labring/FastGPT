import z from 'zod';
import { Readable } from 'node:stream';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { UploadFileHintSchema } from '@fastgpt/global/common/file/s3/type';
import { UploadExtensionRuleSchema, UploadPolicySchema } from '../uploadPolicy/type';
import {
  assertStorageObjectKey,
  InvalidStorageObjectKeyError,
  type MultipartUploadPart,
  type StorageUploadBody
} from '@fastgpt-sdk/storage';

/**
 * FastGPT 边界保留 raw key，但仍拒绝会改变路径结构的非法值。
 * provider 的字节长度限制延迟到实际存储操作，兼容历史 access-link 数据的读取。
 */
export const StorageObjectKeySchema = z.string().superRefine((key, context) => {
  try {
    assertStorageObjectKey(key);
  } catch (error) {
    if (error instanceof InvalidStorageObjectKeyError && error.reason === 'too_long') return;

    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: error instanceof Error ? error.message : 'Invalid storage object key'
    });
  }
});

export const S3MetadataSchema = z.object({
  filename: z.string(),
  uploadedAt: z.coerce.date(),
  accessUrl: z.string(),
  contentType: z.string(),
  id: z.string().length(32),
  size: z.number().positive()
});
export type S3Metadata = z.infer<typeof S3MetadataSchema>;

export type ContentType = string;
export type ExtensionType = `.${string}`;

export const UploadConstraintsSchema = UploadPolicySchema;
export type UploadConstraints = z.infer<typeof UploadConstraintsSchema>;

export const UploadConstraintsInputSchema = z.object({
  defaultContentType: z.string().nonempty().optional(),
  allowedExtensions: z.array(z.string().nonempty()).optional(),
  extensionRules: z.array(UploadExtensionRuleSchema).optional(),
  allowAnyFileType: z.boolean().optional()
});
export type UploadConstraintsInput = z.infer<typeof UploadConstraintsInputSchema>;

export const S3SourcesSchema = strictEnum(['avatar', 'chat', 'dataset', 'temp', 'rawText'], {
  reason: 'S3 存储业务源标识决定对象路径隔离与权限策略，不可静默降级'
});
export const S3Sources = S3SourcesSchema.enum;
export type S3SourceType = z.infer<typeof S3SourcesSchema>;

export const StorageDownloadUrlModeSchema = strictEnum(['short-proxy', 'short-redirect'], {
  reason: 'S3 下载链接生成模式契约强校验'
});
export type StorageDownloadUrlMode = z.infer<typeof StorageDownloadUrlModeSchema>;

export const CreatePostPresignedUrlParamsSchema = z.object({
  filename: z.string().min(1),
  rawKey: StorageObjectKeySchema,
  contentType: UploadFileHintSchema.shape.contentType,
  declaredExtension: UploadFileHintSchema.shape.declaredExtension,
  declaredFilename: UploadFileHintSchema.shape.declaredFilename,
  source: UploadFileHintSchema.shape.source,
  size: UploadFileHintSchema.shape.size,
  metadata: z.record(z.string(), z.string()).optional()
});
export type CreatePostPresignedUrlParams = z.infer<typeof CreatePostPresignedUrlParamsSchema>;

export const CreatePostPresignedUrlOptionsSchema = z.object({
  expiredHours: z.number().positive().optional().describe('小时'),
  maxFileSize: z.number().positive().optional().describe('MB'),
  uploadPolicy: UploadPolicySchema.optional()
});
export type CreatePostPresignedUrlOptions = z.infer<typeof CreatePostPresignedUrlOptionsSchema>;

const CreatePostPresignedUrlBaseResultSchema = z.object({
  url: z.string().nonempty(),
  key: z.string().nonempty(),
  headers: z.record(z.string(), z.string()),
  previewUrl: z.string().nonempty(),
  maxSize: z.number().positive().optional()
});

export const CreatePresignedPutUrlResultSchema = CreatePostPresignedUrlBaseResultSchema.extend({
  uploadMode: z.literal('single')
});
export type CreatePresignedPutUrlResult = z.infer<typeof CreatePresignedPutUrlResultSchema>;

export const CreatePostPresignedUrlResultSchema = z.discriminatedUnion('uploadMode', [
  CreatePresignedPutUrlResultSchema,
  CreatePostPresignedUrlBaseResultSchema.extend({
    uploadMode: z.literal('multipart'),
    completeUrl: z.string().nonempty(),
    abortUrl: z.string().nonempty(),
    partSize: z.number().int().positive(),
    concurrency: z.number().int().positive(),
    maxRetry: z.number().int().nonnegative()
  })
]);
export type CreatePostPresignedUrlResult = z.infer<typeof CreatePostPresignedUrlResultSchema>;

export const CreateMultipartUploadAccessUrlParamsSchema = CreatePostPresignedUrlParamsSchema.extend(
  {
    size: z
      .number()
      .int()
      .positive()
      .refine(Number.isSafeInteger, 'Multipart size must be a safe integer')
  }
);
export type CreateMultipartUploadAccessUrlParams = z.infer<
  typeof CreateMultipartUploadAccessUrlParamsSchema
>;

export const CreateMultipartUploadAccessUrlOptionsSchema =
  CreatePostPresignedUrlOptionsSchema.extend({
    partSize: z
      .number()
      .int()
      .positive()
      .refine(Number.isSafeInteger, 'Multipart part size must be a safe integer')
      .optional(),
    concurrency: z.number().int().positive().optional(),
    maxRetry: z.number().int().nonnegative().optional()
  });
export type CreateMultipartUploadAccessUrlOptions = z.infer<
  typeof CreateMultipartUploadAccessUrlOptionsSchema
>;

export const CreateMultipartUploadAccessUrlResultSchema =
  CreatePostPresignedUrlBaseResultSchema.extend({
    uploadMode: z.literal('multipart'),
    completeUrl: z.string().nonempty(),
    abortUrl: z.string().nonempty(),
    partSize: z.number().int().positive(),
    concurrency: z.number().int().positive(),
    maxRetry: z.number().int().nonnegative()
  });
export type CreateMultipartUploadAccessUrlResult = z.infer<
  typeof CreateMultipartUploadAccessUrlResultSchema
>;

export type UploadMultipartPartAccessParams = {
  token: string;
  partNumber: number;
  body: StorageUploadBody;
  contentLength: number;
  abortSignal?: AbortSignal;
};

export type CompleteMultipartUploadAccessParams = {
  token: string;
  parts: MultipartUploadPart[];
};

export type AbortMultipartUploadAccessParams = {
  token: string;
};

export const CreateGetPresignedUrlParamsSchema = z.object({
  key: StorageObjectKeySchema,
  expiredHours: z.number().positive().optional(),
  responseContentType: z.string().nonempty().optional(),
  filename: z.string().min(1).optional(),
  fallbackExtension: z.string().min(1).optional()
});
export type createPreviewUrlParams = z.infer<typeof CreateGetPresignedUrlParamsSchema>;

export const UploadImage2S3BucketParamsSchema = z
  .object({
    base64Img: z.string().nonempty().optional(),
    buffer: z.instanceof(Buffer).optional(),
    uploadKey: StorageObjectKeySchema,
    mimetype: z.string().nonempty(),
    filename: z.string().nonempty(),
    expiredTime: z.coerce.date().optional(),
    uploadTimeoutMs: z.number().int().positive().optional()
  })
  .refine((value) => value.base64Img || value.buffer, {
    message: 'base64Img or buffer is required'
  });
export type UploadImage2S3BucketParams = z.infer<typeof UploadImage2S3BucketParamsSchema>;

export const UploadFileByBodySchema = z.object({
  body: z.union([z.instanceof(Buffer), z.string(), z.instanceof(Readable)]),
  contentType: z.string().optional(),
  contentLength: z.number().int().nonnegative().optional(),
  key: StorageObjectKeySchema,
  filename: z.string().nonempty(),
  // undefined 默认写 1h TTL；Date 按值写 TTL；显式传 null 表示对象不过期（不写 s3_ttls）。
  expiredTime: z.union([z.null(), z.coerce.date()]).optional()
});
export type UploadFileByBodyParams = z.infer<typeof UploadFileByBodySchema>;
