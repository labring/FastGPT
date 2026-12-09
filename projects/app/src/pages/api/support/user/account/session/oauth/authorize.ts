import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  GetOAuthAuthorizeQuerySchema,
  GetOAuthAuthorizeResponseSchema,
  type GetOAuthAuthorizeQuery,
  type GetOAuthAuthorizeResponse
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
  req: ApiRequestProps<undefined, GetOAuthAuthorizeQuery>,
  res: ApiResponseType
): Promise<GetOAuthAuthorizeResponse> {
  assertOAuthRequestMethod({ req, res, method: 'GET' });
  await assertOAuthRateLimit({
    id: 'oauth-authorize-query',
    ip: getClientIpFromRequest(req),
    limit: 60,
    seconds: 60
  });

  const identity = await authOAuthBrowserConsent(req);
  const { query } = parseApiInput({ req, querySchema: GetOAuthAuthorizeQuerySchema });

  const result = await oauthService.getAuthorizeContext({
    clientId: query.client_id,
    redirectUri: query.redirect_uri,
    state: query.state,
    codeChallenge: query.code_challenge,
    codeChallengeMethod: query.code_challenge_method,
    scope: query.scope,
    identity
  });

  return GetOAuthAuthorizeResponseSchema.parse(result);
}

export default NextAPI(handler, { redactQueryParams: ['state', 'code_challenge'] });
