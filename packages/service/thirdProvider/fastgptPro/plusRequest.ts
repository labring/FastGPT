import { type Method, type InternalAxiosRequestConfig, type AxiosRequestConfig } from 'axios';
import { FastGPTProUrl } from '../../common/system/constants';
import { UserError } from '@fastgpt/global/common/error/utils';
import { createProxyAxios } from '../../common/api/axios';
import { getLogger, LogCategories } from '../../common/logger';
import { assertRelativePath } from '../../common/security/network';
import { serviceEnv } from '../../env';
import {
  FASTGPT_ERROR_RETRYABLE_HEADER,
  FASTGPT_PRO_TOKEN_HEADER,
  FASTGPT_LANGUAGE_HEADER,
  FASTGPT_SHARE_LANGUAGE_HEADER
} from '@fastgpt/global/common/system/constants';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { getRequestLocale } from '../../common/i18n/request';

const logger = getLogger(LogCategories.HTTP.ERROR);

export type ConfigType = {
  headers?: AxiosRequestConfig['headers'];
  hold?: boolean;
  timeout?: number;
};
type ResponseDataType = {
  code: number;
  message: string;
  data: any;
  errorType?: string;
  statusText?: string;
};

/**
 * 请求开始时清理由上游请求携带的 content-length，避免转发请求体长度不匹配。
 */
function requestStart(config: InternalAxiosRequestConfig): InternalAxiosRequestConfig {
  if (config.headers) {
    delete config.headers['content-length'];
    const locale = getRequestLocale();
    if (
      locale &&
      !config.headers.has(FASTGPT_LANGUAGE_HEADER) &&
      !config.headers.has(FASTGPT_SHARE_LANGUAGE_HEADER)
    ) {
      config.headers.set(FASTGPT_LANGUAGE_HEADER, locale);
    }
  }
  return config;
}

/** 保留 Pro 用户错误的机器标识和展示文案，不能把已翻译的 message 当成业务码。 */
function parseProUserError(data: ResponseDataType) {
  const errorKey =
    data.statusText &&
    Object.hasOwn(ERROR_RESPONSE, data.statusText) &&
    ERROR_RESPONSE[data.statusText].code === data.code
      ? data.statusText
      : data.message;
  return Object.assign(new UserError(errorKey, data.message), {
    code: data.code,
    statusText: data.statusText,
    data: data.data
  });
}

const readProErrorRetryable = (headers: unknown): boolean | undefined => {
  if (typeof headers !== 'object' || headers === null) return undefined;
  const raw = (() => {
    if ('get' in headers && typeof headers.get === 'function') {
      return headers.get(FASTGPT_ERROR_RETRYABLE_HEADER);
    }
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === FASTGPT_ERROR_RETRYABLE_HEADER) {
        return value;
      }
    }
    return undefined;
  })();
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : undefined;
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  return undefined;
};

/** 仅在内部响应显式携带有效重试标记时透传给调用方，缺少标记时保持原载荷结构。 */
const attachProErrorRetryable = (data: unknown, headers: unknown) => {
  const retryable = readProErrorRetryable(headers);
  if (retryable === undefined || typeof data !== 'object' || data === null || Array.isArray(data)) {
    return data;
  }
  return { ...data, retryable };
};

/**
 * 将 Pro 服务的业务错误转换为 FastGPT 服务端统一可处理的错误类型。
 */
function checkRes(data: ResponseDataType, headers?: unknown) {
  if (data === undefined) {
    logger.error('Plus request response is empty', { data });
    return Promise.reject('服务器异常');
  } else if (data?.code && (data.code < 200 || data.code >= 400)) {
    if (data.errorType === 'UserError') return Promise.reject(parseProUserError(data));
    return Promise.reject(attachProErrorRetryable(data, headers));
  }
  return data.data;
}

/**
 * 将 Axios 错误转换为 Pro 服务响应中的业务错误，保留原有错误结构供调用方处理。
 */
function responseError(err: any) {
  if (!err) {
    return Promise.reject({ message: '未知错误' });
  }
  if (typeof err === 'string') {
    return Promise.reject({ message: err });
  }

  if (err?.response?.data) {
    if (err.response.data.errorType === 'UserError') {
      return Promise.reject(parseProUserError(err.response.data));
    }
    return Promise.reject(attachProErrorRetryable(err.response.data, err.response.headers));
  }
  return Promise.reject(err);
}

/**
 * 校验 FastGPT 主服务访问 Pro 服务的内部请求配置，并阻止绝对 URL 形成高权限 SSRF。
 */
const assertInternalProRequestConfig = ({ url }: { url?: string }) => {
  if (!FastGPTProUrl) {
    logger.warn('FastGPT Pro API is not configured', { url });
    throw new UserError('The request was denied...');
  }
  if (!serviceEnv.PRO_TOKEN) {
    logger.error('FastGPT Pro token is not configured', { url });
    throw new UserError('FastGPT Pro token is not configured');
  }

  assertRelativePath(url, 'plusRequest');
};

const instance = createProxyAxios(
  {
    timeout: 60000,
    headers: {
      'content-type': 'application/json',
      'Cache-Control': 'no-cache',
      [FASTGPT_PRO_TOKEN_HEADER]: serviceEnv.PRO_TOKEN
    }
  },
  false
);

instance.interceptors.request.use(requestStart, (err) => Promise.reject(err));
instance.interceptors.response.use(
  (response) => response,
  (err) => Promise.reject(err)
);

export function request({
  url,
  data = {},
  config = {},
  method
}: {
  url: string;
  data?: any;
  config?: ConfigType;
  method: Method;
}): any {
  try {
    assertInternalProRequestConfig({ url });
  } catch (err) {
    return Promise.reject(err);
  }

  for (const key in data) {
    if (data[key] === null || data[key] === undefined) {
      delete data[key];
    }
  }

  return instance
    .request({
      baseURL: FastGPTProUrl,
      url,
      method,
      data: ['POST', 'PUT'].includes(method) ? data : null,
      params: !['POST', 'PUT'].includes(method) ? data : null,
      ...config
    })
    .then((res) => checkRes(res.data, res.headers))
    .catch((err) => responseError(err));
}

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

/**
 * 转发需要保留完整 Axios 响应的 Pro 接口，例如外链平台回调。
 */
export const plusRequest = (config: AxiosRequestConfig) => {
  try {
    assertInternalProRequestConfig({ url: config.url });
  } catch (err) {
    return Promise.reject(err);
  }
  return instance.request({
    ...config,
    baseURL: FastGPTProUrl
  });
};
