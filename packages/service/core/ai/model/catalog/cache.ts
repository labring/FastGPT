import type { AIModelCatalogScope } from '@fastgpt/dal/db/repos/aiModelCatalog/repo.type';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { withTimeout } from '@fastgpt/global/common/system/utils';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { SimpleLRUCache } from '../../../../common/cache/simpleLru';
import { getLogger, LogCategories } from '../../../../common/logger';
import { formatDbModelToRuntimeModel } from '../runtime';
import { readModelCatalogSnapshot } from './entity';
import { createModelHandle, type ModelHandle } from './handle';
import {
  CATALOG_CACHE_MAX_AGE_MS,
  clearCatalogVersionState,
  subscribeCatalogVersionMutation,
  tryReadModelCatalogVersion
} from './version';

const TEAM_CACHE_CAPACITY = 1000;
const CATALOG_REFRESH_TIMEOUT_MS = 5000;

export type InFlightCatalogLoad<T> = {
  promise: Promise<T>;
  stale: boolean;
};

type SystemCacheEntry = {
  handle: ModelHandle;
  version?: string;
  stale: boolean;
  expiresAt: number;
};

type TeamCacheEntry = {
  handle: ModelHandle;
  version?: string;
  stale: boolean;
  systemHandle: ModelHandle;
  expiresAt: number;
};

// 容量上限控制内存占用，defaultTTL 设为 Infinity 保留过期条目供 DB 异常降级，刷新时机由 entry.expiresAt 控制。
const teamHandles = new SimpleLRUCache<string, TeamCacheEntry>(TEAM_CACHE_CAPACITY, Infinity);
const teamLoads = new Map<string, InFlightCatalogLoad<ModelHandle>>();

let systemCache: SystemCacheEntry | undefined;
let systemInFlightLoad: InFlightCatalogLoad<void> | undefined;

// 订阅本地写提交事件：仅标记已缓存条目与在途加载失效，不引入按 teamId 增长的无界 Map。
subscribeCatalogVersionMutation((scope) => {
  if (scope.scope === ModelScopeEnum.system) {
    if (systemCache) systemCache.stale = true;
    if (systemInFlightLoad) systemInFlightLoad.stale = true;
    return;
  }
  const normalizedTeamId = normalizeEntityId(scope.teamId);
  const cachedTeam = teamHandles.get(normalizedTeamId);
  if (cachedTeam) cachedTeam.stale = true;
  const inFlightTeam = teamLoads.get(normalizedTeamId);
  if (inFlightTeam) inFlightTeam.stale = true;
});

/**
 * 通用的“Redis 版本校验 + 单飞重载 + 5 秒超时 + 旧快照降级”状态机，供系统与团队目录共用。
 * 在途加载失败时直接向并发等待者透传，避免 DB 异常期间出现紧循环重试风暴。
 */
export const runVersionedCatalogRefresh = async <T>({
  context,
  timeoutMessage,
  getCached,
  isFresh,
  getInFlight,
  startLoad,
  onFallback,
  getSharedRefresh,
  setSharedRefresh
}: {
  context: AIModelCatalogScope;
  timeoutMessage: string;
  getCached: () => T | undefined;
  isFresh: (requiredVersion: string | undefined) => boolean;
  getInFlight: () => InFlightCatalogLoad<unknown> | undefined;
  startLoad: (requiredVersion: string | undefined) => Promise<T>;
  onFallback: (error: unknown, fallback: T) => void;
  getSharedRefresh?: () => Promise<T> | undefined;
  setSharedRefresh?: (promise: Promise<T> | undefined) => void;
}): Promise<T> => {
  const refresh = async (): Promise<T> => {
    while (true) {
      const requiredVersion = await tryReadModelCatalogVersion(context);
      if (isFresh(requiredVersion)) {
        return getCached()!;
      }

      const inFlight = getInFlight();
      if (inFlight) {
        await inFlight.promise;
        if (isFresh(requiredVersion)) {
          return getCached()!;
        }
        continue;
      }

      const loaded = await startLoad(requiredVersion);
      if (isFresh(requiredVersion)) {
        return loaded;
      }
    }
  };

  let refreshPromise = getSharedRefresh?.();
  if (!refreshPromise) {
    refreshPromise = refresh().finally(() => {
      if (getSharedRefresh?.() === refreshPromise) {
        setSharedRefresh?.(undefined);
      }
    });
    setSharedRefresh?.(refreshPromise);
  }

  try {
    return await withTimeout({
      promise: refreshPromise,
      timeoutMs: CATALOG_REFRESH_TIMEOUT_MS,
      timeoutMessage
    });
  } catch (error) {
    const fallback = getCached();
    if (fallback !== undefined) {
      onFallback(error, fallback);
      return fallback;
    }
    throw error;
  }
};

/** 清理本进程的团队快照并标记在途加载失效；跨实例一致性由 Redis 目录版本与兜底 TTL 保证。 */
export const invalidateTeamModelCatalog = (teamId: string) => {
  const normalizedTeamId = normalizeEntityId(teamId);
  const inFlight = teamLoads.get(normalizedTeamId);
  if (inFlight) inFlight.stale = true;
  teamHandles.delete(normalizedTeamId);
};

/** 清理全部团队快照，仅用于独立运行环境或测试重置。 */
export const clearTeamModelCatalogCache = () => {
  clearCatalogVersionState(ModelScopeEnum.team);
  teamHandles.clear();
};

/**
 * 聚合系统快照与一个团队的模型。读取前通过 Redis 版本校验进程内缓存，
 * 仅在版本变化、系统目录更新或 TTL 过期时回源数据库快照读取，不依赖 Mongo linearizable 读或跨团队扫描。
 */
export const getScopedTeamModelHandle = async ({
  teamId,
  systemHandle
}: {
  teamId: string;
  systemHandle: ModelHandle;
}): Promise<ModelHandle> => {
  const normalizedTeamId = normalizeEntityId(teamId);
  const context = { scope: ModelScopeEnum.team, teamId: normalizedTeamId } as const;

  return runVersionedCatalogRefresh({
    context,
    timeoutMessage: 'Team model catalog refresh timed out',
    getCached: () => teamHandles.get(normalizedTeamId)?.handle,
    isFresh: (requiredVersion) => {
      const cached = teamHandles.get(normalizedTeamId);
      return (
        !!cached &&
        !cached.stale &&
        cached.systemHandle === systemHandle &&
        (requiredVersion === undefined || cached.version === requiredVersion) &&
        cached.expiresAt > Date.now()
      );
    },
    getInFlight: () => teamLoads.get(normalizedTeamId),
    startLoad: (requiredVersion) => {
      const entry: InFlightCatalogLoad<ModelHandle> = {
        stale: false,
        promise: Promise.resolve(systemHandle)
      };
      entry.promise = (async () => {
        const { models } = await readModelCatalogSnapshot(context);
        const teamModels = models.map((model) =>
          formatDbModelToRuntimeModel(model, { fallbackProvider: true })
        );
        const teamRuntimeVersion = hashStr(
          JSON.stringify(teamModels.map(({ sortOrder: _sortOrder, ...model }) => model))
        );
        const handle = createModelHandle({
          models: [...systemHandle.getSystemModels(), ...teamModels],
          defaultModels: systemHandle.defaultModels,
          configuredDefaultModelIds: systemHandle.configuredDefaultModelIds,
          revision: systemHandle.revision,
          version: `${systemHandle.version}:team:${normalizedTeamId}:${teamRuntimeVersion}`
        });
        teamHandles.set(normalizedTeamId, {
          handle,
          version: requiredVersion,
          stale: entry.stale,
          systemHandle,
          expiresAt: Date.now() + CATALOG_CACHE_MAX_AGE_MS
        });
        return handle;
      })().finally(() => {
        if (teamLoads.get(normalizedTeamId) === entry) {
          teamLoads.delete(normalizedTeamId);
        }
      });
      teamLoads.set(normalizedTeamId, entry);
      return entry.promise;
    },
    onFallback: (error) => {
      getLogger(LogCategories.MODULE.AI.MODEL).warn(
        'Using local team model catalog after refresh failure',
        {
          error,
          teamId: normalizedTeamId,
          version: teamHandles.get(normalizedTeamId)?.version
        }
      );
    }
  });
};

/** 目录加载器内部读取已发布快照；业务入口必须先通过 Redis 版本校验。 */
export const getCachedSystemModelHandle = () => systemCache?.handle;

export const getSystemInFlightLoad = () => systemInFlightLoad;

export const setSystemInFlightLoad = (entry: InFlightCatalogLoad<void> | undefined) => {
  systemInFlightLoad = entry;
};

/** 判断进程内系统模型缓存是否对目标 Redis 版本仍然有效。 */
export const isSystemModelCacheFresh = (requiredVersion: string | undefined): boolean => {
  if (!systemCache || systemCache.stale) return false;
  if (systemCache.expiresAt <= Date.now()) return false;
  if (requiredVersion !== undefined && systemCache.version !== requiredVersion) return false;
  return true;
};

/** 发布系统快照（或传 undefined 清空缓存）；由目录加载器与测试夹具统一调用。 */
export const publishSystemModelHandle = (
  handle: ModelHandle | undefined,
  options?: { version?: string; stale?: boolean }
) => {
  if (!handle) {
    systemCache = undefined;
    return;
  }
  systemCache = {
    handle,
    version: options?.version,
    stale: options?.stale ?? false,
    expiresAt: Date.now() + CATALOG_CACHE_MAX_AGE_MS
  };
};
