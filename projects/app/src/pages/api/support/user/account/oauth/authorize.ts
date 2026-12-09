import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import {
  GetOAuthAuthorizeQuerySchema,
  GetOAuthAuthorizeResponseSchema,
  type GetOAuthAuthorizeQuery,
  type GetOAuthAuthorizeResponse
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { assertSessionRequestOrigin } from '@fastgpt/service/support/user/session/http';
import { oauthService } from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

async function handler(
  req: ApiRequestProps<undefined, GetOAuthAuthorizeQuery>,
  res: ApiResponseType
): Promise<GetOAuthAuthorizeResponse> {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    throw new Error(OAuthErrEnum.methodNotAllowed);
  }
  res.setHeader('Cache-Control', 'no-store');
  assertSessionRequestOrigin(req);

  const { userId, teamId, tmbId, isRoot } = await authCert({ req, authToken: true });
  const { query } = parseApiInput({ req, querySchema: GetOAuthAuthorizeQuerySchema });

  const result = await oauthService.getAuthorizeContext({
    clientId: query.client_id,
    redirectUri: query.redirect_uri,
    state: query.state,
    codeChallenge: query.code_challenge,
    codeChallengeMethod: query.code_challenge_method,
    scope: query.scope,
    identity: { userId, teamId, tmbId, isRoot }
  });

  return GetOAuthAuthorizeResponseSchema.parse(result);
}

export default NextAPI(handler);
