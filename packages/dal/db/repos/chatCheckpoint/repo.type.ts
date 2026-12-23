import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatIdSchema } from '@fastgpt/global/core/chat/schema';
import {
  PendingInterruptEntrySchema,
  ScopeCheckpointSchema
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/**
 * ChatCheckpoint 领域读模型 Schema（仓储统一出口归一化）。
 * 表中仅保存当前未完成的活跃挂起断点（存在即活跃，交互完成、停止、回滚或删除会话即物理删除）。
 */
export const ChatCheckpointDomainReadSchema = z
  .object({
    _id: EntityIdSchema,
    teamId: EntityIdSchema,
    sourceType: strictEnum(ChatSourceTypeEnum, {
      reason: 'Persisted chat checkpoint isolation scope discriminator'
    }),
    sourceId: EntityIdSchema,
    chatId: ChatIdSchema.min(1),
    aiChatItemDataId: z.string().min(1),
    usageId: optionalNullToUndefined(z.string().min(1)),
    /** 按 scopePath 索引的扁平作用域断点表（含各层 dag 游标与容器私有 nodeState）。 */
    scopes: z.record(z.string(), ScopeCheckpointSchema),
    /** 按优先级排序的待处理中断队列（priority=0 的 paymentPause 始终排最前；队首即当前展示卡片）。 */
    pendingInterrupts: z.array(PendingInterruptEntrySchema),
    createdAt: PersistedDateSchema,
    updatedAt: PersistedDateSchema
  })
  .transform(({ usageId, ...required }) => ({
    ...required,
    ...omitUndefinedFields({ usageId })
  }));
export type ChatCheckpointDomainDTO = z.infer<typeof ChatCheckpointDomainReadSchema>;

export const UpsertChatCheckpointWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  sourceType: strictEnum(ChatSourceTypeEnum, {
    reason: 'Chat checkpoint write scope discriminator'
  }),
  sourceId: EntityIdStringSchema,
  chatId: ChatIdSchema.min(1),
  aiChatItemDataId: z.string().min(1).max(256),
  usageId: z.string().min(1).max(64).optional(),
  scopes: z.record(z.string(), ScopeCheckpointSchema),
  pendingInterrupts: z.array(PendingInterruptEntrySchema).min(1)
});
export type UpsertChatCheckpointWriteInput = z.input<typeof UpsertChatCheckpointWriteSchema>;

export type ChatCheckpointScope = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
};

export type ChatCheckpointRepository = {
  /** 查询指定会话当前的唯一活跃断点；传入 teamId 时附带租户隔离过滤。 */
  findByChat: (
    params: ChatCheckpointScope &
      DbReadOptions & {
        teamId?: string;
      }
  ) => Promise<ChatCheckpointDomainDTO | null>;

  /** 原位覆写或创建指定会话的唯一活跃断点。 */
  upsertByChat: (
    params: DbWriteOptions & {
      data: UpsertChatCheckpointWriteInput;
      now?: Date;
    }
  ) => Promise<ChatCheckpointDomainDTO>;

  /** 物理删除单个会话下的活跃断点；传入 aiChatItemDataId / interruptId 时执行单条原子 CAS 过滤。 */
  deleteByChat: (
    params: ChatCheckpointScope &
      DbWriteOptions & {
        aiChatItemDataId?: string;
        interruptId?: string;
      }
  ) => Promise<number>;

  /** 按会话 ID 列表分片级联删除断点（批量删会话与过期保留期清理）。 */
  deleteByChats: (
    params: DbWriteOptions & {
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
      chatIds: readonly string[];
    }
  ) => Promise<number>;

  /** 按资源归属整源删除全部断点（删除 App / Skill）。 */
  deleteBySource: (
    params: DbWriteOptions & {
      /** 指定时只删一页实际记录，调用方负责继续清理。 */
      limit?: number;
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
    }
  ) => Promise<number>;
};
