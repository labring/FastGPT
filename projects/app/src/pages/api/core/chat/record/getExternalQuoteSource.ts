import { NextAPI } from '@/service/middleware/entry';
import { assertExternalQuoteInChatItem } from '@/service/support/permission/auth/chat';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { getExternalDatasetSourceDocument } from '@fastgpt/service/core/dataset/externalDataset/service';
import {
  GetExternalQuoteSourceBodySchema,
  GetExternalQuoteSourceResponseSchema,
  type GetExternalQuoteSourceResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps): Promise<GetExternalQuoteSourceResponseType> {
  const {
    customUid,
    authProxy,
    sourceType,
    sourceId,
    chatId,
    chatItemDataId,
    outLinkAuthData,
    datasetId,
    documentId,
    quoteId,
    page,
    pageSize
  } = parseApiInput({ req, bodySchema: GetExternalQuoteSourceBodySchema }).body;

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

  if (!authRes.chat || !authRes.showCite || !authRes.showFullText) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const verifiedQuote = await assertExternalQuoteInChatItem({
    sourceType,
    sourceId: authRes.sourceId,
    chatId,
    chatItemDataId,
    datasetId,
    documentId,
    quoteId
  });

  const result = await getExternalDatasetSourceDocument({
    teamId: authRes.teamId,
    tmbId: authRes.tmbId,
    datasetId,
    documentId,
    expectedTargetFingerprint: verifiedQuote.externalTargetFingerprint,
    remoteChunkId: verifiedQuote.remoteChunkId,
    chunkIndex: verifiedQuote.chunkIndex,
    page,
    pageSize
  });

  return GetExternalQuoteSourceResponseSchema.parse(result);
}

export default NextAPI(handler);
