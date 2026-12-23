import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as loginApi from '@/pages/api/support/user/account/session/loginByPassword';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { withHybridOceanBaseMongoRuntime } from '@test/utils/hybridOceanBaseMongoFixture';
import { AccountCancellationRepoToken } from '@fastgpt/dal/db/repos/accountCancellation/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { getDataId } from '@fastgpt/service/support/tmpData/verification';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import {
  TeamMemberCollectionName,
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import {
  clearTmpDataCollection,
  getTmpDataCollection,
  withTmpDataRepoOverride
} from '@test/utils/tmpDataFixture';
import { setCookie } from '@fastgpt/service/support/permission/auth/common';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import type { LoginByPasswordBodyType } from '@fastgpt/global/openapi/support/user/account/login/api';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { Call } from '@test/utils/request';
import { initTeamFreePlan } from '@fastgpt/service/support/wallet/sub/utils';
import { AccountCancellationStatus } from '@fastgpt/global/support/user/account/cancellation/constants';

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const { createTmpDataContainerMock } = await import('@test/utils/tmpDataFixture');
  return createTmpDataContainerMock(
    await importOriginal<typeof import('@fastgpt/dal/db/container')>()
  );
});

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

const saveLoginCode = (username: string, code = '123456') =>
  injectRepo(TmpDataRepoToken).upsert({
    data: {
      dataId: getDataId({ scene: 'login', type: 'password', key: username }),
      data: { preLoginCode: code },
      ttlMs: 30_000
    }
  });

describe('loginByPassword API', () => {
  const originalFeConfigs = global.feConfigs;
  let testUser: any;
  let testTeam: any;
  let testTmb: any;

  beforeEach(async () => {
    await clearTmpDataCollection();
    const userRepo = injectRepo(UserRepoToken);
    testUser = await userRepo.create({
      data: {
        username: 'testuser',
        password: 'testpassword',
        status: UserStatusEnum.active
      }
    });

    testTeam = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Test Team',
        ownerId: testUser._id
      }
    });

    await initTeamFreePlan({
      teamId: String(testTeam._id)
    });

    testTmb = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(testTeam._id),
        userId: String(testUser._id),
        status: TeamMemberStatusEnum.active,
        role: TeamMemberRoleEnum.owner
      }
    });

    await userRepo.updateProfileById({
      id: testUser._id,
      data: { lastLoginTmbId: String(testTmb._id) }
    });

    await saveLoginCode('testuser');

    vi.clearAllMocks();
  });

  afterEach(() => {
    global.feConfigs = originalFeConfigs;
  });

  it('should login successfully with valid credentials', async () => {
    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: 'testuser',
        password: 'testpassword',
        code: '123456',
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();
    expect(res.data.user).toBeDefined();
    expect(res.data.user.status).toBe(UserStatusEnum.active);
    expect(res.data.user.team).toBeDefined();
    expect(res.data.user.team.teamId).toBe(String(testTeam._id));
    expect(res.data.user.team.tmbId).toBe(String(testTmb._id));
    expect(res.data.token).toBeDefined();
    expect(typeof res.data.token).toBe('string');
    expect(res.data.token.length).toBeGreaterThan(0);

    await expect(
      getTmpDataCollection().findOne({
        dataId: getDataId({ scene: 'login', type: 'password', key: 'testuser' })
      })
    ).resolves.toBeNull();
    expect(setCookie).toHaveBeenCalled();
    expect(pushTrack.login).toHaveBeenCalledWith({
      type: 'password',
      uid: String(testUser._id)
    });
    expect(addAuditLog).toHaveBeenCalled();
  });

  it('should reject login when username is empty', async () => {
    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: '',
        password: 'testpassword',
        code: '123456',
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(500);
  });

  it('should reject login when password is empty', async () => {
    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: 'testuser',
        password: '',
        code: '123456',
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeInstanceOf(ApiRequestInputParseError);
    expect(res.error.context).toEqual({ inputSource: 'body' });
  });

  it('should reject login when auth code verification fails', async () => {
    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: 'testuser',
        password: 'testpassword',
        code: 'wrongcode',
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should reject login when user does not exist', async () => {
    await saveLoginCode('nonexistentuser');

    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: 'nonexistentuser',
        password: 'testpassword',
        code: '123456',
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBe(UserErrEnum.account_psw_error);
  });

  it('should reject login when user is forbidden', async () => {
    await injectRepo(UserRepoToken).updateProfileById({
      id: testUser._id,
      data: { status: UserStatusEnum.forbidden }
    });

    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: 'testuser',
        password: 'testpassword',
        code: '123456',
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBe('Invalid account!');
  });

  it('allows an inactive user to log in and reach the account activation prompt', async () => {
    // 独立账号避免消耗其他用例共用的账号级登录限流配额。
    const username = 'inactiveuser';
    await injectRepo(UserRepoToken).updateProfileById({
      id: testUser._id,
      data: {
        username,
        status: UserStatusEnum.inactive
      }
    });
    await saveLoginCode(username);

    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username,
        password: 'testpassword',
        code: '123456',
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.user.status).toBe(UserStatusEnum.inactive);
    expect(res.data.token).toBeDefined();
  });

  it.each([
    { label: 'null', username: 'legacy-null-status-user', persistedStatus: null },
    {
      label: 'legacy_invalid_status',
      username: 'legacy-invalid-status-user',
      persistedStatus: 'legacy_invalid_status'
    }
  ])(
    'rejects login fail-closed when persisted status is $label',
    async ({ username, persistedStatus }) => {
      // 独立账号避免触发同账号限流配额，显式无效/未知 status 按 fail-closed 拒绝登录。
      const userRepo = injectRepo(UserRepoToken);
      const legacyUser = await userRepo.create({
        data: {
          username,
          password: 'testpassword',
          status: UserStatusEnum.active
        }
      });
      const legacyTeam = await injectRepo(TeamRepoToken).create({
        data: {
          name: `Team ${username}`,
          ownerId: legacyUser._id
        }
      });
      await initTeamFreePlan({
        teamId: String(legacyTeam._id)
      });
      const legacyTmb = await injectRepo(TeamMemberRepoToken).create({
        data: {
          teamId: String(legacyTeam._id),
          userId: String(legacyUser._id),
          status: TeamMemberStatusEnum.active,
          role: TeamMemberRoleEnum.owner
        }
      });
      await userRepo.updateProfileById({
        id: legacyUser._id,
        data: { lastLoginTmbId: String(legacyTmb._id) }
      });
      await connectionMongo.connection
        .collection('users')
        .updateOne(
          { _id: new Types.ObjectId(legacyUser._id) },
          { $set: { status: persistedStatus } }
        );
      await saveLoginCode(username);
      vi.clearAllMocks();

      const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(
        loginApi.default,
        {
          body: {
            username,
            password: 'testpassword',
            code: '123456',
            language: 'zh-CN'
          }
        }
      );

      expect(res.code).toBe(500);
      expect(res.error).toBe('Invalid account!');
      expect(setCookie).not.toHaveBeenCalled();
      expect(pushTrack.login).not.toHaveBeenCalled();
      expect(addAuditLog).not.toHaveBeenCalled();
    }
  );

  it('allows login when persisted status is omitted (legacy default active)', async () => {
    const username = 'legacy-omitted-status-user';
    const userRepo = injectRepo(UserRepoToken);
    const legacyUser = await userRepo.create({
      data: {
        username,
        password: 'testpassword',
        status: UserStatusEnum.active
      }
    });
    const legacyTeam = await injectRepo(TeamRepoToken).create({
      data: {
        name: `Team ${username}`,
        ownerId: legacyUser._id
      }
    });
    await initTeamFreePlan({
      teamId: String(legacyTeam._id)
    });
    const legacyTmb = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(legacyTeam._id),
        userId: String(legacyUser._id),
        status: TeamMemberStatusEnum.active,
        role: TeamMemberRoleEnum.owner
      }
    });
    await userRepo.updateProfileById({
      id: legacyUser._id,
      data: { lastLoginTmbId: String(legacyTmb._id) }
    });
    await connectionMongo.connection
      .collection('users')
      .updateOne({ _id: new Types.ObjectId(legacyUser._id) }, { $unset: { status: '' } });
    await saveLoginCode(username);
    vi.clearAllMocks();

    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username,
        password: 'testpassword',
        code: '123456',
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();
    expect(res.data.user.status).toBe(UserStatusEnum.active);
    expect(setCookie).toHaveBeenCalled();
  });

  it('should allow a pending cancellation user to recover a login session', async () => {
    await connectionMongo.connection
      .collection('users')
      .updateOne({ _id: new Types.ObjectId(testUser._id) }, { $unset: { lastLoginTmbId: 1 } });
    await injectRepo(AccountCancellationRepoToken).create({
      data: {
        userId: String(testUser._id),
        status: AccountCancellationStatus.pending,
        requestedAt: new Date()
      }
    });

    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: 'testuser',
        password: 'testpassword',
        code: '123456',
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.user.team.tmbId).toBe(String(testTmb._id));
    expect(res.data.token).toEqual(expect.any(String));
  });

  it('should create and use a personal team when multi-team login has no usable team', async () => {
    getTestInstanceConfig().proEnv.teamMode = 'multi';
    const loginUser = await injectRepo(UserRepoToken).create({
      data: {
        username: 'multi-orphan-user',
        password: 'testpassword',
        status: UserStatusEnum.active
      }
    });
    await saveLoginCode(loginUser.username);

    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: loginUser.username,
        password: 'testpassword',
        code: '123456',
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.user.team.teamName).toBe('multi-orph Team');
    expect(res.data.user.team.role).toBe('owner');
    await expect(
      connectionMongo.connection
        .collection('teams')
        .countDocuments({ ownerId: new Types.ObjectId(loginUser._id) })
    ).resolves.toBe(1);
    await expect(
      injectRepo(TeamMemberRepoToken).countByUserAndStatuses({
        userId: String(loginUser._id),
        statuses: [TeamMemberStatusEnum.active]
      })
    ).resolves.toBe(1);
    await expect(
      injectRepo(MemberGroupRepoToken).findIdByTeamAndName({
        teamId: res.data.user.team.teamId,
        name: DefaultGroupName
      })
    ).resolves.not.toBeNull();
  });

  it('should keep the user lock until a fallback login consumes its verification material', async () => {
    getTestInstanceConfig().proEnv.teamMode = 'multi';
    const loginUser = await injectRepo(UserRepoToken).create({
      data: {
        username: 'concurrent-orphan-user',
        password: 'testpassword',
        status: UserStatusEnum.active
      }
    });
    await saveLoginCode(loginUser.username);

    let releaseFirstConsume!: () => void;
    let firstConsumeReached!: () => void;
    const firstConsume = new Promise<void>((resolve) => {
      firstConsumeReached = resolve;
    });
    const consumeGate = new Promise<void>((resolve) => {
      releaseFirstConsume = resolve;
    });
    let blockedFirstConsume = false;
    await withTmpDataRepoOverride({
      method: 'deleteActiveByDataId',
      override: async (params, original) => {
        if (
          !blockedFirstConsume &&
          params.dataId === getDataId({ scene: 'login', type: 'password', key: loginUser.username })
        ) {
          blockedFirstConsume = true;
          firstConsumeReached();
          await consumeGate;
        }
        return original(params);
      },
      run: async () => {
        try {
          const firstLogin = Call<LoginByPasswordBodyType, Record<string, never>, any>(
            loginApi.default,
            {
              body: {
                username: loginUser.username,
                password: 'testpassword',
                code: '123456',
                language: 'zh-CN'
              }
            }
          );
          await firstConsume;

          const secondLogin = await Call<LoginByPasswordBodyType, Record<string, never>, any>(
            loginApi.default,
            {
              body: {
                username: loginUser.username,
                password: 'testpassword',
                code: '123456',
                language: 'zh-CN'
              }
            }
          );

          expect(secondLogin.code).not.toBe(200);
          // 验证材料消费前事务尚未提交，其他请求不应看到兜底创建的团队。
          await expect(
            connectionMongo.connection
              .collection('teams')
              .countDocuments({ ownerId: new Types.ObjectId(loginUser._id) })
          ).resolves.toBe(0);

          releaseFirstConsume();
          await expect(firstLogin).resolves.toMatchObject({ code: 200 });
          await expect(
            connectionMongo.connection
              .collection('teams')
              .countDocuments({ ownerId: new Types.ObjectId(loginUser._id) })
          ).resolves.toBe(1);
        } finally {
          releaseFirstConsume();
        }
      }
    });
  });

  it('should roll back fallback team creation and profile updates when verification consumption fails', async () => {
    getTestInstanceConfig().proEnv.teamMode = 'multi';
    const loginUser = await injectRepo(UserRepoToken).create({
      data: {
        username: 'rollback-orphan-user',
        password: 'testpassword',
        status: UserStatusEnum.active
      }
    });
    await saveLoginCode(loginUser.username);

    // 在业务写入完成后制造材料消费失败，验证团队与登录数据仍属于同一事务。
    const consumeError = new Error('verification consumption failed');
    await withTmpDataRepoOverride({
      method: 'deleteActiveByDataId',
      override: async () => {
        throw consumeError;
      },
      run: async () => {
        const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(
          loginApi.default,
          {
            body: {
              username: loginUser.username,
              password: 'testpassword',
              code: '123456',
              language: 'en'
            }
          }
        );

        expect(res.code).toBe(500);
        expect(res.error).toBe(consumeError);
        await expect(
          connectionMongo.connection
            .collection('teams')
            .countDocuments({ ownerId: new Types.ObjectId(loginUser._id) })
        ).resolves.toBe(0);
        await expect(
          connectionMongo.connection
            .collection(TeamMemberCollectionName)
            .countDocuments({ userId: new Types.ObjectId(loginUser._id) })
        ).resolves.toBe(0);
        await expect(
          connectionMongo.connection.collection('team_member_groups').countDocuments({})
        ).resolves.toBe(0);
        await expect(
          connectionMongo.connection.collection('team_orgs').countDocuments({})
        ).resolves.toBe(0);
        const userAfterFailedLogin = await injectRepo(UserRepoToken).findLoginById({
          id: loginUser._id
        });
        expect(userAfterFailedLogin?.language).toBe(loginUser.language);
        expect(userAfterFailedLogin?.lastLoginTmbId).toBeUndefined();
        await expect(
          getTmpDataCollection().findOne({
            dataId: getDataId({ scene: 'login', type: 'password', key: loginUser.username })
          })
        ).resolves.toMatchObject({ data: { preLoginCode: '123456' } });
        expect(setCookie).not.toHaveBeenCalled();
      }
    });
  });

  it('should not create a team for a pending cancellation user without a usable team', async () => {
    getTestInstanceConfig().proEnv.teamMode = 'multi';
    const loginUser = await injectRepo(UserRepoToken).create({
      data: {
        username: 'pending-orphan-user',
        password: 'testpassword',
        status: UserStatusEnum.active
      }
    });
    await injectRepo(AccountCancellationRepoToken).create({
      data: {
        userId: String(loginUser._id),
        status: AccountCancellationStatus.pending,
        requestedAt: new Date()
      }
    });
    await saveLoginCode(loginUser.username);

    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: loginUser.username,
        password: 'testpassword',
        code: '123456',
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(500);
    await expect(
      connectionMongo.connection
        .collection('teams')
        .countDocuments({ ownerId: new Types.ObjectId(loginUser._id) })
    ).resolves.toBe(0);
  });

  it('should keep single-team login failure when the user has no usable team', async () => {
    getTestInstanceConfig().proEnv.teamMode = 'single';
    const loginUser = await injectRepo(UserRepoToken).create({
      data: {
        username: 'single-orphan-user',
        password: 'testpassword',
        status: UserStatusEnum.active
      }
    });
    await saveLoginCode(loginUser.username);

    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: loginUser.username,
        password: 'testpassword',
        code: '123456',
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(500);
    await expect(
      connectionMongo.connection
        .collection('teams')
        .countDocuments({ ownerId: new Types.ObjectId(loginUser._id) })
    ).resolves.toBe(0);
  });

  it('should reject a finalizing user before profile updates and session creation', async () => {
    await injectRepo(AccountCancellationRepoToken).create({
      data: {
        userId: String(testUser._id),
        status: AccountCancellationStatus.finalizing,
        requestedAt: new Date()
      }
    });

    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: 'testuser',
        password: 'testpassword',
        code: '123456',
        language: 'en'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toEqual(
      expect.objectContaining({ message: UserErrEnum.accountCancellationPending })
    );
    await expect(
      injectRepo(UserRepoToken).findLoginById({ id: testUser._id })
    ).resolves.not.toMatchObject({
      language: 'en'
    });
    expect(setCookie).not.toHaveBeenCalled();
  });

  it('should reject login when password is incorrect', async () => {
    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: 'testuser',
        password: 'wrongpassword',
        code: '123456',
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBe(UserErrEnum.account_psw_error);
  });

  it('should update language on successful login', async () => {
    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: 'testuser',
        password: 'testpassword',
        code: '123456',
        language: 'en'
      }
    });

    expect(res.code).toBe(200);

    const updatedUser = await injectRepo(UserRepoToken).findLoginById({ id: testUser._id });
    expect(updatedUser?.language).toBe('en');
    expect(updatedUser?.lastLoginTmbId).toBe(testTmb._id);
  });

  it('should persist visitor_id on successful login', async () => {
    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: 'testuser',
        password: 'testpassword',
        code: '123456',
        fastgpt_sem: {
          visitor_id: 'visitor-1'
        },
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(200);

    const updatedUser = await injectRepo(UserRepoToken).findLoginById({ id: testUser._id });
    expect(updatedUser?.fastgpt_sem).toMatchObject({ visitor_id: 'visitor-1' });
  });

  it('should keep the stored visitor_id when login carries a different one', async () => {
    await injectRepo(UserRepoToken).updateProfileById({
      id: testUser._id,
      data: { fastgpt_sem: { visitor_id: 'stored-visitor' } }
    });

    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: 'testuser',
        password: 'testpassword',
        code: '123456',
        fastgpt_sem: {
          visitor_id: 'incoming-visitor'
        },
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(200);

    const updatedUser = await injectRepo(UserRepoToken).findLoginById({ id: testUser._id });
    expect(updatedUser?.fastgpt_sem).toMatchObject({ visitor_id: 'stored-visitor' });
  });

  it('should handle root user login correctly', async () => {
    const userRepo = injectRepo(UserRepoToken);
    const rootUser = await userRepo.create({
      data: {
        username: 'root',
        password: 'rootpassword',
        status: UserStatusEnum.active
      }
    });

    const rootTeam = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Root Team',
        ownerId: rootUser._id
      }
    });

    await initTeamFreePlan({
      teamId: String(rootTeam._id)
    });

    const rootTmb = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(rootTeam._id),
        userId: String(rootUser._id),
        status: TeamMemberStatusEnum.active,
        role: TeamMemberRoleEnum.owner
      }
    });

    await userRepo.updateProfileById({
      id: rootUser._id,
      data: { lastLoginTmbId: String(rootTmb._id) }
    });
    await saveLoginCode('root');

    const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(loginApi.default, {
      body: {
        username: 'root',
        password: 'rootpassword',
        code: '123456',
        language: 'zh-CN'
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.token).toBeDefined();
    expect(typeof res.data.token).toBe('string');
  });

  // ===== Security: NoSQL injection prevention (GHSA-jxvr-h2vx-p73r) =====

  describe('SSO password policy', () => {
    let originalFeConfigs: typeof global.feConfigs;
    let originalSystemEnv: string;
    let originalSsoHandler: typeof global.getSsoConfiguredHandler;
    beforeEach(() => {
      originalFeConfigs = global.feConfigs;
      originalSystemEnv = getSystemInstanceConfig().proEnv.ssoUrl;
      originalSsoHandler = global.getSsoConfiguredHandler;
    });

    const enableSsoPasswordPolicy = () => {
      global.getSsoConfiguredHandler = () => true;
      getSystemInstanceConfig().proEnv.ssoUrl = 'https://sso.example.com';
      getTestInstanceConfig().auth.sso.disablePasswordForSsoUsers = true;
    };

    afterEach(() => {
      global.feConfigs = originalFeConfigs;
      getSystemInstanceConfig().proEnv.ssoUrl = originalSystemEnv;
      global.getSsoConfiguredHandler = originalSsoHandler;
    });

    // disablePasswordForSsoUsers 开启后，受限 SSO 账号即便持有历史密码，
    // 也不得通过密码登录 API 登录成功；前端隐藏入口不足以兜底，必须在服务端拒绝。
    it('should reject password login for a restricted SSO user even with valid credentials', async () => {
      enableSsoPasswordPolicy();

      const ssoUser = await injectRepo(UserRepoToken).create({
        data: {
          username: 'tenant-user',
          password: 'testpassword',
          status: UserStatusEnum.active
        }
      });
      await injectRepo(UserAccountRepoToken).bind({
        data: {
          userId: String(ssoUser._id),
          type: 'sso',
          externalId: 'tenant-user',
          rawUsername: 'tenant-user'
        }
      });

      await saveLoginCode('tenant-user');

      const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(
        loginApi.default,
        {
          body: {
            username: 'tenant-user',
            password: 'testpassword',
            code: '123456',
            language: 'zh-CN'
          }
        }
      );

      expect(res.code).toBe(500);
      // guard 抛出的 UserError 经中间件后以 message 形式暴露
      expect(res.error).toEqual(
        expect.objectContaining({ message: UserErrEnum.ssoPasswordUnavailable })
      );
      // 不应签发会话
      expect(setCookie).not.toHaveBeenCalled();

      await injectRepo(UserAccountRepoToken).deleteByUserId({ userId: String(ssoUser._id) });
      await connectionMongo.connection
        .collection('users')
        .deleteOne({ _id: new Types.ObjectId(ssoUser._id) });
    });

    // 策略开启时,SSO 策略检查必须发生在密码比对之前:即使密码错误,
    // 返回的错误也应与"密码正确但被禁用"完全一致,避免侧信道泄露密码正确性。
    it('should return the same error for a restricted SSO user with wrong password (no side channel)', async () => {
      enableSsoPasswordPolicy();

      const ssoUser = await injectRepo(UserRepoToken).create({
        data: {
          username: 'tenant-user',
          password: 'testpassword',
          status: UserStatusEnum.active
        }
      });
      await injectRepo(UserAccountRepoToken).bind({
        data: {
          userId: String(ssoUser._id),
          type: 'sso',
          externalId: 'tenant-user',
          rawUsername: 'tenant-user'
        }
      });

      await saveLoginCode('tenant-user');

      const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(
        loginApi.default,
        {
          body: {
            username: 'tenant-user',
            password: 'wrongpassword',
            code: '123456',
            language: 'zh-CN'
          }
        }
      );

      expect(res.code).toBe(500);
      expect(res.error).toEqual(
        expect.objectContaining({ message: UserErrEnum.ssoPasswordUnavailable })
      );
      expect(setCookie).not.toHaveBeenCalled();

      await injectRepo(UserAccountRepoToken).deleteByUserId({ userId: String(ssoUser._id) });
      await connectionMongo.connection
        .collection('users')
        .deleteOne({ _id: new Types.ObjectId(ssoUser._id) });
    });

    it('should require verification material before revealing the SSO password policy', async () => {
      enableSsoPasswordPolicy();

      const ssoUser = await injectRepo(UserRepoToken).create({
        data: {
          username: 'tenant-user',
          password: 'testpassword',
          status: UserStatusEnum.active
        }
      });
      await injectRepo(UserAccountRepoToken).bind({
        data: {
          userId: String(ssoUser._id),
          type: 'sso',
          externalId: 'tenant-user',
          rawUsername: 'tenant-user'
        }
      });

      const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(
        loginApi.default,
        {
          body: {
            username: 'tenant-user',
            password: 'testpassword',
            code: 'invalid-code',
            language: 'zh-CN'
          }
        }
      );

      expect(res.code).toBe(500);
      expect(res.error).toEqual(
        expect.objectContaining({ message: UserErrEnum.invalidVerificationCode })
      );
      expect(setCookie).not.toHaveBeenCalled();

      await injectRepo(UserAccountRepoToken).deleteByUserId({ userId: String(ssoUser._id) });
      await connectionMongo.connection
        .collection('users')
        .deleteOne({ _id: new Types.ObjectId(ssoUser._id) });
    });

    it('fails closed without exposing Pro request details when SSO state is unavailable', async () => {
      enableSsoPasswordPolicy();
      global.getSsoConfiguredHandler = () => {
        throw new Error('synthetic-private-token');
      };
      const ssoUser = await injectRepo(UserRepoToken).create({
        data: { username: 'tenant-user', password: 'testpassword' }
      });
      await injectRepo(UserAccountRepoToken).bind({
        data: {
          userId: String(ssoUser._id),
          type: 'sso',
          externalId: 'tenant-user',
          rawUsername: 'tenant-user'
        }
      });
      await saveLoginCode('tenant-user');

      const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(
        loginApi.default,
        {
          body: {
            username: 'tenant-user',
            password: 'testpassword',
            code: '123456',
            language: 'zh-CN'
          }
        }
      );

      expect(res.code).not.toBe(200);
      expect(res.error).toEqual(
        expect.objectContaining({ message: 'SSO configuration is unavailable' })
      );
      expect(JSON.stringify(res.error)).not.toContain('synthetic-private-token');
      expect(setCookie).not.toHaveBeenCalled();

      await injectRepo(UserAccountRepoToken).deleteByUserId({ userId: String(ssoUser._id) });
      await connectionMongo.connection
        .collection('users')
        .deleteOne({ _id: new Types.ObjectId(ssoUser._id) });
    });

    it('should still allow an unbound hyphenated user to login when the policy is enabled', async () => {
      enableSsoPasswordPolicy();

      const unboundHyphenUser = await injectRepo(UserRepoToken).create({
        data: {
          username: 'tenant-user',
          password: 'testpassword',
          status: UserStatusEnum.active
        }
      });
      await saveLoginCode('tenant-user');

      const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(
        loginApi.default,
        {
          body: {
            username: 'tenant-user',
            password: 'testpassword',
            code: '123456',
            language: 'zh-CN'
          }
        }
      );

      expect(res.code).toBe(200);
      expect(res.data.token).toBeDefined();

      await connectionMongo.connection
        .collection('users')
        .deleteOne({ _id: new Types.ObjectId(unboundHyphenUser._id) });
    });

    it('should still allow a non-SSO user to login when the policy is enabled', async () => {
      enableSsoPasswordPolicy();

      const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(
        loginApi.default,
        {
          body: {
            username: 'testuser',
            password: 'testpassword',
            code: '123456',
            language: 'zh-CN'
          }
        }
      );

      expect(res.code).toBe(200);
      expect(res.data.token).toBeDefined();
    });
  });

  // ===== Security: NoSQL injection prevention (GHSA-jxvr-h2vx-p73r) =====

  describe('NoSQL injection prevention', () => {
    it('should reject password as object with MongoDB operator ($ne)', async () => {
      // GHSA-jxvr-h2vx-p73r Step 2: password: {"$ne": ""} bypasses password check
      const res = await Call<any, Record<string, never>, any>(loginApi.default, {
        body: {
          username: 'testuser',
          password: { $ne: '' },
          code: '123456',
          language: 'zh-CN'
        }
      });

      // Zod z.string() must reject object-type password
      expect(res.code).toBe(500);
      expect(res.data?.token).toBeUndefined();
      expect(res.data?.user).toBeUndefined();
    });

    it('should reject password with $regex operator', async () => {
      const res = await Call<any, Record<string, never>, any>(loginApi.default, {
        body: {
          username: 'testuser',
          password: { $regex: '.*' },
          code: '123456',
          language: 'zh-CN'
        }
      });

      expect(res.code).toBe(500);
    });

    it('should reject password with $where injection', async () => {
      const res = await Call<any, Record<string, never>, any>(loginApi.default, {
        body: {
          username: 'testuser',
          password: { $where: 'return true' },
          code: '123456',
          language: 'zh-CN'
        }
      });

      expect(res.code).toBe(500);
    });

    it('should reject username as object with MongoDB operator', async () => {
      const res = await Call<any, Record<string, never>, any>(loginApi.default, {
        body: {
          username: { $ne: '' },
          password: 'testpassword',
          code: '123456',
          language: 'zh-CN'
        }
      });

      expect(res.code).toBe(500);
    });

    it('should reject code as object with MongoDB operator', async () => {
      const res = await Call<any, Record<string, never>, any>(loginApi.default, {
        body: {
          username: 'testuser',
          password: 'testpassword',
          code: { $regex: '.*' },
          language: 'zh-CN'
        }
      });

      expect(res.code).toBe(500);
    });

    it('should reject all fields as injection objects simultaneously', async () => {
      const res = await Call<any, Record<string, never>, any>(loginApi.default, {
        body: {
          username: { $ne: '' },
          password: { $ne: '' },
          code: { $ne: '' },
          language: 'zh-CN'
        }
      });

      expect(res.code).toBe(500);
    });

    it('should reject password as non-string types (array, number)', async () => {
      const arrayRes = await Call<any, Record<string, never>, any>(loginApi.default, {
        body: {
          username: 'testuser',
          password: ['testpassword'],
          code: '123456',
          language: 'zh-CN'
        }
      });
      expect(arrayRes.code).toBe(500);

      const numberRes = await Call<any, Record<string, never>, any>(loginApi.default, {
        body: {
          username: 'testuser',
          password: 12345,
          code: '123456',
          language: 'zh-CN'
        }
      });
      expect(numberRes.code).toBe(500);
    });
  });

  it('routes login transaction to OceanBase in hybrid mode and fails closed without consuming pre-login material or writing data when verification material is absent', async () => {
    // 独立账号避免消耗其他用例共用的账号级登录限流配额。
    const username = 'hybrid-login-user';
    const hybridUser = await injectRepo(UserRepoToken).create({
      data: {
        username,
        password: 'testpassword',
        status: UserStatusEnum.active
      }
    });
    await saveLoginCode(username);

    await withHybridOceanBaseMongoRuntime(
      async ({ mockOb, oceanBaseTxSpy, mongoStartSessionSpy }) => {
        const res = await Call<LoginByPasswordBodyType, Record<string, never>, any>(
          loginApi.default,
          {
            body: {
              username: hybridUser.username,
              password: 'testpassword',
              code: '123456',
              language: 'en'
            }
          }
        );

        expect(res.code).toBe(500);
        expect(String(res.error?.message)).toBe(UserErrEnum.invalidVerificationCode);
        expect(oceanBaseTxSpy).toHaveBeenCalledTimes(1);
        expect(mongoStartSessionSpy).not.toHaveBeenCalled();
        expect(mockOb.queries.length).toBeGreaterThan(0);
        expect(mockOb.queries.every((q) => q.sql.toLowerCase().startsWith('select'))).toBe(true);
        expect(setCookie).not.toHaveBeenCalled();
      },
      {
        onQuery: (query) => {
          const lower = query.sql.toLowerCase();
          if (lower.startsWith('select') && lower.includes('from `users`')) {
            return { rows: [{ _id: String(hybridUser._id), username: hybridUser.username }] };
          }
          return { rows: [] };
        }
      }
    );

    await expect(
      getTmpDataCollection().findOne({
        dataId: getDataId({ scene: 'login', type: 'password', key: hybridUser.username })
      })
    ).resolves.toMatchObject({ data: { preLoginCode: '123456' } });
    await expect(
      injectRepo(UserRepoToken).findLoginById({ id: hybridUser._id })
    ).resolves.not.toMatchObject({ language: 'en' });
  });
});
