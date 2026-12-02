import { getSystemCpuInfo } from '../common/system/resource';
import { fileParseResourceConstants, getFileParseMemoryState } from './fileParseResource';
import { getWorkerResourceLimits, type WorkerPoolResourcePolicy } from './utils';

export const lightweightWorkerResourceConstants = {
  maxWorkers: 8,
  maxOldGenerationSizeMb: 1024,
  queueTimeoutMs: fileParseResourceConstants.queueTimeoutMs,
  resourcePollIntervalMs: 30 * 1000,
  idleWorkerTimeoutMs: fileParseResourceConstants.idleWorkerTimeoutMs,
  minIdleWorkers: fileParseResourceConstants.minIdleWorkers
} as const;

/**
 * 返回轻量转换 Worker 的并发硬上限。
 *
 * CPU 并行度已考虑容器配额与进程亲和性；额外限制为 8，避免轻量任务在大规格机器上瞬间创建过多线程。
 */
export const getLightweightWorkerMaxWorkers = (
  parallelism = getSystemCpuInfo().availableCpuCount
) => {
  if (!Number.isFinite(parallelism)) return 1;
  return Math.min(
    lightweightWorkerResourceConstants.maxWorkers,
    Math.max(1, Math.floor(parallelism))
  );
};

/**
 * 轻量转换任务不根据输入大小估算峰值，只在系统安全预留之外仍有可调度内存时启动。
 * 当前无余量时任务留在 WorkerPool 队列，由任务完成事件或定时轮询再次尝试。
 */
export const createLightweightWorkerResourcePolicy = <
  Props
>(): WorkerPoolResourcePolicy<Props> => ({
  getTaskResourceBytes: () => 0,
  getResourceSnapshot: () => {
    const memoryDetails = getFileParseMemoryState();
    return {
      availableResourceBytes: memoryDetails.currentlySchedulableMemoryBytes,
      maximumTaskResourceBytes: memoryDetails.maximumSafeTaskMemoryBytes,
      memoryDetails
    };
  },
  canRunTask: ({ resourceSnapshot }) => resourceSnapshot.availableResourceBytes > 0,
  queueTimeoutMs: lightweightWorkerResourceConstants.queueTimeoutMs,
  resourcePollIntervalMs: lightweightWorkerResourceConstants.resourcePollIntervalMs
});

const getLightweightWorkerResourceLimits = () =>
  getWorkerResourceLimits({
    maxOldGenerationSizeMbCap: lightweightWorkerResourceConstants.maxOldGenerationSizeMb
  });

/** 返回 HTML 转 Markdown 和文本切块共用的 WorkerPool 资源参数。 */
export const getLightweightWorkerPoolOptions = <Props>() => ({
  maxReservedThreads: getLightweightWorkerMaxWorkers(),
  resourceLimits: getLightweightWorkerResourceLimits,
  resourcePolicy: createLightweightWorkerResourcePolicy<Props>(),
  idleWorkerTimeoutMs: lightweightWorkerResourceConstants.idleWorkerTimeoutMs,
  minIdleWorkers: lightweightWorkerResourceConstants.minIdleWorkers
});
