import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import {
  OAUTH_API_PATH,
  OAUTH_CLI_CLIENT_ID,
  OAUTH_DEFAULT_SCOPE,
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE
} from '@fastgpt/global/support/user/oauth/constants';
import { startOAuthLoopbackServer } from '../../src/infra/oauth/loopback-server';
import { createOAuthLoginStrategy } from '../../src/domain/auth/strategies/oauth-login';
import type { FastGptHttpClient } from '../../src/infra/http/fastgpt-http-client';
import type { Prompter } from '../../src/infra/ui/prompter';
import { CliApiError, CliNetworkError } from '../../src/shared/errors';

const makeMockPrompter = (isInteractive = true): Prompter => ({
  isInteractive,
  text: vi.fn(),
  secret: vi.fn(),
  confirm: vi.fn(),
  select: vi.fn(),
  note: vi.fn(),
  spinner: () => ({
    start: vi.fn(),
    stop: vi.fn()
  })
});

const createMockHttpClient = (
  baseUrl: string,
  requestImpl: (params: {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    path: string;
    body?: unknown;
  }) => Promise<unknown>
): FastGptHttpClient => ({
  baseUrl,
  request: vi.fn(requestImpl) as FastGptHttpClient['request'],
  requestRaw: vi.fn(),
  uploadMultipart: vi.fn(),
  uploadBinary: vi.fn(),
  putPresignedUrl: vi.fn(),
  streamSse: async function* () {}
});

const makeSessionResponse = () => ({
  token: `at.u1:cli1.1.1.${'a'.repeat(43)}`,
  refreshToken: `rt.u1:cli1.1.1.${'b'.repeat(43)}`,
  session: {
    sessionId: 'u1:cli1',
    serverTime: Date.now(),
    createdAt: Date.now(),
    accessExpiresAt: Date.now() + 900_000,
    refreshExpiresAt: Date.now() + 604_800_000,
    absoluteExpiresAt: Date.now() + 2_592_000_000,
    generation: 1,
    contextVersion: 1
  },
  scope: OAUTH_DEFAULT_SCOPE,
  clientId: OAUTH_CLI_CLIENT_ID
});

const makeMetadata = (origin: string) => ({
  issuer: origin,
  authorization_endpoint: `${origin}/oauth/authorize`,
  device_verification_uri: `${origin}/oauth/device`,
  device_authorization_endpoint: `${origin}/api/support/user/account/oauth/device/code`,
  token_endpoint: `${origin}/api/support/user/account/oauth/token`,
  grant_types_supported: [OAUTH_GRANT_TYPE_AUTHORIZATION_CODE, OAUTH_GRANT_TYPE_DEVICE_CODE],
  code_challenge_methods_supported: ['S256'],
  scopes_supported: [OAUTH_DEFAULT_SCOPE]
});

const makeStrategy = (openExternalUrl = vi.fn(async () => false)) =>
  createOAuthLoginStrategy({
    startLoopbackServer: startOAuthLoopbackServer,
    openExternalUrl
  });

describe('OAuth loopback server', () => {
  it('accepts valid callback, localizes by explicit locale or Accept-Language, and renders Figma UI on errors', async () => {
    const server1 = await startOAuthLoopbackServer({
      expectedState: 'valid-state-1234',
      timeoutMs: 5_000
    });
    const wait1 = server1.waitForCallback();
    const res1 = await fetch(`${server1.redirectUri}?code=fgac_test123&state=valid-state-1234`);
    expect(res1.status).toBe(200);
    const html1 = await res1.text();
    expect(html1).toContain('Authorization Successful');
    expect(html1).toContain('FastGPT CLI is now authorized');
    expect(html1).not.toContain('$ fastgpt login');
    await expect(wait1).resolves.toEqual({ code: 'fgac_test123' });

    const serverZh = await startOAuthLoopbackServer({
      expectedState: 'valid-state-zh',
      timeoutMs: 5_000
    });
    const waitZh = serverZh.waitForCallback();
    const resZh = await fetch(`${serverZh.redirectUri}?code=fgac_zh123&state=valid-state-zh`, {
      headers: { 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' }
    });
    expect(resZh.status).toBe(200);
    const htmlZh = await resZh.text();
    expect(htmlZh).toContain('授权成功');
    expect(htmlZh).toContain('已允许 FastGPT CLI 使用您的 FastGPT 账号登录');
    expect(htmlZh).toContain('您可以关闭此页面并返回终端');
    await expect(waitZh).resolves.toEqual({ code: 'fgac_zh123' });

    const serverExplicitZh = await startOAuthLoopbackServer({
      expectedState: 'valid-state-explicit-zh',
      timeoutMs: 5_000,
      locale: 'zh-Hant'
    });
    const waitExplicitZh = serverExplicitZh.waitForCallback();
    const resExplicitZh = await fetch(
      `${serverExplicitZh.redirectUri}?code=fgac_exp_zh&state=valid-state-explicit-zh`,
      {
        headers: { 'Accept-Language': 'en-US,en;q=0.9' }
      }
    );
    expect(resExplicitZh.status).toBe(200);
    expect(await resExplicitZh.text()).toContain('授权成功');
    await expect(waitExplicitZh).resolves.toEqual({ code: 'fgac_exp_zh' });

    const server2 = await startOAuthLoopbackServer({
      expectedState: 'expected-state-9999',
      timeoutMs: 5_000
    });
    const wait2 = expect(server2.waitForCallback()).rejects.toThrow(/state mismatch/i);
    const res2 = await fetch(`${server2.redirectUri}?code=fgac_evil&state=wrong-state`, {
      headers: { 'Accept-Language': 'zh-CN' }
    });
    expect(res2.status).toBe(400);
    const errHtml = await res2.text();
    expect(errHtml).toContain('授权失败');
    expect(errHtml).toContain('$ fastgpt login');
    await wait2;
  });
});

describe('OAuth login strategy', () => {
  it('completes Loopback PKCE flow, verifies S256 verifier, and passes allowInsecureHttp', async () => {
    const strategy = makeStrategy();
    const tokenResponse = makeSessionResponse();
    let capturedChallenge = '';
    let capturedVerifier = '';
    let capturedAllowInsecureHttp: boolean | undefined;

    const client = createMockHttpClient(
      'https://cloud.fastgpt.cn/api',
      async ({ method, path, body }) => {
        if (method === 'GET' && path === `${OAUTH_API_PATH}/metadata`) {
          return makeMetadata('https://cloud.fastgpt.cn');
        }
        if (method === 'POST' && path === `${OAUTH_API_PATH}/token`) {
          const payload = body as Record<string, string>;
          expect(payload.grant_type).toBe(OAUTH_GRANT_TYPE_AUTHORIZATION_CODE);
          expect(payload.client_id).toBe(OAUTH_CLI_CLIENT_ID);
          expect(payload.code).toBe('fgac_loopback_ok');
          expect(payload).not.toHaveProperty('source');
          capturedVerifier = payload.code_verifier;
          return tokenResponse;
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      }
    );

    const auth = await strategy.authenticate({
      input: { oauth: true, language: 'zh-CN' },
      client,
      prompter: makeMockPrompter(true),
      readStdin: vi.fn(),
      allowInsecureHttp: true,
      env: { DISPLAY: ':0' },
      openExternalUrl: async (url, options) => {
        capturedAllowInsecureHttp = options?.allowInsecureHttp;
        const parsed = new URL(url);
        capturedChallenge = parsed.searchParams.get('code_challenge') ?? '';
        const redirectUri = parsed.searchParams.get('redirect_uri')!;
        const state = parsed.searchParams.get('state')!;
        void fetch(`${redirectUri}?code=fgac_loopback_ok&state=${encodeURIComponent(state)}`);
        return true;
      }
    });

    expect(auth).toEqual({
      authType: 'token',
      secret: tokenResponse.token,
      refreshToken: tokenResponse.refreshToken,
      session: tokenResponse.session
    });
    expect(capturedAllowInsecureHttp).toBe(true);
    expect(createHash('sha256').update(capturedVerifier).digest('base64url')).toBe(
      capturedChallenge
    );
  });

  it('rejects cross-origin authorization_endpoint returned by untrusted server metadata', async () => {
    const strategy = makeStrategy();
    const openExternalUrl = vi.fn(async () => true);
    const client = createMockHttpClient('https://cloud.fastgpt.cn/api', async () => ({
      ...makeMetadata('https://cloud.fastgpt.cn'),
      authorization_endpoint: 'https://phish.attacker.example/oauth/authorize'
    }));

    await expect(
      strategy.authenticate({
        input: { oauth: true, language: 'zh-CN' },
        client,
        prompter: makeMockPrompter(true),
        readStdin: vi.fn(),
        env: { DISPLAY: ':0' },
        openExternalUrl
      })
    ).rejects.toMatchObject({ code: 'TLS_OR_URL_INVALID' });
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it('auto-routes SSH to Device Code flow with pending, slow_down cap, and transient network retry', async () => {
    const strategy = makeStrategy();
    const tokenResponse = makeSessionResponse();
    let pollAttempt = 0;
    const sleepCalls: number[] = [];

    const client = createMockHttpClient(
      'https://cloud.fastgpt.cn/api',
      async ({ method, path }) => {
        if (method === 'GET' && path === `${OAUTH_API_PATH}/metadata`) {
          return makeMetadata('https://cloud.fastgpt.cn');
        }
        if (method === 'POST' && path === `${OAUTH_API_PATH}/device/code`) {
          return {
            device_code: 'fgdc_test_device',
            user_code: 'K7M2-P9QX',
            verification_uri: 'https://cloud.fastgpt.cn/oauth/device',
            verification_uri_complete: 'https://cloud.fastgpt.cn/oauth/device?user_code=K7M2-P9QX',
            expires_in: 600,
            interval: 25
          };
        }
        if (method === 'POST' && path === `${OAUTH_API_PATH}/token`) {
          pollAttempt += 1;
          if (pollAttempt === 1) {
            throw new CliApiError({
              code: 'API_ERROR',
              message: 'Authorization pending',
              details: { statusText: OAuthErrEnum.authorizationPending, httpStatus: 400 }
            });
          }
          if (pollAttempt === 2) {
            throw new CliApiError({
              code: 'API_ERROR',
              message: 'Slow down',
              details: { statusText: OAuthErrEnum.slowDown, httpStatus: 429 }
            });
          }
          if (pollAttempt === 3) {
            throw new CliApiError({
              code: 'API_ERROR',
              message: 'Slow down again',
              details: { statusText: OAuthErrEnum.slowDown, httpStatus: 429 }
            });
          }
          if (pollAttempt === 4) {
            throw new CliNetworkError('Temporary socket reset');
          }
          return tokenResponse;
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      }
    );

    const auth = await strategy.authenticate({
      input: { language: 'zh-CN' },
      client,
      prompter: makeMockPrompter(true),
      readStdin: vi.fn(),
      env: { SSH_CONNECTION: 'client 12345 server 22' },
      sleep: async (ms) => {
        sleepCalls.push(ms);
      }
    });

    expect(auth.secret).toBe(tokenResponse.token);
    // interval: 25s -> pending -> 25s -> slow_down -> capped 30s -> slow_down -> still 30s -> network error -> 30s -> ok
    expect(sleepCalls).toEqual([25_000, 25_000, 30_000, 30_000, 30_000]);
  });

  it('throws OAUTH_UNSUPPORTED on 404 metadata without opening browser', async () => {
    const strategy = makeStrategy();
    const openExternalUrl = vi.fn();

    const client = createMockHttpClient('https://legacy.fastgpt.cn/api', async () => {
      throw new CliApiError({
        code: 'API_ERROR',
        message: 'Not found',
        details: { httpStatus: 404 }
      });
    });

    await expect(
      strategy.authenticate({
        input: { oauth: true, language: 'zh-CN' },
        client,
        prompter: makeMockPrompter(true),
        readStdin: vi.fn(),
        openExternalUrl
      })
    ).rejects.toMatchObject({
      code: 'SERVER_CLI_UNSUPPORTED',
      details: expect.objectContaining({ reason: 'oauth_unsupported' })
    });
    expect(openExternalUrl).not.toHaveBeenCalled();
  });
});
