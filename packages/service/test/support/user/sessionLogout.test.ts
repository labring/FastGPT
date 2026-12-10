import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  delUserSession: vi.fn(),
  delUserAllSession: vi.fn(),
  authRefreshForRevocation: vi.fn(),
  authCert: vi.fn(),
  clearCookie: vi.fn(),
  withUserLock: vi.fn(
    async (_userId: string, fn: (ctx: { assertValid: () => void }) => Promise<unknown>) =>
      fn({ assertValid: () => {} })
  )
}));

vi.mock('@fastgpt/service/support/user/session/index', () => ({
  delUserSession: mocks.delUserSession,
  delUserAllSession: mocks.delUserAllSession,
  sessionTokenCache: { delete: vi.fn() },
  userSessionTokenService: {
    authRefreshForRevocation: mocks.authRefreshForRevocation,
    verifyRefresh: vi.fn(),
    refresh: vi.fn()
  }
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: mocks.authCert,
  clearCookie: mocks.clearCookie
}));

vi.mock('@fastgpt/service/support/user/lock', () => ({
  withUserLock: mocks.withUserLock
}));

let logoutUserSessions: typeof import('@fastgpt/service/support/user/session/service').logoutUserSessions;

beforeAll(async () => {
  vi.resetModules();
  const mod = await import('@fastgpt/service/support/user/session/service');
  logoutUserSessions = mod.logoutUserSessions;
});

const createMockHttpPair = (headers: Record<string, string>) => {
  const req = new IncomingMessage(new Socket());
  req.headers = headers;
  const res = new ServerResponse(req);
  return { req, res };
};

describe('logoutUserSessions scope behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authRefreshForRevocation.mockResolvedValue({
      userId: 'user-1',
      sessionId: 'user-1:cli-device'
    });
  });

  it('revokes only the current session by default so CLI and browser sessions stay isolated', async () => {
    const { req, res } = createMockHttpPair({
      'x-fastgpt-session-transport': 'header',
      'x-fastgpt-refresh-token': 'rt.user-1:cli-device.1.1.' + 'a'.repeat(43)
    });

    await logoutUserSessions({ req, res });

    expect(mocks.delUserSession).toHaveBeenCalledWith('user-1:cli-device');
    expect(mocks.delUserAllSession).not.toHaveBeenCalled();
    expect(mocks.clearCookie).toHaveBeenCalledWith(res, req);
  });

  it('revokes all device sessions when scope is explicitly set to all', async () => {
    const { req, res } = createMockHttpPair({
      'x-fastgpt-session-transport': 'header',
      'x-fastgpt-refresh-token': 'rt.user-1:cli-device.1.1.' + 'a'.repeat(43)
    });

    await logoutUserSessions({ req, res, scope: 'all' });

    expect(mocks.delUserAllSession).toHaveBeenCalledWith('user-1');
    expect(mocks.delUserSession).not.toHaveBeenCalled();
  });
});
