import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE
} from '@fastgpt/global/support/user/oauth/constants';
import {
  ExchangeOAuthTokenBodySchema,
  OAuthTokenResponseSchema,
  type ExchangeOAuthTokenBody
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  getClientIpFromRequest,
  getTrustedClientIpFromRequest
} from '@fastgpt/service/common/security/clientIp';
import { parseSessionDeviceInfo } from '@fastgpt/service/support/user/session/device';
import {
  assertOAuthRateLimit,
  executeOAuthProtocolEndpoint,
  oauthService
} from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

/**
 * RFC 6749 / RFC 8628 标准 Token Endpoint（POST /api/oauth/token）：
 * 同时接受 application/x-www-form-urlencoded 与 application/json，支持 authorization_code / device_code / refresh_token；
 * 拒绝携带浏览器 Cookie 或 Origin 的请求且不下发 Set-Cookie，输出标准 RFC 平铺 JSON 与错误码。
 */
async function handler(
  req: ApiRequestProps<ExchangeOAuthTokenBody>,
  res: ApiResponseType
): Promise<void> {
  await executeOAuthProtocolEndpoint({
    req,
    res,
    method: 'POST',
    rejectBrowserContext: true,
    handler: async () => {
      await assertOAuthRateLimit({
        id: 'oauth-token',
        ip: getTrustedClientIpFromRequest(req),
        limit: 120,
        seconds: 60
      });

      const { body } = parseApiInput({ req, bodySchema: ExchangeOAuthTokenBodySchema });
      const device = parseSessionDeviceInfo(req);
      const ip = getClientIpFromRequest(req);

      const result =
        body.grant_type === OAUTH_GRANT_TYPE_AUTHORIZATION_CODE
          ? await oauthService.exchangeAuthorizationCode({
              clientId: body.client_id,
              code: body.code,
              redirectUri: body.redirect_uri,
              codeVerifier: body.code_verifier,
              ip,
              device
            })
          : body.grant_type === OAUTH_GRANT_TYPE_DEVICE_CODE
            ? await oauthService.exchangeDeviceCode({
                clientId: body.client_id,
                deviceCode: body.device_code,
                ip,
                device
              })
            : await oauthService.exchangeRefreshToken({
                clientId: body.client_id,
                refreshToken: body.refresh_token,
                scope: body.scope
              });

      return OAuthTokenResponseSchema.parse(result);
    }
  });
}

export default NextAPI(handler, { csrf: false });
