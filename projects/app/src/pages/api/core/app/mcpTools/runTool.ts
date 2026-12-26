import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { assertMCPUrlNotInternal, MCPClient } from '@fastgpt/service/core/app/mcp';
import { getSecretValue } from '@fastgpt/service/common/secret/utils';
import {
  RunMcpToolBodySchema,
  RunMcpToolResponseSchema,
  type RunMcpToolBodyType,
  type RunMcpToolResponseType
} from '@fastgpt/global/openapi/core/app/mcpTools/api';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { decodeMcpToolSetNodesFromStorage } from '@fastgpt/service/core/app/jsonSchemaStorage';
import {
  parseSavedMcpToolSetSecretConfig,
  resolveMcpToolHeaderSecret
} from '@fastgpt/service/core/app/tool/toolSetSecrets';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';

async function handler(req: ApiRequestProps<RunMcpToolBodyType>): Promise<RunMcpToolResponseType> {
  await authCert({ req, authToken: true });

  const {
    body: { appId, url, toolName, headerSecret, params }
  } = parseApiInput({
    req,
    bodySchema: RunMcpToolBodySchema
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
      if (app.type !== AppTypeEnum.mcpToolSet) {
        throw new UserConfigError(
          'Saved headerSecret can only be resolved from an MCP toolset app'
        );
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

  return RunMcpToolResponseSchema.parse(await mcpClient.toolCall({ toolName, params }));
}

export default NextAPI(handler);
