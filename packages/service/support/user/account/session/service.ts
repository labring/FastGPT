import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import type { NodeHttpRequest, NodeHttpResponse } from '../../../../types/http';
import { MongoUser } from '../../schema';
import { MongoTeam } from '../../team/teamSchema';
import { MongoTeamMember } from '../../team/teamMemberSchema';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { withUserLock } from '../../lock';
import { delUserAllSession, sessionTokenCache, userSessionTokenService } from '../../session';
import { assertUserCanLogin } from '../cancellation/guard';
import { authCert, clearCookie } from '../../../permission/auth/common';
import { isNativeSessionTransport, readRequestSessionCredentials } from '../../session/http';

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

/** 校验账户与绑定团队仍有效；pending 注销允许进入账户自助页面，finalizing 不可续约。 */
export const refreshUserSession = async ({
  refreshToken,
  accessToken
}: {
  refreshToken: string;
  accessToken?: string;
}) => {
  const identity = await userSessionTokenService.verifyRefresh(refreshToken);
  return withUserLock({ userId: identity.userId, waitTimeoutMs: 8000 }, async ({ assertValid }) => {
    const data = await userSessionTokenService.verifyRefresh(refreshToken);
    const [user, member, team] = await Promise.all([
      MongoUser.findById(data.userId, 'username status').lean(),
      MongoTeamMember.findOne(
        {
          _id: data.tmbId,
          userId: data.userId,
          teamId: data.teamId,
          status: TeamMemberStatusEnum.active
        },
        '_id'
      ).lean(),
      MongoTeam.findOne({ _id: data.teamId, deleteTime: null }, '_id').lean()
    ]);
    if (
      !user ||
      user.status === UserStatusEnum.forbidden ||
      !member ||
      !team ||
      (data.isRoot && user.username !== 'root')
    ) {
      await sessionTokenCache.delete(data.sessionId);
      throw new Error(SessionErrEnum.revoked);
    }
    if (!data.isRoot) await assertUserCanLogin(data.userId);
    assertValid();
    return userSessionTokenService.refresh({ refreshToken, accessToken });
  });
};

/** 全设备退出在用户锁内重新认证，确保撤销与并发改密/切团队串行执行。 */
export const logoutUserSessions = async ({
  req,
  res
}: {
  req: NodeHttpRequest;
  res: NodeHttpResponse;
}) => {
  try {
    const { refreshToken } = readSessionCredentials(req);
    const authenticate = () =>
      refreshToken
        ? userSessionTokenService.authRefreshForRevocation(refreshToken)
        : authCert({ req, authToken: true, allowAccountCancellation: true });
    const identity = await authenticate();
    const userId = identity.userId;
    await withUserLock({ userId, waitTimeoutMs: 8000 }, async ({ assertValid }) => {
      await authenticate();
      assertValid();
      await delUserAllSession(userId);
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
