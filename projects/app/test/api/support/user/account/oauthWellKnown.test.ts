import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import {
  OAUTH_CODE_CHALLENGE_METHOD_S256,
  OAUTH_DEFAULT_SCOPE,
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE,
  OAUTH_GRANT_TYPE_REFRESH_TOKEN,
  OAUTH_RESPONSE_TYPE_CODE,
  OAUTH_TOKEN_ENDPOINT_AUTH_METHOD_NONE,
  OAUTH_WELL_KNOWN_PATH
} from '@fastgpt/global/support/user/oauth/constants';
import { OAuthMetadataResponseSchema } from '@fastgpt/global/openapi/support/user/account/oauth/api';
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

vi.mock('@fastgpt/service/env', () => ({
  serviceEnv: envMock
}));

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
      headers = {}
    }: {
      body: Record<string, unknown>;
      headers?: Record<string, string>;
    }) => {
      const { req, res } = createNextHttpContext({
        method: 'POST',
        url: '/api/oauth/token',
        body,
        query: {}
      });
      Object.assign(req.headers, headers);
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
  });
});
