import type { ApiRequestProps, NextApiResponse } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  McpOAuthStatusQuerySchema,
  McpOAuthStatusResponseSchema
} from '@fastgpt/global/openapi/core/app/mcpTools/oauth';
import {
  McpOAuthApiError,
  McpOAuthErrorCodeEnum,
  assertMcpOAuthEnabled,
  createMcpOAuthApiHandler,
  deriveMcpOAuthStatus,
  getMcpToolSetVersionDoc,
  getNodeMcpToolSet,
  resolveMcpOAuthCredentialContext,
  resolveMcpOAuthNode,
  sendMcpOAuthJson
} from '@fastgpt/service/core/app/mcpOAuth';
import { MongoMcpOAuthState } from '@fastgpt/service/core/app/mcpOAuth/schema';

/**
 * GET /api/core/app/mcpTools/oauth/status。
 *
 * 只读投影：不发起任何网络请求、不返回 token/secret。
 */
async function handler(req: ApiRequestProps<any>, res: NextApiResponse) {
  assertMcpOAuthEnabled();
  const {
    query: { appId: requestedAppId, nodeId }
  } = parseApiInput({ req, querySchema: McpOAuthStatusQuerySchema });

  const { app } = await authApp({
    req,
    authToken: true,
    appId: requestedAppId,
    per: ReadPermissionVal
  });
  if (app.type !== AppTypeEnum.mcpToolSet) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.notToolset, {
      message: 'App is not an MCP toolset'
    });
  }

  const appId = String(app._id);
  const version = await getMcpToolSetVersionDoc(appId);
  const node = resolveMcpOAuthNode(version, nodeId);
  const toolSet = getNodeMcpToolSet(node);
  if (!toolSet) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.nodeNotFound, {
      message: 'MCP toolset config was not found'
    });
  }

  const now = Date.now();
  const hasPendingState = !!(await MongoMcpOAuthState.exists({
    appId,
    nodeId: node.nodeId,
    consumedAt: { $exists: false },
    expiresAt: { $gt: new Date(now) }
  }));

  let statusToolSet = toolSet;
  let statusOAuth = toolSet.oauth;
  if (toolSet.oauth?.credentialOwner) {
    try {
      const credentialContext = await resolveMcpOAuthCredentialContext({
        appId,
        nodeId: node.nodeId,
        version,
        node,
        toolSet
      });
      statusToolSet = credentialContext.toolSet;
      statusOAuth = credentialContext.oauth;
    } catch (error) {
      if (
        !(error instanceof McpOAuthApiError) ||
        (error.oauthCode !== McpOAuthErrorCodeEnum.reauthRequired &&
          error.oauthCode !== McpOAuthErrorCodeEnum.appMissing &&
          error.oauthCode !== McpOAuthErrorCodeEnum.notToolset &&
          error.oauthCode !== McpOAuthErrorCodeEnum.nodeNotFound)
      ) {
        throw error;
      }
    }
  }

  const status = deriveMcpOAuthStatus({
    authMode: statusToolSet.authMode ?? 'headers',
    toolSet: statusToolSet,
    oauth: statusOAuth,
    hasPendingState,
    now
  });

  return sendMcpOAuthJson({
    res,
    status: 200,
    body: McpOAuthStatusResponseSchema.parse(status)
  });
}

export default NextAPI(createMcpOAuthApiHandler(handler));
