import { NextAPI } from '@/service/middleware/entry';
import {
  assertCitedQuotesInChatItem,
  authCollectionInChat
} from '@/service/support/permission/auth/chat';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { processChatTimeFilter } from '@/service/core/chat/utils';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { getFormatDatasetCiteList } from '@fastgpt/service/core/dataset/data/controller';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import {
  GetQuoteBodySchema,
  GetQuoteResponseSchema,
  type GetQuoteResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';

async function handler(req: ApiRequestProps): Promise<GetQuoteResponseType> {
  const {
    customUid,
    authProxy,
    sourceType,
    sourceId,
    chatId,
    chatItemDataId,
    outLinkAuthData,
    collectionIdList,
    datasetDataIdList
  } = parseApiInput({ req, bodySchema: GetQuoteBodySchema }).body;

  const authRes = await authChatTargetCrud({
    customUid,
    authProxy,
    req,
    authToken: true,
    authApiKey: true,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData
  });
  const resolvedSourceId = authRes.sourceId;

  if (!authRes.chat || !authRes.showCite) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  if (
    datasetDataIdList.some((id) => !isValidEntityId(id)) ||
    collectionIdList.some((id) => !isValidEntityId(id))
  ) {
    throw new Error('Invalid datasetDataId or collectionId');
  }

  const normalizedDatasetDataIds = datasetDataIdList.map(normalizeEntityId);
  const normalizedCollectionIds = collectionIdList.map(normalizeEntityId);

  const [chatItem] = await Promise.all([
    injectRepo(ChatItemRepoToken).findTimeByDataId({
      sourceType,
      sourceId: resolvedSourceId,
      chatId: chatId ?? '',
      dataId: chatItemDataId
    }),
    authCollectionInChat({
      sourceType,
      sourceId: resolvedSourceId,
      chatId: chatId!,
      collectionIds: normalizedCollectionIds
    })
  ]);
  if (!chatItem) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  // 未授权查看全文时，只允许读取当前消息实际引用的分片，阻止遍历同文档其他分片 ID。
  if (!authRes.showFullText) {
    await assertCitedQuotesInChatItem({
      sourceType,
      sourceId: resolvedSourceId,
      chatId: chatId!,
      chatItemDataId,
      collectionIds: normalizedCollectionIds,
      datasetDataIds: normalizedDatasetDataIds
    });
  }

  const list = await injectRepo(DatasetDataRepoToken).findQuoteItemsByIds({
    ids: normalizedDatasetDataIds,
    collectionIds: normalizedCollectionIds
  });

  const formatPreviewUrlList = await getFormatDatasetCiteList(list, {
    datasetIds: Array.from(new Set(list.map((item) => String(item.datasetId)).filter(Boolean)))
  });
  const quoteList = processChatTimeFilter(
    formatPreviewUrlList,
    chatItem.time ?? new Date(Number.NaN)
  );

  return GetQuoteResponseSchema.parse(quoteList);
}

export default NextAPI(handler);
