import { afterEach, describe, expect, it, vi } from 'vitest';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { NextApiRequest, NextApiResponse } from 'next';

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

const createMockResponse = (req: IncomingMessage) => {
  let statusCode = 200;
  let payload: unknown;
  const responseHeaders = new Map<string, string | number | readonly string[]>();
  const base = new ServerResponse(req);
  const originalSetHeader = base.setHeader.bind(base);
  const res: NextApiResponse = Object.assign(base, {
    setHeader(name: string, value: string | number | readonly string[]) {
      responseHeaders.set(name.toLowerCase(), value);
      originalSetHeader(name, value);
      return res;
    },
    getHeader(name: string) {
      return responseHeaders.get(name.toLowerCase());
    },
    status(code: number) {
      statusCode = code;
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      payload = body;
      res.end(JSON.stringify(body));
      return res;
    },
    send(body: unknown) {
      payload = body;
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
      return res;
    },
    redirect() {
      return res;
    },
    setDraftMode() {
      return res;
    },
    setPreviewData() {
      return res;
    },
    clearPreviewData() {
      return res;
    },
    async revalidate() {
      return;
    }
  });
  return {
    res,
    getStatusCode: () => statusCode,
    getPayload: () => payload,
    headers: responseHeaders
  };
};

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
  const baseReq = new IncomingMessage(socket);
  baseReq.method = method;
  baseReq.url = `/api/support/user/account/${Array.isArray(deprecated) ? deprecated.join('/') : (deprecated ?? '')}`;
  baseReq.headers = headers;
  const req: NextApiRequest = Object.assign(baseReq, {
    query: deprecated === undefined ? {} : { deprecated },
    cookies: {},
    body: {},
    env: {}
  });

  const { res, getStatusCode, getPayload, headers: responseHeaders } = createMockResponse(baseReq);
  await handler(req, res);
  socket.destroy();

  return { statusCode: getStatusCode(), payload: getPayload(), headers: responseHeaders };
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
      envMock.NEXT_PUBLIC_BASE_URL = baseUrl;

      const appRes = await invoke({ deprecated: ['loginByPassword'], method: 'POST' });
      expect(appRes.statusCode).toBe(410);
      expect(appRes.payload).toMatchObject({
        code: 410,
        statusText: 'api_deprecated',
        data: { replacement: expectedAppReplacement }
      });
      expect((appRes.payload as { message: string }).message).toContain(expectedAppReplacement);

      const socket = new Socket();
      const baseReq = new IncomingMessage(socket);
      const { res, getStatusCode, getPayload } = createMockResponse(baseReq);
      const proReplacement = resolveDeprecatedProAccountRoute([
        'support',
        'user',
        'account',
        'login',
        'code'
      ])!;
      sendDeprecatedAccountRouteResponse({ res, replacement: proReplacement });
      socket.destroy();

      expect(getStatusCode()).toBe(410);
      expect(getPayload()).toMatchObject({
        code: 410,
        statusText: 'api_deprecated',
        data: { replacement: expectedProReplacement }
      });
      expect((getPayload() as { message: string }).message).toContain(expectedProReplacement);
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
