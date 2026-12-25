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
import { isMaskedSecretValue } from '@fastgpt/global/common/secret/utils';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import {
  getAppDraftWorkflow,
  getAppLatestVersion
} from '@fastgpt/service/core/app/version/controller';
import { decodeMcpToolSetNodesFromStorage } from '@fastgpt/service/core/app/jsonSchemaStorage';
import {
  assertMcpCredentialTargetUnchanged,
  parseSavedMcpToolSetSecretConfig,
  resolveClientHeaderSecret
} from '@fastgpt/service/core/app/tool/secretConfig';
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

  const hasMaskedHeaderSecret = Boolean(
    headerSecret && Object.values(headerSecret).some(isMaskedSecretValue)
  );
  const effectiveHeaderSecret = await (async () => {
    if (!headerSecret) return undefined;
    if (!hasMaskedHeaderSecret) {
      return resolveClientHeaderSecret({
        headerSecret,
        onUnresolvedMask: 'throw'
      }).resolved;
    }

    if (!appId) {
      throw new UserConfigError('appId is required when reusing saved headerSecret');
    }

    const { app } = await authApp({
      req,
      authToken: true,
      appId,
      per: WritePermissionVal
    });

    const rawSavedToolSet = await (async () => {
      if (nodeId) {
        const draftWorkflow = await getAppDraftWorkflow(app._id, app);
        const node = draftWorkflow.nodes.find((item) => item.nodeId === nodeId);
        return node?.toolConfig?.mcpToolSet;
      }
      if (app.type !== AppTypeEnum.mcpToolSet) {
        throw new UserConfigError('nodeId is required when resolving inline MCP toolset secrets');
      }
      const latestVersion = await getAppLatestVersion(app._id, app);
      const decodedNodes = decodeMcpToolSetNodesFromStorage(latestVersion.nodes);
      return decodedNodes[0]?.toolConfig?.mcpToolSet;
    })();

    const savedToolSet = parseSavedMcpToolSetSecretConfig(rawSavedToolSet);
    if (!savedToolSet) {
      throw new UserConfigError('Saved MCP toolset configuration not found');
    }

    const { resolved, usedStoredSecret } = resolveClientHeaderSecret({
      headerSecret,
      previousHeaderSecret: savedToolSet.headerSecret,
      onUnresolvedMask: 'throw'
    });

    if (usedStoredSecret) {
      assertMcpCredentialTargetUnchanged({
        savedUrl: savedToolSet.url,
        targetUrl: url
      });
    }

    return resolved;
  })();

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
