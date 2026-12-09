import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import {
  CreateOAuthDeviceCodeBodySchema,
  CreateOAuthDeviceCodeResponseSchema,
  type CreateOAuthDeviceCodeBody,
  type CreateOAuthDeviceCodeResponse
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { checkIPRateLimit } from '@fastgpt/service/common/rateLimit/interface/ip';
import { getClientIpFromRequest } from '@fastgpt/service/common/security/clientIp';
import { oauthService, resolveOAuthPublicBaseUrl } from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

async function handler(
  req: ApiRequestProps<CreateOAuthDeviceCodeBody>,
  res: ApiResponseType
): Promise<CreateOAuthDeviceCodeResponse> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    throw new Error(OAuthErrEnum.methodNotAllowed);
  }
  res.setHeader('Cache-Control', 'no-store');

  const clientIp = getClientIpFromRequest(req);
  if (
    !(await checkIPRateLimit({
      id: 'oauth-device-code',
      ip: clientIp ?? 'unknown',
      limit: 30,
      seconds: 60
    }))
  ) {
    throw new Error(ERROR_ENUM.tooManyRequest);
  }

  const { body } = parseApiInput({ req, bodySchema: CreateOAuthDeviceCodeBodySchema });
  const result = await oauthService.createDeviceCode({
    clientId: body.client_id,
    scope: body.scope,
    source: body.source,
    clientIp,
    publicBaseUrl: resolveOAuthPublicBaseUrl(req)
  });

  return CreateOAuthDeviceCodeResponseSchema.parse(result);
}

export default NextAPI(handler);
