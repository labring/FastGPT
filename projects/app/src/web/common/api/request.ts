import axios, {
  type Method,
  type InternalAxiosRequestConfig,
  type AxiosResponse,
  type AxiosProgressEvent
} from 'axios';
import { clearToken } from '@/web/support/user/auth';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { useSystemStore } from '../system/useSystemStore';
import { getWebReqUrl, subRoute } from '@fastgpt/web/common/system/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { formatToISOWithTimezone } from '@fastgpt/global/common/string/time';
import { getAuthLoginRedirectPath } from '@/web/support/user/loginRedirect/url';
import { getLanguageRequestHeaders } from '@fastgpt/web/i18n/utils';
import { ToastHandledError } from '@fastgpt/global/common/error/utils';
import { isLogoutInProgress } from '@/web/support/user/logoutState';
import { browserSession, observeSessionHeader } from '@fastgpt/web/common/auth/session';
import {
  shouldCoordinateSession,
  isSessionLoginResponse
} from '@fastgpt/web/common/auth/session/request';
import { SESSION_CONTEXT_HEADER_NAME } from '@fastgpt/global/support/user/session/constants';
import {
  isSessionInvalid,
  SessionRequestContextChangedError
} from '@fastgpt/web/common/auth/session/coordinator';
import {
  FASTGPT_WEB_REQUEST_HEADER,
  FASTGPT_WEB_REQUEST_VALUE
} from '@fastgpt/global/common/system/constants';
import { getCurrentRequestAbortController } from '@fastgpt/web/hooks/usePaginatedRequest';

type ConfigType = {
  headers?: { [key: string]: string };
  timeout?: number;
  onUploadProgress?: (progressEvent: AxiosProgressEvent) => void;
  cancelToken?: AbortController;
  maxQuantity?: number; // The maximum number of simultaneous requests, usually used to cancel old requests
  withCredentials?: boolean;
  dataAsBody?: boolean;
  // 仅复用内容相同的进行中请求；请求结束后不会缓存结果。
  deduplicate?: boolean;
};
type ResponseDataType = {
  code: number;
  message: string;
  data: any;
};

export const AUTH_ERROR_EVENT_NAME = 'fastgpt:auth-error';
export type AuthErrorEventDetail = {
  data: any;
  skipClearToken?: boolean;
  skipRedirect?: boolean;
};

const maxQuantityMap: Record<
  string,
  | undefined
  | {
      id: string;
      sign: AbortController;
    }[]
> = {};
const deduplicatedRequestMap = new Map<string, Promise<any>>();

/**
 * 稳定序列化请求参数，确保对象字段顺序不同但内容相同的请求可以共享结果。
 */
function stringifyRequestData(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stringifyRequestData).join(',')}]`;
  }

  if (value && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const data = value as Record<string, unknown>;
      return `{${Object.keys(data)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${stringifyRequestData(data[key])}`)
        .join(',')}}`;
    }
  }

  return JSON.stringify(value) ?? String(value);
}

/**
 * 生成并发请求去重键。会影响请求响应的配置需参与计算，避免复用非同构请求。
 */
function getDeduplicatedRequestKey({
  method,
  url,
  data,
  config
}: {
  method: Method;
  url: string;
  data: unknown;
  config: Pick<ConfigType, 'headers' | 'timeout' | 'withCredentials' | 'dataAsBody'>;
}) {
  return stringifyRequestData({ method: method.toUpperCase(), url, data, config });
}

/*
  Every request generates a unique sign
  If the number of requests exceeds maxQuantity, cancel the earliest request and initiate a new request
*/
function checkMaxQuantity({
  url,
  maxQuantity,
  cancelToken
}: {
  url: string;
  maxQuantity?: number;
  cancelToken?: AbortController;
}) {
  if (!maxQuantity) return {};
  const item = maxQuantityMap[url];
  const id = getNanoid();
  const sign = cancelToken ?? new AbortController();

  if (item && item.length > 0) {
    if (item.length >= maxQuantity) {
      const firstSign = item.shift();
      firstSign?.sign.abort();
    }
    item.push({ id, sign });
  } else {
    maxQuantityMap[url] = [{ id, sign }];
  }
  return {
    id,
    abortSignal: sign?.signal
  };
}

function requestFinish({ signId, url }: { signId?: string; url: string }) {
  const item = maxQuantityMap[url];
  if (item) {
    if (signId) {
      const index = item.findIndex((item) => item.id === signId);
      if (index !== -1) {
        item.splice(index, 1);
      }
    }
    if (item.length <= 0) {
      delete maxQuantityMap[url];
    }
  }
}

/**
 * 请求开始
 */
function startInterceptors(config: InternalAxiosRequestConfig): InternalAxiosRequestConfig {
  const languageHeaders = getLanguageRequestHeaders();
  config.headers ??= {} as InternalAxiosRequestConfig['headers'];
  config.headers[FASTGPT_WEB_REQUEST_HEADER] = FASTGPT_WEB_REQUEST_VALUE;
  if (Object.keys(languageHeaders).length > 0) {
    Object.assign(config.headers, languageHeaders);
  }

  return config;
}

/**
 * 请求成功,检查请求头
 */
function responseSuccess(response: AxiosResponse<ResponseDataType>) {
  observeSessionHeader(response.headers['x-fastgpt-session'], {
    login: isSessionLoginResponse(response.config?.url ?? '')
  });
  return response;
}
/**
 * 响应数据检查
 */
function checkRes(data: ResponseDataType) {
  if (data === undefined) {
    console.log('error->', data, 'data is empty');
    return Promise.reject(i18nT('common:server_error'));
  } else if (data.code < 200 || data.code >= 400) {
    return Promise.reject(data);
  }
  return data.data;
}

/**
 * 响应错误
 */
function responseError(err: any, usesBrowserSession = true) {
  if (err instanceof SessionRequestContextChangedError)
    return Promise.reject(new ToastHandledError('Ignore request from an old session context'));
  console.log('error->', 'Request failed', err);
  const pathname = window.location.pathname;
  const isOutlinkPage = {
    [`${subRoute}/chat/share`]: true,
    [`${subRoute}/price`]: true,
    [`${subRoute}/login`]: true
  }[pathname];

  const data = err?.response?.data || err;

  if (!err) {
    return Promise.reject({ message: i18nT('common:error.unKnow') });
  }
  if (typeof err === 'string') {
    return Promise.reject({ message: err });
  }
  if (typeof data === 'string') {
    return Promise.reject(data);
  }

  // 只有当前浏览器会话明确失效才清理登录态，其他凭据和业务错误交给调用方。
  if (usesBrowserSession && data?.code === 401 && isSessionInvalid(data.statusText)) {
    if (isLogoutInProgress()) {
      return Promise.reject(new ToastHandledError('Ignore auth errors during logout'));
    }

    const authErrorEvent = new CustomEvent<AuthErrorEventDetail>(AUTH_ERROR_EVENT_NAME, {
      detail: {
        data
      }
    });

    window.dispatchEvent?.(authErrorEvent);

    if (!authErrorEvent.detail.skipRedirect && !isOutlinkPage && pathname !== `${subRoute}/chat`) {
      if (!authErrorEvent.detail.skipClearToken) {
        clearToken();
      }
      window.location.replace(
        getWebReqUrl(
          getAuthLoginRedirectPath({
            lastRoute: location.pathname + location.search
          })
        )
      );
    }

    return Promise.reject({ message: i18nT('common:unauth_token') });
  }
  // Blance error
  if (
    data?.statusText &&
    [
      TeamErrEnum.aiPointsNotEnough,
      TeamErrEnum.datasetSizeNotEnough,
      TeamErrEnum.datasetAmountNotEnough,
      TeamErrEnum.appAmountNotEnough,
      TeamErrEnum.pluginAmountNotEnough,
      TeamErrEnum.websiteSyncNotEnough,
      TeamErrEnum.reRankNotEnough
    ].includes(data?.statusText) &&
    !isOutlinkPage
  ) {
    useSystemStore.getState().setNotSufficientModalType(data.statusText);
    return Promise.reject(data);
  }
  return Promise.reject(data);
}

/* 创建请求实例 */
const instance = axios.create({
  timeout: 60000 // 超时时间
});

/* 请求拦截 */
instance.interceptors.request.use(startInterceptors, (err) => Promise.reject(err));
/* 响应拦截 */
instance.interceptors.response.use(responseSuccess, (err) => Promise.reject(err));

function request({
  url,
  data = {},
  config: { cancelToken, maxQuantity, withCredentials, dataAsBody, deduplicate, ...config } = {},
  method
}: {
  url: string;
  data?: any;
  config?: ConfigType;
  method: Method;
}): any {
  // 只归一化普通参数对象和数组，避免改写 File、Blob 等原始请求体的只读属性。
  const dataPrototype = data && typeof data === 'object' ? Object.getPrototypeOf(data) : undefined;
  if (Array.isArray(data) || dataPrototype === Object.prototype || dataPrototype === null) {
    for (const key in data) {
      const val = data[key];
      if (data[key] === undefined) {
        delete data[key];
      } else if (val instanceof Date) {
        data[key] = formatToISOWithTimezone(val);
      }
    }
  }

  // 显式 cancelToken 优先；未显式传入时读取同步分页作用域注入的 AbortController。
  const effectiveCancelToken = cancelToken ?? getCurrentRequestAbortController();
  const effectiveMaxQuantity = effectiveCancelToken ? undefined : maxQuantity;
  const { id: signId, abortSignal } = checkMaxQuantity({
    url,
    maxQuantity: effectiveMaxQuantity,
    cancelToken: effectiveCancelToken
  });
  const shouldSendBody = ['POST', 'PUT'].includes(method) || dataAsBody;
  // 共享请求不接管取消语义，避免一个调用方取消所有等待者。
  const deduplicatedRequestKey =
    deduplicate && !effectiveCancelToken && !effectiveMaxQuantity
      ? getDeduplicatedRequestKey({
          method,
          url,
          data,
          config: { headers: config.headers, timeout: config.timeout, withCredentials, dataAsBody }
        })
      : undefined;
  const existingRequest = deduplicatedRequestKey
    ? deduplicatedRequestMap.get(deduplicatedRequestKey)
    : undefined;

  if (existingRequest) {
    return existingRequest;
  }

  const send = (sessionContext?: string) => {
    const requestConfig = sessionContext
      ? {
          ...config,
          headers: {
            ...config.headers,
            [SESSION_CONTEXT_HEADER_NAME]: sessionContext
          }
        }
      : config;
    return instance
      .request({
        baseURL: getWebReqUrl('/api'),
        url,
        method,
        data: shouldSendBody ? data : undefined,
        params: shouldSendBody ? undefined : data,
        signal: effectiveCancelToken?.signal ?? abortSignal,
        withCredentials,
        ...requestConfig
      })
      .then((res) => checkRes(res.data));
  };

  const usesBrowserSession = shouldCoordinateSession(url, {
    headers: config.headers,
    data,
    origin: typeof window === 'undefined' ? undefined : window.location.origin
  });
  const perform = async () => {
    if (!usesBrowserSession) return send();
    const snapshot = await browserSession.beforeRequest({
      initialize: /\/(?:tokenLogin|whoami)$/.test(url),
      signal: effectiveCancelToken?.signal ?? abortSignal
    });
    try {
      return await send(snapshot.context);
    } catch (error) {
      if (
        await browserSession.recover(error, {
          snapshot,
          signal: effectiveCancelToken?.signal ?? abortSignal
        })
      )
        return send(snapshot.context).catch((retryError) => {
          browserSession.assertContext(snapshot);
          throw retryError;
        });
      throw error;
    }
  };
  const requestPromise = perform()
    .catch((err) => responseError(err, usesBrowserSession))
    .finally(() => {
      requestFinish({ signId, url });
      if (
        deduplicatedRequestKey &&
        deduplicatedRequestMap.get(deduplicatedRequestKey) === requestPromise
      ) {
        deduplicatedRequestMap.delete(deduplicatedRequestKey);
      }
    });

  if (deduplicatedRequestKey) {
    deduplicatedRequestMap.set(deduplicatedRequestKey, requestPromise);
  }

  return requestPromise;
}

/**
 * api请求方式
 */
export function GET<T = undefined>({
  url,
  params = {},
  config = {}
}: {
  url: string;
  params?: any;
  config?: ConfigType;
}): Promise<T> {
  return request({ url, data: params, config, method: 'GET' });
}

export function POST<T = undefined>({
  url,
  data = {},
  config = {}
}: {
  url: string;
  data?: any;
  config?: ConfigType;
}): Promise<T> {
  return request({ url, data, config, method: 'POST' });
}

/** 将 File 作为原始请求体上传，对象类型 query 参数按 JSON 序列化。 */
export function POSTRawFile<T = undefined>({
  url,
  file,
  query,
  config = {}
}: {
  url: string;
  file: File;
  query: Record<string, unknown>;
  config?: ConfigType;
}): Promise<T> {
  const searchParams = new URLSearchParams();
  Object.entries(query).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      searchParams.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    }
  });

  return POST<T>({
    url: `${url}?${searchParams.toString()}`,
    data: file,
    config: {
      ...config,
      headers: {
        'Content-Type': 'application/octet-stream',
        ...config.headers
      }
    }
  });
}

export function PUT<T = undefined>({
  url,
  data = {},
  config = {}
}: {
  url: string;
  data?: any;
  config?: ConfigType;
}): Promise<T> {
  return request({ url, data, config, method: 'PUT' });
}

export function DELETE<T = undefined>({
  url,
  data = {},
  config = {}
}: {
  url: string;
  data?: any;
  config?: ConfigType;
}): Promise<T> {
  return request({ url, data, config, method: 'DELETE' });
}

export {
  maxQuantityMap,
  deduplicatedRequestMap,
  checkMaxQuantity,
  requestFinish,
  startInterceptors,
  responseSuccess,
  checkRes,
  responseError,
  instance,
  request
};
