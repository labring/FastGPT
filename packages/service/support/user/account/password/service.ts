import { getSystemInstanceConfig } from '../../../../common/system/systemInstanceConfig/runtime';
import { randomBytes } from 'node:crypto';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { UserError } from '@fastgpt/global/common/error/utils';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { TmpDataEnum, TmpDataExpireTime } from '@fastgpt/global/support/tmpData/constants';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { type ClientSession } from '../../../../common/mongo';
import { resolveBridgedDbSession } from '../../../../common/mongo/sessionRun';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import type { UserAccountDTO } from '@fastgpt/dal/db/repos/userAccount/repo.type';
import {
  isPasswordAvailableForUsername,
  isSsoPasswordPolicyEnabled,
  isSsoUsername,
  type PasswordAvailabilityReason
} from '@fastgpt/global/support/user/account/password/utils';
import { getSsoConfigured } from '../../../../common/system/sso';

export const PASSWORD_CHANGE_SESSION_TTL_SECONDS = 5 * 60;

type PasswordChangeSessionData = {
  userId: string;
  loginSessionId: string;
};

type EntityIdLike = string | { toString(): string };

type UserIdentityContext = {
  userId?: EntityIdLike;
  session?: ClientSession;
  bindings?: ReadonlyArray<Pick<UserAccountDTO, 'type'>>;
};

export type { PasswordAvailabilityReason };

export type UserPasswordPolicySummary = {
  isSsoUser: boolean;
  passwordAvailability: PasswordAvailabilityReason;
};

/**
 * 判断账号是否为 SaaS 企业微信账号（绑定 type='wecom'，或尚未迁移且以 wecom- 开头的存量账号）。
 * 已绑定 type='sso' 但无 type='wecom' 的自建企微 SSO 账号返回 false。
 */
export const isWecomExternalAccount = ({
  username,
  bindings
}: {
  username: string;
  bindings?: ReadonlyArray<Pick<UserAccountDTO, 'type'>>;
}) =>
  bindings && bindings.length > 0
    ? bindings.some((binding) => binding.type === 'wecom')
    : username.startsWith('wecom-');

/** 仅在密码策略开启时读取 Pro 接入状态，避免无关账号操作依赖 Pro 可用性。 */
export const isSsoPasswordDisabled = async () => {
  if (getSystemInstanceConfig().auth.sso.disablePasswordForSsoUsers !== true) return false;
  return isSsoPasswordPolicyEnabled({
    enabled: await getSsoConfigured(),
    disablePasswordForSsoUsers: true
  });
};

/**
 * 判断用户是否属于当前 SSO 环境。
 * 提供 userId 时优先查 user_external_accounts（存在非 sso 绑定时直接判定非 SSO，消除前缀歧义）；
 * 无绑定记录或未提供 userId（例如建号前预检）时回退至共享 username 规则。
 */
export const isSsoUserByUsername = async (username: string, options?: UserIdentityContext) => {
  const bindings =
    options?.bindings ??
    (options?.userId
      ? await injectRepo(UserAccountRepoToken).listByUserId({
          userId: String(options.userId),
          tx: bridgeClientSessionToDbSession(options.session, 'main')
        })
      : undefined);
  if (bindings && bindings.length > 0) {
    if (!bindings.some((binding) => binding.type === 'sso')) return false;
    return getSsoConfigured();
  }
  if (!isSsoUsername(username, { enabled: true })) return false;
  return isSsoUsername(username, { enabled: await getSsoConfigured() });
};

/**
 * 批量解析一组用户的 SSO 归属与平台密码可用性，消除管理列表页的 N+1 绑定查询与重复 SSO 状态请求。
 */
export const getUsersPasswordPolicyMap = async (
  users: ReadonlyArray<{ _id: EntityIdLike; username: string }>,
  options?: { session?: ClientSession }
): Promise<Map<string, UserPasswordPolicySummary>> => {
  const result = new Map<string, UserPasswordPolicySummary>();
  if (users.length === 0) return result;

  const normalizedUsers = users.map((user) => ({
    id: String(user._id),
    username: user.username
  }));

  const bindings = await injectRepo(UserAccountRepoToken).listByUserIds({
    userIds: normalizedUsers.map((user) => user.id),
    tx: bridgeClientSessionToDbSession(options?.session, 'main')
  });
  const bindingsByUserId = new Map<string, Array<Pick<UserAccountDTO, 'type'>>>();
  for (const binding of bindings) {
    const list = bindingsByUserId.get(binding.userId) ?? [];
    list.push(binding);
    bindingsByUserId.set(binding.userId, list);
  }

  const ssoCandidateIds = new Set<string>();
  for (const user of normalizedUsers) {
    const userBindings = bindingsByUserId.get(user.id);
    if (userBindings && userBindings.length > 0) {
      if (userBindings.some((binding) => binding.type === 'sso')) {
        ssoCandidateIds.add(user.id);
      }
      continue;
    }
    if (isSsoUsername(user.username, { enabled: true })) {
      ssoCandidateIds.add(user.id);
    }
  }

  const ssoConfigured = ssoCandidateIds.size > 0 ? await getSsoConfigured() : false;
  const disablePasswordForSsoUsers =
    getSystemInstanceConfig().auth.sso.disablePasswordForSsoUsers === true;

  for (const user of normalizedUsers) {
    const userBindings = bindingsByUserId.get(user.id);
    const isSsoUser = ssoConfigured && ssoCandidateIds.has(user.id);
    const isWecom = isWecomExternalAccount({
      username: user.username,
      bindings: userBindings
    });
    const passwordAvailability: PasswordAvailabilityReason = isWecom
      ? 'wecom'
      : isSsoUser && disablePasswordForSsoUsers
        ? 'sso'
        : 'available';
    result.set(user.id, { isSsoUser, passwordAvailability });
  }

  return result;
};

/**
 * 批量判定一组用户中哪些属于当前 SSO 环境，消除管理列表页的 N+1 绑定查询与重复 SSO 状态请求。
 */
export const getSsoUserIdSet = async (
  users: ReadonlyArray<{ _id: EntityIdLike; username: string }>,
  options?: { session?: ClientSession }
): Promise<Set<string>> => {
  const policyMap = await getUsersPasswordPolicyMap(users, options);
  const ssoUserIds = new Set<string>();
  for (const [userId, policy] of policyMap.entries()) {
    if (policy.isSsoUser) {
      ssoUserIds.add(userId);
    }
  }
  return ssoUserIds;
};

/**
 * 解析账号的平台密码可用性原因：
 * 1. SaaS 企业微信账号（绑定 type='wecom'，或尚未迁移且以 wecom- 开头的存量账号）始终不使用本地密码；
 *    已绑定 type='sso' 但无 type='wecom' 的自建企微 SSO 账号交由下方 SSO 策略判定。
 * 2. 开启「禁止 SSO 用户使用密码」时，受限 SSO 账号不可用；未开启或非 SSO 账号不访问 Pro。
 */
export const resolveUserPasswordAvailability = async (
  username: string,
  options?: UserIdentityContext
): Promise<PasswordAvailabilityReason> => {
  const bindings =
    options?.bindings ??
    (options?.userId
      ? await injectRepo(UserAccountRepoToken).listByUserId({
          userId: String(options.userId),
          tx: bridgeClientSessionToDbSession(options.session, 'main')
        })
      : undefined);

  if (isWecomExternalAccount({ username, bindings })) {
    return 'wecom';
  }

  if (getSystemInstanceConfig().auth.sso.disablePasswordForSsoUsers !== true) {
    return 'available';
  }

  if (bindings && bindings.length > 0) {
    if (!bindings.some((binding) => binding.type === 'sso')) return 'available';
    return isSsoPasswordPolicyEnabled({
      enabled: await getSsoConfigured(),
      disablePasswordForSsoUsers: true
    })
      ? 'sso'
      : 'available';
  }

  if (!isSsoUsername(username, { enabled: true })) return 'available';

  return isPasswordAvailableForUsername(username, {
    enabled: await getSsoConfigured(),
    disablePasswordForSsoUsers: true
  })
    ? 'available'
    : 'sso';
};

/** 非 SSO/企微用户和未开启策略的部署无需访问 Pro；能力未知时拒绝受影响账号的密码操作。 */
export const getUserPasswordAvailability = async (
  username: string,
  options?: UserIdentityContext
) => (await resolveUserPasswordAvailability(username, options)) === 'available';

/** 在密码比对或最终写入前拒绝 SaaS 企业微信及受限 SSO 用户。 */
export const assertUserPasswordAvailable = async (
  username: string,
  options?: UserIdentityContext
) => {
  const availability = await resolveUserPasswordAvailability(username, options);
  if (availability === 'wecom') {
    throw new UserError('Wecom user can not login with password');
  }
  if (availability === 'sso') {
    throw new UserError(UserErrEnum.ssoPasswordUnavailable);
  }
};

type PasswordChangeSession = {
  sessionId: string;
  expiredAt: string;
};

const getPasswordChangeSessionDataId = (sessionId: string) =>
  `${TmpDataEnum.PasswordChangeSession}--${hashStr(sessionId)}`;

/** 创建绑定当前用户和当前登录 Session 的一次性改密 Session，原始值只返回给前端。 */
export const createPasswordChangeSession = async ({
  userId,
  loginSessionId,
  tx
}: PasswordChangeSessionData & {
  tx?: DbSession;
}): Promise<PasswordChangeSession> => {
  const sessionId = randomBytes(32).toString('base64url');
  const created = await injectRepo(TmpDataRepoToken).create({
    data: {
      dataId: getPasswordChangeSessionDataId(sessionId),
      data: { userId, loginSessionId },
      ttlMs: TmpDataExpireTime[TmpDataEnum.PasswordChangeSession]
    },
    tx
  });

  return { sessionId, expiredAt: created.expireAt.toISOString() };
};

/**
 * 在同一事务中校验并消费一次性改密 Session，再更新密码。
 * 只有密码更新和凭证删除都成功，事务才会提交，避免凭证被提前消费或重复使用。
 */
export const updatePassword = async ({
  sessionId,
  userId,
  loginSessionId,
  newPassword
}: PasswordChangeSessionData & {
  sessionId: string;
  newPassword: string;
}) =>
  runInTransaction(
    async (tx) => {
      const tmpDataRepo = injectRepo(TmpDataRepoToken);
      const dataId = getPasswordChangeSessionDataId(sessionId);
      const sessionMatch = {
        userId: { op: 'eq' as const, value: userId },
        loginSessionId: { op: 'eq' as const, value: loginSessionId }
      };
      const record = await tmpDataRepo.findActiveByDataId({
        dataId,
        match: sessionMatch,
        tx
      });

      if (!record) throw new UserError(UserErrEnum.passwordChangeAuthorizationInvalid);

      // 一次性授权的期限固定且不可续期。由服务端到期时间还原签发时刻，兼容已发出的授权。
      const issuedAt =
        record.expireAt.getTime() - TmpDataExpireTime[TmpDataEnum.PasswordChangeSession];
      const user = await injectRepo(UserRepoToken).findSessionIdentityById({ id: userId, tx });
      if (!user || (user.passwordUpdateTime && issuedAt < user.passwordUpdateTime.getTime())) {
        throw new UserError(UserErrEnum.passwordChangeAuthorizationInvalid);
      }

      const passwordUpdateTime = new Date();
      const updated = await injectRepo(UserRepoToken).updatePasswordWithStatusGuard({
        id: userId,
        password: newPassword,
        passwordUpdateTime,
        excludeStatus: UserStatusEnum.forbidden,
        nextStatus: UserStatusEnum.active,
        tx
      });
      if (!updated) throw new Error('Failed to update password');

      const deletedCount = await tmpDataRepo.deleteActiveByDataId({
        dataId,
        match: sessionMatch,
        tx
      });
      if (deletedCount !== 1) {
        throw new UserError(UserErrEnum.passwordChangeAuthorizationInvalid);
      }
      return passwordUpdateTime;
    },
    { repos: [TmpDataRepoToken, UserRepoToken], timeoutScope: 'commit' }
  );

/**
 * 开源版 root 改密：在同一事务中校验旧密码（若已设置密码）并更新 root 密码。
 * 旧密码校验与写入放在同一事务内，避免校验后、写入前被并发改密绕过。
 */
export const updateRootPassword = async ({
  userId,
  oldPassword,
  newPassword
}: {
  userId: string;
  oldPassword?: string;
  newPassword: string;
}) =>
  runInTransaction(
    async (tx) => {
      if (oldPassword !== undefined) {
        await assertOldPasswordMatches({ userId, oldPassword, tx });
      }

      const passwordUpdateTime = new Date();
      const updated = await injectRepo(UserRepoToken).updatePasswordWithStatusGuard({
        id: userId,
        password: newPassword,
        passwordUpdateTime,
        requireUsername: 'root',
        excludeStatus: UserStatusEnum.forbidden,
        nextStatus: UserStatusEnum.active,
        tx
      });
      if (!updated) throw new Error('Failed to update password');
      return passwordUpdateTime;
    },
    { repos: [UserRepoToken], timeoutScope: 'commit' }
  );

/** 未激活账号首次设置密码；仅此路径无需旧密码，并在成功后标记账号已激活。 */
export const activateAccount = async ({
  userId,
  newPassword
}: {
  userId: string;
  newPassword: string;
}) =>
  runInTransaction(
    async (tx) => {
      const userRepo = injectRepo(UserRepoToken);
      const isActivationPending = await userRepo.existsByIdAndStatus({
        id: userId,
        status: UserStatusEnum.inactive,
        tx
      });
      if (!isActivationPending) {
        throw new UserError(UserErrEnum.passwordChangeAuthorizationInvalid);
      }

      const passwordUpdateTime = new Date();
      const updated = await userRepo.updatePasswordWithStatusGuard({
        id: userId,
        password: newPassword,
        passwordUpdateTime,
        expectedStatus: UserStatusEnum.inactive,
        nextStatus: UserStatusEnum.active,
        tx
      });
      if (!updated) throw new Error('Failed to update password');
      return passwordUpdateTime;
    },
    { repos: [UserRepoToken], timeoutScope: 'commit' }
  );

/** 拒绝与持久化密码不匹配的旧密码；UserRepository 负责把单层摘要对齐为存储格式。 */
export const assertOldPasswordMatches = async ({
  userId,
  oldPassword,
  tx
}: {
  userId: string;
  oldPassword: string;
  tx?: DbSession;
}) => {
  const matched = await injectRepo(UserRepoToken).existsByIdAndPassword({
    id: userId,
    password: oldPassword,
    tx
  });
  if (!matched) throw new UserError(UserErrEnum.oldPasswordError);
};
