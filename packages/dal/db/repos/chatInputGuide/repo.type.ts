import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { nullishToDefault } from '../../parse';
import type { DbSession } from '../../types';

/** 对话输入引导分页查询默认每页条数。 */
export const DEFAULT_CHAT_INPUT_GUIDE_PAGE_LIMIT = 20;
/** 对话输入引导分页查询单页最大条数上限（与通用分页上限保持一致）。 */
export const MAX_CHAT_INPUT_GUIDE_PAGE_LIMIT = 500;
/** 对话输入框联想查询默认最大返回条数。 */
export const DEFAULT_CHAT_INPUT_GUIDE_QUERY_LIMIT = 6;

/**
 * ChatInputGuide 读路径归一化基准 Schema。
 *
 * 历史记录若缺省 `text` 或存为 `null`（旧 Schema 默认为 `''`），读取边界统一归一为 `''`，
 * 避免单条历史记录阻断列表或触发 `DbRecordCorruptedError`。
 */
export const ChatInputGuideReadSchema = z.object({
  _id: EntityIdSchema,
  appId: EntityIdSchema,
  text: nullishToDefault(z.string(), '')
});
export type ChatInputGuideDTO = z.infer<typeof ChatInputGuideReadSchema>;

/** 批量创建输入引导词严格写契约（强制规范化 24-hex 小写 `appId`）。 */
export const CreateChatInputGuidesWriteSchema = z.object({
  appId: EntityIdStringSchema,
  textList: z.array(z.string())
});
export type CreateChatInputGuidesWriteInput = z.input<typeof CreateChatInputGuidesWriteSchema>;

/** 更新单条输入引导词文本严格写契约。 */
export const UpdateChatInputGuideWriteSchema = z.object({
  text: z.string().min(1)
});
export type UpdateChatInputGuideWriteInput = z.input<typeof UpdateChatInputGuideWriteSchema>;

export type ChatInputGuideRepository = {
  countByAppId: (params: {
    appId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<number>;
  findPage: (params: {
    appId: string;
    searchKey?: string;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<{ list: ChatInputGuideDTO[]; total: number }>;
  findRecentByAppId: (params: {
    appId: string;
    searchKey?: string;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<ChatInputGuideDTO[]>;
  createManyIgnoreDuplicates: (params: {
    data: CreateChatInputGuidesWriteInput;
    tx?: DbSession;
  }) => Promise<number>;
  updateTextById: (params: {
    id: string;
    appId: string;
    data: UpdateChatInputGuideWriteInput;
    tx?: DbSession;
  }) => Promise<{ matchedCount: number; modifiedCount: number }>;
  deleteByIds: (params: {
    appId: string;
    ids: readonly string[];
    tx?: DbSession;
  }) => Promise<number>;
  deleteByAppId: (params: { appId: string; tx?: DbSession }) => Promise<number>;
};
