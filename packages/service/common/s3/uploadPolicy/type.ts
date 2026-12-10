import z from 'zod';
import { fallbackEnum, optionalFallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import {
  S3UploadExtensionRuleBaseSchema,
  S3UploadExtensionRuleSourceSchema,
  S3UploadExtensionRuleVerificationSchema,
  S3UploadPolicyBaseSchema
} from '@fastgpt/global/common/file/s3/type';

export const UploadExtensionRuleSchema = S3UploadExtensionRuleBaseSchema.extend({
  source: S3UploadExtensionRuleSourceSchema.default('builtin'),
  verification: S3UploadExtensionRuleVerificationSchema.default('content')
});
export type UploadExtensionRule = z.infer<typeof UploadExtensionRuleSchema>;

export const UploadPolicySchema = S3UploadPolicyBaseSchema.extend({
  extensionRules: z.array(UploadExtensionRuleSchema).optional()
});
export type UploadPolicy = z.infer<typeof UploadPolicySchema>;

export const UploadFileEvidenceSchema = z.object({
  detectedMime: z.string().optional(),
  detectedExtension: z.string().optional(),
  isTextLike: z.boolean(),
  officeExtension: optionalFallbackEnum(['.docx', '.xlsx', '.pptx']),
  source: fallbackEnum(['magic', 'office-zip', 'text', 'unknown'], 'unknown')
});
export type UploadFileEvidence = z.infer<typeof UploadFileEvidenceSchema>;

export const ResolvedUploadFileSchema = z.object({
  filename: z.string().min(1),
  contentType: z.string().min(1),
  extension: z.string(),
  detectionSource: fallbackEnum(
    ['magic', 'office-zip', 'text', 'hint', 'fallback', 'opaque-extension'],
    'fallback'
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
  { reason: '文件上传安全拒绝原因枚举强校验，不可静默降级' }
);
export type UploadRejectReason = z.infer<typeof UploadRejectReasonSchema>;
