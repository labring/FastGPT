import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  CreateOAuthDeviceCodeBodySchema,
  CreateOAuthDeviceCodeResponseSchema,
  type CreateOAuthDeviceCodeBody
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getTrustedClientIpFromRequest } from '@fastgpt/service/common/security/clientIp';
import {
  assertOAuthRateLimit,
  executeOAuthProtocolEndpoint,
  oauthService,
  resolveOAuthPublicBaseUrl
} from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

/**
 * RFC 8628 Device Authorization Endpoint（POST /api/oauth/device/code）：
 * 同时接受 application/x-www-form-urlencoded 与 application/json，返回标准 RFC 8628 平铺 JSON。
 */
async function handler(
  req: ApiRequestProps<CreateOAuthDeviceCodeBody>,
  res: ApiResponseType
): Promise<void> {
  await executeOAuthProtocolEndpoint({
    req,
    res,
    method: 'POST',
    handler: async () => {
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
  });
}

export default NextAPI(handler, { csrf: false });
