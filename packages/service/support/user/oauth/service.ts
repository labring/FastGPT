import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import {
  OAUTH_CODE_CHALLENGE_METHOD_S256,
  OAUTH_CODE_TTL_SECONDS,
  OAUTH_DEVICE_MAX_POLL_INTERVAL_SECONDS,
  OAUTH_DEVICE_POLL_INTERVAL_SECONDS,
  OAUTH_DEVICE_SLOW_DOWN_INCREMENT_SECONDS,
  OAUTH_DEVICE_TTL_SECONDS,
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE,
  OAUTH_GRANT_TYPE_REFRESH_TOKEN,
  OAUTH_PROTOCOL_API_PATH,
  OAUTH_RESPONSE_TYPE_CODE,
  OAUTH_SUPPORTED_SCOPES,
  OAUTH_TOKEN_ENDPOINT_AUTH_METHOD_NONE,
  OAUTH_USER_CODE_ALPHABET,
  OAUTH_USER_CODE_LENGTH
} from '@fastgpt/global/support/user/oauth/constants';
import {
  OAuthCodeChallengeSchema,
  OAuthCodeVerifierSchema,
  OAuthStateSchema,
  type OAuthGrantType,
  type OAuthPublicClientInfo,
  type OAuthSessionMetadata,
  type OAuthUserSummary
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

type OAuthAccountIdentity = {
  userId: string;
  teamId: string;
  tmbId: string;
  isRoot: boolean;
  /** 浏览器批准时取原会话的凭证时间，兑换时取授权时间。 */
  credentialTime?: number;
};

export type VerifyOAuthAccountFn = (
  identity: OAuthAccountIdentity
) => Promise<OAuthUserSummary | null>;

type CreateOAuthSessionFn = (params: {
  userId: string;
  teamId: string;
  tmbId: string;
  isRoot: boolean;
  ip?: string | null;
  device?: SessionDeviceInfo;
  oauth: OAuthSessionMetadata;
}) => Promise<SessionCredentials>;

type RunWithOAuthUserLockFn = <T>(
  userId: string,
  fn: (ctx: { assertValid: () => void }) => Promise<T>
) => Promise<T>;

type VerifyOAuthRefreshTokenFn = (refreshToken: string) => Promise<{
  oauth?: OAuthSessionMetadata;
}>;

type RefreshOAuthSessionFn = (params: { refreshToken: string }) => Promise<{
  credentials?: SessionCredentials;
}>;

type RecordOAuthLoginAuditFn = (params: {
  teamId: string;
  tmbId: string;
  ip?: string | null;
}) => void | Promise<void>;

type OAuthPolicy = {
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

type OAuthServiceDeps = {
  grantCache: OAuthGrantStore;
  clientRegistry: OAuthClientRegistry;
  verifyAccount: VerifyOAuthAccountFn;
  createSession: CreateOAuthSessionFn;
  verifyRefreshToken?: VerifyOAuthRefreshTokenFn;
  refreshSession?: RefreshOAuthSessionFn;
  recordLoginAudit?: RecordOAuthLoginAuditFn;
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

/** 将双令牌 Session 转换为标准 RFC 6749 §5.1 平铺令牌响应（附带可选 session 生命周期扩展）。 */
const toOAuthTokenResponse = ({
  credentials,
  scopes
}: {
  credentials: SessionCredentials;
  scopes: readonly string[];
}) => ({
  access_token: credentials.token,
  token_type: 'Bearer' as const,
  expires_in: Math.max(
    0,
    Math.floor((credentials.session.accessExpiresAt - credentials.session.serverTime) / 1000)
  ),
  refresh_token: credentials.refreshToken,
  scope: scopes.join(' '),
  session: credentials.session
});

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
  private readonly verifyRefreshToken?: VerifyOAuthRefreshTokenFn;
  private readonly refreshSession?: RefreshOAuthSessionFn;
  private readonly recordLoginAudit?: RecordOAuthLoginAuditFn;
  private readonly withUserLock: RunWithOAuthUserLockFn;
  private readonly now: () => number;
  private readonly policy: OAuthPolicy;

  constructor(deps: OAuthServiceDeps) {
    this.grantCache = deps.grantCache;
    this.clientRegistry = deps.clientRegistry;
    this.verifyAccount = deps.verifyAccount;
    this.createSession = deps.createSession;
    this.verifyRefreshToken = deps.verifyRefreshToken;
    this.refreshSession = deps.refreshSession;
    this.recordLoginAudit = deps.recordLoginAudit;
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
    requiredGrantType?: OAuthGrantType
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

  private async validateAuthorizeRequest({
    clientId,
    redirectUri,
    state,
    codeChallenge,
    codeChallengeMethod,
    scope
  }: {
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
    codeChallengeMethod: typeof OAUTH_CODE_CHALLENGE_METHOD_S256;
    scope?: string;
  }) {
    if (
      !OAuthStateSchema.safeParse(state).success ||
      codeChallengeMethod !== OAUTH_CODE_CHALLENGE_METHOD_S256 ||
      !OAuthCodeChallengeSchema.safeParse(codeChallenge).success
    ) {
      throw new Error(OAuthErrEnum.invalidRequest);
    }
    const client = await this.resolveClient(clientId, OAUTH_GRANT_TYPE_AUTHORIZATION_CODE);
    assertValidOAuthRedirectUri(client, redirectUri);
    const scopes = resolveOAuthClientScopes(client, scope);
    return { client, scopes };
  }

  /** 返回严格对齐 RFC 8414 的授权服务器发现元数据，自动适配子路径部署。 */
  getMetadata({ publicBaseUrl }: { publicBaseUrl: string }) {
    const base = trimTrailingSlashes(publicBaseUrl);
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/api${OAUTH_PROTOCOL_API_PATH}/token`,
      device_authorization_endpoint: `${base}/api${OAUTH_PROTOCOL_API_PATH}/device/code`,
      response_types_supported: [OAUTH_RESPONSE_TYPE_CODE],
      grant_types_supported: [
        OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
        OAUTH_GRANT_TYPE_DEVICE_CODE,
        OAUTH_GRANT_TYPE_REFRESH_TOKEN
      ],
      token_endpoint_auth_methods_supported: [OAUTH_TOKEN_ENDPOINT_AUTH_METHOD_NONE],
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
    const { client, scopes } = await this.validateAuthorizeRequest({
      clientId,
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod,
      scope
    });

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
    const { client, scopes } = await this.validateAuthorizeRequest({
      clientId,
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod,
      scope
    });

    const code = await this.withUserLock(identity.userId, async ({ assertValid }) => {
      const user = await this.verifyAccount(identity);
      if (!user) {
        throw new Error(OAuthErrEnum.accessDenied);
      }
      assertValid();

      const now = this.now();
      const ttlSeconds = this.policy.codeTtlSeconds;
      const rawCode = `fgac_${randomBytes(32).toString('base64url')}`;
      const created = await this.grantCache.createAuthCode({
        codeHash: sha256Hex(rawCode),
        ttlSeconds,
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
          expiresAt: now + ttlSeconds * 1000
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
    publicBaseUrl
  }: {
    clientId: string;
    scope?: string;
    publicBaseUrl: string;
  }) {
    const client = await this.resolveClient(clientId, OAUTH_GRANT_TYPE_DEVICE_CODE);
    const scopes = resolveOAuthClientScopes(client, scope);
    const ttlSeconds = this.policy.deviceTtlSeconds;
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
        ttlSeconds,
        data: {
          status: 'pending',
          clientId: client.clientId,
          source: client.source,
          scopes,
          userCodeHash,
          interval: this.policy.devicePollIntervalSeconds,
          lastPolledAt: 0,
          createdAt: now,
          expiresAt: now + ttlSeconds * 1000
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

    // 仅在独立 OAuth 会话首次签发成功后写入团队登录审计，复用密码登录的 IP 元数据约定且绝不记录授权码或令牌。
    if (this.recordLoginAudit) {
      void Promise.resolve(
        this.recordLoginAudit({
          teamId: identity.teamId,
          tmbId: identity.tmbId,
          ip
        })
      ).catch(() => {});
    }

    return toOAuthTokenResponse({ credentials, scopes });
  }

  /** 使用一次性 authorization_code + PKCE code_verifier 换取独立设备双令牌 Session。 */
  async exchangeAuthorizationCode({
    clientId,
    code,
    redirectUri,
    codeVerifier,
    ip,
    device
  }: {
    clientId: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
    ip?: string | null;
    device?: SessionDeviceInfo;
  }) {
    if (!OAuthCodeVerifierSchema.safeParse(codeVerifier).success) {
      throw new Error(OAuthErrEnum.invalidGrant);
    }
    const client = await this.resolveClient(clientId, OAUTH_GRANT_TYPE_AUTHORIZATION_CODE);
    assertValidOAuthRedirectUri(client, redirectUri);

    const consumed = await this.grantCache.consumeAuthCode({
      codeHash: sha256Hex(code),
      now: this.now()
    });
    // RFC 6749 §5.2：授权码不存在、已使用或已过期统一返回 invalid_grant（expired_token 仅用于 RFC 8628 设备码）。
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
        isRoot: grant.isRoot,
        credentialTime: grant.createdAt
      },
      clientId: client.clientId,
      source: client.source,
      scopes: grant.scopes,
      ip,
      device
    });
  }

  /** 使用 RFC 8628 device_code 轮询并在已批准时单次换取独立设备双令牌 Session。 */
  async exchangeDeviceCode({
    clientId,
    deviceCode,
    ip,
    device
  }: {
    clientId: string;
    deviceCode: string;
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
        isRoot: poll.data.isRoot,
        credentialTime: poll.data.approvedAt ?? poll.data.createdAt
      },
      clientId: client.clientId,
      source: client.source,
      scopes: poll.data.scopes,
      ip,
      device
    });
  }

  /**
   * RFC 6749 §6 refresh_token 刷新：
   * 强校验该 RT 归属于 OAuth 派生会话且与入参 clientId 一致，禁止刷新浏览器主会话或跨客户端刷新；
   * 若显式传入 scope，须在轮换前同时满足客户端允许范围与原授权范围，失败返回 invalid_scope 并保留原 RT。
   */
  async exchangeRefreshToken({
    clientId,
    refreshToken,
    scope
  }: {
    clientId: string;
    refreshToken: string;
    scope?: string;
  }) {
    const client = await this.resolveClient(clientId, OAUTH_GRANT_TYPE_REFRESH_TOKEN);
    if (!this.verifyRefreshToken || !this.refreshSession) {
      throw new Error(OAuthErrEnum.unsupportedGrantType);
    }

    const mapSessionRefreshError = (error: unknown): never => {
      if (error instanceof Error) {
        // RFC 6749 §5.2：刷新令牌过期、失效、重放或吊销统一映射为 invalid_grant（expired_token 仅用于 RFC 8628 设备码）。
        if (
          error.message === SessionErrEnum.refreshExpired ||
          error.message === SessionErrEnum.refreshInvalid ||
          error.message === SessionErrEnum.refreshReused ||
          error.message === SessionErrEnum.revoked ||
          error.message === SessionErrEnum.contextChanged
        ) {
          throw new Error(OAuthErrEnum.invalidGrant);
        }
      }
      throw error;
    };

    let verified: { oauth?: OAuthSessionMetadata };
    try {
      verified = await this.verifyRefreshToken(refreshToken);
    } catch (error) {
      mapSessionRefreshError(error);
    }

    // RFC 6749 §10.4：Refresh Token 必须绑定颁发给它的客户端，同时隔离非 OAuth 浏览器主会话。
    if (!verified!.oauth || verified!.oauth.clientId !== client.clientId) {
      throw new Error(OAuthErrEnum.invalidGrant);
    }

    // RFC 6749 §6：先校验 scope 合法性再轮换会话，确保 scope 不满足时保留原 RT 不被消费。
    const grantedScopes =
      verified!.oauth.scopes && verified!.oauth.scopes.length > 0
        ? verified!.oauth.scopes
        : client.defaultScopes;
    const requestedScopes =
      scope && scope.trim()
        ? resolveOAuthClientScopes(client, scope)
        : resolveOAuthClientScopes(client, grantedScopes.join(' '));
    const grantedScopeSet = new Set(grantedScopes);
    if (requestedScopes.some((item) => !grantedScopeSet.has(item))) {
      throw new Error(OAuthErrEnum.invalidScope);
    }

    let refreshed: { credentials?: SessionCredentials };
    try {
      refreshed = await this.refreshSession({ refreshToken });
    } catch (error) {
      mapSessionRefreshError(error);
    }

    if (!refreshed!.credentials) {
      throw new Error(OAuthErrEnum.invalidGrant);
    }

    return toOAuthTokenResponse({
      credentials: refreshed!.credentials,
      scopes: requestedScopes
    });
  }
}
