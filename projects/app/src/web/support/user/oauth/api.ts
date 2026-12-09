import { GET, POST } from '@/web/common/api/request';
import type {
  ApproveOAuthAuthorizeBody,
  ApproveOAuthAuthorizeResponse,
  ApproveOAuthDeviceBody,
  GetOAuthAuthorizeQuery,
  GetOAuthAuthorizeResponse,
  GetOAuthDeviceResponse
} from '@fastgpt/global/openapi/support/user/account/oauth/api';

export const getOAuthAuthorizeContext = (params: GetOAuthAuthorizeQuery) =>
  GET<GetOAuthAuthorizeResponse>({
    url: '/support/user/account/oauth/authorize',
    params,
    config: { maxQuantity: 1 }
  });

export const approveOAuthAuthorize = (data: ApproveOAuthAuthorizeBody) =>
  POST<ApproveOAuthAuthorizeResponse>({
    url: '/support/user/account/oauth/authorize/approve',
    data
  });

export const getOAuthDeviceContext = (userCode: string) =>
  GET<GetOAuthDeviceResponse>({
    url: '/support/user/account/oauth/device',
    params: { user_code: userCode },
    config: { maxQuantity: 1 }
  });

export const approveOAuthDevice = (data: ApproveOAuthDeviceBody) =>
  POST<void>({
    url: '/support/user/account/oauth/device/approve',
    data
  });
