import {
  isPluginServerVersionCompatible,
  normalizePluginServerVersion,
  type PluginEnginesType
} from '@fastgpt/global/sdk/fastgpt-plugin';
import { serviceEnv } from '../../env';
import { pluginClient } from './index';

const SUCCESS_CACHE_TTL_MS = 60 * 1000;
const FAILURE_CACHE_TTL_MS = 10 * 1000;
const FETCH_TIMEOUT_MS = 3 * 1000;

type CachedPluginServerVersion = {
  baseUrl: string;
  version: string | undefined;
  expiresAt: number;
};

let cachedVersion: CachedPluginServerVersion | undefined;
let inflightRequest:
  | {
      token: symbol;
      baseUrl: string;
      promise: Promise<string | undefined>;
    }
  | undefined;

/**
 * 获取当前连接的 fastgpt-plugin 服务端规范化版本号：
 * - 通过 `getPluginServiceFeatures` 读取（3s 超时）；
 * - 成功缓存 60s，失败或老服务端未返回版本短缓存 10s；
 * - 并发请求共享同一 in-flight Promise，PLUGIN_BASE_URL 变更立即失效。
 */
export const getPluginServerVersion = async (): Promise<string | undefined> => {
  const baseUrl = serviceEnv.PLUGIN_BASE_URL;
  if (!baseUrl) {
    return undefined;
  }

  const now = Date.now();
  if (cachedVersion && cachedVersion.baseUrl === baseUrl && cachedVersion.expiresAt > now) {
    return cachedVersion.version;
  }

  if (inflightRequest && inflightRequest.baseUrl === baseUrl) {
    return inflightRequest.promise;
  }

  const requestToken = Symbol('plugin-server-version');
  const requestPromise = (async () => {
    try {
      const features = await pluginClient.getPluginServiceFeatures({
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });
      const rawVersion =
        features && typeof features === 'object' && 'version' in features
          ? features.version
          : undefined;
      const normalized =
        typeof rawVersion === 'string' ? normalizePluginServerVersion(rawVersion) : undefined;
      cachedVersion = {
        baseUrl,
        version: normalized,
        expiresAt: Date.now() + (normalized ? SUCCESS_CACHE_TTL_MS : FAILURE_CACHE_TTL_MS)
      };
      return normalized;
    } catch {
      cachedVersion = {
        baseUrl,
        version: undefined,
        expiresAt: Date.now() + FAILURE_CACHE_TTL_MS
      };
      return undefined;
    } finally {
      if (inflightRequest?.token === requestToken) {
        inflightRequest = undefined;
      }
    }
  })();

  inflightRequest = {
    token: requestToken,
    baseUrl,
    promise: requestPromise
  };

  return requestPromise;
};

/**
 * 判断已安装插件与当前 fastgpt-plugin 服务版本的兼容性：
 * - 未声明 `engines.pluginServer` 视为全版本兼容；
 * - 未探测到服务版本（老版服务端或瞬时不可达）保守视为兼容，避免误伤已有插件。
 */
export const isInstalledPluginCompatible = ({
  engines,
  serverVersion
}: {
  engines?: PluginEnginesType;
  serverVersion?: string;
}): boolean => {
  const requiredRange = engines?.pluginServer?.trim();
  if (!requiredRange || !serverVersion) {
    return true;
  }

  return isPluginServerVersionCompatible({
    serverVersion,
    range: requiredRange
  });
};
