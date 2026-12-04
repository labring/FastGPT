import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  ActivateAccountBodySchema,
  type ActivateAccountBody
} from '@fastgpt/global/openapi/support/user/account/password/api';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getPasswordLoginMinuteLimitCount } from '@fastgpt/service/common/system/constants';
import { assertPasswordUpdateRateLimit } from '@fastgpt/service/common/rateLimit/interface/accountVerification';
import { authCert, setCookie } from '@fastgpt/service/support/permission/auth/common';
import {
  assertUserPasswordAvailable,
  activateAccount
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

/** 未激活账号首次设置密码；该入口不校验旧密码，也不限制其他 API 的使用。 */
async function handler(
  req: ApiRequestProps<ActivateAccountBody>,
  res: ApiResponseType
): Promise<IssuedSessionCredentials> {
  const { body } = parseApiInput({ req, bodySchema: ActivateAccountBodySchema });
  const { userId, sessionId, tmbId, teamId } = await authCert({
    req,
    authToken: true
  });
  if (!sessionId) return Promise.reject(ERROR_ENUM.unAuthorization);

  await assertPasswordUpdateRateLimit({
    account: userId,
    // 与验证码 create/consume 限流共用 helper：运行期只读实例配置
    limit: getPasswordLoginMinuteLimitCount()
  });

  const credentials = await withUserLock(userId, async () => {
    const user = await injectRepo(UserRepoToken).findUsernameById({ id: userId });
    if (!user) throw new Error('Failed to activate account');
    await assertUserPasswordAvailable(user.username, { userId: String(user._id) });

    const passwordUpdateTime = await activateAccount({
      userId,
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
