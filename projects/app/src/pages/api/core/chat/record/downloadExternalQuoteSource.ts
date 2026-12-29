import { NextAPI } from '@/service/middleware/entry';
import { assertExternalQuoteInChatItem } from '@/service/support/permission/auth/chat';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { type ApiRequestProps } from '@fastgpt/next/type';
import type { NextApiResponse } from 'next';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { getContentDisposition } from '@fastgpt/global/common/file/tools';
import { downloadExternalDatasetSourceDocument } from '@fastgpt/service/core/dataset/externalDataset/service';
import { sanitizeOutLinkError } from '@fastgpt/service/core/workflow/transport/errors';
import { DownloadExternalQuoteSourceBodySchema } from '@fastgpt/global/openapi/core/chat/record/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

const SAFE_MIME_TYPE_REGEX = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

const resolveSafeDownloadMimeType = (mimeType?: string): string => {
  const normalized = mimeType?.split(';')[0]?.trim() || '';
  return SAFE_MIME_TYPE_REGEX.test(normalized) ? normalized : 'application/octet-stream';
};

async function handler(req: ApiRequestProps, res: NextApiResponse) {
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
    quoteId
  } = parseApiInput({ req, bodySchema: DownloadExternalQuoteSourceBodySchema }).body;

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

  if (!authRes.chat || !authRes.showCite || !authRes.showFullText || !authRes.canDownloadSource) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const isOutLink =
    authRes.authType === AuthUserTypeEnum.outLink || Boolean(outLinkAuthData?.shareId);

  let verifiedQuote: Awaited<ReturnType<typeof assertExternalQuoteInChatItem>>;
  let downloaded: Awaited<ReturnType<typeof downloadExternalDatasetSourceDocument>>;
  try {
    verifiedQuote = await assertExternalQuoteInChatItem({
      sourceType: authRes.sourceType,
      sourceId: authRes.sourceId,
      chatId,
      chatItemDataId,
      datasetId,
      documentId,
      quoteId
    });

    downloaded = await downloadExternalDatasetSourceDocument({
      teamId: authRes.teamId,
      tmbId: authRes.tmbId,
      datasetId,
      documentId,
      expectedTargetFingerprint: verifiedQuote.externalTargetFingerprint
    });
  } catch (error) {
    throw isOutLink ? sanitizeOutLinkError(error) : error;
  }

  const filename =
    downloaded.filename || verifiedQuote.sourceName || `${downloaded.documentId}.bin`;
  res.setHeader('Content-Type', resolveSafeDownloadMimeType(downloaded.mimeType));
  res.setHeader('Content-Disposition', getContentDisposition({ filename, type: 'attachment' }));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Length', String(downloaded.buffer.byteLength));
  res.status(200).end(downloaded.buffer);
  return;
}

export default NextAPI(handler);

export const config = {
  api: {
    responseLimit: false
  }
};
