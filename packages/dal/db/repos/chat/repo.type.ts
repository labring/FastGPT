import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import type { VariableItemType } from '@fastgpt/global/core/app/variable/type';
import { type ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  ChatIdSchema,
  ChatSourceReadSchema,
  ChatSourceTypeSchema,
  ChatSourceWriteSchema
} from '@fastgpt/global/core/chat/schema';
import type {
  AppLogErrorFilter,
  AppLogFeedbackType,
  AppLogSearchType
} from '@fastgpt/global/core/app/logs/type';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import {
  NullableDisplayStringSchema,
  nullishToDefault,
  omitUndefinedFields,
  PersistedDateSchema
} from '../../parse';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../types';

/** 批量删除或按 chatId 分片更新的最大批次大小。 */
export const CHAT_CHUNK_SIZE = 500;
/** 历史分页默认与上限。 */
export const DEFAULT_CHAT_HISTORY_LIMIT = 20;
export const MAX_CHAT_HISTORY_LIMIT = 500;
/** 应用日志默认与导出游标上限（保留 50,000 基线行为）。 */
export const DEFAULT_APP_LOG_PAGE_LIMIT = 20;
export const MAX_APP_LOG_PAGE_LIMIT = 500;
export const DEFAULT_APP_LOG_EXPORT_LIMIT = 50_000;
export const DEFAULT_APP_LOG_EXPORT_BATCH_SIZE = 1000;
/** 团队过期会话清理单批最大扫描条数。 */
export const DEFAULT_EXPIRED_CHAT_CLEANUP_LIMIT = 100_000;
export const MAX_EXPIRED_CHAT_CLEANUP_LIMIT = 100_000;

/** 兼容历史非字符串 `source` 脏值（如 `['api']`），非字符串归一为 `undefined` 防阻断会话读取。 */
const OptionalTolerantStringSchema = z
  .unknown()
  .optional()
  .transform((value): string | undefined => (typeof value === 'string' ? value : undefined));

const PlainRecordSchema = z.custom<Record<string, unknown>>(isPlainRecord, {
  message: 'Expected a plain object'
});

/** 兼容历史非对象 `metadata` 脏值（如字符串/数组/数值），非普通对象归一为 `undefined` 防阻断会话读取。 */
const OptionalTolerantPlainRecordSchema = z
  .unknown()
  .optional()
  .transform((value): Record<string, unknown> | undefined =>
    isPlainRecord(value) ? value : undefined
  );

const LooseVariableListSchema = z.custom<VariableItemType[]>((val) => Array.isArray(val), {
  message: 'Expected VariableItemType array'
});

const LoosePluginInputsSchema = z.custom<FlowNodeInputItemType[]>((val) => Array.isArray(val), {
  message: 'Expected FlowNodeInputItemType array'
});

const TolerantEntityIdStringSchema = z.unknown().transform((value) => String(value));

const NullableEntityIdStringSchema = z
  .unknown()
  .optional()
  .transform((value): string | null | undefined => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    return String(value);
  });

const OptionalStringifiedIdSchema = z
  .unknown()
  .optional()
  .transform((value): string | undefined => {
    if (value === undefined || value === null) return undefined;
    return String(value);
  });

/** 兼容 BSON Date 与有效非空日期字符串，避免空串/数值被 `z.coerce.date()` 转为 1970-01-01。 */
const parseTolerantDate = (value: unknown): Date | undefined => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }
  return undefined;
};

const TolerantRequiredDateSchema = z
  .custom<Date>((value) => parseTolerantDate(value) !== undefined, {
    message: 'Expected valid Date or non-empty date string'
  })
  .transform((value) => parseTolerantDate(value)!);

const TolerantOptionalDateSchema = z
  .unknown()
  .optional()
  .transform((value): Date | undefined => parseTolerantDate(value));

const ChatPublishSourceReadSchema = z
  .object({
    type: optionalNullToUndefined(ChatSourceReadSchema),
    // 对齐 ChatPublishSourceResponseSchema 的 24-hex ObjectId 契约；历史脏 ID 降级为 undefined 防响应 500。
    id: optionalNullToUndefined(EntityIdSchema).catch(undefined)
  })
  .transform(omitUndefinedFields);

const ChatRawPublishSourceReadSchema = z
  .object({
    type: optionalNullToUndefined(z.string()),
    id: OptionalStringifiedIdSchema
  })
  .transform(omitUndefinedFields);

// ---------------------------------------------------------------------------
// 窄投影 Read Schemas & DTOs（严防宽 DTO 引发历史脏数据阻断或误判）
// ---------------------------------------------------------------------------

/**
 * 会话鉴权与初始化窄读模型（供 `authChatTargetCrud` 与 `init` / `outLink/init` 共用）：
 * - 显式保留 `hasBeenRead` 三态（缺失/`null` 为 `undefined`，不虚构 `false` 避免误触发已读写库）；
 * - `variableList` / `pluginInputs` / `variables` 保持宽容原样透传，不因旧字段形态变化阻断会话打开。
 */
export const ChatInitDetailReadSchema = z
  .object({
    _id: EntityIdSchema,
    chatId: z.string(),
    teamId: EntityIdSchema,
    tmbId: OptionalStringifiedIdSchema,
    sourceType: nullishToDefault(ChatSourceTypeSchema, ChatSourceTypeEnum.app),
    sourceId: EntityIdSchema,
    outLinkUid: optionalNullToUndefined(z.string()),
    publishSource: optionalNullToUndefined(ChatPublishSourceReadSchema),
    // sandbox/access.ts 通过 getChatPublishSourceType 读取旧版 source:'test'；非字符串脏值归一为 undefined。
    source: OptionalTolerantStringSchema,
    title: optionalNullToUndefined(z.string()),
    customTitle: optionalNullToUndefined(z.string()),
    hasBeenRead: optionalNullToUndefined(z.boolean()),
    variableList: optionalNullToUndefined(LooseVariableListSchema),
    welcomeText: optionalNullToUndefined(z.string()),
    variables: optionalNullToUndefined(PlainRecordSchema),
    pluginInputs: optionalNullToUndefined(LoosePluginInputsSchema),
    metadata: OptionalTolerantPlainRecordSchema
  })
  .transform(({ _id, chatId, teamId, sourceType, sourceId, ...rest }) => ({
    _id,
    chatId,
    teamId,
    sourceType,
    sourceId,
    ...omitUndefinedFields(rest)
  }));
export type ChatInitDetailDTO = z.infer<typeof ChatInitDetailReadSchema>;

/** 极窄鉴权校验读模型（仅投影 `_id`/`teamId`/`tmbId`/`outLinkUid`/`publishSource`/`source`/`metadata`）。 */
export const ChatAuthCheckReadSchema = z
  .object({
    _id: EntityIdSchema,
    teamId: EntityIdSchema,
    tmbId: OptionalStringifiedIdSchema,
    outLinkUid: optionalNullToUndefined(z.string()),
    publishSource: optionalNullToUndefined(ChatPublishSourceReadSchema),
    source: OptionalTolerantStringSchema,
    metadata: OptionalTolerantPlainRecordSchema
  })
  .transform(({ _id, teamId, ...rest }) => ({
    _id,
    teamId,
    ...omitUndefinedFields(rest)
  }));
export type ChatAuthCheckDTO = z.infer<typeof ChatAuthCheckReadSchema>;

/**
 * 发布来源 CAS 更新前置快照读模型：
 * `publishSource` 原样保留底层 `type` 与 `id`（不经 `unknown` 回退），确保条件更新与库内存储精确匹配。
 */
export const ChatPublishSourceGuardReadSchema = z
  .object({
    cleanupId: EntityIdStringSchema.optional(),
    _id: EntityIdSchema,
    teamId: EntityIdSchema,
    publishSource: optionalNullToUndefined(ChatRawPublishSourceReadSchema),
    outLinkUid: optionalNullToUndefined(z.string()),
    genRunId: optionalNullToUndefined(z.string()),
    genEpoch: optionalNullToUndefined(z.number()),
    genFinalized: optionalNullToUndefined(z.boolean())
  })
  .transform(({ _id, teamId, ...rest }) => ({
    _id,
    teamId,
    ...omitUndefinedFields(rest)
  }));
export type ChatPublishSourceGuardDTO = z.infer<typeof ChatPublishSourceGuardReadSchema>;

/** 仅含全局变量字典的极窄读模型（用于对话运行期加载 `chatDetail?.variables`）。 */
export const ChatVariablesReadSchema = z
  .object({
    _id: EntityIdSchema,
    variables: optionalNullToUndefined(PlainRecordSchema)
  })
  .transform(({ _id, ...rest }) => ({
    _id,
    ...omitUndefinedFields(rest)
  }));
export type ChatVariablesDTO = z.infer<typeof ChatVariablesReadSchema>;

/** 仅含 `metadata` 的极窄读模型（用于 `saveChat` 合并元数据及 `workflowBuilderTasks` 读取）。 */
export const ChatMetadataReadSchema = z
  .object({
    _id: EntityIdSchema,
    metadata: OptionalTolerantPlainRecordSchema
  })
  .transform(({ _id, ...rest }) => ({
    _id,
    ...omitUndefinedFields(rest)
  }));
export type ChatMetadataDTO = z.infer<typeof ChatMetadataReadSchema>;

/** 仅含标题字段的极窄读模型（用于标题生成前置判定与占位轮次校验）。 */
export const ChatTitleStateReadSchema = z
  .object({
    _id: EntityIdSchema,
    title: optionalNullToUndefined(z.string()),
    customTitle: optionalNullToUndefined(z.string())
  })
  .transform(({ _id, ...rest }) => ({
    _id,
    ...omitUndefinedFields(rest)
  }));
export type ChatTitleStateDTO = z.infer<typeof ChatTitleStateReadSchema>;

/** 外部聊天日志推送窄读模型（仅消费推送所需最小字段）。 */
export const ChatLogPushReadSchema = z
  .object({
    _id: EntityIdSchema,
    chatId: z.string(),
    title: optionalNullToUndefined(z.string()),
    tmbId: OptionalStringifiedIdSchema,
    outLinkUid: optionalNullToUndefined(z.string()),
    source: OptionalTolerantStringSchema,
    publishSource: optionalNullToUndefined(ChatRawPublishSourceReadSchema)
  })
  .transform(({ _id, chatId, ...rest }) => ({
    _id,
    chatId,
    ...omitUndefinedFields(rest)
  }));
export type ChatLogPushDTO = z.infer<typeof ChatLogPushReadSchema>;

/** 会话批量硬删前归属校验窄读模型。 */
export const ChatAccessRecordReadSchema = z
  .object({
    cleanupId: EntityIdStringSchema.optional(),
    chatId: z.string(),
    teamId: EntityIdSchema,
    tmbId: OptionalStringifiedIdSchema,
    outLinkUid: optionalNullToUndefined(z.string())
  })
  .transform(({ chatId, teamId, ...rest }) => ({
    chatId,
    teamId,
    ...omitUndefinedFields(rest)
  }));
export type ChatAccessRecordDTO = z.infer<typeof ChatAccessRecordReadSchema>;

/** 历史侧边栏列表项窄读模型（保持 `hasBeenRead` 三态与缺失标题兜底）。 */
export const ChatHistoryListItemReadSchema = z
  .object({
    chatId: z.string(),
    sourceId: EntityIdSchema,
    title: nullishToDefault(z.string(), ''),
    customTitle: optionalNullToUndefined(z.string()),
    top: optionalNullToUndefined(z.boolean()),
    updateTime: PersistedDateSchema,
    hasBeenRead: optionalNullToUndefined(z.boolean())
  })
  .transform(({ chatId, sourceId, title, updateTime, ...rest }) => ({
    chatId,
    sourceId,
    title,
    updateTime,
    ...omitUndefinedFields(rest)
  }));
export type ChatHistoryListItemDTO = z.infer<typeof ChatHistoryListItemReadSchema>;

/** 历史运行状态轮询窄读模型（仅投影 `chatId`/`updateTime`/`hasBeenRead`）。 */
export const ChatHistoryStatusItemReadSchema = z
  .object({
    chatId: z.string(),
    updateTime: PersistedDateSchema,
    hasBeenRead: optionalNullToUndefined(z.boolean())
  })
  .transform(({ chatId, updateTime, ...rest }) => ({
    chatId,
    updateTime,
    ...omitUndefinedFields(rest)
  }));
export type ChatHistoryStatusItemDTO = z.infer<typeof ChatHistoryStatusItemReadSchema>;

/** 应用日志分页行窄读模型（对旧类型宽容兼容，防 `parseList` 丢弃历史合法行）。 */
const ChatLogFields = z.object({
  _id: TolerantEntityIdStringSchema,
  chatId: nullishToDefault(z.string(), ''),
  title: NullableDisplayStringSchema,
  customTitle: NullableDisplayStringSchema,
  source: ChatSourceReadSchema,
  sourceName: NullableDisplayStringSchema,
  publishSource: optionalNullToUndefined(ChatPublishSourceReadSchema).catch(undefined),
  createTime: TolerantOptionalDateSchema,
  errorCount: z.number().finite().nullish().catch(undefined),
  outLinkUid: NullableDisplayStringSchema,
  tmbId: NullableEntityIdStringSchema,
  appVersionId: OptionalStringifiedIdSchema
});
export const ChatAppLogRowReadSchema = ChatLogFields.extend({
  updateTime: TolerantRequiredDateSchema,
  originIp: z.unknown().optional()
}).transform(({ _id, chatId, source, updateTime, ...rest }) => ({
  _id,
  chatId,
  source,
  updateTime,
  ...omitUndefinedFields(rest)
}));
export type ChatAppLogRowDTO = z.infer<typeof ChatAppLogRowReadSchema>;

/** 应用日志流式导出行窄读模型（`updateTime`/`createTime` 均宽容可空，确保历史行零丢失）。 */
export const ChatAppLogExportRowReadSchema = ChatLogFields.extend({
  updateTime: TolerantOptionalDateSchema,
  variables: PlainRecordSchema.nullish().catch(undefined),
  metadata: z
    .object({
      originIp: z.unknown().optional()
    })
    .nullish()
    .catch(undefined)
}).transform(({ _id, chatId, source, ...rest }) => ({
  _id,
  chatId,
  source,
  ...omitUndefinedFields(rest)
}));
export type ChatAppLogExportRowDTO = z.infer<typeof ChatAppLogExportRowReadSchema>;

/** Pro Workflow Builder 任务槽与目标哈希任务窄投影读模型。 */
export const ChatWorkflowBuilderTaskSlotReadSchema = z
  .object({
    currentTask: z.unknown().optional(),
    taskByKey: z.unknown().optional()
  })
  .transform(omitUndefinedFields);
export type ChatWorkflowBuilderTaskSlotDTO = z.infer<typeof ChatWorkflowBuilderTaskSlotReadSchema>;

/** Pro 团队过期会话清理扫描窄读模型，保留物理身份和扫描版本供事务内比对。 */
export const ChatExpiredCleanupItemReadSchema = z
  .object({
    _id: EntityIdSchema,
    updateTime: PersistedDateSchema,
    sourceType: nullishToDefault(ChatSourceTypeSchema, ChatSourceTypeEnum.app),
    sourceId: EntityIdSchema,
    chatId: z.string(),
    tmbId: OptionalStringifiedIdSchema,
    outLinkUid: optionalNullToUndefined(z.string())
  })
  .transform(({ _id, updateTime, sourceType, sourceId, chatId, ...rest }) => ({
    _id,
    updateTime,
    sourceType,
    sourceId,
    chatId,
    ...omitUndefinedFields(rest)
  }));
export type ChatExpiredCleanupItemDTO = z.infer<typeof ChatExpiredCleanupItemReadSchema>;

// ---------------------------------------------------------------------------
// 领域入参 & 写契约（DB 无关，写边界严格校验）
// ---------------------------------------------------------------------------

export const ChatCleanupBatchSchema = z.object({
  cleanupId: EntityIdStringSchema,
  sourceId: EntityIdSchema,
  sourceType: nullishToDefault(ChatSourceTypeSchema, ChatSourceTypeEnum.app)
});
export type ChatCleanupBatch = z.infer<typeof ChatCleanupBatchSchema>;

export type ChatSourceScope = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
};

export type ChatRecordScope = ChatSourceScope & {
  chatId: string;
};

export type ChatOwnerAccessScope = {
  teamId: string;
  tmbId?: string;
  outLinkUid?: string;
};

export type ChatHistoryScope = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  teamId?: string;
  tmbId?: string;
  outLinkUid?: string;
  publishSourceType?: ChatSourceEnum;
  publishSourceId?: string;
  minUpdateTime?: Date;
  sources?: readonly ChatSourceEnum[];
};

export type ChatAppLogFilter = {
  appId: string;
  dateStart: Date;
  dateEnd: Date;
  sources?: readonly string[];
  tmbIds?: readonly string[];
  outLinkUids?: readonly string[];
  chatSearch?: string;
  searchType?: AppLogSearchType;
  feedbackType?: AppLogFeedbackType;
  unreadOnly?: boolean;
  errorFilter?: AppLogErrorFilter;
  cursor?: {
    timestamp: number;
    id: string;
  };
};

export type ChatAppLogExportFilter = Omit<ChatAppLogFilter, 'cursor'> & { cursor?: never };

export type ChatAppLogSort = {
  updateTime?: 1 | -1;
  _id?: 1 | -1;
};

export type ChatAppLogExportStream = AsyncIterable<ChatAppLogExportRowDTO> & {
  close: () => Promise<void>;
};

const PublishSourceWriteSchema = z.object({
  type: ChatSourceWriteSchema,
  id: EntityIdStringSchema.optional()
});

export const CreatePublishSourceChatWriteSchema = z.object({
  sourceType: ChatSourceTypeSchema,
  sourceId: EntityIdStringSchema,
  chatId: ChatIdSchema.min(1),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  publishSource: PublishSourceWriteSchema,
  source: ChatSourceWriteSchema,
  sourceName: z.string().optional(),
  outLinkUid: z.string().optional(),
  appSandboxEnabled: z.boolean().optional(),
  /** 可选：服务端写时落盘的不可变沙盒运行主体 ID（写入 `metadata.sandboxUserId`）。 */
  sandboxUserId: z.string().min(1).optional(),
  /** 可选：preChatRound 持租预锚定本轮权威运行 ID（写入 `{ genRunId, genEpoch: 0, genFinalized: false }`）。 */
  genRunId: z.string().min(1).optional(),
  now: PersistedDateSchema
});
export type CreatePublishSourceChatWriteInput = z.input<typeof CreatePublishSourceChatWriteSchema>;

export const CompareAndSetPublishSourceWriteSchema = z.object({
  id: EntityIdStringSchema,
  teamId: EntityIdStringSchema,
  guardMode: strictEnum(['publishSourceAndUser', 'userOnly', 'none'] as const, {
    reason: 'publishSource CAS 守卫模式决定条件更新字段，不可静默降级'
  }),
  expectedPublishSource: z
    .object({
      type: z.string().optional(),
      id: z.string().optional()
    })
    .optional(),
  expectedOutLinkUid: z.string().optional(),
  sourceType: ChatSourceTypeSchema,
  sourceId: EntityIdStringSchema,
  chatId: ChatIdSchema.min(1),
  tmbId: EntityIdStringSchema,
  publishSource: PublishSourceWriteSchema,
  source: ChatSourceWriteSchema,
  sourceName: z.string().optional(),
  outLinkUid: z.string().optional(),
  appSandboxEnabled: z.boolean().optional(),
  /** 可选：服务端写时落盘的不可变沙盒运行主体 ID（仅在库中缺失或为空时补写，绝不覆盖既有非空值）。 */
  sandboxUserId: z.string().min(1).optional(),
  /** 可选：preChatRound 持租预锚定本轮权威运行 ID（覆盖上一轮水位并重置 `{ genEpoch: 0, genFinalized: false }`）。 */
  genRunId: z.string().min(1).optional(),
  /** 可选：写入 `genRunId` 时的前置代次快照守卫，防止入口失租后的迟到预锚定覆写新轮次的活跃 `genRunId`。 */
  expectedGeneration: z
    .object({
      genRunId: z.string().optional(),
      genEpoch: z.number().optional(),
      genFinalized: z.boolean().optional()
    })
    .optional(),
  now: PersistedDateSchema
});
export type CompareAndSetPublishSourceWriteInput = z.input<
  typeof CompareAndSetPublishSourceWriteSchema
>;

export const ChatGenerationEpochGuardSchema = z.object({
  genRunId: z.string().min(1),
  genEpoch: z.number().int().positive()
});
export type ChatGenerationEpochGuard = z.infer<typeof ChatGenerationEpochGuardSchema>;

/** 允许 `genEpoch: 0`（`preChatRound` 预锚定但尚未被任何 Worker 认领的占位）用于排队超时失败清理 CAS。 */
export const ChatFailRoundGenerationGuardSchema = z.object({
  genRunId: z.string().min(1),
  genEpoch: z.number().int().nonnegative()
});

/** 外置转正父会话写锁守卫：匹配当前活跃轮次且未终态收口（`genEpoch` 可选以兼容仅传 `runId` 的入口）。 */
export const ChatPersistRoundGuardSchema = z.object({
  genRunId: z.string().min(1),
  genEpoch: z.number().int().nonnegative().optional()
});
export type ChatPersistRoundGuard = z.infer<typeof ChatPersistRoundGuardSchema>;

export const ChatGenerationStateReadSchema = z
  .object({
    genRunId: optionalNullToUndefined(z.string()),
    genEpoch: optionalNullToUndefined(z.number()),
    genFinalized: optionalNullToUndefined(z.boolean())
  })
  .transform(omitUndefinedFields);
export type ChatGenerationStateDTO = z.infer<typeof ChatGenerationStateReadSchema>;

export const ClaimChatGenerationEpochWriteSchema = z.object({
  sourceType: ChatSourceTypeSchema,
  sourceId: EntityIdStringSchema,
  chatId: ChatIdSchema.min(1),
  genRunId: z.string().min(1),
  genEpoch: z.number().int().positive()
});
export type ClaimChatGenerationEpochWriteInput = z.input<
  typeof ClaimChatGenerationEpochWriteSchema
>;

export const FinalizeChatRoundWriteSchema = z.object({
  sourceType: ChatSourceTypeSchema,
  sourceId: EntityIdStringSchema,
  chatId: ChatIdSchema.min(1),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  appVersionId: EntityIdStringSchema.optional(),
  variableList: LooseVariableListSchema.optional(),
  welcomeText: z.string().optional(),
  variables: PlainRecordSchema,
  pluginInputs: LoosePluginInputsSchema.optional(),
  outLinkUid: z.string().optional(),
  metadata: PlainRecordSchema,
  updateTime: PersistedDateSchema,
  llmInputTokensDelta: z.number(),
  llmOutputTokensDelta: z.number(),
  errorCountDelta: z.number().int().nonnegative(),
  generationGuard: ChatGenerationEpochGuardSchema.optional()
});
export type FinalizeChatRoundWriteInput = z.input<typeof FinalizeChatRoundWriteSchema>;

export const UpdateInteractiveChatRoundWriteSchema = z.object({
  sourceType: ChatSourceTypeSchema,
  sourceId: EntityIdStringSchema,
  chatId: ChatIdSchema.min(1),
  variables: PlainRecordSchema.optional(),
  updateTime: PersistedDateSchema,
  appSandboxEnabled: z.boolean().optional(),
  llmInputTokensDelta: z.number(),
  llmOutputTokensDelta: z.number(),
  errorCountDelta: z.number().int().nonnegative(),
  generationGuard: ChatGenerationEpochGuardSchema.optional()
});
export type UpdateInteractiveChatRoundWriteInput = z.input<
  typeof UpdateInteractiveChatRoundWriteSchema
>;

export const UpdateHistoryFieldsWriteSchema = z.object({
  title: z.string().optional(),
  customTitle: z.string().optional(),
  top: z.boolean().optional(),
  updateTime: PersistedDateSchema
});
export type UpdateHistoryFieldsWriteInput = z.input<typeof UpdateHistoryFieldsWriteSchema>;

export const SyncFeedbackFlagsWriteSchema = z.object({
  hasGoodFeedback: z.boolean(),
  hasBadFeedback: z.boolean(),
  hasUnreadGoodFeedback: z.boolean(),
  hasUnreadBadFeedback: z.boolean()
});
export type SyncFeedbackFlagsWriteInput = z.input<typeof SyncFeedbackFlagsWriteSchema>;

export type ChatRepository = {
  // ---- 窄投影只读查询 ----
  findInitDetailBySourceChatId: (
    params: ChatRecordScope & {
      scope?: ChatOwnerAccessScope;
    } & DbReadOptions
  ) => Promise<ChatInitDetailDTO | null>;

  findAuthCheckBySourceChatId: (
    params: ChatRecordScope & DbReadOptions
  ) => Promise<ChatAuthCheckDTO | null>;

  findPublishSourceGuardBySourceChatId: (
    params: ChatRecordScope & DbReadOptions
  ) => Promise<ChatPublishSourceGuardDTO | null>;

  /**
   * 按 `(sourceType, sourceId, chatId)` 窄投影读取当前生成代次状态（包含已软删除记录，避免恢复期误判归属）；
   * 非法 sourceId、空 chatId 或记录不存在时返回 `null`。
   * 注：普通 PR 仅实现 MongoDB，暂标为可选以保持既有 OceanBase 仓储可编译，待独立 OceanBase 适配 PR 补齐后收紧为必选。
   */
  findGenerationStateBySourceChatId?: (
    params: ChatRecordScope & DbReadOptions
  ) => Promise<ChatGenerationStateDTO | null>;

  findVariablesBySourceChatId: (
    params: ChatSourceScope & { chatId?: string } & DbReadOptions
  ) => Promise<ChatVariablesDTO | null>;

  findMetadataBySourceChatId: (
    params: ChatRecordScope & {
      teamId?: string;
      tmbId?: string;
      activeOnly?: boolean;
    } & DbReadOptions
  ) => Promise<ChatMetadataDTO | null>;

  findTitleStateBySourceChatId: (
    params: ChatRecordScope & DbReadOptions
  ) => Promise<ChatTitleStateDTO | null>;

  findLogPushBySourceChatId: (
    params: ChatRecordScope & DbReadOptions
  ) => Promise<ChatLogPushDTO | null>;

  existsByScope: (
    params: ChatRecordScope & {
      teamId?: string;
      tmbId?: string;
      activeOnly?: boolean;
    } & DbReadOptions
  ) => Promise<boolean>;

  listAccessRecordsBySource: (
    params: ChatSourceScope & {
      chatIds?: readonly string[];
    } & DbReadOptions
  ) => Promise<ChatAccessRecordDTO[]>;

  // ---- 历史会话管理 ----
  listHistoryPage: (
    params: {
      scope: ChatHistoryScope;
      startCreateTime?: Date;
      endCreateTime?: Date;
      startUpdateTime?: Date;
      endUpdateTime?: Date;
      offset?: number;
      limit?: number;
    } & DbReadOptions
  ) => Promise<{ list: ChatHistoryListItemDTO[]; total: number }>;

  listHistoryStatuses: (
    params: {
      scope: ChatHistoryScope;
      chatIds: readonly string[];
    } & DbReadOptions
  ) => Promise<ChatHistoryStatusItemDTO[]>;

  listActiveChatIdsByHistoryScope: (
    params: {
      scope: ChatHistoryScope;
    } & DbReadOptions
  ) => Promise<string[]>;

  softDeleteByHistoryScope: (
    params: {
      scope: ChatHistoryScope;
      chatId?: string;
      chatIds?: readonly string[];
      deleteTime?: Date;
    } & DbWriteOptions
  ) => Promise<number>;

  updateHistoryFields: (
    params: {
      scope: ChatHistoryScope;
      chatId: string;
      data: UpdateHistoryFieldsWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;

  // ---- 对话生命周期写入 ----
  createPublishSourceChat: (
    params: {
      data: CreatePublishSourceChatWriteInput;
    } & DbWriteOptions
  ) => Promise<void>;

  compareAndSetPublishSource: (
    params: {
      data: CompareAndSetPublishSourceWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /**
   * 原子推进会话生成代次（要求命中本轮预锚定的 `genRunId`、未终态且 `genEpoch` 严格递增）。
   * 注：普通 PR 仅实现 MongoDB，暂标为可选以保持既有 OceanBase 仓储可编译，待独立 OceanBase 适配 PR 补齐后收紧为必选。
   */
  claimGenerationEpoch?: (
    params: {
      data: ClaimChatGenerationEpochWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;

  finalizeRound: (
    params: {
      data: FinalizeChatRoundWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;

  updateInteractiveRound: (
    params: {
      data: UpdateInteractiveChatRoundWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;

  markRoundFailed: (
    params: ChatRecordScope & {
      updateTime?: Date;
      generationGuard?: ChatGenerationEpochGuard;
      /** 可选：观察者防假死超时封口指定 runId（不限代次，要求未终态收口并原子置 `genFinalized: true`）。 */
      fenceRunId?: string;
      /** 可选：合并写入 `metadata.<key>`（如崩溃/停机红线落盘 `terminationStatus` / `terminationReason`）。 */
      metadataPatch?: Record<string, unknown>;
    } & DbWriteOptions
  ) => Promise<boolean>;

  markAsRead: (
    params: ChatRecordScope & {
      scope?: ChatOwnerAccessScope;
      updateTime?: Date;
    } & DbWriteOptions
  ) => Promise<boolean>;

  updateGeneratedTitle: (
    params: ChatRecordScope & {
      title: string;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 在活跃事务内锁住目标父会话行，串行化同一会话的反馈读取、写入、聚合与标志同步。 */
  lockForFeedbackUpdate: (params: ChatRecordScope & { tx: DbSession }) => Promise<boolean>;

  /** 在活跃事务内条件触碰未标删的活跃父会话（单调推进 `updateTime >= 1ms` 触发真实写冲突），与父会话清理/换代原子互斥。 */
  touchActiveRoundForPersist?: (
    params: ChatRecordScope & {
      generationGuard?: ChatPersistRoundGuard;
      tx: DbSession;
    }
  ) => Promise<boolean>;

  syncFeedbackFlags: (
    params: ChatRecordScope & {
      flags: SyncFeedbackFlagsWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;

  reassignChatId: (
    params: ChatSourceScope & {
      fromChatId: string;
      toChatId: string;
    } & DbWriteOptions
  ) => Promise<number>;

  /** 只对需要跨事务的会话标删，保留原逻辑键直到子表和文件登记完成。 */
  markCleanupBatch: (
    params: ChatCleanupBatch & { chatIds: string[]; scope?: ChatOwnerAccessScope; tx: DbSession }
  ) => Promise<number>;
  listCleanupBatch: (
    params: ChatCleanupBatch & { tx?: DbSession }
  ) => Promise<ChatAccessRecordDTO[]>;
  iteratePendingCleanups: (staleAfterMs: number) => AsyncIterable<ChatCleanupBatch>;

  deleteBySource: (
    params: ChatSourceScope & {
      /** 指定时只删一页实际记录，调用方负责继续清理。 */
      limit?: number;
      chatIds?: readonly string[];
      scope?: ChatOwnerAccessScope;
    } & DbWriteOptions
  ) => Promise<number>;

  // ---- 应用日志分页、统计与流式导出 ----
  /**
   * 分页查询应用日志。使用 `filter.cursor` 游标续页时，须从首页起显式传入
   * `sort: { updateTime: -1, _id: -1 }`；携带 `filter.cursor` 但未显式指定该排序时抛 `RangeError`。
   */
  listAppLogsPage: (
    params: {
      filter: ChatAppLogFilter;
      sort?: ChatAppLogSort;
      skip?: number;
      limit?: number;
    } & DbReadOptions
  ) => Promise<ChatAppLogRowDTO[]>;

  countAppLogs: (
    params: {
      filter: ChatAppLogFilter;
    } & DbReadOptions
  ) => Promise<number>;

  /** 单次流式导出应用日志（不支持 `filter.cursor` 分段续取）。 */
  openAppLogExportStream: (
    params: {
      filter: ChatAppLogExportFilter;
      needVersionName: boolean;
      needVariables: boolean;
      limit?: number;
      batchSize?: number;
    } & DbReadOptions
  ) => ChatAppLogExportStream;

  // ---- Pro Workflow Builder 与过期清理 ----
  findWorkflowBuilderTaskSlot: (
    params: {
      sourceId: string;
      teamId: string;
      tmbId: string;
      chatId: string;
      taskHashKey?: string;
    } & DbReadOptions
  ) => Promise<ChatWorkflowBuilderTaskSlotDTO | null>;

  compareAndSetWorkflowBuilderTask: (
    params: {
      sourceId: string;
      teamId: string;
      tmbId: string;
      chatId: string;
      taskHashKey: string;
      task: Record<string, unknown>;
      expectedTask?: Record<string, unknown>;
    } & DbWriteOptions
  ) => Promise<boolean>;

  clearWorkflowBuilderCurrentTask: (
    params: {
      sourceId: string;
      teamId: string;
      tmbId: string;
      chatId: string;
      expectedTask: Record<string, unknown>;
    } & DbWriteOptions
  ) => Promise<boolean>;

  listTeamIdsUpdatedBefore: (
    params: {
      before: Date;
    } & DbReadOptions
  ) => Promise<string[]>;

  /** 在删除事务内确认候选仍过期，且关联表的逻辑键只有唯一物理归属。 */
  confirmExpiredForCleanup: (
    params: ChatSourceScope & {
      teamId: string;
      before: Date;
      candidates: readonly ChatExpiredCleanupItemDTO[];
      tx: DbSession;
    }
  ) => Promise<ChatExpiredCleanupItemDTO[]>;

  listExpiredForCleanup: (
    params: {
      teamId: string;
      before: Date;
      after?: Pick<ChatExpiredCleanupItemDTO, '_id' | 'updateTime'>;
      limit?: number;
    } & DbReadOptions
  ) => Promise<ChatExpiredCleanupItemDTO[]>;
};
