import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  UpdatePasswordBodySchema,
  type UpdatePasswordBody
} from '@fastgpt/global/openapi/support/user/account/password/api';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getPasswordLoginMinuteLimitCount } from '@fastgpt/service/common/system/constants';
import { assertPasswordUpdateRateLimit } from '@fastgpt/service/common/rateLimit/interface/accountVerification';
import { authCert, setCookie } from '@fastgpt/service/support/permission/auth/common';
import {
  assertUserPasswordAvailable,
  updatePassword
} from '@fastgpt/service/support/user/account/password/service';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { rekeyAfterPasswordChange } from '@fastgpt/service/support/user/session/service';
import { withUserLock } from '@fastgpt/service/support/user/lock';
import {
  IssuedSessionCredentialsSchema,
  type IssuedSessionCredentials
} from '@fastgpt/global/support/user/session/type';
import { getPublicSessionCredentials } from '@fastgpt/service/support/user/session/http';
import { NextAPI } from '@/service/middleware/entry';

/** 使用当前登录 Session 和一次性改密 Session 更新密码，并仅保留发起请求的 Session。 */
async function handler(
  req: ApiRequestProps<UpdatePasswordBody>,
  res: ApiResponseType
): Promise<IssuedSessionCredentials> {
  const { body } = parseApiInput({ req, bodySchema: UpdatePasswordBodySchema });
  const { userId, sessionId, tmbId, teamId } = await authCert({
    req,
    authToken: true
  });
  if (!sessionId) return Promise.reject(ERROR_ENUM.unAuthorization);

  await assertPasswordUpdateRateLimit({
    account: userId,
    // 与验证码 create/consume 限流共用 helper：实例配置权威、缺省回落 env
    limit: getPasswordLoginMinuteLimitCount()
  });

  const credentials = await withUserLock(userId, async () => {
    // 开启 SSO 禁用密码策略后，受限 SSO 用户不允许继续维护平台密码。
    const user = await injectRepo(UserRepoToken).findUsernameById({ id: userId });
    if (!user) throw new Error('Failed to update password');
    await assertUserPasswordAvailable(user.username, { userId: String(user._id) });

    const passwordUpdateTime = await updatePassword({
      sessionId: body.passwordChangeSession,
      userId,
      loginSessionId: sessionId,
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
