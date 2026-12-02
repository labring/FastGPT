import type { MessagePort } from 'worker_threads';

export type WorkerLogLevel = 'debug' | 'info' | 'warn' | 'error';

export type WorkerLogPayload = {
  level: WorkerLogLevel;
  message: string;
  meta?: Record<string, unknown>;
};

export type WorkerLogger = Record<
  WorkerLogLevel,
  (message: string, meta?: Record<string, unknown>) => void
>;

const WORKER_LOG_LEVELS = new Set<WorkerLogLevel>(['debug', 'info', 'warn', 'error']);

export const isWorkerLogLevel = (level: unknown): level is WorkerLogLevel =>
  typeof level === 'string' && WORKER_LOG_LEVELS.has(level as WorkerLogLevel);

const toCloneSafeValue = (value: unknown, depth = 0): unknown => {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack
    };
  }

  if (depth >= 2) {
    return String(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => toCloneSafeValue(item, depth + 1));
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = toCloneSafeValue(entry, depth + 1);
    }
    return out;
  }

  return String(value);
};

const toCloneSafeMeta = (meta?: Record<string, unknown>): Record<string, unknown> | undefined => {
  if (!meta) return undefined;
  return toCloneSafeValue(meta) as Record<string, unknown>;
};

/**
 * 为 worker 线程创建日志转发器。
 *
 * worker 线程不具备主线程的 OTel/LogTape 初始化配置，不能直接引入 `@fastgpt/service/common/logger`；
 * 通过 `parentPort` 以单向 `log` 事件回传给主线程 `WorkerPool.logger` 统一落盘和导出。
 */
export const createWorkerLogger = ({
  taskId,
  parentPort
}: {
  taskId: string;
  parentPort?: MessagePort | null;
}): WorkerLogger => {
  const emit = (level: WorkerLogLevel, message: string, meta?: Record<string, unknown>) => {
    if (!parentPort) return;

    try {
      parentPort.postMessage({
        id: taskId,
        type: 'log',
        data: {
          level,
          message,
          meta
        } satisfies WorkerLogPayload
      });
    } catch {
      // meta 中的异常对象可能携带不可结构化克隆的字段，退化为安全快照，避免日志失败中断解析任务。
      try {
        parentPort.postMessage({
          id: taskId,
          type: 'log',
          data: {
            level,
            message,
            meta: toCloneSafeMeta(meta)
          } satisfies WorkerLogPayload
        });
      } catch {
        // 忽略通道已关闭等极端发送异常，不影响主任务返回。
      }
    }
  };

  return {
    debug: (message, meta) => emit('debug', message, meta),
    info: (message, meta) => emit('info', message, meta),
    warn: (message, meta) => emit('warn', message, meta),
    error: (message, meta) => emit('error', message, meta)
  };
};
