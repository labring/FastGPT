import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { assertMCPUrlNotInternal, MCPClient } from '@fastgpt/service/core/app/mcp';
import { getSecretValue } from '@fastgpt/service/common/secret/utils';
import { resolveToolTestHeaderSecret } from '@fastgpt/service/core/app/tool/secretBinding';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { getAppDraftWorkflow } from '@fastgpt/service/core/app/version/controller';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import {
  GetMcpToolsBodySchema,
  GetMcpToolsResponseSchema,
  type GetMcpToolsBodyType,
  type GetMcpToolsResponseType
} from '@fastgpt/global/openapi/core/app/mcpTools/api';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(
  req: ApiRequestProps<GetMcpToolsBodyType>
): Promise<GetMcpToolsResponseType> {
  await authCert({ req, authToken: true });

  const {
    body: { url, appId, nodeId, headerSecret }
  } = parseApiInput({
    req,
    bodySchema: GetMcpToolsBodySchema
  });

  await assertMCPUrlNotInternal(url);

  const resolvedHeaderSecret = await resolveToolTestHeaderSecret({
    kind: 'mcp',
    loadStoredNodes: appId
      ? async () => {
          const { app } = await authApp({
            req,
            authToken: true,
            appId,
            per: WritePermissionVal
          });
          return (await getAppDraftWorkflow(app._id, app)).nodes;
        }
      : undefined,
    nodeId,
    url,
    headerSecret
  });

  const mcpClient = new MCPClient({
    url,
    headers: getSecretValue({
      storeSecret: resolvedHeaderSecret
    })
  });

  const result = await mcpClient.getTools();
  return GetMcpToolsResponseSchema.parse(result);
}

export default NextAPI(handler);
