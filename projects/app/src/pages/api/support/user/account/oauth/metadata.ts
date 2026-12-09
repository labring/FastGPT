import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  OAuthMetadataResponseSchema,
  type OAuthMetadataResponse
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import {
  assertOAuthRequestMethod,
  oauthService,
  resolveOAuthPublicBaseUrl
} from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

async function handler(req: ApiRequestProps, res: ApiResponseType): Promise<OAuthMetadataResponse> {
  assertOAuthRequestMethod({ req, res, method: 'GET' });
  const metadata = oauthService.getMetadata({
    publicBaseUrl: resolveOAuthPublicBaseUrl(req)
  });
  return OAuthMetadataResponseSchema.parse(metadata);
}

// 元数据为公开只读发现端点，关闭浏览器 CSRF 校验避免已登录浏览器直访报错。
export default NextAPI(handler, { csrf: false });
