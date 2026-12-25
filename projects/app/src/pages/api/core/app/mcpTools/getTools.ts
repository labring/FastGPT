import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { assertMCPUrlNotInternal, MCPClient } from '@fastgpt/service/core/app/mcp';
import { getSecretValue } from '@fastgpt/service/common/secret/utils';
import {
  GetMcpToolsBodySchema,
  GetMcpToolsResponseSchema,
  type GetMcpToolsBodyType,
  type GetMcpToolsResponseType
} from '@fastgpt/global/openapi/core/app/mcpTools/api';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import {
  getAppDraftWorkflow,
  getAppLatestVersion
} from '@fastgpt/service/core/app/version/controller';
import { decodeMcpToolSetNodesFromStorage } from '@fastgpt/service/core/app/jsonSchemaStorage';
import {
  parseSavedMcpToolSetSecretConfig,
  resolveMcpToolHeaderSecret
} from '@fastgpt/service/core/app/tool/toolSetSecrets';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';

async function handler(
  req: ApiRequestProps<GetMcpToolsBodyType>
): Promise<GetMcpToolsResponseType> {
  await authCert({ req, authToken: true });

  const {
    body: { appId, nodeId, url, headerSecret }
  } = parseApiInput({
    req,
    bodySchema: GetMcpToolsBodySchema
  });

  await assertMCPUrlNotInternal(url);

  const effectiveHeaderSecret = await resolveMcpToolHeaderSecret({
    headerSecret,
    appId,
    url,
    onUnresolvedMask: 'throw',
    loadSavedToolSet: async (targetAppId) => {
      const { app } = await authApp({
        req,
        authToken: true,
        appId: targetAppId,
        per: WritePermissionVal
      });
      if (nodeId) {
        const draftWorkflow = await getAppDraftWorkflow(app._id, app);
        const node = draftWorkflow.nodes.find((item) => item.nodeId === nodeId);
        return parseSavedMcpToolSetSecretConfig(node?.toolConfig?.mcpToolSet);
      }
      if (app.type !== AppTypeEnum.mcpToolSet) {
        throw new UserConfigError('nodeId is required when resolving inline MCP toolset secrets');
      }
      const latestVersion = await getAppLatestVersion(app._id, app);
      const decodedNodes = decodeMcpToolSetNodesFromStorage(latestVersion.nodes);
      return parseSavedMcpToolSetSecretConfig(decodedNodes[0]?.toolConfig?.mcpToolSet);
    }
  });

  const mcpClient = new MCPClient({
    url,
    headers: getSecretValue({
      storeSecret: effectiveHeaderSecret
    })
  });

  const result = await mcpClient.getTools();
  return GetMcpToolsResponseSchema.parse(result);
}

export default NextAPI(handler);
