import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import {
  OAUTH_API_PATH,
  OAUTH_CODE_CHALLENGE_METHOD_S256,
  OAUTH_CODE_TTL_SECONDS,
  OAUTH_DEVICE_MAX_POLL_INTERVAL_SECONDS,
  OAUTH_DEVICE_POLL_INTERVAL_SECONDS,
  OAUTH_DEVICE_SLOW_DOWN_INCREMENT_SECONDS,
  OAUTH_DEVICE_TTL_SECONDS,
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE,
  OAUTH_SUPPORTED_SCOPES,
  OAUTH_USER_CODE_ALPHABET,
  OAUTH_USER_CODE_LENGTH
} from '@fastgpt/global/support/user/oauth/constants';
import type {
  OAuthPublicClientInfo,
  OAuthSessionMetadata,
  OAuthUserSummary
} from '@fastgpt/global/support/user/oauth/type';
import {
  formatOAuthUserCode,
  isValidNormalizedOAuthUserCode,
  normalizeOAuthUserCode
} from '@fastgpt/global/support/user/oauth/utils';
import type {
  SessionCredentials,
  SessionDeviceInfo
} from '@fastgpt/global/support/user/session/type';
import type { OAuthGrantCache } from '@fastgpt/dal/redis/session/oauth/oauthGrant';
import {
  assertValidOAuthRedirectUri,
  resolveOAuthClientScopes,
  toPublicOAuthClientInfo,
  type OAuthClientDefinition,
  type OAuthClientRegistry
} from './clients';

const PKCE_CHALLENGE_REGEX = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER_REGEX = /^[A-Za-z0-9._~-]{43,128}$/;
const STATE_REGEX = /^[A-Za-z0-9._~-]{8,256}$/;

export type OAuthAccountIdentity = {
  userId: string;
  teamId: string;
  tmbId: string;
  isRoot: boolean;
};

export type VerifyOAuthAccountFn = (
  identity: OAuthAccountIdentity
) => Promise<OAuthUserSummary | null>;

export type CreateOAuthSessionFn = (params: {
  userId: string;
  teamId: string;
  tmbId: string;
  isRoot: boolean;
  ip?: string | null;
  device?: SessionDeviceInfo;
  oauth: OAuthSessionMetadata;
}) => Promise<SessionCredentials>;

export type RunWithOAuthUserLockFn = <T>(
  userId: string,
  fn: (ctx: { assertValid: () => void }) => Promise<T>
) => Promise<T>;

export type OAuthPolicy = {
  codeTtlSeconds: number;
  deviceTtlSeconds: number;
  devicePollIntervalSeconds: number;
  deviceSlowDownIncrementSeconds: number;
  deviceMaxPollIntervalSeconds: number;
};

export type OAuthGrantStore = Pick<
  OAuthGrantCache,
  | 'createAuthCode'
  | 'consumeAuthCode'
  | 'createDeviceGrant'
  | 'getDeviceGrantByUserCode'
  | 'approveDeviceGrantByUserCode'
  | 'pollDeviceGrant'
>;

export type OAuthServiceDeps = {
  grantCache: OAuthGrantStore;
  clientRegistry: OAuthClientRegistry;
  verifyAccount: VerifyOAuthAccountFn;
  createSession: CreateOAuthSessionFn;
  withUserLock: RunWithOAuthUserLockFn;
  now?: () => number;
  policy?: Partial<OAuthPolicy>;
};

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');

const pkceS256Challenge = (verifier: string): string =>
  createHash('sha256').update(verifier).digest('base64url');

const timingSafeStringEqual = (left: string, right: string): boolean => {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  if (leftBuf.length !== rightBuf.length) return false;
  return timingSafeEqual(leftBuf, rightBuf);
};

const generateUserCode = (): string => {
  let raw = '';
  for (let i = 0; i < OAUTH_USER_CODE_LENGTH; i++) {
    raw += OAUTH_USER_CODE_ALPHABET[randomInt(0, OAUTH_USER_CODE_ALPHABET.length)];
  }
  return formatOAuthUserCode(raw);
};

const trimTrailingSlashes = (value: string): string => value.replace(/\/+$/, '');

/**
 * FastGPT OAuth 2.0 领域服务（与 HTTP Envelope 解耦）：
 * - 统一支撑 RFC 8252 Loopback + PKCE (S256) 与 RFC 8628 Device Code 双授权流
 * - 通过 OAuthClientRegistry 端口预留未来生态（IDE / Desktop / MCP / 第三方应用）接入
 * - 最终签发独立设备双令牌 Session，与浏览器会话隔离，不造第二套令牌引擎
 */
export class OAuthService {
  private readonly grantCache: OAuthGrantStore;
  private readonly clientRegistry: OAuthClientRegistry;
  private readonly verifyAccount: VerifyOAuthAccountFn;
  private readonly createSession: CreateOAuthSessionFn;
  private readonly withUserLock: RunWithOAuthUserLockFn;
  private readonly now: () => number;
  private readonly policy: OAuthPolicy;

  constructor(deps: OAuthServiceDeps) {
    this.grantCache = deps.grantCache;
    this.clientRegistry = deps.clientRegistry;
    this.verifyAccount = deps.verifyAccount;
    this.createSession = deps.createSession;
    this.withUserLock = deps.withUserLock;
    this.now = deps.now ?? Date.now;
    this.policy = {
      codeTtlSeconds: deps.policy?.codeTtlSeconds ?? OAUTH_CODE_TTL_SECONDS,
      deviceTtlSeconds: deps.policy?.deviceTtlSeconds ?? OAUTH_DEVICE_TTL_SECONDS,
      devicePollIntervalSeconds:
        deps.policy?.devicePollIntervalSeconds ?? OAUTH_DEVICE_POLL_INTERVAL_SECONDS,
      deviceSlowDownIncrementSeconds:
        deps.policy?.deviceSlowDownIncrementSeconds ?? OAUTH_DEVICE_SLOW_DOWN_INCREMENT_SECONDS,
      deviceMaxPollIntervalSeconds:
        deps.policy?.deviceMaxPollIntervalSeconds ?? OAUTH_DEVICE_MAX_POLL_INTERVAL_SECONDS
    };
  }

  private async resolveClient(
    clientId: string,
    requiredGrantType?:
      | typeof OAUTH_GRANT_TYPE_AUTHORIZATION_CODE
      | typeof OAUTH_GRANT_TYPE_DEVICE_CODE
  ): Promise<OAuthClientDefinition> {
    const client = await this.clientRegistry.findById(clientId);
    if (!client) {
      throw new Error(OAuthErrEnum.invalidClient);
    }
    if (requiredGrantType && !client.allowedGrantTypes.includes(requiredGrantType)) {
      throw new Error(OAuthErrEnum.unsupportedGrantType);
    }
    return client;
  }

  /** 返回 RFC 8414 兼容的服务端能力元数据，自动适配子路径部署。 */
  getMetadata({ publicBaseUrl }: { publicBaseUrl: string }) {
    const base = trimTrailingSlashes(publicBaseUrl);
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      device_verification_uri: `${base}/oauth/device`,
      device_authorization_endpoint: `${base}/api${OAUTH_API_PATH}/device/code`,
      token_endpoint: `${base}/api${OAUTH_API_PATH}/token`,
      grant_types_supported: [OAUTH_GRANT_TYPE_AUTHORIZATION_CODE, OAUTH_GRANT_TYPE_DEVICE_CODE],
      code_challenge_methods_supported: [OAUTH_CODE_CHALLENGE_METHOD_S256],
      scopes_supported: [...OAUTH_SUPPORTED_SCOPES]
    };
  }

  /** 校验 Loopback PKCE 授权参数并返回确认页上下文，绝不在此步骤签发授权码。 */
  async getAuthorizeContext({
    clientId,
    redirectUri,
    state,
    codeChallenge,
    codeChallengeMethod,
    scope,
    identity
  }: {
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
    codeChallengeMethod: typeof OAUTH_CODE_CHALLENGE_METHOD_S256;
    scope?: string;
    identity: OAuthAccountIdentity;
  }): Promise<{
    client: OAuthPublicClientInfo;
    user: OAuthUserSummary;
    scopes: string[];
  }> {
    if (
      !STATE_REGEX.test(state) ||
      codeChallengeMethod !== OAUTH_CODE_CHALLENGE_METHOD_S256 ||
      !PKCE_CHALLENGE_REGEX.test(codeChallenge)
    ) {
      throw new Error(OAuthErrEnum.invalidRequest);
    }
    const client = await this.resolveClient(clientId, OAUTH_GRANT_TYPE_AUTHORIZATION_CODE);
    assertValidOAuthRedirectUri(client, redirectUri);
    const scopes = resolveOAuthClientScopes(client, scope);

    const user = await this.verifyAccount(identity);
    if (!user) {
      throw new Error(OAuthErrEnum.accessDenied);
    }

    return {
      client: toPublicOAuthClientInfo(client),
      user,
      scopes
    };
  }

  /** 用户在浏览器显式点击「同意授权」后签发 60 秒一次性授权码。 */
  async approveAuthorization({
    clientId,
    redirectUri,
    state,
    codeChallenge,
    codeChallengeMethod,
    scope,
    identity
  }: {
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
    codeChallengeMethod: typeof OAUTH_CODE_CHALLENGE_METHOD_S256;
    scope?: string;
    identity: OAuthAccountIdentity;
  }): Promise<{ redirectTo: string }> {
    if (
      !STATE_REGEX.test(state) ||
      codeChallengeMethod !== OAUTH_CODE_CHALLENGE_METHOD_S256 ||
      !PKCE_CHALLENGE_REGEX.test(codeChallenge)
    ) {
      throw new Error(OAuthErrEnum.invalidRequest);
    }
    const client = await this.resolveClient(clientId, OAUTH_GRANT_TYPE_AUTHORIZATION_CODE);
    assertValidOAuthRedirectUri(client, redirectUri);
    const scopes = resolveOAuthClientScopes(client, scope);

    const code = await this.withUserLock(identity.userId, async ({ assertValid }) => {
      const user = await this.verifyAccount(identity);
      if (!user) {
        throw new Error(OAuthErrEnum.accessDenied);
      }
      assertValid();

      const now = this.now();
      const ttlMs = this.policy.codeTtlSeconds * 1000;
      const rawCode = `fgac_${randomBytes(32).toString('base64url')}`;
      const created = await this.grantCache.createAuthCode({
        codeHash: sha256Hex(rawCode),
        ttlMs,
        data: {
          clientId: client.clientId,
          source: client.source,
          scopes,
          userId: identity.userId,
          teamId: identity.teamId,
          tmbId: identity.tmbId,
          isRoot: identity.isRoot,
          redirectUri,
          codeChallenge,
          codeChallengeMethod,
          createdAt: now,
          expiresAt: now + ttlMs
        }
      });
      if (!created) {
        throw new Error('OAuth authorization code collision');
      }
      return rawCode;
    });

    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    target.searchParams.set('state', state);
    return { redirectTo: target.toString() };
  }

  /** 发起 RFC 8628 Device Code 授权，返回 device_code 与 8 位防歧义 user_code。 */
  async createDeviceCode({
    clientId,
    scope,
    source,
    clientIp,
    publicBaseUrl
  }: {
    clientId: string;
    scope?: string;
    source?: string;
    clientIp?: string | null;
    publicBaseUrl: string;
  }) {
    const client = await this.resolveClient(clientId, OAUTH_GRANT_TYPE_DEVICE_CODE);
    const scopes = resolveOAuthClientScopes(client, scope);
    const effectiveSource = source?.trim() || client.source;
    const ttlMs = this.policy.deviceTtlSeconds * 1000;
    const verificationUri = `${trimTrailingSlashes(publicBaseUrl)}/oauth/device`;

    for (let attempt = 0; attempt < 3; attempt++) {
      const now = this.now();
      const deviceCode = `fgdc_${randomBytes(32).toString('base64url')}`;
      const userCode = generateUserCode();
      const normalizedUserCode = normalizeOAuthUserCode(userCode);
      const userCodeHash = sha256Hex(normalizedUserCode);

      const created = await this.grantCache.createDeviceGrant({
        deviceCodeHash: sha256Hex(deviceCode),
        userCodeHash,
        ttlMs,
        data: {
          status: 'pending',
          clientId: client.clientId,
          source: effectiveSource,
          scopes,
          userCodeHash,
          interval: this.policy.devicePollIntervalSeconds,
          lastPolledAt: 0,
          createdAt: now,
          expiresAt: now + ttlMs,
          clientIp: clientIp ?? null
        }
      });

      if (created) {
        const completeUrl = new URL(verificationUri);
        completeUrl.searchParams.set('user_code', userCode);
        return {
          device_code: deviceCode,
          user_code: userCode,
          verification_uri: verificationUri,
          verification_uri_complete: completeUrl.toString(),
          expires_in: this.policy.deviceTtlSeconds,
          interval: this.policy.devicePollIntervalSeconds
        };
      }
    }

    throw new Error('Failed to allocate unique OAuth device code');
  }

  /** 浏览器按 8 位 user_code 查询待确认的设备授权上下文（绝不暴露 device_code）。 */
  async getDeviceContext({
    userCode,
    identity
  }: {
    userCode: string;
    identity: OAuthAccountIdentity;
  }): Promise<{
    user_code: string;
    client: OAuthPublicClientInfo;
    user: OAuthUserSummary;
    scopes: string[];
    expiresIn: number;
  }> {
    const normalized = normalizeOAuthUserCode(userCode);
    if (!isValidNormalizedOAuthUserCode(normalized)) {
      throw new Error(OAuthErrEnum.invalidGrant);
    }

    const user = await this.verifyAccount(identity);
    if (!user) {
      throw new Error(OAuthErrEnum.accessDenied);
    }

    const found = await this.grantCache.getDeviceGrantByUserCode(sha256Hex(normalized));
    if (!found || found.data.status !== 'pending') {
      throw new Error(OAuthErrEnum.invalidGrant);
    }

    const remainingMs = found.data.expiresAt - this.now();
    if (remainingMs <= 0) {
      throw new Error(OAuthErrEnum.expiredToken);
    }

    const client = await this.resolveClient(found.data.clientId, OAUTH_GRANT_TYPE_DEVICE_CODE);
    return {
      user_code: formatOAuthUserCode(normalized),
      client: toPublicOAuthClientInfo(client),
      user,
      scopes: found.data.scopes,
      expiresIn: Math.max(0, Math.ceil(remainingMs / 1000))
    };
  }

  /** 浏览器用户核对 8 位码后显式同意设备登录授权。 */
  async approveDeviceCode({
    userCode,
    identity
  }: {
    userCode: string;
    identity: OAuthAccountIdentity;
  }): Promise<void> {
    const normalized = normalizeOAuthUserCode(userCode);
    if (!isValidNormalizedOAuthUserCode(normalized)) {
      throw new Error(OAuthErrEnum.invalidGrant);
    }

    const result = await this.withUserLock(identity.userId, async ({ assertValid }) => {
      const user = await this.verifyAccount(identity);
      if (!user) {
        throw new Error(OAuthErrEnum.accessDenied);
      }
      assertValid();

      return this.grantCache.approveDeviceGrantByUserCode({
        userCodeHash: sha256Hex(normalized),
        now: this.now(),
        approval: identity
      });
    });

    if (result.status === 'expired') {
      throw new Error(OAuthErrEnum.expiredToken);
    }
    if (result.status !== 'approved') {
      throw new Error(OAuthErrEnum.invalidGrant);
    }
  }

  /** 在用户锁内复核账号与团队有效性，然后签发独立设备的双令牌 Session。 */
  private async issueSessionForGrant({
    identity,
    clientId,
    source,
    scopes,
    ip,
    device
  }: {
    identity: OAuthAccountIdentity;
    clientId: string;
    source: string;
    scopes: string[];
    ip?: string | null;
    device?: SessionDeviceInfo;
  }) {
    const credentials = await this.withUserLock(identity.userId, async ({ assertValid }) => {
      const user = await this.verifyAccount(identity);
      if (!user) {
        throw new Error(OAuthErrEnum.accessDenied);
      }
      assertValid();

      return this.createSession({
        userId: identity.userId,
        teamId: identity.teamId,
        tmbId: identity.tmbId,
        isRoot: identity.isRoot,
        ip,
        device,
        oauth: {
          clientId,
          source,
          scopes
        }
      });
    });

    return {
      ...credentials,
      scope: scopes.join(' '),
      clientId
    };
  }

  /** 使用一次性 authorization_code + PKCE code_verifier 换取独立设备双令牌 Session。 */
  async exchangeAuthorizationCode({
    clientId,
    code,
    redirectUri,
    codeVerifier,
    source,
    ip,
    device
  }: {
    clientId: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
    source?: string;
    ip?: string | null;
    device?: SessionDeviceInfo;
  }) {
    if (!PKCE_VERIFIER_REGEX.test(codeVerifier)) {
      throw new Error(OAuthErrEnum.invalidGrant);
    }
    const client = await this.resolveClient(clientId, OAUTH_GRANT_TYPE_AUTHORIZATION_CODE);
    assertValidOAuthRedirectUri(client, redirectUri);

    const consumed = await this.grantCache.consumeAuthCode({
      codeHash: sha256Hex(code),
      now: this.now()
    });
    if (consumed.status === 'expired') {
      throw new Error(OAuthErrEnum.expiredToken);
    }
    if (consumed.status !== 'consumed' || !consumed.data) {
      throw new Error(OAuthErrEnum.invalidGrant);
    }

    const grant = consumed.data;
    // 严格比对 clientId、redirectUri 精确字面一致以及 PKCE S256 恒时摘要。
    if (grant.clientId !== client.clientId || grant.redirectUri !== redirectUri) {
      throw new Error(OAuthErrEnum.invalidGrant);
    }
    const computedChallenge = pkceS256Challenge(codeVerifier);
    if (!timingSafeStringEqual(computedChallenge, grant.codeChallenge)) {
      throw new Error(OAuthErrEnum.invalidGrant);
    }

    return this.issueSessionForGrant({
      identity: {
        userId: grant.userId,
        teamId: grant.teamId,
        tmbId: grant.tmbId,
        isRoot: grant.isRoot
      },
      clientId: client.clientId,
      source: source?.trim() || grant.source || client.source,
      scopes: grant.scopes,
      ip,
      device
    });
  }

  /** 使用 RFC 8628 device_code 轮询并在已批准时单次换取独立设备双令牌 Session。 */
  async exchangeDeviceCode({
    clientId,
    deviceCode,
    source,
    ip,
    device
  }: {
    clientId: string;
    deviceCode: string;
    source?: string;
    ip?: string | null;
    device?: SessionDeviceInfo;
  }) {
    const client = await this.resolveClient(clientId, OAUTH_GRANT_TYPE_DEVICE_CODE);
    const poll = await this.grantCache.pollDeviceGrant({
      deviceCodeHash: sha256Hex(deviceCode),
      clientId: client.clientId,
      now: this.now(),
      slowDownIncrementSeconds: this.policy.deviceSlowDownIncrementSeconds,
      maxIntervalSeconds: this.policy.deviceMaxPollIntervalSeconds
    });

    if (poll.status === 'pending') {
      throw new Error(OAuthErrEnum.authorizationPending);
    }
    if (poll.status === 'slow_down') {
      throw new Error(OAuthErrEnum.slowDown);
    }
    if (poll.status === 'expired') {
      throw new Error(OAuthErrEnum.expiredToken);
    }
    if (
      poll.status !== 'approved' ||
      !poll.data ||
      !poll.data.userId ||
      !poll.data.teamId ||
      !poll.data.tmbId ||
      typeof poll.data.isRoot !== 'boolean'
    ) {
      throw new Error(OAuthErrEnum.invalidGrant);
    }

    return this.issueSessionForGrant({
      identity: {
        userId: poll.data.userId,
        teamId: poll.data.teamId,
        tmbId: poll.data.tmbId,
        isRoot: poll.data.isRoot
      },
      clientId: client.clientId,
      source: source?.trim() || poll.data.source || client.source,
      scopes: poll.data.scopes,
      ip,
      device
    });
  }
}
