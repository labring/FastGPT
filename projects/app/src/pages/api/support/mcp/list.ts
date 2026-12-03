import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { injectRepo } from '@fastgpt/dal/db/container';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import {
  McpListResponseSchema,
  type McpListResponseType
} from '@fastgpt/global/openapi/support/mcpServer/api';

async function handler(
  req: ApiRequestProps,
  _res: ApiResponseType<any>
): Promise<McpListResponseType> {
  const { teamId, tmbId, isRoot } = await authUserPer({
    req,
    authToken: true,
    authApiKey: true
  });

  const list = await injectRepo(McpKeyRepoToken).listByScope({
    teamId,
    ...(isRoot ? {} : { tmbId })
  });

  return McpListResponseSchema.parse(list);
}

export default NextAPI(handler);
