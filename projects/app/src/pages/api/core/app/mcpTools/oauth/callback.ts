import type { ApiRequestProps, NextApiResponse } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import { authAppByTmbId } from '@fastgpt/service/support/permission/app/auth';
import {
  McpOAuthCallbackQuerySchema,
  type McpOAuthCallbackQueryType
} from '@fastgpt/global/openapi/core/app/mcpTools/oauth';
import {
  McpOAuthErrorCodeEnum,
  normalizeMcpOAuthClientMode,
  type McpOAuthErrorCode
} from '@fastgpt/global/core/app/tool/mcpTool/oauth';
import { decryptSecretValue } from '@fastgpt/service/common/secret/utils';
import {
  McpOAuthApiError,
  assertMcpOAuthBindCookie,
  assertMcpOAuthEnabled,
  assertMcpOAuthOriginAllowed,
  assertMcpOAuthRateLimit,
  buildMcpOAuthCallbackRedirect,
  clearMcpOAuthBindCookie,
  consumeMcpOAuthState,
  createMcpOAuthApiHandler,
  exchangeMcpOAuthAuthorizationCode,
  getMcpOAuthClientIp,
  getMcpOAuthRouteConfig,
  getMcpToolSetVersionDoc,
  getNodeMcpToolSet,
  markMcpOAuthStateDowngraded,
  normalizeIssuer,
  normalizeMcpResource,
  parseMcpOAuthState,
  resolveMcpOAuthNode,
  serializeMcpOAuthBindCookie,
  sha256Hex,
  startMcpOAuthAuthorization,
  updateMcpOAuthNodeFields
} from '@fastgpt/service/core/app/mcpOAuth';

/**
 * GET /api/core/app/mcpTools/oauth/callback。
 *
 * `csrf:false`：AS 302 回来的请求没有 `fastgpt-web-request` 头。
 * state 解密前失败 → JSON；解密后失败 → 固定详情页 302。
 *
 * 自动降级：`clientSource=cimd` 且 AS 以非用户拒绝类错误（invalid_client /
 * invalid_request / unauthorized_client）重定向回来时，服务端立即用 DCR 再
 * start 一次并 302 到新的授权 URL，用户无感。`access_denied`、DCR、已降级
 * 过或 manual 模式一律按固定错误码返回，不降级。
 */

/** 只有「换 client 来源可能解决」的授权错误才触发自动降级。 */
const MCP_OAUTH_DOWNGRADABLE_CALLBACK_ERRORS = new Set([
  'invalid_client',
  'invalid_request',
  'unauthorized_client'
]);

/** 回调错误的稳定映射；未列出的 AS 错误沿用既有 `access_denied`。 */
const MCP_OAUTH_CALLBACK_ERROR_CODES: Record<string, McpOAuthErrorCode> = {
  access_denied: McpOAuthErrorCodeEnum.accessDenied,
  invalid_client: McpOAuthErrorCodeEnum.clientRejected,
  unauthorized_client: McpOAuthErrorCodeEnum.clientRejected
};

const isMcpOAuthDowngradableCallbackError = (error: string) =>
  MCP_OAUTH_DOWNGRADABLE_CALLBACK_ERRORS.has(error);

const getMcpOAuthCallbackErrorCode = (error: string) =>
  MCP_OAUTH_CALLBACK_ERROR_CODES[error] ?? McpOAuthErrorCodeEnum.accessDenied;

async function handler(req: ApiRequestProps<any>, res: NextApiResponse) {
  assertMcpOAuthEnabled();
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).end();
  }

  const config = getMcpOAuthRouteConfig();
  await assertMcpOAuthRateLimit('callback-ip', {
    ip: getMcpOAuthClientIp(req)
  });

  const query = (req.query ?? {}) as Partial<McpOAuthCallbackQueryType>;
  if (!query.state) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.stateMissing, {
      message: 'OAuth callback is missing state'
    });
  }

  const parsedQuery = McpOAuthCallbackQuerySchema.safeParse(query);
  if (!parsedQuery.success) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.stateInvalid, {
      message: 'OAuth callback query is invalid'
    });
  }
  const callbackQuery = parsedQuery.data;

  assertMcpOAuthOriginAllowed({
    origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
    feDomain: config.feDomain
  });

  // 解密失败时没有可信 appId，直接返回 JSON 400。
  const payload = parseMcpOAuthState(callbackQuery.state);
  await assertMcpOAuthRateLimit('callback-app', { appId: payload.appId });

  const redirectError = (error: unknown) => {
    const code =
      error instanceof McpOAuthApiError ? error.oauthCode : McpOAuthErrorCodeEnum.internalError;
    return finishRedirect({ res, payload, success: false, code });
  };

  try {
    const record = await consumeMcpOAuthState({
      stateHash: sha256Hex(payload.n)
    });
    assertMcpOAuthBindCookie({
      cookieHeader: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
      appId: payload.appId,
      bindCookieHash: record.bindCookieHash
    });

    // 二次鉴权：完全使用 state 中的 tmbId/appId，不信任 query。
    let app: Awaited<ReturnType<typeof authAppByTmbId>>['app'];
    try {
      ({ app } = await authAppByTmbId({
        tmbId: payload.tmbId,
        appId: payload.appId,
        per: ManagePermissionVal
      }));
    } catch (error) {
      throw new McpOAuthApiError(McpOAuthErrorCodeEnum.stateContextChanged, {
        message: 'OAuth callback member is no longer authorized',
        cause: error
      });
    }

    if (app.type !== AppTypeEnum.mcpToolSet || String(app.teamId) !== payload.teamId) {
      throw new McpOAuthApiError(McpOAuthErrorCodeEnum.stateContextChanged, {
        message: 'OAuth callback app context changed'
      });
    }

    const version = await getMcpToolSetVersionDoc(payload.appId);
    const node = resolveMcpOAuthNode(version, payload.nodeId);
    const toolSet = getNodeMcpToolSet(node);
    if (!toolSet?.url || toolSet.authMode !== 'oauth') {
      throw new McpOAuthApiError(McpOAuthErrorCodeEnum.stateContextChanged, {
        message: 'OAuth toolset node changed'
      });
    }
    if (normalizeMcpResource(toolSet.url) !== payload.resource) {
      throw new McpOAuthApiError(McpOAuthErrorCodeEnum.stateContextChanged, {
        message: 'OAuth toolset URL changed'
      });
    }

    const oauth = toolSet.oauth;
    if (!oauth) {
      throw new McpOAuthApiError(McpOAuthErrorCodeEnum.stateContextChanged, {
        message: 'OAuth configuration is missing'
      });
    }
    if ((oauth.authorizationSeq ?? 0) !== payload.authorizationSeq) {
      throw new McpOAuthApiError(McpOAuthErrorCodeEnum.stateContextChanged, {
        message: 'OAuth authorization attempt changed'
      });
    }
    const pendingClient = record.pendingClient ?? oauth?.client;
    const pendingServer = record.pendingServer ?? oauth?.server;
    if (!pendingClient?.clientId || sha256Hex(pendingClient.clientId) !== payload.clientIdHash) {
      throw new McpOAuthApiError(McpOAuthErrorCodeEnum.stateContextChanged, {
        message: 'OAuth client changed'
      });
    }

    if (callbackQuery.error) {
      // 是否能自动降级：只有 auto + 上一次确实是 CIMD + 该 attempt 未降级过 +
      // 尚未处于 DCR 粘性降级链 + 错误属于「非用户拒绝、换来源可能解决」。
      const recordSource = record.clientSource ?? oauth.clientSource;
      const canDowngrade =
        normalizeMcpOAuthClientMode(oauth.clientMode) === 'auto' &&
        recordSource === 'cimd' &&
        !record.downgradedAt &&
        oauth.autoDcrFallback !== true &&
        isMcpOAuthDowngradableCallbackError(callbackQuery.error);

      if (canDowngrade) {
        // 同一台账最多降级一次；随后强制 DCR 重新 start 并直接 302 到新的授权 URL。
        await markMcpOAuthStateDowngraded({ stateHash: record._id });
        const restarted = await startMcpOAuthAuthorization({
          appId: payload.appId,
          teamId: payload.teamId,
          tmbId: payload.tmbId,
          nodeId: payload.nodeId,
          clientMode: 'auto',
          requestedScope: payload.scope,
          forceDcr: true
        });

        res.setHeader(
          'Set-Cookie',
          serializeMcpOAuthBindCookie({
            appId: payload.appId,
            value: restarted.bindCookieValue,
            feDomain: config.feDomain,
            basePath: config.basePath
          })
        );
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Location', restarted.authorizationUrl);
        return res.status(302).end();
      }

      throw new McpOAuthApiError(getMcpOAuthCallbackErrorCode(callbackQuery.error), {
        message: `Authorization server returned ${callbackQuery.error}`
      });
    }
    if (!callbackQuery.code) {
      throw new McpOAuthApiError(McpOAuthErrorCodeEnum.accessDenied, {
        message: 'Authorization server did not return a code'
      });
    }

    if (callbackQuery.iss && normalizeIssuer(callbackQuery.iss) !== payload.issuer) {
      throw new McpOAuthApiError(McpOAuthErrorCodeEnum.issuerMismatch, {
        message: 'Authorization server issuer does not match state'
      });
    }

    const server = pendingServer;
    if (!server?.tokenEndpoint) {
      throw new McpOAuthApiError(McpOAuthErrorCodeEnum.stateContextChanged, {
        message: 'OAuth server metadata changed'
      });
    }

    const clientSecret = pendingClient.clientSecret
      ? decryptSecretValue(pendingClient.clientSecret)
      : undefined;

    const nextToken = await exchangeMcpOAuthAuthorizationCode({
      tokenEndpoint: server.tokenEndpoint,
      clientId: pendingClient.clientId,
      clientSecret: typeof clientSecret === 'string' ? clientSecret : undefined,
      authMethod: pendingClient.tokenEndpointAuthMethod,
      code: callbackQuery.code,
      redirectUri: payload.redirectUri,
      codeVerifier: payload.codeVerifier,
      resource: payload.resource,
      requestedScope: payload.scope
    });

    const now = Date.now();
    let written = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const latestVersion = await getMcpToolSetVersionDoc(payload.appId);
      const latestNode = resolveMcpOAuthNode(latestVersion, payload.nodeId);
      const latestToolSet = getNodeMcpToolSet(latestNode);
      const latestOAuth = latestToolSet?.oauth;
      if (
        !latestToolSet?.url ||
        normalizeMcpResource(latestToolSet.url) !== payload.resource ||
        (latestOAuth?.authorizationSeq ?? 0) !== payload.authorizationSeq
      ) {
        throw new McpOAuthApiError(McpOAuthErrorCodeEnum.stateContextChanged, {
          message: 'OAuth authorization context changed before token write'
        });
      }

      const result = await updateMcpOAuthNodeFields({
        appId: payload.appId,
        nodeId: payload.nodeId,
        // Refreshes intentionally bump credentialSeq. Re-read it and fence only
        // authorizationSeq/resource so a valid browser callback remains usable.
        expectedCredentialSeq: latestOAuth?.credentialSeq ?? 0,
        expectedAuthorizationSeq: latestOAuth?.authorizationSeq ?? 0,
        set: {
          token: nextToken,
          client: pendingClient,
          clientMode: normalizeMcpOAuthClientMode(record.clientMode ?? latestOAuth?.clientMode),
          ...((record.clientSource ?? latestOAuth?.clientSource)
            ? { clientSource: record.clientSource ?? latestOAuth?.clientSource }
            : {}),
          server: pendingServer,
          issuer: record.issuer,
          resource: record.resource,
          lastError: null,
          authorizedAt: now,
          authorizedBy: payload.tmbId
        },
        unset: ['autoDcrFallback', 'credentialOwner'],
        incrementSeq: true
      });
      if (result.matched) {
        written = true;
        break;
      }
    }

    if (!written) {
      throw new McpOAuthApiError(McpOAuthErrorCodeEnum.tokenPersistFailed, {
        message: 'Failed to persist OAuth token'
      });
    }

    return finishRedirect({ res, payload, success: true });
  } catch (error) {
    return redirectError(error);
  }
}

function finishRedirect({
  res,
  payload,
  success,
  code
}: {
  res: NextApiResponse;
  payload: { appId: string };
  success: boolean;
  code?: string;
}) {
  const config = getMcpOAuthRouteConfig();
  const location = buildMcpOAuthCallbackRedirect({
    feDomain: config.feDomain,
    basePath: config.basePath,
    appId: payload.appId,
    success,
    code
  });

  res.setHeader(
    'Set-Cookie',
    clearMcpOAuthBindCookie({
      appId: payload.appId,
      feDomain: config.feDomain,
      basePath: config.basePath
    })
  );
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Location', location);
  return res.status(302).end();
}

export default NextAPI(createMcpOAuthApiHandler(handler), {
  csrf: false,
  redactQueryParams: ['code', 'state', 'error', 'error_description', 'error_uri']
});
