import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import {
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE
} from '@fastgpt/global/support/user/oauth/constants';
import {
  ExchangeOAuthTokenBodySchema,
  ExchangeOAuthTokenResponseSchema,
  type ExchangeOAuthTokenBody,
  type ExchangeOAuthTokenResponse
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { checkIPRateLimit } from '@fastgpt/service/common/rateLimit/interface/ip';
import { getClientIpFromRequest } from '@fastgpt/service/common/security/clientIp';
import { isNativeSessionTransport } from '@fastgpt/service/support/user/session/http';
import { parseSessionDeviceInfo } from '@fastgpt/service/support/user/session/device';
import { oauthService } from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

/**
 * OAuth 换票接口（仅原生 Header 通道）：
 * 拒绝任何携带浏览器 Cookie 或 Origin 的请求，不下发 Set-Cookie，
 * 以 CLI 自身请求头解析设备信息与 IP 归属，签发独立双令牌 Session。
 */
async function handler(
  req: ApiRequestProps<ExchangeOAuthTokenBody>,
  res: ApiResponseType
): Promise<ExchangeOAuthTokenResponse> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    throw new Error(OAuthErrEnum.methodNotAllowed);
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');

  if (!isNativeSessionTransport(req)) {
    throw new Error(OAuthErrEnum.transportRequired);
  }

  const clientIp = getClientIpFromRequest(req);
  if (
    !(await checkIPRateLimit({
      id: 'oauth-token',
      ip: clientIp ?? 'unknown',
      limit: 120,
      seconds: 60
    }))
  ) {
    throw new Error(ERROR_ENUM.tooManyRequest);
  }

  const { body } = parseApiInput({ req, bodySchema: ExchangeOAuthTokenBodySchema });
  const device = parseSessionDeviceInfo(req);

  const result =
    body.grant_type === OAUTH_GRANT_TYPE_AUTHORIZATION_CODE
      ? await oauthService.exchangeAuthorizationCode({
          clientId: body.client_id,
          code: body.code,
          redirectUri: body.redirect_uri,
          codeVerifier: body.code_verifier,
          source: body.source,
          ip: clientIp,
          device
        })
      : body.grant_type === OAUTH_GRANT_TYPE_DEVICE_CODE
        ? await oauthService.exchangeDeviceCode({
            clientId: body.client_id,
            deviceCode: body.device_code,
            source: body.source,
            ip: clientIp,
            device
          })
        : (() => {
            throw new Error(OAuthErrEnum.unsupportedGrantType);
          })();

  return ExchangeOAuthTokenResponseSchema.parse(result);
}

export default NextAPI(handler);
