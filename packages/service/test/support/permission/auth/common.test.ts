import { IncomingMessage, ServerResponse, maxHeaderSize } from 'node:http';
import { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeHttpRequest, NodeHttpResponse } from '@fastgpt/service/types/http';
import { SESSION_API_PATH } from '@fastgpt/global/support/user/session/constants';
import { serviceEnv } from '@fastgpt/service/env';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';

const mocks = vi.hoisted(() => ({
  authUserSession: vi.fn(),
  assertCancellation: vi.fn()
}));

const { clearCookie, setCookie, clearSupersededSessionCookies } = await vi.importActual<
  typeof import('@fastgpt/service/support/permission/auth/common')
>('@fastgpt/service/support/permission/auth/common');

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
        req: { headers: { token: 'user-1:token-1' } } as any,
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
        req: { headers: { token: 'user-1:token-1' } } as any,
        authToken: true,
        allowAccountCancellation: true
      })
    ).resolves.toMatchObject({
      userId: 'user-1',
      teamId: 'team-1',
      tmbId: 'tmb-1',
      sessionId: 'user-1:token-1',
      sessionCreatedAt: session.createdAt
    });
    expect(mocks.authUserSession).toHaveBeenCalledExactlyOnceWith('user-1:token-1');
    expect(mocks.assertCancellation).not.toHaveBeenCalled();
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
      const now = Date.now();
      const session = {
        sessionId: 'user:device',
        contextVersion: 2,
        generation: 2,
        serverTime: now,
        createdAt: now,
        accessExpiresAt: now + 900_000,
        refreshExpiresAt: now + 604_800_000,
        absoluteExpiresAt: now + 2_592_000_000
      };
      const request = {
        headers: {
          cookie: `fastgpt_session=user:device; fastgpt_refresh_${'b'.repeat(32)}_1=rt.old`
        }
      } as NodeHttpRequest;
      const responses = [createResponse(), createResponse(), createResponse()];
      setCookie(responses[0].response, {
        token: 'at.current',
        refreshToken: 'rt.current',
        session,
        request
      });
      clearSupersededSessionCookies(responses[1].response, {
        request,
        lifecycle: session
      });
      clearCookie(responses[2].response, request);
      for (const { setHeader } of responses) {
        const headers = setHeader.mock.calls.find(
          ([name]) => name === 'Set-Cookie'
        )![1] as string[];
        const refresh = headers.filter((header) => header.startsWith('fastgpt_refresh_'));
        expect(refresh.length).toBeGreaterThan(0);
        expect(refresh.every((header) => header.includes(`Path=${expectedPath};`))).toBe(true);
      }
    }
  );

  it.each(['rekey', 'login'])(
    'expires prior Refresh cookies during repeated %s despite the scoped Path',
    (operation) => {
      const jar = new Map<string, { name: string; value: string; path: string }>();
      const refreshPath = `${serviceEnv.NEXT_PUBLIC_BASE_URL}/api${SESSION_API_PATH}`;
      const mutationPath = `${serviceEnv.NEXT_PUBLIC_BASE_URL}/api/support/user/account/password/update`;
      const cookieHeader = (path: string) =>
        [...jar.values()]
          .filter((cookie) => path.startsWith(cookie.path))
          .map((cookie) => `${cookie.name}=${cookie.value}`)
          .join('; ');
      const now = Date.now();
      const stableSessionId = '012345678901234567890123:01234567890123456789012345678901';
      for (let iteration = 1; iteration <= 111; iteration++) {
        const contextVersion = operation === 'rekey' ? iteration : 1;
        const sessionId =
          operation === 'rekey' ? stableSessionId : `${stableSessionId}${iteration}`;
        const { response, setHeader } = createResponse();
        const requestCookies = cookieHeader(mutationPath);
        expect(requestCookies).not.toContain('fastgpt_refresh_');
        setCookie(response, {
          token: `at.${sessionId}.${contextVersion}.${contextVersion}.${'a'.repeat(43)}`,
          refreshToken: `rt.${sessionId}.${contextVersion}.${contextVersion}.${'b'.repeat(43)}`,
          session: {
            sessionId,
            contextVersion,
            generation: contextVersion,
            serverTime: now,
            createdAt: now,
            accessExpiresAt: now + 900_000,
            refreshExpiresAt: now + 604_800_000,
            absoluteExpiresAt: now + 2_592_000_000
          },
          selectSession: operation === 'login' || contextVersion === 1,
          request: { headers: { cookie: requestCookies } } as NodeHttpRequest
        });
        const headers = setHeader.mock.calls.find(
          ([name]) => name === 'Set-Cookie'
        )![1] as string[];
        for (const header of headers) {
          const [entry, ...attributes] = header.split('; ');
          const separator = entry.indexOf('=');
          const name = entry.slice(0, separator);
          const value = entry.slice(separator + 1);
          const path = attributes.find((attribute) => attribute.startsWith('Path='))!.slice(5);
          const key = `${name}|${path}`;
          if (attributes.includes('Max-Age=0')) jar.delete(key);
          else jar.set(key, { name, value, path });
        }
      }
      // 浏览器只发送路径匹配的 Cookie；重复重签后也不能触发 Node 默认 16 KiB Header 上限。
      expect(Buffer.byteLength(cookieHeader(refreshPath))).toBeLessThan(maxHeaderSize);
      expect(
        [...jar.values()].filter((cookie) => cookie.name.startsWith('fastgpt_refresh_'))
      ).toHaveLength(1);
    }
  );

  it('does not clean the browser-selected newer login using old Header credentials', () => {
    const { response, setHeader } = createResponse();
    const now = Date.now();
    clearSupersededSessionCookies(response, {
      request: {
        headers: {
          cookie: `fastgpt_session=new:device; fastgpt_refresh_${'b'.repeat(32)}_1=rt.new`
        }
      } as NodeHttpRequest,
      lifecycle: {
        sessionId: 'old:device',
        contextVersion: 1,
        generation: 1,
        serverTime: now,
        createdAt: now,
        accessExpiresAt: now + 900_000,
        refreshExpiresAt: now + 604_800_000,
        absoluteExpiresAt: now + 2_592_000_000
      }
    });
    expect(setHeader).not.toHaveBeenCalled();
  });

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

  it('默认不添加 Secure 属性以兼容 HTTP 自部署环境', () => {
    getTestInstanceConfig().security.authCookieSecure = false;
    const { response, setHeader } = createResponse();

    setCookie(response, { ...makeCredentials(), selectSession: true });

    const headers = setHeader.mock.calls.find(([name]) => name === 'Set-Cookie')![1] as string[];
    expect(headers).toHaveLength(3);
    expect(
      headers.every((header) => header.includes('HttpOnly') && !header.includes('; Secure;'))
    ).toBe(true);
  });

  it('启用配置后为登录 Cookie 添加 Secure 属性', () => {
    getTestInstanceConfig().security.authCookieSecure = true;
    const { response, setHeader } = createResponse();

    setCookie(response, { ...makeCredentials(), selectSession: true });

    const headers = setHeader.mock.calls.find(([name]) => name === 'Set-Cookie')![1] as string[];
    expect(headers).toHaveLength(3);
    expect(headers.every((header) => header.includes('HttpOnly; Secure; SameSite=Strict'))).toBe(
      true
    );
  });

  it('同一模块按最新配置签发 Cookie，不需要重新加载模块', () => {
    for (const secure of [false, true, false]) {
      const { response } = createResponse();
      getTestInstanceConfig().security.authCookieSecure = secure;
      setCookie(response, makeCredentials());
      const value = String(response.getHeader('Set-Cookie') ?? '');
      expect(value.includes('; Secure;')).toBe(secure);
    }
  });

  it('清理 Cookie 时复用 Secure 配置并成对过期同组 Access 与 Refresh', () => {
    getTestInstanceConfig().security.authCookieSecure = true;
    const { response, setHeader } = createResponse();
    const tag = 'a'.repeat(32);

    clearCookie(response, {
      headers: { cookie: `fastgpt_access_${tag}_1=at.old` }
    } as NodeHttpRequest);

    expect(setHeader).toHaveBeenCalledWith('Set-Cookie', [
      `fastgpt_access_${tag}_1=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`,
      `fastgpt_refresh_${tag}_1=; Max-Age=0; Path=/api/support/user/account/session; HttpOnly; Secure; SameSite=Strict`
    ]);
  });
});
