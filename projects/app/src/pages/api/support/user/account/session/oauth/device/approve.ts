import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  ApproveOAuthDeviceBodySchema,
  type ApproveOAuthDeviceBody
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
  req: ApiRequestProps<ApproveOAuthDeviceBody>,
  res: ApiResponseType
): Promise<void> {
  assertOAuthRequestMethod({ req, res, method: 'POST' });
  await assertOAuthRateLimit({
    id: 'oauth-device-approve',
    ip: getClientIpFromRequest(req),
    limit: 60,
    seconds: 60
  });

  const identity = await authOAuthBrowserApproval(req);
  const { body } = parseApiInput({ req, bodySchema: ApproveOAuthDeviceBodySchema });

  await oauthService.approveDeviceCode({
    userCode: body.user_code,
    identity
  });
}

export default NextAPI(handler);
