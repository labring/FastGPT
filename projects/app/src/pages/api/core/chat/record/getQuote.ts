import { NextAPI } from '@/service/middleware/entry';
import { authCollectionInChat } from '@/service/support/permission/auth/chat';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { MongoDatasetData } from '@fastgpt/service/core/dataset/data/schema';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { quoteDataFieldSelector } from '@/service/core/chat/constants';
import { processChatTimeFilter } from '@/service/core/chat/utils';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { getFormatDatasetCiteList } from '@fastgpt/service/core/dataset/data/controller';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import {
  GetQuoteBodySchema,
  GetQuoteResponseSchema,
  type GetQuoteResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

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
      collectionIds: collectionIdList
    })
  ]);
  if (!authRes.chat || !chatItem || !authRes.showCite) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const list = await MongoDatasetData.find(
    { _id: { $in: datasetDataIdList }, collectionId: { $in: collectionIdList } },
    quoteDataFieldSelector
  ).lean();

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
