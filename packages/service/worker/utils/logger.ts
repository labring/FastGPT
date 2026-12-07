import { AsyncLocalStorage } from 'node:async_hooks';
import type { MessagePort } from 'worker_threads';

export type WorkerLogLevel = 'debug' | 'info' | 'warn' | 'error';

export type WorkerLogPayload = {
  level: WorkerLogLevel;
  message: string;
  meta?: Record<string, unknown>;
};

export type WorkerLogPort = Pick<MessagePort, 'postMessage'>;

export type WorkerLogger = Record<
  WorkerLogLevel,
  (message: string, meta?: Record<string, unknown>) => void
>;

const workerLoggerStorage = new AsyncLocalStorage<WorkerLogger>();

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isWorkerLogLevel = (level: unknown): level is WorkerLogLevel =>
  level === 'debug' || level === 'info' || level === 'warn' || level === 'error';

/**
 * 校验并收窄 worker 发回主线程的单向日志载荷。
 */
export const parseWorkerLogPayload = (data: unknown): WorkerLogPayload | undefined => {
  if (!isPlainRecord(data)) return undefined;
  const level = 'level' in data ? data.level : undefined;
  const message = 'message' in data ? data.message : undefined;
  if (!isWorkerLogLevel(level) || typeof message !== 'string') return undefined;

  const rawMeta = 'meta' in data ? data.meta : undefined;
  return {
    level,
    message,
    meta: isPlainRecord(rawMeta) ? rawMeta : undefined
  };
};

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
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(meta)) {
    out[key] = toCloneSafeValue(entry, 1);
  }
  return out;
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
  parentPort?: WorkerLogPort | null;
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

/**
 * 在 worker 任务异步上下文中绑定日志转发器，使深层解析模块可通过 `getWorkerLogger()` 无侵入记录日志。
 */
export const runWithWorkerLogger = <T>(
  options: {
    taskId: string;
    parentPort?: WorkerLogPort | null;
  },
  fn: () => T
): T => workerLoggerStorage.run(createWorkerLogger(options), fn);

const contextualWorkerLogger: WorkerLogger = {
  debug: (message, meta) => workerLoggerStorage.getStore()?.debug(message, meta),
  info: (message, meta) => workerLoggerStorage.getStore()?.info(message, meta),
  warn: (message, meta) => workerLoggerStorage.getStore()?.warn(message, meta),
  error: (message, meta) => workerLoggerStorage.getStore()?.error(message, meta)
};

/**
 * 获取当前 worker 任务上下文的日志转发器；脱离 worker 上下文（如单测直接调用解析函数）时安全 no-op。
 */
export const getWorkerLogger = (): WorkerLogger => contextualWorkerLogger;
