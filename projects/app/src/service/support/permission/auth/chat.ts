import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import {
  EntityIdSchema,
  isValidEntityId,
  normalizeEntityId
} from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { ChatRoleEnum, type ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  ChatHistoryItemResSchema,
  type ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import { getFlatAppResponses } from '@fastgpt/global/core/chat/utils';
import { getExternalTargetFingerprint } from '@fastgpt/global/core/dataset/search/utils';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  composeChatItemResponseData,
  getChatItemResponseRows
} from '@fastgpt/service/core/chat/nodeResponseStorage';
import { getCitedQuotesFromResponses, hasCitationMarkersInValue } from '@/global/core/chat/utils';

/**
 * 在历史内联 `chat_items.responseData` 读取边界收窄单条引用快照：
 * 仅保留具备合法实体 ID（兼容历史字符串与 BSON ObjectId，统一规范为小写 hex）的条目。
 */
const parseInlineQuoteItem = (raw: unknown): SearchDataResponseQuoteListItemType | null => {
  if (!isPlainRecord(raw)) return null;

  const parsedId = EntityIdSchema.safeParse(raw.id);
  const parsedCollectionId = EntityIdSchema.safeParse(raw.collectionId);
  if (!parsedId.success || !parsedCollectionId.success) {
    return null;
  }

  return {
    id: parsedId.data,
    collectionId: parsedCollectionId.data,
    datasetId: typeof raw.datasetId === 'string' ? raw.datasetId : '',
    sourceName: typeof raw.sourceName === 'string' ? raw.sourceName : '',
    chunkIndex:
      typeof raw.chunkIndex === 'number' && Number.isFinite(raw.chunkIndex) ? raw.chunkIndex : 0,
    score: []
  };
};

/**
 * 在历史内联 `chat_items.responseData` 读取边界递归校验节点、子响应列表与引用字段，
 * 跳过 `null`/原始值等损坏条目，避免单条异常节点导致整条消息的合法引用无法鉴权。
 * 刻意不复制 `retrievalResults`，确保仅有效 `quoteList` 与子响应树进入鉴权计算。
 */
const parseInlineResponseNodes = (raw: unknown): ChatHistoryItemResType[] => {
  if (!Array.isArray(raw)) return [];

  const nodes: ChatHistoryItemResType[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;

    const parsedModuleType = ChatHistoryItemResSchema.shape.moduleType.safeParse(entry.moduleType);
    const quoteList: SearchDataResponseQuoteListItemType[] = [];
    if (Array.isArray(entry.quoteList)) {
      for (const rawQuote of entry.quoteList) {
        const parsedQuote = parseInlineQuoteItem(rawQuote);
        if (parsedQuote) {
          quoteList.push(parsedQuote);
        }
      }
    }

    const node: ChatHistoryItemResType = {
      id: typeof entry.id === 'string' ? entry.id : '',
      nodeId: typeof entry.nodeId === 'string' ? entry.nodeId : '',
      moduleName: typeof entry.moduleName === 'string' ? entry.moduleName : '',
      moduleType: parsedModuleType.success ? parsedModuleType.data : FlowNodeTypeEnum.emptyNode,
      ...(quoteList.length > 0 ? { quoteList } : {})
    };

    for (const field of childrenResponseFields) {
      const rawChildren = entry[field];
      if (!Array.isArray(rawChildren)) continue;
      const parsedChildren = parseInlineResponseNodes(rawChildren);
      if (parsedChildren.length > 0) {
        node[field] = parsedChildren;
      }
    }

    nodes.push(node);
  }

  return nodes;
};

/**
 * 校验文档是否来自当前会话引用。
 *
 * 只依赖 ChatItem 上的 citeCollectionIds 判断 collection 是否在当前会话中被引用，
 * 避免读取和解析完整 responseData。
 */
export const authCollectionInChat = async ({
  collectionIds,
  sourceType,
  sourceId,
  chatId
}: {
  collectionIds: string[];
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
}) => {
  const isAuthorized = await injectRepo(ChatItemRepoToken).areCollectionsCitedInLatestAiItems({
    sourceType,
    sourceId: normalizeEntityId(String(sourceId)),
    chatId,
    collectionIds: collectionIds.map((id) => normalizeEntityId(String(id)))
  });

  if (isAuthorized) {
    return;
  }
  return Promise.reject(DatasetErrEnum.unAuthDatasetFile);
};

/**
 * 收集单条 AI 消息实际向用户展示引用的 `(collectionId, id)` 白名单集合（均规范化为小写 24 位 hex）。
 *
 * 复用展示侧 `getCitedQuotesFromResponses` 规则：由服务端保存的回答正文（CITE/QUOTE 标记）与
 * `datasetSearchNode.quoteList` 共同推导可见分片，刻意排除 `retrievalResults` 及正文未引用的搜索结果。
 * 读取路径并行拉取 AI 消息轻量字段与 `chat_item_responses` 的 `quoteAuth` 窄投影；
 * 仅在独立表无行且正文确含引文标记时才按需窄投影回退读取历史内联 `responseData`。
 */
export const getCitedQuoteKeysInChatItem = async ({
  sourceType,
  sourceId,
  chatId,
  chatItemDataId,
  includeTime = false
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  chatItemDataId: string;
  includeTime?: boolean;
}): Promise<{
  allowedKeys: Set<string>;
  allowedDataIds: Set<string>;
  chatItemTime?: Date;
  foundAiItem: boolean;
}> => {
  const normalizedSourceId = normalizeEntityId(String(sourceId));
  const chatItemRepo = injectRepo(ChatItemRepoToken);
  const [chatData, responseRows] = await Promise.all([
    chatItemRepo.findByDataId({
      sourceType,
      sourceId: normalizedSourceId,
      chatId,
      dataId: chatItemDataId,
      obj: ChatRoleEnum.AI,
      includeDeleted: true,
      fields: includeTime ? ['obj', 'time', 'value'] : ['obj', 'value']
    }),
    getChatItemResponseRows({
      sourceType,
      sourceId: normalizedSourceId,
      chatId,
      chatItemDataId,
      mode: 'quoteAuth'
    })
  ]);

  const allowedKeys = new Set<string>();
  const allowedDataIds = new Set<string>();
  if (chatData?.obj !== ChatRoleEnum.AI) {
    return { allowedKeys, allowedDataIds, foundAiItem: false };
  }

  let flowResponses: ChatHistoryItemResType[] = [];
  // 严格与 getChatItemResponseData 契约一致：只要独立表存在任意行（即使缺 data.id 拼树为空），均不回退读取历史内联 responseData。
  if (responseRows.length > 0) {
    flowResponses = composeChatItemResponseData({ rows: responseRows });
  } else if (hasCitationMarkersInValue(chatData.value)) {
    const inlineDoc = await chatItemRepo.findAiInlineResponseByDataId({
      sourceType,
      sourceId: normalizedSourceId,
      chatId,
      dataId: chatItemDataId,
      mode: 'quoteAuth'
    });
    if (inlineDoc && Object.hasOwn(inlineDoc, 'responseData')) {
      flowResponses = parseInlineResponseNodes(inlineDoc.responseData);
    }
  }

  const citedQuotes = getCitedQuotesFromResponses({
    value: chatData.value,
    responseData: flowResponses
  });

  for (const quote of citedQuotes) {
    const parsedColId = EntityIdSchema.safeParse(quote.collectionId);
    const parsedQuoteId = EntityIdSchema.safeParse(quote.id);
    if (parsedColId.success && parsedQuoteId.success) {
      allowedKeys.add(`${parsedColId.data}:${parsedQuoteId.data}`);
      allowedDataIds.add(parsedQuoteId.data);
    }
  }

  return {
    allowedKeys,
    allowedDataIds,
    ...(includeTime && chatData.time !== undefined ? { chatItemTime: chatData.time } : {}),
    foundAiItem: true
  };
};

/**
 * 在未开启“显示全文（showFullText）”时，校验待读取的 `datasetDataIds` 是否全部属于该条 AI 消息实际展示的引用分片。
 * 当 `includeTime: true` 时顺带返回该条 AI 消息的 `time`，避免调用方二次查询 `chatitems`。
 */
export const assertCitedQuotesInChatItem = async ({
  sourceType,
  sourceId,
  chatId,
  chatItemDataId,
  collectionIds,
  datasetDataIds,
  includeTime = false
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  chatItemDataId: string;
  collectionIds: string[];
  datasetDataIds: string[];
  includeTime?: boolean;
}): Promise<{ chatItemTime?: Date }> => {
  if (datasetDataIds.length === 0) return {};

  if (
    datasetDataIds.some((id) => !isValidEntityId(id)) ||
    collectionIds.some((id) => !isValidEntityId(id))
  ) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const normalizedCollectionIds = collectionIds.map(normalizeEntityId);
  const normalizedDatasetDataIds = datasetDataIds.map(normalizeEntityId);

  const { allowedKeys, chatItemTime, foundAiItem } = await getCitedQuoteKeysInChatItem({
    sourceType,
    sourceId,
    chatId,
    chatItemDataId,
    includeTime
  });

  const isAllCited =
    foundAiItem &&
    normalizedDatasetDataIds.every((dataId) =>
      normalizedCollectionIds.some((colId) => allowedKeys.has(`${colId}:${dataId}`))
    );

  if (!isAllCited) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  return includeTime && chatItemTime !== undefined ? { chatItemTime } : {};
};

/**
 * 校验外部知识库原文代理请求中的 `(datasetId, documentId, quoteId)` 是否确属该条 AI 消息实际向用户展示的引用，
 * 防止客户端伪造任意 `documentId` 越权拉取未被引用的外部知识库原文（Anti-IDOR）。
 */
export const assertExternalQuoteInChatItem = async ({
  sourceType,
  sourceId,
  chatId,
  chatItemDataId,
  datasetId,
  documentId,
  quoteId
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  chatItemDataId: string;
  datasetId: string;
  documentId: string;
  quoteId?: string;
}): Promise<{
  externalTargetFingerprint: string;
  remoteChunkId?: string;
  chunkIndex?: number;
  sourceName?: string;
}> => {
  const normalizedSourceId = normalizeEntityId(String(sourceId));
  const normalizedDatasetId = normalizeEntityId(String(datasetId));
  const normalizedQuoteId = quoteId ? normalizeEntityId(quoteId) : undefined;
  const chatItemRepo = injectRepo(ChatItemRepoToken);

  const [chatData, responseRows] = await Promise.all([
    chatItemRepo.findByDataId({
      sourceType,
      sourceId: normalizedSourceId,
      chatId,
      dataId: chatItemDataId,
      obj: ChatRoleEnum.AI,
      includeDeleted: true,
      fields: ['obj', 'value']
    }),
    getChatItemResponseRows({
      sourceType,
      sourceId: normalizedSourceId,
      chatId,
      chatItemDataId,
      mode: 'quoteAuth'
    })
  ]);

  if (chatData?.obj !== ChatRoleEnum.AI || responseRows.length === 0) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const flowResponses = composeChatItemResponseData({ rows: responseRows });
  const citedQuotes = getCitedQuotesFromResponses({
    value: chatData.value,
    responseData: flowResponses
  });

  const matched = citedQuotes.find((quote) => {
    if (!quote.isExternalDataset) return false;
    if (normalizeEntityId(String(quote.datasetId)) !== normalizedDatasetId) return false;
    if (quote.remoteDocumentId !== documentId) return false;
    if (normalizedQuoteId && normalizeEntityId(quote.id) !== normalizedQuoteId) return false;
    return true;
  });

  if (!matched) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const externalTargetFingerprint = getExternalTargetFingerprint(matched);
  if (!externalTargetFingerprint) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const metadata =
    matched.metadata && typeof matched.metadata === 'object'
      ? (matched.metadata as Record<string, unknown>)
      : undefined;
  const remoteChunkId =
    typeof metadata?.remoteChunkId === 'string' && metadata.remoteChunkId.trim()
      ? metadata.remoteChunkId.trim()
      : undefined;

  return {
    externalTargetFingerprint,
    remoteChunkId,
    chunkIndex: matched.chunkIndex,
    sourceName: matched.sourceName
  };
};

export type VerifiedExternalQuoteChunkLocator = {
  quoteId: string;
  datasetId: string;
  documentId?: string;
  remoteChunkId?: string;
  expectedTargetFingerprint?: string;
  chunkIndex?: number;
  sourceName?: string;
};

/**
 * 校验按需透传读取分块请求中的 `quoteIds` 是否全部归属当前 AI 消息允许访问的外部引用：
 * - `allowAllQuoteList === false`（未开启全文展示）：仅允许 AI 回复正文实际引用的外部 quote；
 * - `allowAllQuoteList === true`（允许全文/运行详情）：允许当条消息所有 `datasetSearchNode.quoteList`
 *   中的外部 quote（仍严格排除 `retrievalResults`）；
 * - 远端 `(datasetId, documentId, remoteChunkId, externalTargetFingerprint)` 全量由服务端从历史响应还原，
 *   不信任客户端提交的任何远端标识（Anti-IDOR）。
 */
export const assertExternalQuotesForChunksInChatItem = async ({
  sourceType,
  sourceId,
  chatId,
  chatItemDataId,
  quoteIds,
  allowAllQuoteList
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  chatItemDataId: string;
  quoteIds: readonly string[];
  allowAllQuoteList: boolean;
}): Promise<VerifiedExternalQuoteChunkLocator[]> => {
  if (quoteIds.length === 0) return [];

  const normalizedSourceId = normalizeEntityId(String(sourceId));
  const chatItemRepo = injectRepo(ChatItemRepoToken);

  const [chatData, responseRows] = await Promise.all([
    chatItemRepo.findByDataId({
      sourceType,
      sourceId: normalizedSourceId,
      chatId,
      dataId: chatItemDataId,
      obj: ChatRoleEnum.AI,
      includeDeleted: true,
      fields: ['obj', 'value']
    }),
    getChatItemResponseRows({
      sourceType,
      sourceId: normalizedSourceId,
      chatId,
      chatItemDataId,
      mode: 'quoteAuth'
    })
  ]);

  if (chatData?.obj !== ChatRoleEnum.AI || responseRows.length === 0) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const flowResponses = composeChatItemResponseData({ rows: responseRows });
  const candidateQuotes: SearchDataResponseQuoteListItemType[] = allowAllQuoteList
    ? getFlatAppResponses(flowResponses).flatMap((node) =>
        node.moduleType === FlowNodeTypeEnum.datasetSearchNode && Array.isArray(node.quoteList)
          ? node.quoteList
          : []
      )
    : getCitedQuotesFromResponses({
        value: chatData.value,
        responseData: flowResponses
      });

  const allowedExternalMap = new Map<string, SearchDataResponseQuoteListItemType>();
  for (const quote of candidateQuotes) {
    if (!quote?.isExternalDataset || !quote.id) continue;
    const normalizedId = normalizeEntityId(quote.id);
    if (!allowedExternalMap.has(normalizedId)) {
      allowedExternalMap.set(normalizedId, quote);
    }
  }

  const verified: VerifiedExternalQuoteChunkLocator[] = [];
  for (const rawQuoteId of quoteIds) {
    const normalizedId = normalizeEntityId(rawQuoteId);
    const matched = allowedExternalMap.get(normalizedId);
    if (!matched || !matched.datasetId) {
      return Promise.reject(ChatErrEnum.unAuthChat);
    }

    const metadata =
      matched.metadata && typeof matched.metadata === 'object'
        ? (matched.metadata as Record<string, unknown>)
        : undefined;
    const remoteChunkId =
      typeof metadata?.remoteChunkId === 'string' && metadata.remoteChunkId.trim()
        ? metadata.remoteChunkId.trim()
        : undefined;

    verified.push({
      quoteId: rawQuoteId,
      datasetId: normalizeEntityId(String(matched.datasetId)),
      ...(matched.remoteDocumentId ? { documentId: matched.remoteDocumentId } : {}),
      ...(remoteChunkId ? { remoteChunkId } : {}),
      ...(getExternalTargetFingerprint(matched)
        ? { expectedTargetFingerprint: getExternalTargetFingerprint(matched) }
        : {}),
      chunkIndex: matched.chunkIndex,
      sourceName: matched.sourceName
    });
  }

  return verified;
};
