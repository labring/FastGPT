import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import {
  ApproveOAuthDeviceBodySchema,
  type ApproveOAuthDeviceBody
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { checkIPRateLimit } from '@fastgpt/service/common/rateLimit/interface/ip';
import { getClientIpFromRequest } from '@fastgpt/service/common/security/clientIp';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { assertSessionRequestOrigin } from '@fastgpt/service/support/user/session/http';
import { oauthService } from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

async function handler(
  req: ApiRequestProps<ApproveOAuthDeviceBody>,
  res: ApiResponseType
): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    throw new Error(OAuthErrEnum.methodNotAllowed);
  }
  res.setHeader('Cache-Control', 'no-store');
  assertSessionRequestOrigin(req);

  if (
    !(await checkIPRateLimit({
      id: 'oauth-device-approve',
      ip: getClientIpFromRequest(req) ?? 'unknown',
      limit: 60,
      seconds: 60
    }))
  ) {
    throw new Error(ERROR_ENUM.tooManyRequest);
  }

  const { userId, teamId, tmbId, isRoot } = await authCert({ req, authToken: true });
  const { body } = parseApiInput({ req, bodySchema: ApproveOAuthDeviceBodySchema });

  await oauthService.approveDeviceCode({
    userCode: body.user_code,
    identity: { userId, teamId, tmbId, isRoot }
  });
}

export default NextAPI(handler);
