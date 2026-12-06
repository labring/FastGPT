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
import Cookie from 'cookie';
import {
  SESSION_ACCESS_COOKIE_NAME,
  SESSION_REFRESH_COOKIE_NAME
} from '@fastgpt/global/support/user/session/constants';

/** 同步读取固定名称的双凭证 Cookie，零 Redis 预读开销；真实有效性与版本由核心服务校验。 */
export const readSessionCookies = (req: NodeHttpRequest) => {
  const cookies = Cookie.parse(req.headers.cookie ?? '');
  return {
    cookies,
    accessToken: cookies[SESSION_ACCESS_COOKIE_NAME],
    refreshToken: cookies[SESSION_REFRESH_COOKIE_NAME]
  };
};

/** 原生客户端显式选择 Header 传输且不得带浏览器 Origin / Cookie，避免将 RT 暴露给网页响应。 */
export const isNativeSessionTransport = (req: NodeHttpRequest) =>
  req.headers['x-fastgpt-session-transport'] === 'header' &&
  !req.headers.origin &&
  !req.headers.cookie;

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

/** Session Cookie 的 GET / POST 均要求 Web 标记并校验已提供的浏览器来源，独立于旧 GET-only CSRF。 */
export const assertSessionRequestOrigin = (req: NodeHttpRequest) => {
  if (isNativeSessionTransport(req)) return;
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
    if (
      (!configuredOrigin || sourceUrl.origin !== configuredOrigin) &&
      sourceUrl.host !== req.headers.host
    )
      throw new Error('Origin mismatch');
  } catch {
    throw new Error(SessionErrEnum.csrfInvalid);
  }
};
