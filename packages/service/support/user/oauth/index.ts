import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { OAuthGrantCache } from '@fastgpt/dal/redis/session/oauth/oauthGrant';
import type { NodeHttpRequest, NodeHttpResponse } from '../../../types/http';
import { serviceEnv } from '../../../env';
import { checkIPRateLimit } from '../../../common/rateLimit/interface/ip';
import { isTrustedProxyIp } from '../../../common/security/clientIp';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { authCert } from '../../permission/auth/common';
import { assertUserCanLogin } from '../account/cancellation/guard';
import { withUserLock } from '../lock';
import { createUserSession } from '../session';
import { assertBrowserCookieSessionRequest } from '../session/http';
import { findActiveSessionAccount } from '../session/service';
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

const isRequestFromTrustedProxy = (req: NodeHttpRequest): boolean => {
  if (!serviceEnv.TRUSTED_PROXY_ENABLE) return false;
  const remoteAddress =
    req.socket?.remoteAddress ??
    (req as { connection?: { remoteAddress?: string } }).connection?.remoteAddress;
  return isTrustedProxyIp(remoteAddress);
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

/**
 * OAuth 浏览器授权接口统一鉴权守卫：
 * 强制浏览器同源标记 + Cookie 会话通道，拒绝原生 Header Access Token 静默批准授权。
 */
export const authOAuthBrowserConsent = async (req: NodeHttpRequest) => {
  assertBrowserCookieSessionRequest(req);
  const { userId, teamId, tmbId, isRoot } = await authCert({
    req,
    authToken: true
  });
  return { userId, teamId, tmbId, isRoot };
};
