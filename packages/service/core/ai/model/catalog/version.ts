import type { AIModelCatalogScope } from '@fastgpt/dal/db/repos/aiModelCatalog/repo.type';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { systemVersionCache } from '@fastgpt/dal/redis/caches';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { SystemCacheKeyEnum } from '../../../../common/cache/type';
import { getLogger, LogCategories } from '../../../../common/logger';

export const CATALOG_CACHE_MAX_AGE_MS = 30 * 60 * 1000;

/** Redis 长期故障时限制待补发队列上限，避免极端多租户写入导致内存无界增长（超限作用域由 TTL 兜底）。 */
const MAX_PENDING_REFRESHES = 1000;

type CatalogVersionMutationListener = (scope: AIModelCatalogScope) => void;

let pendingTokenSeq = 0;
const pendingRefreshes = new Map<string, number>();
const flushingRefreshes = new Map<string, Promise<void>>();
const mutationListeners = new Set<CatalogVersionMutationListener>();

const getScopeKey = (scope: AIModelCatalogScope) =>
  scope.scope === ModelScopeEnum.system ? 'system' : `team:${normalizeEntityId(scope.teamId)}`;

const getVersionCacheArgs = (scope: AIModelCatalogScope) =>
  scope.scope === ModelScopeEnum.system
    ? { key: SystemCacheKeyEnum.aiModelCatalog }
    : { key: SystemCacheKeyEnum.aiModelCatalog, id: normalizeEntityId(scope.teamId) };

const getCatalogLogger = (scope: AIModelCatalogScope) =>
  getLogger(
    scope.scope === ModelScopeEnum.system
      ? LogCategories.MODULE.AI.CONFIG
      : LogCategories.MODULE.AI.MODEL
  );

const recordPendingRefresh = (scopeKey: string) => {
  const token = ++pendingTokenSeq;
  if (!pendingRefreshes.has(scopeKey) && pendingRefreshes.size >= MAX_PENDING_REFRESHES) {
    const oldestKey = pendingRefreshes.keys().next().value;
    if (oldestKey !== undefined) {
      pendingRefreshes.delete(oldestKey);
    }
  }
  pendingRefreshes.set(scopeKey, token);
  return token;
};

/** 合并同作用域的并发补发请求，避免 Redis 恢复瞬间大量并发读触发重复 SET。 */
const flushPendingRefresh = async (scope: AIModelCatalogScope): Promise<void> => {
  const scopeKey = getScopeKey(scope);
  const existing = flushingRefreshes.get(scopeKey);
  if (existing) return existing;

  const token = pendingRefreshes.get(scopeKey);
  if (token === undefined) return;

  const promise = systemVersionCache
    .refresh(getVersionCacheArgs(scope))
    .then(() => {
      if (pendingRefreshes.get(scopeKey) === token) {
        pendingRefreshes.delete(scopeKey);
      }
    })
    .finally(() => {
      if (flushingRefreshes.get(scopeKey) === promise) {
        flushingRefreshes.delete(scopeKey);
      }
    });
  flushingRefreshes.set(scopeKey, promise);
  return promise;
};

/** 在后台单飞触发待补发的 Redis 刷新，绝不阻塞读路径回源数据库；若期间有新写入则自动续发。 */
const triggerPendingRefresh = (scope: AIModelCatalogScope): void => {
  const scopeKey = getScopeKey(scope);
  if (!pendingRefreshes.has(scopeKey) || flushingRefreshes.has(scopeKey)) return;

  void flushPendingRefresh(scope)
    .then(() => {
      if (pendingRefreshes.has(scopeKey)) {
        triggerPendingRefresh(scope);
      }
    })
    .catch((error) => {
      getCatalogLogger(scope)?.warn('Model catalog Redis version retry failed', {
        scope: scopeKey,
        error
      });
    });
};

/** 供上层内存缓存订阅本地写提交事件，保持 version → cache 严格单向依赖。 */
export const subscribeCatalogVersionMutation = (listener: CatalogVersionMutationListener) => {
  mutationListeners.add(listener);
  return () => {
    mutationListeners.delete(listener);
  };
};

export const clearCatalogVersionState = (scope?: ModelScopeEnum) => {
  if (!scope) {
    pendingRefreshes.clear();
    flushingRefreshes.clear();
    return;
  }
  const prefix = scope === ModelScopeEnum.system ? 'system' : 'team:';
  for (const key of Array.from(pendingRefreshes.keys())) {
    if (key === prefix || key.startsWith(prefix)) {
      pendingRefreshes.delete(key);
    }
  }
  for (const key of Array.from(flushingRefreshes.keys())) {
    if (key === prefix || key.startsWith(prefix)) {
      flushingRefreshes.delete(key);
    }
  }
};

/**
 * 在数据库写入提交后同步通知本进程缓存失效并刷新 Redis 版本。
 * Redis 瞬时故障仅保留待补发标记并打告警，不把已提交的数据库写入误报为失败。
 */
export const refreshModelCatalogVersion = async (scope: AIModelCatalogScope): Promise<void> => {
  for (const listener of mutationListeners) {
    listener(scope);
  }

  const scopeKey = getScopeKey(scope);
  recordPendingRefresh(scopeKey);

  try {
    while (pendingRefreshes.has(scopeKey)) {
      await flushPendingRefresh(scope);
    }
  } catch (error) {
    getCatalogLogger(scope)?.warn('Model catalog Redis version refresh failed', {
      scope: scopeKey,
      error
    });
  }
};

/**
 * 尽力读取指定作用域的 Redis 目录版本；不可用时降级返回 undefined，由内存缓存 TTL 兜底刷新。
 * 若本进程存在待补发的失效通知，改为后台异步单飞补发并立即返回 undefined，避免慢 Redis SET 占满读取预算。
 */
export const tryReadModelCatalogVersion = async (
  scope: AIModelCatalogScope
): Promise<string | undefined> => {
  const scopeKey = getScopeKey(scope);
  if (pendingRefreshes.has(scopeKey)) {
    triggerPendingRefresh(scope);
    return undefined;
  }
  try {
    return await systemVersionCache.getOrInitialize(getVersionCacheArgs(scope));
  } catch (error) {
    getCatalogLogger(scope)?.warn('Model catalog Redis version unavailable', {
      scope: scopeKey,
      error
    });
    return undefined;
  }
};
