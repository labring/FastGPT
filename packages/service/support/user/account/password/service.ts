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
import {
  isPasswordAvailableForUsername,
  isSsoPasswordPolicyEnabled,
  isSsoUsername
} from '@fastgpt/global/support/user/account/password/utils';
import { getSsoConfigured } from '../../../../common/system/sso';

export const PASSWORD_CHANGE_SESSION_TTL_SECONDS = 5 * 60;

type PasswordChangeSessionData = {
  userId: string;
  loginSessionId: string;
};

/** 仅在密码策略开启时读取 Pro 接入状态，避免无关账号操作依赖 Pro 可用性。 */
export const isSsoPasswordDisabled = async () => {
  if (getSystemInstanceConfig().auth.sso.disablePasswordForSsoUsers !== true) return false;
  return isSsoPasswordPolicyEnabled({
    enabled: await getSsoConfigured(),
    disablePasswordForSsoUsers: true
  });
};

/** 使用共享账号分类规则判断持久化 username 是否属于当前 SSO 环境。 */
export const isSsoUserByUsername = async (username: string) => {
  if (!isSsoUsername(username, { enabled: true })) return false;
  return isSsoUsername(username, { enabled: await getSsoConfigured() });
};

/** 非 SSO 用户和未开启策略的部署无需访问 Pro；能力未知时拒绝受影响账号的密码操作。 */
export const getUserPasswordAvailability = async (username: string) => {
  if (getSystemInstanceConfig().auth.sso.disablePasswordForSsoUsers !== true) return true;
  if (!isSsoUsername(username, { enabled: true })) return true;

  return isPasswordAvailableForUsername(username, {
    enabled: await getSsoConfigured(),
    disablePasswordForSsoUsers: true
  });
};

/** 在密码比对或最终写入前拒绝受限 SSO 用户。 */
export const assertUserPasswordAvailable = async (username: string) => {
  if (!(await getUserPasswordAvailability(username))) {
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
