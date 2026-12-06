import {
  getTestInstanceConfig,
  createDefaultInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// 重新加载模块时保留完整测试快照；会话限制只由配置值驱动。
(global as any).systemInstanceConfig = createDefaultInstanceConfig();

const mocks = vi.hoisted(() => {
  const tokenCache = { get: vi.fn(), delete: vi.fn(), listByUser: vi.fn() };
  const cache = {
    delete: vi.fn(),
    deleteMany: vi.fn(),
    get: vi.fn(),
    listByUser: vi.fn(),
    set: vi.fn()
  };
  return {
    cache,
    tokenCache,
    SessionCache: class MockSessionCache {
      constructor() {
        return cache;
      }
    }
  };
});

vi.mock('@fastgpt/dal/redis/caches', () => ({
  SessionCache: mocks.SessionCache
}));

vi.mock('@fastgpt/dal/redis/caches/sessionToken', () => ({
  SessionTokenCache: class {
    constructor() {
      return mocks.tokenCache;
    }
  }
}));

import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';

let authUserSession: typeof import('@fastgpt/service/support/user/session').authUserSession;
let createUserSession: typeof import('@fastgpt/service/support/user/session').createUserSession;
let delUserAllSession: typeof import('@fastgpt/service/support/user/session').delUserAllSession;
let serviceEnv: typeof import('@fastgpt/service/env').serviceEnv;
let originalMaxLoginSession: number;

beforeAll(async () => {
  // test/setup.ts imports the auth chain before this file, so reset it before loading the service.
  vi.resetModules();
  ({ serviceEnv } = await import('@fastgpt/service/env'));
  const sessionModule = await import('@fastgpt/service/support/user/session');
  authUserSession = sessionModule.authUserSession;
  createUserSession = sessionModule.createUserSession;
  delUserAllSession = sessionModule.delUserAllSession;
  originalMaxLoginSession = getTestInstanceConfig().security.maxLoginSession;
});

describe('user session service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    serviceEnv.AUTH_DUAL_TOKEN_ENABLED = false;
    mocks.tokenCache.listByUser.mockResolvedValue([]);
    mocks.tokenCache.get.mockResolvedValue(undefined);
    mocks.tokenCache.delete.mockResolvedValue(undefined);
    mocks.cache.delete.mockResolvedValue(undefined);
    mocks.cache.deleteMany.mockResolvedValue(undefined);
    mocks.cache.get.mockResolvedValue({
      userId: 'user-1',
      teamId: 'team-1',
      tmbId: 'tmb-1',
      isRoot: false,
      createdAt: 1000
    });
    mocks.cache.listByUser.mockResolvedValue([]);
    mocks.cache.set.mockResolvedValue(undefined);
    getTestInstanceConfig().security.maxLoginSession = originalMaxLoginSession;
    if ((global as any).systemInstanceConfig?.security) {
      (global as any).systemInstanceConfig.security.maxLoginSession = originalMaxLoginSession;
    }
  });

  it('returns a typed session and maps a missing session to unauthorized', async () => {
    await expect(authUserSession('user-1:token-1')).resolves.toEqual(
      expect.objectContaining({ userId: 'user-1' })
    );

    mocks.cache.get.mockResolvedValueOnce(undefined);
    await expect(authUserSession('user-1:missing')).rejects.toBe(ERROR_ENUM.unAuthorization);
  });

  it('creates a session with the historical fields and starts background cleanup', async () => {
    getTestInstanceConfig().security.maxLoginSession = 2;
    (global as any).systemInstanceConfig.security.maxLoginSession = 2;

    const { token: sessionId } = await createUserSession({
      userId: 'user-1',
      teamId: 'team-1',
      tmbId: 'tmb-1',
      isRoot: false,
      ip: null
    });

    expect(sessionId).toMatch(/^user-1:/);
    expect(mocks.cache.set).toHaveBeenCalledWith({
      sessionId,
      data: {
        userId: 'user-1',
        teamId: 'team-1',
        tmbId: 'tmb-1',
        isRoot: false,
        createdAt: expect.any(Number),
        ip: null
      }
    });
    await vi.waitFor(() => expect(mocks.cache.listByUser).toHaveBeenCalledWith('user-1'));
  });

  it('preserves an explicit root identity when creating a session for another team', async () => {
    await createUserSession({ userId: 'user-1', teamId: 'team-2', tmbId: 'tmb-2', isRoot: true });

    expect(mocks.cache.set).toHaveBeenCalledWith({
      sessionId: expect.any(String),
      data: expect.objectContaining({ teamId: 'team-2', tmbId: 'tmb-2', isRoot: true })
    });
  });

  it('deletes all sessions except explicitly whitelisted session IDs', async () => {
    mocks.cache.listByUser.mockResolvedValue([
      { sessionId: 'user-1:keep', data: {} },
      { sessionId: 'user-1:remove', data: {} }
    ]);

    await delUserAllSession('user-1', ['user-1:keep', undefined]);

    expect(mocks.cache.delete).toHaveBeenCalledWith('user-1:remove');
  });

  it('removes the oldest sessions in background when the login limit is exceeded', async () => {
    getTestInstanceConfig().security.maxLoginSession = 2;
    (global as any).systemInstanceConfig.security.maxLoginSession = 2;
    mocks.cache.listByUser.mockResolvedValue([
      { sessionId: 'user-1:old', data: { createdAt: 1000 } },
      { sessionId: 'user-1:new', data: { createdAt: 3000 } },
      { sessionId: 'user-1:middle', data: { createdAt: 2000 } }
    ]);

    await createUserSession({ userId: 'user-1', teamId: 'team-1', tmbId: 'tmb-1', isRoot: false });

    await vi.waitFor(() => expect(mocks.cache.delete).toHaveBeenCalledWith('user-1:old'));
  });

  it('propagates session write errors so login fails closed', async () => {
    const error = new Error('session write failed');
    mocks.cache.set.mockRejectedValue(error);

    await expect(
      createUserSession({ userId: 'user-1', teamId: 'team-1', tmbId: 'tmb-1', isRoot: false })
    ).rejects.toBe(error);
  });
});
