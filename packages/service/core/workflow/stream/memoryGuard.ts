import { hasSeparateStreamRedisRuntime } from '@fastgpt/dal/redis/runtime/connection';
import { workflowStreamStore, type WorkflowStreamStore } from '@fastgpt/dal/redis/workflow/stream';
import { ensureStreamRedisRuntimeConfigured } from '../../../common/db/dalRuntime';
import { getLogger, LogCategories } from '../../../common/logger';
import { serviceEnv } from '../../../env';
import { WorkflowServiceUnavailableError } from '../transport/errors';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);

/** 共享默认 Redis 时的内存水位拒新比例阈值（50%）。 */
export const WORKFLOW_STREAM_SHARED_MAXMEMORY_RATIO = 0.5;
/** 独立 `STREAM_REDIS_URL` 时的内存水位拒新比例阈值（75%）。 */
export const WORKFLOW_STREAM_SEPARATE_MAXMEMORY_RATIO = 0.75;
/** 独立流式 Redis 未配置 `maxmemory`（返回 0）时的默认绝对字节兜底阈值（1 GiB）。 */
export const WORKFLOW_STREAM_UNBOUNDED_MAX_BYTES = 1024 * 1024 * 1024;
/** 共享默认 Redis 未配置 `maxmemory`（返回 0）时的默认绝对字节兜底阈值（4 GiB），避免误伤已有非流式缓存的存量部署。 */
export const WORKFLOW_STREAM_SHARED_UNBOUNDED_MAX_BYTES = 4 * 1024 * 1024 * 1024;
/** `INFO MEMORY` 探测结果缓存窗口（毫秒），避免高频入队压垮 Redis。 */
export const WORKFLOW_STREAM_MEMORY_CHECK_INTERVAL_MS = 5_000;
/** `INFO MEMORY` 持续异常时允许沿用旧缓存的最长宽限期（30s），超期后自动 fail-open 防节点永久锁死 503。 */
export const WORKFLOW_STREAM_MEMORY_CACHE_MAX_STALE_MS = 30_000;

export type WorkflowStreamMemoryPressureStatus = {
  blocked: boolean;
  usedMemory?: number;
  maxMemory?: number;
  thresholdRatio?: number;
  absoluteBytesLimit?: number;
  separateStreamRedis: boolean;
};

type CachedMemoryStatus = WorkflowStreamMemoryPressureStatus & {
  checkedAt: number;
};

let cachedStatus: CachedMemoryStatus | undefined;
let inFlightCheck: Promise<WorkflowStreamMemoryPressureStatus> | undefined;
let lastLoggedBlocked: boolean | undefined;

const logMemoryPressureTransition = (status: WorkflowStreamMemoryPressureStatus) => {
  if (lastLoggedBlocked === status.blocked) return;

  const usageRatio =
    status.maxMemory && status.maxMemory > 0 && status.usedMemory !== undefined
      ? Number((status.usedMemory / status.maxMemory).toFixed(4))
      : undefined;

  if (status.blocked) {
    lastLoggedBlocked = true;
    logger.warn('Rejecting new workflow realtime runs due to Stream Redis memory watermark', {
      usedMemory: status.usedMemory,
      maxMemory: status.maxMemory,
      usageRatio,
      thresholdRatio: status.thresholdRatio,
      absoluteBytesLimit: status.absoluteBytesLimit,
      separateStreamRedis: status.separateStreamRedis
    });
    return;
  }

  if (lastLoggedBlocked === undefined) {
    lastLoggedBlocked = false;
    return;
  }

  lastLoggedBlocked = false;
  logger.info('Stream Redis memory watermark recovered; accepting workflow realtime runs', {
    usedMemory: status.usedMemory,
    maxMemory: status.maxMemory,
    usageRatio,
    separateStreamRedis: status.separateStreamRedis
  });
};

/**
 * 评估流式 Redis 内存水位是否达到拒新阈值（护栏 ②）：
 * - 已配置 `maxmemory > 0`：独立 `STREAM_REDIS_URL` 阈值 75%，共享 `REDIS_URL` 阈值 50%；
 * - 未配置上限（`maxmemory === 0` 或缺失）：退化为绝对字节阈值（默认 1 GiB），防止未设 `maxmemory` 导致 OOM；
 * - 结果默认缓存 5 秒并单飞去重；探测异常时沿用上次缓存或 fail-open。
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
  if (store === workflowStreamStore) {
    ensureStreamRedisRuntimeConfigured();
  }
  const effectiveSeparateStreamRedis = separateStreamRedis ?? hasSeparateStreamRedisRuntime();
  const effectiveUnboundedMaxBytes =
    unboundedMaxBytes ??
    serviceEnv.STREAM_REDIS_UNBOUNDED_MAX_BYTES ??
    (effectiveSeparateStreamRedis
      ? WORKFLOW_STREAM_UNBOUNDED_MAX_BYTES
      : WORKFLOW_STREAM_SHARED_UNBOUNDED_MAX_BYTES);
  const now = Date.now();
  if (!bypassCache && cachedStatus && now - cachedStatus.checkedAt < cacheIntervalMs) {
    return cachedStatus;
  }

  if (!bypassCache && inFlightCheck) {
    return inFlightCheck;
  }

  const runCheck = async (): Promise<WorkflowStreamMemoryPressureStatus> => {
    try {
      const { usedMemory, maxMemory } = await store.getMemoryInfo();
      const thresholdRatio = effectiveSeparateStreamRedis ? separateRatio : sharedRatio;

      let blocked = false;
      let appliedAbsoluteLimit: number | undefined;
      if (typeof usedMemory === 'number') {
        if (typeof maxMemory === 'number' && maxMemory > 0) {
          blocked = usedMemory / maxMemory >= thresholdRatio;
        } else if (effectiveUnboundedMaxBytes > 0) {
          // Redis 未设置 maxmemory（返回 0）时按可配置绝对字节阈值兜底（设为 0 可显式关闭）。
          appliedAbsoluteLimit = effectiveUnboundedMaxBytes;
          blocked = usedMemory >= effectiveUnboundedMaxBytes;
        }
      }

      const status: CachedMemoryStatus = {
        checkedAt: Date.now(),
        blocked,
        usedMemory,
        maxMemory,
        thresholdRatio: typeof maxMemory === 'number' && maxMemory > 0 ? thresholdRatio : undefined,
        absoluteBytesLimit: appliedAbsoluteLimit,
        separateStreamRedis: effectiveSeparateStreamRedis
      };
      if (!bypassCache) {
        cachedStatus = status;
      }
      logMemoryPressureTransition(status);
      return status;
    } catch (error) {
      logger.warn('Failed to inspect Stream Redis memory watermark', {
        separateStreamRedis: effectiveSeparateStreamRedis,
        error
      });
      const checkNow = Date.now();
      if (!bypassCache && cachedStatus && checkNow - cachedStatus.checkedAt < maxStaleMs) {
        return cachedStatus;
      }
      if (!bypassCache) {
        cachedStatus = undefined;
      }
      return {
        blocked: false,
        separateStreamRedis: effectiveSeparateStreamRedis
      };
    }
  };

  if (bypassCache) {
    return runCheck();
  }

  const promise = runCheck().finally(() => {
    if (inFlightCheck === promise) {
      inFlightCheck = undefined;
    }
  });
  inFlightCheck = promise;
  return promise;
};

/** 准入校验：流式 Redis 内存超过水位时立即抛出 503 `WorkflowServiceUnavailableError` 拒绝新 Run。 */
export const assertWorkflowStreamRedisMemoryHealthy = async (
  options?: Parameters<typeof checkWorkflowStreamRedisMemoryPressure>[0]
): Promise<void> => {
  const status = await checkWorkflowStreamRedisMemoryPressure(options);
  if (status.blocked) {
    throw new WorkflowServiceUnavailableError({
      reason: 'redis_memory_pressure',
      message: 'Workflow stream service is temporarily overloaded. Please retry later.'
    });
  }
};

export const resetWorkflowStreamMemoryGuardForTest = () => {
  cachedStatus = undefined;
  inFlightCheck = undefined;
  lastLoggedBlocked = undefined;
};
