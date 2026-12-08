import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';

const envMock = vi.hoisted(() => ({
  NEXT_PUBLIC_BASE_URL: ''
}));

vi.mock('@fastgpt/service/env', () => ({
  serviceEnv: envMock
}));

import handler from '@/pages/api/support/user/account/[...deprecated]';
import {
  resolveDeprecatedProAccountRoute,
  sendDeprecatedAccountRouteResponse
} from '@/service/support/user/account/deprecatedSessionRoutes';

const invoke = async ({
  deprecated,
  method = 'GET',
  headers = {}
}: {
  deprecated?: string | string[];
  method?: string;
  headers?: Record<string, string>;
}) => {
  const { req, res } = createNextHttpContext({
    method,
    url: `/api/support/user/account/${Array.isArray(deprecated) ? deprecated.join('/') : (deprecated ?? '')}`,
    body: {},
    query: deprecated === undefined ? {} : { deprecated }
  });
  Object.assign(req.headers, headers);

  const jsonSpy = vi.mocked(res.json);
  jsonSpy.mockImplementation((body: unknown) => {
    res.end(JSON.stringify(body));
    return res;
  });

  await handler(req, res);

  return {
    statusCode: res.statusCode,
    payload: jsonSpy.mock.calls.at(-1)?.[0],
    cacheControl: res.getHeader('cache-control')
  };
};

describe('deprecated account routes 410 guidance', () => {
  afterEach(() => {
    envMock.NEXT_PUBLIC_BASE_URL = '';
  });

  it.each([
    [['preLogin'], '/api/support/user/account/session/preLogin'],
    [['loginByPassword'], '/api/support/user/account/session/loginByPassword'],
    [['loginout'], '/api/support/user/account/session/logout'],
    [
      ['login', 'verification', 'captcha'],
      '/api/support/user/account/session/login/verification/captcha'
    ],
    [
      ['login', 'verification', 'sendCode'],
      '/api/support/user/account/session/login/verification/sendCode'
    ],
    [
      ['login', 'verification', 'verify'],
      '/api/support/user/account/session/login/verification/verify'
    ]
  ])('returns 410 Gone with upgrade guidance for %j', async (deprecated, replacement) => {
    envMock.NEXT_PUBLIC_BASE_URL = '';
    const { statusCode, payload, cacheControl } = await invoke({
      deprecated,
      method: deprecated[0] === 'preLogin' || deprecated[0] === 'loginout' ? 'GET' : 'POST',
      headers: { cookie: 'fastgpt_access_token=old-cookie' }
    });

    expect(statusCode).toBe(410);
    expect(cacheControl).toBe('no-store');
    expect(payload).toMatchObject({
      code: 410,
      statusText: 'api_deprecated',
      data: { replacement }
    });
    expect((payload as { message: string }).message).toContain(replacement);
    expect((payload as { message: string }).message).toContain('upgrade FastGPT CLI');
  });

  it.each([
    [
      '/',
      '/api/support/user/account/session/loginByPassword',
      '/api/proApi/support/user/account/session/login/code'
    ],
    [
      '/fastgpt',
      '/fastgpt/api/support/user/account/session/loginByPassword',
      '/fastgpt/api/proApi/support/user/account/session/login/code'
    ],
    [
      '/fastgpt/',
      '/fastgpt/api/support/user/account/session/loginByPassword',
      '/fastgpt/api/proApi/support/user/account/session/login/code'
    ]
  ])(
    'prefixes 410 replacement paths with NEXT_PUBLIC_BASE_URL=%s for both App and Pro routes',
    async (baseUrl, expectedAppReplacement, expectedProReplacement) => {
      envMock.NEXT_PUBLIC_BASE_URL = baseUrl;

      const appRes = await invoke({ deprecated: ['loginByPassword'], method: 'POST' });
      expect(appRes.statusCode).toBe(410);
      expect(appRes.payload).toMatchObject({
        code: 410,
        statusText: 'api_deprecated',
        data: { replacement: expectedAppReplacement }
      });
      expect((appRes.payload as { message: string }).message).toContain(expectedAppReplacement);

      const { res } = createNextHttpContext({
        method: 'POST',
        url: '/api/proApi/support/user/account/login/code'
      });
      const proReplacement = resolveDeprecatedProAccountRoute([
        'support',
        'user',
        'account',
        'login',
        'code'
      ])!;
      sendDeprecatedAccountRouteResponse({ res, replacement: proReplacement });

      const proPayload = vi.mocked(res.json).mock.calls[0]?.[0];
      expect(res.statusCode).toBe(410);
      expect(res.getHeader('cache-control')).toBe('no-store');
      expect(proPayload).toMatchObject({
        code: 410,
        statusText: 'api_deprecated',
        data: { replacement: expectedProReplacement }
      });
      expect((proPayload as { message: string }).message).toContain(expectedProReplacement);
    }
  );

  it.each([['unknown'], ['toString'], ['constructor'], ['login', 'unknown']])(
    'keeps 404 for unknown or prototype-key paths: %j',
    async (...segments) => {
      const { statusCode, payload } = await invoke({ deprecated: segments });
      expect(statusCode).toBe(404);
      expect(payload).toMatchObject({ code: 404, statusText: 'not_found' });
    }
  );
});
