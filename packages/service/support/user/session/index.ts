import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { asRedisLogicalKey, redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { normalizeEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { getLogger, LogCategories } from '../../../common/logger';
import { serviceEnv } from '../../../env';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { SessionTokenCache } from '@fastgpt/dal/redis/session/account/sessionToken';
import type { SessionData, SessionTokenData } from '@fastgpt/dal/redis/session/account/schema';
import { getStandardPlansConfig, getTeamPlanStatus } from '../../wallet/sub/utils';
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
const listUserSessions = (userId: string) =>
  sessionTokenCache.listByUser(normalizeEntityId(String(userId)));

export const delUserAllSession = async (userId: string, whiteList?: (string | undefined)[]) => {
  // 全设备下线只需 sessionId，不反序列化 value，避免单条脏数据阻断改密/退出/禁用踢人。
  const sessionIds = await sessionTokenCache.listSessionIdsByUser(
    normalizeEntityId(String(userId))
  );
  const whiteListSet = new Set(whiteList?.filter((item): item is string => Boolean(item)));
  const targetSessionIds = sessionIds.filter((sessionId) => !whiteListSet.has(sessionId));

  await Promise.all(targetSessionIds.map(delUserSession));
};

export const getUserSessionCount = async (userId: string) => {
  const sessionIds = await sessionTokenCache.listSessionIdsByUser(
    normalizeEntityId(String(userId))
  );
  return sessionIds.length;
};

// 会根据创建时间，删除超出客户端登录限制的 session
const delRedundantSession = async (userId: string) => {
  // 只读实例配置，至少为 1
  let maxSession = getSystemInstanceConfig().security.maxLoginSession;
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

const TEAM_KEEP_ALIVE_TTL_SECONDS = 24 * 60 * 60;
const TEAM_KEEP_ALIVE_PAGE_SIZE = 100;

/**
 * 账号登录/活跃后，按用户+团队双重 24h Redis 节流懒激活其所属全部活跃团队的免费套餐，
 * 避免长期停留在其他团队的用户被误判为未切换团队长期沉睡而收到清理短信。
 * - 未开启订阅配置（`commercial.subPlans.standard.free` 缺失）时直接跳过；
 * - 按 `(userId, teamId)` 游标分批读取活跃团队，避免单用户无界加载；
 * - Redis 故障时 fail-closed 跳过扇出；单个团队失败仅记告警，不阻断主流程或其他团队。
 */
export const activateUserRelatedTeams = async (userId: string) => {
  if (!getStandardPlansConfig()?.free) return;

  const normalizedUserId = normalizeEntityId(String(userId));
  try {
    const acquiredUser = await redisCacheAdapter.setIfAbsent({
      key: asRedisLogicalKey(`cache:teamKeepAlive:user:${normalizedUserId}`),
      value: '1',
      ttlSeconds: TEAM_KEEP_ALIVE_TTL_SECONDS
    });
    if (!acquiredUser) return;

    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    if (!teamMemberRepo.listActiveTeamIdsByUserPage) return;

    let cursorTeamId: string | undefined;
    while (true) {
      const page = await teamMemberRepo.listActiveTeamIdsByUserPage({
        userId: normalizedUserId,
        cursorTeamId,
        limit: TEAM_KEEP_ALIVE_PAGE_SIZE
      });

      const teamIds = toUniqueEntityIds(page.items.map((m) => String(m.teamId)));
      for (const teamId of teamIds) {
        try {
          const acquiredTeam = await redisCacheAdapter.setIfAbsent({
            key: asRedisLogicalKey(`cache:teamKeepAlive:team:${teamId}`),
            value: '1',
            ttlSeconds: TEAM_KEEP_ALIVE_TTL_SECONDS
          });
          if (!acquiredTeam) continue;

          await getTeamPlanStatus({ teamId });
        } catch (error) {
          logger.warn('Failed to activate related team plan status', {
            userId: normalizedUserId,
            teamId,
            error
          });
        }
      }

      if (!page.nextCursorTeamId) break;
      cursorTeamId = page.nextCursorTeamId;
    }
  } catch (error) {
    logger.warn('Failed to activate user related teams', {
      userId: normalizedUserId,
      error
    });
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
  const normalizedUserId = normalizeEntityId(String(userId));
  const credentials = await userSessionTokenService.create({
    userId: normalizedUserId,
    teamId: normalizeEntityId(String(teamId)),
    tmbId: normalizeEntityId(String(tmbId)),
    isRoot,
    ip,
    ...(device ? { device } : {}),
    ...(oauth ? { oauth } : {})
  });
  void delRedundantSession(normalizedUserId);
  void activateUserRelatedTeams(normalizedUserId);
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

/** 普通续期和切团队不得推进凭证时间。历史会话以及未改过密码的设备使用原登录时间。 */
export const getSessionCredentialTime = (
  session: Pick<SessionTokenData, 'createdAt' | 'passwordVerifiedAt'>
) => session.passwordVerifiedAt ?? session.createdAt;

/** 比较由服务端签发的认证时间；无密码更新时间的历史账号没有改密失效边界。 */
export const isSessionPasswordStale = (credentialTime: number, passwordUpdateTime?: Date) =>
  passwordUpdateTime !== undefined && credentialTime < passwordUpdateTime.getTime();

/**
 * 切团队时在用户锁内、首次业务写入前复核凭证。换签沿用同一快照，避免校验与 CAS 使用不同版本。
 */
export const getTeamSwitchSession = async ({
  userId,
  sessionId
}: {
  userId: string;
  sessionId: string;
}) => {
  const normalizedUserId = normalizeEntityId(String(userId));
  const data = await sessionTokenCache.get(sessionId);
  if (!data || normalizeEntityId(String(data.userId)) !== normalizedUserId)
    throw new Error(SessionErrEnum.revoked);
  const user = await injectRepo(UserRepoToken).findSessionIdentityById({ id: normalizedUserId });
  if (!user || isSessionPasswordStale(getSessionCredentialTime(data), user.passwordUpdateTime)) {
    await sessionTokenCache.delete(sessionId);
    throw new Error(SessionErrEnum.revoked);
  }
  return data;
};

/** 只有刚提交改密的设备可以推进凭证时间，切团队必须传入写前复核过的快照。 */
export const rekeyUserSession = async (
  params:
    | { sessionId: string; passwordUpdateTime: Date }
    | { sessionId: string; data: SessionTokenData; teamId: string; tmbId: string }
): Promise<SessionCredentials> => {
  // Redis 原子替换脚本要求 next.userId 与旧记录逐字相等，历史大写 userId 需原样保留，仅归一可变更的 teamId/tmbId。
  if ('data' in params) {
    return userSessionTokenService.rekey({
      ...params,
      teamId: normalizeEntityId(String(params.teamId)),
      tmbId: normalizeEntityId(String(params.tmbId))
    });
  }
  const { sessionId, passwordUpdateTime } = params;
  const data = await sessionTokenCache.get(sessionId);
  if (!data) throw new Error(SessionErrEnum.revoked);
  return userSessionTokenService.rekey({
    sessionId,
    data: {
      ...data,
      teamId: normalizeEntityId(String(data.teamId)),
      tmbId: normalizeEntityId(String(data.tmbId)),
      passwordVerifiedAt: passwordUpdateTime.getTime()
    }
  });
};
