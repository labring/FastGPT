import { systemVersionCache } from '@fastgpt/dal/redis/caches';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { SystemCacheKeyEnum } from '../../../../common/cache/type';
import { getLogger, LogCategories } from '../../../../common/logger';
import { refreshModelCatalogVersion } from '../catalog/version';
import { preloadModelProviders } from './controller';

let loadedProviderVersion: string | undefined;
let inFlightProviderRefresh: Promise<void> | undefined;

const getProviderLogger = () => getLogger(LogCategories.MODULE.AI.CONFIG);

const runSingleFlightProviderReload = async (targetVersion?: string): Promise<void> => {
  if (!inFlightProviderRefresh) {
    inFlightProviderRefresh = preloadModelProviders()
      .then(() => {
        if (targetVersion !== undefined) {
          loadedProviderVersion = targetVersion;
        }
      })
      .finally(() => {
        inFlightProviderRefresh = undefined;
      });
  }
  await inFlightProviderRefresh;
};

/**
 * 校验本节点 Provider 元数据缓存是否与 Redis 版本一致；多副本场景下当其他副本更新了模型预设时，
 * 当前副本在下次读取 Provider 前自动单飞重拉最新列表，Redis 故障时降级保留本地缓存。
 */
export const ensureFreshModelProviders = async (): Promise<string | undefined> => {
  let remoteVersion: string | undefined;
  try {
    remoteVersion = await systemVersionCache.getOrInitialize({
      key: SystemCacheKeyEnum.aiModelProviders
    });
  } catch (error) {
    getProviderLogger()?.warn('Model provider Redis version unavailable', { error });
  }

  const needsReload =
    global.ModelProviderRawCache === undefined ||
    (remoteVersion !== undefined && remoteVersion !== loadedProviderVersion);

  if (!needsReload) {
    return loadedProviderVersion ?? remoteVersion;
  }

  try {
    await runSingleFlightProviderReload(remoteVersion);
  } catch (error) {
    // 已有本地缓存时降级保留旧数据；冷启动无缓存时向上抛错。
    if (global.ModelProviderRawCache === undefined) {
      throw error;
    }
    getProviderLogger()?.warn('Failed to refresh model providers cache; keeping stale snapshot', {
      error
    });
  }

  return loadedProviderVersion ?? remoteVersion;
};

/**
 * 模型预设热更新提交后刷新本节点 Provider 缓存，并递增 Redis 版本号通知集群其他副本。
 * Redis 刷新失败仅记录告警，不将已成功的预设写入误报为失败。
 */
export const refreshModelProvidersClusterCache = async (): Promise<void> => {
  await preloadModelProviders();

  try {
    await systemVersionCache.refresh({ key: SystemCacheKeyEnum.aiModelProviders });
    loadedProviderVersion = await systemVersionCache.getOrInitialize({
      key: SystemCacheKeyEnum.aiModelProviders
    });
  } catch (error) {
    getProviderLogger()?.warn('Failed to bump model provider Redis version', { error });
  }

  // 同步刷新系统模型目录版本，确保前端目录缓存获取更新后的提供商元数据。
  await refreshModelCatalogVersion({ scope: ModelScopeEnum.system });
};

export const resetModelProviderVersionStateForTest = () => {
  loadedProviderVersion = undefined;
  inFlightProviderRefresh = undefined;
};
