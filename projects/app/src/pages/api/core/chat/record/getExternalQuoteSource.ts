import { NextAPI } from '@/service/middleware/entry';
import { assertExternalQuoteInChatItem } from '@/service/support/permission/auth/chat';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { getExternalDatasetSourceDocument } from '@fastgpt/service/core/dataset/externalDataset/service';
import { sanitizeOutLinkError } from '@fastgpt/service/core/workflow/transport/errors';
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

  const isOutLink =
    authRes.authType === AuthUserTypeEnum.outLink || Boolean(outLinkAuthData?.shareId);

  try {
    const verifiedQuote = await assertExternalQuoteInChatItem({
      sourceType: authRes.sourceType,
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
      chunkId: verifiedQuote.chunkId,
      canDownloadSource: authRes.canDownloadSource,
      chunkIndex: verifiedQuote.chunkIndex,
      page,
      pageSize
    });

    return GetExternalQuoteSourceResponseSchema.parse(result);
  } catch (error) {
    throw isOutLink ? sanitizeOutLinkError(error) : error;
  }
}

export default NextAPI(handler);
