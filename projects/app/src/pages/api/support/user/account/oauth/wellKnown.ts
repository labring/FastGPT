import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { OAuthMetadataResponseSchema } from '@fastgpt/global/openapi/support/user/account/oauth/api';
import {
  assertOAuthRequestMethod,
  oauthService,
  resolveOAuthPublicBaseUrl
} from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

/**
 * RFC 8414 标准发现端点（由 next.config.ts 从 /.well-known/oauth-authorization-server 重写）：
 * 直接输出顶层平铺 JSON，不包 FastGPT 统一响应信封，便于标准 OAuth 客户端直接消费。
 */
async function handler(req: ApiRequestProps, res: ApiResponseType): Promise<void> {
  assertOAuthRequestMethod({ req, res, method: 'GET' });
  const metadata = OAuthMetadataResponseSchema.parse(
    oauthService.getMetadata({
      publicBaseUrl: resolveOAuthPublicBaseUrl(req)
    })
  );
  res.status(200).json(metadata);
}

export default NextAPI(handler, { csrf: false });
