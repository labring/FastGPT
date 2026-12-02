import z from 'zod';
import { IntSchema } from '../../zod';

export const S3UploadExtensionRuleSourceSchema = z.enum(['builtin', 'custom']);
export type S3UploadExtensionRuleSource = z.infer<typeof S3UploadExtensionRuleSourceSchema>;

export const S3UploadExtensionRuleVerificationSchema = z.enum(['content', 'text', 'opaque']);
export type S3UploadExtensionRuleVerification = z.infer<
  typeof S3UploadExtensionRuleVerificationSchema
>;

export const S3UploadExtensionRuleBaseSchema = z.object({
  extension: z.string().min(1),
  source: S3UploadExtensionRuleSourceSchema.optional(),
  verification: S3UploadExtensionRuleVerificationSchema.optional()
});
export type S3UploadExtensionRuleBase = z.infer<typeof S3UploadExtensionRuleBaseSchema>;

export const S3UploadPolicyBaseSchema = z.object({
  defaultContentType: z.string().min(1),
  allowedExtensions: z.array(z.string().min(1)).optional(),
  extensionRules: z.array(S3UploadExtensionRuleBaseSchema).optional(),
  allowedMimeTypes: z.array(z.string().min(1)).optional(),
  fallbackExtension: z.string().min(1).optional(),
  allowMissingExtension: z.boolean().optional(),
  allowAnyFileType: z.boolean().optional(),
  textFallbackExtension: z.string().min(1).optional()
});
export type S3UploadPolicyBase = z.infer<typeof S3UploadPolicyBaseSchema>;

export const S3UploadFileHintSourceSchema = z.enum([
  'local-file',
  'remote-url',
  'server-generated'
]);
export type S3UploadFileHintSource = z.infer<typeof S3UploadFileHintSourceSchema>;

export const UploadFileHintSchema = z.object({
  filename: z.string().min(1),
  contentType: z.string().min(1).optional(),
  declaredExtension: z.string().min(1).optional(),
  declaredFilename: z.string().min(1).optional(),
  source: S3UploadFileHintSourceSchema.optional(),
  size: z.number().int().nonnegative().optional()
});
export type UploadFileHint = z.infer<typeof UploadFileHintSchema>;

/** 读路径兼容 Schema：容忍历史持久化记录中的浮点 `size`，避免代理读取触发 500。 */
export const UploadFileHintReadSchema = UploadFileHintSchema.extend({
  size: z.number().finite().nonnegative().optional()
});
export type UploadFileHintRead = z.infer<typeof UploadFileHintReadSchema>;

export const S3MultipartUploadStatusSchema = z.enum([
  'active',
  'completing',
  'completed',
  'aborted'
]);
export type S3MultipartUploadStatus = z.infer<typeof S3MultipartUploadStatusSchema>;

export const PresignFileUploadParamsSchema = z.object({
  filename: z.string().min(1),
  size: IntSchema.optional()
});
export type PresignFileUploadParams = z.infer<typeof PresignFileUploadParamsSchema>;

const CreatePostPresignedUrlBaseResponseSchema = z.object({
  url: z.string().nonempty(),
  key: z.string().nonempty(),
  headers: z.record(z.string(), z.string()),
  previewUrl: z.string().nonempty(),
  maxSize: z.number().positive().optional() // bytes
});

export const CreatePostPresignedUrlSingleResponseSchema =
  CreatePostPresignedUrlBaseResponseSchema.extend({
    uploadMode: z.literal('single').meta({ description: '单请求 PUT 上传' })
  });

export const CreatePostPresignedUrlMultipartResponseSchema =
  CreatePostPresignedUrlBaseResponseSchema.extend({
    uploadMode: z.literal('multipart').meta({ description: 'Multipart 分片上传' }),
    completeUrl: z.string().min(1).meta({ description: '完成 Multipart 上传的接口地址' }),
    abortUrl: z.string().min(1).meta({ description: '取消 Multipart 上传的接口地址' }),
    partSize: IntSchema.positive().meta({
      example: 8388608,
      description: '单个分片大小，单位 byte'
    }),
    concurrency: IntSchema.positive().meta({
      example: 3,
      description: '建议的并发分片数'
    }),
    maxRetry: IntSchema.meta({ example: 3, description: '单个分片最大重试次数' })
  });

export const CreatePostPresignedUrlResponseSchema = z
  .discriminatedUnion('uploadMode', [
    CreatePostPresignedUrlSingleResponseSchema,
    CreatePostPresignedUrlMultipartResponseSchema
  ])
  .meta({ description: 'S3 单 PUT 或 Multipart 上传参数' });

export type CreatePostPresignedUrlResponseType = z.infer<
  typeof CreatePostPresignedUrlResponseSchema
>;
