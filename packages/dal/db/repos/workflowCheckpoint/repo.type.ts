import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatIdSchema } from '@fastgpt/global/core/chat/schema';
import {
  PendingInterruptEntrySchema,
  ScopeCheckpointSchema
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

export const WorkflowCheckpointStatusValues = ['active', 'consumed'] as const;
export const WorkflowCheckpointStatusSchema = z.enum(WorkflowCheckpointStatusValues);
export type WorkflowCheckpointStatus = z.infer<typeof WorkflowCheckpointStatusSchema>;

/**
 * WorkflowCheckpoint 领域读模型 Schema（仓储统一出口归一化）。
 * 不冗余存储队首 interruptId / continuationMode，二者直接由 pendingInterrupts[0] 推导。
 */
export const WorkflowCheckpointDomainReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  sourceType: z.enum(ChatSourceTypeEnum),
  sourceId: EntityIdSchema,
  chatId: ChatIdSchema.min(1),
  aiChatItemDataId: z.string().min(1),
  usageId: optionalNullToUndefined(z.string().min(1)),
  status: WorkflowCheckpointStatusSchema,
  /** query 模式（agentAsk / workflowBuilderPreview）已回答轮次的 dataId；软删该轮次时据此重开断点。 */
  answeredByDataId: optionalNullToUndefined(z.string().min(1)),
  /** 按 scopePath 索引的扁平作用域断点表（含各层 dag 游标与容器私有 nodeState）。 */
  scopes: z.record(z.string(), ScopeCheckpointSchema),
  /** 按优先级排序的待处理中断队列（priority=0 的 paymentPause 始终排最前；队首即当前展示卡片）。 */
  pendingInterrupts: z.array(PendingInterruptEntrySchema),
  createdAt: PersistedDateSchema,
  updatedAt: PersistedDateSchema,
  expiresAt: PersistedDateSchema
});
export type WorkflowCheckpointDomainDTO = z.infer<typeof WorkflowCheckpointDomainReadSchema>;

export const UpsertActiveWorkflowCheckpointWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  sourceType: z.enum(ChatSourceTypeEnum),
  sourceId: EntityIdStringSchema,
  chatId: ChatIdSchema.min(1),
  aiChatItemDataId: z.string().min(1).max(256),
  usageId: z.string().min(1).max(64).optional(),
  scopes: z.record(z.string(), ScopeCheckpointSchema),
  pendingInterrupts: z.array(PendingInterruptEntrySchema).min(1),
  expiresAt: PersistedDateSchema
});
export type UpsertActiveWorkflowCheckpointWriteInput = z.input<
  typeof UpsertActiveWorkflowCheckpointWriteSchema
>;

export type WorkflowCheckpointChatScope = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
};

export type WorkflowCheckpointRepository = {
  /** 查询指定会话当前未过期的唯一 active 断点；传入 teamId 时附带租户隔离过滤。 */
  findActiveByChat: (
    params: WorkflowCheckpointChatScope &
      DbReadOptions & {
        teamId?: string;
        now?: Date;
      }
  ) => Promise<WorkflowCheckpointDomainDTO | null>;

  /** 轻量读取指定会话当前未过期 active 断点的队首 interruptId（显式窄投影，不读取 scopes 等大字段）。 */
  findActiveHeadInterruptIdByChat: (
    params: WorkflowCheckpointChatScope &
      DbReadOptions & {
        teamId?: string;
        now?: Date;
      }
  ) => Promise<string | null>;

  /** 原位覆写或创建指定会话的唯一 active 断点，同步重置 answeredByDataId 与 expiresAt。 */
  upsertActive: (
    params: DbWriteOptions & {
      data: UpsertActiveWorkflowCheckpointWriteInput;
      now?: Date;
    }
  ) => Promise<WorkflowCheckpointDomainDTO>;

  /** 将 active 断点转为 consumed（query 模式完成，保留 24h 以支持删回复重开）。 */
  markConsumed: (
    params: DbWriteOptions & {
      id: string;
      answeredByDataId: string;
      expiresAt: Date;
      now?: Date;
    }
  ) => Promise<boolean>;

  /** 查找指定会话中由被删轮次回答且未过期的最新 consumed 断点（供软删联动校验并重开）。 */
  findLatestConsumedByAnsweredDataIds: (
    params: WorkflowCheckpointChatScope &
      DbReadOptions & {
        answeredByDataIds: readonly string[];
        now?: Date;
      }
  ) => Promise<WorkflowCheckpointDomainDTO | null>;

  /** 将 consumed 断点重开为 active 并清空 answeredByDataId；若同会话已存在其他 active 断点则抛唯一冲突。 */
  reopenConsumed: (
    params: DbWriteOptions & {
      id: string;
      expiresAt: Date;
      now?: Date;
    }
  ) => Promise<boolean>;

  /** 按主键物理删除单条断点（submit 完成或显式取消）。 */
  deleteById: (params: DbWriteOptions & { id: string }) => Promise<number>;

  /** 物理删除单个会话下的全部断点（用户 Stop 或清空单会话）。 */
  deleteByChat: (params: WorkflowCheckpointChatScope & DbWriteOptions) => Promise<number>;

  /** 按承载 AI 消息 dataId 批量删除对应断点（软删 AI 提问步骤 2）。 */
  deleteByAiChatItemDataIds: (
    params: WorkflowCheckpointChatScope &
      DbWriteOptions & {
        aiChatItemDataIds: readonly string[];
      }
  ) => Promise<number>;

  /** 按会话 ID 列表分片级联删除断点（批量删会话）。 */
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
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
    }
  ) => Promise<number>;
};
