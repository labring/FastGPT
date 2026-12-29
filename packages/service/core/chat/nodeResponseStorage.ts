import { injectRepo } from '@fastgpt/dal/db/container';
import {
  isDbDocumentTooLargeError,
  isDbTransactionOutcomeUnknownError
} from '@fastgpt/dal/db/errors';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE,
  ChatItemResponseReadQuoteListSchema,
  ChatItemResponseWriteDataSchema,
  type ChatItemResponsePreviewData,
  type ChatItemResponsePreviewQuoteItem,
  type ChatItemResponseQuoteAuthData,
  type ChatItemResponseQuoteAuthQuoteItem,
  type ChatItemResponseReadData,
  type ChatItemResponseReadQuoteItem,
  type ChatItemResponseRepository,
  type CreateChatItemResponseWriteInput
} from '@fastgpt/dal/db/repos/chatItemResponse/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { isSkipSaveChatId } from '@fastgpt/global/core/chat/constants';
import {
  ChatHistoryItemResSchema,
  type ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  DatasetSearchModeReadSchema,
  type InternalSearchDataResponseItemType,
  type InternalSearchDataResponseQuoteItemType,
  type SearchDataResponseQuoteListItemType
} from '@fastgpt/global/core/dataset/type';
import { parseDatasetDataMediaMeta } from '@fastgpt/global/core/dataset/utils';
import {
  AgentPlanNodeStatusReadSchema,
  DispatchHistoryPreviewListReadSchema
} from '@fastgpt/global/core/workflow/runtime/type';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import {
  childrenResponseFields,
  getChildrenResponses,
  mergeNodeResponseDataByIdAndParent,
  selectEffectiveNodeResponseRows,
  stripNodeResponseChildTotalPoints,
  type MergedSparseNodeResponseItem
} from '@fastgpt/global/core/chat/utils/mergeNode';
import {
  ApiHttpError,
  CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE,
  isChatResponseStorageUnavailableError
} from '../../common/http/apiError';
import { getLogger, LogCategories } from '../../common/logger';
import { getS3ChatResponseOffloadSource } from '../../common/s3/sources/chatResponseOffload';
import {
  hydrateNodeResponseRows,
  offloadNodeResponseItems,
  shrinkOffloadedSkeleton
} from './offload';
import { buildChatSourceWriteFields, type ChatSourceParams } from './source';

const logger = getLogger(LogCategories.MODULE.CHAT.HISTORY);
// 常规写入失败后最多重试 3 次；仍失败再进入瘦身 fallback，避免异常详情阻断主流程。
const NODE_RESPONSE_WRITE_RETRY_TIMES = 3;

/** 权威节点响应（如 pluginOutput）无法持久化时的不可恢复 503 异常，严禁被外层工作流吞错降级。 */
export class WorkflowPersistenceFatalError extends ApiHttpError {
  constructor(message = CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE) {
    super(503, message);
    this.name = 'WorkflowPersistenceFatalError';
  }
}

export const isUnrecoverableWorkflowPersistenceError = (error: unknown): boolean =>
  error instanceof WorkflowPersistenceFatalError ||
  (typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'WorkflowPersistenceFatalError') ||
  isChatResponseStorageUnavailableError(error) ||
  isDbTransactionOutcomeUnknownError(error);

type ChatItemResponseBase = {
  teamId: string;
  chatId: string;
  chatItemDataId: string;
} & ChatSourceParams;

type ChatItemResponseRowLike = {
  data?: ChatItemResponseReadData | ChatItemResponseQuoteAuthData | ChatHistoryItemResType;
};

type CreateRowsParams = ChatItemResponseBase & {
  nodeResponses?: ChatHistoryItemResType[];
};

type ChatItemResponseStorageBase = {
  teamId: string;
  chatId: string;
  chatItemDataId: string;
} & ReturnType<typeof buildChatSourceWriteFields>;

export type ChatItemResponseStorageRow = ChatItemResponseStorageBase & {
  /**
   * 完整 nodeResponse 数据。身份字段也放在 data 内：
   * - data.id: 本次节点响应实例 ID。
   * - data.parentId: 父响应实例 ID，用于详情读取时重新拼 childrenResponses。
   */
  data: ChatHistoryItemResType;
};

type ChatItemResponseStorageRowWithId = ChatItemResponseStorageRow & {
  _id: string;
};

type PreparedChatItemResponseWriteInput = CreateChatItemResponseWriteInput & {
  _id: string;
};

/**
 * writer 只依赖仓储的 `createMany`，单测可直接注入轻量桩，无需耦合底层数据库驱动。
 */
export type ChatItemResponseWriterRepo = Pick<
  ChatItemResponseRepository,
  'createMany' | 'deleteBySourceWithOffloadKeys' | 'exceedsWriteRowSizeLimit'
>;

// 新运行链路里 response.id 必有；getNanoid 只是兜底测试或异常输入，确保 DB row 可唯一定位。
const getResponseId = (response: ChatHistoryItemResType) => response.id || getNanoid();

const getParentId = (response: ChatHistoryItemResType) => response.parentId;

const extractExternalRemoteChunkMeta = (
  metadata: unknown
): { remoteChunkId: string } | undefined => {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return undefined;
  }
  const rawRemoteChunkId = (metadata as Record<string, unknown>).remoteChunkId;
  if (typeof rawRemoteChunkId === 'string' && rawRemoteChunkId.trim()) {
    return { remoteChunkId: rawRemoteChunkId.trim() };
  }
  return undefined;
};

const slimQuoteItem = (
  quote:
    | SearchDataResponseQuoteListItemType
    | InternalSearchDataResponseItemType
    | InternalSearchDataResponseQuoteItemType,
  { preserveExternalLocator = true }: { preserveExternalLocator?: boolean } = {}
): InternalSearchDataResponseQuoteItemType => {
  const internalFingerprint =
    'externalTargetFingerprint' in quote && typeof quote.externalTargetFingerprint === 'string'
      ? quote.externalTargetFingerprint
      : undefined;
  const mediaMeta = !quote.isExternalDataset
    ? parseDatasetDataMediaMeta(quote.metadata)
    : undefined;
  const externalMeta =
    quote.isExternalDataset && preserveExternalLocator
      ? extractExternalRemoteChunkMeta(quote.metadata)
      : undefined;
  return {
    id: quote.id,
    chunkIndex: quote.chunkIndex,
    datasetId: quote.datasetId,
    collectionId: quote.collectionId,
    ...(quote.collectionType ? { collectionType: quote.collectionType } : {}),
    sourceId: quote.sourceId,
    sourceName: quote.sourceName,
    score: quote.score,
    ...(mediaMeta ? { metadata: mediaMeta } : {}),
    // 召回排名是调用方对比召回/重排的必备字段，必须随快照一起落库。
    ...(quote.retrievalRank !== undefined ? { retrievalRank: quote.retrievalRank } : {}),
    // 第三方只读知识库不落库分块正文 `q`（避免存储膨胀与脏数据），仅 quoteList 保留远端定位元数据、
    // 能力声明与目标绑定指纹供按需透传读取；retrievalResults 重排候选集始终剥离定位元数据。
    ...(quote.isExternalDataset
      ? {
          isExternalDataset: true,
          ...(preserveExternalLocator
            ? {
                ...(quote.sourceUrl ? { sourceUrl: quote.sourceUrl } : {}),
                ...(quote.remoteDocumentId ? { remoteDocumentId: quote.remoteDocumentId } : {}),
                ...(quote.canReadExternalSource ? { canReadExternalSource: true } : {}),
                ...(quote.canReadExternalChunk ? { canReadExternalChunk: true } : {}),
                ...(quote.canDownloadExternalSource ? { canDownloadExternalSource: true } : {}),
                ...(quote.externalDatasetPluginName
                  ? { externalDatasetPluginName: quote.externalDatasetPluginName }
                  : {}),
                ...(internalFingerprint ? { externalTargetFingerprint: internalFingerprint } : {}),
                ...(externalMeta ? { metadata: externalMeta } : {})
              }
            : {})
        }
      : {})
  };
};

/**
 * 数据集搜索节点可能携带完整 quote q/a 文本，体积很大且详情展示只需要来源元信息。
 * 入库前瘦身 quoteList 与 retrievalResults，可以降低单条 row 过大导致 Mongo 写失败的概率。
 */
const slimQuoteListForStorage = (response: ChatHistoryItemResType): ChatHistoryItemResType => {
  if (response.moduleType !== FlowNodeTypeEnum.datasetSearchNode) {
    return response;
  }

  const { quoteList, retrievalResults } = response;
  if (!quoteList && !retrievalResults) {
    return response;
  }

  return {
    ...response,
    ...(quoteList
      ? {
          quoteList: quoteList.map((item) => slimQuoteItem(item, { preserveExternalLocator: true }))
        }
      : {}),
    ...(retrievalResults
      ? {
          retrievalResults: retrievalResults.map((item) =>
            slimQuoteItem(item, { preserveExternalLocator: false })
          )
        }
      : {})
  };
};

const keepString = (
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string
) => {
  const value = source[key];
  if (typeof value === 'string' && value) {
    target[key] = value;
  }
};

const keepNumber = (
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string
) => {
  const value = source[key];
  if (typeof value === 'number' && Number.isFinite(value)) {
    target[key] = value;
  }
};

const hasAuthoritativePluginOutputInNode = (node: ChatHistoryItemResType): boolean => {
  if (node.pluginOutput !== undefined) return true;
  return childrenResponseFields.some((field) => {
    const list = node[field];
    return Array.isArray(list) && list.some(hasAuthoritativePluginOutputInNode);
  });
};

/**
 * 构造失败 fallback row。
 *
 * 如果完整 response 因字段异常、对象过大、不可序列化等原因连续写入失败，最后会只保留
 * 展示连续性所需的关键字段（以及顶层或嵌套子节点中的权威 `pluginOutput`）。
 */
const slimNodeResponseData = (response: ChatHistoryItemResType): ChatHistoryItemResType => {
  const source = response as Record<string, unknown>;
  const data: Record<string, unknown> = {
    nodeId: response.nodeId,
    id: response.id,
    moduleType: response.moduleType,
    moduleName: response.moduleName
  };

  ['parentId', 'moduleLogo', 'model', 'embeddingModel', 'rerankModel', 'runId'].forEach((key) =>
    keepString(data, source, key)
  );

  const numberKeys = [
    'runEpoch',
    'runningTime',
    'tokens',
    'inputTokens',
    'outputTokens',
    'cacheReadTokens',
    'cacheCreationTokens',
    'contextTotalLen',
    'totalPoints',
    'childResponseCount',
    'embeddingTokens',
    'reRankInputTokens',
    'toolCallInputTokens',
    'toolCallOutputTokens'
  ];
  numberKeys.forEach((key) => keepNumber(data, source, key));
  if (response.pluginOutput !== undefined) {
    data.pluginOutput = response.pluginOutput;
  }
  for (const field of childrenResponseFields) {
    const list = response[field];
    if (Array.isArray(list) && list.some(hasAuthoritativePluginOutputInNode)) {
      data[field] = list.map(slimNodeResponseData);
    }
  }

  return data as ChatHistoryItemResType;
};

/**
 * 将 child 响应整理成一棵可递归统计的树。
 *
 * 新数据可能已经是 flat rows 形态，通过 `id/parentId` 表达父子关系；旧数据或测试数据
 * 也可能还带着嵌套 childrenResponses，甚至没有 id。这里会尽量按 parentId 重新挂树，
 * 同时保留没有 id 的节点作为 root，保证后续 child usage 统计不丢历史/异常输入。
 */
const normalizeChildResponseTree = (children: ChatHistoryItemResType[]) => {
  const responseMap = new Map<string, ChatHistoryItemResType>();
  const rootResponseIds = new Set<string>();
  const childIdsByParent = new Map<string, Set<string>>();

  children.forEach((child) => {
    if (!child.id || responseMap.has(child.id)) return;

    responseMap.set(child.id, {
      ...child,
      ...(child.childrenResponses ? { childrenResponses: [...child.childrenResponses] } : {})
    });
  });

  const rootResponses: ChatHistoryItemResType[] = [];
  children.forEach((child) => {
    // 新数据通过 id/parentId 还原扁平 child 树；旧数据或测试 mock 可能没有 id，
    // 这类节点无法参与挂树，但仍必须按原顺序计入统计，避免 child usage 丢失。
    const response = child.id
      ? responseMap.get(child.id)
      : {
          ...child,
          ...(child.childrenResponses ? { childrenResponses: [...child.childrenResponses] } : {})
        };
    if (!response) return;

    const parent =
      child.parentId && child.parentId !== child.id ? responseMap.get(child.parentId) : undefined;
    if (!parent) {
      if (!response.id || !rootResponseIds.has(response.id)) {
        rootResponses.push(response);
        if (response.id) {
          rootResponseIds.add(response.id);
        }
      }
      return;
    }

    const parentChildren = (parent.childrenResponses ||= []);
    if (!response.id) {
      // 理论上无 id child 不会挂树；这里保留旧逻辑的去重口径，兼容异常/测试输入。
      if (!parentChildren.some((item) => item.id === response.id)) {
        parentChildren.push(response);
      }
      return;
    }

    const parentChildIds = childIdsByParent.get(child.parentId!) || new Set<string>();
    if (!parentChildIds.has(response.id)) {
      parentChildIds.add(response.id);
      childIdsByParent.set(child.parentId!, parentChildIds);
      parentChildren.push(response);
    }
  });

  return rootResponses;
};

const getChildResponseCount = (
  children: ChatHistoryItemResType[],
  countedIds = new Set<string>()
): number | undefined => {
  if (children.length === 0) return undefined;

  return children.reduce((count, child) => {
    if (child.id && countedIds.has(child.id)) {
      return count;
    }
    if (child.id) {
      countedIds.add(child.id);
    }

    const childChildren = normalizeChildResponseTree(getChildrenResponses(child));
    // 如果 child 本身还带嵌套 child，则以现场递归结果为准；否则兼容已统计好的 count 字段。
    const nestedResponseCount =
      childChildren.length > 0
        ? getChildResponseCount(childChildren, countedIds) || 0
        : child.childResponseCount || 0;

    return count + 1 + nestedResponseCount;
  }, 0);
};

/**
 * 递归统计 child 节点数量。积分由客户端基于 childrenResponses 计算，后端不再写
 * childTotalPoints。
 */
export const getNodeResponseChildResponseCount = (
  children: ChatHistoryItemResType[] = []
): number | undefined => getChildResponseCount(normalizeChildResponseTree(children));

const getResponseChildResponseCount = (
  response: ChatHistoryItemResType,
  children: ChatHistoryItemResType[]
) => {
  // 新写入优先根据现场 children 计算；没有 children 时保留已有统计，兼容调用方已聚合的节点。
  if (children.length > 0) return getChildResponseCount(children);

  return typeof response.childResponseCount === 'number' ? response.childResponseCount : undefined;
};

/**
 * 将运行期 nodeResponse 规范化为平铺 rows。
 *
 * record 接收的 nodeResponses 已经是本次要写入的平铺数组：如果某个 response 自身带
 * childrenResponses，说明业务希望它作为该节点的内联详情保存，writer 不再二次展开。
 * 这里只补齐 id/parentId、重算/保留 child 统计；旧 detail 字段如果
 * 已存在则原样保留，避免 writer 对节点返回结构做额外裁剪。
 */
export const createChatItemResponseRows = ({
  nodeResponses = [],
  ...base
}: CreateRowsParams): ChatItemResponseStorageRow[] => {
  const chatSource = {
    sourceType: base.sourceType,
    sourceId: base.sourceId
  };
  const sourceWriteFields = buildChatSourceWriteFields(chatSource);
  const { sourceType: _sourceType, sourceId: _sourceId, ...restBase } = base;

  return nodeResponses.map((response) => {
    const normalizedResponse = stripNodeResponseChildTotalPoints(response);
    const id = getResponseId(normalizedResponse);
    const currentParentId = getParentId(normalizedResponse);
    const children = getChildrenResponses(normalizedResponse);
    const childResponseCount = getResponseChildResponseCount(normalizedResponse, children);
    // data 是当前 nodeResponse 本身：保留 childrenResponses，仅读取时再与 parentId child rows 合并。
    const data = {
      ...normalizedResponse,
      id,
      ...(currentParentId ? { parentId: currentParentId } : {}),
      ...(childResponseCount !== undefined ? { childResponseCount } : {})
    };

    return {
      ...restBase,
      ...sourceWriteFields,
      data
    };
  });
};

const slimRowsQuoteListForStorage = <T extends ChatItemResponseStorageRow>(rows: T[]): T[] =>
  rows.map((row) => ({
    ...row,
    data: slimQuoteListForStorage(row.data)
  }));

const normalizeReadQuoteItem = (
  quote:
    | ChatItemResponseReadQuoteItem
    | ChatItemResponsePreviewQuoteItem
    | ChatItemResponseQuoteAuthQuoteItem
    | SearchDataResponseQuoteListItemType
): SearchDataResponseQuoteListItemType => {
  const isExternal = 'isExternalDataset' in quote && quote.isExternalDataset === true;
  const normalizedMeta = isExternal
    ? 'metadata' in quote
      ? extractExternalRemoteChunkMeta(quote.metadata)
      : undefined
    : 'metadata' in quote
      ? parseDatasetDataMediaMeta(quote.metadata)
      : undefined;
  return {
    ...quote,
    id: quote.id ?? '',
    datasetId: 'datasetId' in quote ? (quote.datasetId ?? '') : '',
    collectionId: quote.collectionId ?? '',
    sourceName: 'sourceName' in quote ? (quote.sourceName ?? '') : '',
    chunkIndex: 'chunkIndex' in quote ? (quote.chunkIndex ?? 0) : 0,
    ...(normalizedMeta ? { metadata: normalizedMeta } : { metadata: undefined }),
    // 保留现行评分数组与历史数值评分（如 0.9），仅在缺失或已降级为 undefined 时兜底空数组。
    score: 'score' in quote ? (quote.score ?? []) : []
  };
};

/**
 * 将 `mode: 'preview'` 窄投影读出的节点响应转换为聊天列表预览消费的 `ChatHistoryItemResType`：
 * 按预览投影使用窄类型输入，保留兼容历史数值评分，仅在展示出口补齐未投影/缺省字段，不写回数据库。
 */
export const normalizeChatItemResponsePreviewData = (
  data: ChatItemResponsePreviewData
): ChatHistoryItemResType => {
  const { quoteList, runId: _runId, runEpoch: _runEpoch, ...rest } = data;
  return {
    ...rest,
    id: data.id ?? '',
    nodeId: '',
    moduleName: data.moduleName ?? '',
    moduleType: data.moduleType ?? FlowNodeTypeEnum.emptyNode,
    ...(quoteList !== undefined ? { quoteList: quoteList.map(normalizeReadQuoteItem) } : {})
  };
};

/**
 * 将 `chat_item_responses` rows 还原为前端需要的嵌套 responseData。
 *
 * 新数据只依赖 `data.id/data.parentId` 拼回 `childrenResponses`。同一个 `id + parentId`
 * 的多条 rows 被视为同一展示节点的增量，先以稀疏持久化形状完成合并（数值字段累加、其余字段以
 * 后到非缺省值为准，避免后到达的稀疏历史增量提前补默认值覆盖前序真实字段），合并后再于展示出口
 * 统一补齐缺省展示默认值并保留兼容的历史评分形态。
 */
export const composeNodeResponseDetail = (
  rows: ChatItemResponseRowLike[] = []
): ChatHistoryItemResType[] => {
  const normalizeMergedNodeForDisplay = (
    data: MergedSparseNodeResponseItem
  ): ChatHistoryItemResType => {
    const {
      quoteList,
      retrievalResults,
      childTotalPoints: _childTotalPoints,
      runId: _runId,
      runEpoch: _runEpoch,
      agentPlanStatus,
      historyPreview,
      searchMode,
      ...rest
    } = data;
    const normalizedChildren: Partial<ChatHistoryItemResType> = {};

    for (const field of childrenResponseFields) {
      const rawChildren = data[field];
      if (!rawChildren) continue;

      normalizedChildren[field] = rawChildren.map(normalizeMergedNodeForDisplay);
    }

    const parsedModuleType = ChatHistoryItemResSchema.shape.moduleType.safeParse(data.moduleType);
    const parsedQuoteList = ChatItemResponseReadQuoteListSchema.parse(quoteList);
    const parsedRetrievalResults = ChatItemResponseReadQuoteListSchema.parse(retrievalResults);
    const parsedAgentPlanStatus =
      agentPlanStatus !== undefined
        ? AgentPlanNodeStatusReadSchema.parse(agentPlanStatus)
        : undefined;
    const parsedHistoryPreview =
      historyPreview !== undefined
        ? DispatchHistoryPreviewListReadSchema.parse(historyPreview)
        : undefined;
    const parsedSearchMode =
      searchMode !== undefined && searchMode !== null
        ? DatasetSearchModeReadSchema.parse(searchMode)
        : undefined;

    return {
      ...rest,
      id: typeof data.id === 'string' ? data.id : '',
      nodeId: typeof data.nodeId === 'string' ? data.nodeId : '',
      moduleName: typeof data.moduleName === 'string' ? data.moduleName : '',
      moduleType: parsedModuleType.success ? parsedModuleType.data : FlowNodeTypeEnum.emptyNode,
      ...(parsedAgentPlanStatus !== undefined ? { agentPlanStatus: parsedAgentPlanStatus } : {}),
      ...(parsedHistoryPreview !== undefined ? { historyPreview: parsedHistoryPreview } : {}),
      ...(parsedSearchMode !== undefined ? { searchMode: parsedSearchMode } : {}),
      ...(parsedQuoteList !== undefined
        ? { quoteList: parsedQuoteList.map(normalizeReadQuoteItem) }
        : {}),
      ...(parsedRetrievalResults !== undefined
        ? { retrievalResults: parsedRetrievalResults.map(normalizeReadQuoteItem) }
        : {}),
      ...normalizedChildren
    };
  };

  const sparseDataList = rows.flatMap((row) => {
    if (!row.data?.id) return [];

    return [row.data];
  });

  return mergeNodeResponseDataByIdAndParent(sparseDataList).map(normalizeMergedNodeForDisplay);
};

export const composeChatItemResponseData = ({ rows = [] }: { rows?: ChatItemResponseRowLike[] }) =>
  composeNodeResponseDetail(rows);

export const getChatItemResponseData = async ({
  sourceType,
  sourceId,
  chatId,
  chatItemDataId,
  fallbackResponseData
}: {
  sourceType: ChatSourceParams['sourceType'];
  sourceId: string;
  chatId: string;
  chatItemDataId: string;
  fallbackResponseData?: ChatHistoryItemResType[];
}) => {
  const rows = await getChatItemResponseRows({
    sourceType,
    sourceId,
    chatId,
    chatItemDataId
  });

  if (rows.length > 0) {
    const selectedRows = selectEffectiveNodeResponseRows(rows);
    const hydratedRows = await hydrateNodeResponseRows({
      rows: selectedRows,
      sourceType,
      sourceId
    });
    return composeChatItemResponseData({ rows: hydratedRows });
  }

  /**
   * 新数据优先来自 chat_item_responses 平铺表；如果调用方传入旧链路的内存/内联详情，
   * 只有在独立表没有 rows 时才回退，避免新数据被空旧字段或空 flowResponses 覆盖。
   */
  return fallbackResponseData || [];
};

export const getChatItemResponseRows = async ({
  sourceType,
  sourceId,
  chatId,
  chatItemDataId,
  mode = 'full'
}: {
  sourceType: ChatSourceParams['sourceType'];
  sourceId: string;
  chatId: string;
  chatItemDataId: string;
  mode?: 'full' | 'quoteAuth';
}) => {
  // _id 顺序就是 writer 写入顺序；详情拼树后，同级 children 也按运行时写入顺序展示。
  if (mode === 'quoteAuth') {
    return injectRepo(ChatItemResponseRepoToken).listByChatItemDataIds({
      sourceType,
      sourceId,
      chatId,
      chatItemDataIds: [chatItemDataId],
      mode: 'quoteAuth'
    });
  }
  return injectRepo(ChatItemResponseRepoToken).listByChatItemDataIds({
    sourceType,
    sourceId,
    chatId,
    chatItemDataIds: [chatItemDataId],
    mode: 'full'
  });
};

/**
 * 请求级 nodeResponse 写入器。
 *
 * 一个 workflow 请求复用同一个 writer，并通过 `writeQueue` 串行化父/子 workflow 的
 * record 调用，保证落库顺序就是详情展示顺序。非事务路径按单分片边界（500 条）隔离重试与瘦身
 * fallback，并为单分片预分配单调 `_id`（重放时透传 `ignoreDuplicateIds: true` 跳过已落库前缀行，
 * 避免积分/耗时重复累加）；命中显式事务（`tx !== undefined`）或 `DbTransactionOutcomeUnknownError`
 * 时必须记录并上抛，禁止吞错或重试。
 */
export class WorkflowNodeResponseWriter {
  // 尚未 flush 的 rows。record 成功后调用方可以释放原始数组引用，writer 只持有待写 row。
  private buffer: ChatItemResponseStorageRow[] = [];
  // retainInMemory 开启时保留本轮规范化后的 flat rows，业务层需要详情树时再 compose。
  private flatResponseRows: ChatItemResponseStorageRow[] = [];
  private readonly repo?: ChatItemResponseWriterRepo;
  private readonly batchSize: number;
  private readonly base: CreateRowsParams;
  private readonly tx?: DbSession;
  private readonly persistToDb: boolean;
  private readonly retainInMemory: boolean;
  private readonly guardParentChat: boolean;
  private readonly runId?: string;
  private readonly runEpoch?: number;
  // 子 workflow 可能共享同一个 writer，并发 record 必须串行化，才能保证写入顺序稳定。
  private writeQueue = Promise.resolve();
  private failedFlushCount = 0;
  private fatalError: unknown;
  private publishStopped = false;
  private closed = false;
  constructor({
    repo,
    batchSize = 5,
    tx,
    persistToDb = true,
    retainInMemory = false,
    guardParentChat = false,
    runId,
    runEpoch,
    ...base
  }: CreateRowsParams & {
    repo?: ChatItemResponseWriterRepo;
    batchSize?: number;
    tx?: DbSession;
    persistToDb?: boolean;
    retainInMemory?: boolean;
    guardParentChat?: boolean;
    runId?: string;
    runEpoch?: number;
  }) {
    this.repo = repo;
    this.batchSize = batchSize;
    this.base = base;
    this.tx = tx;
    this.persistToDb = persistToDb;
    this.retainInMemory = retainInMemory;
    this.guardParentChat = guardParentChat;
    this.runId = runId;
    this.runEpoch = runEpoch;
  }

  private stampRunEpochOnNodeResponse(response: ChatHistoryItemResType): ChatHistoryItemResType {
    if (!this.runId && this.runEpoch === undefined) {
      return response;
    }
    const stamped: Record<string, unknown> = {
      ...response,
      ...(this.runId ? { runId: this.runId } : {}),
      ...(this.runEpoch !== undefined ? { runEpoch: this.runEpoch } : {})
    };
    for (const field of childrenResponseFields) {
      const children = response[field];
      if (Array.isArray(children) && children.length > 0) {
        stamped[field] = children.map((child) => this.stampRunEpochOnNodeResponse(child));
      }
    }
    return stamped as ChatHistoryItemResType;
  }

  /**
   * 将所有写入动作串行化。
   *
   * child workflow、parallel 分支可能并发调用同一个 writer；这里用 promise queue 保证
   * buffer 修改和 Mongo flush 的顺序稳定，同时上一任务失败不会阻塞后续任务继续执行。
   */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const runTask = this.writeQueue.then(task, task);
    // 队列本身吞掉上一任务错误，避免一次 flush 失败后后续 record 永远挂起。
    this.writeQueue = runTask.then(
      () => undefined,
      () => undefined
    );
    return runTask;
  }

  /**
   * 保留请求内 flat nodeResponse。
   *
   * 内存缓存只作为业务入口最终返回使用，不能提前拼树。这里和 DB 一样保留所有增量 rows，
   * 最终由 composeNodeResponseDetail 按 `id + parentId` fold。
   */
  private retainFlatRows(rows: ChatItemResponseStorageRow[]) {
    if (!this.retainInMemory) return;

    this.flatResponseRows.push(...rows);
  }

  private latchFatalError(error: unknown) {
    if (this.fatalError === undefined && isUnrecoverableWorkflowPersistenceError(error)) {
      this.fatalError = error;
    }
  }

  /**
   * 记录一批 nodeResponse。
   *
   * 输入就是本次要保存的 nodeResponses；writer 不再递归展开 childrenResponses。这里会
   * 转成完整 rows，然后进入串行队列写入 buffer。buffer 达到 batchSize 时立即 flush；
   * 返回值与请求内保留的完整 row data 一致。
   */
  async record(nodeResponses?: ChatHistoryItemResType[]) {
    if (this.fatalError !== undefined) {
      throw this.fatalError;
    }
    if (this.closed || !nodeResponses?.length) {
      return [];
    }
    const rows = createChatItemResponseRows({
      ...this.base,
      nodeResponses
    });
    const stampedRows =
      this.runId || this.runEpoch !== undefined
        ? rows.map((row) => ({
            ...row,
            data: this.stampRunEpochOnNodeResponse(row.data)
          }))
        : rows;
    await this.enqueue(async () => {
      if (this.fatalError !== undefined) throw this.fatalError;
      if (this.closed) return;
      this.retainFlatRows(stampedRows);
      if (!this.persistToDb || this.publishStopped) {
        // 只保留内存详情或父会话已停写时不再积压待写 buffer，避免触达 S3 上传与 Mongo 事务。
        this.buffer = [];
        return;
      }
      this.buffer.push(...stampedRows);
      if (this.buffer.length >= this.batchSize) {
        await this.flushBufferedRows();
      }
    });

    return rows.map((row) => row.data);
  }

  /**
   * 记录 child workflow 产生的 nodeResponse，并为缺少 parentId 的 root child 补父节点。
   *
   * 已经带 parentId 的响应说明它有更细的内部层级，不能被外层 parent 覆盖。
   */
  async recordWithParent(nodeResponses?: ChatHistoryItemResType[], parentId?: string) {
    // 子 workflow 的根响应需要挂到外层父响应下；已有 parentId 的节点不覆盖，避免破坏更细层级。
    const responses = parentId
      ? nodeResponses?.map((response) => ({
          ...response,
          parentId: response.parentId || parentId
        }))
      : nodeResponses;

    return this.record(responses);
  }

  private getWriteRepo(): ChatItemResponseWriterRepo {
    return this.repo ?? injectRepo(ChatItemResponseRepoToken);
  }

  private buildWriteItem(
    row: ChatItemResponseStorageRowWithId,
    data: CreateChatItemResponseWriteInput['data'],
    time: Date
  ): PreparedChatItemResponseWriteInput {
    return {
      _id: row._id,
      teamId: row.teamId,
      sourceType: row.sourceType,
      sourceId: row.appId,
      chatId: row.chatId,
      chatItemDataId: row.chatItemDataId,
      data,
      time
    };
  }

  /**
   * 非事务批量写入前逐条执行写契约校验，隔离确定性契约非法行与瞬时存储失败：
   * - 合法行保留完整（已瘦身 quoteList）载荷进入批量写入，绝不被同批其他非法行连带降级；
   * - 单行契约非法时仅对该行降级为瘦身身份/用量行（若仍不满足必填身份契约则仅丢弃该行），
   *   避免触发整批 3 次无意义存储重试与整批瘦身 fallback。
   */
  private prepareNonTxWriteBatch(
    rows: ChatItemResponseStorageRowWithId[],
    time: Date
  ): PreparedChatItemResponseWriteInput[] {
    const items: PreparedChatItemResponseWriteInput[] = [];

    for (const row of slimRowsQuoteListForStorage(rows)) {
      const parsed = ChatItemResponseWriteDataSchema.safeParse(row.data);
      if (parsed.success) {
        items.push(this.buildWriteItem(row, parsed.data, time));
        continue;
      }

      const slimmedData = slimNodeResponseData(row.data);
      const slimParsed = ChatItemResponseWriteDataSchema.safeParse(slimmedData);
      if (slimParsed.success) {
        logger.error(
          'Workflow node response failed write contract validation; degraded single row to slim fallback',
          {
            error: parsed.error,
            nodeId: row.data.nodeId,
            id: row.data.id
          }
        );
        items.push(this.buildWriteItem(row, slimParsed.data, time));
      } else {
        logger.error(
          'Workflow node response failed write contract validation even after slimming; dropping invalid row',
          {
            error: parsed.error,
            slimError: slimParsed.error,
            nodeId: row.data.nodeId,
            id: row.data.id
          }
        );
        if (hasAuthoritativePluginOutputInNode(row.data)) {
          const fatal = new WorkflowPersistenceFatalError();
          this.latchFatalError(fatal);
          throw fatal;
        }
      }
    }

    return items;
  }

  /**
   * 持久化单个分片并执行非事务重试与瘦身 fallback。
   *
   * - 显式事务内（`tx !== undefined`）先做确定性写契约校验再写入，严禁原地重试或吞错，失败后记录日志并直接上抛由外层回滚；
   * - 命中 `DbTransactionOutcomeUnknownError` 严禁重试、退化或吞错，直接上抛；
   * - 非事务路径在存储重试前逐条校验并仅隔离非法行，合法行按完整内容写入；仅针对瞬时存储失败重试 3 次，
   *   仍失败时写入瘦身 rows；重试与瘦身路径均复用同批预分配的单调 `_id` 并开启 `ignoreDuplicateIds`，
   *   跳过已落库前缀行防重复累加，最终仍失败才丢弃本分片。
   */
  private async persistChunkWithRetry(chunk: ChatItemResponseStorageRow[]): Promise<boolean> {
    const time = new Date();
    const rowsWithIds: ChatItemResponseStorageRowWithId[] = chunk.map((row) => ({
      ...row,
      _id: createEntityId()
    }));

    if (this.tx !== undefined) {
      try {
        // 显式事务内不执行 S3 I/O；先做确定性写契约校验，再复用统一事务写路径随外层同事务提交或回滚。
        const items = slimRowsQuoteListForStorage(rowsWithIds).map((row) =>
          this.buildWriteItem(row, ChatItemResponseWriteDataSchema.parse(row.data), time)
        );
        return await this.executeWriteBatch({
          writeRepo: this.getWriteRepo(),
          items
        });
      } catch (error) {
        logger.error('Failed to flush workflow node responses inside transaction', {
          error,
          rowCount: chunk.length
        });
        throw error;
      }
    }

    // 确定性写契约校验前移到存储重试循环之外，避免单条非法行导致整批重试 3 次后丢失同批合法行详情与引用。
    const items = this.prepareNonTxWriteBatch(rowsWithIds, time);
    if (items.length === 0) {
      return false;
    }

    const writeRepo = this.getWriteRepo();
    const chatRepo = injectRepo(ChatRepoToken);
    // 与删除侧对称的运行时能力门控：未支持外置键级联清理或父行写冲突守卫的仓储（如既有 OceanBase）保持内联落库。
    const supportsOffload =
      typeof writeRepo.deleteBySourceWithOffloadKeys === 'function' &&
      typeof chatRepo.touchActiveRoundForPersist === 'function';
    const offloadedItems = supportsOffload
      ? await offloadNodeResponseItems({
          items,
          sourceType: this.base.sourceType,
          sourceId: String(this.base.sourceId)
        })
      : items;

    const primary = offloadedItems.some(
      (item) => writeRepo.exceedsWriteRowSizeLimit?.(item) === true
    )
      ? this.partitionWritableRows({ writeRepo, rawItems: items, offloadedItems, mode: 'rowLevel' })
      : { items: offloadedItems, rawItems: items, hasUnpersistableAuthoritative: false };
    const throwOversizedAuth = () =>
      this.failAuthoritativeWrite({
        originalError: new Error('Row exceeds write size limit'),
        rowCount: items.length
      });
    if (primary.items.length === 0) {
      if (primary.hasUnpersistableAuthoritative) throwOversizedAuth();
      return false;
    }

    let lastError: unknown;
    let persisted = false;
    for (let retry = 1; retry <= NODE_RESPONSE_WRITE_RETRY_TIMES; retry++) {
      try {
        const committed = await this.executeWriteBatch({
          writeRepo,
          items: primary.items,
          ignoreDuplicateIds: retry > 1
        });
        if (!committed) return false;
        if (retry > 1) {
          logger.info('Workflow node responses flushed after retry', {
            retry,
            rowCount: primary.items.length
          });
        }
        persisted = true;
        break;
      } catch (error) {
        if (isDbTransactionOutcomeUnknownError(error)) {
          logger.error('Workflow node response flush outcome is unknown; refusing to retry', {
            error,
            retry,
            rowCount: primary.items.length
          });
          throw error;
        }
        lastError = error;
        logger.error('Failed to flush workflow node responses', {
          error,
          retry,
          maxRetry: NODE_RESPONSE_WRITE_RETRY_TIMES,
          rowCount: primary.items.length
        });
        if (isDbDocumentTooLargeError(error)) {
          return this.recoverConfirmedRollback({
            writeRepo,
            rawItems: primary.rawItems,
            offloadedItems: primary.items,
            mode: 'slim',
            originalError: error,
            hasUnpersistableAuthoritative: primary.hasUnpersistableAuthoritative
          });
        }
      }
    }

    if (persisted) {
      if (primary.hasUnpersistableAuthoritative) throwOversizedAuth();
      return primary.items.length === items.length;
    }

    return this.recoverConfirmedRollback({
      writeRepo,
      rawItems: primary.rawItems,
      offloadedItems: primary.items,
      mode: primary.items.some((item) => Boolean(item.offloadKey)) ? 'inlineRaw' : 'slim',
      originalError: lastError,
      hasUnpersistableAuthoritative: primary.hasUnpersistableAuthoritative
    });
  }

  private failAuthoritativeWrite(meta: {
    originalError: unknown;
    rowCount: number;
    error?: unknown;
  }): never {
    logger.error(
      'Failed to persist authoritative workflow node response even after fallback',
      meta
    );
    const fatal = new WorkflowPersistenceFatalError();
    this.latchFatalError(fatal);
    throw fatal;
  }

  /** 统一单一写库入口：外传 `tx` 与自开事务共用 `writeInTx`，含 `offloadKey` 或开启 `guardParentChat` 时同事务触碰父会话互斥并原子转正 TTL；父行失效立即锁存停写。 */
  private async executeWriteBatch({
    writeRepo,
    items,
    ignoreDuplicateIds = false
  }: {
    writeRepo: ChatItemResponseWriterRepo;
    items: PreparedChatItemResponseWriteInput[];
    ignoreDuplicateIds?: boolean;
  }): Promise<boolean> {
    const keys = items.flatMap((item) => (item.offloadKey ? [item.offloadKey] : []));
    const chatRepo =
      keys.length > 0 || this.guardParentChat ? injectRepo(ChatRepoToken) : undefined;
    const needParentGuard =
      Boolean(chatRepo) &&
      (keys.length > 0 || typeof chatRepo?.touchActiveRoundForPersist === 'function');
    const writeInTx = async (tx: DbSession): Promise<boolean> => {
      if (needParentGuard) {
        const generationGuard = this.runId
          ? {
              genRunId: this.runId,
              ...(this.runEpoch !== undefined ? { genEpoch: this.runEpoch } : {})
            }
          : undefined;
        const active = await chatRepo!.touchActiveRoundForPersist!({
          sourceType: this.base.sourceType,
          sourceId: String(this.base.sourceId),
          chatId: this.base.chatId,
          ...(generationGuard ? { generationGuard } : {}),
          tx
        });
        if (!active) return false;
      }
      await writeRepo.createMany({ items, tx });
      if (keys.length > 0) {
        await getS3ChatResponseOffloadSource().confirmPersisted({ keys, tx });
      }
      return true;
    };
    try {
      if (this.tx !== undefined || needParentGuard) {
        const committed =
          this.tx !== undefined
            ? await writeInTx(this.tx)
            : await runInTransaction(writeInTx, {
                repos:
                  keys.length > 0
                    ? [ChatRepoToken, ChatItemResponseRepoToken, S3TtlRepoToken]
                    : [ChatRepoToken, ChatItemResponseRepoToken]
              });
        if (!committed) {
          this.publishStopped = true;
          this.buffer = [];
          return false;
        }
        return true;
      }
      await writeRepo.createMany({
        items,
        ...(ignoreDuplicateIds ? { ignoreDuplicateIds: true } : {})
      });
      return true;
    } catch (error) {
      if (isDbTransactionOutcomeUnknownError(error)) {
        this.latchFatalError(error);
      }
      throw error;
    }
  }

  private resolveRecoverableRow({
    writeRepo,
    rawItem,
    offloadedItem,
    mode
  }: {
    writeRepo: ChatItemResponseWriterRepo;
    rawItem: PreparedChatItemResponseWriteInput;
    offloadedItem: PreparedChatItemResponseWriteInput;
    mode: 'rowLevel' | 'inlineRaw' | 'slim';
  }): PreparedChatItemResponseWriteInput | undefined {
    const fits = (candidate: PreparedChatItemResponseWriteInput) =>
      writeRepo.exceedsWriteRowSizeLimit?.(candidate) !== true;

    if (
      mode === 'rowLevel' &&
      fits(offloadedItem) &&
      ChatItemResponseWriteDataSchema.safeParse(offloadedItem.data).success
    ) {
      return offloadedItem;
    }
    if (mode === 'inlineRaw' && fits(rawItem)) {
      return rawItem;
    }

    if (mode !== 'inlineRaw' && offloadedItem.offloadKey) {
      for (const candidateData of [
        shrinkOffloadedSkeleton(offloadedItem.data),
        slimNodeResponseData(offloadedItem.data)
      ]) {
        const parsed = ChatItemResponseWriteDataSchema.safeParse(candidateData);
        if (parsed.success) {
          const item: PreparedChatItemResponseWriteInput = { ...offloadedItem, data: parsed.data };
          if (fits(item)) return item;
        }
      }
    }

    const slimRaw = ChatItemResponseWriteDataSchema.safeParse(slimNodeResponseData(rawItem.data));
    if (slimRaw.success) {
      const slimRawItem: PreparedChatItemResponseWriteInput = {
        ...rawItem,
        data: slimRaw.data,
        offloadKey: undefined
      };
      if (fits(slimRawItem)) return slimRawItem;
    }
    return undefined;
  }

  private partitionWritableRows({
    writeRepo,
    rawItems,
    offloadedItems,
    mode
  }: {
    writeRepo: ChatItemResponseWriterRepo;
    rawItems: PreparedChatItemResponseWriteInput[];
    offloadedItems: PreparedChatItemResponseWriteInput[];
    mode: 'rowLevel' | 'inlineRaw' | 'slim';
  }) {
    const items: PreparedChatItemResponseWriteInput[] = [];
    const survivingRawItems: PreparedChatItemResponseWriteInput[] = [];
    let hasUnpersistableAuthoritative = false;

    for (let i = 0; i < rawItems.length; i++) {
      const resolved = this.resolveRecoverableRow({
        writeRepo,
        rawItem: rawItems[i],
        offloadedItem: offloadedItems[i] ?? rawItems[i],
        mode
      });
      if (resolved) {
        items.push(resolved);
        survivingRawItems.push(rawItems[i]);
      } else if (hasAuthoritativePluginOutputInNode(rawItems[i].data)) {
        hasUnpersistableAuthoritative = true;
      }
    }

    return { items, rawItems: survivingRawItems, hasUnpersistableAuthoritative };
  }

  /**
   * 确定回滚单次批量恢复（严禁逐行循环写库，系统故障总调用恒 <= 4）：
   * - `inlineRaw`：外置事务回滚（如 TTL 转正失败）时用外置前原值无损内联落库（自动剔除不可内联超限行）；
   * - `slim`：非超限通用写入失败执行单次瘦身批兜底。
   */
  private async recoverConfirmedRollback({
    writeRepo,
    rawItems,
    offloadedItems,
    mode,
    originalError,
    hasUnpersistableAuthoritative = false
  }: {
    writeRepo: ChatItemResponseWriterRepo;
    rawItems: PreparedChatItemResponseWriteInput[];
    offloadedItems: PreparedChatItemResponseWriteInput[];
    mode: 'inlineRaw' | 'slim';
    originalError: unknown;
    hasUnpersistableAuthoritative?: boolean;
  }): Promise<boolean> {
    const filtered = this.partitionWritableRows({
      writeRepo,
      rawItems,
      offloadedItems,
      mode
    });
    const unpersistableAuth =
      hasUnpersistableAuthoritative || filtered.hasUnpersistableAuthoritative;

    if (filtered.items.length > 0) {
      try {
        const committed = await this.executeWriteBatch({
          writeRepo,
          items: filtered.items,
          ignoreDuplicateIds: true
        });
        if (!committed) return false;
      } catch (error) {
        if (isDbTransactionOutcomeUnknownError(error)) throw error;
        if (
          unpersistableAuth ||
          rawItems.some((it) => hasAuthoritativePluginOutputInNode(it.data))
        ) {
          this.failAuthoritativeWrite({ originalError, rowCount: rawItems.length, error });
        }
        logger.error('Failed to flush slim workflow node response fallback rows, dropping rows', {
          error,
          originalError,
          rowCount: filtered.items.length
        });
        return false;
      }
    }

    if (unpersistableAuth) {
      this.failAuthoritativeWrite({ originalError, rowCount: rawItems.length });
    }
    logger.warn('Workflow node responses recovered via single confirmed-rollback batch write', {
      error: originalError,
      mode,
      rowCount: rawItems.length,
      persistedCount: filtered.items.length
    });
    return filtered.items.length === rawItems.length;
  }

  /**
   * flush 当前 buffer。
   *
   * 立即释放 buffer 引用降低内存峰值；运行期 summary 由 workflow scope 独立维护，不依赖 writer。
   * 非事务场景按仓储单分片上限（500 条）隔离重试边界，防止后序分片失败重放已提交的前序分片。
   */
  private async flushBufferedRows() {
    if (this.buffer.length === 0 || this.publishStopped) {
      this.buffer = [];
      return;
    }

    const rows = this.buffer;
    this.buffer = [];

    if (this.tx !== undefined) {
      await this.persistChunkWithRetry(rows);
      return;
    }

    for (let offset = 0; offset < rows.length; offset += CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE) {
      if (this.publishStopped) break;
      const chunk = rows.slice(offset, offset + CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE);
      const persisted = await this.persistChunkWithRetry(chunk);
      if (!persisted && !this.publishStopped) {
        this.failedFlushCount += 1;
      }
    }
  }

  /**
   * 手动 flush 入口。
   *
   * 暴露给调用方在关键阶段主动落库；实际执行仍进入 writeQueue，避免和并发 record 交错。
   */
  async flush() {
    if (this.fatalError !== undefined) {
      throw this.fatalError;
    }
    // 手动 flush 也进入同一个队列，避免和并发 record 交错。
    await this.enqueue(async () => {
      if (this.fatalError !== undefined) throw this.fatalError;
      await this.flushBufferedRows();
    });
  }

  /**
   * 关闭 writer 前的最终 flush。
   *
   * root workflow 在 saveChat 前调用 close，尽最大努力写完剩余 rows。非事务普通失败只记录日志、
   * 不阻断主流程；显式事务或结果未知异常仍按契约上抛。
   */
  async close() {
    await this.enqueue(async () => {
      if (this.fatalError !== undefined) {
        this.closed = true;
        this.buffer = [];
        throw this.fatalError;
      }
      if (this.closed) return;
      try {
        // close 是 saveChat 前的最终检查：尽量把剩余 rows 写完。
        await this.flushBufferedRows();
        if (this.buffer.length > 0) {
          logger.error('Workflow node response writer closed with pending rows', {
            pendingRows: this.buffer.length,
            failedFlushCount: this.failedFlushCount
          });
        }
      } finally {
        // 封锁后续迟到写入，避免强制脱钩后的孤儿节点继续向数据库或内存缓存追加记录。
        this.closed = true;
      }
    });
  }

  /** 当前 writer 是否已经没有待写入的本地 buffer。 */
  get isFullyFlushed() {
    return this.buffer.length === 0;
  }

  /** 返回本轮非事务路径中落库失败（含瘦身兜底后仍失败）的分片次数（只读）。 */
  getFailedFlushCount(): number {
    return this.failedFlushCount;
  }

  /** 返回本轮请求内保留的 flat nodeResponses。未开启 retainInMemory 时恒为空数组。 */
  getFlatNodeResponses(): ChatHistoryItemResType[] {
    return this.flatResponseRows.map((row) => row.data);
  }
}

/**
 * 创建 workflow nodeResponse writer。
 */
export const createWorkflowNodeResponseWriter = ({
  tx,
  repo,
  persistToDb = true,
  retainInMemory = false,
  guardParentChat,
  runId,
  runEpoch,
  ...params
}: CreateRowsParams & {
  tx?: DbSession;
  repo?: ChatItemResponseWriterRepo;
  persistToDb?: boolean;
  retainInMemory?: boolean;
  guardParentChat?: boolean;
  runId?: string;
  runEpoch?: number;
}) => {
  return new WorkflowNodeResponseWriter({
    ...params,
    repo,
    tx,
    persistToDb,
    retainInMemory,
    guardParentChat:
      guardParentChat ??
      (Boolean(params.chatId) && persistToDb && !isSkipSaveChatId(params.chatId)),
    runId,
    runEpoch
  });
};
