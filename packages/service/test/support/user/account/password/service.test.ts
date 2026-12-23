import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMongoServerTime } from '@fastgpt/dal/db/testing';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { clearTmpDataCollection, getTmpDataCollection } from '@test/utils/tmpDataFixture';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import {
  PASSWORD_CHANGE_SESSION_TTL_SECONDS,
  assertUserPasswordAvailable,
  createPasswordChangeSession,
  getUserPasswordAvailability,
  getUsersPasswordPolicyMap,
  isSsoPasswordDisabled,
  isSsoUserByUsername,
  resolveUserPasswordAvailability,
  updatePassword,
  updateRootPassword
} from '@fastgpt/service/support/user/account/password/service';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';

/** 分别配置真实 SSO 服务与公开密码策略，其余字段沿用运行时已有配置。 */
const setSsoPasswordPolicy = (enabled: boolean) => {
  global.getSsoConfiguredHandler = () => true;
  getTestInstanceConfig().auth.sso.disablePasswordForSsoUsers = enabled;
};

describe('password change session service', () => {
  beforeEach(async () => {
    await clearTmpDataCollection();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates a short-lived session bound to the user and login session with server-clock expiredAt', async () => {
    const serverNow = await getMongoServerTime(connectionMongo);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(serverNow.getTime() - 40_000);

    const result = await createPasswordChangeSession({
      userId: 'user-1',
      loginSessionId: 'login-1'
    });
    const record = await getTmpDataCollection().findOne({
      data: { userId: 'user-1', loginSessionId: 'login-1' }
    });

    expect(result.sessionId).toHaveLength(43);
    expect(result.expiredAt).toBe(record!.expireAt.toISOString());
    expect(new Date(result.expiredAt).getTime()).toBeGreaterThanOrEqual(
      serverNow.getTime() + PASSWORD_CHANGE_SESSION_TTL_SECONDS * 1000
    );
    expect(record).toMatchObject({ data: { userId: 'user-1', loginSessionId: 'login-1' } });
    expect(PASSWORD_CHANGE_SESSION_TTL_SECONDS).toBe(300);
  });

  it('rejects a missing, expired, mismatched, or reused session', async () => {
    await expect(
      updatePassword({
        sessionId: 'missing',
        userId: 'user-1',
        loginSessionId: 'login-1',
        newPassword: 'new'
      })
    ).rejects.toThrow(UserErrEnum.passwordChangeAuthorizationInvalid);
  });

  describe('updateRootPassword used by the open-source flow', () => {
    let rootUserId: string;

    beforeEach(async () => {
      await connectionMongo.connection.collection('users').deleteMany({ username: 'root' });
      const user = await injectRepo(UserRepoToken).create({
        data: {
          username: 'root',
          password: hashStr('current-password')
        }
      });
      rootUserId = user._id;
    });

    it('updates the root password when the submitted old password matches', async () => {
      await updateRootPassword({
        userId: rootUserId,
        oldPassword: hashStr('current-password'),
        newPassword: hashStr('next-password')
      });

      const updated = await connectionMongo.connection
        .collection('users')
        .findOne({ _id: new Types.ObjectId(rootUserId) });
      expect(updated?.password).toBe(hashStr(hashStr('next-password')));
    });

    it('rejects a wrong old password and leaves the password unchanged', async () => {
      await expect(
        updateRootPassword({
          userId: rootUserId,
          oldPassword: hashStr('wrong-password'),
          newPassword: hashStr('next-password')
        })
      ).rejects.toThrow(UserErrEnum.oldPasswordError);

      const unchanged = await connectionMongo.connection
        .collection('users')
        .findOne({ _id: new Types.ObjectId(rootUserId) });
      expect(unchanged?.password).toBe(hashStr(hashStr('current-password')));
      expect(unchanged?.passwordUpdateTime).toBeUndefined();
    });

    it('rejects non-root users even if userId exists', async () => {
      const nonRoot = await injectRepo(UserRepoToken).create({
        data: {
          username: 'non-root-user',
          password: hashStr('current-password')
        }
      });

      await expect(
        updateRootPassword({
          userId: nonRoot._id,
          oldPassword: hashStr('current-password'),
          newPassword: hashStr('next-password')
        })
      ).rejects.toThrow('Failed to update password');
    });
  });

  it('activates an inactive account after setting a password with a change session', async () => {
    const userRepo = injectRepo(UserRepoToken);
    const user = await userRepo.create({
      data: {
        username: 'update-password-activation',
        password: hashStr('old-password'),
        status: UserStatusEnum.inactive
      }
    });
    const userId = user._id;
    const loginSessionId = 'login-activation';
    const { sessionId } = await createPasswordChangeSession({ userId, loginSessionId });

    await updatePassword({
      sessionId,
      userId,
      loginSessionId,
      newPassword: hashStr('new-password')
    });

    const updatedIdentity = await userRepo.findIdentityStatusById({ id: user._id });
    const updatedPasswordCheck = await userRepo.findPasswordCheckById({ id: user._id });
    expect(updatedIdentity?.status).toBe(UserStatusEnum.active);
    expect(updatedPasswordCheck?.passwordUpdateTime).toBeInstanceOf(Date);
  });

  it('does not activate a forbidden account when its password is changed', async () => {
    const userRepo = injectRepo(UserRepoToken);
    const user = await userRepo.create({
      data: {
        username: 'update-password-forbidden',
        password: hashStr('old-password'),
        status: UserStatusEnum.forbidden
      }
    });
    const userId = user._id;
    const loginSessionId = 'login-forbidden';
    const { sessionId } = await createPasswordChangeSession({ userId, loginSessionId });

    await expect(
      updatePassword({
        sessionId,
        userId,
        loginSessionId,
        newPassword: hashStr('new-password')
      })
    ).rejects.toThrow('Failed to update password');

    const updated = await connectionMongo.connection
      .collection('users')
      .findOne({ _id: new Types.ObjectId(user._id) });
    expect(updated?.status).toBe(UserStatusEnum.forbidden);
    expect(updated?.password).toBe(hashStr(hashStr('old-password')));
  });
});

describe('SSO password policy', () => {
  let originalConfig: typeof global.systemInstanceConfig;
  let originalSsoHandler: typeof global.getSsoConfiguredHandler;
  beforeEach(() => {
    // 全局配置由 beforeAll 初始化，不能在模块导入时保存未初始化的值。
    originalConfig = global.systemInstanceConfig;
    global.systemInstanceConfig = createDefaultInstanceConfig();
    originalSsoHandler = global.getSsoConfiguredHandler;
    setSsoPasswordPolicy(false);
  });
  afterEach(() => {
    global.systemInstanceConfig = originalConfig;
    global.getSsoConfiguredHandler = originalSsoHandler;
  });

  it('only disables password for bound SSO users (including dynamic types) when the policy is enabled', async () => {
    setSsoPasswordPolicy(true);
    const userAccountRepo = injectRepo(UserAccountRepoToken);
    const ssoUserId = createEntityId();
    const feishuUserId = createEntityId();
    await userAccountRepo.bulkBind({
      items: [
        { userId: ssoUserId, type: 'sso', externalId: 'plain-sso', rawUsername: 'plain-sso' },
        {
          userId: feishuUserId,
          type: 'feishu',
          externalId: 'feishu-u1',
          rawUsername: 'feishu-u1'
        }
      ]
    });

    try {
      await expect(isSsoPasswordDisabled()).resolves.toBe(true);
      await expect(isSsoUserByUsername('tenant-user')).resolves.toBe(false);
      await expect(getUserPasswordAvailability('tenant-user')).resolves.toBe(true);

      await expect(isSsoUserByUsername('plain-sso', { userId: ssoUserId })).resolves.toBe(true);
      await expect(getUserPasswordAvailability('plain-sso', { userId: ssoUserId })).resolves.toBe(
        false
      );
      await expect(assertUserPasswordAvailable('plain-sso', { userId: ssoUserId })).rejects.toThrow(
        UserErrEnum.ssoPasswordUnavailable
      );

      await expect(isSsoUserByUsername('feishu-u1', { userId: feishuUserId })).resolves.toBe(true);
      await expect(
        assertUserPasswordAvailable('feishu-u1', { userId: feishuUserId })
      ).rejects.toThrow(UserErrEnum.ssoPasswordUnavailable);
    } finally {
      await userAccountRepo.deleteByUserId({ userId: ssoUserId });
      await userAccountRepo.deleteByUserId({ userId: feishuUserId });
    }
  });

  it.each([
    'local',
    'user-name@example-domain.com',
    'wechat-openid',
    'git-octocat',
    'google-sub',
    'microsoft-id',
    'wecom-id',
    'tenant-user'
  ])('keeps password available for unbound account %s regardless of prefix', async (username) => {
    setSsoPasswordPolicy(true);
    await expect(getUserPasswordAvailability(username)).resolves.toBe(true);
  });

  it('disables password for bound wecom-saas accounts regardless of disablePasswordForSsoUsers while controlling self-hosted wecom SSO by policy', async () => {
    setSsoPasswordPolicy(false);
    const userAccountRepo = injectRepo(UserAccountRepoToken);

    // Unbound wecom- username is NOT treated as WeCom without a binding record
    await expect(resolveUserPasswordAvailability('wecom-id')).resolves.toBe('available');
    await expect(getUserPasswordAvailability('wecom-id')).resolves.toBe(true);

    // Bound SaaS WeCom user (even with non-wecom username) cannot use password
    const saasWecomUserId = createEntityId();
    await userAccountRepo.bind({
      data: {
        userId: saasWecomUserId,
        type: 'wecom-saas',
        externalId: 'saas-open-1',
        rawUsername: 'custom-name'
      }
    });

    // Self-hosted WeCom SSO user (type='wecom') CAN use password when SSO disable switch is off
    const ssoWecomUserId = createEntityId();
    await userAccountRepo.bind({
      data: {
        userId: ssoWecomUserId,
        type: 'wecom',
        externalId: 'wecom-selfhosted-1',
        rawUsername: 'wecom-selfhosted-1'
      }
    });

    try {
      await expect(
        resolveUserPasswordAvailability('custom-name', { userId: saasWecomUserId })
      ).resolves.toBe('wecom');
      await expect(
        getUserPasswordAvailability('custom-name', { userId: saasWecomUserId })
      ).resolves.toBe(false);
      await expect(
        assertUserPasswordAvailable('custom-name', { userId: saasWecomUserId })
      ).rejects.toThrow('Wecom user can not login with password');

      await expect(
        resolveUserPasswordAvailability('wecom-selfhosted-1', { userId: ssoWecomUserId })
      ).resolves.toBe('available');
      await expect(
        getUserPasswordAvailability('wecom-selfhosted-1', { userId: ssoWecomUserId })
      ).resolves.toBe(true);

      // When SSO password disable switch is on, self-hosted WeCom SSO user is rejected with ssoPasswordUnavailable
      setSsoPasswordPolicy(true);
      await expect(
        resolveUserPasswordAvailability('wecom-selfhosted-1', { userId: ssoWecomUserId })
      ).resolves.toBe('sso');
      await expect(
        assertUserPasswordAvailable('wecom-selfhosted-1', { userId: ssoWecomUserId })
      ).rejects.toThrow(UserErrEnum.ssoPasswordUnavailable);
    } finally {
      await userAccountRepo.deleteByUserId({ userId: saasWecomUserId });
      await userAccountRepo.deleteByUserId({ userId: ssoWecomUserId });
    }
  });

  it('restores password availability when the switch is disabled or SSO is not configured', async () => {
    const userAccountRepo = injectRepo(UserAccountRepoToken);
    const ssoUserId = createEntityId();
    await userAccountRepo.bind({
      data: {
        userId: ssoUserId,
        type: 'sso',
        externalId: 'tenant-user',
        rawUsername: 'tenant-user'
      }
    });
    try {
      await expect(getUserPasswordAvailability('tenant-user', { userId: ssoUserId })).resolves.toBe(
        true
      );

      getTestInstanceConfig().auth.sso.disablePasswordForSsoUsers = true;
      global.getSsoConfiguredHandler = () => false;
      await expect(isSsoPasswordDisabled()).resolves.toBe(false);
      await expect(getUserPasswordAvailability('tenant-user', { userId: ssoUserId })).resolves.toBe(
        true
      );
    } finally {
      await userAccountRepo.deleteByUserId({ userId: ssoUserId });
    }
  });

  it('fails closed only for bound SSO accounts when SSO status is unavailable', async () => {
    setSsoPasswordPolicy(true);
    const userAccountRepo = injectRepo(UserAccountRepoToken);
    const ssoUserId = createEntityId();
    await userAccountRepo.bind({
      data: {
        userId: ssoUserId,
        type: 'sso',
        externalId: 'tenant-user',
        rawUsername: 'tenant-user'
      }
    });
    const resolver = vi.fn(() => {
      throw new Error('synthetic-private-token');
    });
    global.getSsoConfiguredHandler = resolver;

    try {
      await expect(getUserPasswordAvailability('root')).resolves.toBe(true);
      await expect(getUserPasswordAvailability('unbound-hyphen')).resolves.toBe(true);
      expect(resolver).not.toHaveBeenCalled();
      await expect(
        getUserPasswordAvailability('tenant-user', { userId: ssoUserId })
      ).rejects.toThrow('SSO configuration is unavailable');
      getTestInstanceConfig().auth.sso.disablePasswordForSsoUsers = false;
      await expect(getUserPasswordAvailability('tenant-user', { userId: ssoUserId })).resolves.toBe(
        true
      );
      expect(resolver).toHaveBeenCalledTimes(1);
    } finally {
      await userAccountRepo.deleteByUserId({ userId: ssoUserId });
    }
  });

  it('uses user_external_accounts bindings exclusively without falling back to username prefixes', async () => {
    setSsoPasswordPolicy(true);
    const userAccountRepo = injectRepo(UserAccountRepoToken);

    // A user with wecom-prefixed username bound to type='sso' is classified as SSO
    const ssoWecomUserId = createEntityId();
    await userAccountRepo.bind({
      data: {
        userId: ssoWecomUserId,
        type: 'sso',
        externalId: 'wecom-sso-u1',
        rawUsername: 'wecom-sso-u1'
      }
    });

    // A user with hyphenated username bound to type='github' is authoritatively non-SSO
    const githubUserId = createEntityId();
    await userAccountRepo.bind({
      data: {
        userId: githubUserId,
        type: 'github',
        externalId: 'octocat-hyphens',
        rawUsername: 'tenant-hyphens'
      }
    });

    // An unbound user with hyphenated username is treated as available (no prefix inference)
    const unboundHyphenUserId = createEntityId();

    try {
      await expect(isSsoUserByUsername('wecom-sso-u1', { userId: ssoWecomUserId })).resolves.toBe(
        true
      );
      await expect(
        getUserPasswordAvailability('wecom-sso-u1', { userId: ssoWecomUserId })
      ).resolves.toBe(false);
      await expect(
        assertUserPasswordAvailable('wecom-sso-u1', { userId: ssoWecomUserId })
      ).rejects.toThrow(UserErrEnum.ssoPasswordUnavailable);

      await expect(isSsoUserByUsername('tenant-hyphens', { userId: githubUserId })).resolves.toBe(
        false
      );
      await expect(
        getUserPasswordAvailability('tenant-hyphens', { userId: githubUserId })
      ).resolves.toBe(true);

      const saasWecomUserId = createEntityId();
      await userAccountRepo.bind({
        data: {
          userId: saasWecomUserId,
          type: 'wecom-saas',
          externalId: 'saas-wecom-u1',
          rawUsername: 'custom-wecom'
        }
      });
      try {
        const policyMap = await getUsersPasswordPolicyMap([
          { _id: new Types.ObjectId(ssoWecomUserId), username: 'wecom-sso-u1' },
          { _id: new Types.ObjectId(githubUserId), username: 'tenant-hyphens' },
          { _id: new Types.ObjectId(saasWecomUserId), username: 'custom-wecom' },
          { _id: new Types.ObjectId(unboundHyphenUserId), username: 'legacy-sso-user' }
        ]);
        expect(policyMap.get(ssoWecomUserId)).toEqual({
          isSsoUser: true,
          passwordAvailability: 'sso'
        });
        expect(policyMap.get(githubUserId)).toEqual({
          isSsoUser: false,
          passwordAvailability: 'available'
        });
        expect(policyMap.get(saasWecomUserId)).toEqual({
          isSsoUser: false,
          passwordAvailability: 'wecom'
        });
        expect(policyMap.get(unboundHyphenUserId)).toEqual({
          isSsoUser: false,
          passwordAvailability: 'available'
        });
      } finally {
        await userAccountRepo.deleteByUserId({ userId: saasWecomUserId });
      }
    } finally {
      await userAccountRepo.deleteByUserId({ userId: ssoWecomUserId });
      await userAccountRepo.deleteByUserId({ userId: githubUserId });
    }
  });
});
