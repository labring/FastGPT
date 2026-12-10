import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createNextHttpContext } from '@test/utils/httpFixture';
import {
  OAUTH_CLI_CLIENT_ID,
  OAUTH_CODE_CHALLENGE_METHOD_S256,
  OAUTH_DEFAULT_SCOPE,
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE,
  OAUTH_GRANT_TYPE_REFRESH_TOKEN,
  OAUTH_RESPONSE_TYPE_CODE,
  OAUTH_TOKEN_ENDPOINT_AUTH_METHOD_NONE,
  OAUTH_WELL_KNOWN_PATH
} from '@fastgpt/global/support/user/oauth/constants';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { OAuthMetadataResponseSchema } from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { OAuthGrantCache } from '@fastgpt/dal/redis/session/oauth/oauthGrant';
import { userSessionTokenService } from '@fastgpt/service/support/user/session';
import loadCustomRoutes from 'next/dist/lib/load-custom-routes';
import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match';
import { normalizeLocalePath } from 'next/dist/shared/lib/i18n/normalize-locale-path';
import { addPathPrefix } from 'next/dist/shared/lib/router/utils/add-path-prefix';
import { removePathPrefix } from 'next/dist/shared/lib/router/utils/remove-path-prefix';
import { pathHasPrefix } from 'next/dist/shared/lib/router/utils/path-has-prefix';

const envMock = vi.hoisted(() => ({
  NEXT_PUBLIC_BASE_URL: '',
  TRUSTED_PROXY_ENABLE: false
}));

const siteConfigMock = vi.hoisted(() => ({
  publicUrl: ''
}));

const refreshUserSessionMock = vi.hoisted(() => vi.fn());
const findActiveSessionAccountMock = vi.hoisted(() => vi.fn());
const createUserSessionMock = vi.hoisted(() => vi.fn());
const addAuditLogMock = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/service/env', () => ({
  serviceEnv: envMock
}));

vi.mock('@fastgpt/service/support/user/audit/util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/support/user/audit/util')>();
  return {
    ...actual,
    addAuditLog: addAuditLogMock
  };
});

vi.mock('@fastgpt/service/support/user/lock', () => ({
  withUserLock: async (_userId: string, fn: (ctx: { assertValid: () => void }) => unknown) =>
    fn({ assertValid: () => {} })
}));

vi.mock('@fastgpt/service/support/user/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/support/user/session')>();
  return {
    ...actual,
    createUserSession: createUserSessionMock
  };
});

vi.mock('@fastgpt/service/support/user/session/service', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/support/user/session/service')>();
  return {
    ...actual,
    findActiveSessionAccount: findActiveSessionAccountMock,
    refreshUserSession: refreshUserSessionMock
  };
});

vi.mock('@fastgpt/service/common/system/systemInstanceConfig/runtime', () => ({
  getSystemInstanceConfig: () => ({
    site: {
      publicUrl: siteConfigMock.publicUrl
    },
    security: {
      csrfEnabled: false,
      allowedOriginsEnabled: false,
      allowedOrigins: []
    }
  })
}));

import wellKnownHandler from '@/pages/api/oauth/wellKnown';
import tokenHandler from '@/pages/api/oauth/token';

/** 复刻 Next.js resolve-routes 对带 i18n 配置请求的初始路径归一化，用于从外部入口验证 rewrite/redirect 路由匹配。 */
const normalizeNextIncomingPath = ({
  reqPath,
  basePath,
  locales,
  defaultLocale
}: {
  reqPath: string;
  basePath: string;
  locales: readonly string[];
  defaultLocale: string;
}) => {
  const hadBasePath = basePath ? pathHasPrefix(reqPath, basePath) : false;
  let normalizedPath = reqPath;
  if (basePath && hadBasePath) {
    normalizedPath = removePathPrefix(normalizedPath, basePath);
  }
  const initialLocaleResult = normalizeLocalePath(normalizedPath, [...locales]);
  if (!initialLocaleResult.detectedLocale && !initialLocaleResult.pathname.startsWith('/_next/')) {
    return addPathPrefix(
      initialLocaleResult.pathname === '/'
        ? `/${defaultLocale}`
        : addPathPrefix(initialLocaleResult.pathname, `/${defaultLocale}`),
      hadBasePath ? basePath : ''
    );
  }
  return reqPath;
};

const loadAppCustomRoutesForBaseUrl = async (baseUrl: string) => {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_BASE_URL', baseUrl);
  const { default: nextConfig } = await import('../../../../../next.config');
  const basePath = nextConfig.basePath ?? '';
  const locales = nextConfig.i18n?.locales ?? ['en'];
  const defaultLocale = nextConfig.i18n?.defaultLocale ?? 'en';
  const customRoutes = await loadCustomRoutes({
    basePath,
    i18n: nextConfig.i18n,
    rewrites: nextConfig.rewrites,
    redirects: nextConfig.redirects,
    headers: nextConfig.headers
  });
  return { basePath, locales, defaultLocale, customRoutes };
};

const invokeWellKnown = async ({ host = 'example.org' }: { host?: string } = {}) => {
  const { req, res } = createNextHttpContext({
    method: 'GET',
    url: '/api/oauth/wellKnown',
    body: {},
    query: {}
  });
  req.headers.host = host;

  const jsonSpy = vi.mocked(res.json);
  jsonSpy.mockImplementation((body: unknown) => {
    res.end(JSON.stringify(body));
    return res;
  });

  await wellKnownHandler(req, res);

  return {
    statusCode: res.statusCode,
    payload: jsonSpy.mock.calls.at(-1)?.[0] as Record<string, unknown>,
    cacheControl: res.getHeader('cache-control')
  };
};

describe('OAuth RFC 8414 discovery and RFC 6749 token endpoint contract', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    refreshUserSessionMock.mockReset();
    findActiveSessionAccountMock.mockReset();
    createUserSessionMock.mockReset();
    addAuditLogMock.mockReset();
    envMock.NEXT_PUBLIC_BASE_URL = '';
    envMock.TRUSTED_PROXY_ENABLE = false;
    siteConfigMock.publicUrl = '';
  });

  it('matches /.well-known/oauth-authorization-server directly for root issuer and returns flat RFC 8414 JSON', async () => {
    const { basePath, locales, defaultLocale, customRoutes } =
      await loadAppCustomRoutesForBaseUrl('');
    expect(basePath).toBe('');

    const normalized = normalizeNextIncomingPath({
      reqPath: OAUTH_WELL_KNOWN_PATH,
      basePath,
      locales,
      defaultLocale
    });
    const matchedRewrite = customRoutes.rewrites.afterFiles.find((route) =>
      getPathMatch(route.source, { strict: true, removeUnnamedParams: true })(normalized)
    );
    expect(matchedRewrite?.destination).toBe('/:nextInternalLocale/api/oauth/wellKnown');

    siteConfigMock.publicUrl = 'https://example.org';
    const res = await invokeWellKnown();
    expect(res.statusCode).toBe(200);
    expect(res.cacheControl).toBe('no-store');
    expect(res.payload).not.toHaveProperty('code');
    expect(res.payload).not.toHaveProperty('data');
    expect(res.payload).not.toHaveProperty('device_verification_uri');

    const metadata = OAuthMetadataResponseSchema.parse(res.payload);
    expect(metadata).toEqual({
      issuer: 'https://example.org',
      authorization_endpoint: 'https://example.org/oauth/authorize',
      token_endpoint: 'https://example.org/api/oauth/token',
      device_authorization_endpoint: 'https://example.org/api/oauth/device/code',
      response_types_supported: [OAUTH_RESPONSE_TYPE_CODE],
      grant_types_supported: [
        OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
        OAUTH_GRANT_TYPE_DEVICE_CODE,
        OAUTH_GRANT_TYPE_REFRESH_TOKEN
      ],
      token_endpoint_auth_methods_supported: [OAUTH_TOKEN_ENDPOINT_AUTH_METHOD_NONE],
      code_challenge_methods_supported: [OAUTH_CODE_CHALLENGE_METHOD_S256],
      scopes_supported: [OAUTH_DEFAULT_SCOPE]
    });
  });

  it.each(['/fastgpt', '/org/fastgpt'])(
    'routes RFC 8414 §3.1 subpath discovery URL /.well-known/oauth-authorization-server%s and returns matching issuer',
    async (subPath) => {
      const { basePath, locales, defaultLocale, customRoutes } =
        await loadAppCustomRoutesForBaseUrl(subPath);
      expect(basePath).toBe(subPath);

      const rfcPath = `${OAUTH_WELL_KNOWN_PATH}${subPath}`;
      const normalizedRfcPath = normalizeNextIncomingPath({
        reqPath: rfcPath,
        basePath,
        locales,
        defaultLocale
      });
      const matchedRedirect = customRoutes.redirects
        .filter((route) => !('internal' in route && route.internal))
        .find((route) =>
          getPathMatch(route.source, { strict: true, removeUnnamedParams: true })(normalizedRfcPath)
        );
      expect(matchedRedirect?.destination).toBe(`${subPath}/api/oauth/wellKnown`);
      expect(matchedRedirect?.permanent).toBe(false);

      const normalizedScopedPath = normalizeNextIncomingPath({
        reqPath: `${subPath}${OAUTH_WELL_KNOWN_PATH}`,
        basePath,
        locales,
        defaultLocale
      });
      const matchedRewrite = customRoutes.rewrites.afterFiles.find((route) =>
        getPathMatch(route.source, { strict: true, removeUnnamedParams: true })(
          normalizedScopedPath
        )
      );
      expect(matchedRewrite?.destination).toBe(
        `${subPath}/:nextInternalLocale/api/oauth/wellKnown`
      );

      envMock.NEXT_PUBLIC_BASE_URL = subPath;
      siteConfigMock.publicUrl = `https://example.org${subPath}`;
      const res = await invokeWellKnown();
      expect(res.statusCode).toBe(200);
      const metadata = OAuthMetadataResponseSchema.parse(res.payload);
      expect(metadata.issuer).toBe(`https://example.org${subPath}`);
      expect(metadata.authorization_endpoint).toBe(`https://example.org${subPath}/oauth/authorize`);
      expect(metadata.token_endpoint).toBe(`https://example.org${subPath}/api/oauth/token`);
      expect(metadata.device_authorization_endpoint).toBe(
        `https://example.org${subPath}/api/oauth/device/code`
      );
      expect(metadata.response_types_supported).toEqual([OAUTH_RESPONSE_TYPE_CODE]);
      expect(metadata.token_endpoint_auth_methods_supported).toEqual([
        OAUTH_TOKEN_ENDPOINT_AUTH_METHOD_NONE
      ]);
    }
  );

  it('rejects browser Cookie/Origin on /api/oauth/token with RFC flat error and returns unsupported_grant_type for unknown grants', async () => {
    const invokeToken = async ({
      body,
      headers = {},
      remoteAddress
    }: {
      body: Record<string, unknown>;
      headers?: Record<string, string>;
      remoteAddress?: string;
    }) => {
      const { req, res } = createNextHttpContext({
        method: 'POST',
        url: '/api/oauth/token',
        body,
        query: {}
      });
      Object.assign(req.headers, headers);
      if (remoteAddress) {
        Object.defineProperty(req.socket, 'remoteAddress', {
          value: remoteAddress,
          configurable: true
        });
      }
      const jsonSpy = vi.mocked(res.json);
      jsonSpy.mockImplementation((payload: unknown) => {
        res.end(JSON.stringify(payload));
        return res;
      });
      await tokenHandler(req, res);
      return {
        statusCode: res.statusCode,
        payload: jsonSpy.mock.calls.at(-1)?.[0] as Record<string, unknown>,
        cacheControl: res.getHeader('cache-control'),
        pragma: res.getHeader('pragma'),
        setCookie: res.getHeader('set-cookie')
      };
    };

    const cookieRes = await invokeToken({
      body: { grant_type: 'authorization_code', client_id: 'fastgpt-cli' },
      headers: { cookie: 'fastgpt_token=at.u1:s1.1.1.' + 'a'.repeat(43) }
    });
    expect(cookieRes.statusCode).toBe(403);
    expect(cookieRes.payload).toMatchObject({ error: 'access_denied' });
    expect(cookieRes.setCookie).toBeUndefined();
    expect(cookieRes.cacheControl).toBe('no-store');
    expect(cookieRes.pragma).toBe('no-cache');

    const originRes = await invokeToken({
      body: { grant_type: 'authorization_code', client_id: 'fastgpt-cli' },
      headers: { origin: 'https://example.org' }
    });
    expect(originRes.statusCode).toBe(403);
    expect(originRes.payload).toMatchObject({ error: 'access_denied' });

    const unsupportedRes = await invokeToken({
      body: { grant_type: 'password', client_id: 'fastgpt-cli' }
    });
    expect(unsupportedRes.statusCode).toBe(400);
    expect(unsupportedRes.payload).toMatchObject({ error: 'unsupported_grant_type' });
    expect(unsupportedRes.payload).not.toHaveProperty('code');

    // RFC 6749 §5.2 & RFC 8628 §3.5：三个 grant 的公开 HTTP 400 过期错误码互不混淆。
    vi.spyOn(OAuthGrantCache.prototype, 'consumeAuthCode').mockResolvedValueOnce({
      status: 'expired'
    });
    const expiredCodeRes = await invokeToken({
      body: {
        grant_type: OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
        client_id: OAUTH_CLI_CLIENT_ID,
        code: 'fgac_expired_code',
        redirect_uri: 'http://127.0.0.1:49200/callback',
        code_verifier: 'a'.repeat(43) + '_verifier_123456'
      }
    });
    expect(expiredCodeRes.statusCode).toBe(400);
    expect(expiredCodeRes.payload).toMatchObject({ error: 'invalid_grant' });
    expect(expiredCodeRes.payload).not.toHaveProperty('code');

    vi.spyOn(OAuthGrantCache.prototype, 'pollDeviceGrant').mockResolvedValueOnce({
      status: 'expired'
    });
    const expiredDeviceRes = await invokeToken({
      body: {
        grant_type: OAUTH_GRANT_TYPE_DEVICE_CODE,
        client_id: OAUTH_CLI_CLIENT_ID,
        device_code: 'fgdc_expired_code'
      }
    });
    expect(expiredDeviceRes.statusCode).toBe(400);
    expect(expiredDeviceRes.payload).toMatchObject({ error: 'expired_token' });
    expect(expiredDeviceRes.payload).not.toHaveProperty('code');

    vi.spyOn(userSessionTokenService, 'verifyRefresh').mockRejectedValueOnce(
      new Error(SessionErrEnum.refreshExpired)
    );
    const expiredRefreshRes = await invokeToken({
      body: {
        grant_type: OAUTH_GRANT_TYPE_REFRESH_TOKEN,
        client_id: OAUTH_CLI_CLIENT_ID,
        refresh_token: 'rt.expired_refresh_token'
      }
    });
    expect(expiredRefreshRes.statusCode).toBe(400);
    expect(expiredRefreshRes.payload).toMatchObject({ error: 'invalid_grant' });
    expect(expiredRefreshRes.payload).not.toHaveProperty('code');

    // RFC 6749 §6：refresh_token 透传并校验可选 scope（不支持范围返回 400 invalid_scope 且不消费 RT，省略或一致范围正常轮换）。
    const now = Date.now();
    const rotatedCredentials = {
      token: `at.u1:cli1.1.2.${'x'.repeat(43)}`,
      refreshToken: `rt.u1:cli1.1.2.${'y'.repeat(43)}`,
      session: {
        sessionId: 'u1:cli1',
        serverTime: now,
        createdAt: now - 60_000,
        accessExpiresAt: now + 900_000,
        refreshExpiresAt: now + 604_800_000,
        absoluteExpiresAt: now + 2_592_000_000,
        generation: 2,
        contextVersion: 1
      }
    };
    vi.spyOn(userSessionTokenService, 'verifyRefresh').mockResolvedValue({
      sessionId: 'u1:cli1',
      userId: 'u1',
      teamId: 't1',
      tmbId: 'm1',
      isRoot: false,
      contextVersion: 1,
      generation: 1,
      createdAt: now - 60_000,
      absoluteExpiresAt: now + 2_592_000_000,
      oauth: {
        clientId: OAUTH_CLI_CLIENT_ID,
        source: 'cli',
        scopes: [OAUTH_DEFAULT_SCOPE]
      }
    } as Awaited<ReturnType<typeof userSessionTokenService.verifyRefresh>>);
    refreshUserSessionMock.mockResolvedValue({ credentials: rotatedCredentials });

    const invalidScopeRes = await invokeToken({
      body: {
        grant_type: OAUTH_GRANT_TYPE_REFRESH_TOKEN,
        client_id: OAUTH_CLI_CLIENT_ID,
        refresh_token: 'rt.valid_cli',
        scope: 'dataset:read'
      }
    });
    expect(invalidScopeRes.statusCode).toBe(400);
    expect(invalidScopeRes.payload).toMatchObject({ error: 'invalid_scope' });
    expect(refreshUserSessionMock).not.toHaveBeenCalled();

    const omittedScopeRes = await invokeToken({
      body: {
        grant_type: OAUTH_GRANT_TYPE_REFRESH_TOKEN,
        client_id: OAUTH_CLI_CLIENT_ID,
        refresh_token: 'rt.valid_cli'
      }
    });
    expect(omittedScopeRes.statusCode).toBe(200);
    expect(omittedScopeRes.payload).toMatchObject({
      access_token: rotatedCredentials.token,
      token_type: 'Bearer',
      refresh_token: rotatedCredentials.refreshToken,
      scope: OAUTH_DEFAULT_SCOPE
    });

    const explicitScopeRes = await invokeToken({
      body: {
        grant_type: OAUTH_GRANT_TYPE_REFRESH_TOKEN,
        client_id: OAUTH_CLI_CLIENT_ID,
        refresh_token: 'rt.valid_cli',
        scope: OAUTH_DEFAULT_SCOPE
      }
    });
    expect(explicitScopeRes.statusCode).toBe(200);
    expect(explicitScopeRes.payload).toMatchObject({
      access_token: rotatedCredentials.token,
      token_type: 'Bearer',
      refresh_token: rotatedCredentials.refreshToken,
      scope: OAUTH_DEFAULT_SCOPE
    });
    expect(refreshUserSessionMock).toHaveBeenCalledTimes(2);
    // 普通刷新与失败换票绝不产生团队登录审计事件。
    expect(addAuditLogMock).not.toHaveBeenCalled();

    // 生产 oauthService 装配验证：PKCE 与 Device Code 首次成功换票各写入一次 AuditEventEnum.LOGIN 且不包含任何令牌/授权码。
    findActiveSessionAccountMock.mockResolvedValue({ username: 'zhangyan', avatar: '/avatar.png' });
    createUserSessionMock.mockResolvedValue(rotatedCredentials);
    const verifier = 'a'.repeat(43) + '_audit_verifier_1234';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    vi.spyOn(OAuthGrantCache.prototype, 'consumeAuthCode').mockResolvedValueOnce({
      status: 'consumed',
      data: {
        clientId: OAUTH_CLI_CLIENT_ID,
        source: 'cli',
        scopes: [OAUTH_DEFAULT_SCOPE],
        userId: 'u1',
        teamId: 'team_audit_1',
        tmbId: 'tmb_audit_1',
        isRoot: true,
        redirectUri: 'http://127.0.0.1:49200/callback',
        codeChallenge: challenge,
        codeChallengeMethod: OAUTH_CODE_CHALLENGE_METHOD_S256,
        createdAt: now - 1_000,
        expiresAt: now + 59_000
      }
    });
    const pkceSuccessRes = await invokeToken({
      body: {
        grant_type: OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
        client_id: OAUTH_CLI_CLIENT_ID,
        code: 'fgac_audit_ok',
        redirect_uri: 'http://127.0.0.1:49200/callback',
        code_verifier: verifier
      },
      remoteAddress: '203.0.113.50'
    });
    expect(pkceSuccessRes.statusCode).toBe(200);
    expect(addAuditLogMock).toHaveBeenCalledTimes(1);
    expect(addAuditLogMock).toHaveBeenLastCalledWith({
      teamId: 'team_audit_1',
      tmbId: 'tmb_audit_1',
      event: AuditEventEnum.LOGIN,
      params: { ip: '203.0.113.50' }
    });

    vi.spyOn(OAuthGrantCache.prototype, 'pollDeviceGrant').mockResolvedValueOnce({
      status: 'approved',
      data: {
        status: 'approved',
        clientId: OAUTH_CLI_CLIENT_ID,
        source: 'cli',
        scopes: [OAUTH_DEFAULT_SCOPE],
        userCodeHash: 'a'.repeat(64),
        interval: 5,
        lastPolledAt: now - 5_000,
        createdAt: now - 10_000,
        expiresAt: now + 590_000,
        userId: 'u1',
        teamId: 'team_audit_2',
        tmbId: 'tmb_audit_2',
        isRoot: true,
        approvedAt: now - 1_000
      }
    });
    const deviceSuccessRes = await invokeToken({
      body: {
        grant_type: OAUTH_GRANT_TYPE_DEVICE_CODE,
        client_id: OAUTH_CLI_CLIENT_ID,
        device_code: 'fgdc_audit_ok'
      }
    });
    expect(deviceSuccessRes.statusCode).toBe(200);
    expect(addAuditLogMock).toHaveBeenCalledTimes(2);
    expect(addAuditLogMock).toHaveBeenLastCalledWith({
      teamId: 'team_audit_2',
      tmbId: 'tmb_audit_2',
      event: AuditEventEnum.LOGIN
    });
  });
});
