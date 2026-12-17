import z from 'zod';
import { IntSchema } from '../../zod';
import { optionalFallbackEnum, strictEnum } from '../../zod/enum';

export const S3_UPLOAD_EXTENSION_RULE_SOURCES = ['builtin', 'custom'] as const;

export const S3UploadExtensionRuleSourceSchema = strictEnum(S3_UPLOAD_EXTENSION_RULE_SOURCES, {
  reason: '上传扩展名规则来源写契约，拒绝写入非法规则来源'
});
export type S3UploadExtensionRuleSource = z.infer<typeof S3UploadExtensionRuleSourceSchema>;

/** 读路径规则来源容错契约：历史 null、缺省与滚动升级未知来源均安全归约为 undefined。 */
export const S3UploadExtensionRuleSourceReadSchema = optionalFallbackEnum(
  S3_UPLOAD_EXTENSION_RULE_SOURCES
);

export const S3UploadExtensionRuleVerificationSchema = strictEnum(['content', 'text', 'opaque'], {
  reason: '上传扩展名安全校验模式决定是否跳过内容嗅探，读写边界均须 fail-closed 拒绝未知模式'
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
  reason: '上传文件提示来源写契约，预签与会话创建阶段拒绝非法来源'
});
export type S3UploadFileHintSource = z.infer<typeof S3UploadFileHintSourceSchema>;

/** 读路径文件提示来源容错契约：兼容历史 null 及滚动升级新增来源，归约为 undefined 不阻断上传代理。 */
export const S3UploadFileHintSourceReadSchema = optionalFallbackEnum(S3_UPLOAD_FILE_HINT_SOURCES);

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
  source: S3UploadFileHintSourceReadSchema,
  size: z.number().finite().nonnegative().optional()
});
export type UploadFileHintRead = z.infer<typeof UploadFileHintReadSchema>;

export const S3MultipartUploadStatusSchema = strictEnum(
  ['active', 'completing', 'completed', 'aborted'],
  {
    reason:
      'S3 分片上传会话 CAS 状态机枚举，未知状态必须 fail-closed 拒绝以防误上传、伪成功或误取消'
  }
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
