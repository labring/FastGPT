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
import { isMaskedSecretValue } from '@fastgpt/global/common/secret/utils';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { decodeMcpToolSetNodesFromStorage } from '@fastgpt/service/core/app/jsonSchemaStorage';
import {
  assertMcpCredentialTargetUnchanged,
  parseSavedMcpToolSetSecretConfig,
  resolveClientHeaderSecret
} from '@fastgpt/service/core/app/tool/secretConfig';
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
    if (app.type !== AppTypeEnum.mcpToolSet) {
      throw new UserConfigError('Saved headerSecret can only be resolved from an MCP toolset app');
    }

    const latestVersion = await getAppLatestVersion(app._id, app);
    const decodedNodes = decodeMcpToolSetNodesFromStorage(latestVersion.nodes);
    const savedToolSet = parseSavedMcpToolSetSecretConfig(decodedNodes[0]?.toolConfig?.mcpToolSet);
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

  return RunMcpToolResponseSchema.parse(await mcpClient.toolCall({ toolName, params }));
}

export default NextAPI(handler);
