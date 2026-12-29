import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { optionalFallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatIdSchema, ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import { ChatHistoryItemResSchema } from '@fastgpt/global/core/chat/type';
import type {
  ChildrenResponseField,
  NodeResponseIncrementNumberField
} from '@fastgpt/global/core/chat/utils/mergeNode';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DatasetSearchModeReadSchema,
  DatasetSearchModeWriteSchema,
  SearchDataResponseQuoteScoreSchema
} from '@fastgpt/global/core/dataset/type';
import {
  AgentPlanNodeStatusReadSchema,
  AgentPlanNodeStatusWriteSchema,
  CompressTextAgentResponseSchema,
  DispatchHistoryPreviewItemWriteSchema,
  DispatchHistoryPreviewListReadSchema
} from '@fastgpt/global/core/workflow/runtime/type';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../types';

/** 单批写入与 `$in` 查询/删除分片上限（供 `WorkflowNodeResponseWriter` 按单分片边界隔离重试）。 */
export const CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE = 500;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Date) &&
  !(value instanceof RegExp);

/**
 * 清理 `.catch(undefined)` 降级产出的显式 `undefined` 自有键，保持读取结果的稀疏持久化形状，
 * 避免后续同节点增量合并时用 `undefined` 覆写前序记录的真实字段。
 */
const omitUndefinedEntries = <T extends Record<string, unknown>>(obj: T): T => {
  const result = { ...obj };
  for (const key of Object.keys(result)) {
    if (result[key] === undefined) {
      delete result[key];
    }
  }
  return result;
};

/**
 * 引用条目 `id` / `collectionId` 统一读规则（`preview` / `full` / `quoteAuth` 三模式共用）：
 * 优先经 `EntityIdSchema` 将合法 24 位 hex 字符串与历史 BSON `ObjectId` 归一化为小写字符串，
 * 同时保留非 24 位 hex 的历史/测试字符串兼容，其余非法对象/脏值静默降级为缺失。
 */
const ChatItemResponseQuoteEntityIdSchema = z
  .union([EntityIdSchema, z.string()])
  .optional()
  .catch(undefined);

const ChatItemResponseExternalQuoteMetadataSchema = z
  .custom<Record<string, unknown>>(isPlainObject)
  .pipe(
    z.object({
      remoteChunkId: z.string().trim().min(1).optional().catch(undefined)
    })
  )
  .transform((meta): Record<string, unknown> | undefined =>
    meta.remoteChunkId ? { remoteChunkId: meta.remoteChunkId } : undefined
  )
  .optional()
  .catch(undefined);

const chatItemResponsePreviewQuoteShape = {
  id: ChatItemResponseQuoteEntityIdSchema,
  collectionId: ChatItemResponseQuoteEntityIdSchema,
  collectionType: optionalFallbackEnum(DatasetCollectionTypeEnum),
  datasetId: z.string().optional().catch(undefined),
  sourceId: z.string().optional().catch(undefined),
  sourceName: z.string().optional().catch(undefined),
  sourceUrl: z.string().optional().catch(undefined),
  isExternalDataset: z.boolean().optional().catch(undefined),
  remoteDocumentId: z.string().optional().catch(undefined),
  canReadExternalSource: z.boolean().optional().catch(undefined),
  canReadExternalChunk: z.boolean().optional().catch(undefined),
  canDownloadExternalSource: z.boolean().optional().catch(undefined),
  externalDatasetPluginName: z
    .union([z.string(), z.record(z.string(), z.string())])
    .optional()
    .catch(undefined),
  chunkIndex: z.number().optional().catch(undefined),
  score: SearchDataResponseQuoteScoreSchema.optional().catch(undefined),
  metadata: z.record(z.string(), z.unknown()).optional().catch(undefined)
};

const ChatItemResponsePreviewQuoteItemSchema = z
  .custom<Record<string, unknown>>(isPlainObject)
  .pipe(z.object(chatItemResponsePreviewQuoteShape))
  .transform((item) => {
    const normalized = omitUndefinedEntries(item);
    // 第三方只读知识库在 preview 中不回传分块正文 q（改由按需透传读取），并将 metadata 裁剪为仅含定位字段 remoteChunkId；
    // 原生知识库剥离外部专属字段，保留音视频时间轴 metadata 供预览播放。
    if (normalized.isExternalDataset === true) {
      const sanitizedMeta = ChatItemResponseExternalQuoteMetadataSchema.parse(normalized.metadata);
      if (sanitizedMeta) {
        normalized.metadata = sanitizedMeta;
      } else {
        delete normalized.metadata;
      }
    } else {
      delete normalized.remoteDocumentId;
      delete normalized.canReadExternalSource;
      delete normalized.canReadExternalChunk;
      delete normalized.canDownloadExternalSource;
      delete normalized.externalDatasetPluginName;
    }
    return normalized;
  });
export type ChatItemResponsePreviewQuoteItem = z.infer<
  typeof ChatItemResponsePreviewQuoteItemSchema
>;

const ChatItemResponsePreviewQuoteListSchema = z
  .array(ChatItemResponsePreviewQuoteItemSchema.optional().catch(undefined))
  .transform((items) =>
    items.filter((item): item is ChatItemResponsePreviewQuoteItem => item !== undefined)
  )
  .optional()
  .catch(undefined);

const ChatItemResponseReadQuoteItemSchema = z
  .custom<Record<string, unknown>>(isPlainObject)
  .pipe(
    z.looseObject({
      ...chatItemResponsePreviewQuoteShape,
      q: z.string().optional().catch(undefined),
      metadata: z.record(z.string(), z.unknown()).optional().catch(undefined),
      externalTargetFingerprint: z.string().optional().catch(undefined),
      retrievalRank: z.number().optional().catch(undefined)
    })
  )
  .transform(omitUndefinedEntries);
export type ChatItemResponseReadQuoteItem = z.infer<typeof ChatItemResponseReadQuoteItemSchema>;

export const ChatItemResponseReadQuoteListSchema = z
  .array(ChatItemResponseReadQuoteItemSchema.optional().catch(undefined))
  .transform((items) =>
    items.filter((item): item is ChatItemResponseReadQuoteItem => item !== undefined)
  )
  .optional()
  .catch(undefined);

const chatItemResponseIncrementNumberShape = {
  runningTime: ChatHistoryItemResSchema.shape.runningTime.catch(undefined),
  totalPoints: ChatHistoryItemResSchema.shape.totalPoints.catch(undefined),
  childResponseCount: ChatHistoryItemResSchema.shape.childResponseCount.catch(undefined),
  tokens: ChatHistoryItemResSchema.shape.tokens.catch(undefined),
  inputTokens: ChatHistoryItemResSchema.shape.inputTokens.catch(undefined),
  outputTokens: ChatHistoryItemResSchema.shape.outputTokens.catch(undefined),
  cacheReadTokens: ChatHistoryItemResSchema.shape.cacheReadTokens.catch(undefined),
  cacheCreationTokens: ChatHistoryItemResSchema.shape.cacheCreationTokens.catch(undefined),
  toolCallInputTokens: ChatHistoryItemResSchema.shape.toolCallInputTokens.catch(undefined),
  toolCallOutputTokens: ChatHistoryItemResSchema.shape.toolCallOutputTokens.catch(undefined),
  embeddingTokens: ChatHistoryItemResSchema.shape.embeddingTokens.catch(undefined),
  reRankInputTokens: ChatHistoryItemResSchema.shape.reRankInputTokens.catch(undefined),
  extensionTokens: ChatHistoryItemResSchema.shape.extensionTokens.catch(undefined)
} satisfies Record<NodeResponseIncrementNumberField, z.ZodType<number | undefined>>;

const ChatItemResponseReadLlmRequestIdsSchema = z
  .array(z.unknown())
  .transform((items) => items.filter((item): item is string => typeof item === 'string'))
  .optional()
  .catch(undefined);

const ChatItemResponseReadCompressTextAgentSchema = z
  .custom<Record<string, unknown>>(isPlainObject)
  .pipe(
    CompressTextAgentResponseSchema.extend({
      cacheReadTokens: CompressTextAgentResponseSchema.shape.cacheReadTokens.catch(undefined),
      cacheCreationTokens:
        CompressTextAgentResponseSchema.shape.cacheCreationTokens.catch(undefined)
    })
  )
  .transform(omitUndefinedEntries)
  .optional()
  .catch(undefined);

const ChatItemResponseRunIdWriteSchema = z.string().min(1).optional();
const ChatItemResponseRunEpochWriteSchema = z.number().int().min(1).optional();

const chatItemResponsePreviewDataShape = {
  id: ChatHistoryItemResSchema.shape.id.optional().catch(undefined),
  parentId: ChatHistoryItemResSchema.shape.parentId.catch(undefined),
  moduleType: ChatHistoryItemResSchema.shape.moduleType.optional().catch(undefined),
  moduleName: ChatHistoryItemResSchema.shape.moduleName.optional().catch(undefined),
  runId: ChatItemResponseRunIdWriteSchema.catch(undefined),
  runEpoch: ChatItemResponseRunEpochWriteSchema.catch(undefined),
  quoteList: ChatItemResponsePreviewQuoteListSchema,
  toolId: ChatHistoryItemResSchema.shape.toolId.catch(undefined),
  toolRes: ChatHistoryItemResSchema.shape.toolRes,
  errorText: ChatHistoryItemResSchema.shape.errorText.catch(undefined),
  errorCaptured: ChatHistoryItemResSchema.shape.errorCaptured.catch(undefined),
  isToolCall: ChatHistoryItemResSchema.shape.isToolCall.catch(undefined)
};

/**
 * 聊天列表预览投影窄载荷 Schema（与 `mode: 'preview'` 投影严格对齐）：
 * 仅保留标签与错误摘要所需字段（不包含 `nodeId`、`historyPreview`、`error` 等大字段），
 * 并兼容历史数值评分形态。
 */
export const ChatItemResponsePreviewDataSchema = z
  .custom<Record<string, unknown>>(isPlainObject, {
    message: 'Expected ChatItemResponse preview data to be a plain object'
  })
  .pipe(z.object(chatItemResponsePreviewDataShape))
  .transform(omitUndefinedEntries);
export type ChatItemResponsePreviewData = z.infer<typeof ChatItemResponsePreviewDataSchema>;

const ChatItemResponseReadDataBaseObjectSchema = z.looseObject({
  ...chatItemResponsePreviewDataShape,
  quoteList: ChatItemResponseReadQuoteListSchema,
  retrievalResults: ChatItemResponseReadQuoteListSchema,
  nodeId: ChatHistoryItemResSchema.shape.nodeId.optional().catch(undefined),
  ...chatItemResponseIncrementNumberShape,
  llmRequestIds: ChatItemResponseReadLlmRequestIdsSchema,
  compressTextAgent: ChatItemResponseReadCompressTextAgentSchema,
  agentPlanStatus: AgentPlanNodeStatusReadSchema,
  historyPreview: DispatchHistoryPreviewListReadSchema,
  searchMode: optionalNullToUndefined(DatasetSearchModeReadSchema),
  childTotalPoints: z.number().optional().catch(undefined)
});

export type ChatItemResponseReadData = z.infer<typeof ChatItemResponseReadDataBaseObjectSchema> & {
  [K in ChildrenResponseField]?: ChatItemResponseReadData[];
};

const ChatItemResponseReadChildrenSchema: z.ZodType<ChatItemResponseReadData[] | undefined> = z
  .array(
    z
      .lazy(() => ChatItemResponseReadDataSchema)
      .optional()
      .catch(undefined)
  )
  .transform((items) =>
    items.filter((item): item is ChatItemResponseReadData => item !== undefined)
  )
  .optional()
  .catch(undefined);

const chatItemResponseReadChildrenShape = {
  childrenResponses: ChatItemResponseReadChildrenSchema,
  pluginDetail: ChatItemResponseReadChildrenSchema,
  toolDetail: ChatItemResponseReadChildrenSchema,
  loopDetail: ChatItemResponseReadChildrenSchema,
  parallelDetail: ChatItemResponseReadChildrenSchema,
  loopRunDetail: ChatItemResponseReadChildrenSchema
} satisfies Record<ChildrenResponseField, z.ZodType<ChatItemResponseReadData[] | undefined>>;

/**
 * 节点响应完整读取载荷 Schema（稀疏持久化形状，读宽写严）：
 * - 历史存量记录与增量追加行可能缺省 `nodeId`/`moduleType`/`moduleName` 或携带扩展字段（如 `childTotalPoints`、
 *   数值型 `quoteList.score`）；此处保持稀疏形状不补展示默认值，由业务合并完成后的展示出口统一兜底；
 * - 参与增量合并的累计数值、`llmRequestIds`、`compressTextAgent` 与全部子节点列表统一在此读取边界校验；
 * - 单字段历史异类/`null` 值降级为 `undefined` 并剔除显式 `undefined` 键，防止合并时覆盖前序真实字段。
 */
const ChatItemResponseReadDataSchema: z.ZodType<ChatItemResponseReadData> = z.lazy(() =>
  z
    .custom<Record<string, unknown>>(isPlainObject, {
      message: 'Expected ChatItemResponse data to be a plain object'
    })
    .pipe(ChatItemResponseReadDataBaseObjectSchema.extend(chatItemResponseReadChildrenShape))
    .transform(omitUndefinedEntries)
);

const ChatItemResponseWriteDataBaseSchema = ChatHistoryItemResSchema.pick({
  nodeId: true,
  id: true,
  moduleType: true,
  moduleName: true
})
  .extend({
    id: ChatHistoryItemResSchema.shape.id.min(1),
    runId: ChatItemResponseRunIdWriteSchema,
    runEpoch: ChatItemResponseRunEpochWriteSchema,
    agentPlanStatus: AgentPlanNodeStatusWriteSchema.optional(),
    historyPreview: z.array(DispatchHistoryPreviewItemWriteSchema).optional(),
    searchMode: DatasetSearchModeWriteSchema.optional()
  })
  .loose();

export type ChatItemResponseWriteData = z.infer<typeof ChatItemResponseWriteDataBaseSchema> & {
  [K in ChildrenResponseField]?: ChatItemResponseWriteData[];
};

const ChatItemResponseWriteChildrenSchema: z.ZodType<
  ChatItemResponseWriteData[] | undefined,
  ChatItemResponseWriteData[] | undefined
> = z.array(z.lazy(() => ChatItemResponseWriteDataSchema)).optional();

const chatItemResponseWriteChildrenShape = {
  childrenResponses: ChatItemResponseWriteChildrenSchema,
  pluginDetail: ChatItemResponseWriteChildrenSchema,
  toolDetail: ChatItemResponseWriteChildrenSchema,
  loopDetail: ChatItemResponseWriteChildrenSchema,
  parallelDetail: ChatItemResponseWriteChildrenSchema,
  loopRunDetail: ChatItemResponseWriteChildrenSchema
} satisfies Record<
  ChildrenResponseField,
  z.ZodType<ChatItemResponseWriteData[] | undefined, ChatItemResponseWriteData[] | undefined>
>;

/**
 * 节点响应写入载荷 Schema（严格校验必填节点契约、已知枚举字段与递归嵌套子响应）：
 * - 复用 `ChatHistoryItemResSchema` 校验必填节点标识与展示字段（`id` 非空，防详情拼树因缺 `id` 静默跳过）；
 * - 对顶层与全部已知子响应数组递归收紧 `moduleType`、`agentPlanStatus`、`historyPreview[].obj`、`searchMode` 为 WriteSchema，防止读侧降级契约渗入写入；
 * - 通过 `.loose()` 无损保留 `DispatchNodeResponseSchema` 可选字段与自定义扩展字段。
 */
export const ChatItemResponseWriteDataSchema: z.ZodType<
  ChatItemResponseWriteData,
  ChatItemResponseWriteData
> = z.lazy(() =>
  ChatItemResponseWriteDataBaseSchema.extend(chatItemResponseWriteChildrenShape).loose()
);

/**
 * ChatItemResponse 读路径归一化基准 Schema（读宽写严）：
 * - 历史 App 记录可能缺失 `sourceType` 或显式存为 `null`，读出口统一归约为 `ChatSourceTypeEnum.app`，
 *   按来源查询、统计、重绑和清理仅认显式 App 或字段缺失，保持与主表和消息表一致；
 * - 历史记录或预览投影中缺失/`null` 的 `data` 归约为 `undefined`，保留与原读取一致语义；
 * - `time` 兼容缺失/`null` 并复用 `PersistedDateSchema` 拒绝字符串等非 Date 脏值；
 * - 领域契约统一使用语义化 `sourceId`（MongoDB 物理集合原位保留历史列名 `appId`）。
 */
const ChatItemResponseBaseReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  sourceType: nullishToDefault(ChatSourceTypeSchema, ChatSourceTypeEnum.app),
  sourceId: EntityIdSchema,
  chatId: z.string(),
  chatItemDataId: z.string(),
  data: optionalNullToUndefined(ChatItemResponseReadDataSchema),
  // undefined/null 视为非外置（省略键）；显式空白串或非字符串保留为损坏字符串哨兵，供读侧 hydrate* 统一 fail-closed 503。
  offloadKey: z.preprocess(
    (v) => (v === undefined || v === null ? undefined : typeof v === 'string' ? v : ''),
    z.string().optional()
  ),
  time: optionalNullToUndefined(PersistedDateSchema)
});

export const ChatItemResponseReadSchema = ChatItemResponseBaseReadSchema.transform(
  ({ data, offloadKey, time, ...rest }) => ({
    ...rest,
    ...(data !== undefined ? { data } : {}),
    ...(offloadKey !== undefined ? { offloadKey } : {}),
    ...(time !== undefined ? { time } : {})
  })
);
export type ChatItemResponseDTO = z.infer<typeof ChatItemResponseReadSchema>;

/** 节点响应完整读取窄视图（`mode: 'full'` 仅消费 `_id`/`chatItemDataId`/`data`/`offloadKey`，隔离无关历史脏字段）。 */
export const ChatItemResponseItemReadSchema = ChatItemResponseBaseReadSchema.pick({
  _id: true,
  chatItemDataId: true,
  data: true,
  offloadKey: true
}).transform(({ data, offloadKey, ...rest }) => ({
  ...rest,
  ...(data !== undefined ? { data } : {}),
  ...(offloadKey !== undefined ? { offloadKey } : {})
}));
export type ChatItemResponseItemDTO = z.infer<typeof ChatItemResponseItemReadSchema>;

const ChatItemResponseQuoteAuthQuoteItemSchema = z
  .custom<Record<string, unknown>>(isPlainObject)
  .pipe(
    z.object({
      id: ChatItemResponseQuoteEntityIdSchema,
      collectionId: ChatItemResponseQuoteEntityIdSchema,
      datasetId: z.string().optional().catch(undefined),
      isExternalDataset: z.boolean().optional().catch(undefined),
      remoteDocumentId: z.string().optional().catch(undefined),
      canReadExternalChunk: z.boolean().optional().catch(undefined),
      canDownloadExternalSource: z.boolean().optional().catch(undefined),
      externalTargetFingerprint: z.string().optional().catch(undefined),
      chunkIndex: z.number().optional().catch(undefined),
      sourceName: z.string().optional().catch(undefined),
      metadata: ChatItemResponseExternalQuoteMetadataSchema
    })
  )
  .transform((item) => {
    const normalized = omitUndefinedEntries(item);
    // 原生知识库引文鉴权仅需 id/collectionId；第三方外部知识库额外保留目标绑定校验与原文/分块定位最小字段。
    if (normalized.isExternalDataset !== true) {
      delete normalized.datasetId;
      delete normalized.isExternalDataset;
      delete normalized.remoteDocumentId;
      delete normalized.canReadExternalChunk;
      delete normalized.canDownloadExternalSource;
      delete normalized.externalTargetFingerprint;
      delete normalized.chunkIndex;
      delete normalized.sourceName;
      delete normalized.metadata;
    }
    return normalized;
  });
export type ChatItemResponseQuoteAuthQuoteItem = z.infer<
  typeof ChatItemResponseQuoteAuthQuoteItemSchema
>;

const ChatItemResponseQuoteAuthQuoteListSchema = z
  .array(ChatItemResponseQuoteAuthQuoteItemSchema.optional().catch(undefined))
  .transform((items) =>
    items.filter((item): item is ChatItemResponseQuoteAuthQuoteItem => item !== undefined)
  )
  .optional()
  .catch(undefined);

const ChatItemResponseQuoteAuthDataBaseObjectSchema = z.object({
  id: ChatHistoryItemResSchema.shape.id.optional().catch(undefined),
  parentId: ChatHistoryItemResSchema.shape.parentId.catch(undefined),
  moduleType: ChatHistoryItemResSchema.shape.moduleType.optional().catch(undefined),
  runId: ChatItemResponseRunIdWriteSchema.catch(undefined),
  runEpoch: ChatItemResponseRunEpochWriteSchema.catch(undefined),
  quoteList: ChatItemResponseQuoteAuthQuoteListSchema
});

export type ChatItemResponseQuoteAuthData = z.infer<
  typeof ChatItemResponseQuoteAuthDataBaseObjectSchema
> & {
  [K in ChildrenResponseField]?: ChatItemResponseQuoteAuthData[];
};

const ChatItemResponseQuoteAuthChildrenSchema: z.ZodType<
  ChatItemResponseQuoteAuthData[] | undefined
> = z
  .array(
    z
      .lazy(() => ChatItemResponseQuoteAuthDataSchema)
      .optional()
      .catch(undefined)
  )
  .transform((items) =>
    items.filter((item): item is ChatItemResponseQuoteAuthData => item !== undefined)
  )
  .optional()
  .catch(undefined);

const chatItemResponseQuoteAuthChildrenShape = {
  childrenResponses: ChatItemResponseQuoteAuthChildrenSchema,
  pluginDetail: ChatItemResponseQuoteAuthChildrenSchema,
  toolDetail: ChatItemResponseQuoteAuthChildrenSchema,
  loopDetail: ChatItemResponseQuoteAuthChildrenSchema,
  parallelDetail: ChatItemResponseQuoteAuthChildrenSchema,
  loopRunDetail: ChatItemResponseQuoteAuthChildrenSchema
} satisfies Record<ChildrenResponseField, z.ZodType<ChatItemResponseQuoteAuthData[] | undefined>>;

/**
 * 引文鉴权专用窄载荷 Schema（与 `mode: 'quoteAuth'` 投影严格对齐）：
 * 仅保留节点身份、父子挂树键、节点类型、`quoteList(id/collectionId)` 及递归子响应列表，
 * 刻意剔除 `historyPreview`、`toolRes`、`retrievalResults`、`error` 等大字段与未引用召回结果。
 */
const ChatItemResponseQuoteAuthDataSchema: z.ZodType<ChatItemResponseQuoteAuthData> = z.lazy(() =>
  z
    .custom<Record<string, unknown>>(isPlainObject, {
      message: 'Expected ChatItemResponse quoteAuth data to be a plain object'
    })
    .pipe(
      ChatItemResponseQuoteAuthDataBaseObjectSchema.extend(chatItemResponseQuoteAuthChildrenShape)
    )
    .transform(omitUndefinedEntries)
);

/** 节点响应列表预览窄视图（`mode: 'preview'` 按预览投影收敛 `data` 形状）。 */
export const ChatItemResponsePreviewItemReadSchema = ChatItemResponseBaseReadSchema.pick({
  _id: true,
  chatItemDataId: true
})
  .extend({
    data: optionalNullToUndefined(ChatItemResponsePreviewDataSchema)
  })
  .transform(({ data, ...rest }) => ({
    ...rest,
    ...(data !== undefined ? { data } : {})
  }));
export type ChatItemResponsePreviewItemDTO = z.infer<typeof ChatItemResponsePreviewItemReadSchema>;

/** 节点响应引文鉴权窄视图（`mode: 'quoteAuth'` 仅保留引文范围推导所需最小树结构）。 */
export const ChatItemResponseQuoteAuthItemReadSchema = ChatItemResponseBaseReadSchema.pick({
  _id: true,
  chatItemDataId: true
})
  .extend({
    data: optionalNullToUndefined(ChatItemResponseQuoteAuthDataSchema)
  })
  .transform(({ data, ...rest }) => ({
    ...rest,
    ...(data !== undefined ? { data } : {})
  }));
export type ChatItemResponseQuoteAuthItemDTO = z.infer<
  typeof ChatItemResponseQuoteAuthItemReadSchema
>;

export const ChatItemResponseReadModeSchema = strictEnum(
  ['full', 'preview', 'quoteAuth'] as const,
  {
    reason: '节点响应读取模式决定投影字段与载荷裁剪策略，不可静默降级'
  }
);
export type ChatItemResponseReadMode = z.infer<typeof ChatItemResponseReadModeSchema>;

/** 节点响应严格写契约（新写入必须显式携带 `sourceType`、合法 24-hex `teamId`/`sourceId`、非空 `chatId`/`chatItemDataId` 及必填节点标识）。 */
export const CreateChatItemResponseWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  sourceType: ChatSourceTypeSchema,
  sourceId: EntityIdStringSchema,
  chatId: ChatIdSchema.min(1),
  chatItemDataId: z.string().min(1),
  data: ChatItemResponseWriteDataSchema,
  offloadKey: z
    .string()
    .min(1)
    .refine((v) => v.trim().length > 0)
    .optional(),
  time: PersistedDateSchema.optional()
});
export type CreateChatItemResponseWriteInput = z.input<typeof CreateChatItemResponseWriteSchema>;

export type ChatItemResponseSourceScope = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
};

/**
 * 按会话汇总节点总积分的聚合行校验 Schema（Signal 4）：
 * - Phase 1A MongoDB 物理集合保持零字段漂移，直接聚合嵌套 `data.totalPoints`（兼容历史记录并过滤非有限数值）；
 * - Phase 1B OceanBase 建表提取 `total_points DOUBLE` 列，通过数据库侧 `SUM(total_points)` 实现等价聚合。
 */
export const ChatItemResponsePointsAggregateRowSchema = z.object({
  chatId: z.string(),
  totalPoints: nullishToDefault(z.number().finite(), 0)
});

export type ChatItemResponseRepository = {
  /**
   * 有序追加写入节点响应行（只追加不更新/覆盖既有记录）。
   * - `ignoreDuplicateIds: true` 仅允许用于非事务重试/退化重放路径（配合调用方预分配的单调 `_id`），
   *   忽略已提交前缀行的主键 `_id` 重复冲突，防止部分落库后重放导致积分/耗时重复累加；
   * - 活跃事务内传入 `ignoreDuplicateIds: true` 将 fail-fast 抛 `RangeError`。
   */
  createMany: (
    params: {
      items: readonly CreateChatItemResponseWriteInput[];
      ignoreDuplicateIds?: boolean;
    } & DbWriteOptions
  ) => Promise<number>;

  /**
   * 按 `(sourceType, sourceId, chatId, chatItemDataIds)` 查询节点响应行并按 `_id` 升序返回。
   * - `mode: 'full'`（默认）返回稀疏完整 `data` 载荷（用于详情拼树）；
   * - `mode: 'preview'` 仅投影并返回列表预览窄载荷（避免拉取 `historyPreview`、`error`、`toolRes.result` 等大字段）；
   * - `mode: 'quoteAuth'` 仅投影并返回引文鉴权最小树结构（`id/parentId/moduleType/quoteList` 及嵌套子节点）。
   */
  listByChatItemDataIds: {
    (
      params: ChatItemResponseSourceScope & {
        chatId: string;
        chatItemDataIds: readonly string[];
        mode: 'preview';
      } & DbReadOptions
    ): Promise<ChatItemResponsePreviewItemDTO[]>;
    (
      params: ChatItemResponseSourceScope & {
        chatId: string;
        chatItemDataIds: readonly string[];
        mode: 'quoteAuth';
      } & DbReadOptions
    ): Promise<ChatItemResponseQuoteAuthItemDTO[]>;
    (
      params: ChatItemResponseSourceScope & {
        chatId: string;
        chatItemDataIds: readonly string[];
        mode?: 'full';
      } & DbReadOptions
    ): Promise<ChatItemResponseItemDTO[]>;
    (
      params: ChatItemResponseSourceScope & {
        chatId: string;
        chatItemDataIds: readonly string[];
        mode?: ChatItemResponseReadMode;
      } & DbReadOptions
    ): Promise<
      | ChatItemResponseItemDTO[]
      | ChatItemResponsePreviewItemDTO[]
      | ChatItemResponseQuoteAuthItemDTO[]
    >;
  };

  /**
   * 按 `(sourceType, sourceId, chatIds)` 批量汇总各会话的节点总积分（Signal 4）。
   */
  sumPointsByChatIds: (
    params: ChatItemResponseSourceScope & {
      chatIds: readonly string[];
    } & DbReadOptions
  ) => Promise<Map<string, number>>;

  /**
   * 按来源清理节点响应行：
   * - 省略 `chatIds` 时执行整源删除；
   * - 显式传入 `chatIds` 时仅删除目标会话记录；`chatIds: []` 严格 no-op 返回 `0`，绝不退化为整源删除。
   */
  deleteBySource: (
    params: ChatItemResponseSourceScope & {
      /** 指定时只删一页实际记录，调用方负责继续清理。 */
      limit?: number;
      chatIds?: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;

  /** 可选单行写入体积预判（仅 Mongo 等存在单文档字节上限的引擎实现，超限时返回 `true`）。 */
  exceedsWriteRowSizeLimit?: (item: CreateChatItemResponseWriteInput) => boolean;

  /**
   * 强事务分页删前轻量投影（仅选 `_id` 与 `offloadKey`，不读 `data`）并同事务删除：
   * 必须在活跃事务 `tx` 内调用；`chatIds: []` 严格 no-op；单批 `limit` 上限 2,000。
   */
  deleteBySourceWithOffloadKeys?: (
    params: ChatItemResponseSourceScope & {
      limit: number;
      chatIds?: readonly string[];
      tx: DbSession;
    }
  ) => Promise<{ deletedCount: number; keys: string[] }>;

  /** 在外链 `resetChat` 事务内将历史节点响应记录原子改绑至新的 `chatId`。 */
  rebindChatId: (
    params: ChatItemResponseSourceScope & {
      oldChatId: string;
      newChatId: string;
    } & DbWriteOptions
  ) => Promise<number>;
};
