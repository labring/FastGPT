import { stripUrlTrailingSlash } from '@fastgpt/global/common/string/url';
import type { ReqHeaderAuthType, AuthModeType } from '../type';
import { SERVICE_LOCAL_HOST } from '../../../common/system/tools';
import type { NodeHttpRequest, NodeHttpResponse } from '../../../types/http';
import Cookie from 'cookie';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { authUserSession } from '../../../support/user/session';
import { authOpenApiKey } from '../../../support/openapi/auth';
import { assertCancellation } from '../../../support/user/account/cancellation/guard';
import { getUserIdByTmbId } from '../../../support/user/team/utils';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { serviceEnv } from '../../../env';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import {
  SESSION_ACCESS_COOKIE_NAME,
  SESSION_API_PATH,
  SESSION_REFRESH_COOKIE_NAME
} from '@fastgpt/global/support/user/session/constants';
import type { SessionCredentials } from '@fastgpt/global/support/user/session/type';
import { readSessionCookies } from '../../user/session/http';

export const authCert = async (props: AuthModeType) => {
  const result = await parseHeaderCert(props);

  return {
    ...result,
    isOwner: result.apiKeyType !== ApiKeyTypeEnum.app,
    canWrite: result.apiKeyType !== ApiKeyTypeEnum.app
  };
};

/* auth the request from local service */
export const authRequestFromLocal = ({ req }: { req: NodeHttpRequest }) => {
  if (req.headers.host !== SERVICE_LOCAL_HOST) {
    return Promise.reject('Invalid request');
  }
};

export async function parseHeaderCert({
  req,
  authToken = false,
  authRoot = false,
  authApiKey = false,
  authAppApiKey = false,
  allowAccountCancellation = false
}: AuthModeType) {
  // parse jwt
  async function authCookieToken(token?: string) {
    // 获取 cookie
    const cookieToken = token || readSessionCookies(req).accessToken;

    if (!cookieToken) {
      throw new Error(SessionErrEnum.accessMissing);
    }

    return authUserSession(cookieToken);
  }
  // from authorization get apikey
  async function parseAuthorization(authorization?: string) {
    if (!authorization) {
      return Promise.reject(ERROR_ENUM.unAuthorization);
    }

    // Authorization 支持真实 APIKey，也支持仅作传输兼容的 apiKey-appId。
    const apikey = authorization.split(' ')[1];
    if (!apikey) {
      return Promise.reject(ERROR_ENUM.unAuthorization);
    }

    // auth apikey
    const {
      teamId,
      tmbId,
      apikey: realApiKey,
      legacyAppId = '',
      parsedAppId = '',
      authProxy,
      apiKeyId,
      apiKeyType,
      boundAppId,
      sourceName
    } = await authOpenApiKey({
      apikey,
      authApiKey,
      authAppApiKey
    });
    const userId = await getUserIdByTmbId(tmbId);

    return {
      uid: userId,
      teamId,
      tmbId,
      apikey: realApiKey,
      legacyAppId,
      parsedAppId,
      apiKeyAuthProxy: authProxy,
      apiKeyId,
      apiKeyType,
      boundAppId,
      sourceName
    };
  }
  // root user
  async function parseRootKey(rootKey?: string) {
    if (!rootKey || rootKey !== serviceEnv.ROOT_KEY) {
      return Promise.reject(ERROR_ENUM.unAuthorization);
    }
  }

  const { cookie, token, rootkey, authorization } = (req.headers || {}) as ReqHeaderAuthType;

  const {
    uid,
    teamId,
    tmbId,
    appId,
    openApiKey,
    authType,
    isRoot,
    sourceName,
    sessionId,
    session,
    legacyAppId,
    parsedAppId,
    apiKeyAuthProxy,
    apiKeyId,
    apiKeyType,
    boundAppId
  } = await (async () => {
    if ((authApiKey || authAppApiKey) && authorization) {
      // apikey from authorization
      const authResponse = await parseAuthorization(authorization);
      return {
        uid: authResponse.uid,
        teamId: authResponse.teamId,
        tmbId: authResponse.tmbId,
        appId: '',
        legacyAppId: authResponse.legacyAppId,
        parsedAppId: authResponse.parsedAppId,
        openApiKey: authResponse.apikey,
        authType: AuthUserTypeEnum.apikey,
        apiKeyAuthProxy: authResponse.apiKeyAuthProxy,
        apiKeyId: authResponse.apiKeyId,
        apiKeyType: authResponse.apiKeyType,
        boundAppId: authResponse.boundAppId,
        sourceName: authResponse.sourceName
      };
    }
    if (authToken && (token || cookie)) {
      // user token(from fastgpt web)
      const sessionData = await authCookieToken(token);

      return {
        uid: sessionData.userId,
        teamId: sessionData.teamId,
        tmbId: sessionData.tmbId,
        appId: '',
        openApiKey: '',
        authType: AuthUserTypeEnum.token,
        isRoot: sessionData.isRoot,
        sessionId: sessionData.sessionId,
        session: sessionData.session
      };
    }
    if (authRoot && rootkey) {
      await parseRootKey(rootkey);
      // root user
      return {
        uid: '',
        teamId: '',
        tmbId: '',
        appId: '',
        openApiKey: '',
        authType: AuthUserTypeEnum.root,
        isRoot: true
      };
    }

    return Promise.reject(
      authToken ? new Error(SessionErrEnum.accessMissing) : ERROR_ENUM.unAuthorization
    );
  })();

  if (!authRoot && (!teamId || !tmbId)) {
    return Promise.reject(ERROR_ENUM.unAuthorization);
  }

  // 系统 root 代管进入处于注销冷静期的租户团队时需允许正常排查与管理，不受租户注销门禁阻断。
  const shouldAssertCancellation =
    !isRoot &&
    (authType === AuthUserTypeEnum.apikey ||
      (authType === AuthUserTypeEnum.token && !allowAccountCancellation));
  if (shouldAssertCancellation) {
    await assertCancellation({
      teamId: String(teamId),
      // 应用凭证不受归属人的个人注销/ACL 支配，团队注销仍必须阻止应用访问。
      userId: apiKeyType === ApiKeyTypeEnum.app ? undefined : String(uid)
    });
  }

  return {
    userId: String(uid),
    teamId: String(teamId),
    tmbId: String(tmbId),
    appId,
    authType,
    sourceName,
    legacyAppId,
    parsedAppId,
    apiKeyAuthProxy,
    apiKeyId,
    apiKeyType,
    boundAppId,
    apikey: openApiKey,
    isRoot: !!isRoot,
    sessionId,
    session
  };
}

/** 统一生成登录 Cookie 属性，确保写入与清理行为一致。 */
const getAuthCookieOptions = () => ({
  path: '/',
  httpOnly: true,
  sameSite: 'strict' as const,
  secure: getSystemInstanceConfig().security.authCookieSecure
});

/** 与 webEnv / Next basePath 使用同一前缀归一化，签发和删除必须匹配实际会话请求路径。 */
const getRefreshCookiePath = () =>
  `${stripUrlTrailingSlash(serviceEnv.NEXT_PUBLIC_BASE_URL)}/api${SESSION_API_PATH}`;

const getExistingSetCookieHeaders = (res: NodeHttpResponse) => {
  const existing = res.getHeader?.('Set-Cookie');
  return existing === undefined
    ? []
    : Array.isArray(existing)
      ? existing.map(String)
      : [String(existing)];
};

/**
 * 写入固定名称的双凭证 Cookie；Access Cookie 的 Max-Age 与 Refresh 对齐，
 * 确保 Access 过期后浏览器仍能触发明确过期信号及 SSR 恢复，真实有效期由服务端强制校验。
 */
export const setCookie = (res: NodeHttpResponse, credentials: SessionCredentials) => {
  const headers = getExistingSetCookieHeaders(res);
  const now = Date.now();
  const refreshMaxAge = Math.max(0, Math.ceil((credentials.session.refreshExpiresAt - now) / 1000));
  headers.push(
    Cookie.serialize(SESSION_ACCESS_COOKIE_NAME, credentials.token, {
      ...getAuthCookieOptions(),
      maxAge: refreshMaxAge
    }),
    Cookie.serialize(SESSION_REFRESH_COOKIE_NAME, credentials.refreshToken, {
      ...getAuthCookieOptions(),
      path: getRefreshCookiePath(),
      maxAge: refreshMaxAge
    })
  );
  res.setHeader('Set-Cookie', headers);
  res.setHeader('x-fastgpt-session', JSON.stringify(credentials.session));
};

/** 清理固定名称的 Access 与窄路径 Refresh Cookie。 */
export const clearCookie = (res: NodeHttpResponse) => {
  res.setHeader('Set-Cookie', [
    ...getExistingSetCookieHeaders(res),
    Cookie.serialize(SESSION_ACCESS_COOKIE_NAME, '', {
      ...getAuthCookieOptions(),
      maxAge: 0
    }),
    Cookie.serialize(SESSION_REFRESH_COOKIE_NAME, '', {
      ...getAuthCookieOptions(),
      path: getRefreshCookiePath(),
      maxAge: 0
    })
  ]);
};
