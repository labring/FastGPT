import { getLogger, LogCategories } from '../../../common/logger';
import { serviceEnv } from '../../../env';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { logInstanceConfigRead } from '../../../common/system/migrationCoverageLog';
import { SessionTokenCache } from '@fastgpt/dal/redis/session/account/sessionToken';
import type { SessionData } from '@fastgpt/dal/redis/session/account/schema';
import { UserSessionTokenService } from './tokenService';
import type {
  SessionCredentials,
  SessionDeviceInfo,
  SessionLifecycle
} from '@fastgpt/global/support/user/session/type';
import type { OAuthSessionMetadata } from '@fastgpt/global/support/user/oauth/type';

const logger = getLogger(LogCategories.MODULE.USER.ACCOUNT);
type SessionType = SessionData;

export const sessionTokenCache = new SessionTokenCache();
export const userSessionTokenService = new UserSessionTokenService({
  cache: sessionTokenCache,
  secret: serviceEnv.AES256_SECRET_KEY
});

/** 枚举用户当前活跃设备会话，刷新辅助 Key 不计入登录数量。 */
const listUserSessions = (userId: string) => sessionTokenCache.listByUser(String(userId));

export const delUserAllSession = async (userId: string, whiteList?: (string | undefined)[]) => {
  // 全设备下线只需 sessionId，不反序列化 value，避免单条脏数据阻断改密/退出/禁用踢人。
  const sessionIds = await sessionTokenCache.listSessionIdsByUser(String(userId));
  const whiteListSet = new Set(whiteList?.filter((item): item is string => Boolean(item)));
  const targetSessionIds = sessionIds.filter((sessionId) => !whiteListSet.has(sessionId));

  await Promise.all(targetSessionIds.map(delUserSession));
};

export const getUserSessionCount = async (userId: string) => {
  const sessionIds = await sessionTokenCache.listSessionIdsByUser(String(userId));
  return sessionIds.length;
};

// 会根据创建时间，删除超出客户端登录限制的 session
const delRedundantSession = async (userId: string) => {
  // 只读实例配置，至少为 1
  let maxSession = getSystemInstanceConfig().security.maxLoginSession;
  logInstanceConfigRead({
    callsite: 'runtime.support.user.session.delRedundantSession',
    fields: [{ path: 'security.maxLoginSession', value: maxSession }]
  });
  if (maxSession < 1) {
    maxSession = 1;
  }

  try {
    const sessions = await listUserSessions(userId);
    if (sessions.length <= maxSession) return;

    // 删除最早创建的会话；损坏记录已由 Cache 在读取时处理。
    sessions.sort((a, b) => a.data.createdAt - b.data.createdAt);
    const redundantSessionIds = sessions
      .slice(0, sessions.length - maxSession)
      .map(({ sessionId }) => sessionId);
    await Promise.all(redundantSessionIds.map(delUserSession));
  } catch (error) {
    logger.warn('Failed to remove redundant sessions', { userId, error });
  }
};

/** 创建会话；调用方必须显式传入账号的 root 身份，避免重签会话时静默丢失管理员权限。 */
export const createUserSession = async ({
  userId,
  teamId,
  tmbId,
  isRoot,
  ip,
  device,
  oauth
}: {
  userId: string;
  teamId: string;
  tmbId: string;
  isRoot: boolean;
  ip?: string | null;
  device?: SessionDeviceInfo;
  oauth?: OAuthSessionMetadata;
}): Promise<SessionCredentials> => {
  const credentials = await userSessionTokenService.create({
    userId: String(userId),
    teamId: String(teamId),
    tmbId: String(tmbId),
    isRoot,
    ip,
    ...(device ? { device } : {}),
    ...(oauth ? { oauth } : {})
  });
  void delRedundantSession(userId);
  return credentials;
};

/** 普通请求只接受有效 Access Token，返回稳定会话身份及公开生命周期。 */
export const authUserSession = async (
  key: string
): Promise<SessionType & { sessionId: string; session: SessionLifecycle }> => {
  const data = await userSessionTokenService.auth(key);
  return {
    ...data,
    session: userSessionTokenService.lifecycle(data.sessionId, {
      ...data,
      generation: data.accessGeneration,
      accessExpiresAt: data.authenticatedAccessExpiresAt
    })
  };
};

/** 删除单个登录会话，供团队切换等场景替换旧令牌时清理无用会话。 */
export const delUserSession = async (sessionId?: string) => {
  if (!sessionId) return;
  await sessionTokenCache.delete(sessionId);
};

/**
 * 认证后的改密 / 切团队复用稳定会话并递增上下文版本。
 * 调用方需持有用户锁并先验证当前会话与目标成员，避免跨数据库安全操作交错。
 */
export const rekeyUserSession = ({
  sessionId,
  teamId,
  tmbId
}: {
  sessionId: string;
  teamId?: string;
  tmbId?: string;
}): Promise<SessionCredentials> => userSessionTokenService.rekey({ sessionId, teamId, tmbId });
