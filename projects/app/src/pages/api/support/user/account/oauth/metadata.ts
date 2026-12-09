import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import {
  OAuthMetadataResponseSchema,
  type OAuthMetadataResponse
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { oauthService, resolveOAuthPublicBaseUrl } from '@fastgpt/service/support/user/oauth';
import { NextAPI } from '@/service/middleware/entry';

async function handler(req: ApiRequestProps, res: ApiResponseType): Promise<OAuthMetadataResponse> {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    throw new Error(OAuthErrEnum.methodNotAllowed);
  }
  res.setHeader('Cache-Control', 'no-store');
  const metadata = oauthService.getMetadata({
    publicBaseUrl: resolveOAuthPublicBaseUrl(req)
  });
  return OAuthMetadataResponseSchema.parse(metadata);
}

export default NextAPI(handler);
