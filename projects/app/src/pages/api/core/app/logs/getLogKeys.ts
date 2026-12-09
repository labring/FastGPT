import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { appLogKeysService } from '@fastgpt/service/core/app/logs/logKeysService';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { AppReadChatLogPerVal } from '@fastgpt/global/support/permission/app/constant';
import {
  GetLogKeysQuerySchema,
  GetLogKeysResponseSchema,
  type getLogKeysResponseType
} from '@fastgpt/global/openapi/core/app/log/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps): Promise<getLogKeysResponseType> {
  const {
    query: { appId }
  } = parseApiInput({
    req,
    querySchema: GetLogKeysQuerySchema
  });

  const { teamId, appId: authorizedAppId } = await authApp({
    req,
    authToken: true,
    appId,
    per: AppReadChatLogPerVal
  });

  const logKeys = await appLogKeysService.getLogKeys({
    teamId: String(teamId),
    appId: authorizedAppId
  });

  return GetLogKeysResponseSchema.parse({ logKeys });
}

export default NextAPI(handler);
