import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  CreateOAuthDeviceCodeBodySchema,
  CreateOAuthDeviceCodeResponseSchema,
  type CreateOAuthDeviceCodeBody,
  type CreateOAuthDeviceCodeResponse
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getTrustedClientIpFromRequest } from '@fastgpt/service/common/security/clientIp';
import {
  assertOAuthRateLimit,
  assertOAuthRequestMethod,
  oauthService,
  resolveOAuthPublicBaseUrl
} from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

async function handler(
  req: ApiRequestProps<CreateOAuthDeviceCodeBody>,
  res: ApiResponseType
): Promise<CreateOAuthDeviceCodeResponse> {
  assertOAuthRequestMethod({ req, res, method: 'POST' });
  await assertOAuthRateLimit({
    id: 'oauth-device-code',
    ip: getTrustedClientIpFromRequest(req),
    limit: 30,
    seconds: 60
  });

  const { body } = parseApiInput({ req, bodySchema: CreateOAuthDeviceCodeBodySchema });
  const result = await oauthService.createDeviceCode({
    clientId: body.client_id,
    scope: body.scope,
    publicBaseUrl: resolveOAuthPublicBaseUrl(req)
  });

  return CreateOAuthDeviceCodeResponseSchema.parse(result);
}

export default NextAPI(handler);
