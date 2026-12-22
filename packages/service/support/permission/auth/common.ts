import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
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
import {
  isNativeSessionTransport,
  readRequestSessionCredentials,
  readSessionContextHeader
} from '../../user/session/http';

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
  // 按 Cookie 优先于 Header 且单通道不交叉的原则解析会话 Access Token
  async function authSessionAccessToken(accessToken?: string) {
    if (!accessToken) {
      throw new Error(SessionErrEnum.accessMissing);
    }

    return authUserSession(accessToken);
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

  const { rootkey, authorization } = (req.headers || {}) as ReqHeaderAuthType;
  const sessionCredentials = authToken
    ? readRequestSessionCredentials(req)
    : { channel: 'none' as const };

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
    if (authToken && sessionCredentials.channel !== 'none') {
      // Cookie 通道优先于 Header 通道；命中 Cookie 通道时即便缺少 AT 也不回退读取 Header。
      const sessionData = await authSessionAccessToken(sessionCredentials.accessToken);
      // 浏览器多标签共享固定 Cookie：若请求携带页面已知上下文且与当前 Cookie 不一致，拒绝写入并要求同步页面。
      if (sessionCredentials.channel === 'cookie') {
        const expectedContext = readSessionContextHeader(req);
        if (
          expectedContext &&
          expectedContext !== `${sessionData.sessionId}:${sessionData.session.contextVersion}`
        ) {
          throw new Error(SessionErrEnum.contextChanged);
        }
      }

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

  const normalizedUid = uid ? normalizeEntityId(String(uid)) : '';
  const normalizedTeamId = teamId ? normalizeEntityId(String(teamId)) : '';
  const normalizedTmbId = tmbId ? normalizeEntityId(String(tmbId)) : '';
  const normalizedBoundAppId = boundAppId ? normalizeEntityId(String(boundAppId)) : boundAppId;
  const normalizedApiKeyId = apiKeyId ? normalizeEntityId(String(apiKeyId)) : apiKeyId;
  const normalizedLegacyAppId = legacyAppId ? normalizeEntityId(String(legacyAppId)) : legacyAppId;
  const normalizedParsedAppId = parsedAppId ? normalizeEntityId(String(parsedAppId)) : parsedAppId;

  // 系统 root 代管进入处于注销冷静期的租户团队时需允许正常排查与管理，不受租户注销门禁阻断。
  const shouldAssertCancellation =
    !isRoot &&
    (authType === AuthUserTypeEnum.apikey ||
      (authType === AuthUserTypeEnum.token && !allowAccountCancellation));
  if (shouldAssertCancellation) {
    await assertCancellation({
      teamId: normalizedTeamId,
      // 应用凭证不受归属人的个人注销/ACL 支配，团队注销仍必须阻止应用访问。
      userId: apiKeyType === ApiKeyTypeEnum.app ? undefined : normalizedUid
    });
  }

  return {
    userId: normalizedUid,
    teamId: normalizedTeamId,
    tmbId: normalizedTmbId,
    appId,
    authType,
    sourceName,
    legacyAppId: normalizedLegacyAppId,
    parsedAppId: normalizedParsedAppId,
    apiKeyAuthProxy,
    apiKeyId: normalizedApiKeyId,
    apiKeyType,
    boundAppId: normalizedBoundAppId,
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
 * 写入固定名称的双凭证 Cookie；原生 Header 传输（如 CLI）不下发 Cookie。
 * Access Cookie 的 Max-Age 与 Refresh 对齐，确保过期后浏览器仍能触发明确过期信号及 SSR 恢复，
 * 真实有效期由服务端严格校验。
 */
export const setCookie = ({
  res,
  credentials,
  req
}: {
  res: NodeHttpResponse;
  credentials: SessionCredentials;
  req?: NodeHttpRequest;
}) => {
  res.setHeader('x-fastgpt-session', JSON.stringify(credentials.session));
  if (req && isNativeSessionTransport(req)) return;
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
};

/** 清理固定名称的 Access 与窄路径 Refresh Cookie；原生 Header 传输不下发 Set-Cookie。 */
export const clearCookie = (res: NodeHttpResponse, req?: NodeHttpRequest) => {
  if (req && isNativeSessionTransport(req)) return;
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
