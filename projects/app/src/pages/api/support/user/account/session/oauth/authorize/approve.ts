import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  ApproveOAuthAuthorizeResponseSchema,
  GetOAuthAuthorizeQuerySchema,
  type ApproveOAuthAuthorizeResponse,
  type GetOAuthAuthorizeQuery
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getClientIpFromRequest } from '@fastgpt/service/common/security/clientIp';
import {
  assertOAuthRateLimit,
  assertOAuthRequestMethod,
  authOAuthBrowserApproval,
  oauthService
} from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

async function handler(
  req: ApiRequestProps<GetOAuthAuthorizeQuery>,
  res: ApiResponseType
): Promise<ApproveOAuthAuthorizeResponse> {
  assertOAuthRequestMethod({ req, res, method: 'POST' });
  await assertOAuthRateLimit({
    id: 'oauth-authorize-approve',
    ip: getClientIpFromRequest(req),
    limit: 60,
    seconds: 60
  });

  const identity = await authOAuthBrowserApproval(req);
  const { body } = parseApiInput({ req, bodySchema: GetOAuthAuthorizeQuerySchema });

  const result = await oauthService.approveAuthorization({
    clientId: body.client_id,
    redirectUri: body.redirect_uri,
    state: body.state,
    codeChallenge: body.code_challenge,
    codeChallengeMethod: body.code_challenge_method,
    scope: body.scope,
    identity
  });

  return ApproveOAuthAuthorizeResponseSchema.parse(result);
}

export default NextAPI(handler);
