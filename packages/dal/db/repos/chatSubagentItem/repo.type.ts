import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { fallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import {
  ChatSourceTypeEnum,
  SUB_AGENT_RUN_STATUS_VALUES
} from '@fastgpt/global/core/chat/constants';
import { ChatIdSchema } from '@fastgpt/global/core/chat/schema';
import {
  AIChatItemValueSchema,
  AIChatItemValueWriteSchema,
  UserChatItemValueItemSchema
} from '@fastgpt/global/core/chat/type';
import { omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 子 Agent 单轮执行记录领域读模型（1-run-1-doc，零格式转换）。 */
export const ChatSubagentRunReadSchema = z
  .object({
    _id: EntityIdSchema,
    teamId: EntityIdSchema,
    subSessionId: EntityIdSchema,
    targetAppId: EntityIdSchema,
    rootSourceType: fallbackEnum(ChatSourceTypeEnum),
    rootSourceId: EntityIdSchema,
    rootChatId: ChatIdSchema.min(1),
    rootChatItemDataId: z.string().min(1),
    runSeq: z.number().int().min(1),
    parentRunSeq: optionalNullToUndefined(z.number().int().min(1)),
    // 历史存量记录可能尚未写入 status / createdAt，或落库为显式 null；读边界归一为 undefined，非空未知状态降级为 'unknown'。
    status: optionalNullToUndefined(fallbackEnum(SUB_AGENT_RUN_STATUS_VALUES)),
    createdAt: optionalNullToUndefined(PersistedDateSchema),
    input: z.array(UserChatItemValueItemSchema),
    steps: z.array(AIChatItemValueSchema)
  })
  .transform(({ parentRunSeq, status, createdAt, ...required }) => ({
    ...required,
    ...omitUndefinedFields({ parentRunSeq, status, createdAt })
  }));
export type ChatSubagentRunRead = z.infer<typeof ChatSubagentRunReadSchema>;

/** 子 Agent 单轮终态纯追加写契约。 */
export const CreateChatSubagentRunWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  subSessionId: EntityIdStringSchema,
  targetAppId: EntityIdStringSchema,
  rootSourceType: strictEnum(ChatSourceTypeEnum, {
    reason: '子 Agent 运行记录写入契约，拒绝非法根会话来源以保护归属隔离与清理索引'
  }),
  rootSourceId: EntityIdStringSchema,
  rootChatId: ChatIdSchema.min(1),
  rootChatItemDataId: z.string().min(1).max(1024),
  runSeq: z.number().int().min(1),
  parentRunSeq: z.number().int().min(1).optional(),
  status: strictEnum(SUB_AGENT_RUN_STATUS_VALUES, {
    reason: '子 Agent 运行记录写入契约，拒绝非法终态状态以与 SubAgentToolRef.status 对齐'
  }),
  createdAt: PersistedDateSchema.optional(),
  input: z.array(UserChatItemValueItemSchema),
  steps: z.array(AIChatItemValueWriteSchema)
});
export type CreateChatSubagentRunWrite = z.input<typeof CreateChatSubagentRunWriteSchema>;

export type ChatSubagentItemRepository = {
  /** 纯追加写入单轮完整记录；`(subSessionId, runSeq)` 冲突抛 `DbUniqueConflictError`。 */
  insertRun: (params: { run: CreateChatSubagentRunWrite } & DbWriteOptions) => Promise<void>;
  /** 按根会话五元组 + `subSessionId` 强校验归属并按 `runSeq` 升序读取；传 `runSeq` 时精确单轮查询。 */
  findRunsBySubSession: (
    params: {
      teamId: string;
      rootSourceType: ChatSourceTypeEnum;
      rootSourceId: string;
      rootChatId: string;
      subSessionId: string;
      runSeq?: number;
    } & DbReadOptions
  ) => Promise<ChatSubagentRunRead[]>;
  /** 按根来源物理删除；省略 `chatIds` 整源清理，空数组严格 no-op 返回 `0`。 */
  deleteBySource: (
    params: {
      /** 指定时只删一页实际记录，调用方负责继续清理。 */
      limit?: number;
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
      chatIds?: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;
  /** 原子改绑历史子 Agent 记录的 `rootChatId`。 */
  rebindChatId: (
    params: {
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
      oldChatId: string;
      newChatId: string;
    } & DbWriteOptions
  ) => Promise<number>;
};
