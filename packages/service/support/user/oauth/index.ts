import { ZodError } from 'zod';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import {
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE,
  OAUTH_GRANT_TYPE_REFRESH_TOKEN
} from '@fastgpt/global/support/user/oauth/constants';
import { OAuthGrantCache } from '@fastgpt/dal/redis/session/oauth/oauthGrant';
import type { NodeHttpRequest, NodeHttpResponse } from '../../../types/http';
import { serviceEnv } from '../../../env';
import { getLogger, LogCategories } from '../../../common/logger';
import { checkIPRateLimit } from '../../../common/rateLimit/interface/ip';
import { isRequestFromTrustedProxy } from '../../../common/security/clientIp';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { getZodParseErrorInputSource } from '../../../common/zod/requestParseError';
import { authCert } from '../../permission/auth/common';
import { assertUserCanLogin } from '../account/cancellation/guard';
import { addAuditLog } from '../audit/util';
import { withUserLock } from '../lock';
import { createUserSession, getSessionCredentialTime, userSessionTokenService } from '../session';
import { assertBrowserCookieSessionRequest, readRequestSessionCredentials } from '../session/http';
import { findActiveSessionAccount, refreshUserSession } from '../session/service';
import { BuiltInOAuthClientRegistry } from './clients';
import { OAuthService, type VerifyOAuthAccountFn } from './service';

const oauthGrantCache = new OAuthGrantCache();
const builtInOAuthClientRegistry = new BuiltInOAuthClientRegistry();

/** 复核当前账号、活跃团队成员及注销状态；仅业务注销态返回 null，系统基础设施故障原样上抛。 */
const verifyOAuthAccount: VerifyOAuthAccountFn = async (identity) => {
  const account = await findActiveSessionAccount(identity);
  if (!account) return null;

  if (!identity.isRoot) {
    try {
      await assertUserCanLogin(identity.userId);
    } catch (error) {
      if (error instanceof Error && error.message === UserErrEnum.accountCancellationPending) {
        return null;
      }
      throw error;
    }
  }

  return account;
};

export const oauthService = new OAuthService({
  grantCache: oauthGrantCache,
  clientRegistry: builtInOAuthClientRegistry,
  verifyAccount: verifyOAuthAccount,
  createSession: createUserSession,
  verifyRefreshToken: (refreshToken) => userSessionTokenService.verifyRefresh(refreshToken),
  refreshSession: ({ refreshToken }) => refreshUserSession({ refreshToken }),
  recordLoginAudit: ({ teamId, tmbId, ip }) =>
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.LOGIN,
      ...(ip ? { params: { ip } } : {})
    }),
  withUserLock
});

const readFirstHeaderValue = (req: NodeHttpRequest, name: string): string | undefined => {
  const value = req.headers?.[name];
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const first = raw.split(',')[0]?.trim();
  return first || undefined;
};

const normalizeSubRoute = (raw?: string): string => {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed === '/') return '';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, '');
};

const SAFE_HOST_HEADER_REGEX = /^[^/\s\\?#@]+$/;

const parseSafeBaseUrl = ({
  proto,
  host,
  subRoute
}: {
  proto: 'http' | 'https';
  host: string;
  subRoute: string;
}): string | undefined => {
  if (!SAFE_HOST_HEADER_REGEX.test(host)) return undefined;
  try {
    const parsed = new URL(`${proto}://${host}${subRoute}`);
    const expectedPath = subRoute || '/';
    if (
      parsed.host.toLowerCase() !== host.toLowerCase() ||
      parsed.pathname !== expectedPath ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }
    return `${parsed.origin}${subRoute}`;
  } catch {
    return undefined;
  }
};

/**
 * 解析面向外部浏览器/CLI 的 FastGPT 公开根地址（含子路径 NEXT_PUBLIC_BASE_URL）。
 * 优先采用系统配置的 site.publicUrl；未配置时仅在受信代理链路采纳 X-Forwarded-*，否则只读 Host 并做严格格式校验。
 */
export const resolveOAuthPublicBaseUrl = (req: NodeHttpRequest): string => {
  const subRoute = normalizeSubRoute(serviceEnv.NEXT_PUBLIC_BASE_URL);
  const configured = getSystemInstanceConfig().site.publicUrl?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const basePath = parsed.pathname.replace(/\/+$/, '');
        const finalPath =
          subRoute && !basePath.endsWith(subRoute) ? `${basePath}${subRoute}` : basePath;
        return `${parsed.origin}${finalPath}`;
      }
    } catch {
      // 忽略异常配置，回退到请求头推导。
    }
  }

  const trustedProxy = isRequestFromTrustedProxy(req);
  const forwardedProto = trustedProxy ? readFirstHeaderValue(req, 'x-forwarded-proto') : undefined;
  const proto: 'http' | 'https' =
    forwardedProto === 'https' || forwardedProto === 'http'
      ? forwardedProto
      : (req.socket as { encrypted?: boolean } | undefined)?.encrypted
        ? 'https'
        : 'http';

  const host =
    (trustedProxy ? readFirstHeaderValue(req, 'x-forwarded-host') : undefined) ??
    readFirstHeaderValue(req, 'host');
  if (host) {
    const safeUrl = parseSafeBaseUrl({ proto, host, subRoute });
    if (safeUrl) return safeUrl;
  }

  return `http://localhost:3000${subRoute}`;
};

/** OAuth API 统一方法与 no-store 缓存头守卫。 */
export const assertOAuthRequestMethod = ({
  req,
  res,
  method
}: {
  req: NodeHttpRequest;
  res: NodeHttpResponse;
  method: 'GET' | 'POST';
}) => {
  if (req.method !== method) {
    res.setHeader('Allow', method);
    throw new Error(SessionErrEnum.methodNotAllowed);
  }
  res.setHeader('Cache-Control', 'no-store');
};

/** OAuth API 统一限频守卫。 */
export const assertOAuthRateLimit = async (params: {
  id: string;
  ip: string | undefined;
  limit: number;
  seconds: number;
}) => {
  const allowed = await checkIPRateLimit({
    id: params.id,
    ip: params.ip ?? 'unknown',
    limit: params.limit,
    seconds: params.seconds
  });
  if (!allowed) {
    throw new Error(ERROR_ENUM.tooManyRequest);
  }
};

const SUPPORTED_OAUTH_GRANT_TYPES = new Set<string>([
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE,
  OAUTH_GRANT_TYPE_REFRESH_TOKEN
]);

const OAUTH_PROTOCOL_ERROR_MAP: Record<
  OAuthErrEnum,
  { status: 400 | 403; error: string; description: string }
> = {
  [OAuthErrEnum.invalidRequest]: {
    status: 400,
    error: 'invalid_request',
    description: 'Invalid OAuth request parameters'
  },
  [OAuthErrEnum.invalidClient]: {
    status: 400,
    error: 'invalid_client',
    description: 'Unknown or unauthorized OAuth client'
  },
  [OAuthErrEnum.invalidRedirectUri]: {
    status: 400,
    error: 'invalid_request',
    description: 'Invalid OAuth redirect_uri'
  },
  [OAuthErrEnum.invalidScope]: {
    status: 400,
    error: 'invalid_scope',
    description: 'Invalid or unsupported OAuth scope'
  },
  [OAuthErrEnum.invalidGrant]: {
    status: 400,
    error: 'invalid_grant',
    description: 'Invalid, expired, or already used OAuth grant'
  },
  [OAuthErrEnum.unsupportedGrantType]: {
    status: 400,
    error: 'unsupported_grant_type',
    description: 'Unsupported OAuth grant_type'
  },
  [OAuthErrEnum.authorizationPending]: {
    status: 400,
    error: 'authorization_pending',
    description: 'Authorization pending'
  },
  [OAuthErrEnum.slowDown]: {
    status: 400,
    error: 'slow_down',
    description: 'Polling too frequently, slow down'
  },
  [OAuthErrEnum.expiredToken]: {
    status: 400,
    error: 'expired_token',
    description: 'OAuth device code has expired'
  },
  [OAuthErrEnum.accessDenied]: {
    status: 400,
    error: 'access_denied',
    description: 'OAuth authorization denied'
  }
};

/** 将领域异常映射为严格 RFC 6749 §5.2 / RFC 8628 §3.5 平铺错误体（{ error, error_description }）。 */
export const mapOAuthProtocolError = (
  error: unknown,
  body?: unknown
): { status: number; body: { error: string; error_description: string } } => {
  if (error instanceof Error) {
    if (error.message === SessionErrEnum.methodNotAllowed) {
      return {
        status: 405,
        body: { error: 'invalid_request', error_description: 'Method not allowed' }
      };
    }
    if (error.message === ERROR_ENUM.tooManyRequest) {
      return {
        status: 429,
        body: {
          error: 'temporarily_unavailable',
          error_description: 'Too many requests, please retry later'
        }
      };
    }
    const mapped = OAUTH_PROTOCOL_ERROR_MAP[error.message as OAuthErrEnum];
    if (mapped) {
      return {
        status: mapped.status,
        body: { error: mapped.error, error_description: mapped.description }
      };
    }
  }

  const inputSource = getZodParseErrorInputSource(error);
  if (inputSource || error instanceof ZodError) {
    const rawGrantType =
      body && typeof body === 'object' && 'grant_type' in body
        ? (body as { grant_type?: unknown }).grant_type
        : undefined;
    if (
      typeof rawGrantType === 'string' &&
      rawGrantType.trim().length > 0 &&
      !SUPPORTED_OAUTH_GRANT_TYPES.has(rawGrantType.trim())
    ) {
      return {
        status: 400,
        body: { error: 'unsupported_grant_type', error_description: 'Unsupported OAuth grant_type' }
      };
    }
    if (inputSource) {
      return {
        status: 400,
        body: { error: 'invalid_request', error_description: 'Invalid OAuth request parameters' }
      };
    }
  }

  return {
    status: 500,
    body: { error: 'server_error', error_description: 'Internal server error' }
  };
};

/**
 * 对外标准 OAuth 2.0 协议端点统一包装器（/api/oauth/wellKnown、/device/code、/token）：
 * 输出严格 RFC 6749 / 8414 / 8628 平铺 JSON 与标准错误码，不包 FastGPT 信封、不下发 Set-Cookie。
 */
export const executeOAuthProtocolEndpoint = async <T>({
  req,
  res,
  method,
  rejectBrowserContext = false,
  handler
}: {
  req: NodeHttpRequest & { body?: unknown };
  res: NodeHttpResponse & { status: (code: number) => { json: (body: unknown) => unknown } };
  method: 'GET' | 'POST';
  rejectBrowserContext?: boolean;
  handler: () => Promise<T> | T;
}): Promise<void> => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');

  try {
    assertOAuthRequestMethod({ req, res, method });
    if (rejectBrowserContext && (req.headers?.cookie || req.headers?.origin)) {
      res.status(403).json({
        error: 'access_denied',
        error_description:
          'Browser cookie or cross-origin requests are not allowed at this endpoint'
      });
      return;
    }

    const payload = await handler();
    res.status(200).json(payload);
  } catch (error) {
    const mapped = mapOAuthProtocolError(error, req.body);
    if (mapped.status >= 500) {
      getLogger(LogCategories.MODULE.USER.ACCOUNT).error('OAuth protocol endpoint error', {
        url: req.url,
        error
      });
    }
    res.status(mapped.status).json(mapped.body);
  }
};

/**
 * OAuth 浏览器只读上下文接口鉴权守卫（GET /session/oauth/authorize、GET /session/oauth/device）：
 * 强制浏览器同源标记 + Cookie 会话通道，拒绝原生 Header Access Token。
 */
export const authOAuthBrowserConsent = async (req: NodeHttpRequest) => {
  assertBrowserCookieSessionRequest(req);
  const { userId, teamId, tmbId, isRoot } = await authCert({
    req,
    authToken: true
  });
  return { userId, teamId, tmbId, isRoot };
};

type AuthSessionForApprovalFn = (req: NodeHttpRequest) => Promise<{
  userId: string;
  teamId: string;
  tmbId: string;
  isRoot: boolean;
  sessionId?: string;
  session?: { contextVersion: number };
}>;

type VerifyRefreshForApprovalFn = (refreshToken: string) => Promise<{
  sessionId: string;
  userId: string;
  teamId: string;
  tmbId: string;
  contextVersion: number;
  createdAt: number;
  passwordVerifiedAt?: number;
  oauth?: unknown;
}>;

/**
 * OAuth 两条浏览器批准路径（POST /session/oauth/{authorize,device}/approve）共用的服务端边界：
 * 归位于 /api/support/user/account/session/* 控制面，单次 POST 由浏览器自动携带窄路径 HttpOnly Refresh Cookie，
 * 同步验证同源 Cookie Access Token 与同一活跃非 OAuth 主会话的 Refresh Token，从根源阻断 15m AT 静默批准 30d 会话。
 */
export const authOAuthBrowserApproval = async (
  req: NodeHttpRequest,
  deps?: {
    authSession?: AuthSessionForApprovalFn;
    verifyRefresh?: VerifyRefreshForApprovalFn;
  }
) => {
  assertBrowserCookieSessionRequest(req);
  const authSession = deps?.authSession ?? ((r) => authCert({ req: r, authToken: true }));
  const verifyRefresh =
    deps?.verifyRefresh ?? ((rt) => userSessionTokenService.authRefreshForRevocation(rt));

  const { userId, teamId, tmbId, isRoot, sessionId, session } = await authSession(req);
  if (!sessionId || !session) {
    throw new Error(SessionErrEnum.accessInvalid);
  }

  const { channel, refreshToken } = readRequestSessionCredentials(req);
  if (channel !== 'cookie' || !refreshToken) {
    throw new Error(SessionErrEnum.refreshInvalid);
  }

  const refreshSession = await verifyRefresh(refreshToken);
  if (
    refreshSession.sessionId !== sessionId ||
    refreshSession.userId !== userId ||
    refreshSession.teamId !== teamId ||
    refreshSession.tmbId !== tmbId ||
    refreshSession.contextVersion !== session.contextVersion
  ) {
    throw new Error(SessionErrEnum.refreshInvalid);
  }
  // 禁止 OAuth 派生会话（如 CLI 凭据）再次批准签发新的 OAuth 会话，防止客户端间横向签发。
  if (refreshSession.oauth) {
    throw new Error(OAuthErrEnum.accessDenied);
  }

  return {
    userId,
    teamId,
    tmbId,
    isRoot,
    credentialTime: getSessionCredentialTime(refreshSession)
  };
};
