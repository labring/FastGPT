import {
  createPollingAbortSignal,
  isStopRequested,
  type StopChildSchedulerTracker
} from '../../../../common/system/abort';
import type {
  AgentLoopLeafConcurrencyResult,
  AgentLoopLeafConcurrencyRunner
} from '../../../ai/llm/agentLoop/interface';

/** 单个工作流请求（含嵌套并行/循环/子应用/Agent）默认的全局叶子并发上限。 */
export const DEFAULT_WORKFLOW_MAX_CONCURRENCY = 10;

export type WorkflowLeafConcurrencyLease = {
  /** 幂等释放本次占用的并发名额；重复调用无副作用。 */
  release: () => void;
};

export type WorkflowLeafConcurrencyLimiter = {
  readonly maxConcurrency: number;
  readonly activeCount: number;
  readonly pendingCount: number;
  /**
   * 申请 1 个请求级叶子并发名额。
   * 有空闲名额时同步立即授予；无名额时按 FIFO 排队；排队期间触发停止信号立即撤出并返回 undefined。
   */
  acquire: (options?: {
    stopSignal?: AbortSignal;
    checkIsStopping?: () => boolean;
  }) => Promise<WorkflowLeafConcurrencyLease | undefined>;
};

export type WorkflowLeafConcurrencyResult<T> = AgentLoopLeafConcurrencyResult<T>;

type ConcurrencyWaiter = {
  settled: boolean;
  isStopped: () => boolean;
  resolve: (lease: WorkflowLeafConcurrencyLease | undefined) => void;
  cleanup: () => void;
};

const normalizeMaxConcurrency = (value?: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    return DEFAULT_WORKFLOW_MAX_CONCURRENCY;
  }
  return Math.floor(value);
};

/**
 * 创建请求级共享叶子并发限制器（FIFO 异步信号量）。
 * 同一次工作流请求内，根图、并行分支、循环、子应用与 Agent/ToolCall 共享同一实例，
 * 避免多层 WorkflowQueue(10) 与 ParallelRun 叠乘引发百级瞬时并发风暴。
 */
export const createWorkflowLeafConcurrencyLimiter = (
  maxConcurrency = DEFAULT_WORKFLOW_MAX_CONCURRENCY
): WorkflowLeafConcurrencyLimiter => {
  const limit = normalizeMaxConcurrency(maxConcurrency);
  let activeCount = 0;
  let pendingCount = 0;
  const waiters: ConcurrencyWaiter[] = [];

  const createLease = (): WorkflowLeafConcurrencyLease => {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;

        // 直接把名额移交给队首未取消且未进入停止态的等待者，保持 activeCount 恒定且不超过上限。
        while (waiters.length > 0) {
          const waiter = waiters.shift()!;
          if (waiter.settled) continue;
          waiter.settled = true;
          pendingCount = Math.max(0, pendingCount - 1);
          waiter.cleanup();
          if (waiter.isStopped()) {
            waiter.resolve(undefined);
            continue;
          }
          waiter.resolve(createLease());
          return;
        }

        activeCount = Math.max(0, activeCount - 1);
      }
    };
  };

  return {
    get maxConcurrency() {
      return limit;
    },
    get activeCount() {
      return activeCount;
    },
    get pendingCount() {
      return pendingCount;
    },
    acquire: ({ stopSignal, checkIsStopping } = {}) => {
      if (isStopRequested({ stopSignal, checkIsStopping })) {
        return Promise.resolve(undefined);
      }
      if (activeCount < limit) {
        activeCount += 1;
        return Promise.resolve(createLease());
      }

      return new Promise<WorkflowLeafConcurrencyLease | undefined>((resolve) => {
        const polling = createPollingAbortSignal({ stopSignal, checkIsStopping });
        const effectiveSignal = polling.signal;
        const isStopped = () => isStopRequested({ stopSignal: effectiveSignal, checkIsStopping });
        const waiter: ConcurrencyWaiter = {
          settled: false,
          isStopped,
          resolve,
          cleanup: () => {
            polling.cleanup();
          }
        };
        const onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          pendingCount = Math.max(0, pendingCount - 1);
          waiter.cleanup();
          resolve(undefined);
        };
        if (effectiveSignal) {
          effectiveSignal.addEventListener('abort', onAbort, { once: true });
          waiter.cleanup = () => {
            effectiveSignal.removeEventListener('abort', onAbort);
            polling.cleanup();
          };
        }

        waiters.push(waiter);
        pendingCount += 1;

        // 挂载监听后复核停止态，闭合极端同步中止竞态。
        if (isStopped()) {
          onAbort();
        }
      });
    }
  };
};

/**
 * 在请求级叶子并发限额内执行任务：
 * - 执行前申请 1 个名额，排队中被停止则直接返回 `{ status: 'aborted' }`；
 * - 若提供了 `childTracker`，一旦任务进入子调度器（`onActive`），立即幂等提前归还名额，
 *   防止父容器节点占满槽位后与子图叶子节点互相等待造成死锁；
 * - 任务结束、抛错或停止脱钩时在 `finally` 兜底释放名额与监听。
 */
export const runWithWorkflowLeafConcurrency = async <T>({
  limiter,
  task,
  stopSignal,
  checkIsStopping,
  childTracker
}: {
  limiter: WorkflowLeafConcurrencyLimiter;
  task: () => Promise<T>;
  stopSignal?: AbortSignal;
  checkIsStopping?: () => boolean;
  childTracker?: StopChildSchedulerTracker;
}): Promise<WorkflowLeafConcurrencyResult<T>> => {
  const lease = await limiter.acquire({ stopSignal, checkIsStopping });
  if (!lease) {
    return { status: 'aborted' };
  }

  let unsubscribeTracker: (() => void) | undefined;
  try {
    // 闭合“名额刚移交、await 微任务恢复前触发停止”的竞态：停止后不再启动 task，由 finally 归还名额。
    if (isStopRequested({ stopSignal, checkIsStopping })) {
      return { status: 'aborted' };
    }

    unsubscribeTracker = childTracker?.subscribe({
      onActive: () => lease.release()
    });
    if (childTracker && childTracker.activeCount > 0) {
      lease.release();
    }

    const value = await task();
    return { status: 'completed', value };
  } finally {
    unsubscribeTracker?.();
    lease.release();
  }
};

/** 为 AgentLoop / ToolCall 构造绑定到当前请求上下文的叶子并发执行器。 */
export const createWorkflowLeafConcurrencyRunner = ({
  limiter,
  stopSignal,
  checkIsStopping
}: {
  limiter: WorkflowLeafConcurrencyLimiter;
  stopSignal?: AbortSignal;
  checkIsStopping?: () => boolean;
}): AgentLoopLeafConcurrencyRunner => {
  return ({ task, childTracker }) =>
    runWithWorkflowLeafConcurrency({
      limiter,
      task,
      stopSignal,
      checkIsStopping,
      childTracker
    });
};
