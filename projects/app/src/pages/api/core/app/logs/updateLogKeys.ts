import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { appLogKeysService } from '@fastgpt/service/core/app/logs/logKeysService';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import {
  UpdateLogKeysBodySchema,
  UpdateLogKeysResponseSchema,
  type updateLogKeysResponseType
} from '@fastgpt/global/openapi/core/app/log/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps): Promise<updateLogKeysResponseType> {
  const {
    body: { appId, logKeys }
  } = parseApiInput({
    req,
    bodySchema: UpdateLogKeysBodySchema
  });

  const { teamId, appId: authorizedAppId } = await authApp({
    req,
    authToken: true,
    appId,
    per: WritePermissionVal
  });

  await appLogKeysService.updateLogKeys({
    teamId: String(teamId),
    appId: authorizedAppId,
    logKeys
  });

  return UpdateLogKeysResponseSchema.parse(undefined);
}

export default NextAPI(handler);
