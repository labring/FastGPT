import { EventEmitter } from 'node:events';
import { delay } from '@fastgpt/global/common/system/utils';
import { getLogger, LogCategories } from '../../common/logger';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  WorkflowStopSignalCache,
  getWorkflowStopSignalKey
} from '@fastgpt/dal/redis/caches/workflowStopSignal';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);
const stopSignalCache = new WorkflowStopSignalCache({ logger });
// 同进程内先用事件同步唤醒活跃 controller，跨实例仍由 Redis 100ms 轮询兜底。
const localStopEmitter = new EventEmitter();
localStopEmitter.setMaxListeners(0);

export const StopStatus = 'STOPPING';
export const STOPPED_TOOL_RESPONSE_TEXT = 'Tool execution was stopped by user.';
export const LEAF_STOP_GRACE_MS = 1000;

/**
 * 追踪当前执行节点/工具下活跃的子调度器（子 WorkflowQueue 或 AgentLoop）数量。
 * 只要存在活跃子调度器，当前节点即非叶子节点，不启动 1s 强制脱钩计时；
 * 待子调度器全部退出归零后，再由外层按叶子状态兜底收口。
 */
export type StopChildSchedulerTracker = {
  readonly activeCount: number;
  enter: () => () => void;
  subscribe: (listeners: { onActive?: () => void; onIdle?: () => void }) => () => void;
};

export const createStopChildSchedulerTracker = (): StopChildSchedulerTracker => {
  let activeCount = 0;
  const activeListeners = new Set<() => void>();
  const idleListeners = new Set<() => void>();

  return {
    get activeCount() {
      return activeCount;
    },
    enter: () => {
      let exited = false;
      activeCount++;
      if (activeCount === 1) {
        activeListeners.forEach((listener) => listener());
      }
      return () => {
        if (exited) return;
        exited = true;
        activeCount = Math.max(0, activeCount - 1);
        if (activeCount === 0) {
          idleListeners.forEach((listener) => listener());
        }
      };
    },
    subscribe: ({ onActive, onIdle }) => {
      if (onActive) activeListeners.add(onActive);
      if (onIdle) idleListeners.add(onIdle);
      return () => {
        if (onActive) activeListeners.delete(onActive);
        if (onIdle) idleListeners.delete(onIdle);
      };
    }
  };
};

export type RaceWithLeafStopGraceResult<T> =
  | { status: 'resolved'; value: T }
  | { status: 'detached' };

/**
 * 监听停止信号，在信号触发瞬间零等待脱离异步任务（用于审核与流式插件/同步工具的即时丢弃）。
 * 底层 I/O 仍应透传同一个 AbortSignal 以释放连接，迟到拒绝由内部接住避免进程级未捕获异常。
 */
export const raceWithAbortSignal = async <T>(
  promise: Promise<T>,
  signal?: AbortSignal
): Promise<{ aborted: true } | { aborted: false; value: T }> => {
  if (!signal) {
    return { aborted: false, value: await promise };
  }
  if (signal.aborted) {
    void promise.catch(() => {});
    return { aborted: true };
  }

  void promise.catch(() => {});
  let cleanupAbortListener: (() => void) | undefined;
  const abortPromise = new Promise<{ aborted: true }>((resolve) => {
    const onAbort = () => resolve({ aborted: true });
    signal.addEventListener('abort', onAbort, { once: true });
    cleanupAbortListener = () => signal.removeEventListener('abort', onAbort);
  });

  try {
    return await Promise.race([
      promise.then((value) => ({ aborted: false as const, value })),
      abortPromise
    ]);
  } finally {
    cleanupAbortListener?.();
  }
};

/**
 * 为叶子节点或叶子工具提供统一的停止 1s 兜底脱钩保护。
 *
 * - 仅当收到停止信号且当前不存在活跃子调度器（`childTracker.activeCount === 0`）时启动倒计时；
 * - 若倒计时期间进入子调度器则暂停计时，待子调度器全部退出归零后再重新兜底；
 * - 正常可中断 I/O 会在毫秒级完成并返回 resolved；仅当叶子完全忽略停止信号超过 graceMs 时返回 detached，
 *   并吞掉孤儿 Promise 的迟到拒绝以避免 UnhandledPromiseRejection。
 */
export const raceWithLeafStopGrace = async <T>({
  task,
  stopSignal,
  checkIsStopping,
  childTracker,
  graceMs = LEAF_STOP_GRACE_MS
}: {
  task: () => Promise<T>;
  stopSignal?: AbortSignal;
  checkIsStopping?: () => boolean | undefined | null;
  childTracker?: StopChildSchedulerTracker;
  graceMs?: number;
}): Promise<RaceWithLeafStopGraceResult<T>> => {
  if (!stopSignal && !checkIsStopping) {
    return { status: 'resolved', value: await task() };
  }

  const isStopping = () => Boolean(stopSignal?.aborted || checkIsStopping?.());
  const taskPromise = task();
  // 脱钩后孤儿 Promise 可能迟到 reject，预先接住避免触发进程级未捕获异常。
  void taskPromise.catch(() => {});

  let settled = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let cleanupAbortListener: (() => void) | undefined;
  let cleanupTrackerListener: (() => void) | undefined;

  const detachPromise = new Promise<RaceWithLeafStopGraceResult<T>>((resolve) => {
    const disarmTimer = () => {
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
    };

    const armTimerIfLeaf = () => {
      if (settled || !isStopping()) return;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      if (childTracker && childTracker.activeCount > 0) {
        disarmTimer();
        return;
      }
      if (graceTimer) return;
      if (graceMs <= 0) {
        settled = true;
        resolve({ status: 'detached' });
        return;
      }
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        if (settled) return;
        settled = true;
        resolve({ status: 'detached' });
      }, graceMs);
      graceTimer.unref?.();
    };

    if (childTracker) {
      cleanupTrackerListener = childTracker.subscribe({
        onActive: disarmTimer,
        onIdle: armTimerIfLeaf
      });
    }

    if (isStopping()) {
      armTimerIfLeaf();
      return;
    }

    if (stopSignal) {
      const onAbort = () => armTimerIfLeaf();
      stopSignal.addEventListener('abort', onAbort, { once: true });
      cleanupAbortListener = () => stopSignal.removeEventListener('abort', onAbort);
    } else if (checkIsStopping) {
      pollTimer = setInterval(() => {
        if (isStopping()) {
          armTimerIfLeaf();
        }
      }, 50);
      pollTimer.unref?.();
    }
  });

  try {
    return await Promise.race([
      taskPromise.then((value): RaceWithLeafStopGraceResult<T> => ({ status: 'resolved', value })),
      detachPromise
    ]);
  } finally {
    settled = true;
    if (graceTimer) clearTimeout(graceTimer);
    if (pollTimer) clearInterval(pollTimer);
    cleanupAbortListener?.();
    cleanupTrackerListener?.();
  }
};

export type WorkflowStatusParams = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
};

/** 获取运行态停止状态键。key 必须带 sourceType，避免 App 与 Skill Edit 共用 sourceId 时串号。 */
export const getRuntimeStatusKey = (params: WorkflowStatusParams): string => {
  return getWorkflowStopSignalKey(params);
};

/** 写入跨实例共享的主动停止标记；写入失败上抛，客户端不能把断流当作停止成功。 */
export const setAgentRuntimeStop = async (params: WorkflowStatusParams): Promise<void> => {
  await stopSignalCache.set(params);
  localStopEmitter.emit(getRuntimeStatusKey(params));
};

/** 清理本轮停止标记；失败由 Cache 记录日志，不覆盖生成结果。 */
export const delAgentRuntimeStopSign = async (params: WorkflowStatusParams): Promise<void> => {
  await stopSignalCache.clear(params);
};

/** 读取主动停止标记；Redis 读取失败时按未停止降级。 */
export const shouldWorkflowStop = (params: WorkflowStatusParams): Promise<boolean> => {
  return stopSignalCache.isStopping(params);
};

/**
 * 为一次生成监听主动停止信号，供 Workflow、Helper 与 Builder 共用。
 * 首次读取保留准备阶段已收到的停止请求，后续每 100ms 检查一次且不重叠读取。
 * 停止状态只允许从 false 变成 true；读取失败沿用 Cache 的放行策略，SSE 断开不参与判断。
 * 调用方须在整个初始化和执行流程的 finally 中 cleanup，停止标记只在结束时清理。
 */
export const createChatStopController = async (params: WorkflowStatusParams) => {
  const statusKey = getRuntimeStatusKey(params);
  let emittedDuringInit = false;
  const onInitStop = () => {
    emittedDuringInit = true;
  };
  localStopEmitter.once(statusKey, onInitStop);

  let stopping = false;
  try {
    stopping = (await shouldWorkflowStop(params)) || emittedDuringInit;
  } finally {
    localStopEmitter.off(statusKey, onInitStop);
  }

  let checking = false;
  let disposed = false;
  let cleanupPromise: Promise<void> | undefined;
  const abortController = new AbortController();

  const markStopping = () => {
    if (disposed || stopping) return;
    stopping = true;
    clearInterval(timer);
    localStopEmitter.off(statusKey, markStopping);
    if (!abortController.signal.aborted) {
      abortController.abort();
    }
  };

  const timer = setInterval(async () => {
    if (disposed || stopping || checking) return;
    checking = true;
    try {
      if ((await shouldWorkflowStop(params)) && !disposed) {
        markStopping();
      }
    } finally {
      checking = false;
    }
  }, 100);
  timer.unref?.();
  if (stopping) {
    clearInterval(timer);
    abortController.abort();
  } else {
    localStopEmitter.once(statusKey, markStopping);
  }

  return {
    checkIsStopping: () => stopping,
    stopSignal: abortController.signal,
    cleanup: () => {
      disposed = true;
      clearInterval(timer);
      localStopEmitter.off(statusKey, markStopping);
      cleanupPromise ??= delAgentRuntimeStopSign(params);
      return cleanupPromise;
    }
  };
};

/**
 * 等待工作流完成(记录被删除)
 * @param params 工作流参数
 * @param timeout 超时时间(毫秒),默认5秒
 * @param pollInterval 轮询间隔(毫秒),默认50毫秒
 * @returns true=正常完成, false=超时
 */
export const waitForWorkflowComplete = async ({
  sourceType,
  sourceId,
  chatId,
  timeout = 5000,
  pollInterval = 50
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  timeout?: number;
  pollInterval?: number;
}) => {
  const startTime = Date.now();

  while (Date.now() - startTime < timeout) {
    const sign = await shouldWorkflowStop({ sourceType, sourceId, chatId });

    // 如果没有暂停中的标志，则认为已经完成任务了。
    if (!sign) {
      return;
    }

    // 等待下一次轮询
    await delay(pollInterval);
  }

  return;
};
