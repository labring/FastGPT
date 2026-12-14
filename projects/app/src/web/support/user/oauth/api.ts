import { GET, POST } from '@/web/common/api/request';
import { OAUTH_BROWSER_API_PATH } from '@fastgpt/global/support/user/oauth/constants';
import type {
  ApproveOAuthAuthorizeResponse,
  ApproveOAuthDeviceBody,
  GetOAuthAuthorizeQuery,
  GetOAuthAuthorizeResponse,
  GetOAuthDeviceResponse
} from '@fastgpt/global/openapi/support/user/account/oauth/api';

export const getOAuthAuthorizeContext = (params: GetOAuthAuthorizeQuery) =>
  GET<GetOAuthAuthorizeResponse>({
    url: `${OAUTH_BROWSER_API_PATH}/authorize`,
    params,
    config: { maxQuantity: 1 }
  });

export const approveOAuthAuthorize = (data: GetOAuthAuthorizeQuery) =>
  POST<ApproveOAuthAuthorizeResponse>({
    url: `${OAUTH_BROWSER_API_PATH}/authorize/approve`,
    data
  });

export const getOAuthDeviceContext = (userCode: string) =>
  GET<GetOAuthDeviceResponse>({
    url: `${OAUTH_BROWSER_API_PATH}/device`,
    params: { user_code: userCode },
    config: { maxQuantity: 1 }
  });

export const approveOAuthDevice = (data: ApproveOAuthDeviceBody) =>
  POST<void>({
    url: `${OAUTH_BROWSER_API_PATH}/device/approve`,
    data
  });
