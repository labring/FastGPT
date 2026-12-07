import z from 'zod';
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
  officeExtension: z.enum(['.docx', '.xlsx', '.pptx']).optional(),
  source: z.enum(['magic', 'office-zip', 'text', 'unknown'])
});
export type UploadFileEvidence = z.infer<typeof UploadFileEvidenceSchema>;

export const ResolvedUploadFileSchema = z.object({
  filename: z.string().min(1),
  contentType: z.string().min(1),
  extension: z.string(),
  detectionSource: z.enum(['magic', 'office-zip', 'text', 'hint', 'fallback', 'opaque-extension']),
  correctedFilename: z.boolean()
});
export type ResolvedUploadFile = z.infer<typeof ResolvedUploadFileSchema>;

export const UploadRejectReasonSchema = z.enum([
  'extension-not-allowed',
  'detected-mime-not-allowed',
  'text-fallback-not-allowed',
  'unknown-binary-with-allow-list',
  'opaque-extension-required',
  'office-zip-marker-mismatch'
]);
export type UploadRejectReason = z.infer<typeof UploadRejectReasonSchema>;
