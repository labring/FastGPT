import { getTestInstanceConfig, setTestLicenseActive } from '@test/utils/instanceConfigSnapshot';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import type { IssuedSessionCredentials as Credentials } from '@fastgpt/global/support/user/session/type';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hashStr } from '@fastgpt/global/common/string/tools';
import type { UpdateRootPasswordBody } from '@fastgpt/global/openapi/support/user/account/password/api';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { initTeamFreePlan } from '@fastgpt/service/support/wallet/sub/utils';
import updateRootPasswordApi from '@/pages/api/support/user/account/password/updateRoot';
import { Call } from '@test/utils/request';
import { delUserAllSession, rekeyUserSession } from '@fastgpt/service/support/user/session';

vi.mock('@fastgpt/service/support/user/session', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const now = Date.now();
  return {
    ...actual,
    rekeyUserSession: vi.fn().mockResolvedValue({
      token: 'rekeyed-session',
      refreshToken: 'rt.rekeyed-session',
      session: {
        sessionId: 'current-session',
        serverTime: now,
        createdAt: now,
        accessExpiresAt: now + 900_000,
        refreshExpiresAt: now + 604_800_000,
        absoluteExpiresAt: now + 2_592_000_000,
        generation: 2,
        contextVersion: 2
      }
    }),
    delUserAllSession: vi.fn().mockResolvedValue(undefined)
  };
});

const mocks = vi.hoisted(() => ({
  withUserLock: vi.fn(),
  assertPasswordUpdateRateLimit: vi.fn()
}));

vi.mock('@fastgpt/service/common/rateLimit/interface/accountVerification', () => ({
  assertPasswordUpdateRateLimit: mocks.assertPasswordUpdateRateLimit
}));

vi.mock('@fastgpt/service/support/user/lock', () => ({
  withUserLock: mocks.withUserLock
}));

describe('password/updateRoot API', () => {
  let rootUser: any;
  let testTeam: any;
  let testTmb: any;

  const OLD_PASSWORD = 'old-root-password';

  beforeEach(async () => {
    mocks.withUserLock.mockImplementation((_userId: string, fn: () => Promise<unknown>) => fn());
    mocks.assertPasswordUpdateRateLimit.mockResolvedValue(undefined);
    getTestInstanceConfig().auth.sso.disablePasswordForSsoUsers = false;
    setTestLicenseActive(false);
    getSystemInstanceConfig().proEnv.ssoUrl = '';
    await connectionMongo.connection.collection('users').deleteMany({ username: 'root' });
    rootUser = await injectRepo(UserRepoToken).create({
      data: {
        username: 'root',
        password: hashStr(OLD_PASSWORD)
      }
    });
    testTeam = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Root Team',
        ownerId: rootUser._id
      }
    });
    await initTeamFreePlan({ teamId: String(testTeam._id) });
    testTmb = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(testTeam._id),
        userId: String(rootUser._id),
        status: TeamMemberStatusEnum.active,
        role: TeamMemberRoleEnum.owner
      }
    });
    vi.clearAllMocks();
  });

  const getAuth = (userId = String(rootUser._id), isRoot = true) =>
    ({
      userId,
      teamId: String(testTeam._id),
      tmbId: String(testTmb._id),
      isRoot,
      sessionId: 'current-session'
    }) as any;

  it('updates the root password in OSS when the old password matches', async () => {
    const newPsw = hashStr('new-root-password');
    const response = await Call<UpdateRootPasswordBody, Record<string, never>, Credentials>(
      updateRootPasswordApi,
      {
        body: {
          oldPsw: hashStr(OLD_PASSWORD),
          newPsw
        },
        auth: getAuth()
      }
    );

    expect(response.code).toBe(200);
    expect(response.data).toMatchObject({
      token: 'rekeyed-session',
      session: expect.objectContaining({ sessionId: 'current-session', contextVersion: 2 })
    });
    expect(response.data).not.toHaveProperty('refreshToken');
    expect(rekeyUserSession).toHaveBeenCalledWith({
      sessionId: 'current-session',
      passwordUpdateTime: expect.any(Date)
    });
    await expect(
      injectRepo(UserRepoToken).existsByIdAndPassword({ id: rootUser._id, password: newPsw })
    ).resolves.toBe(true);
    expect(delUserAllSession).toHaveBeenCalledWith(String(rootUser._id), ['current-session']);
  });

  it('allows reusing the current root password when the old password matches', async () => {
    const currentPsw = hashStr(OLD_PASSWORD);
    const response = await Call<UpdateRootPasswordBody, Record<string, never>, Credentials>(
      updateRootPasswordApi,
      {
        body: {
          oldPsw: currentPsw,
          newPsw: currentPsw
        },
        auth: getAuth()
      }
    );

    expect(response.code).toBe(200);
    const userRepo = injectRepo(UserRepoToken);
    await expect(
      userRepo.existsByIdAndPassword({ id: rootUser._id, password: currentPsw })
    ).resolves.toBe(true);
    const updatedUser = await userRepo.findPasswordCheckById({ id: rootUser._id });
    expect(updatedUser?.passwordUpdateTime).toBeInstanceOf(Date);
    expect(delUserAllSession).toHaveBeenCalledWith(String(rootUser._id), ['current-session']);
  });

  it('requires the old password when root already has a stored password', async () => {
    const response = await Call<UpdateRootPasswordBody, Record<string, never>, Credentials>(
      updateRootPasswordApi,
      {
        body: { newPsw: hashStr('new-root-password') },
        auth: getAuth()
      }
    );

    expect(response.code).toBe(500);
    expect(response.error).toMatchObject({ message: UserErrEnum.oldPasswordError });
    await expect(
      injectRepo(UserRepoToken).existsByIdAndPassword({
        id: rootUser._id,
        password: hashStr(OLD_PASSWORD)
      })
    ).resolves.toBe(true);
  });

  it('rejects a wrong old password', async () => {
    const response = await Call<UpdateRootPasswordBody, Record<string, never>, Credentials>(
      updateRootPasswordApi,
      {
        body: {
          oldPsw: hashStr('wrong-old-password'),
          newPsw: hashStr('new-root-password')
        },
        auth: getAuth()
      }
    );

    expect(response.code).toBe(500);
    expect(response.error).toMatchObject({ message: UserErrEnum.oldPasswordError });
    expect(delUserAllSession).not.toHaveBeenCalled();
    await expect(
      injectRepo(UserRepoToken).existsByIdAndPassword({
        id: rootUser._id,
        password: hashStr(OLD_PASSWORD)
      })
    ).resolves.toBe(true);
  });

  it('rejects non-root users', async () => {
    const userRepo = injectRepo(UserRepoToken);
    const normalUser = await userRepo.create({
      data: {
        username: 'normal-user',
        password: hashStr(OLD_PASSWORD)
      }
    });

    const response = await Call<UpdateRootPasswordBody, Record<string, never>, Credentials>(
      updateRootPasswordApi,
      {
        body: {
          oldPsw: hashStr(OLD_PASSWORD),
          newPsw: hashStr('new-password')
        },
        auth: getAuth(String(normalUser._id), false)
      }
    );

    expect(response.code).toBe(500);
    await expect(
      userRepo.existsByIdAndPassword({
        id: normalUser._id,
        password: hashStr(OLD_PASSWORD)
      })
    ).resolves.toBe(true);
  });

  it('rejects requests when commercial edition (isPlus) is active', async () => {
    setTestLicenseActive(true);

    const response = await Call<UpdateRootPasswordBody, Record<string, never>, Credentials>(
      updateRootPasswordApi,
      {
        body: {
          oldPsw: hashStr(OLD_PASSWORD),
          newPsw: hashStr('new-root-password')
        },
        auth: getAuth()
      }
    );

    expect(response.code).toBe(500);
    await expect(
      injectRepo(UserRepoToken).existsByIdAndPassword({
        id: rootUser._id,
        password: hashStr(OLD_PASSWORD)
      })
    ).resolves.toBe(true);
  });
});
