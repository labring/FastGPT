import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatIdSchema } from '@fastgpt/global/core/chat/schema';
import {
  PendingInterruptEntrySchema,
  ScopeCheckpointSchema,
  WorkflowInterruptAnswerPayloadSchema,
  type PendingInterruptEntry,
  type WorkflowInterruptAnswerItem
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** API 已持久化受理、待在途 Worker 消费的结构化热答卷（Durable Inbox 条目）。 */
export const QueuedInterruptAnswerSchema = z.object({
  interruptId: z.string().min(1),
  payload: WorkflowInterruptAnswerPayloadSchema.optional(),
  submittedAt: PersistedDateSchema
});

/** 在途运行期热中断控制态（嵌入 chat_checkpoints 单文档，绝不覆写冷断点 pendingInterrupts/scopes）。 */
export const ChatCheckpointActiveRunSchema = z.object({
  runId: z.string().min(1),
  activeInterrupts: z.array(PendingInterruptEntrySchema),
  consumedInterruptIds: z.array(z.string().min(1)),
  queuedAnswers: z.array(QueuedInterruptAnswerSchema)
});
export type ChatCheckpointActiveRun = z.infer<typeof ChatCheckpointActiveRunSchema>;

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
    /** 创建断点时的应用发布版本 ID，用于恢复前拦截画布改版导致的陈年断点漂移。 */
    appVersionId: optionalNullToUndefined(z.string().min(1)),
    /** 按 scopePath 索引的扁平作用域断点表（含各层 dag 游标与容器私有 nodeState）。 */
    scopes: z.record(z.string(), ScopeCheckpointSchema),
    /** 按优先级排序的待处理中断队列（priority=0 的 paymentPause 始终排最前；队首即当前展示卡片）。 */
    pendingInterrupts: z.array(PendingInterruptEntrySchema),
    /** 单调递增乐观锁版本（用于热提交与 Worker 收口单文档原子 CAS 线性化）。 */
    version: optionalNullToUndefined(z.number().int().nonnegative()),
    /** 在途 Run 的持久化热提交收件箱（存在即允许热提交，与冷断点字段物理隔离）。 */
    activeRun: optionalNullToUndefined(ChatCheckpointActiveRunSchema),
    createdAt: PersistedDateSchema,
    updatedAt: PersistedDateSchema
  })
  .transform(({ usageId, appVersionId, version, activeRun, ...required }) => ({
    ...required,
    ...omitUndefinedFields({ usageId, appVersionId, version, activeRun })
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
  appVersionId: z.string().min(1).max(128).optional(),
  scopes: z.record(z.string(), ScopeCheckpointSchema),
  pendingInterrupts: z.array(PendingInterruptEntrySchema).min(1)
});
export type UpsertChatCheckpointWriteInput = z.input<typeof UpsertChatCheckpointWriteSchema>;

export type ChatCheckpointScope = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
};

export const ActiveRunBootstrapMetaWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  sourceType: strictEnum(ChatSourceTypeEnum, {
    reason: 'Chat checkpoint activeRun write scope discriminator'
  }),
  sourceId: EntityIdStringSchema,
  chatId: ChatIdSchema.min(1),
  aiChatItemDataId: z.string().min(1).max(256),
  appVersionId: z.string().min(1).max(128).optional(),
  runId: z.string().min(1).max(128)
});
export type ActiveRunBootstrapMeta = z.input<typeof ActiveRunBootstrapMetaWriteSchema>;

export type EnqueueActiveRunAnswersResult =
  | { status: 'accepted'; acceptedInterruptIds: string[]; runId: string }
  | { status: 'not_running' }
  | { status: 'already_submitted'; interruptId: string }
  | { status: 'invalid_interrupt'; interruptId: string };

export type SealActiveRunResult =
  | { status: 'sealed' }
  | { status: 'has_pending_answers'; answers: WorkflowInterruptAnswerItem[] };

export type ChatCheckpointRepository = {
  /** 查询指定会话当前的唯一活跃断点；传入 teamId 时附带租户隔离过滤，非法 ID 返回 null。 */
  findByChat: (
    params: ChatCheckpointScope &
      DbReadOptions & {
        teamId?: string;
      }
  ) => Promise<ChatCheckpointDomainDTO | null>;

  /** 仅读取指定会话当前在途运行的 activeRun 热收件箱（窄投影不拉取冷断点 scopes/pendingInterrupts；非法 ID 返回 null；未适配热通道的方言可省略并由上层降级冷态）。 */
  findActiveRunByChat?: (
    params: ChatCheckpointScope &
      DbReadOptions & {
        teamId?: string;
      }
  ) => Promise<ChatCheckpointActiveRun | null>;

  /** 原位覆写或创建指定会话的唯一活跃冷断点（同步清理在途 activeRun 并递增 version）。 */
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

  /** 为在途 Run 初始化热中断收件箱（按 ActiveRunBootstrapMetaWriteSchema 严校验 ID，绝不修改既有冷断点 pendingInterrupts/scopes；未适配热通道的方言可省略）。 */
  initActiveRun?: (
    params: ActiveRunBootstrapMeta &
      DbWriteOptions & {
        initialActiveEntries: readonly PendingInterruptEntry[];
        initialConsumedIds?: readonly string[];
        now?: Date;
      }
  ) => Promise<void>;

  /** 登记一条在途早推中断（按 ActiveRunBootstrapMetaWriteSchema 严校验 ID；allowBootstrap=true 且无 activeRun 时自动创建临时外壳；返回是否登记成功；未适配热通道的方言可省略）。 */
  registerActiveRunInterrupt?: (
    params: ActiveRunBootstrapMeta &
      DbWriteOptions & {
        entry: PendingInterruptEntry;
        allowBootstrap?: boolean;
        now?: Date;
      }
  ) => Promise<boolean>;

  /** API 侧单文档 CAS 原子受理一条或多条热答卷（全有或全无写入 activeRun.queuedAnswers；非法来源 ID 或无匹配运行返回 not_running；未适配热通道的方言可省略）。 */
  enqueueActiveRunAnswers?: (
    params: ChatCheckpointScope &
      DbWriteOptions & {
        runId: string;
        answers: readonly WorkflowInterruptAnswerItem[];
        now?: Date;
      }
  ) => Promise<EnqueueActiveRunAnswersResult>;

  /** 确认 Worker 已将指定 interruptId 落入内存，从 activeRun.queuedAnswers 精确移除（非法来源 ID 或无匹配运行返回 0；未适配热通道的方言可省略）。 */
  ackQueuedAnswers?: (
    params: ChatCheckpointScope &
      DbWriteOptions & {
        runId: string;
        interruptIds: readonly string[];
        now?: Date;
      }
  ) => Promise<number>;

  /**
   * Worker 静止收口时的单文档线性化栅栏（未适配热通道的方言可省略）：
   * - 若 activeRun.queuedAnswers 非空则只读返回 has_pending_answers（不封口）；
   * - 否则原子移除 activeRun（无冷断点外壳时整条物理删除），此后 API 自动转冷恢复；非法来源 ID 或无匹配运行返回 sealed。
   */
  trySealActiveRun?: (
    params: ChatCheckpointScope &
      DbWriteOptions & {
        runId: string;
        now?: Date;
      }
  ) => Promise<SealActiveRunResult>;

  /** 取消或异常清理在途 activeRun（保留冷断点 pendingInterrupts/scopes；空外壳直接删除；非法来源 ID 为空操作；未适配热通道的方言可省略）。 */
  clearActiveRun?: (
    params: ChatCheckpointScope &
      DbWriteOptions & {
        runId?: string;
        now?: Date;
      }
  ) => Promise<void>;
};

export type ChatCheckpointActiveRunMethods = Required<
  Pick<
    ChatCheckpointRepository,
    | 'findActiveRunByChat'
    | 'initActiveRun'
    | 'registerActiveRunInterrupt'
    | 'enqueueActiveRunAnswers'
    | 'ackQueuedAnswers'
    | 'trySealActiveRun'
    | 'clearActiveRun'
  >
>;

/** 判断当前方言仓储是否已实现热中断收件箱能力（未实现时上层优雅降级为冷暂停模式）。 */
export const hasChatCheckpointActiveRunMethods = (
  repo: Partial<ChatCheckpointRepository>
): repo is ChatCheckpointRepository & ChatCheckpointActiveRunMethods =>
  Boolean(
    repo.findActiveRunByChat &&
      repo.initActiveRun &&
      repo.registerActiveRunInterrupt &&
      repo.enqueueActiveRunAnswers &&
      repo.ackQueuedAnswers &&
      repo.trySealActiveRun &&
      repo.clearActiveRun
  );
