import {
  isProVersion,
  getPasswordLoginMinuteLimitCount
} from '@fastgpt/service/common/system/constants';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  UpdateRootPasswordBodySchema,
  type UpdateRootPasswordBody
} from '@fastgpt/global/openapi/support/user/account/password/api';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { UserError } from '@fastgpt/global/common/error/utils';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { assertPasswordUpdateRateLimit } from '@fastgpt/service/common/rateLimit/interface/accountVerification';
import { authCert, setCookie } from '@fastgpt/service/support/permission/auth/common';
import { updateRootPassword } from '@fastgpt/service/support/user/account/password/service';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { rekeyAfterPasswordChange } from '@fastgpt/service/support/user/session/service';
import { withUserLock } from '@fastgpt/service/support/user/lock';
import {
  IssuedSessionCredentialsSchema,
  type IssuedSessionCredentials
} from '@fastgpt/global/support/user/session/type';
import { getPublicSessionCredentials } from '@fastgpt/service/support/user/session/http';
import { NextAPI } from '@/service/middleware/entry';

/**
 * 开源版专用：仅允许已登录的 root 账号通过校验旧密码更新自身密码，并仅保留发起请求的 Session。
 * 商业版（isPlus）的 root 与普通用户均走标准认证改密接口 `/support/user/account/password/update`。
 */
async function handler(
  req: ApiRequestProps<UpdateRootPasswordBody>,
  res: ApiResponseType
): Promise<IssuedSessionCredentials> {
  const { body } = parseApiInput({ req, bodySchema: UpdateRootPasswordBodySchema });
  const { userId, sessionId, tmbId, teamId, isRoot } = await authCert({
    req,
    authToken: true
  });
  if (!sessionId || !isRoot || isProVersion()) {
    return Promise.reject(ERROR_ENUM.unAuthorization);
  }

  await assertPasswordUpdateRateLimit({
    account: userId,
    // 与验证码 create/consume 限流共用 helper：运行期只读实例配置
    limit: getPasswordLoginMinuteLimitCount()
  });

  const credentials = await withUserLock(userId, async () => {
    const user = await injectRepo(UserRepoToken).findPasswordCheckById({ id: userId });
    if (!user || user.username !== 'root') {
      return Promise.reject(ERROR_ENUM.unAuthorization);
    }

    const needsOldPassword = user.hasPassword;
    if (needsOldPassword && !body.oldPsw) {
      throw new UserError(UserErrEnum.oldPasswordError);
    }

    const passwordUpdateTime = await updateRootPassword({
      userId,
      oldPassword: needsOldPassword ? body.oldPsw : undefined,
      newPassword: body.newPsw
    });

    const credentials = await rekeyAfterPasswordChange({ userId, sessionId, passwordUpdateTime });
    setCookie({ res, credentials, req });
    return credentials;
  });

  void addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.CHANGE_PASSWORD,
    params: {}
  });
  return IssuedSessionCredentialsSchema.parse(getPublicSessionCredentials(credentials, req));
}

export default NextAPI(handler);
