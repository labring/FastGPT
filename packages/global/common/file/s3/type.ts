import z from 'zod';
import { IntSchema } from '../../zod';
import { optionalFallbackEnum, strictEnum } from '../../zod/enum';

export const S3UploadExtensionRuleSourceSchema = strictEnum(['builtin', 'custom'], {
  reason: 'S3 上传扩展策略规则来源内部契约强校验'
});
export type S3UploadExtensionRuleSource = z.infer<typeof S3UploadExtensionRuleSourceSchema>;

export const S3UploadExtensionRuleVerificationSchema = strictEnum(['content', 'text', 'opaque'], {
  reason: 'S3 上传内容验证模式涉及文件安全校验，不可静默降级'
});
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

const S3_UPLOAD_FILE_HINT_SOURCES = ['local-file', 'remote-url', 'server-generated'] as const;
export const S3UploadFileHintSourceSchema = strictEnum(S3_UPLOAD_FILE_HINT_SOURCES, {
  reason: 'S3 上传文件提示来源写契约强校验；读路径通过 UploadFileHintReadSchema 降级'
});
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

/** 读路径兼容 Schema：容忍历史持久化记录中的浮点 `size` 与未知 `source`，避免代理读取触发 500。 */
export const UploadFileHintReadSchema = UploadFileHintSchema.extend({
  source: optionalFallbackEnum(S3_UPLOAD_FILE_HINT_SOURCES),
  size: z.number().finite().nonnegative().optional()
});
export type UploadFileHintRead = z.infer<typeof UploadFileHintReadSchema>;

export const S3MultipartUploadStatusSchema = strictEnum(
  ['active', 'completing', 'completed', 'aborted'],
  { reason: 'S3 分片上传状态机强校验，异常状态不可静默降级为活跃或已完成' }
);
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
