import http from 'node:http';
import https from 'node:https';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { serverRequestBaseUrl } from '../../api/serverRequest';
import { getSafeHttpErrorFields } from '../../api/httpError';
import { serviceEnv } from '../../../env';
import { S3_ACCESS_LINK_ROUTES } from './constants';
import { normalizePathPrefix, resolveS3DownloadAliasFromUrl } from './url';

/** 本机回环请求的内部凭据头：仅当前服务进程可签发，外部请求无法伪造。 */
export const INTERNAL_LOOPBACK_HEADER = 'x-fastgpt-internal-loopback';

const getInternalLoopbackToken = () => {
  if (!global.fastgptInternalLoopbackToken) {
    global.fastgptInternalLoopbackToken = randomBytes(32).toString('hex');
  }
  return global.fastgptInternalLoopbackToken;
};

/**
 * 声明本进程托管 `/api/system/file/d` 下载路由。
 *
 * 只有 App 入口调用；Pro 等独立服务没有该路由，因此不声明，共享媒体读取器
 * 对其保持原有安全 URL 读取，避免把请求打到自身缺失的路由上。
 */
export const declareS3DownloadRouteHost = () => {
  global.fastgptHostsS3DownloadRoute = true;
};

/** 当前进程是否声明托管下载路由；决定共享读取器能否启用本机回环。 */
export const isS3DownloadRouteHost = () => global.fastgptHostsS3DownloadRoute === true;

/**
 * 回环请求的直连 Agent：生产实例的 axiosWithoutSSRF 在实例级注入了 ProxyAgent，
 * 而 compose 的 HOSTNAME=0.0.0.0 不在 NO_PROXY 内，仅 proxy:false 不足以绕开；
 * 必须显式覆盖 httpAgent/httpsAgent 才能真正留在本机，避免内部凭据头经过环境代理。
 */
const loopbackHttpAgent = new http.Agent({ keepAlive: true });
const loopbackHttpsAgent = new https.Agent({ keepAlive: true });

/** 本机回环请求的 axios 配置片段：直连、禁用代理、锁死 0 跳转。 */
export const getLoopbackRequestConfig = () => ({
  proxy: false as const,
  httpAgent: loopbackHttpAgent,
  httpsAgent: loopbackHttpsAgent,
  maxRedirects: 0
});

/**
 * 本实例签发的下载短链 → 锁死本机固定下载路由的回环地址。
 *
 * 未命中本实例短链规则（外链或同域名其它路径）返回 undefined，由调用方继续走
 * 完整 SSRF 拦截的 safe axios。命中后绝不使用用户 URL 的域名/IP：
 * 固定请求 `serverRequestBaseUrl + nextBasePath + /api/system/file/d/<alias>`，
 * 免疫 DNS rebinding、内网端口扫描与云元数据探测。
 */
export const buildSelfAliasLoopbackUrl = (url: string): string | undefined => {
  const signedAlias = resolveS3DownloadAliasFromUrl(url);
  if (!signedAlias) return undefined;

  return `${serverRequestBaseUrl}${normalizePathPrefix(serviceEnv.NEXT_PUBLIC_BASE_URL)}${
    S3_ACCESS_LINK_ROUTES.download
  }/${encodeURIComponent(signedAlias)}`;
};

/** 本机回环请求附带的服务端内部头。 */
export const getInternalLoopbackHeaders = () => ({
  [INTERNAL_LOOPBACK_HEADER]: getInternalLoopbackToken()
});

/** 校验路由收到的请求是否来自同进程的本机受控回环。 */
export const isInternalLoopbackRequest = (
  headers: Record<string, string | string[] | undefined>
) => {
  const received = headers[INTERNAL_LOOPBACK_HEADER];
  const expected = getInternalLoopbackToken();
  if (typeof received !== 'string' || received.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(received), Buffer.from(expected));
  } catch {
    return false;
  }
};

/**
 * HTTP 传输层异常（Axios 及其解压/流实现）会保留请求配置（含内部凭据头）。
 * 业务侧自己抛出的超时、大小限制等错误不含这些对象，必须原样抛出以保留语义。
 */
const isHttpTransportError = (error: unknown) => {
  if (typeof error !== 'object' || error === null) return false;
  return (
    ('isAxiosError' in error && error.isAxiosError === true) ||
    'config' in error ||
    'request' in error ||
    'response' in error
  );
};

/**
 * 回环下载异常收敛为仅含安全诊断字段的错误。
 *
 * 覆盖整个读取生命周期：建连失败、响应头异常、以及响应已返回后再报错的解压/读流失败。
 * 本地生成的超时、大小限制等业务错误原样返回，不改变上层判定。
 */
export const toSafeLoopbackError = (error: unknown) => {
  if (!isHttpTransportError(error)) return error;

  const fields = getSafeHttpErrorFields({ error, statusSource: 'responseOrDirect' });
  return new Error(`Self-alias loopback request failed: ${JSON.stringify(fields)}`);
};
