import { EventEmitter } from 'node:events';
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
  let timer: ReturnType<typeof setInterval> | undefined;
  const abortController = new AbortController();

  const stopPolling = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    localStopEmitter.off(statusKey, markStopping);
  };

  const markStopping = () => {
    if (disposed || stopping) return;
    stopping = true;
    stopPolling();
    if (!abortController.signal.aborted) {
      abortController.abort();
    }
  };

  if (stopping) {
    abortController.abort();
  } else {
    timer = setInterval(async () => {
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
    localStopEmitter.once(statusKey, markStopping);
  }

  const dispose = () => {
    disposed = true;
    stopPolling();
  };

  return {
    checkIsStopping: () => stopping,
    stopSignal: abortController.signal,
    /** 仅停止当前监听器，不清理 Redis 停止标记，供准备阶段向执行阶段交接停止意图。 */
    dispose,
    cleanup: () => {
      dispose();
      cleanupPromise ??= delAgentRuntimeStopSign(params);
      return cleanupPromise;
    }
  };
};
