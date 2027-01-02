import { systemVersionCache } from '@fastgpt/dal/redis/caches';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { SystemCacheKeyEnum } from '../../../../common/cache/type';
import { getLogger, LogCategories } from '../../../../common/logger';
import { refreshModelCatalogVersion } from '../catalog/version';
import { preloadModelProviders } from './controller';

let loadedProviderVersion: string | undefined;
let providerReloadSeq = 0;
let inFlightProviderRefresh: { seq: number; promise: Promise<void> } | undefined;

const getProviderLogger = () => getLogger(LogCategories.MODULE.AI.CONFIG);

/**
 * 串行化本节点的 Provider 重载：
 * - 读路径（`forceNew = false`）复用正在进行的重载并在完成后校验目标版本；
 * - 写后刷新或版本继续前进时等待旧在途重载结束再启动新一轮，防止陈旧响应倒序覆盖 `global.ModelProviderRawCache` 与版本号。
 */
const runSerializedProviderReload = async ({
  targetVersion,
  forceNew = false
}: {
  targetVersion?: string;
  forceNew?: boolean;
}): Promise<number> => {
  if (inFlightProviderRefresh && !forceNew) {
    const existing = inFlightProviderRefresh;
    await existing.promise;
    if (
      targetVersion === undefined ||
      (loadedProviderVersion === targetVersion && global.ModelProviderRawCache !== undefined)
    ) {
      return existing.seq;
    }
  }

  while (inFlightProviderRefresh) {
    await inFlightProviderRefresh.promise.catch(() => undefined);
  }

  const seq = ++providerReloadSeq;
  const entry: { seq: number; promise: Promise<void> } = {
    seq,
    promise: Promise.resolve()
  };
  entry.promise = preloadModelProviders()
    .then(() => {
      if (seq === providerReloadSeq && targetVersion !== undefined) {
        loadedProviderVersion = targetVersion;
      }
    })
    .finally(() => {
      if (inFlightProviderRefresh === entry) {
        inFlightProviderRefresh = undefined;
      }
    });

  inFlightProviderRefresh = entry;
  await entry.promise;
  return seq;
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
    await runSerializedProviderReload({ targetVersion: remoteVersion });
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
 * 预设已在插件服务提交，本节点缓存重载或 Redis 刷新失败仅记录告警并留待后续读屏障重试，
 * 不把已成功的预设写入误报为失败或中断后续审计。
 */
export const refreshModelProvidersClusterCache = async (): Promise<void> => {
  let reloadSeq: number | undefined;
  try {
    reloadSeq = await runSerializedProviderReload({ forceNew: true });
  } catch (error) {
    loadedProviderVersion = undefined;
    getProviderLogger()?.warn(
      'Failed to reload local model providers after preset update; deferring to read barrier',
      { error }
    );
  }

  try {
    await systemVersionCache.refresh({ key: SystemCacheKeyEnum.aiModelProviders });
    const nextVersion = await systemVersionCache.getOrInitialize({
      key: SystemCacheKeyEnum.aiModelProviders
    });
    if (reloadSeq !== undefined && reloadSeq === providerReloadSeq) {
      loadedProviderVersion = nextVersion;
    }
  } catch (error) {
    getProviderLogger()?.warn('Failed to bump model provider Redis version', { error });
  }

  // 同步刷新系统模型目录版本，确保前端目录缓存获取更新后的提供商元数据。
  await refreshModelCatalogVersion({ scope: ModelScopeEnum.system });
};

export const resetModelProviderVersionStateForTest = () => {
  loadedProviderVersion = undefined;
  providerReloadSeq = 0;
  inFlightProviderRefresh = undefined;
};
