import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { OAuthMetadataResponseSchema } from '@fastgpt/global/openapi/support/user/account/oauth/api';
import {
  executeOAuthProtocolEndpoint,
  oauthService,
  resolveOAuthPublicBaseUrl
} from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

/**
 * RFC 8414 唯一标准发现端点（由 next.config.ts 从 /.well-known/oauth-authorization-server 路由）：
 * 直接输出顶层平铺 JSON，不包 FastGPT 信封。
 */
async function handler(req: ApiRequestProps, res: ApiResponseType): Promise<void> {
  await executeOAuthProtocolEndpoint({
    req,
    res,
    method: 'GET',
    handler: () =>
      OAuthMetadataResponseSchema.parse(
        oauthService.getMetadata({
          publicBaseUrl: resolveOAuthPublicBaseUrl(req)
        })
      )
  });
}

export default NextAPI(handler, { csrf: false });
