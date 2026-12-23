import { getTestInstanceConfig, setTestLicenseActive } from '@test/utils/instanceConfigSnapshot';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import type { IssuedSessionCredentials as Credentials } from '@fastgpt/global/support/user/session/type';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import type { ActivateAccountBody } from '@fastgpt/global/openapi/support/user/account/password/api';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { delUserAllSession, rekeyUserSession } from '@fastgpt/service/support/user/session';
import activateAccountApi from '@/pages/api/support/user/account/password/activate';
import { Call } from '@test/utils/request';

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

const OLD_PASSWORD = 'old-password';
const NEW_PASSWORD = 'brand-new-password';

describe('password/activate API', () => {
  let originalSsoHandler: typeof global.getSsoConfiguredHandler;
  let pendingUser: any;
  let normalUser: any;

  beforeEach(async () => {
    originalSsoHandler = global.getSsoConfiguredHandler;
    mocks.withUserLock.mockImplementation((_userId: string, fn: () => Promise<unknown>) => fn());
    mocks.assertPasswordUpdateRateLimit.mockResolvedValue(undefined);
    getTestInstanceConfig().auth.sso.disablePasswordForSsoUsers = false;
    setTestLicenseActive(false);
    getSystemInstanceConfig().proEnv.ssoUrl = '';

    const userRepo = injectRepo(UserRepoToken);
    // 待激活账号（新口令落库后应标记为已激活）。
    pendingUser = await userRepo.create({
      data: {
        username: 'activate-api-pending',
        password: hashStr(OLD_PASSWORD),
        status: UserStatusEnum.inactive
      }
    });
    // 默认已激活的账号，用于验证不能重放激活接口。
    normalUser = await userRepo.create({
      data: {
        username: 'activate-api-normal',
        password: hashStr(OLD_PASSWORD)
      }
    });

    vi.clearAllMocks();
  });

  afterEach(() => {
    global.getSsoConfiguredHandler = originalSsoHandler;
  });

  // 目标账号恒为 authCert 解析出的 userId，teamId / tmbId 只用于审计日志（已被全局 mock）。
  const getAuth = (userId = String(pendingUser._id), overrides: Record<string, unknown> = {}) =>
    ({
      userId,
      teamId: 'activate-team',
      tmbId: 'activate-tmb',
      isRoot: false,
      sessionId: 'current-session',
      ...overrides
    }) as any;

  const getBody = ({
    newPsw = hashStr(NEW_PASSWORD)
  }: { newPsw?: string } = {}): ActivateAccountBody => ({ newPsw });

  it('activates the account, rekeys the current session, and revokes the other sessions on success', async () => {
    const response = await Call<ActivateAccountBody, Record<string, never>, Credentials>(
      activateAccountApi,
      { body: getBody(), auth: getAuth() }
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
    expect(mocks.assertPasswordUpdateRateLimit).toHaveBeenCalledWith({
      account: String(pendingUser._id),
      limit: expect.any(Number)
    });
    expect(mocks.withUserLock).toHaveBeenCalledWith(String(pendingUser._id), expect.any(Function));
    const userRepo = injectRepo(UserRepoToken);
    await expect(
      userRepo.existsByIdAndPassword({ id: pendingUser._id, password: hashStr(NEW_PASSWORD) })
    ).resolves.toBe(true);
    await expect(
      userRepo.existsByIdAndStatus({ id: pendingUser._id, status: UserStatusEnum.active })
    ).resolves.toBe(true);
    // 发起改密的 Session 保留，其余注销（与其他改密路径一致）。
    expect(delUserAllSession).toHaveBeenCalledWith(String(pendingUser._id), ['current-session']);
  });

  it('no longer accepts an old password field', async () => {
    const response = await Call<any, Record<string, never>, Credentials>(activateAccountApi, {
      body: { ...getBody(), oldPsw: hashStr(OLD_PASSWORD) },
      auth: getAuth()
    });

    expect(response.error).toBeInstanceOf(ApiRequestInputParseError);
    const userRepo = injectRepo(UserRepoToken);
    await expect(
      userRepo.existsByIdAndPassword({ id: pendingUser._id, password: hashStr(OLD_PASSWORD) })
    ).resolves.toBe(true);
    await expect(
      userRepo.existsByIdAndStatus({ id: pendingUser._id, status: UserStatusEnum.inactive })
    ).resolves.toBe(true);
  });

  it('rejects an account that is not pending activation', async () => {
    // 已激活账号必须拒绝：本端点不校验旧密码，只能用于首次激活。
    const response = await Call<ActivateAccountBody, Record<string, never>, Credentials>(
      activateAccountApi,
      {
        body: getBody(),
        auth: getAuth(String(normalUser._id))
      }
    );

    expect(response.code).toBe(500);
    expect(response.error).toMatchObject({
      message: UserErrEnum.passwordChangeAuthorizationInvalid
    });
    expect(delUserAllSession).not.toHaveBeenCalled();
    await expect(
      injectRepo(UserRepoToken).existsByIdAndPassword({
        id: normalUser._id,
        password: hashStr(OLD_PASSWORD)
      })
    ).resolves.toBe(true);
  });

  it('allows non-root accounts when the commercial license is active', async () => {
    setTestLicenseActive(true);
    const response = await Call<ActivateAccountBody, Record<string, never>, Credentials>(
      activateAccountApi,
      { body: getBody(), auth: getAuth() }
    );

    // 商业版本的普通账号仍可使用激活流程；该端点不要求旧密码。
    expect(response.code).toBe(200);
    const userRepo = injectRepo(UserRepoToken);
    await expect(
      userRepo.existsByIdAndPassword({ id: pendingUser._id, password: hashStr(NEW_PASSWORD) })
    ).resolves.toBe(true);
    await expect(
      userRepo.existsByIdAndStatus({ id: pendingUser._id, status: UserStatusEnum.active })
    ).resolves.toBe(true);
    expect(delUserAllSession).toHaveBeenCalledWith(String(pendingUser._id), ['current-session']);
  });

  it('allows reusing the current password and activates the account', async () => {
    const response = await Call<ActivateAccountBody, Record<string, never>, Credentials>(
      activateAccountApi,
      { body: getBody({ newPsw: hashStr(OLD_PASSWORD) }), auth: getAuth() }
    );

    expect(response.code).toBe(200);
    const userRepo = injectRepo(UserRepoToken);
    await expect(
      userRepo.existsByIdAndPassword({ id: pendingUser._id, password: hashStr(OLD_PASSWORD) })
    ).resolves.toBe(true);
    await expect(
      userRepo.existsByIdAndStatus({ id: pendingUser._id, status: UserStatusEnum.active })
    ).resolves.toBe(true);
    expect(delUserAllSession).toHaveBeenCalledWith(String(pendingUser._id), ['current-session']);
  });

  it('rejects the request before the lock when the per-user rate limit is reached', async () => {
    mocks.assertPasswordUpdateRateLimit.mockRejectedValueOnce(new Error('rate limited'));

    const response = await Call<ActivateAccountBody, Record<string, never>, Credentials>(
      activateAccountApi,
      { body: getBody(), auth: getAuth() }
    );

    expect(response.code).toBe(500);
    expect(mocks.withUserLock).not.toHaveBeenCalled();
    await expect(
      injectRepo(UserRepoToken).existsByIdAndPassword({
        id: pendingUser._id,
        password: hashStr(OLD_PASSWORD)
      })
    ).resolves.toBe(true);
  });

  it('rejects unknown body fields instead of applying them to another account', async () => {
    const withUserId = await Call<any, Record<string, never>, Credentials>(activateAccountApi, {
      body: { ...getBody(), userId: String(normalUser._id) },
      auth: getAuth()
    });
    // 密码入参必须是 64 位 SHA-256 摘要，前端传入明文摘要以外的东西一律拒绝。
    const withPlainPassword = await Call<any, Record<string, never>, Credentials>(
      activateAccountApi,
      { body: getBody({ newPsw: 'plain-password' }), auth: getAuth() }
    );

    // ActivateAccountBodySchema 是 .strict() 的，未知字段在入参校验阶段即被
    // ApiRequestInputParseError 拒绝（生产入口层映射为 400）。应用测试的 createApiEntry
    // 是被 mock 的简化版本，会把一切异常折叠成 500，因此断言错误类型本身。
    expect(withUserId.error).toBeInstanceOf(ApiRequestInputParseError);
    expect(withPlainPassword.error).toBeInstanceOf(ApiRequestInputParseError);
    expect(withUserId.code).toBe(500);
    expect(withPlainPassword.code).toBe(500);
    await expect(
      injectRepo(UserRepoToken).existsByIdAndPassword({
        id: normalUser._id,
        password: hashStr(OLD_PASSWORD)
      })
    ).resolves.toBe(true);
  });

  it('rejects requests without a current Session', async () => {
    const response = await Call<ActivateAccountBody, Record<string, never>, Credentials>(
      activateAccountApi,
      {
        body: getBody(),
        auth: getAuth(String(pendingUser._id), { sessionId: undefined })
      }
    );

    expect(response.code).toBe(500);
    await expect(
      injectRepo(UserRepoToken).existsByIdAndPassword({
        id: pendingUser._id,
        password: hashStr(OLD_PASSWORD)
      })
    ).resolves.toBe(true);
  });

  it('rejects a restricted SSO user before changing password or sessions', async () => {
    const userRepo = injectRepo(UserRepoToken);
    global.getSsoConfiguredHandler = () => true;
    await userRepo.updateProfileById({
      id: pendingUser._id,
      data: { username: 'tenant-user' }
    });
    await injectRepo(UserAccountRepoToken).bind({
      data: {
        userId: String(pendingUser._id),
        type: 'sso',
        externalId: 'tenant-user',
        rawUsername: 'tenant-user'
      }
    });
    // SSO 接入状态来自 Pro，feConfigs 只承载策略开关。
    getSystemInstanceConfig().proEnv.ssoUrl = 'https://sso.example.com';
    getTestInstanceConfig().auth.sso.disablePasswordForSsoUsers = true;
    const response = await Call<ActivateAccountBody, Record<string, never>, Credentials>(
      activateAccountApi,
      { body: getBody(), auth: getAuth() }
    );

    expect(response.code).toBe(500);
    expect(response.error).toMatchObject({ message: UserErrEnum.ssoPasswordUnavailable });
    expect(delUserAllSession).not.toHaveBeenCalled();
    await expect(
      userRepo.existsByIdAndPassword({ id: pendingUser._id, password: hashStr(OLD_PASSWORD) })
    ).resolves.toBe(true);
    await expect(
      userRepo.existsByIdAndStatus({ id: pendingUser._id, status: UserStatusEnum.inactive })
    ).resolves.toBe(true);
  });

  it('allows an unbound hyphenated user to activate when SSO password policy is enabled', async () => {
    const userRepo = injectRepo(UserRepoToken);
    global.getSsoConfiguredHandler = () => true;
    await userRepo.updateProfileById({
      id: pendingUser._id,
      data: { username: 'tenant-user' }
    });
    getSystemInstanceConfig().proEnv.ssoUrl = 'https://sso.example.com';
    getTestInstanceConfig().auth.sso.disablePasswordForSsoUsers = true;

    const response = await Call<ActivateAccountBody, Record<string, never>, Credentials>(
      activateAccountApi,
      { body: getBody(), auth: getAuth() }
    );

    expect(response.code).toBe(200);
    await expect(
      userRepo.existsByIdAndStatus({ id: pendingUser._id, status: UserStatusEnum.active })
    ).resolves.toBe(true);
  });
});
