import { getTestInstanceConfig, setTestLicenseActive } from '@test/utils/instanceConfigSnapshot';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import type { IssuedSessionCredentials as Credentials } from '@fastgpt/global/support/user/session/type';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashStr } from '@fastgpt/global/common/string/tools';
import type { UpdatePasswordBody } from '@fastgpt/global/openapi/support/user/account/password/api';
import { createPasswordChangeSession } from '@fastgpt/service/support/user/account/password/service';
import { expireTmpDataByFilter } from '@test/utils/tmpDataFixture';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { MongoUser } from '@fastgpt/service/support/user/schema';
import { MongoTeam } from '@fastgpt/service/support/user/team/teamSchema';
import { MongoTeamMember } from '@fastgpt/service/support/user/team/teamMemberSchema';
import { initTeamFreePlan } from '@fastgpt/service/support/wallet/sub/utils';
import updatePasswordApi from '@/pages/api/support/user/account/password/update';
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

describe('password/update API', () => {
  let originalSsoHandler: typeof global.getSsoConfiguredHandler;
  let testUser: any;
  let testTeam: any;
  let testTmb: any;

  const OLD_PASSWORD = 'old-password';

  beforeEach(async () => {
    originalSsoHandler = global.getSsoConfiguredHandler;
    mocks.withUserLock.mockImplementation((_userId: string, fn: () => Promise<unknown>) => fn());
    mocks.assertPasswordUpdateRateLimit.mockResolvedValue(undefined);
    getTestInstanceConfig().auth.sso.disablePasswordForSsoUsers = false;
    setTestLicenseActive(false);
    getSystemInstanceConfig().proEnv.ssoUrl = '';
    testUser = await MongoUser.create({
      username: 'password-update-user',
      password: hashStr(OLD_PASSWORD)
    });
    testTeam = await MongoTeam.create({
      name: 'Password Update Team',
      ownerId: testUser._id
    });
    await initTeamFreePlan({ teamId: String(testTeam._id) });
    testTmb = await MongoTeamMember.create({
      teamId: testTeam._id,
      userId: testUser._id,
      status: 'active',
      role: 'owner'
    });
    vi.clearAllMocks();
  });

  afterEach(() => {
    global.getSsoConfiguredHandler = originalSsoHandler;
  });

  const getAuth = (userId = String(testUser._id), isRoot = false) =>
    ({
      userId,
      teamId: String(testTeam._id),
      tmbId: String(testTmb._id),
      isRoot,
      sessionId: 'current-session'
    }) as any;

  const getBody = async ({
    userId = String(testUser._id),
    newPsw = hashStr('new-password')
  }: {
    userId?: string;
    newPsw?: string;
  } = {}): Promise<UpdatePasswordBody> => ({
    newPsw,
    passwordChangeSession: (
      await createPasswordChangeSession({ userId, loginSessionId: 'current-session' })
    ).sessionId
  });

  it.each([false, true])(
    'returns replacement credentials without exposing browser Refresh (native=%s)',
    async (native) => {
      const now = Date.now();
      const credentials = {
        token: 'at.replacement',
        refreshToken: 'rt.replacement',
        session: {
          sessionId: 'user:device',
          contextVersion: 2,
          generation: 2,
          serverTime: now,
          createdAt: now,
          accessExpiresAt: now + 900_000,
          refreshExpiresAt: now + 604_800_000,
          absoluteExpiresAt: now + 2_592_000_000
        }
      };
      vi.mocked(rekeyUserSession).mockResolvedValueOnce(credentials);
      const response = await Call(updatePasswordApi, {
        body: await getBody(),
        auth: getAuth(),
        headers: {
          'x-fastgpt-session-transport': 'header',
          ...(native ? {} : { origin: 'https://fastgpt.example.com' })
        }
      });
      expect(response.code).toBe(200);
      expect(response.data).toEqual(
        native ? credentials : { token: credentials.token, session: credentials.session }
      );
    }
  );

  it('updates an existing password and its update time', async () => {
    const body = await getBody();
    const response = await Call<UpdatePasswordBody, Record<string, never>, Credentials>(
      updatePasswordApi,
      {
        body,
        auth: getAuth()
      }
    );

    expect(response.code).toBe(200);
    expect(mocks.assertPasswordUpdateRateLimit).toHaveBeenCalledWith({
      account: String(testUser._id),
      limit: expect.any(Number)
    });
    expect(mocks.withUserLock).toHaveBeenCalledWith(String(testUser._id), expect.any(Function));
    expect(await MongoUser.exists({ _id: testUser._id, password: body.newPsw })).toBeTruthy();
    const updatedUser = await MongoUser.findById(testUser._id).lean();
    expect(updatedUser?.passwordUpdateTime).toBeInstanceOf(Date);
  });

  it('rejects password updates after the per-user rate limit is reached', async () => {
    const body = await getBody();
    mocks.assertPasswordUpdateRateLimit.mockRejectedValueOnce(new Error('rate limited'));

    const response = await Call<UpdatePasswordBody, Record<string, never>, Credentials>(
      updatePasswordApi,
      { body, auth: getAuth() }
    );

    expect(response.code).toBe(500);
    expect(mocks.withUserLock).not.toHaveBeenCalled();
    expect(
      await MongoUser.exists({ _id: testUser._id, password: hashStr(OLD_PASSWORD) })
    ).toBeTruthy();
  });

  it('consumes the session after a successful password update', async () => {
    const body = await getBody();
    const response = await Call<UpdatePasswordBody, Record<string, never>, Credentials>(
      updatePasswordApi,
      { body, auth: getAuth() }
    );

    expect(response.code).toBe(200);
    const reuseResponse = await Call<UpdatePasswordBody, Record<string, never>, Credentials>(
      updatePasswordApi,
      { body, auth: getAuth() }
    );
    expect(reuseResponse.code).toBe(500);
  });
  it('rejects a session issued for a different login Session', async () => {
    const body = await getBody();
    const response = await Call<UpdatePasswordBody, Record<string, never>, Credentials>(
      updatePasswordApi,
      {
        body,
        auth: { ...getAuth(), sessionId: 'another-session' }
      }
    );

    expect(response.code).toBe(500);
    expect(
      await MongoUser.exists({ _id: testUser._id, password: hashStr(OLD_PASSWORD) })
    ).toBeTruthy();
  });

  it('rejects an expired password change session', async () => {
    const body = await getBody();
    await expireTmpDataByFilter({
      filter: { data: { userId: String(testUser._id), loginSessionId: 'current-session' } }
    });

    const response = await Call<UpdatePasswordBody, Record<string, never>, Credentials>(
      updatePasswordApi,
      { body, auth: getAuth() }
    );

    expect(response.code).toBe(500);
    expect(
      await MongoUser.exists({ _id: testUser._id, password: hashStr(OLD_PASSWORD) })
    ).toBeTruthy();
  });

  it('keeps the session available when the password update is rejected', async () => {
    const body = await getBody({ newPsw: hashStr('retried-password') });
    await MongoUser.updateOne({ _id: testUser._id }, { status: UserStatusEnum.forbidden });

    const rejectedResponse = await Call<UpdatePasswordBody, Record<string, never>, Credentials>(
      updatePasswordApi,
      { body, auth: getAuth() }
    );

    expect(rejectedResponse.code).toBe(500);

    await MongoUser.updateOne({ _id: testUser._id }, { status: UserStatusEnum.active });

    const retryResponse = await Call<UpdatePasswordBody, Record<string, never>, Credentials>(
      updatePasswordApi,
      { body, auth: getAuth() }
    );

    expect(retryResponse.code).toBe(200);
    expect(
      await MongoUser.exists({ _id: testUser._id, password: hashStr('retried-password') })
    ).toBeTruthy();
  });

  it('sets the first password for an account without a stored password', async () => {
    const userWithoutPassword = await MongoUser.create({ username: 'password-first-set-user' });
    const body = await getBody({ userId: String(userWithoutPassword._id) });

    const response = await Call<UpdatePasswordBody, Record<string, never>, Credentials>(
      updatePasswordApi,
      {
        body,
        auth: getAuth(String(userWithoutPassword._id))
      }
    );

    expect(response.code).toBe(200);
    expect(
      await MongoUser.exists({ _id: userWithoutPassword._id, password: body.newPsw })
    ).toBeTruthy();
    const updatedUser = await MongoUser.findById(userWithoutPassword._id).lean();
    expect(updatedUser?.passwordUpdateTime).toBeInstanceOf(Date);
  });

  it('allows reusing the current password when a stored password exists', async () => {
    const response = await Call<UpdatePasswordBody, Record<string, never>, Credentials>(
      updatePasswordApi,
      {
        body: await getBody({ newPsw: hashStr(OLD_PASSWORD) }),
        auth: getAuth()
      }
    );

    expect(response.code).toBe(200);
    expect(
      await MongoUser.exists({ _id: testUser._id, password: hashStr(OLD_PASSWORD) })
    ).toBeTruthy();
    const updatedUser = await MongoUser.findById(testUser._id).lean();
    expect(updatedUser?.passwordUpdateTime).toBeInstanceOf(Date);
  });

  it('rejects a token issued for another user', async () => {
    const response = await Call<UpdatePasswordBody, Record<string, never>, Credentials>(
      updatePasswordApi,
      {
        body: await getBody({ userId: 'another-user' }),
        auth: getAuth()
      }
    );

    expect(response.code).toBe(500);
    expect(
      await MongoUser.exists({ _id: testUser._id, password: hashStr(OLD_PASSWORD) })
    ).toBeTruthy();
  });

  it('rejects a missing password change session', async () => {
    const response = await Call<any, Record<string, never>, Credentials>(updatePasswordApi, {
      body: { newPsw: hashStr('new-password') },
      auth: getAuth()
    });

    expect(response.code).toBe(500);
    expect(
      await MongoUser.exists({ _id: testUser._id, password: hashStr(OLD_PASSWORD) })
    ).toBeTruthy();
  });

  it('rejects non-string password input', async () => {
    const invalidPasswordResponse = await Call<any, Record<string, never>, Credentials>(
      updatePasswordApi,
      {
        body: {
          newPsw: { $ne: '' },
          passwordChangeSession: (
            await createPasswordChangeSession({
              userId: String(testUser._id),
              loginSessionId: 'current-session'
            })
          ).sessionId
        },
        auth: getAuth()
      }
    );

    expect(invalidPasswordResponse.code).toBe(500);
  });

  it('allows root to change password with a valid password change session', async () => {
    const body = await getBody();
    const response = await Call<UpdatePasswordBody, Record<string, never>, Credentials>(
      updatePasswordApi,
      {
        body,
        auth: getAuth(String(testUser._id), true)
      }
    );

    // root 不再被 isRoot 拦在入口：密码改由运行期维护，页面改密路径与普通用户一致。
    expect(response.code).toBe(200);
    expect(
      await MongoUser.exists({ _id: testUser._id, password: hashStr('new-password') })
    ).toBeTruthy();
  });

  it('rejects requests without a current Session', async () => {
    const response = await Call<UpdatePasswordBody, Record<string, never>, Credentials>(
      updatePasswordApi,
      {
        body: await getBody()
      }
    );

    expect(response.code).toBe(500);
  });

  it('rejects a restricted SSO user before changing password or sessions', async () => {
    global.getSsoConfiguredHandler = () => true;
    await MongoUser.updateOne({ _id: testUser._id }, { username: 'tenant-user' });
    getSystemInstanceConfig().proEnv.ssoUrl = 'https://sso.example.com';
    getTestInstanceConfig().auth.sso.disablePasswordForSsoUsers = true;
    vi.mocked(delUserAllSession).mockClear();

    const response = await Call<UpdatePasswordBody, Record<string, never>, Credentials>(
      updatePasswordApi,
      {
        body: await getBody(),
        auth: getAuth()
      }
    );

    expect(response.code).toBe(500);
    expect(response.error).toMatchObject({ message: UserErrEnum.ssoPasswordUnavailable });
    expect(delUserAllSession).not.toHaveBeenCalled();
    await expect(
      MongoUser.exists({ _id: testUser._id, password: hashStr(OLD_PASSWORD) })
    ).resolves.toBeTruthy();
    const unchangedUser = await MongoUser.findById(testUser._id).lean();
    expect(unchangedUser?.passwordUpdateTime).toBeUndefined();
  });
});
