import type { NextApiResponse } from 'next';
import { chatInputGuideService } from '@fastgpt/service/core/chat/inputGuide/service';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import {
  QueryChatInputGuideBodySchema,
  QueryChatInputGuideResponseSchema,
  type QueryChatInputGuideResponseType
} from '@fastgpt/global/openapi/core/chat/inputGuide/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';

async function handler(
  req: ApiRequestProps,
  _res: NextApiResponse
): Promise<QueryChatInputGuideResponseType> {
  const { customUid, authProxy, sourceType, sourceId, outLinkAuthData, searchKey } = parseApiInput({
    req,
    bodySchema: QueryChatInputGuideBodySchema
  }).body;

  if (sourceType !== ChatSourceTypeEnum.app) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const { teamId, sourceId: resolvedSourceId } = await authChatTargetCrud({
    customUid,
    authProxy,
    req,
    authToken: true,
    sourceType,
    sourceId,
    outLinkAuthData
  });
  const app = await MongoApp.findOne({ _id: resolvedSourceId, teamId });
  if (!app) {
    return Promise.reject(AppErrEnum.unAuthApp);
  }

  const result = await chatInputGuideService.queryTexts({
    appId: resolvedSourceId,
    searchKey
  });

  return QueryChatInputGuideResponseSchema.parse(result);
}

export default NextAPI(handler);
