import { injectRepo } from '@fastgpt/dal/db/container';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { LangEnum } from '@fastgpt/global/common/i18n/type';
import { toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import type { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { type UserType } from '@fastgpt/global/support/user/type';
import { getTmbInfoByTmbId } from './team/controller';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { TeamPermission } from '@fastgpt/global/support/permission/user/controller';
import type { ClientSession } from '../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../common/mongo/sessionRun';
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
 * - 对外接口出口须经过 `OpenAPIUserSchema.parse` / `LoginSuccessResponseSchema.parse` 等边界校验。
 */
export type UserDetailType = Omit<UserType, 'status' | 'language'> & {
  status: UserStatusEnum | typeof UNKNOWN_ENUM_VALUE;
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
  session,
  createTeamIfUnavailable
}: {
  tmbId?: string;
  userId?: string;
  isRoot?: boolean;
  session?: ClientSession;
  createTeamIfUnavailable?: (params: {
    userId: string;
    session?: ClientSession;
  }) => Promise<string | null | undefined>;
}): Promise<UserDetailType> {
  const tmb = await (async () => {
    if (tmbId) {
      try {
        const result = await getTmbInfoByTmbId({ tmbId, session });
        return result;
      } catch {}
    }
    if (userId) {
      const fallback = await getUserFallbackTeam({
        userId,
        session
      });
      if (fallback) return getTmbInfoByTmbId({ tmbId: fallback.tmbId, session });
    }
    if (userId && createTeamIfUnavailable) {
      const fallbackTmbId = await createTeamIfUnavailable({
        userId: String(userId),
        session
      });
      if (fallbackTmbId) return getTmbInfoByTmbId({ tmbId: fallbackTmbId, session });
    }
    return Promise.reject(ERROR_ENUM.unAuthorization);
  })();
  const user = await injectRepo(UserRepoToken).findDetailById({
    id: tmb.userId,
    tx: session ? bridgeClientSessionToDbSession(session, 'main') : undefined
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
    // 仅在持久化 status 缺省时对齐旧 Mongoose 默认 'active'；显式 null/未知枚举如实返回 UNKNOWN_ENUM_VALUE，交由外层 OpenAPI UserSchema 边界校验。
    status: user.status === undefined ? UserStatusEnum.active : user.status,
    avatar: tmb.avatar,
    timezone: user.timezone ?? 'Asia/Shanghai',
    team,
    permission,
    contact: user.contact,
    // 如实透传持久化原始语言字符串，由外层 OpenAPI UserSchema / LangEnum 契约统一兜底回退，保持与旧 Mongoose 一致。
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
