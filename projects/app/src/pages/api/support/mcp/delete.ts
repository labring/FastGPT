import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authMcp } from '@fastgpt/service/support/permission/mcp/auth';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  McpDeleteQuerySchema,
  McpDeleteResponseSchema,
  type McpDeleteResponseType
} from '@fastgpt/global/openapi/support/mcpServer/api';

async function handler(req: ApiRequestProps): Promise<McpDeleteResponseType> {
  const { id } = parseApiInput({ req, querySchema: McpDeleteQuerySchema }).query;

  const { teamId } = await authMcp({
    req,
    authToken: true,
    authApiKey: true,
    mcpId: id,
    per: WritePermissionVal
  });

  await injectRepo(McpKeyRepoToken).deleteById({ id, teamId });

  return McpDeleteResponseSchema.parse(undefined);
}

export default NextAPI(handler);
