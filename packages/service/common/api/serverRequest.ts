import { SERVICE_LOCAL_HOST } from '../system/tools';
import { type Method, type InternalAxiosRequestConfig, type AxiosResponse } from 'axios';
import { createProxyAxios } from './axios';
import { getLogger, LogCategories } from '../logger';
import { assertRelativePath } from '../security/network';

const logger = getLogger(LogCategories.HTTP.ERROR);

type ConfigType = {
  headers?: { [key: string]: string };
  hold?: boolean;
  timeout?: number;
};
type ResponseDataType = {
  code: number;
  message: string;
  data: any;
};

/**
 * 请求开始
 */
function requestStart(config: InternalAxiosRequestConfig): InternalAxiosRequestConfig {
  return config;
}

/**
 * 请求成功,检查请求头
 */
function responseSuccess(response: AxiosResponse<ResponseDataType>) {
  return response;
}
/**
 * 响应数据检查
 */
function checkRes(data: ResponseDataType) {
  if (data === undefined) {
    logger.error('Server request response is empty', { data });
    return Promise.reject('服务器异常');
  } else if (data?.code && (data.code < 200 || data.code >= 400)) {
    return Promise.reject(data);
  }
  return data;
}

/**
 * 响应错误
 */
function responseError(err: any) {
  if (!err) {
    return Promise.reject({ message: '未知错误' });
  }
  if (typeof err === 'string') {
    return Promise.reject({ message: err });
  }

  if (err?.response?.data) {
    return Promise.reject(err?.response?.data);
  }
  return Promise.reject(err);
}

/* 创建请求实例 */
const instance = createProxyAxios(
  {
    timeout: 60000, // 超时时间
    headers: {
      'content-type': 'application/json',
      'Cache-Control': 'no-cache'
    }
  },
  false
);
export const serverRequestBaseUrl = `http://${SERVICE_LOCAL_HOST}`;

/* 请求拦截 */
instance.interceptors.request.use(requestStart, (err) => Promise.reject(err));
/* 响应拦截 */
instance.interceptors.response.use(responseSuccess, (err) => Promise.reject(err));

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
  // serverRequest 仅用于访问本机 NextJS API,SSRF 拦截已被显式关闭。
  // 强制要求相对路径,防止调用方传入绝对 URL 覆盖 baseURL 形成 SSRF。
  try {
    assertRelativePath(url, 'serverRequest');
  } catch (err) {
    return Promise.reject(err);
  }

  /* 去空 */
  for (const key in data) {
    if (data[key] === null || data[key] === undefined) {
      delete data[key];
    }
  }

  return instance
    .request({
      baseURL: serverRequestBaseUrl,
      url,
      method,
      data: ['POST', 'PUT'].includes(method) ? data : undefined,
      params: !['POST', 'PUT'].includes(method) ? data : undefined,
      ...config // custom config
    })
    .then((res) => checkRes(res.data))
    .catch((err) => responseError(err));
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
