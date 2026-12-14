import { injectRepo } from '@fastgpt/dal/db/container';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { LangEnum } from '@fastgpt/global/common/i18n/type';
import { toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { type UserType } from '@fastgpt/global/support/user/type';
import { getTmbInfoByTmbId } from './team/controller';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { TeamPermission } from '@fastgpt/global/support/permission/user/controller';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { ClientSession } from '../../common/mongo';
import {
  bridgeDbSessionToClientSession,
  resolveBridgedDbSession
} from '../../common/mongo/sessionRun';
import { getUserFallbackTeam } from './team/fallback';
import { getActiveAccountCancellationByUserId } from './account/cancellation/read';
import { formatTeamAccountCancellationSummary } from './account/cancellation/formatter';
import { getUserPasswordAvailability } from './account/password/service';
import { SsoConfigurationUnavailableError } from '../../common/system/sso';

/**
 * 按用户 ID 批量查询用户名，返回以规范化用户 ID 为键的映射。
 * 自动过滤非法 ID 并去重，使用主库窄投影读取。
 */
export async function getUsernameMap(
  ids: ReadonlyArray<string | null | undefined>
): Promise<Map<string, string>> {
  const uniqueIds = toUniqueEntityIds(ids);
  if (uniqueIds.length === 0) return new Map();

  const users = await injectRepo(UserRepoToken).listUsernamesByIds({ ids: uniqueIds });

  return new Map(users.map((user) => [user._id, user.username ?? '']));
}

/**
 * 服务端内部用户详情读取契约：
 * - 如实保留持久化不可识别状态（`UNKNOWN_ENUM_VALUE`）与原始语言字符串，避免通过类型断言掩盖未知分支；
 * - 对外接口维持各自既有响应边界校验（如 `OpenAPIUserSchema.parse`）或透传语义，不在已提交会话副作用后追加校验。
 */
export type UserDetailType = Omit<UserType, 'language'> & {
  language: string;
};

/**
 * 加载用户及团队详情；tmb 失效时回退到用户可用团队。
 * 只有显式传入创建回调的登录流程，才允许在没有可用团队时补建团队。
 */
export async function getUserDetail({
  tmbId,
  userId,
  isRoot = false,
  tx,
  session,
  createTeamIfUnavailable
}: {
  tmbId?: string;
  userId?: string;
  isRoot?: boolean;
  tx?: DbSession;
  /** @deprecated 过渡期兼容 pro/admin 调用方，WP 3.3a-3 移除。 */
  session?: ClientSession;
  createTeamIfUnavailable?: (params: {
    userId: string;
    tx?: DbSession;
    /** @deprecated 过渡期兼容 pro/admin 回调，WP 3.3a-3 移除。 */
    session?: ClientSession;
  }) => Promise<string | null | undefined>;
}): Promise<UserDetailType> {
  const activeTx = resolveBridgedDbSession({
    tx,
    session,
    operationName: 'getUserDetail'
  });
  let cachedCallbackSession: ClientSession | undefined = session;
  const getCallbackSession = () => {
    if (!cachedCallbackSession && activeTx) {
      cachedCallbackSession = bridgeDbSessionToClientSession(activeTx, 'main');
    }
    return cachedCallbackSession;
  };

  const tmb = await (async () => {
    if (tmbId) {
      try {
        const result = await getTmbInfoByTmbId({ tmbId, tx: activeTx });
        return result;
      } catch {}
    }
    if (userId) {
      const fallback = await getUserFallbackTeam({
        userId,
        tx: activeTx
      });
      if (fallback) return getTmbInfoByTmbId({ tmbId: fallback.tmbId, tx: activeTx });
    }
    if (userId && createTeamIfUnavailable) {
      const fallbackTmbId = await createTeamIfUnavailable({
        userId: String(userId),
        tx: activeTx,
        get session() {
          return getCallbackSession();
        }
      });
      if (fallbackTmbId) return getTmbInfoByTmbId({ tmbId: fallbackTmbId, tx: activeTx });
    }
    return Promise.reject(ERROR_ENUM.unAuthorization);
  })();
  const user = await injectRepo(UserRepoToken).findDetailById({
    id: tmb.userId,
    tx: activeTx
  });

  if (!user) {
    return Promise.reject(ERROR_ENUM.unAuthorization);
  }

  const accountCancellation = await getActiveAccountCancellationByUserId(user._id);
  const permission = isRoot ? new TeamPermission({ isOwner: true }) : tmb.permission;
  const team = {
    ...tmb,
    permission
  };

  return {
    _id: user._id,
    username: user.username,
    // 仅在持久化 status 缺省时对齐旧 Mongoose 默认 'active'；显式 null/未知枚举如实返回 UNKNOWN_ENUM_VALUE，由外层接口维持既有边界校验或透传语义。
    status: user.status === undefined ? UserStatusEnum.active : user.status,
    avatar: tmb.avatar,
    timezone: user.timezone ?? 'Asia/Shanghai',
    team,
    permission,
    contact: user.contact,
    // 如实透传持久化原始语言字符串，由外层接口维持既有边界校验或透传语义，保持与旧 Mongoose 一致。
    language: user.language ?? LangEnum.zh_CN,
    tags: user.tags ?? [],
    ...(accountCancellation
      ? { accountCancellation: formatTeamAccountCancellationSummary(accountCancellation) }
      : {}),
    hasPassword: user.hasPassword,
    // 详情展示遇到 Pro 短暂不可用时保守隐藏密码入口，不能阻断已登录用户的普通操作。
    passwordAvailable: await getUserPasswordAvailability(user.username).catch((error: unknown) => {
      if (error instanceof SsoConfigurationUnavailableError) return false;
      throw error;
    })
  };
}
