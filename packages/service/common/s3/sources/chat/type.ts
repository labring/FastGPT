import { ChatIdSchema, ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import z from 'zod';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { UploadFileByBodySchema } from '../../contracts/type';
import { UploadFileHintSchema } from '@fastgpt/global/common/file/s3/type';
import { UploadExtensionRuleSchema } from '../../uploadPolicy/type';

export const ChatFileUploadSchema = z.object({
  sourceType: ChatSourceTypeSchema,
  sourceId: ObjectIdSchema,
  chatId: ChatIdSchema.nonempty(),
  uId: z.string().nonempty(),
  filename: z.string().nonempty(),
  contentType: UploadFileHintSchema.shape.contentType,
  declaredExtension: UploadFileHintSchema.shape.declaredExtension,
  declaredFilename: UploadFileHintSchema.shape.declaredFilename,
  size: UploadFileHintSchema.shape.size,
  expiredTime: z.coerce.date().optional(),
  maxFileSize: z.number().positive().optional(),
  allowedExtensions: z.array(z.string().nonempty()).optional(),
  extensionRules: z.array(UploadExtensionRuleSchema).optional(),
  allowAnyFileType: z.boolean().optional()
});
export type CheckChatFileKeys = z.input<typeof ChatFileUploadSchema>;

export const DelChatFileByPrefixSchema = z.object({
  sourceType: ChatSourceTypeSchema,
  sourceId: ObjectIdSchema,
  chatId: ChatIdSchema.nonempty().optional(),
  uId: z.string().nonempty().optional()
});
export type DelChatFileByPrefixParams = z.input<typeof DelChatFileByPrefixSchema>;

export const UploadChatFileSchema = z.object({
  sourceType: ChatSourceTypeSchema,
  sourceId: ObjectIdSchema,
  chatId: ChatIdSchema.nonempty(),
  uId: z.string().nonempty(),
  filename: UploadFileByBodySchema.shape.filename,
  body: UploadFileByBodySchema.shape.body,
  contentType: UploadFileByBodySchema.shape.contentType,
  expiredTime: UploadFileByBodySchema.shape.expiredTime
});

export type UploadFileParams = z.input<typeof UploadChatFileSchema>;
