import { NextAPI } from '@/service/middleware/entry';
import {
  assertCitedQuotesInChatItem,
  authCollectionInChat
} from '@/service/support/permission/auth/chat';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { MongoDatasetData } from '@fastgpt/service/core/dataset/data/schema';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { quoteDataFieldSelector } from '@/service/core/chat/constants';
import { processChatTimeFilter } from '@/service/core/chat/utils';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { getFormatDatasetCiteList } from '@fastgpt/service/core/dataset/data/controller';
import { MongoChatItem } from '@fastgpt/service/core/chat/chatItemSchema';
import {
  GetQuoteBodySchema,
  GetQuoteResponseSchema,
  type GetQuoteResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { buildChatSourceQuery } from '@fastgpt/service/core/chat/source';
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

  // 未授权查看全文时，合并读取 AI 消息时间与引文范围，并与会话集合鉴权并行执行，避免重复查询 chatitems 与额外串行往返。
  const chatItemTime = await (async () => {
    if (!authRes.showFullText && normalizedDatasetDataIds.length > 0) {
      const [{ chatItemTime }] = await Promise.all([
        assertCitedQuotesInChatItem({
          sourceType,
          sourceId: resolvedSourceId,
          chatId: chatId!,
          chatItemDataId,
          collectionIds: normalizedCollectionIds,
          datasetDataIds: normalizedDatasetDataIds,
          includeTime: true
        }),
        authCollectionInChat({
          sourceType,
          sourceId: resolvedSourceId,
          chatId: chatId!,
          collectionIds: normalizedCollectionIds
        })
      ]);
      return chatItemTime;
    }

    const [chatItem] = await Promise.all([
      MongoChatItem.findOne(
        {
          ...buildChatSourceQuery({ sourceType, sourceId: resolvedSourceId }),
          chatId,
          dataId: chatItemDataId
        },
        'time'
      ).lean(),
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
    return chatItem.time;
  })();

  const list = await MongoDatasetData.find(
    { _id: { $in: normalizedDatasetDataIds }, collectionId: { $in: normalizedCollectionIds } },
    quoteDataFieldSelector
  ).lean();

  const formatPreviewUrlList = await getFormatDatasetCiteList(list, {
    datasetIds: Array.from(new Set(list.map((item) => String(item.datasetId)).filter(Boolean)))
  });
  const quoteList = processChatTimeFilter(
    formatPreviewUrlList,
    chatItemTime ?? new Date(Number.NaN)
  );

  return GetQuoteResponseSchema.parse(quoteList);
}

export default NextAPI(handler);
