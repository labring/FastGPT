import z from 'zod';
import {
  S3_UPLOAD_EXTENSION_RULE_SOURCES,
  S3UploadExtensionRuleBaseSchema,
  S3UploadExtensionRuleSourceSchema,
  S3UploadExtensionRuleVerificationSchema,
  S3UploadPolicyBaseSchema
} from '@fastgpt/global/common/file/s3/type';
import { fallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';

export const UploadExtensionRuleSchema = S3UploadExtensionRuleBaseSchema.extend({
  source: S3UploadExtensionRuleSourceSchema.default('builtin'),
  verification: S3UploadExtensionRuleVerificationSchema.default('content')
});
export type UploadExtensionRule = z.infer<typeof UploadExtensionRuleSchema>;

export const UploadPolicySchema = S3UploadPolicyBaseSchema.extend({
  extensionRules: z.array(UploadExtensionRuleSchema).optional()
});
export type UploadPolicy = z.infer<typeof UploadPolicySchema>;

/** 读路径规则容错契约：跨版本未知来源安全回退 `'builtin'`，安全校验模式保持 fail-closed。 */
const UploadExtensionRuleReadSchema = S3UploadExtensionRuleBaseSchema.extend({
  source: fallbackEnum(S3_UPLOAD_EXTENSION_RULE_SOURCES, 'builtin'),
  verification: S3UploadExtensionRuleVerificationSchema.default('content')
});

export const UploadPolicyReadSchema = S3UploadPolicyBaseSchema.extend({
  extensionRules: z.array(UploadExtensionRuleReadSchema).optional()
});

export const UploadFileEvidenceSchema = z.object({
  detectedMime: z.string().optional(),
  detectedExtension: z.string().optional(),
  isTextLike: z.boolean(),
  officeExtension: strictEnum(['.docx', '.xlsx', '.pptx'], {
    reason: '上传内容嗅探识别的 OOXML 扩展名内部安全契约，非法值不可降级'
  }).optional(),
  source: strictEnum(['magic', 'office-zip', 'text', 'unknown'], {
    reason: '上传内容嗅探证据来源内部安全契约，直接影响上传裁决分支，不可静默降级'
  })
});
export type UploadFileEvidence = z.infer<typeof UploadFileEvidenceSchema>;

export const ResolvedUploadFileSchema = z.object({
  filename: z.string().min(1),
  contentType: z.string().min(1),
  extension: z.string(),
  detectionSource: strictEnum(
    ['magic', 'office-zip', 'text', 'hint', 'fallback', 'opaque-extension'],
    {
      reason: '上传裁决结果检测来源内部契约，仅进程内传递，不可静默降级'
    }
  ),
  correctedFilename: z.boolean()
});
export type ResolvedUploadFile = z.infer<typeof ResolvedUploadFileSchema>;

export const UploadRejectReasonSchema = strictEnum(
  [
    'extension-not-allowed',
    'detected-mime-not-allowed',
    'text-fallback-not-allowed',
    'unknown-binary-with-allow-list',
    'opaque-extension-required',
    'office-zip-marker-mismatch'
  ],
  {
    reason: '上传安全校验拒绝原因码契约，拒绝分类不可静默降级'
  }
);
export type UploadRejectReason = z.infer<typeof UploadRejectReasonSchema>;
