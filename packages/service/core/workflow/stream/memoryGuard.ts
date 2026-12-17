import { hasSeparateStreamRedisRuntime } from '@fastgpt/dal/redis/runtime/connection';
import { workflowStreamStore, type WorkflowStreamStore } from '@fastgpt/dal/redis/workflow/stream';
import { ensureStreamRedisRuntimeConfigured } from '../../../common/db/dalRuntime';
import { getLogger, LogCategories } from '../../../common/logger';
import { serviceEnv } from '../../../env';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);

export const WORKFLOW_STREAM_SHARED_MAXMEMORY_RATIO = 0.5;
export const WORKFLOW_STREAM_SEPARATE_MAXMEMORY_RATIO = 0.85;
export const WORKFLOW_STREAM_UNBOUNDED_MAX_BYTES = 1024 * 1024 * 1024;
export const WORKFLOW_STREAM_SHARED_UNBOUNDED_MAX_BYTES = 4 * 1024 * 1024 * 1024;
export const WORKFLOW_STREAM_MEMORY_CHECK_INTERVAL_MS = 5_000;
export const WORKFLOW_STREAM_MEMORY_CACHE_MAX_STALE_MS = 30_000;

export type WorkflowStreamMemoryPressureStatus = {
  blocked: boolean;
  usedMemory?: number;
  maxMemory?: number;
  thresholdRatio?: number;
  absoluteBytesLimit?: number;
  separateStreamRedis: boolean;
};

let cachedStatus: (WorkflowStreamMemoryPressureStatus & { checkedAt: number }) | undefined;
let inFlightCheck: Promise<WorkflowStreamMemoryPressureStatus> | undefined;
let lastLoggedBlocked: boolean | undefined;

const logTransition = (status: WorkflowStreamMemoryPressureStatus) => {
  if (lastLoggedBlocked === status.blocked) return;
  const usageRatio =
    status.maxMemory && status.maxMemory > 0 && status.usedMemory !== undefined
      ? Number((status.usedMemory / status.maxMemory).toFixed(4))
      : undefined;
  if (status.blocked) {
    lastLoggedBlocked = true;
    logger.warn(
      'Stream Redis memory watermark reached; falling back new workflow realtime runs to local Pod execution',
      { ...status, usageRatio }
    );
    return;
  }
  const hadBlocked = lastLoggedBlocked === true;
  lastLoggedBlocked = false;
  if (hadBlocked) {
    logger.info(
      'Stream Redis memory watermark recovered; resuming BullMQ workflow realtime dispatch',
      {
        usedMemory: status.usedMemory,
        maxMemory: status.maxMemory,
        usageRatio,
        separateStreamRedis: status.separateStreamRedis
      }
    );
  }
};

/**
 * 评估流式 Redis 内存水位（护栏 ②）：
 * 共享默认 Redis 50%（`maxmemory=0` 兜底 4 GiB）、独立 `STREAM_REDIS_URL` 85%（兜底 1 GiB，可配 `STREAM_REDIS_UNBOUNDED_MAX_BYTES`）；
 * 命中后自动降级本机 API Pod 直跑；5s 单飞缓存，探测持续失败 30s 自动 fail-open。
 */
export const checkWorkflowStreamRedisMemoryPressure = async ({
  store = workflowStreamStore,
  separateStreamRedis,
  sharedRatio = WORKFLOW_STREAM_SHARED_MAXMEMORY_RATIO,
  separateRatio = WORKFLOW_STREAM_SEPARATE_MAXMEMORY_RATIO,
  unboundedMaxBytes,
  cacheIntervalMs = WORKFLOW_STREAM_MEMORY_CHECK_INTERVAL_MS,
  maxStaleMs = WORKFLOW_STREAM_MEMORY_CACHE_MAX_STALE_MS,
  bypassCache = false
}: {
  store?: Pick<WorkflowStreamStore, 'getMemoryInfo'>;
  separateStreamRedis?: boolean;
  sharedRatio?: number;
  separateRatio?: number;
  unboundedMaxBytes?: number;
  cacheIntervalMs?: number;
  maxStaleMs?: number;
  bypassCache?: boolean;
} = {}): Promise<WorkflowStreamMemoryPressureStatus> => {
  if (store === workflowStreamStore) ensureStreamRedisRuntimeConfigured();
  const isSeparate = separateStreamRedis ?? hasSeparateStreamRedisRuntime();
  const maxBytesLimit =
    unboundedMaxBytes ??
    serviceEnv.STREAM_REDIS_UNBOUNDED_MAX_BYTES ??
    (isSeparate ? WORKFLOW_STREAM_UNBOUNDED_MAX_BYTES : WORKFLOW_STREAM_SHARED_UNBOUNDED_MAX_BYTES);

  if (!bypassCache && cachedStatus && Date.now() - cachedStatus.checkedAt < cacheIntervalMs) {
    return cachedStatus;
  }
  if (!bypassCache && inFlightCheck) return inFlightCheck;

  const runCheck = async (): Promise<WorkflowStreamMemoryPressureStatus> => {
    try {
      const { usedMemory, maxMemory } = await store.getMemoryInfo();
      const thresholdRatio = isSeparate ? separateRatio : sharedRatio;
      const hasMax = typeof maxMemory === 'number' && maxMemory > 0;
      const appliedAbsoluteLimit = !hasMax && maxBytesLimit > 0 ? maxBytesLimit : undefined;
      const blocked =
        typeof usedMemory === 'number' &&
        (hasMax
          ? usedMemory / maxMemory >= thresholdRatio
          : appliedAbsoluteLimit !== undefined && usedMemory >= appliedAbsoluteLimit);

      const status = {
        checkedAt: Date.now(),
        blocked,
        usedMemory,
        maxMemory,
        thresholdRatio: hasMax ? thresholdRatio : undefined,
        absoluteBytesLimit: appliedAbsoluteLimit,
        separateStreamRedis: isSeparate
      };
      if (!bypassCache) cachedStatus = status;
      logTransition(status);
      return status;
    } catch (error) {
      logger.warn('Failed to inspect Stream Redis memory watermark', {
        separateStreamRedis: isSeparate,
        error
      });
      if (!bypassCache && cachedStatus && Date.now() - cachedStatus.checkedAt < maxStaleMs) {
        return cachedStatus;
      }
      if (!bypassCache) cachedStatus = undefined;
      return { blocked: false, separateStreamRedis: isSeparate };
    }
  };

  if (bypassCache) return runCheck();
  const promise = runCheck().finally(() => {
    if (inFlightCheck === promise) inFlightCheck = undefined;
  });
  inFlightCheck = promise;
  return promise;
};

export const resetWorkflowStreamMemoryGuardForTest = () => {
  cachedStatus = undefined;
  inFlightCheck = undefined;
  lastLoggedBlocked = undefined;
};
