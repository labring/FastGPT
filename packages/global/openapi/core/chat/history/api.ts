import { ChatIdSchema } from '../../../../core/chat/schema';
import { optionalFallbackEnum } from '../../../../common/zod/enum';
import z from 'zod';
import { CHAT_GENERATION_STATUS_BATCH_SIZE, ChatSourceEnum } from '../../../../core/chat/constants';
import { PaginationResponseSchema } from '../../../api';
import {
  ChatGenerateStatusSchema,
  createChatTargetResponseSchema,
  createChatManagementTargetInputSchema,
  createPaginatedChatTargetInputSchema,
  createOutLinkChatTargetInputSchema,
  createOutLinkChatTargetQuerySchema,
  transformChatAuthTargetInput,
  transformChatTargetInput
} from '../api';

// Get chat sessions schema
const GetHistoriesPropsSchema = {
  source: optionalFallbackEnum(ChatSourceEnum).describe(
    '对话来源筛选；应用 API Key 固定查询 API 来源，无需传入'
  ),
  startCreateTime: z.string().optional().describe('创建时间开始'),
  endCreateTime: z.string().optional().describe('创建时间结束'),
  startUpdateTime: z.string().optional().describe('更新时间开始'),
  endUpdateTime: z.string().optional().describe('更新时间结束')
};
export const GetHistoriesBodyRawSchema =
  createPaginatedChatTargetInputSchema(GetHistoriesPropsSchema);
export const GetHistoriesBodySchema = GetHistoriesBodyRawSchema.transform(
  transformChatAuthTargetInput
);
export type GetHistoriesBodyType = z.infer<typeof GetHistoriesBodyRawSchema>;
export type GetHistoriesBodyRuntimeType = z.infer<typeof GetHistoriesBodySchema>;

const GetHistoriesResponseItemSchema = createChatTargetResponseSchema({
  chatId: ChatIdSchema,
  updateTime: z.coerce.date(),
  customTitle: z.string().optional(),
  title: z.string(),
  top: z.boolean().optional(),
  chatGenerateStatus: ChatGenerateStatusSchema.optional(),
  hasBeenRead: z.boolean().optional()
});
export const GetHistoriesResponseSchema = PaginationResponseSchema(GetHistoriesResponseItemSchema);
export type GetHistoriesResponseType = z.infer<typeof GetHistoriesResponseSchema>;

const GetHistoryStatusPropsSchema = {
  chatIds: z
    .array(ChatIdSchema.min(1))
    .min(1)
    .max(CHAT_GENERATION_STATUS_BATCH_SIZE)
    .describe('需要刷新状态的会话 ID 列表')
};
export const GetHistoryStatusBodyRawSchema = createOutLinkChatTargetInputSchema(
  GetHistoryStatusPropsSchema
);
export const GetHistoryStatusBodySchema = GetHistoryStatusBodyRawSchema.transform(
  transformChatAuthTargetInput
);
export type GetHistoryStatusBodyType = z.infer<typeof GetHistoryStatusBodyRawSchema>;
export type GetHistoryStatusBodyRuntimeType = z.infer<typeof GetHistoryStatusBodySchema>;

export const GetHistoryStatusResponseSchema = z.object({
  list: z.array(
    z.object({
      chatId: ChatIdSchema,
      updateTime: z.coerce.date(),
      chatGenerateStatus: ChatGenerateStatusSchema.optional(),
      hasBeenRead: z.boolean().optional()
    })
  )
});
export type GetHistoryStatusResponseType = z.infer<typeof GetHistoryStatusResponseSchema>;

const MarkChatReadPropsSchema = {
  chatId: ChatIdSchema.min(1).describe('会话ID')
};
export const MarkChatReadBodyRawSchema =
  createOutLinkChatTargetInputSchema(MarkChatReadPropsSchema);
export const MarkChatReadBodySchema = MarkChatReadBodyRawSchema.transform(
  transformChatAuthTargetInput
);
export type MarkChatReadBodyType = z.infer<typeof MarkChatReadBodyRawSchema>;
export type MarkChatReadBodyRuntimeType = z.infer<typeof MarkChatReadBodySchema>;

// Update chat session schema
const UpdateHistoryPropsSchema = {
  chatId: ChatIdSchema.min(1).describe('会话ID'),
  title: z.string().optional().describe('标题'),
  customTitle: z.string().optional().describe('自定义标题'),
  top: z.boolean().optional().describe('是否置顶')
};
export const UpdateHistoryBodyRawSchema =
  createOutLinkChatTargetInputSchema(UpdateHistoryPropsSchema);
export const UpdateHistoryBodySchema = UpdateHistoryBodyRawSchema.transform(
  transformChatAuthTargetInput
);
export type UpdateHistoryBodyType = z.infer<typeof UpdateHistoryBodyRawSchema>;
export type UpdateHistoryBodyRuntimeType = z.infer<typeof UpdateHistoryBodySchema>;

// Delete single chat session schema
export const DelChatHistoryRawSchema = createOutLinkChatTargetQuerySchema({
  chatId: ChatIdSchema.min(1).describe('会话ID')
});
export const DelChatHistorySchema = DelChatHistoryRawSchema.transform(transformChatAuthTargetInput);
export type DelChatHistoryType = z.infer<typeof DelChatHistoryRawSchema>;
export type DelChatHistoryRuntimeType = z.infer<typeof DelChatHistorySchema>;

// Clear all chat sessions schema
export const ClearChatHistoriesRawSchema = createOutLinkChatTargetQuerySchema({});
export const ClearChatHistoriesSchema = ClearChatHistoriesRawSchema.transform(
  transformChatAuthTargetInput
);
export type ClearChatHistoriesType = z.infer<typeof ClearChatHistoriesRawSchema>;
export type ClearChatHistoriesRuntimeType = z.infer<typeof ClearChatHistoriesSchema>;

// Batch delete chat sessions schema (for log manager)
export const ChatBatchDeleteBodyRawSchema = createChatManagementTargetInputSchema({
  chatIds: z
    .array(ChatIdSchema.min(1))
    .min(1)
    .meta({
      description: '会话 ID 列表',
      example: ['chat_123456', 'chat_789012']
    })
});
export const ChatBatchDeleteBodySchema =
  ChatBatchDeleteBodyRawSchema.transform(transformChatTargetInput);
export type ChatBatchDeleteBodyType = z.infer<typeof ChatBatchDeleteBodyRawSchema>;
export type ChatBatchDeleteBodyRuntimeType = z.infer<typeof ChatBatchDeleteBodySchema>;
