import { EventEmitter } from 'node:events';
import { getLogger, LogCategories } from '../../common/logger';
import { getWorkflowShutdownSignal } from '../../common/system/abort';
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

export type WorkflowStatusParams = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  /** 可选：绑定本次工作流运行 ID，用于跨轮/跨代停止信号隔离。 */
  runId?: string;
};

/** 获取运行态停止状态键。key 必须带 sourceType，避免 App 与 Skill Edit 共用 sourceId 时串号。 */
export const getRuntimeStatusKey = (params: WorkflowStatusParams): string => {
  return getWorkflowStopSignalKey(params);
};

/** 写入跨实例共享的主动停止标记；写入失败上抛，客户端不能把断流当作停止成功。 */
export const setAgentRuntimeStop = async (params: WorkflowStatusParams): Promise<void> => {
  await stopSignalCache.set(params);
  localStopEmitter.emit(getRuntimeStatusKey(params), params.runId);
};

/** 清理本轮停止标记；失败由 Cache 记录日志，不覆盖生成结果。 */
export const delAgentRuntimeStopSign = async (params: WorkflowStatusParams): Promise<void> => {
  await stopSignalCache.clear(params);
};

/** 读取主动停止标记；Redis 读取失败时按未停止降级。 */
export const shouldWorkflowStop = (
  params: WorkflowStatusParams,
  options?: { includeRunReceipt?: boolean }
): Promise<boolean> => {
  return stopSignalCache.isStopping(params, options);
};

/**
 * 为一次生成监听主动停止信号（含跨实例 Redis 停止标记、同进程事件及进程级本地优雅停机信号），
 * 供 Workflow、Helper 与 Builder 共用。
 * 首次读取保留准备阶段已收到的停止请求，后续每 100ms 检查一次且不重叠读取。
 * 停止状态只允许从 false 变成 true；读取失败沿用 Cache 的放行策略，SSE 断开不参与判断。
 * 调用方须在整个初始化和执行流程的 finally 中 cleanup，停止标记只在结束时清理。
 */
export const createChatStopController = async (params: WorkflowStatusParams) => {
  const statusKey = getRuntimeStatusKey(params);
  const shutdownSignal = getWorkflowShutdownSignal();
  let stoppedByUser = false;
  let stopping = false;
  let initialAbortReason: unknown;

  const matchesLocalStopRun = (emittedRunId?: string) =>
    params.runId === undefined || emittedRunId === undefined || emittedRunId === params.runId;

  // 即使进程已进入优雅停机，也先检查一次用户主动停止标记，确保用户 Stop 优先级严格高于停机交接。
  {
    let emittedDuringInit = false;
    const onInitStop = (emittedRunId?: string) => {
      if (matchesLocalStopRun(emittedRunId)) {
        emittedDuringInit = true;
      }
    };
    localStopEmitter.on(statusKey, onInitStop);

    try {
      const redisStopping = await shouldWorkflowStop(params);
      if (redisStopping || emittedDuringInit) {
        stoppedByUser = true;
        stopping = true;
      } else if (shutdownSignal.aborted) {
        stopping = true;
        initialAbortReason = shutdownSignal.reason;
      }
    } finally {
      localStopEmitter.off(statusKey, onInitStop);
    }
  }

  let checking = false;
  let disposed = false;
  let cleanupPromise: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const abortController = new AbortController();

  const abortWithReason = (reason?: unknown) => {
    if (abortController.signal.aborted) return;
    if (reason === undefined) {
      abortController.abort();
    } else {
      abortController.abort(reason);
    }
  };

  const stopPolling = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    localStopEmitter.off(statusKey, onLocalStop);
    shutdownSignal.removeEventListener('abort', onShutdownAbort);
  };

  const markStopping = ({
    reason,
    byUser = false
  }: {
    reason?: unknown;
    byUser?: boolean;
  } = {}) => {
    if (byUser) {
      stoppedByUser = true;
    }
    if (disposed || stopping) return;
    stopping = true;
    stopPolling();
    abortWithReason(reason);
  };

  const onLocalStop = (emittedRunId?: string) => {
    if (!matchesLocalStopRun(emittedRunId)) return;
    markStopping({ byUser: true });
  };

  const onShutdownAbort = () => {
    markStopping({ reason: shutdownSignal.reason, byUser: false });
  };

  if (stopping) {
    abortWithReason(initialAbortReason);
  } else {
    timer = setInterval(async () => {
      if (disposed || stopping || checking) return;
      checking = true;
      try {
        if ((await shouldWorkflowStop(params)) && !disposed) {
          markStopping({ byUser: true });
        }
      } finally {
        checking = false;
      }
    }, 100);
    timer.unref?.();
    // 使用 on 而非 once，确保不同 runId 的同会话事件不会误摘除本轮监听；命中后由 markStopping -> stopPolling 精确解绑。
    localStopEmitter.on(statusKey, onLocalStop);
    // 进程级本地停机信号仅中止本机在途执行，严禁写 Redis 停止标记，避免对 v1 或其他 Pod 误发用户 Stop。
    shutdownSignal.addEventListener('abort', onShutdownAbort, { once: true });
  }

  const dispose = () => {
    disposed = true;
    stopPolling();
  };

  return {
    checkIsStopping: () => stopping,
    /** 是否因用户主动点击 Stop（Redis/本地停止信号）中止，严格区分于进程级 `shutdownSignal`。 */
    isStoppedByUser: () => stoppedByUser,
    /** 停机交接前复核一次 Redis 停止信号，防止在 shutdown 收尾空窗内用户触发 `/stop` 后被误交接续跑。 */
    checkStoppedByUser: async (): Promise<boolean> => {
      if (stoppedByUser) return true;
      if (await shouldWorkflowStop(params)) {
        stoppedByUser = true;
        return true;
      }
      return false;
    },
    stopSignal: abortController.signal,
    /** 仅停止当前监听器，不清理 Redis 停止标记，供准备阶段向执行阶段或跨代次交接停止意图。 */
    dispose,
    cleanup: () => {
      dispose();
      cleanupPromise ??= delAgentRuntimeStopSign(params);
      return cleanupPromise;
    }
  };
};
