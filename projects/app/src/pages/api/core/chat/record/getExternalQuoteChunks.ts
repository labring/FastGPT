import { NextAPI } from '@/service/middleware/entry';
import { assertExternalQuotesForChunksInChatItem } from '@/service/support/permission/auth/chat';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { getExternalDatasetSourceChunks } from '@fastgpt/service/core/dataset/externalDataset/service';
import {
  GetExternalQuoteChunksBodySchema,
  GetExternalQuoteChunksResponseSchema,
  type GetExternalQuoteChunksResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps): Promise<GetExternalQuoteChunksResponseType> {
  const {
    customUid,
    authProxy,
    sourceType,
    sourceId,
    chatId,
    chatItemDataId,
    outLinkAuthData,
    quoteIds
  } = parseApiInput({ req, bodySchema: GetExternalQuoteChunksBodySchema }).body;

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

  if (!authRes.chat || !authRes.showCite) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const verifiedQuotes = await assertExternalQuotesForChunksInChatItem({
    sourceType,
    sourceId: authRes.sourceId,
    chatId,
    chatItemDataId,
    quoteIds,
    allowAllQuoteList: Boolean(authRes.showFullText)
  });

  const result = await getExternalDatasetSourceChunks({
    teamId: authRes.teamId,
    tmbId: authRes.tmbId,
    items: verifiedQuotes
  });

  return GetExternalQuoteChunksResponseSchema.parse(result);
}

export default NextAPI(handler);
