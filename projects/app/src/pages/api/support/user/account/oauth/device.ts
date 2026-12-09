import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import {
  GetOAuthDeviceQuerySchema,
  GetOAuthDeviceResponseSchema,
  type GetOAuthDeviceQuery,
  type GetOAuthDeviceResponse
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { checkIPRateLimit } from '@fastgpt/service/common/rateLimit/interface/ip';
import { getClientIpFromRequest } from '@fastgpt/service/common/security/clientIp';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { assertSessionRequestOrigin } from '@fastgpt/service/support/user/session/http';
import { oauthService } from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

async function handler(
  req: ApiRequestProps<undefined, GetOAuthDeviceQuery>,
  res: ApiResponseType
): Promise<GetOAuthDeviceResponse> {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    throw new Error(OAuthErrEnum.methodNotAllowed);
  }
  res.setHeader('Cache-Control', 'no-store');
  assertSessionRequestOrigin(req);

  if (
    !(await checkIPRateLimit({
      id: 'oauth-device-query',
      ip: getClientIpFromRequest(req) ?? 'unknown',
      limit: 60,
      seconds: 60
    }))
  ) {
    throw new Error(ERROR_ENUM.tooManyRequest);
  }

  const { userId, teamId, tmbId, isRoot } = await authCert({ req, authToken: true });
  const { query } = parseApiInput({ req, querySchema: GetOAuthDeviceQuerySchema });

  const result = await oauthService.getDeviceContext({
    userCode: query.user_code,
    identity: { userId, teamId, tmbId, isRoot }
  });

  return GetOAuthDeviceResponseSchema.parse(result);
}

export default NextAPI(handler);
