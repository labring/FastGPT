import { afterEach, describe, expect, it } from 'vitest';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { NextApiRequest, NextApiResponse } from 'next';
import { serviceEnv } from '@fastgpt/service/env';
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
  const socket = new Socket();
  const req = new IncomingMessage(socket) as NextApiRequest;
  req.method = method;
  req.url = `/api/support/user/account/${Array.isArray(deprecated) ? deprecated.join('/') : (deprecated ?? '')}`;
  req.headers = headers;
  req.query = deprecated === undefined ? {} : { deprecated };
  req.body = {};

  let statusCode = 200;
  let payload: unknown;
  const responseHeaders = new Map<string, string | number | readonly string[]>();
  const res = new ServerResponse(req) as NextApiResponse;
  res.setHeader = ((name: string, value: string | number | readonly string[]) => {
    responseHeaders.set(name.toLowerCase(), value);
    return res;
  }) as typeof res.setHeader;
  res.getHeader = ((name: string) =>
    responseHeaders.get(name.toLowerCase())) as typeof res.getHeader;
  res.status = ((code: number) => {
    statusCode = code;
    res.statusCode = code;
    return res;
  }) as typeof res.status;
  res.json = ((body: unknown) => {
    payload = body;
    res.end(JSON.stringify(body));
    return res;
  }) as typeof res.json;

  await handler(req, res);
  socket.destroy();

  return { statusCode, payload, headers: responseHeaders };
};

describe('deprecated account routes 410 guidance', () => {
  const originalBaseUrl = serviceEnv.NEXT_PUBLIC_BASE_URL;

  afterEach(() => {
    serviceEnv.NEXT_PUBLIC_BASE_URL = originalBaseUrl;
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
    serviceEnv.NEXT_PUBLIC_BASE_URL = '';
    const { statusCode, payload, headers } = await invoke({
      deprecated,
      method: deprecated[0] === 'preLogin' || deprecated[0] === 'loginout' ? 'GET' : 'POST',
      headers: { cookie: 'fastgpt_access_token=old-cookie' }
    });

    expect(statusCode).toBe(410);
    expect(headers.get('cache-control')).toBe('no-store');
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
      serviceEnv.NEXT_PUBLIC_BASE_URL = baseUrl;

      const appRes = await invoke({ deprecated: ['loginByPassword'], method: 'POST' });
      expect(appRes.statusCode).toBe(410);
      expect(appRes.payload).toMatchObject({
        code: 410,
        statusText: 'api_deprecated',
        data: { replacement: expectedAppReplacement }
      });
      expect((appRes.payload as { message: string }).message).toContain(expectedAppReplacement);

      const socket = new Socket();
      const req = new IncomingMessage(socket) as NextApiRequest;
      let proPayload: unknown;
      let proStatus = 200;
      const res = new ServerResponse(req) as NextApiResponse;
      res.status = ((code: number) => {
        proStatus = code;
        return res;
      }) as typeof res.status;
      res.json = ((body: unknown) => {
        proPayload = body;
        res.end();
        return res;
      }) as typeof res.json;
      const proReplacement = resolveDeprecatedProAccountRoute([
        'support',
        'user',
        'account',
        'login',
        'code'
      ])!;
      sendDeprecatedAccountRouteResponse({ res, replacement: proReplacement });
      socket.destroy();

      expect(proStatus).toBe(410);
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
