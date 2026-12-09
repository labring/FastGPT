import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import {
  ApproveOAuthAuthorizeBodySchema,
  ApproveOAuthAuthorizeResponseSchema,
  type ApproveOAuthAuthorizeBody,
  type ApproveOAuthAuthorizeResponse
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { checkIPRateLimit } from '@fastgpt/service/common/rateLimit/interface/ip';
import { getClientIpFromRequest } from '@fastgpt/service/common/security/clientIp';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { assertSessionRequestOrigin } from '@fastgpt/service/support/user/session/http';
import { oauthService } from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

async function handler(
  req: ApiRequestProps<ApproveOAuthAuthorizeBody>,
  res: ApiResponseType
): Promise<ApproveOAuthAuthorizeResponse> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    throw new Error(OAuthErrEnum.methodNotAllowed);
  }
  res.setHeader('Cache-Control', 'no-store');
  assertSessionRequestOrigin(req);

  if (
    !(await checkIPRateLimit({
      id: 'oauth-authorize-approve',
      ip: getClientIpFromRequest(req) ?? 'unknown',
      limit: 60,
      seconds: 60
    }))
  ) {
    throw new Error(ERROR_ENUM.tooManyRequest);
  }

  const { userId, teamId, tmbId, isRoot } = await authCert({ req, authToken: true });
  const { body } = parseApiInput({ req, bodySchema: ApproveOAuthAuthorizeBodySchema });

  const result = await oauthService.approveAuthorization({
    clientId: body.client_id,
    redirectUri: body.redirect_uri,
    state: body.state,
    codeChallenge: body.code_challenge,
    codeChallengeMethod: body.code_challenge_method,
    scope: body.scope,
    identity: { userId, teamId, tmbId, isRoot }
  });

  return ApproveOAuthAuthorizeResponseSchema.parse(result);
}

export default NextAPI(handler);
