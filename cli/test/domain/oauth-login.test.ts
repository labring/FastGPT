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
import {
  createOAuthLoginStrategy,
  isHeadlessOAuthEnvironment
} from '../../src/domain/auth/strategies/oauth-login';
import type { FastGptHttpClient } from '../../src/infra/http/fastgpt-http-client';
import type { Prompter } from '../../src/infra/ui/prompter';
import { CliApiError } from '../../src/shared/errors';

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

describe('OAuth loopback server', () => {
  it('accepts valid callback with matching state and rejects mismatched state (Login CSRF)', async () => {
    const server1 = await startOAuthLoopbackServer({
      expectedState: 'valid-state-1234',
      timeoutMs: 5_000
    });
    const wait1 = server1.waitForCallback();
    const res1 = await fetch(`${server1.redirectUri}?code=fgac_test123&state=valid-state-1234`);
    expect(res1.status).toBe(200);
    await expect(wait1).resolves.toEqual({ code: 'fgac_test123' });

    const server2 = await startOAuthLoopbackServer({
      expectedState: 'expected-state-9999',
      timeoutMs: 5_000
    });
    const wait2 = expect(server2.waitForCallback()).rejects.toThrow(/state mismatch/i);
    const res2 = await fetch(`${server2.redirectUri}?code=fgac_evil&state=wrong-state`);
    expect(res2.status).toBe(400);
    await wait2;
  });
});

describe('OAuth login strategy', () => {
  it('detects SSH and headless Linux environments automatically', () => {
    expect(isHeadlessOAuthEnvironment({ SSH_CONNECTION: '1 2 3 4' }, 'darwin')).toBe(true);
    expect(isHeadlessOAuthEnvironment({}, 'linux')).toBe(true);
    expect(isHeadlessOAuthEnvironment({ DISPLAY: ':0' }, 'linux')).toBe(false);
    expect(isHeadlessOAuthEnvironment({}, 'darwin')).toBe(false);
  });

  it('completes Loopback PKCE flow and sends verifiable S256 code_verifier', async () => {
    const strategy = createOAuthLoginStrategy();
    const tokenResponse = makeSessionResponse();
    let capturedChallenge = '';
    let capturedVerifier = '';

    const client = createMockHttpClient(
      'https://cloud.fastgpt.cn/api',
      async ({ method, path, body }) => {
        if (method === 'GET' && path === `${OAUTH_API_PATH}/metadata`) {
          return {
            issuer: 'https://cloud.fastgpt.cn',
            authorization_endpoint: 'https://cloud.fastgpt.cn/oauth/authorize',
            device_verification_uri: 'https://cloud.fastgpt.cn/oauth/device',
            device_authorization_endpoint:
              'https://cloud.fastgpt.cn/api/support/user/account/oauth/device/code',
            token_endpoint: 'https://cloud.fastgpt.cn/api/support/user/account/oauth/token',
            grant_types_supported: [
              OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
              OAUTH_GRANT_TYPE_DEVICE_CODE
            ],
            code_challenge_methods_supported: ['S256'],
            scopes_supported: [OAUTH_DEFAULT_SCOPE]
          };
        }
        if (method === 'POST' && path === `${OAUTH_API_PATH}/token`) {
          const payload = body as Record<string, string>;
          expect(payload.grant_type).toBe(OAUTH_GRANT_TYPE_AUTHORIZATION_CODE);
          expect(payload.client_id).toBe(OAUTH_CLI_CLIENT_ID);
          expect(payload.code).toBe('fgac_loopback_ok');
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
      env: {},
      openExternalUrl: async (url) => {
        const parsed = new URL(url);
        capturedChallenge = parsed.searchParams.get('code_challenge') ?? '';
        const redirectUri = parsed.searchParams.get('redirect_uri')!;
        const state = parsed.searchParams.get('state')!;
        // Simulate browser redirect back to loopback callback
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
    expect(createHash('sha256').update(capturedVerifier).digest('base64url')).toBe(
      capturedChallenge
    );
  });

  it('completes Device Code flow on SSH/headless with pending and slow_down backoff', async () => {
    const strategy = createOAuthLoginStrategy();
    const tokenResponse = makeSessionResponse();
    let pollAttempt = 0;
    const sleepCalls: number[] = [];

    const client = createMockHttpClient(
      'https://cloud.fastgpt.cn/api',
      async ({ method, path }) => {
        if (method === 'GET' && path === `${OAUTH_API_PATH}/metadata`) {
          return {
            issuer: 'https://cloud.fastgpt.cn',
            authorization_endpoint: 'https://cloud.fastgpt.cn/oauth/authorize',
            device_verification_uri: 'https://cloud.fastgpt.cn/oauth/device',
            device_authorization_endpoint:
              'https://cloud.fastgpt.cn/api/support/user/account/oauth/device/code',
            token_endpoint: 'https://cloud.fastgpt.cn/api/support/user/account/oauth/token',
            grant_types_supported: [
              OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
              OAUTH_GRANT_TYPE_DEVICE_CODE
            ],
            code_challenge_methods_supported: ['S256'],
            scopes_supported: [OAUTH_DEFAULT_SCOPE]
          };
        }
        if (method === 'POST' && path === `${OAUTH_API_PATH}/device/code`) {
          return {
            device_code: 'fgdc_test_device',
            user_code: 'K7M2-P9QX',
            verification_uri: 'https://cloud.fastgpt.cn/oauth/device',
            verification_uri_complete: 'https://cloud.fastgpt.cn/oauth/device?user_code=K7M2-P9QX',
            expires_in: 600,
            interval: 5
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
    expect(sleepCalls).toEqual([5_000, 5_000, 10_000]);
  });

  it('throws OAUTH_UNSUPPORTED on 404 metadata without opening browser', async () => {
    const strategy = createOAuthLoginStrategy();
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
