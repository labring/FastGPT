import type {
  IssuedSessionCredentials,
  SessionCredentials
} from '@fastgpt/global/support/user/session/type';
import type { NodeHttpRequest } from '../../../types/http';
import {
  FASTGPT_WEB_REQUEST_HEADER,
  FASTGPT_WEB_REQUEST_VALUE
} from '@fastgpt/global/common/system/constants';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { isRequestFromTrustedProxy } from '../../../common/security/clientIp';
import Cookie from 'cookie';
import {
  SESSION_ACCESS_COOKIE_NAME,
  SESSION_ACCESS_HEADER_NAME,
  SESSION_CONTEXT_HEADER_NAME,
  SESSION_REFRESH_COOKIE_NAME,
  SESSION_REFRESH_HEADER_NAME,
  SESSION_TRANSPORT_HEADER_NAME
} from '@fastgpt/global/support/user/session/constants';

export type SessionTransportChannel = 'cookie' | 'header' | 'none';

const readTrimmedHeader = (req: NodeHttpRequest, name: string): string | undefined => {
  const value = req.headers?.[name];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
};

/** 同步读取固定名称的双凭证 Cookie，零 Redis 预读开销；真实有效性与版本由核心服务校验。 */
export const readSessionCookies = (req: NodeHttpRequest) => {
  const cookies = Cookie.parse(req.headers?.cookie ?? '');
  return {
    cookies,
    accessToken: cookies[SESSION_ACCESS_COOKIE_NAME]?.trim() || undefined,
    refreshToken: cookies[SESSION_REFRESH_COOKIE_NAME]?.trim() || undefined
  };
};

/**
 * 统一按「Cookie 优先于 Header、单通道封闭不交叉」读取会话双凭证：
 * 只要 Cookie 中存在任一会话凭证即锁定 Cookie 通道并忽略 Header 凭证；
 * 仅当 Cookie 中不存在会话凭证时才从 Header 通道读取，杜绝跨通道混用。
 */
export const readRequestSessionCredentials = (
  req: NodeHttpRequest
): {
  channel: SessionTransportChannel;
  accessToken?: string;
  refreshToken?: string;
} => {
  const cookies = readSessionCookies(req);
  if (cookies.accessToken || cookies.refreshToken) {
    return {
      channel: 'cookie',
      accessToken: cookies.accessToken,
      refreshToken: cookies.refreshToken
    };
  }

  const accessToken = readTrimmedHeader(req, SESSION_ACCESS_HEADER_NAME);
  const refreshToken = readTrimmedHeader(req, SESSION_REFRESH_HEADER_NAME);
  if (accessToken || refreshToken) {
    return {
      channel: 'header',
      accessToken,
      refreshToken
    };
  }

  return { channel: 'none' };
};

/** 读取浏览器随业务请求附带的页内预期会话上下文（sessionId:contextVersion）。 */
export const readSessionContextHeader = (req: NodeHttpRequest) =>
  readTrimmedHeader(req, SESSION_CONTEXT_HEADER_NAME);

/** 原生客户端显式选择 Header 传输且不得带浏览器 Origin / Cookie，避免将 RT 暴露给网页响应或写 Cookie。 */
export const isNativeSessionTransport = (req: NodeHttpRequest) =>
  req.headers?.[SESSION_TRANSPORT_HEADER_NAME] === 'header' &&
  !req.headers?.origin &&
  !req.headers?.cookie;

/** 浏览器仅获得 Access 和公开生命周期，Refresh 仅写 HttpOnly Cookie；原生客户端收到完整凭证。 */
export const getPublicSessionCredentials = (
  credentials: SessionCredentials,
  req: NodeHttpRequest
): IssuedSessionCredentials => {
  if (isNativeSessionTransport(req)) return credentials;
  return { token: credentials.token, session: credentials.session };
};

const parseOptionalOrigin = (value?: string) => {
  if (!value) return undefined;
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
};

/** 严格校验请求来自浏览器同源上下文（不放行原生 Header 通道）。 */
const assertBrowserOriginHeaders = (req: NodeHttpRequest) => {
  if (
    req.headers[FASTGPT_WEB_REQUEST_HEADER] !== FASTGPT_WEB_REQUEST_VALUE ||
    req.headers['sec-fetch-site'] === 'cross-site'
  )
    throw new Error(SessionErrEnum.csrfInvalid);
  const source = req.headers.origin ?? req.headers.referer;
  if (!source) return;
  try {
    const sourceUrl = new URL(source);
    if (!['http:', 'https:'].includes(sourceUrl.protocol))
      throw new Error('Invalid origin protocol');
    const configuredOrigin = parseOptionalOrigin(getSystemInstanceConfig().site.publicUrl);
    // Behind a trusted reverse proxy (e.g. BFF proxy on another port) req.headers.host is the
    // upstream origin, while the browser Origin carries the public host. Only trust
    // X-Forwarded-Host from explicitly configured trusted proxies and validate host characters.
    const forwardedHostRaw = isRequestFromTrustedProxy(req)
      ? req.headers['x-forwarded-host']
      : undefined;
    const forwardedHost =
      typeof forwardedHostRaw === 'string' ? forwardedHostRaw.split(',')[0]?.trim() : undefined;
    const safeForwardedHost =
      forwardedHost && /^[^/\s\\?#@]+$/.test(forwardedHost) ? forwardedHost : undefined;
    const requestHost = safeForwardedHost || req.headers.host;
    if (
      (!configuredOrigin || sourceUrl.origin !== configuredOrigin) &&
      sourceUrl.host !== requestHost
    )
      throw new Error('Origin mismatch');
  } catch {
    throw new Error(SessionErrEnum.csrfInvalid);
  }
};

/** Session Cookie 的 GET / POST 均要求 Web 标记并校验已提供的浏览器来源，独立于旧 GET-only CSRF。 */
export const assertSessionRequestOrigin = (req: NodeHttpRequest) => {
  if (isNativeSessionTransport(req)) return;
  assertBrowserOriginHeaders(req);
};

/**
 * 浏览器独占高敏授权接口守卫（如 OAuth 授权确认/设备码批准）：
 * 拒绝原生 Header 传输并要求凭据仅来自 Cookie 通道，防止 15m Access Token 静默签发新的 30d Refresh Token 会话。
 */
export const assertBrowserCookieSessionRequest = (req: NodeHttpRequest) => {
  assertBrowserOriginHeaders(req);
  const { channel } = readRequestSessionCredentials(req);
  if (channel === 'header') {
    throw new Error(SessionErrEnum.csrfInvalid);
  }
};
