import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RedisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { RedisRuntime } from '@fastgpt/dal/redis/runtime';
import { OAuthGrantCache } from '@fastgpt/dal/redis/session/oauth/oauthGrant';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import {
  OAUTH_CLI_CLIENT_ID,
  OAUTH_CODE_CHALLENGE_METHOD_S256,
  OAUTH_DEFAULT_SCOPE,
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE,
  OAUTH_GRANT_TYPE_REFRESH_TOKEN,
  OAUTH_RESPONSE_TYPE_CODE,
  OAUTH_TOKEN_ENDPOINT_AUTH_METHOD_NONE
} from '@fastgpt/global/support/user/oauth/constants';
import {
  OAuthMetadataResponseSchema,
  OAuthTokenResponseSchema
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import {
  assertValidOAuthRedirectUri,
  BuiltInOAuthClientRegistry,
  resolveOAuthClientScopes
} from '@fastgpt/service/support/user/oauth/clients';
import { OAuthService, type OAuthGrantStore } from '@fastgpt/service/support/user/oauth/service';
import {
  authOAuthBrowserApproval,
  mapOAuthProtocolError,
  resolveOAuthPublicBaseUrl
} from '@fastgpt/service/support/user/oauth';
import { assertBrowserCookieSessionRequest } from '@fastgpt/service/support/user/session/http';
import type {
  OAuthAuthCodeData,
  OAuthDeviceGrantData
} from '@fastgpt/dal/redis/session/oauth/schema';
import type { OAuthSessionMetadata } from '@fastgpt/global/support/user/oauth/type';

/** 内存原子替身，精准复刻 OAuthGrantCache 的单次消费与轮询退避不变量。 */
function createInMemoryOAuthGrantCache(): OAuthGrantStore {
  const authCodes = new Map<string, OAuthAuthCodeData>();
  const devices = new Map<string, OAuthDeviceGrantData>();
  const userCodes = new Map<string, string>();

  return {
    createAuthCode: async ({ codeHash, data }) => {
      if (authCodes.has(codeHash)) return false;
      authCodes.set(codeHash, { ...data });
      return true;
    },
    consumeAuthCode: async ({ codeHash, now }) => {
      const found = authCodes.get(codeHash);
      if (!found) return { status: 'invalid' };
      authCodes.delete(codeHash);
      if (now >= found.expiresAt) return { status: 'expired' };
      return { status: 'consumed', data: found };
    },
    createDeviceGrant: async ({ deviceCodeHash, userCodeHash, data }) => {
      if (userCodes.has(userCodeHash) || devices.has(deviceCodeHash)) return false;
      userCodes.set(userCodeHash, deviceCodeHash);
      devices.set(deviceCodeHash, { ...data });
      return true;
    },
    getDeviceGrantByUserCode: async (userCodeHash) => {
      const deviceCodeHash = userCodes.get(userCodeHash);
      if (!deviceCodeHash) return undefined;
      const data = devices.get(deviceCodeHash);
      if (!data) return undefined;
      return { deviceCodeHash, data: { ...data } };
    },
    approveDeviceGrantByUserCode: async ({ userCodeHash, now, approval }) => {
      const deviceCodeHash = userCodes.get(userCodeHash);
      if (!deviceCodeHash) return { status: 'invalid' };
      const data = devices.get(deviceCodeHash);
      if (!data) return { status: 'invalid' };
      if (now >= data.expiresAt) {
        userCodes.delete(userCodeHash);
        return { status: 'expired' };
      }
      if (data.status !== 'pending') return { status: 'already_approved' };
      devices.set(deviceCodeHash, {
        ...data,
        status: 'approved',
        ...approval,
        approvedAt: now
      });
      userCodes.delete(userCodeHash);
      return { status: 'approved' };
    },
    pollDeviceGrant: async ({
      deviceCodeHash,
      clientId,
      now,
      slowDownIncrementSeconds,
      maxIntervalSeconds
    }) => {
      const data = devices.get(deviceCodeHash);
      if (!data || data.clientId !== clientId) return { status: 'invalid' };
      if (now >= data.expiresAt) {
        return { status: 'expired' };
      }
      if (data.status === 'approved') {
        devices.delete(deviceCodeHash);
        userCodes.delete(data.userCodeHash);
        return { status: 'approved', data: { ...data } };
      }
      const minGapMs = Math.max(0, data.interval * 1000 - 500);
      if (data.lastPolledAt > 0 && now - data.lastPolledAt < minGapMs) {
        const nextInterval = Math.min(data.interval + slowDownIncrementSeconds, maxIntervalSeconds);
        devices.set(deviceCodeHash, {
          ...data,
          interval: nextInterval,
          lastPolledAt: Math.max(data.lastPolledAt, now)
        });
        return { status: 'slow_down' };
      }
      devices.set(deviceCodeHash, { ...data, lastPolledAt: Math.max(data.lastPolledAt, now) });
      return { status: 'pending' };
    }
  };
}

const makePkcePair = () => {
  const verifier = 'a'.repeat(43) + '_verifier_test_0123456789';
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
};

const createTestHarness = ({
  accountActive = true,
  initialNow = 1_700_000_000_000,
  verifyRefreshToken,
  refreshSession
}: {
  accountActive?: boolean;
  initialNow?: number;
  verifyRefreshToken?: (refreshToken: string) => Promise<{ oauth?: OAuthSessionMetadata }>;
  refreshSession?: (params: { refreshToken: string }) => Promise<{
    credentials?: {
      token: string;
      refreshToken: string;
      session: {
        sessionId: string;
        serverTime: number;
        createdAt: number;
        accessExpiresAt: number;
        refreshExpiresAt: number;
        absoluteExpiresAt: number;
        generation: number;
        contextVersion: number;
      };
    };
  }>;
} = {}) => {
  let currentNow = initialNow;
  let active = accountActive;
  const grantCache = createInMemoryOAuthGrantCache();
  const registry = new BuiltInOAuthClientRegistry();

  const createSession = vi.fn(async ({ userId, oauth }) => ({
    token: `at.${userId}:sess1.1.1.${'t'.repeat(43)}`,
    refreshToken: `rt.${userId}:sess1.1.1.${'r'.repeat(43)}`,
    session: {
      sessionId: `${userId}:sess1`,
      serverTime: currentNow,
      createdAt: currentNow,
      accessExpiresAt: currentNow + 900_000,
      refreshExpiresAt: currentNow + 604_800_000,
      absoluteExpiresAt: currentNow + 2_592_000_000,
      generation: 1,
      contextVersion: 1
    },
    _oauth: oauth
  }));

  const recordLoginAudit = vi.fn();

  const service = new OAuthService({
    grantCache,
    clientRegistry: registry,
    verifyAccount: async () => (active ? { username: 'zhangyan', avatar: '/avatar.png' } : null),
    createSession,
    verifyRefreshToken,
    refreshSession,
    recordLoginAudit,
    withUserLock: async (_userId, fn) => fn({ assertValid: () => {} }),
    now: () => currentNow
  });

  return {
    service,
    createSession,
    recordLoginAudit,
    advanceMs: (ms: number) => {
      currentNow += ms;
    },
    setAccountActive: (next: boolean) => {
      active = next;
    }
  };
};

describe('OAuth client registry, security guards, and redirect policy', () => {
  it('strictly enforces RFC 8252 loopback redirect policy and scope allowlist', async () => {
    const registry = new BuiltInOAuthClientRegistry();
    const cli = (await registry.findById(OAUTH_CLI_CLIENT_ID))!;
    expect(cli.name).toBe('FastGPT CLI');
    expect(await registry.findById('unknown-client')).toBeNull();

    expect(() => assertValidOAuthRedirectUri(cli, 'http://127.0.0.1:54321/callback')).not.toThrow();
    expect(() => assertValidOAuthRedirectUri(cli, 'http://[::1]:54321/callback')).not.toThrow();

    for (const badUri of [
      'http://localhost:54321/callback',
      'https://127.0.0.1:54321/callback',
      'http://127.0.0.1:80/callback',
      'http://127.0.0.1:54321/other',
      'http://127.0.0.1:54321/callback?extra=1',
      'http://127.0.0.1:54321/callback#frag',
      'http://user@127.0.0.1:54321/callback',
      'https://evil.example/callback'
    ]) {
      expect(() => assertValidOAuthRedirectUri(cli, badUri)).toThrow(
        OAuthErrEnum.invalidRedirectUri
      );
    }

    expect(resolveOAuthClientScopes(cli, undefined)).toEqual([OAUTH_DEFAULT_SCOPE]);
    expect(() => resolveOAuthClientScopes(cli, 'admin:root')).toThrow(OAuthErrEnum.invalidScope);
  });

  it('blocks native Header transport on browser-only OAuth consent endpoints', () => {
    const makeReq = (headers: Record<string, string>) => {
      const req = new IncomingMessage(new Socket());
      req.headers = headers;
      return req;
    };

    // 原生 Header Access Token 不得冒充浏览器授权确认（防止 15m AT 升权换出 30d RT）。
    expect(() =>
      assertBrowserCookieSessionRequest(
        makeReq({
          'x-fastgpt-session-transport': 'header',
          token: 'at.u1:s1.1.1.' + 'a'.repeat(43)
        })
      )
    ).toThrow(SessionErrEnum.csrfInvalid);

    expect(() =>
      assertBrowserCookieSessionRequest(
        makeReq({
          'fastgpt-web-request': '1',
          token: 'at.u1:s1.1.1.' + 'a'.repeat(43)
        })
      )
    ).toThrow(SessionErrEnum.csrfInvalid);

    expect(() =>
      assertBrowserCookieSessionRequest(
        makeReq({
          'fastgpt-web-request': '1',
          cookie: 'fastgpt_token=at.u1:s1.1.1.' + 'a'.repeat(43),
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000'
        })
      )
    ).not.toThrow();
  });

  it('ignores untrusted X-Forwarded-Host and rejects malformed Host injection', () => {
    const makeReq = (headers: Record<string, string>) => {
      const req = new IncomingMessage(new Socket());
      req.headers = headers;
      return req;
    };

    expect(
      resolveOAuthPublicBaseUrl(
        makeReq({
          host: 'app.internal:3000',
          'x-forwarded-host': 'evil.attacker.com',
          'x-forwarded-proto': 'https'
        })
      )
    ).toBe('http://app.internal:3000');

    expect(
      resolveOAuthPublicBaseUrl(
        makeReq({
          host: 'evil.attacker.com/phish#'
        })
      )
    ).toBe('http://localhost:3000');
  });

  it('enforces primary Refresh Cookie on single-step approval boundary (blocks AT-only and OAuth-derived sessions) and completes both flows', async () => {
    const { service } = createTestHarness();
    const { verifier, challenge } = makePkcePair();
    const redirectUri = 'http://127.0.0.1:49220/callback';
    const state = 'state_consent_bound_1234';
    const accessToken = `at.u1:browser1.1.1.${'a'.repeat(43)}`;
    const refreshToken = `rt.u1:browser1.1.1.${'r'.repeat(43)}`;

    const makeBrowserReq = (cookie: string) => {
      const req = new IncomingMessage(new Socket());
      req.headers = {
        'fastgpt-web-request': '1',
        host: 'cloud.fastgpt.cn',
        origin: 'https://cloud.fastgpt.cn',
        cookie
      };
      return req;
    };

    const primaryAuthSession = async () => ({
      userId: 'u1',
      teamId: 't1',
      tmbId: 'm1',
      isRoot: false,
      sessionId: 'u1:browser1',
      session: { contextVersion: 1 }
    });
    const primaryVerifyRefresh = async (rt: string) => {
      if (rt !== refreshToken) throw new Error(SessionErrEnum.refreshInvalid);
      return {
        sessionId: 'u1:browser1',
        userId: 'u1',
        teamId: 't1',
        tmbId: 'm1',
        createdAt: 100,
        passwordVerifiedAt: 200,
        contextVersion: 1
      };
    };

    // 1. 仅携带短期 AT Cookie（无窄路径 Refresh Cookie）直接被批准边界拒绝。
    const atOnlyReq = makeBrowserReq(`fastgpt_token=${accessToken}`);
    await expect(
      authOAuthBrowserApproval(atOnlyReq, {
        authSession: primaryAuthSession,
        verifyRefresh: primaryVerifyRefresh
      })
    ).rejects.toThrow(SessionErrEnum.refreshInvalid);

    // 2. OAuth 派生会话（如 CLI 自己的 AT + RT）禁止再次批准新的 OAuth 会话。
    const fullCookieReq = makeBrowserReq(
      `fastgpt_token=${accessToken}; fastgpt_refresh_token=${refreshToken}`
    );
    await expect(
      authOAuthBrowserApproval(fullCookieReq, {
        authSession: primaryAuthSession,
        verifyRefresh: async () => ({
          sessionId: 'u1:browser1',
          userId: 'u1',
          teamId: 't1',
          tmbId: 'm1',
          createdAt: 100,
          contextVersion: 1,
          oauth: { clientId: OAUTH_CLI_CLIENT_ID, source: 'cli', scopes: [OAUTH_DEFAULT_SCOPE] }
        })
      })
    ).rejects.toThrow(OAuthErrEnum.accessDenied);

    // 3. AT 与 RT 归属不同 sessionId 或不同 contextVersion 时拒绝批准。
    await expect(
      authOAuthBrowserApproval(fullCookieReq, {
        authSession: primaryAuthSession,
        verifyRefresh: async () => ({
          sessionId: 'u1:other-session',
          userId: 'u1',
          teamId: 't1',
          tmbId: 'm1',
          createdAt: 100,
          contextVersion: 1
        })
      })
    ).rejects.toThrow(SessionErrEnum.refreshInvalid);

    await expect(
      authOAuthBrowserApproval(fullCookieReq, {
        authSession: primaryAuthSession,
        verifyRefresh: async () => ({
          sessionId: 'u1:browser1',
          userId: 'u1',
          teamId: 't1',
          tmbId: 'm1',
          createdAt: 100,
          contextVersion: 2
        })
      })
    ).rejects.toThrow(SessionErrEnum.refreshInvalid);

    // 4. 正常主浏览器会话（AT + 同会话非 OAuth RT Cookie）可单步通过批准边界并完成两种登录。
    const approvedIdentity = await authOAuthBrowserApproval(fullCookieReq, {
      authSession: primaryAuthSession,
      verifyRefresh: primaryVerifyRefresh
    });
    expect(approvedIdentity).toEqual({
      userId: 'u1',
      teamId: 't1',
      tmbId: 'm1',
      isRoot: false,
      credentialTime: 200
    });

    const { redirectTo } = await service.approveAuthorization({
      clientId: OAUTH_CLI_CLIENT_ID,
      redirectUri,
      state,
      codeChallenge: challenge,
      codeChallengeMethod: OAUTH_CODE_CHALLENGE_METHOD_S256,
      identity: approvedIdentity
    });
    const code = new URL(redirectTo).searchParams.get('code')!;
    const pkceToken = OAuthTokenResponseSchema.parse(
      await service.exchangeAuthorizationCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        code,
        redirectUri,
        codeVerifier: verifier
      })
    );
    expect(pkceToken.token_type).toBe('Bearer');
    expect(pkceToken.access_token).toMatch(/^at\./);
    expect(pkceToken.refresh_token).toMatch(/^rt\./);
    expect(pkceToken.expires_in).toBe(900);

    const initiated = await service.createDeviceCode({
      clientId: OAUTH_CLI_CLIENT_ID,
      publicBaseUrl: 'https://cloud.fastgpt.cn'
    });
    await service.approveDeviceCode({
      userCode: initiated.user_code,
      identity: approvedIdentity
    });
    const deviceToken = OAuthTokenResponseSchema.parse(
      await service.exchangeDeviceCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        deviceCode: initiated.device_code
      })
    );
    expect(deviceToken.token_type).toBe('Bearer');
    expect(deviceToken.refresh_token).toMatch(/^rt\./);
  });

  it('maps domain and input errors to strict RFC 6749 §5.2 / RFC 8628 §3.5 error responses', () => {
    expect(mapOAuthProtocolError(new Error(OAuthErrEnum.authorizationPending))).toEqual({
      status: 400,
      body: { error: 'authorization_pending', error_description: 'Authorization pending' }
    });
    expect(mapOAuthProtocolError(new Error(OAuthErrEnum.slowDown))).toEqual({
      status: 400,
      body: { error: 'slow_down', error_description: 'Polling too frequently, slow down' }
    });
    expect(mapOAuthProtocolError(new Error(OAuthErrEnum.expiredToken))).toEqual({
      status: 400,
      body: { error: 'expired_token', error_description: 'OAuth device code has expired' }
    });
    expect(mapOAuthProtocolError(new Error(OAuthErrEnum.invalidGrant))).toEqual({
      status: 400,
      body: {
        error: 'invalid_grant',
        error_description: 'Invalid, expired, or already used OAuth grant'
      }
    });
    expect(mapOAuthProtocolError(new Error('unexpected_db_boom'))).toEqual({
      status: 500,
      body: { error: 'server_error', error_description: 'Internal server error' }
    });
  });
});

describe('OAuthService Loopback PKCE and Device Code flows', () => {
  const identity = { userId: 'u1', teamId: 't1', tmbId: 'm1', isRoot: false };

  it('completes Loopback PKCE S256 flow once and blocks replay, verifier tamper, and redirect mismatch', async () => {
    const { service, createSession, recordLoginAudit } = createTestHarness();
    const { verifier, challenge } = makePkcePair();
    const redirectUri = 'http://127.0.0.1:49200/callback';
    const state = 'state_token_12345678';

    const ctx = await service.getAuthorizeContext({
      clientId: OAUTH_CLI_CLIENT_ID,
      redirectUri,
      state,
      codeChallenge: challenge,
      codeChallengeMethod: OAUTH_CODE_CHALLENGE_METHOD_S256,
      identity
    });
    expect(ctx.client.name).toBe('FastGPT CLI');
    expect(ctx.user.username).toBe('zhangyan');
    expect(ctx.scopes).toEqual([OAUTH_DEFAULT_SCOPE]);

    const { redirectTo } = await service.approveAuthorization({
      clientId: OAUTH_CLI_CLIENT_ID,
      redirectUri,
      state,
      codeChallenge: challenge,
      codeChallengeMethod: OAUTH_CODE_CHALLENGE_METHOD_S256,
      identity
    });

    const callbackUrl = new URL(redirectTo);
    const code = callbackUrl.searchParams.get('code')!;
    expect(code).toMatch(/^fgac_/);
    expect(callbackUrl.searchParams.get('state')).toBe(state);

    const tokenRes = OAuthTokenResponseSchema.parse(
      await service.exchangeAuthorizationCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        code,
        redirectUri,
        codeVerifier: verifier,
        ip: '198.51.100.10'
      })
    );
    expect(tokenRes.access_token).toMatch(/^at\./);
    expect(tokenRes.token_type).toBe('Bearer');
    expect(tokenRes.expires_in).toBe(900);
    expect(tokenRes.refresh_token).toMatch(/^rt\./);
    expect(tokenRes.scope).toBe(OAUTH_DEFAULT_SCOPE);
    expect(tokenRes.session?.sessionId).toBe('u1:sess1');
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u1',
        ip: '198.51.100.10',
        oauth: {
          clientId: OAUTH_CLI_CLIENT_ID,
          source: 'cli',
          scopes: [OAUTH_DEFAULT_SCOPE]
        }
      })
    );

    expect(recordLoginAudit).toHaveBeenCalledTimes(1);
    expect(recordLoginAudit).toHaveBeenCalledWith({
      teamId: 't1',
      tmbId: 'm1',
      ip: '198.51.100.10'
    });

    // Replay of consumed code must fail closed
    await expect(
      service.exchangeAuthorizationCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        code,
        redirectUri,
        codeVerifier: verifier
      })
    ).rejects.toThrow(OAuthErrEnum.invalidGrant);

    // Wrong verifier consumes code and rejects
    const second = await service.approveAuthorization({
      clientId: OAUTH_CLI_CLIENT_ID,
      redirectUri,
      state,
      codeChallenge: challenge,
      codeChallengeMethod: OAUTH_CODE_CHALLENGE_METHOD_S256,
      identity
    });
    const secondCode = new URL(second.redirectTo).searchParams.get('code')!;
    await expect(
      service.exchangeAuthorizationCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        code: secondCode,
        redirectUri,
        codeVerifier: 'b'.repeat(43) + '_wrong_verifier_012345678'
      })
    ).rejects.toThrow(OAuthErrEnum.invalidGrant);
    // 重放与失败换票不得新增登录审计。
    expect(recordLoginAudit).toHaveBeenCalledTimes(1);
  });

  it('rejects token exchange when code expires or account is disabled between approve and exchange', async () => {
    const { service, advanceMs, setAccountActive, recordLoginAudit } = createTestHarness();
    const { verifier, challenge } = makePkcePair();
    const redirectUri = 'http://127.0.0.1:49201/callback';

    const { redirectTo } = await service.approveAuthorization({
      clientId: OAUTH_CLI_CLIENT_ID,
      redirectUri,
      state: 'state_expire_check',
      codeChallenge: challenge,
      codeChallengeMethod: OAUTH_CODE_CHALLENGE_METHOD_S256,
      identity
    });
    const expiredCode = new URL(redirectTo).searchParams.get('code')!;
    advanceMs(61_000);
    await expect(
      service.exchangeAuthorizationCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        code: expiredCode,
        redirectUri,
        codeVerifier: verifier
      })
    ).rejects.toThrow(OAuthErrEnum.invalidGrant);

    const fresh = await service.approveAuthorization({
      clientId: OAUTH_CLI_CLIENT_ID,
      redirectUri,
      state: 'state_disable_check',
      codeChallenge: challenge,
      codeChallengeMethod: OAUTH_CODE_CHALLENGE_METHOD_S256,
      identity
    });
    const freshCode = new URL(fresh.redirectTo).searchParams.get('code')!;
    setAccountActive(false);
    await expect(
      service.exchangeAuthorizationCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        code: freshCode,
        redirectUri,
        codeVerifier: verifier
      })
    ).rejects.toThrow(OAuthErrEnum.accessDenied);
    expect(recordLoginAudit).not.toHaveBeenCalled();
  });

  it('completes RFC 8628 Device Code flow with pending, slow_down backoff, normalization, and single-use exchange', async () => {
    const { service, advanceMs, recordLoginAudit } = createTestHarness();

    const initiated = await service.createDeviceCode({
      clientId: OAUTH_CLI_CLIENT_ID,
      publicBaseUrl: 'https://cloud.fastgpt.cn/subpath'
    });
    expect(initiated.device_code).toMatch(/^fgdc_/);
    expect(initiated.user_code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(initiated.verification_uri).toBe('https://cloud.fastgpt.cn/subpath/oauth/device');
    expect(initiated.verification_uri_complete).toContain(
      `user_code=${encodeURIComponent(initiated.user_code)}`
    );

    await expect(
      service.exchangeDeviceCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        deviceCode: initiated.device_code
      })
    ).rejects.toThrow(OAuthErrEnum.authorizationPending);

    advanceMs(1_000);
    await expect(
      service.exchangeDeviceCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        deviceCode: initiated.device_code
      })
    ).rejects.toThrow(OAuthErrEnum.slowDown);

    const normalizedInput = initiated.user_code.replace('-', '').toLowerCase();
    const deviceCtx = await service.getDeviceContext({
      userCode: normalizedInput,
      identity
    });
    expect(deviceCtx.user_code).toBe(initiated.user_code);
    expect(deviceCtx.client.name).toBe('FastGPT CLI');

    await service.approveDeviceCode({
      userCode: normalizedInput,
      identity
    });

    expect(recordLoginAudit).not.toHaveBeenCalled();

    const exchanged = OAuthTokenResponseSchema.parse(
      await service.exchangeDeviceCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        deviceCode: initiated.device_code,
        ip: '203.0.113.20'
      })
    );
    expect(exchanged.access_token).toMatch(/^at\./);
    expect(exchanged.token_type).toBe('Bearer');
    expect(exchanged.refresh_token).toMatch(/^rt\./);
    expect(exchanged.scope).toBe(OAUTH_DEFAULT_SCOPE);
    expect(recordLoginAudit).toHaveBeenCalledTimes(1);
    expect(recordLoginAudit).toHaveBeenCalledWith({
      teamId: 't1',
      tmbId: 'm1',
      ip: '203.0.113.20'
    });

    await expect(
      service.exchangeDeviceCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        deviceCode: initiated.device_code
      })
    ).rejects.toThrow(OAuthErrEnum.invalidGrant);

    // RFC 8628 §3.5：设备码过期保留专用 expired_token 错误码。
    const expiringDevice = await service.createDeviceCode({
      clientId: OAUTH_CLI_CLIENT_ID,
      publicBaseUrl: 'https://cloud.fastgpt.cn'
    });
    advanceMs(601_000);
    await expect(
      service.exchangeDeviceCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        deviceCode: expiringDevice.device_code
      })
    ).rejects.toThrow(OAuthErrEnum.expiredToken);
    // 重放与过期设备码均不得新增登录审计。
    expect(recordLoginAudit).toHaveBeenCalledTimes(1);
  });

  it('supports RFC 6749 §6 refresh_token grant with client binding and fail-closed scope validation without consuming RT on error', async () => {
    const now = 1_700_000_000_000;
    const rotated = {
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
    const refreshSession = vi.fn(async () => ({ credentials: rotated }));

    const { service, recordLoginAudit } = createTestHarness({
      initialNow: now,
      verifyRefreshToken: async (rt) => {
        if (rt === 'rt.browser') return { oauth: undefined };
        if (rt === 'rt.other-client')
          return { oauth: { clientId: 'other-client', source: 'ide', scopes: ['account:full'] } };
        if (rt === 'rt.expired') throw new Error(SessionErrEnum.refreshExpired);
        if (rt === 'rt.revoked') throw new Error(SessionErrEnum.revoked);
        return {
          oauth: { clientId: OAUTH_CLI_CLIENT_ID, source: 'cli', scopes: [OAUTH_DEFAULT_SCOPE] }
        };
      },
      refreshSession
    });

    // 1. 不支持的 scope 必须在轮换前返回 invalid_scope，且不调用 refreshSession（保留原 RT）。
    await expect(
      service.exchangeRefreshToken({
        clientId: OAUTH_CLI_CLIENT_ID,
        refreshToken: 'rt.cli.valid',
        scope: 'dataset:read'
      })
    ).rejects.toThrow(OAuthErrEnum.invalidScope);
    await expect(
      service.exchangeRefreshToken({
        clientId: OAUTH_CLI_CLIENT_ID,
        refreshToken: 'rt.cli.valid',
        scope: `${OAUTH_DEFAULT_SCOPE} admin:root`
      })
    ).rejects.toThrow(OAuthErrEnum.invalidScope);
    expect(refreshSession).not.toHaveBeenCalled();

    // 2. 原 RT 未被消费：省略 scope 或显式传入一致 scope 均可成功轮换。
    const refreshedOmitted = OAuthTokenResponseSchema.parse(
      await service.exchangeRefreshToken({
        clientId: OAUTH_CLI_CLIENT_ID,
        refreshToken: 'rt.cli.valid'
      })
    );
    expect(refreshedOmitted.access_token).toBe(rotated.token);
    expect(refreshedOmitted.refresh_token).toBe(rotated.refreshToken);
    expect(refreshedOmitted.token_type).toBe('Bearer');
    expect(refreshedOmitted.expires_in).toBe(900);
    expect(refreshedOmitted.scope).toBe(OAUTH_DEFAULT_SCOPE);

    const refreshedExplicit = OAuthTokenResponseSchema.parse(
      await service.exchangeRefreshToken({
        clientId: OAUTH_CLI_CLIENT_ID,
        refreshToken: 'rt.cli.valid',
        scope: OAUTH_DEFAULT_SCOPE
      })
    );
    expect(refreshedExplicit.scope).toBe(OAUTH_DEFAULT_SCOPE);
    expect(refreshSession).toHaveBeenCalledTimes(2);

    // 3. 客户端注册表允许但原授权未授予的 scope 同样返回 invalid_scope 且不消费 RT。
    const scopedRefreshSpy = vi.fn(async () => ({ credentials: rotated }));
    const multiScopeService = new OAuthService({
      grantCache: createInMemoryOAuthGrantCache(),
      clientRegistry: new BuiltInOAuthClientRegistry([
        {
          clientId: 'scoped-client',
          name: 'Scoped Client',
          trustLevel: 'first_party',
          allowedGrantTypes: [OAUTH_GRANT_TYPE_REFRESH_TOKEN],
          allowedScopes: [OAUTH_DEFAULT_SCOPE, 'dataset:read'],
          defaultScopes: ['dataset:read'],
          redirectPolicy: { kind: 'loopback', allowedPaths: ['/callback'] },
          source: 'cli'
        }
      ]),
      verifyAccount: async () => ({ username: 'zhangyan', avatar: '/avatar.png' }),
      createSession: vi.fn(),
      verifyRefreshToken: async () => ({
        oauth: { clientId: 'scoped-client', source: 'cli', scopes: ['dataset:read'] }
      }),
      refreshSession: scopedRefreshSpy,
      withUserLock: async (_userId, fn) => fn({ assertValid: () => {} })
    });
    await expect(
      multiScopeService.exchangeRefreshToken({
        clientId: 'scoped-client',
        refreshToken: 'rt.scoped',
        scope: OAUTH_DEFAULT_SCOPE
      })
    ).rejects.toThrow(OAuthErrEnum.invalidScope);
    expect(scopedRefreshSpy).not.toHaveBeenCalled();

    // 4. 浏览器主会话 RT、跨客户端 RT、过期 RT 与已吊销 RT 均按 RFC 6749 §5.2 返回 invalid_grant。
    await expect(
      service.exchangeRefreshToken({
        clientId: OAUTH_CLI_CLIENT_ID,
        refreshToken: 'rt.browser'
      })
    ).rejects.toThrow(OAuthErrEnum.invalidGrant);

    await expect(
      service.exchangeRefreshToken({
        clientId: OAUTH_CLI_CLIENT_ID,
        refreshToken: 'rt.other-client'
      })
    ).rejects.toThrow(OAuthErrEnum.invalidGrant);

    await expect(
      service.exchangeRefreshToken({
        clientId: OAUTH_CLI_CLIENT_ID,
        refreshToken: 'rt.expired'
      })
    ).rejects.toThrow(OAuthErrEnum.invalidGrant);

    await expect(
      service.exchangeRefreshToken({
        clientId: OAUTH_CLI_CLIENT_ID,
        refreshToken: 'rt.revoked'
      })
    ).rejects.toThrow(OAuthErrEnum.invalidGrant);
    // 普通续期与失败刷新均不记入首次成功登录审计。
    expect(recordLoginAudit).not.toHaveBeenCalled();
  });

  it('generates strict RFC 8414 metadata preserving subpath prefix and required fields', () => {
    const { service } = createTestHarness();
    const metadata = OAuthMetadataResponseSchema.parse(
      service.getMetadata({ publicBaseUrl: 'https://cloud.fastgpt.cn/fastgpt/' })
    );
    expect(metadata).toEqual({
      issuer: 'https://cloud.fastgpt.cn/fastgpt',
      authorization_endpoint: 'https://cloud.fastgpt.cn/fastgpt/oauth/authorize',
      token_endpoint: 'https://cloud.fastgpt.cn/fastgpt/api/oauth/token',
      device_authorization_endpoint: 'https://cloud.fastgpt.cn/fastgpt/api/oauth/device/code',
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
});

const redisIntegrationUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithRealRedis = redisIntegrationUrl ? describe : describe.skip;

describeWithRealRedis('OAuthService real Redis natural device code expiry', () => {
  let redisRuntime: RedisRuntime;
  let grantCache: OAuthGrantCache;

  beforeAll(async () => {
    redisRuntime = new RedisRuntime({ redisUrl: redisIntegrationUrl! });
    grantCache = new OAuthGrantCache({
      redis: new RedisCacheAdapter({ getCommandClient: () => redisRuntime.getCommandConnection() })
    });
  });

  afterAll(async () => {
    if (!redisRuntime) return;
    await redisRuntime.close();
  });

  it('returns expired_token after natural 1s device TTL elapses while preserving deadline and single-use consumption', async () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const service = new OAuthService({
      grantCache,
      clientRegistry: new BuiltInOAuthClientRegistry(),
      verifyAccount: async () => ({ username: 'zhangyan', avatar: '/avatar.png' }),
      createSession: async ({ userId }) => {
        const now = Date.now();
        return {
          token: `at.${userId}:sess1.1.1.${'t'.repeat(43)}`,
          refreshToken: `rt.${userId}:sess1.1.1.${'r'.repeat(43)}`,
          session: {
            sessionId: `${userId}:sess1`,
            serverTime: now,
            createdAt: now,
            accessExpiresAt: now + 900_000,
            refreshExpiresAt: now + 604_800_000,
            absoluteExpiresAt: now + 2_592_000_000,
            generation: 1,
            contextVersion: 1
          }
        };
      },
      withUserLock: async (_userId, fn) => fn({ assertValid: () => {} }),
      policy: { deviceTtlSeconds: 1 }
    });

    // 1. 合法设备码先轮询一次（pending），再自然等待跨越 1s 有效期，最终必须映射为 HTTP 400 expired_token。
    const expiring = await service.createDeviceCode({
      clientId: OAUTH_CLI_CLIENT_ID,
      publicBaseUrl: 'https://cloud.fastgpt.cn'
    });
    await expect(
      service.exchangeDeviceCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        deviceCode: expiring.device_code
      })
    ).rejects.toThrow(OAuthErrEnum.authorizationPending);

    await sleep(1_200);

    await expect(
      service.approveDeviceCode({
        userCode: expiring.user_code,
        identity: { userId: 'u1', teamId: 't1', tmbId: 'm1', isRoot: false }
      })
    ).rejects.toThrow(OAuthErrEnum.expiredToken);

    let expiredError: unknown;
    try {
      await service.exchangeDeviceCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        deviceCode: expiring.device_code
      });
    } catch (error) {
      expiredError = error;
    }
    expect(expiredError).toBeInstanceOf(Error);
    expect((expiredError as Error).message).toBe(OAuthErrEnum.expiredToken);
    expect(mapOAuthProtocolError(expiredError)).toEqual({
      status: 400,
      body: { error: 'expired_token', error_description: 'OAuth device code has expired' }
    });

    // 2. 已批准且未过期的设备码单次消费后立即删除，重放返回 invalid_grant。
    const valid = await service.createDeviceCode({
      clientId: OAUTH_CLI_CLIENT_ID,
      publicBaseUrl: 'https://cloud.fastgpt.cn'
    });
    await service.approveDeviceCode({
      userCode: valid.user_code,
      identity: { userId: 'u1', teamId: 't1', tmbId: 'm1', isRoot: false }
    });
    const tokenRes = await service.exchangeDeviceCode({
      clientId: OAUTH_CLI_CLIENT_ID,
      deviceCode: valid.device_code
    });
    expect(tokenRes.access_token).toMatch(/^at\./);
    await expect(
      service.exchangeDeviceCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        deviceCode: valid.device_code
      })
    ).rejects.toThrow(OAuthErrEnum.invalidGrant);
  });
});
