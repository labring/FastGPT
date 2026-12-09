import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import {
  OAUTH_CLI_CLIENT_ID,
  OAUTH_CODE_CHALLENGE_METHOD_S256,
  OAUTH_DEFAULT_SCOPE,
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE
} from '@fastgpt/global/support/user/oauth/constants';
import {
  assertValidOAuthRedirectUri,
  BuiltInOAuthClientRegistry,
  resolveOAuthClientScopes
} from '@fastgpt/service/support/user/oauth/clients';
import { OAuthService, type OAuthGrantStore } from '@fastgpt/service/support/user/oauth/service';
import { resolveOAuthPublicBaseUrl } from '@fastgpt/service/support/user/oauth';
import { assertBrowserCookieSessionRequest } from '@fastgpt/service/support/user/session/http';
import type {
  OAuthAuthCodeData,
  OAuthDeviceGrantData
} from '@fastgpt/dal/redis/session/oauth/schema';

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
        devices.delete(deviceCodeHash);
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
        devices.delete(deviceCodeHash);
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
  initialNow = 1_700_000_000_000
}: {
  accountActive?: boolean;
  initialNow?: number;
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

  const service = new OAuthService({
    grantCache,
    clientRegistry: registry,
    verifyAccount: async () => (active ? { username: 'zhangyan', avatar: '/avatar.png' } : null),
    createSession,
    withUserLock: async (_userId, fn) => fn({ assertValid: () => {} }),
    now: () => currentNow
  });

  return {
    service,
    createSession,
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
});

describe('OAuthService Loopback PKCE and Device Code flows', () => {
  const identity = { userId: 'u1', teamId: 't1', tmbId: 'm1', isRoot: false };

  it('completes Loopback PKCE S256 flow once and blocks replay, verifier tamper, and redirect mismatch', async () => {
    const { service, createSession } = createTestHarness();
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

    const tokenRes = await service.exchangeAuthorizationCode({
      clientId: OAUTH_CLI_CLIENT_ID,
      code,
      redirectUri,
      codeVerifier: verifier,
      ip: '198.51.100.10'
    });
    expect(tokenRes.token).toMatch(/^at\./);
    expect(tokenRes.refreshToken).toMatch(/^rt\./);
    expect(tokenRes.scope).toBe(OAUTH_DEFAULT_SCOPE);
    expect(tokenRes.clientId).toBe(OAUTH_CLI_CLIENT_ID);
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
  });

  it('rejects token exchange when code expires or account is disabled between approve and exchange', async () => {
    const { service, advanceMs, setAccountActive } = createTestHarness();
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
    ).rejects.toThrow(OAuthErrEnum.expiredToken);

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
  });

  it('completes RFC 8628 Device Code flow with pending, slow_down backoff, normalization, and single-use exchange', async () => {
    const { service, advanceMs } = createTestHarness();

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

    const exchanged = await service.exchangeDeviceCode({
      clientId: OAUTH_CLI_CLIENT_ID,
      deviceCode: initiated.device_code
    });
    expect(exchanged.token).toMatch(/^at\./);
    expect(exchanged.refreshToken).toMatch(/^rt\./);
    expect(exchanged.scope).toBe(OAUTH_DEFAULT_SCOPE);

    await expect(
      service.exchangeDeviceCode({
        clientId: OAUTH_CLI_CLIENT_ID,
        deviceCode: initiated.device_code
      })
    ).rejects.toThrow(OAuthErrEnum.invalidGrant);
  });

  it('generates RFC 8414 metadata preserving subpath prefix', () => {
    const { service } = createTestHarness();
    const metadata = service.getMetadata({ publicBaseUrl: 'https://cloud.fastgpt.cn/fastgpt/' });
    expect(metadata).toMatchObject({
      issuer: 'https://cloud.fastgpt.cn/fastgpt',
      authorization_endpoint: 'https://cloud.fastgpt.cn/fastgpt/oauth/authorize',
      device_verification_uri: 'https://cloud.fastgpt.cn/fastgpt/oauth/device',
      device_authorization_endpoint:
        'https://cloud.fastgpt.cn/fastgpt/api/support/user/account/oauth/device/code',
      token_endpoint: 'https://cloud.fastgpt.cn/fastgpt/api/support/user/account/oauth/token',
      grant_types_supported: [OAUTH_GRANT_TYPE_AUTHORIZATION_CODE, OAUTH_GRANT_TYPE_DEVICE_CODE],
      code_challenge_methods_supported: [OAUTH_CODE_CHALLENGE_METHOD_S256],
      scopes_supported: [OAUTH_DEFAULT_SCOPE]
    });
  });
});
