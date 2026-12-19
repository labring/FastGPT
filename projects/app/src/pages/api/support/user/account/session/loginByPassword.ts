import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  LoginByPasswordBodySchema,
  type LoginByPasswordBodyType,
  type LoginVerificationRequiredResponseType
} from '@fastgpt/global/openapi/support/user/account/login/api';
import { passwordVerificationService } from '@fastgpt/service/support/user/account/verification/password/service';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { NextAPI } from '@/service/middleware/entry';
import {
  assertPasswordLoginUser,
  completePasswordLogin,
  finishPasswordLogin
} from '@fastgpt/service/support/user/account/login/service';
import {
  createLoginChallenge,
  isLoginContactUsername,
  isLoginVerificationEnabled,
  resolveLoginVerification
} from '@fastgpt/service/support/user/account/login/verification/service';
import { assertUserPasswordAvailable } from '@fastgpt/service/support/user/account/password/service';
import { injectRepo } from '@fastgpt/dal/db/container';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamSubscriptionRepoToken } from '@fastgpt/dal/db/repos/teamSubscription/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import { withUserLock } from '@fastgpt/service/support/user/lock';

type LoginByPasswordHandlerResponse =
  | Awaited<ReturnType<typeof finishPasswordLogin>>
  | LoginVerificationRequiredResponseType;

/**
 * 验证密码和预登录码后，按开关及账号联系方式决定直接登录或创建二次验证 Challenge。
 * Challenge 阶段只消费预登录材料，不创建 Session、Cookie 或登录成功副作用。
 */
async function handler(
  req: ApiRequestProps<LoginByPasswordBodyType>,
  res: ApiResponseType
): Promise<LoginByPasswordHandlerResponse> {
  const { username, password, code, language, fastgpt_sem } = parseApiInput({
    req,
    bodySchema: LoginByPasswordBodySchema
  }).body;

  const loginVerification = await (async () => {
    // 先做无 IO 的用户名判断，再读开关，避免普通用户名登录也查一次配置
    if (!isLoginContactUsername(username)) return;
    if (!(await isLoginVerificationEnabled())) return;
    return resolveLoginVerification({ username });
  })();

  const userIdForLock = await injectRepo(UserRepoToken).findIdByUsername({ username });
  const userIdForPolicy = userIdForLock ?? undefined;

  const runLogin = () =>
    passwordVerificationService.withVerifiedCredentials(
      {
        username,
        password,
        code,
        purpose: 'login',
        // 验证码材料先在事务内确认，再执行账号策略守卫；这样受限账号不会绕过
        // 登录频率限制和验证码门槛，同时不会通过密码正确性暴露账号分类。
        beforeFindUserByCredentials: ({ username, tx }) =>
          assertUserPasswordAvailable(username, { userId: userIdForPolicy, tx })
      },
      async ({ user, tx }) => {
        if (loginVerification?.status === 'supported') {
          await assertPasswordLoginUser({ user, tx });
          return createLoginChallenge({
            userId: String(user._id),
            username: user.username,
            channel: loginVerification.channel,
            target: loginVerification.target,
            language,
            fastgpt_sem,
            tx
          });
        }

        return completePasswordLogin({
          user,
          username,
          language,
          fastgpt_sem,
          tx
        });
      },
      {
        repos: [
          UserRepoToken,
          UserAccountRepoToken,
          TeamRepoToken,
          TeamMemberRepoToken,
          MemberGroupRepoToken,
          GroupMemberRepoToken,
          OrgRepoToken,
          OrgMemberRepoToken,
          ResourcePermissionRepoToken,
          TeamSubscriptionRepoToken
        ]
      }
    );

  const loginResult = userIdForLock
    ? await withUserLock(userIdForLock, runLogin)
    : await runLogin();

  if ('status' in loginResult) {
    return loginResult;
  }

  return finishPasswordLogin({
    ...loginResult,
    username,
    req,
    res
  });
}

export default NextAPI(handler);
