import { MARKETPLACE_PLUGIN_VERSION_HEADER } from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import {
  isPluginServerVersionCompatible,
  normalizePluginServerVersion,
  type PluginEnginesType
} from '@fastgpt/global/sdk/fastgpt-plugin';
import { DEFAULT_MARKETPLACE_LEGACY_PLUGIN_VERSION, marketplaceEnv } from '@/env';
import { getLogger, LogCategories } from '../logger';

const logger = getLogger(LogCategories.MODULE.API);

export type MarketplaceClientVersionContext =
  | { mode: 'all' }
  | { mode: 'legacy'; serverVersion: string }
  | { mode: 'versioned'; serverVersion: string };

type RequestWithHeaders = {
  headers?: Record<string, string | string[] | undefined>;
};

/**
 * 解析请求头 `x-fastgpt-plugin-version` 为三态兼容上下文：
 * - `*`：官网公开浏览，返回全量最新版本；
 * - 合法 SemVer：新版 FastGPT 代理，按版本匹配并保留不兼容插件元数据（compatible: false）；
 * - 缺失/空/非法：已发布老客户端或异常头，回退到历史基线版本（默认 1.3.2）并隐藏无兼容版本的插件。
 */
export const resolveMarketplaceClientCompatibility = (
  req?: RequestWithHeaders
): MarketplaceClientVersionContext => {
  const getLegacyBaselineVersion = (): string =>
    normalizePluginServerVersion(marketplaceEnv.MARKETPLACE_LEGACY_PLUGIN_VERSION) ??
    DEFAULT_MARKETPLACE_LEGACY_PLUGIN_VERSION;

  const rawHeader = req?.headers?.[MARKETPLACE_PLUGIN_VERSION_HEADER];
  const rawValue = (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader)?.trim();
  const legacyVersion = getLegacyBaselineVersion();

  if (!rawValue) {
    return { mode: 'legacy', serverVersion: legacyVersion };
  }

  if (rawValue === '*') {
    return { mode: 'all' };
  }

  const normalized = normalizePluginServerVersion(rawValue);
  if (normalized) {
    return { mode: 'versioned', serverVersion: normalized };
  }

  logger.warning('Invalid x-fastgpt-plugin-version header, falling back to legacy baseline', {
    rawVersion: rawValue,
    legacyVersion
  });
  return { mode: 'legacy', serverVersion: legacyVersion };
};

/**
 * 判断单条市场索引记录是否兼容当前客户端版本上下文（`all` 模式下恒兼容）。
 */
export const isMarketplaceIndexCompatible = ({
  engines,
  client
}: {
  engines?: PluginEnginesType;
  client: MarketplaceClientVersionContext;
}): boolean => {
  if (client.mode === 'all') {
    return true;
  }

  return isPluginServerVersionCompatible({
    serverVersion: client.serverVersion,
    range: engines?.pluginServer
  });
};

export type SelectedMarketplacePluginIndex<T extends { version: string; engines?: PluginEnginesType }> =
  {
    index: T;
    compatible: boolean;
    isLatestVersion: boolean;
    latestVersion: string;
  };

/**
 * 从同一插件按版本降序排列的索引列表中，依据客户端版本上下文挑选展示/下载目标版本。
 */
export const selectMarketplacePluginIndex = <
  T extends { version: string; engines?: PluginEnginesType }
>({
  sortedIndexes,
  client,
  includeIncompatibleInLegacy = false
}: {
  sortedIndexes: T[];
  client: MarketplaceClientVersionContext;
  includeIncompatibleInLegacy?: boolean;
}): SelectedMarketplacePluginIndex<T> | undefined => {
  if (sortedIndexes.length === 0) {
    return undefined;
  }

  const latestIndex = sortedIndexes[0];
  const latestVersion = latestIndex.version;

  if (client.mode === 'all') {
    return {
      index: latestIndex,
      compatible: true,
      isLatestVersion: true,
      latestVersion
    };
  }

  const matched = sortedIndexes.find((index) =>
    isMarketplaceIndexCompatible({ engines: index.engines, client })
  );
  if (matched) {
    return {
      index: matched,
      compatible: true,
      isLatestVersion: matched.version === latestVersion,
      latestVersion
    };
  }

  if (client.mode === 'legacy' && !includeIncompatibleInLegacy) {
    return undefined;
  }

  return {
    index: latestIndex,
    compatible: false,
    isLatestVersion: true,
    latestVersion
  };
};
