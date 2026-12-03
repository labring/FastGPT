import { POST } from '@/web/common/api/request';
import { hashStr } from '@fastgpt/global/common/string/tools';
import type {
  CreatePasswordVerificationBody,
  CreatePasswordVerificationResponse,
  PasswordAuthorizationBody,
  PasswordAuthorizationResponse
} from '@fastgpt/global/openapi/support/user/account/password/api';

export const createPasswordVerification = (body: CreatePasswordVerificationBody) =>
  POST<CreatePasswordVerificationResponse>({
    url: '/proApi/support/user/account/password/verification/create',
    data: body
  });

export const authorizePasswordChange = (body: PasswordAuthorizationBody) =>
  POST<PasswordAuthorizationResponse>({
    url: '/proApi/support/user/account/password/authorization',
    data: body
  });

/** 沿用现有登录协议，只向服务端提交新密码的 SHA-256 摘要和一次性改密 Session。 */
export const updatePassword = ({
  newPassword,
  passwordChangeSession
}: {
  newPassword: string;
  passwordChangeSession: string;
}) =>
  POST<void>({
    url: '/support/user/account/password/update',
    data: {
      newPsw: hashStr(newPassword),
      passwordChangeSession
    }
  });

/** 开源版 root 改密：没有商业版认证服务，改为向专用端点提交旧密码和新密码摘要。 */
export const updateRootPassword = ({
  oldPassword,
  newPassword
}: {
  oldPassword?: string;
  newPassword: string;
}) =>
  POST<void>({
    url: '/support/user/account/password/updateRoot',
    data: {
      ...(oldPassword ? { oldPsw: hashStr(oldPassword) } : {}),
      newPsw: hashStr(newPassword)
    }
  });

export const activateAccount = ({ newPassword }: { newPassword: string }) =>
  POST<void>({
    url: '/support/user/account/password/activate',
    data: {
      newPsw: hashStr(newPassword)
    }
  });
