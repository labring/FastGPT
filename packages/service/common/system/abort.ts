import { setMaxListeners } from 'node:events';

export const STOPPED_TOOL_RESPONSE_TEXT = 'Tool execution was stopped by user.';
export const LEAF_STOP_GRACE_MS = 1000;
export const WORKFLOW_SHUTDOWN_STOP_REASON = 'shutdown';
export const WORKFLOW_SHUTDOWN_INTERRUPTED_ERROR =
  'Workflow execution interrupted by server shutdown';

const WORKFLOW_SHUTDOWN_STOP_SYMBOL = Symbol.for('@fastgpt/service/workflow-shutdown-stop');

export type LocalWorkflowRunDrainParams = {
  timeoutMs: number;
  onTimeout: () => Promise<void> | void;
  shutdownGraceMs: number;
};

export type LocalWorkflowRunDrainer = (params: LocalWorkflowRunDrainParams) => Promise<void> | void;

type WorkflowShutdownStopContext = {
  controller: AbortController;
  localDrainers: Set<LocalWorkflowRunDrainer>;
};

const isWorkflowShutdownStopContext = (value: unknown): value is WorkflowShutdownStopContext =>
  typeof value === 'object' &&
  value !== null &&
  'controller' in value &&
  value.controller instanceof AbortController &&
  'localDrainers' in value &&
  value.localDrainers instanceof Set;

const createWorkflowShutdownController = (): AbortController => {
  const controller = new AbortController();
  // 进程级本地停机信号会被全部在途工作流同时订阅，关闭默认上限避免触发 MaxListenersExceededWarning。
  setMaxListeners(0, controller.signal);
  return controller;
};

const getWorkflowShutdownStopContext = (): WorkflowShutdownStopContext => {
  const existing = Reflect.get(globalThis, WORKFLOW_SHUTDOWN_STOP_SYMBOL);
  if (isWorkflowShutdownStopContext(existing)) {
    return existing;
  }
  const context: WorkflowShutdownStopContext = {
    controller: createWorkflowShutdownController(),
    localDrainers: new Set()
  };
  Reflect.set(globalThis, WORKFLOW_SHUTDOWN_STOP_SYMBOL, context);
  return context;
};

/** 注册进程内降级直跑工作流的阶段 A 排空钩子。 */
export const registerLocalWorkflowDrainer = (drainer: LocalWorkflowRunDrainer): void => {
  getWorkflowShutdownStopContext().localDrainers.add(drainer);
};

/** 阶段 A 优雅停机排空本机所有内存降级直跑中的在途工作流（无活跃降级任务时 0ms 直接返回）。 */
export const drainLocalWorkflowRuns = async (
  params: LocalWorkflowRunDrainParams
): Promise<void> => {
  const drainers = Array.from(getWorkflowShutdownStopContext().localDrainers);
  if (drainers.length === 0) return;
  await Promise.all(drainers.map((drainer) => Promise.resolve(drainer(params))));
};

/** 返回进程级本地优雅停机停止信号，供本机在途工作流订阅并在超预算排空时快速收敛。 */
export const getWorkflowShutdownSignal = (): AbortSignal => {
  return getWorkflowShutdownStopContext().controller.signal;
};

/** 幂等触发进程级本地优雅停机停止信号；仅在尚未中止时触发，不触碰跨实例 Redis 用户停止标记。 */
export const triggerWorkflowShutdownStop = (
  reason: unknown = WORKFLOW_SHUTDOWN_STOP_REASON
): void => {
  const { controller } = getWorkflowShutdownStopContext();
  if (!controller.signal.aborted) {
    controller.abort(reason);
  }
};

/** 重置进程级本地停机控制器，供停机编排重新注册与单测清理使用。 */
export const resetWorkflowShutdownStop = (): void => {
  const context = getWorkflowShutdownStopContext();
  context.controller = createWorkflowShutdownController();
};

/**
 * 追踪当前执行节点或工具下活跃的子调度器（子 WorkflowQueue / AgentLoop）数量。
 * 只要存在活跃子调度器，当前层即非叶子节点，不启动 1s 强制脱钩计时；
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

/** 统一判断主动停止状态，兼容 AbortSignal 与仅提供同步 checkIsStopping 回调的调用方。 */
export const isStopRequested = ({
  stopSignal,
  checkIsStopping
}: {
  stopSignal?: AbortSignal;
  checkIsStopping?: () => boolean | undefined | null;
}): boolean => Boolean(stopSignal?.aborted || checkIsStopping?.());

/**
 * 将仅提供同步 `checkIsStopping` 的旧入口或单测桥接为可监听的 `AbortSignal`。
 * 若调用方已传入 `stopSignal` 则直接透传且不创建定时器；调用方须在 `finally` 中执行 `cleanup`。
 */
export const createPollingAbortSignal = ({
  stopSignal,
  checkIsStopping,
  pollIntervalMs = 50
}: {
  stopSignal?: AbortSignal;
  checkIsStopping?: () => boolean | undefined | null;
  pollIntervalMs?: number;
}): {
  signal?: AbortSignal;
  cleanup: () => void;
} => {
  if (stopSignal) {
    return { signal: stopSignal, cleanup: () => {} };
  }
  if (!checkIsStopping) {
    return { signal: undefined, cleanup: () => {} };
  }

  const controller = new AbortController();
  if (checkIsStopping()) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }

  let timer: ReturnType<typeof setInterval> | undefined = setInterval(() => {
    if (checkIsStopping()) {
      clearInterval(timer);
      timer = undefined;
      controller.abort();
    }
  }, pollIntervalMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    }
  };
};

export type RaceWithLeafStopGraceResult<T> =
  | { status: 'resolved'; value: T }
  | { status: 'detached' };

/**
 * 监听停止信号，在信号触发瞬间零等待脱离异步任务（用于审核、沙箱准备及流式插件/同步工具的即时丢弃）。
 * 底层 I/O 仍应透传同一个 AbortSignal 以释放连接；仅吞掉脱钩后原 Promise 的迟到拒绝，
 * 未脱钩前原 Promise 的异常仍通过派生链正常上抛。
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
    const result = await Promise.race([
      promise.then((value) => ({ aborted: false as const, value })),
      abortPromise
    ]);
    return signal.aborted ? { aborted: true } : result;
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

  const { signal: effectiveSignal, cleanup: cleanupSignalBridge } = createPollingAbortSignal({
    stopSignal,
    checkIsStopping
  });
  const isStopping = () => isStopRequested({ stopSignal: effectiveSignal, checkIsStopping });
  const taskPromise = task();
  // 脱钩后孤儿 Promise 可能迟到 reject，预先接住避免触发进程级未捕获异常。
  void taskPromise.catch(() => {});

  let settled = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let cleanupAbortListener: (() => void) | undefined;
  let cleanupTrackerListener: (() => void) | undefined;

  const detachPromise = new Promise<RaceWithLeafStopGraceResult<T>>((resolve) => {
    const disarmTimer = () => {
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
    };

    const armTimerIfLeaf = () => {
      if (settled || !isStopping()) return;
      if (childTracker && childTracker.activeCount > 0) {
        disarmTimer();
        return;
      }
      if (graceTimer !== undefined) return;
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

    if (effectiveSignal) {
      const onAbort = () => armTimerIfLeaf();
      effectiveSignal.addEventListener('abort', onAbort, { once: true });
      cleanupAbortListener = () => effectiveSignal.removeEventListener('abort', onAbort);
    }
  });

  try {
    return await Promise.race([
      taskPromise.then((value): RaceWithLeafStopGraceResult<T> => ({ status: 'resolved', value })),
      detachPromise
    ]);
  } finally {
    settled = true;
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    cleanupAbortListener?.();
    cleanupTrackerListener?.();
    cleanupSignalBridge();
  }
};
