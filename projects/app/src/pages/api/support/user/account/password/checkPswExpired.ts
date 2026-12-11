import { injectRepo } from '@fastgpt/dal/db/container';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { checkPswExpired } from '@/service/support/user/account/password';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import type { CheckPswExpiredResponseType } from '@fastgpt/global/openapi/support/user/account/password/api';
import { getUserPasswordAvailability } from '@fastgpt/service/support/user/account/password/service';

async function handler(
  req: ApiRequestProps,
  _res: ApiResponseType
): Promise<CheckPswExpiredResponseType> {
  const { userId, isRoot } = await authCert({ req, authToken: true });

  // root 不参与用户密码过期策略。
  if (isRoot) return false;

  const user = await injectRepo(UserRepoToken).findPasswordCheckById({ id: userId });

  if (
    !user ||
    !(await getUserPasswordAvailability(user.username, { userId })) ||
    !user.hasPassword
  ) {
    return false;
  }

  return checkPswExpired({ updateTime: user.passwordUpdateTime });
}

export default NextAPI(handler);
