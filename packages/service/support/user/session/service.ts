import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { isUserStatusAllowedForAuth } from '@fastgpt/global/support/user/utils';
import type { NodeHttpRequest, NodeHttpResponse } from '../../../types/http';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { getLogger, LogCategories } from '../../../common/logger';
import { withUserLock } from '../lock';
import {
  activateUserRelatedTeams,
  delUserAllSession,
  delUserSession,
  getSessionCredentialTime,
  isSessionPasswordStale,
  rekeyUserSession,
  sessionTokenCache,
  userSessionTokenService
} from './index';
import type { LogoutSessionScope } from '@fastgpt/global/openapi/support/user/account/session/api';
import { assertUserCanLogin } from '../account/cancellation/guard';
import { authCert, clearCookie } from '../../permission/auth/common';
import { isNativeSessionTransport, readRequestSessionCredentials } from './http';

/**
 * 按 Cookie 优先于 Header 且单通道不交叉的原则提取会话双凭证；
 * Header 通道的会话刷新/退出要求显式原生传输（无 Origin / Cookie），避免网页端混入 Header 通道。
 */
export const readSessionCredentials = (req: NodeHttpRequest) => {
  const credentials = readRequestSessionCredentials(req);
  const native = isNativeSessionTransport(req);
  if (credentials.channel === 'header' && !native) {
    throw new Error(SessionErrEnum.refreshInvalid);
  }
  return { native, ...credentials };
};

/** 复核账号、活跃团队成员及团队状态；供会话续约与 OAuth 授权复用单一事实源。 */
export const findActiveSessionAccount = async (identity: {
  userId: string;
  teamId: string;
  tmbId: string;
  isRoot: boolean;
  credentialTime?: number;
}) => {
  const { userId, teamId, tmbId, isRoot, credentialTime } = identity;
  const [user, member, team] = await Promise.all([
    injectRepo(UserRepoToken).findSessionIdentityById({ id: userId }),
    injectRepo(TeamMemberRepoToken).findActiveAvatarByIdentity({
      id: String(tmbId),
      userId: String(userId),
      teamId: String(teamId)
    }),
    injectRepo(TeamRepoToken).existsActiveById({ id: teamId })
  ]);

  if (
    !user ||
    (credentialTime !== undefined &&
      isSessionPasswordStale(credentialTime, user.passwordUpdateTime)) ||
    !isUserStatusAllowedForAuth(user.status) ||
    !member ||
    !team ||
    (isRoot && user.username !== 'root')
  ) {
    return null;
  }

  return {
    username: user.username,
    ...(member.avatar ? { avatar: member.avatar } : {})
  };
};

/** 校验账户与绑定团队仍有效；pending 注销允许进入账户自助页面，finalizing 不可续约。 */
export const refreshUserSession = async ({
  refreshToken,
  accessToken
}: {
  refreshToken: string;
  accessToken?: string;
}) => {
  const identity = await userSessionTokenService.verifyRefresh(refreshToken);
  return withUserLock(identity.userId, async ({ assertValid }) => {
    const data = await userSessionTokenService.verifyRefresh(refreshToken);
    const account = await findActiveSessionAccount({
      ...data,
      credentialTime: getSessionCredentialTime(data)
    });
    if (!account) {
      await sessionTokenCache.delete(data.sessionId);
      throw new Error(SessionErrEnum.revoked);
    }
    if (!data.isRoot) await assertUserCanLogin(data.userId);
    assertValid();
    const refreshed = await userSessionTokenService.refresh({
      refreshToken,
      accessToken,
      currentData: data
    });
    void activateUserRelatedTeams(data.userId);
    return refreshed;
  });
};

/** 持有用户锁时调用。其他设备撤销失败时由续期和换签兜底，当前设备换签失败仍须上抛。 */
export const rekeyAfterPasswordChange = async ({
  userId,
  sessionId,
  passwordUpdateTime
}: {
  userId: string;
  sessionId: string;
  passwordUpdateTime: Date;
}) => {
  try {
    await delUserAllSession(userId, [sessionId]);
  } catch (error) {
    getLogger(LogCategories.MODULE.USER.ACCOUNT).warn(
      'Could not revoke all sessions after password change',
      { userId, error }
    );
  }
  return rekeyUserSession({ sessionId, passwordUpdateTime });
};

/** 退出登录在用户锁内重新认证；默认仅撤销当前设备会话（scope='current'），传 'all' 时全设备下线。 */
export const logoutUserSessions = async ({
  req,
  res,
  scope = 'current'
}: {
  req: NodeHttpRequest;
  res: NodeHttpResponse;
  scope?: LogoutSessionScope;
}) => {
  try {
    const { refreshToken } = readSessionCredentials(req);
    const authenticate = async (): Promise<{ userId: string; sessionId?: string }> => {
      if (refreshToken) {
        const data = await userSessionTokenService.authRefreshForRevocation(refreshToken);
        return { userId: data.userId, sessionId: data.sessionId };
      }
      const cert = await authCert({ req, authToken: true, allowAccountCancellation: true });
      return { userId: cert.userId, sessionId: cert.sessionId ?? cert.session?.sessionId };
    };
    const identity = await authenticate();
    const userId = identity.userId;
    await withUserLock(userId, async ({ assertValid }) => {
      const verified = await authenticate();
      assertValid();
      if (scope === 'all') {
        await delUserAllSession(userId);
      } else {
        if (!verified.sessionId) {
          throw new Error(SessionErrEnum.accessInvalid);
        }
        await delUserSession(verified.sessionId);
      }
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : error;
    if (
      reason !== ERROR_ENUM.unAuthorization &&
      !Object.values(SessionErrEnum).includes(reason as SessionErrEnum)
    )
      throw error;
  } finally {
    clearCookie(res, req);
    res.setHeader('Cache-Control', 'no-store');
  }
};
