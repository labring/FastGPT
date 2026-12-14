import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  GetOAuthDeviceQuerySchema,
  GetOAuthDeviceResponseSchema,
  type GetOAuthDeviceQuery,
  type GetOAuthDeviceResponse
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getClientIpFromRequest } from '@fastgpt/service/common/security/clientIp';
import {
  assertOAuthRateLimit,
  assertOAuthRequestMethod,
  authOAuthBrowserConsent,
  oauthService
} from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

async function handler(
  req: ApiRequestProps<undefined, GetOAuthDeviceQuery>,
  res: ApiResponseType
): Promise<GetOAuthDeviceResponse> {
  assertOAuthRequestMethod({ req, res, method: 'GET' });
  await assertOAuthRateLimit({
    id: 'oauth-device-query',
    ip: getClientIpFromRequest(req),
    limit: 60,
    seconds: 60
  });

  const identity = await authOAuthBrowserConsent(req);
  const { query } = parseApiInput({ req, querySchema: GetOAuthDeviceQuerySchema });

  const result = await oauthService.getDeviceContext({
    userCode: query.user_code,
    identity
  });

  return GetOAuthDeviceResponseSchema.parse(result);
}

export default NextAPI(handler, { redactQueryParams: ['user_code'] });
