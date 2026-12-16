import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { ChatRoleEnum, type ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import { getChatItemResponseData } from '@fastgpt/service/core/chat/nodeResponseStorage';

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
    sourceId: String(sourceId),
    chatId,
    collectionIds: collectionIds.map(String)
  });

  if (isAuthorized) {
    return;
  }
  return Promise.reject(DatasetErrEnum.unAuthDatasetFile);
};

/**
 * 收集单条 AI 消息节点响应树中实际向用户展示引用的 `(collectionId, id)` 集合。
 * 仅读取各节点 `quoteList` 并递归子响应；刻意排除 `retrievalResults`，防止关闭全文权限时泄露未引用分片。
 */
export const getCitedQuoteKeysInChatItem = async ({
  sourceType,
  sourceId,
  chatId,
  chatItemDataId
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  chatItemDataId: string;
}): Promise<{ allowedKeys: Set<string>; allowedDataIds: Set<string> }> => {
  const normalizedSourceId = String(sourceId);
  const chatData = await injectRepo(ChatItemRepoToken).findAiInlineResponseByDataId({
    sourceType,
    sourceId: normalizedSourceId,
    chatId,
    dataId: chatItemDataId
  });

  const allowedKeys = new Set<string>();
  const allowedDataIds = new Set<string>();
  if (chatData?.obj !== ChatRoleEnum.AI) {
    return { allowedKeys, allowedDataIds };
  }

  const hasInlineResponseData = Object.prototype.hasOwnProperty.call(chatData, 'responseData');
  const flowResponses = await getChatItemResponseData({
    sourceType,
    sourceId: normalizedSourceId,
    chatId,
    chatItemDataId,
    fallbackResponseData: hasInlineResponseData
      ? (chatData.responseData as ChatHistoryItemResType[] | null | undefined) || []
      : undefined
  });

  const collectFromNodes = (nodes: ChatHistoryItemResType[]) => {
    for (const node of nodes) {
      if (Array.isArray(node.quoteList)) {
        for (const quote of node.quoteList) {
          if (quote?.id && quote?.collectionId) {
            const colId = String(quote.collectionId);
            const quoteId = String(quote.id);
            allowedKeys.add(`${colId}:${quoteId}`);
            allowedDataIds.add(quoteId);
          }
        }
      }
      for (const field of childrenResponseFields) {
        const children = node[field];
        if (Array.isArray(children) && children.length > 0) {
          collectFromNodes(children);
        }
      }
    }
  };

  collectFromNodes(flowResponses);
  return { allowedKeys, allowedDataIds };
};

/**
 * 在未开启“显示全文（showFullText）”时，校验待读取的 `datasetDataIds` 是否全部属于该条 AI 消息实际引用的分片。
 */
export const assertCitedQuotesInChatItem = async ({
  sourceType,
  sourceId,
  chatId,
  chatItemDataId,
  collectionIds,
  datasetDataIds
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  chatItemDataId: string;
  collectionIds: string[];
  datasetDataIds: string[];
}) => {
  if (datasetDataIds.length === 0) return;

  const { allowedKeys } = await getCitedQuoteKeysInChatItem({
    sourceType,
    sourceId,
    chatId,
    chatItemDataId
  });
  const normalizedCollectionIds = collectionIds.map(String);

  const isAllCited = datasetDataIds.every((dataId) => {
    const normalizedDataId = String(dataId);
    return normalizedCollectionIds.some((colId) => allowedKeys.has(`${colId}:${normalizedDataId}`));
  });

  if (!isAllCited) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }
};
