import {
  getTestInstanceConfig,
  createDefaultInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';

// 重新加载模块时保留完整测试快照；会话限制只由配置值驱动。
(global as any).systemInstanceConfig = createDefaultInstanceConfig();

const mocks = vi.hoisted(() => {
  const tokenCache = {
    create: vi.fn(),
    get: vi.fn(),
    delete: vi.fn(),
    listByUser: vi.fn(),
    replace: vi.fn()
  };
  return { tokenCache };
});

vi.mock('@fastgpt/dal/redis/session/account/sessionToken', () => ({
  SessionTokenCache: class {
    constructor() {
      return mocks.tokenCache;
    }
  }
}));

let authUserSession: typeof import('@fastgpt/service/support/user/session').authUserSession;
let createUserSession: typeof import('@fastgpt/service/support/user/session').createUserSession;
let delUserAllSession: typeof import('@fastgpt/service/support/user/session').delUserAllSession;
let originalMaxLoginSession: number;

beforeAll(async () => {
  // test/setup.ts imports the auth chain before this file, so reset it before loading the service.
  vi.resetModules();
  const sessionModule = await import('@fastgpt/service/support/user/session');
  authUserSession = sessionModule.authUserSession;
  createUserSession = sessionModule.createUserSession;
  delUserAllSession = sessionModule.delUserAllSession;
  originalMaxLoginSession = getTestInstanceConfig().security.maxLoginSession;
});

describe('user session service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tokenCache.create.mockResolvedValue(true);
    mocks.tokenCache.listByUser.mockResolvedValue([]);
    mocks.tokenCache.get.mockResolvedValue(undefined);
    mocks.tokenCache.delete.mockResolvedValue(undefined);
    mocks.tokenCache.replace.mockResolvedValue(true);
    getTestInstanceConfig().security.maxLoginSession = originalMaxLoginSession;
    if ((global as any).systemInstanceConfig?.security) {
      (global as any).systemInstanceConfig.security.maxLoginSession = originalMaxLoginSession;
    }
  });

  it('creates dual-token credentials, authenticates valid Access tokens, and rejects legacy single tokens', async () => {
    getTestInstanceConfig().security.maxLoginSession = 2;
    (global as any).systemInstanceConfig.security.maxLoginSession = 2;

    const credentials = await createUserSession({
      userId: 'user-1',
      teamId: 'team-1',
      tmbId: 'tmb-1',
      isRoot: false,
      ip: null
    });

    expect(credentials.token).toMatch(/^at\.user-1:/);
    expect(credentials.refreshToken).toMatch(/^rt\.user-1:/);
    expect(credentials.session.sessionId).toMatch(/^user-1:/);
    expect(mocks.tokenCache.create).toHaveBeenCalledWith({
      sessionId: credentials.session.sessionId,
      data: expect.objectContaining({
        userId: 'user-1',
        teamId: 'team-1',
        tmbId: 'tmb-1',
        isRoot: false,
        ip: null,
        generation: 1,
        contextVersion: 1
      })
    });
    await vi.waitFor(() => expect(mocks.tokenCache.listByUser).toHaveBeenCalledWith('user-1'));

    const storedData = mocks.tokenCache.create.mock.calls[0][0].data;
    mocks.tokenCache.get.mockResolvedValueOnce(storedData);
    await expect(authUserSession(credentials.token)).resolves.toMatchObject({
      userId: 'user-1',
      sessionId: credentials.session.sessionId,
      session: {
        sessionId: credentials.session.sessionId,
        generation: 1,
        contextVersion: 1
      }
    });

    // 旧单 Token 格式不再被接受。
    await expect(authUserSession('user-1:legacy-token')).rejects.toThrow(
      SessionErrEnum.accessInvalid
    );
    mocks.tokenCache.get.mockResolvedValueOnce(undefined);
    await expect(authUserSession(credentials.token)).rejects.toThrow(SessionErrEnum.revoked);
  });

  it('preserves an explicit root identity when creating a session for another team', async () => {
    await createUserSession({ userId: 'user-1', teamId: 'team-2', tmbId: 'tmb-2', isRoot: true });

    expect(mocks.tokenCache.create).toHaveBeenCalledWith({
      sessionId: expect.any(String),
      data: expect.objectContaining({ teamId: 'team-2', tmbId: 'tmb-2', isRoot: true })
    });
  });

  it('deletes all sessions except explicitly whitelisted session IDs', async () => {
    mocks.tokenCache.listByUser.mockResolvedValue([
      { sessionId: 'user-1:keep', data: {} },
      { sessionId: 'user-1:remove', data: {} }
    ]);

    await delUserAllSession('user-1', ['user-1:keep', undefined]);

    expect(mocks.tokenCache.delete).toHaveBeenCalledWith('user-1:remove');
    expect(mocks.tokenCache.delete).not.toHaveBeenCalledWith('user-1:keep');
  });

  it('removes the oldest sessions in background when the login limit is exceeded', async () => {
    getTestInstanceConfig().security.maxLoginSession = 2;
    (global as any).systemInstanceConfig.security.maxLoginSession = 2;
    mocks.tokenCache.listByUser.mockResolvedValue([
      { sessionId: 'user-1:old', data: { createdAt: 1000 } },
      { sessionId: 'user-1:new', data: { createdAt: 3000 } },
      { sessionId: 'user-1:middle', data: { createdAt: 2000 } }
    ]);

    await createUserSession({ userId: 'user-1', teamId: 'team-1', tmbId: 'tmb-1', isRoot: false });

    await vi.waitFor(() => expect(mocks.tokenCache.delete).toHaveBeenCalledWith('user-1:old'));
  });

  it('propagates session write errors so login fails closed', async () => {
    const error = new Error('session write failed');
    mocks.tokenCache.create.mockRejectedValue(error);

    await expect(
      createUserSession({ userId: 'user-1', teamId: 'team-1', tmbId: 'tmb-1', isRoot: false })
    ).rejects.toBe(error);
  });
});
