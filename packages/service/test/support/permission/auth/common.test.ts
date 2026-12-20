import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeHttpRequest, NodeHttpResponse } from '@fastgpt/service/types/http';
import {
  SESSION_ACCESS_COOKIE_NAME,
  SESSION_ACCESS_HEADER_NAME,
  SESSION_CONTEXT_HEADER_NAME,
  SESSION_REFRESH_COOKIE_NAME,
  SESSION_REFRESH_HEADER_NAME,
  SESSION_TRANSPORT_HEADER_NAME
} from '@fastgpt/global/support/user/session/constants';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { serviceEnv } from '@fastgpt/service/env';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { getPublicSessionCredentials } from '@fastgpt/service/support/user/session/http';

const mocks = vi.hoisted(() => ({
  authUserSession: vi.fn(),
  assertCancellation: vi.fn()
}));

const { clearCookie, setCookie } = await vi.importActual<
  typeof import('@fastgpt/service/support/permission/auth/common')
>('@fastgpt/service/support/permission/auth/common');

const createRequest = (headers: Record<string, string | undefined>): NodeHttpRequest => {
  const req = new IncomingMessage(new Socket());
  req.headers = headers;
  return req;
};

describe('token auth cancellation access', () => {
  const session = {
    sessionId: 'user-1:token-1',
    userId: 'user-1',
    teamId: 'team-1',
    tmbId: 'tmb-1',
    isRoot: false,
    createdAt: 1000,
    session: {
      sessionId: 'user-1:token-1',
      serverTime: 1000,
      createdAt: 1000,
      accessExpiresAt: 901_000,
      refreshExpiresAt: 604_801_000,
      absoluteExpiresAt: 2_592_001_000,
      generation: 1,
      contextVersion: 1
    }
  };

  const loadParseHeaderCert = async () => {
    vi.resetModules();
    vi.doMock('@fastgpt/service/support/user/session', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@fastgpt/service/support/user/session')>()),
      authUserSession: mocks.authUserSession
    }));
    vi.doMock('@fastgpt/service/support/user/account/cancellation/guard', () => ({
      assertCancellation: mocks.assertCancellation
    }));
    const authModule = await vi.importActual<
      typeof import('@fastgpt/service/support/permission/auth/common')
    >('@fastgpt/service/support/permission/auth/common');
    return authModule.parseHeaderCert;
  };

  beforeEach(() => {
    mocks.authUserSession.mockReset();
    mocks.assertCancellation.mockReset();
  });

  it('rejects a cancelling Session with a business error by default', async () => {
    mocks.authUserSession.mockResolvedValue(session);
    mocks.assertCancellation.mockRejectedValue(UserErrEnum.accountCancellationPending);
    const parseHeaderCert = await loadParseHeaderCert();

    await expect(
      parseHeaderCert({
        req: createRequest({ token: 'user-1:token-1' }),
        authToken: true
      })
    ).rejects.toBe(UserErrEnum.accountCancellationPending);
    expect(mocks.assertCancellation).toHaveBeenCalledWith({
      teamId: 'team-1',
      userId: 'user-1'
    });
  });

  it('skips cancellation validation when the caller opts in', async () => {
    mocks.authUserSession.mockResolvedValue(session);
    mocks.assertCancellation.mockRejectedValue(UserErrEnum.accountCancellationPending);
    const parseHeaderCert = await loadParseHeaderCert();

    await expect(
      parseHeaderCert({
        req: createRequest({ token: 'user-1:token-1' }),
        authToken: true,
        allowAccountCancellation: true
      })
    ).resolves.toMatchObject({
      userId: 'user-1',
      teamId: 'team-1',
      tmbId: 'tmb-1',
      sessionId: 'user-1:token-1',
      session: session.session
    });
    expect(mocks.authUserSession).toHaveBeenCalledExactlyOnceWith('user-1:token-1');
    expect(mocks.assertCancellation).not.toHaveBeenCalled();
  });

  it('prefers Cookie over Header and never crosses channels when authenticating', async () => {
    const parseHeaderCert = await loadParseHeaderCert();

    // 1. Cookie 与 Header 同时携带 Access：优先读取 Cookie，Cookie 失败也不回退 Header。
    mocks.authUserSession.mockResolvedValueOnce(session);
    await expect(
      parseHeaderCert({
        req: createRequest({
          cookie: `${SESSION_ACCESS_COOKIE_NAME}=cookie-at`,
          [SESSION_ACCESS_HEADER_NAME]: 'header-at'
        }),
        authToken: true,
        allowAccountCancellation: true
      })
    ).resolves.toMatchObject({ userId: 'user-1' });
    expect(mocks.authUserSession).toHaveBeenLastCalledWith('cookie-at');

    mocks.authUserSession.mockRejectedValueOnce(new Error(SessionErrEnum.accessExpired));
    await expect(
      parseHeaderCert({
        req: createRequest({
          cookie: `${SESSION_ACCESS_COOKIE_NAME}=expired-cookie-at`,
          [SESSION_ACCESS_HEADER_NAME]: 'valid-header-at'
        }),
        authToken: true,
        allowAccountCancellation: true
      })
    ).rejects.toThrow(SessionErrEnum.accessExpired);
    expect(mocks.authUserSession).toHaveBeenLastCalledWith('expired-cookie-at');

    // 2. Cookie 仅有 Refresh（缺 Access）且 Header 有 Access：锁定 Cookie 通道，拒绝交叉读取 Header。
    mocks.authUserSession.mockClear();
    await expect(
      parseHeaderCert({
        req: createRequest({
          cookie: `${SESSION_REFRESH_COOKIE_NAME}=cookie-rt`,
          [SESSION_ACCESS_HEADER_NAME]: 'header-at'
        }),
        authToken: true,
        allowAccountCancellation: true
      })
    ).rejects.toThrow(SessionErrEnum.accessMissing);
    expect(mocks.authUserSession).not.toHaveBeenCalled();

    // 3. 无会话 Cookie 且 Header 仅有 Refresh（缺 Access）：拒绝并返回 accessMissing。
    await expect(
      parseHeaderCert({
        req: createRequest({
          [SESSION_REFRESH_HEADER_NAME]: 'header-rt'
        }),
        authToken: true,
        allowAccountCancellation: true
      })
    ).rejects.toThrow(SessionErrEnum.accessMissing);
    expect(mocks.authUserSession).not.toHaveBeenCalled();
  });

  it('rejects stale browser context headers on Cookie auth without extra Redis lookups', async () => {
    const parseHeaderCert = await loadParseHeaderCert();
    mocks.authUserSession.mockResolvedValue(session);

    // 匹配当前 sessionId:contextVersion 时放行
    await expect(
      parseHeaderCert({
        req: createRequest({
          cookie: `${SESSION_ACCESS_COOKIE_NAME}=cookie-at`,
          [SESSION_CONTEXT_HEADER_NAME]: 'user-1:token-1:1'
        }),
        authToken: true,
        allowAccountCancellation: true
      })
    ).resolves.toMatchObject({ userId: 'user-1', teamId: 'team-1' });

    // 其他标签切团队导致 contextVersion 变化，拦截写入并返回 contextChanged
    await expect(
      parseHeaderCert({
        req: createRequest({
          cookie: `${SESSION_ACCESS_COOKIE_NAME}=cookie-at`,
          [SESSION_CONTEXT_HEADER_NAME]: 'user-1:token-1:0'
        }),
        authToken: true,
        allowAccountCancellation: true
      })
    ).rejects.toThrow(SessionErrEnum.contextChanged);

    // 其他标签退出并登录新账号导致 sessionId 变化，同样拦截
    await expect(
      parseHeaderCert({
        req: createRequest({
          cookie: `${SESSION_ACCESS_COOKIE_NAME}=cookie-at`,
          [SESSION_CONTEXT_HEADER_NAME]: 'user-2:token-2:1'
        }),
        authToken: true,
        allowAccountCancellation: true
      })
    ).rejects.toThrow(SessionErrEnum.contextChanged);

    // 原生 Header 通道不受浏览器多标签上下文头约束
    await expect(
      parseHeaderCert({
        req: createRequest({
          [SESSION_ACCESS_HEADER_NAME]: 'header-at',
          [SESSION_CONTEXT_HEADER_NAME]: 'user-2:token-2:0'
        }),
        authToken: true,
        allowAccountCancellation: true
      })
    ).resolves.toMatchObject({ userId: 'user-1' });
  });

  it('normalizes uppercase 24-hex identity fields on parseHeaderCert exit while preserving sessionId case', async () => {
    const parseHeaderCert = await loadParseHeaderCert();
    const userId = '65f000000000000000000101';
    const teamId = '65f000000000000000000102';
    const tmbId = '65f000000000000000000103';
    const sessionId = `${userId.toUpperCase()}:MixedCaseToken123`;
    mocks.authUserSession.mockResolvedValue({
      ...session,
      userId: userId.toUpperCase(),
      teamId: teamId.toUpperCase(),
      tmbId: tmbId.toUpperCase(),
      sessionId,
      session: { ...session.session, sessionId }
    });

    await expect(
      parseHeaderCert({
        req: createRequest({ [SESSION_ACCESS_HEADER_NAME]: 'header-at' }),
        authToken: true
      })
    ).resolves.toMatchObject({
      userId,
      teamId,
      tmbId,
      sessionId
    });
    expect(mocks.assertCancellation).toHaveBeenCalledWith({
      teamId,
      userId
    });
  });
});

describe('auth cookie', () => {
  const originalAuthCookieSecure = getTestInstanceConfig().security.authCookieSecure;
  const originalBaseUrl = serviceEnv.NEXT_PUBLIC_BASE_URL;

  afterEach(() => {
    getTestInstanceConfig().security.authCookieSecure = originalAuthCookieSecure;
    serviceEnv.NEXT_PUBLIC_BASE_URL = originalBaseUrl;
  });

  const createResponse = () => {
    const response: NodeHttpResponse = new ServerResponse(new IncomingMessage(new Socket()));
    const setHeader = vi.spyOn(response, 'setHeader');
    return { response, setHeader };
  };

  const makeCredentials = () => {
    const now = Date.now();
    return {
      token: 'at.user:device.1.1.' + 'a'.repeat(43),
      refreshToken: 'rt.user:device.1.1.' + 'b'.repeat(43),
      session: {
        sessionId: 'user:device',
        contextVersion: 1,
        generation: 1,
        serverTime: now,
        createdAt: now,
        accessExpiresAt: now + 900_000,
        refreshExpiresAt: now + 604_800_000,
        absoluteExpiresAt: now + 2_592_000_000
      }
    };
  };

  it.each([
    ['', '/api/support/user/account/session'],
    ['/', '/api/support/user/account/session'],
    ['/fastgpt', '/fastgpt/api/support/user/account/session'],
    ['/fastgpt/', '/fastgpt/api/support/user/account/session'],
    ['/fastgpt///', '/fastgpt/api/support/user/account/session']
  ])(
    'uses the browser base path for issuing and clearing Refresh cookies: %s',
    (baseUrl, expectedPath) => {
      serviceEnv.NEXT_PUBLIC_BASE_URL = baseUrl;
      const issued = createResponse();
      const cleared = createResponse();
      setCookie({ res: issued.response, credentials: makeCredentials() });
      clearCookie(cleared.response);
      for (const { setHeader } of [issued, cleared]) {
        const headers = setHeader.mock.calls.find(
          ([name]) => name === 'Set-Cookie'
        )![1] as string[];
        expect(headers).toHaveLength(2);
        expect(headers[0].startsWith(`${SESSION_ACCESS_COOKIE_NAME}=`)).toBe(true);
        expect(headers[0]).toContain('Path=/;');
        expect(headers[1].startsWith(`${SESSION_REFRESH_COOKIE_NAME}=`)).toBe(true);
        expect(headers[1]).toContain(`Path=${expectedPath};`);
      }
    }
  );

  it('默认不添加 Secure 属性以兼容 HTTP 自部署环境', () => {
    getTestInstanceConfig().security.authCookieSecure = false;
    const { response, setHeader } = createResponse();

    setCookie({ res: response, credentials: makeCredentials() });

    const headers = setHeader.mock.calls.find(([name]) => name === 'Set-Cookie')![1] as string[];
    expect(headers).toHaveLength(2);
    expect(
      headers.every((header) => header.includes('HttpOnly') && !header.includes('; Secure;'))
    ).toBe(true);
  });

  it('启用配置后为登录 Cookie 添加 Secure 属性', () => {
    getTestInstanceConfig().security.authCookieSecure = true;
    const { response, setHeader } = createResponse();

    setCookie({ res: response, credentials: makeCredentials() });

    const headers = setHeader.mock.calls.find(([name]) => name === 'Set-Cookie')![1] as string[];
    expect(headers).toHaveLength(2);
    expect(headers.every((header) => header.includes('HttpOnly; Secure; SameSite=Strict'))).toBe(
      true
    );
  });

  it('同一模块按最新配置签发 Cookie，不需要重新加载模块', () => {
    for (const secure of [false, true, false]) {
      const { response } = createResponse();
      getTestInstanceConfig().security.authCookieSecure = secure;
      setCookie({ res: response, credentials: makeCredentials() });
      const value = String(response.getHeader('Set-Cookie') ?? '');
      expect(value.includes('; Secure;')).toBe(secure);
    }
  });

  it('清理 Cookie 时复用 Secure 配置并成对过期固定双 Cookie', () => {
    getTestInstanceConfig().security.authCookieSecure = true;
    const { response, setHeader } = createResponse();

    clearCookie(response);

    expect(setHeader).toHaveBeenCalledWith('Set-Cookie', [
      `${SESSION_ACCESS_COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`,
      `${SESSION_REFRESH_COOKIE_NAME}=; Max-Age=0; Path=/api/support/user/account/session; HttpOnly; Secure; SameSite=Strict`
    ]);
  });

  it('原生 Header 传输不下发或清理 Set-Cookie，仅保留元数据头', () => {
    const nativeReq = createRequest({ [SESSION_TRANSPORT_HEADER_NAME]: 'header' });
    const browserReq = createRequest({
      [SESSION_TRANSPORT_HEADER_NAME]: 'header',
      origin: 'https://fastgpt.example.com'
    });

    const nativeSet = createResponse();
    setCookie({ res: nativeSet.response, credentials: makeCredentials(), req: nativeReq });
    expect(nativeSet.response.getHeader('Set-Cookie')).toBeUndefined();
    expect(nativeSet.response.getHeader('x-fastgpt-session')).toBeTruthy();

    const nativeClear = createResponse();
    clearCookie(nativeClear.response, nativeReq);
    expect(nativeClear.response.getHeader('Set-Cookie')).toBeUndefined();

    const browserSet = createResponse();
    setCookie({ res: browserSet.response, credentials: makeCredentials(), req: browserReq });
    expect(browserSet.response.getHeader('Set-Cookie')).toHaveLength(2);

    const creds = makeCredentials();
    expect(getPublicSessionCredentials(creds, nativeReq)).toEqual(creds);
    expect(getPublicSessionCredentials(creds, browserReq)).toEqual({
      token: creds.token,
      session: creds.session
    });
  });
});
