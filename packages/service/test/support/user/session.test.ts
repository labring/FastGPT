import {
  getTestInstanceConfig,
  createDefaultInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { parseSessionDeviceInfo } from '@fastgpt/service/support/user/session/device';
import { getFakeUsers } from '@test/datas/users';

// 重新加载模块时保留完整测试快照；会话限制只由配置值驱动。
(global as any).systemInstanceConfig = createDefaultInstanceConfig();

const mocks = vi.hoisted(() => {
  const tokenCache = {
    create: vi.fn(),
    get: vi.fn(),
    delete: vi.fn(),
    listSessionIdsByUser: vi.fn(),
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
let getTeamSwitchSession: typeof import('@fastgpt/service/support/user/session').getTeamSwitchSession;
let getUserSessionCount: typeof import('@fastgpt/service/support/user/session').getUserSessionCount;
let rekeyUserSession: typeof import('@fastgpt/service/support/user/session').rekeyUserSession;
let findActiveSessionAccount: typeof import('@fastgpt/service/support/user/session/service').findActiveSessionAccount;
let originalMaxLoginSession: number;

beforeAll(async () => {
  // test/setup.ts imports the auth chain before this file, so reset it before loading the service.
  vi.resetModules();
  const sessionModule = await import('@fastgpt/service/support/user/session');
  const sessionServiceModule = await import('@fastgpt/service/support/user/session/service');
  authUserSession = sessionModule.authUserSession;
  createUserSession = sessionModule.createUserSession;
  delUserAllSession = sessionModule.delUserAllSession;
  getTeamSwitchSession = sessionModule.getTeamSwitchSession;
  getUserSessionCount = sessionModule.getUserSessionCount;
  rekeyUserSession = sessionModule.rekeyUserSession;
  findActiveSessionAccount = sessionServiceModule.findActiveSessionAccount;
  originalMaxLoginSession = getTestInstanceConfig().security.maxLoginSession;
});

describe('user session service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tokenCache.create.mockResolvedValue(true);
    mocks.tokenCache.listSessionIdsByUser.mockResolvedValue([]);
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

  it('deletes and counts user sessions by scanned IDs without deserializing session values', async () => {
    mocks.tokenCache.listSessionIdsByUser.mockResolvedValue([
      'user-1:keep',
      'user-1:remove',
      'user-1:corrupt'
    ]);

    await expect(getUserSessionCount('user-1')).resolves.toBe(3);
    await delUserAllSession('user-1', ['user-1:keep', undefined]);

    expect(mocks.tokenCache.listByUser).not.toHaveBeenCalled();
    expect(mocks.tokenCache.get).not.toHaveBeenCalled();
    expect(mocks.tokenCache.delete).toHaveBeenCalledWith('user-1:remove');
    expect(mocks.tokenCache.delete).toHaveBeenCalledWith('user-1:corrupt');
    expect(mocks.tokenCache.delete).not.toHaveBeenCalledWith('user-1:keep');
  });

  it('normalizes uppercase 24-hex userId across session creation, count, and revocation', async () => {
    const userId = '65f0000000000000000000ab';
    const teamId = '65f0000000000000000000ac';
    const tmbId = '65f0000000000000000000ad';

    const credentials = await createUserSession({
      userId: userId.toUpperCase(),
      teamId: teamId.toUpperCase(),
      tmbId: tmbId.toUpperCase(),
      isRoot: false
    });
    expect(mocks.tokenCache.create).toHaveBeenCalledWith({
      sessionId: credentials.session.sessionId,
      data: expect.objectContaining({ userId, teamId, tmbId })
    });

    mocks.tokenCache.listSessionIdsByUser.mockResolvedValueOnce([credentials.session.sessionId]);
    await expect(getUserSessionCount(userId.toUpperCase())).resolves.toBe(1);
    expect(mocks.tokenCache.listSessionIdsByUser).toHaveBeenCalledWith(userId);

    mocks.tokenCache.listSessionIdsByUser.mockResolvedValueOnce([credentials.session.sessionId]);
    await delUserAllSession(userId.toUpperCase());
    expect(mocks.tokenCache.listSessionIdsByUser).toHaveBeenCalledWith(userId);
    expect(mocks.tokenCache.delete).toHaveBeenCalledWith(credentials.session.sessionId);

    mocks.tokenCache.get.mockResolvedValueOnce(undefined);
    await expect(authUserSession(credentials.token)).rejects.toThrow(SessionErrEnum.revoked);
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

  it('parses structured CLI, browser, API, and fallback device info from request headers', () => {
    expect(
      parseSessionDeviceInfo({
        headers: {
          'x-fastgpt-client': 'fastgpt-cli/0.1.0-beta.7 (darwin-arm64; node/v22.23.2)',
          'user-agent': 'undici'
        }
      })
    ).toEqual({
      clientType: 'cli',
      clientName: 'FastGPT CLI',
      clientVersion: '0.1.0-beta.7',
      os: 'macOS',
      arch: 'arm64',
      runtime: 'node/v22.23.2',
      deviceKind: 'cli'
    });

    expect(
      parseSessionDeviceInfo({
        headers: {
          'user-agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        }
      })
    ).toEqual({
      clientType: 'browser',
      clientName: 'Chrome',
      clientVersion: '131.0.0.0',
      os: 'macOS',
      deviceKind: 'desktop'
    });

    expect(
      parseSessionDeviceInfo({
        headers: {
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.51'
        }
      })
    ).toEqual({
      clientType: 'browser',
      clientName: 'Edge',
      clientVersion: '131.0.2903.51',
      os: 'Windows',
      deviceKind: 'desktop'
    });

    expect(
      parseSessionDeviceInfo({
        headers: {
          'user-agent':
            'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
        }
      })
    ).toEqual({
      clientType: 'browser',
      clientName: 'Safari',
      clientVersion: '18.1',
      os: 'iOS',
      deviceKind: 'mobile'
    });

    expect(
      parseSessionDeviceInfo({
        headers: { 'user-agent': 'curl/8.7.1' }
      })
    ).toEqual({
      clientType: 'api',
      clientName: 'curl',
      clientVersion: '8.7.1',
      deviceKind: 'unknown'
    });

    expect(parseSessionDeviceInfo({ headers: {} })).toEqual({
      clientType: 'unknown',
      deviceKind: 'unknown'
    });
  });

  it('rejects unknown persisted user status in findActiveSessionAccount while allowing legacy omitted status', async () => {
    const { owner } = await getFakeUsers(1);
    const usersCol = connectionMongo.connection.collection('users');

    await usersCol.updateOne({ _id: new Types.ObjectId(owner.userId) }, { $unset: { status: '' } });
    await expect(
      findActiveSessionAccount({
        userId: owner.userId,
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        isRoot: false
      })
    ).resolves.toMatchObject({ username: expect.any(String) });

    await usersCol.updateOne(
      { _id: new Types.ObjectId(owner.userId) },
      { $set: { status: 'future_locked' } }
    );
    await expect(
      findActiveSessionAccount({
        userId: owner.userId,
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        isRoot: false
      })
    ).resolves.toBeNull();
  });

  it('normalizes uppercase 24-hex teamId and tmbId when rekeying team-switch sessions', async () => {
    const userId = '65f000000000000000000201';
    const nextTeamId = '65f000000000000000000202';
    const nextTmbId = '65f000000000000000000203';
    const initial = await createUserSession({
      userId,
      teamId: '65f000000000000000000200',
      tmbId: '65f000000000000000000299',
      isRoot: false,
      ip: null
    });
    const createdData = mocks.tokenCache.create.mock.calls[0][0].data;

    const res = await rekeyUserSession({
      sessionId: initial.session.sessionId,
      data: createdData,
      teamId: nextTeamId.toUpperCase(),
      tmbId: nextTmbId.toUpperCase()
    });

    expect(res.session.sessionId).toMatch(new RegExp(`^${userId}:`));
    expect(mocks.tokenCache.replace).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: initial.session.sessionId,
        next: expect.objectContaining({
          userId,
          teamId: nextTeamId,
          tmbId: nextTmbId
        })
      })
    );
  });

  it('normalizes both sides of userId in getTeamSwitchSession and preserves legacy userId across atomic rekey checks', async () => {
    const { owner } = await getFakeUsers(1);
    const nextTeamId = '65f000000000000000000212';
    const nextTmbId = '65f000000000000000000213';
    const initial = await createUserSession({
      userId: owner.userId,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      isRoot: false,
      ip: null
    });
    const legacyUpperData = {
      ...mocks.tokenCache.create.mock.calls[0][0].data,
      userId: owner.userId.toUpperCase(),
      teamId: owner.teamId.toUpperCase(),
      tmbId: owner.tmbId.toUpperCase()
    };

    // 模拟 REPLACE_ACCOUNT_SESSION_SCRIPT 的严格原子校验：userId 必须逐字一致，且 generation/contextVersion 匹配
    let stored = legacyUpperData;
    mocks.tokenCache.replace.mockImplementation(
      async ({ next, expectedGeneration, expectedContextVersion }) => {
        if (
          stored.generation !== expectedGeneration ||
          stored.contextVersion !== expectedContextVersion ||
          next.generation !== stored.generation + 1 ||
          next.contextVersion !== stored.contextVersion + 1 ||
          next.userId !== stored.userId
        ) {
          return false;
        }
        stored = next;
        return true;
      }
    );

    mocks.tokenCache.get.mockImplementation(async () => stored);
    const verified = await getTeamSwitchSession({
      userId: owner.userId,
      sessionId: initial.session.sessionId
    });
    expect(verified).toEqual(legacyUpperData);

    await expect(
      getTeamSwitchSession({
        userId: new Types.ObjectId().toHexString(),
        sessionId: initial.session.sessionId
      })
    ).rejects.toThrow(SessionErrEnum.revoked);

    // 切团队换签：保留旧会话 userId 以通过 Redis 原子校验，同时归一新 teamId/tmbId
    await rekeyUserSession({
      sessionId: initial.session.sessionId,
      data: verified,
      teamId: nextTeamId.toUpperCase(),
      tmbId: nextTmbId.toUpperCase()
    });
    expect(stored).toMatchObject({
      userId: owner.userId.toUpperCase(),
      teamId: nextTeamId,
      tmbId: nextTmbId,
      generation: 2,
      contextVersion: 2
    });

    // 过期快照并发冲突必须抛 contextChanged
    await expect(
      rekeyUserSession({
        sessionId: initial.session.sessionId,
        data: verified,
        teamId: nextTeamId,
        tmbId: nextTmbId
      })
    ).rejects.toThrow(SessionErrEnum.contextChanged);

    // 改密换签：同样保留旧会话 userId 并归一 teamId/tmbId
    stored = {
      ...stored,
      teamId: nextTeamId.toUpperCase(),
      tmbId: nextTmbId.toUpperCase()
    };
    await rekeyUserSession({
      sessionId: initial.session.sessionId,
      passwordUpdateTime: new Date('2026-09-01T00:00:00.000Z')
    });
    expect(stored).toMatchObject({
      userId: owner.userId.toUpperCase(),
      teamId: nextTeamId,
      tmbId: nextTmbId,
      generation: 3,
      contextVersion: 3
    });
  });

  it('triggers team keepalive dedupe on createUserSession when free plan is configured', async () => {
    const { redisCacheAdapter } = await import('@fastgpt/dal/redis/adapter');
    const setIfAbsentSpy = vi.spyOn(redisCacheAdapter, 'setIfAbsent').mockResolvedValue(false);
    const config = getTestInstanceConfig();
    const prevSubPlans = config.commercial.subPlans;
    config.commercial.subPlans = {
      standard: {
        free: {
          price: 0,
          totalPoints: 100,
          maxTeamMember: 1,
          maxAppAmount: 5,
          maxDatasetAmount: 1,
          maxDatasetSize: 100,
          chatHistoryStoreDuration: 30
        }
      }
    };
    try {
      await createUserSession({
        userId: 'user-keepalive',
        teamId: 'team-1',
        tmbId: 'tmb-1',
        isRoot: false
      });
      await vi.waitFor(() => {
        expect(setIfAbsentSpy).toHaveBeenCalledWith({
          key: 'cache:teamKeepAlive:user:user-keepalive',
          value: '1',
          ttlSeconds: 86400
        });
      });
    } finally {
      setIfAbsentSpy.mockRestore();
      config.commercial.subPlans = prevSubPlans;
    }
  });
});
