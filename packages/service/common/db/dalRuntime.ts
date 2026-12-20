import { createMongoRuntimeDeps, getSharedMongoLogConnection } from '@fastgpt/dal/db/mongo/runtime';
import {
  createOceanBaseRuntimeDeps,
  normalizeOceanBaseTopologyUrls,
  type OceanBasePoolOptions
} from '@fastgpt/dal/db/oceanbase/runtime';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { closeDbRuntime, configureDbRuntime, type DbRuntime } from '@fastgpt/dal/db/runtime';
import type {
  DbDialect,
  DbLogger,
  DbMetrics,
  DbTransactionRunner,
  OceanBaseExecutorResolver
} from '@fastgpt/dal/db/types';
import { getConfiguredRedisBullMQRuntime } from '@fastgpt/dal/redis/bullmq';
import { DEFAULT_WORKFLOW_SHUTDOWN_GRACE_MS } from '@fastgpt/dal/redis/bullmq/options';
import { closeRedisRuntime } from '@fastgpt/dal/redis/runtime';
import {
  closeStreamRedisRuntime,
  configureStreamRedisRuntime,
  getConfiguredRedisRuntime,
  getConfiguredStreamRedisRuntime
} from '@fastgpt/dal/redis/runtime/connection';
import { serviceEnv } from '../../env';
import { getLogger, LogCategories } from '../logger';
import { createDbRuntimeMetrics } from '../metrics/db';
import { createRedisRuntimeMetrics } from '../metrics/redis';
import { isProfiling, recordDbOperation } from '../profiling';
import {
  drainLocalWorkflowRuns,
  resetWorkflowShutdownStop,
  triggerWorkflowShutdownStop
} from '../system/abort';
import {
  connectionLogMongo,
  connectionMongo,
  hasSeparateMongoLogUri,
  MONGO_URL
} from '../mongo/index';

export type ConfigureDalRuntimeOptions = {
  dialect?: DbDialect;
  mainWriteUrl?: string;
  mainReadUrl?: string;
  logWriteUrl?: string;
  maxConnections?: number;
  /** 可选 OceanBase 连接池与会话超时调优参数（未传入时使用生产默认值）。 */
  oceanBasePool?: Omit<OceanBasePoolOptions, 'maxConnections'>;
  /** 可选 OceanBase 执行器解析器覆盖（仅用于单测在混合模式下注入只读预读替身）。 */
  oceanBaseExecutorResolver?: OceanBaseExecutorResolver;
  transactionRunner?: DbTransactionRunner;
  /**
   * Phase 1A 应用启动门禁：为 `true` 时若主方言为 `oceanbase` 但未显式配置伴生 `MONGODB_URI`，
   * 在注册全局 `DbRuntime` 之前原子 fail-fast 抛出 `DbConfigurationError`，避免残留半装配运行态。
   */
  requireLegacyMongo?: boolean;
};

type ProcessSignalListener = (signal: NodeJS.Signals) => unknown;
type CloseResource = () => Promise<void> | void;
type ShutdownLogger = Pick<DbLogger, 'info' | 'error'>;
type DrainWorkflowWorkersFn = (params: {
  timeoutMs: number;
  onTimeout: () => Promise<void> | void;
  shutdownGraceMs: number;
}) => Promise<unknown> | void;

export type ProcessShutdownTarget = {
  on: (signal: NodeJS.Signals, listener: ProcessSignalListener) => unknown;
  removeListener: (signal: NodeJS.Signals, listener: ProcessSignalListener) => unknown;
  listeners: (signal: NodeJS.Signals) => ReadonlyArray<ProcessSignalListener>;
  exit: (code?: number) => void;
};

export type RegisterDalRuntimeShutdownOptions = {
  logger?: ShutdownLogger;
  processRef?: ProcessShutdownTarget;
  signals?: readonly NodeJS.Signals[];
  /** 仅用于单测替换默认关闭动作；默认并发关闭 Redis 与数据库（含生产 Mongo 连接池）。 */
  closeResources?: readonly CloseResource[];
  /** 等待宿主信号监听器完成排空并请求退出的最长超时（毫秒），防止非退出型监听器造成永久挂死。 */
  hostDrainTimeoutMs?: number;
  /** 关闭全部 DAL 资源的最长总超时预算（毫秒），超时后记录告警并强制退出。 */
  closeTimeoutMs?: number;
  /** 阶段 A 停拉新并排空活跃工作流 Worker 的钩子；默认调用已配置的 `RedisBullMQRuntime.drainWorkflowWorkers`。 */
  drainWorkflowWorkers?: DrainWorkflowWorkersFn;
  /** 工作流 Worker 排空超预算时触发的本地停止钩子；默认发送进程级 `shutdown` 停止信号。 */
  onWorkflowDrainTimeout?: () => Promise<void> | void;
  /** 阶段 B1 关闭其余非工作流 BullMQ Worker 与 Queue 的钩子；默认调用 `RedisBullMQRuntime.close`。 */
  closeBullMQRuntime?: CloseResource;
  /** 工作流 Worker 优雅排空预算（毫秒，默认 15_000ms，配合 5s 宽限期与 10s 阶段 B 共享预算控制在 30s 内）。 */
  workflowDrainTimeoutMs?: number;
  /** 工作流排空超预算触发 `shutdown` 信号后的收尾落库宽限期（毫秒，默认 5_000ms）。 */
  workflowShutdownGraceMs?: number;
};

type DalShutdownRegistration = {
  processRef: ProcessShutdownTarget;
  closeResources: readonly CloseResource[];
  drainWorkflowWorkers: DrainWorkflowWorkersFn;
  onWorkflowDrainTimeout: () => Promise<void> | void;
  closeBullMQRuntime: CloseResource;
  hostDrainTimeoutMs: number;
  workflowDrainTimeoutMs: number;
  workflowShutdownGraceMs: number;
  closeTimeoutMs: number;
  signalsKey: string;
  unregister: () => void;
};

type BeforeDalShutdownHook = () => Promise<void> | void;

type DalShutdownContext = {
  registration?: DalShutdownRegistration;
  draining?: boolean;
  beforeShutdownHooks?: Set<BeforeDalShutdownHook>;
};

const DAL_SHUTDOWN_CONTEXT_SYMBOL = Symbol.for('@fastgpt/service/dal-runtime-shutdown');
const DEFAULT_SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'] as const;
const DEFAULT_HOST_DRAIN_TIMEOUT_MS = 15_000;
const DEFAULT_WORKFLOW_DRAIN_TIMEOUT_MS = 15_000;
const DEFAULT_DAL_CLOSE_TIMEOUT_MS = 10_000;

const defaultDrainWorkflowWorkers: DrainWorkflowWorkersFn = async (params) => {
  let timeoutTriggered = false;
  const onTimeoutOnce = () => {
    if (timeoutTriggered) return;
    timeoutTriggered = true;
    return params.onTimeout();
  };
  const sharedParams = { ...params, onTimeout: onTimeoutOnce };
  await Promise.all([
    Promise.resolve(getConfiguredRedisBullMQRuntime()?.drainWorkflowWorkers(sharedParams)),
    drainLocalWorkflowRuns(sharedParams)
  ]);
};

const defaultOnWorkflowDrainTimeout = (): void => {
  triggerWorkflowShutdownStop();
};

const defaultCloseBullMQRuntime: CloseResource = () => getConfiguredRedisBullMQRuntime()?.close();

/**
 * 幂等初始化可选独立流式通道 Redis Runtime（`STREAM_REDIS_URL`）。
 *
 * 供 `projects/app` 启动期、`registerDalRuntimeShutdown`（含 `pro/admin`）及流式读写入口共享调用，
 * 确保配置 `STREAM_REDIS_URL` 时主应用与商业版进程始终读写同一流式 Redis 逻辑库，未配置时零开销复用默认库。
 */
export const ensureStreamRedisRuntimeConfigured = ({
  streamRedisUrl = serviceEnv.STREAM_REDIS_URL,
  defaultRedisUrl = serviceEnv.REDIS_URL,
  logger = getLogger(LogCategories.INFRA.REDIS)
}: {
  streamRedisUrl?: string;
  defaultRedisUrl?: string;
  logger?: Pick<DbLogger, 'info' | 'error'> & {
    warn?: (message: string, meta?: Record<string, unknown>) => void;
  };
} = {}): boolean => {
  const existing = getConfiguredStreamRedisRuntime();
  if (existing && existing.getState() !== 'closed') {
    return true;
  }
  const normalizedStreamUrl = streamRedisUrl?.trim();
  if (!normalizedStreamUrl) {
    return false;
  }
  if (normalizedStreamUrl === defaultRedisUrl?.trim()) {
    return false;
  }
  const defaultRuntime = getConfiguredRedisRuntime();
  if (!defaultRuntime || defaultRuntime.getState() === 'closed') {
    return false;
  }
  configureStreamRedisRuntime({
    redisUrl: normalizedStreamUrl,
    logger: {
      info: (msg, meta) => logger.info(msg, meta),
      warn: (msg, meta) => (logger.warn ? logger.warn(msg, meta) : logger.info(msg, meta)),
      error: (msg, meta) => logger.error(msg, meta)
    },
    metrics: createRedisRuntimeMetrics()
  });
  return true;
};

/**
 * 关闭数据库 Runtime 并在生产停机阶段释放已建立的进程共享 MongoDB 连接池。
 * 放在优雅停机编排而非 `closeDbRuntime()` 内，避免破坏测试套件先注销 Runtime 再 `dropDatabase()` 的清理顺序。
 */
const closeDbAndMongoResources = async (): Promise<void> => {
  let dbCloseError: unknown;
  try {
    await closeDbRuntime();
  } catch (error) {
    dbCloseError = error;
  }

  const uniqueMongoClients = Array.from(
    new Set(
      [connectionMongo, connectionLogMongo].filter(
        (client) => client !== undefined && client.connection.readyState !== 0
      )
    )
  );
  const mongoResults = await Promise.allSettled(
    uniqueMongoClients.map((client) => client.disconnect())
  );
  const errors = [
    ...(dbCloseError !== undefined ? [dbCloseError] : []),
    ...mongoResults.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
  ];

  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, 'Multiple database runtimes or MongoDB pools failed to close');
  }
};

const DEFAULT_DAL_CLOSE_RESOURCES: readonly CloseResource[] = [
  closeStreamRedisRuntime,
  closeRedisRuntime,
  closeDbAndMongoResources
];

const waitWithDeadline = async <T>({
  promise,
  timeoutMs,
  onTimeout
}: {
  promise: Promise<T>;
  timeoutMs: number;
  onTimeout: () => T;
}): Promise<T> => {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    return promise;
  }
  if (timeoutMs === 0) {
    return onTimeout();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(onTimeout()), timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};

const silentShutdownLogger: ShutdownLogger = {
  info: () => undefined,
  error: () => undefined
};

const getDalShutdownContext = (): DalShutdownContext => {
  const existing = Reflect.get(globalThis, DAL_SHUTDOWN_CONTEXT_SYMBOL) as
    | DalShutdownContext
    | undefined;
  if (existing !== undefined) {
    return existing;
  }
  const context: DalShutdownContext = {};
  Reflect.set(globalThis, DAL_SHUTDOWN_CONTEXT_SYMBOL, context);
  return context;
};

/** 查询当前进程是否已收到停机信号并处于优雅排空阶段（供断连处理区分服务端停机与客户端主动取消）。 */
export const isProcessDraining = (): boolean => Boolean(getDalShutdownContext().draining);

/**
 * 注册在收到停机信号（Stage A）时、关闭 BullMQ/Redis/数据库之前执行的清理钩子
 * （如停止 cron 并等待在途 OceanBase TTL 批次释放租约）。返回幂等注销函数。
 */
export const registerBeforeDalShutdownHook = (hook: BeforeDalShutdownHook): (() => void) => {
  const context = getDalShutdownContext();
  const hooks = context.beforeShutdownHooks ?? new Set<BeforeDalShutdownHook>();
  context.beforeShutdownHooks = hooks;
  hooks.add(hook);
  return () => {
    hooks.delete(hook);
  };
};

/**
 * 临时接管 `process.exit`：只记录宿主框架请求的退出码而不立即退出，
 * 由统一出口在 DAL 资源释放完成后执行真正的退出。
 */
const interceptProcessExit = (processRef: ProcessShutdownTarget) => {
  const originalExit = processRef.exit;
  let requestedCode: number | undefined;
  let notifyRequested!: () => void;
  const requested = new Promise<void>((resolve) => {
    notifyRequested = resolve;
  });
  const interceptedExit = (code?: number) => {
    requestedCode ??= code;
    notifyRequested();
  };
  processRef.exit = interceptedExit;

  return {
    requested,
    requestedCode: () => requestedCode,
    restore: () => {
      if (processRef.exit === interceptedExit) {
        processRef.exit = originalExit;
      }
    }
  };
};

/**
 * 注册进程级统一两阶段串行优雅关闭编排（供 `projects/app` 与 `pro/admin` 共用，位于宿主服务层）：
 *
 * - 信号处理期间持续保留监听器吸收重复 `SIGTERM`/`SIGINT`，避免 Node 恢复 OS 默认信号终止打断清理；
 * - 阶段 A（停拉新 + 优雅排空；DB/Mongo/Redis 保持连通）：第一时间同步置位 `draining` 并触发工作流 Worker
 *   停止拉新与优雅排空，同时并行等待宿主框架（如 Next.js standalone `start-server`）排空在途 HTTP 请求；
 *   若排空超预算则发送进程级本地 `shutdown` 停止信号让在途工作流在宽限期内完成落库；
 * - 阶段 B（释放底层连接）：先关闭其余非工作流 BullMQ Worker 与 Queue（B1），全部 Worker 退出后再并发关闭
 *   Redis 与 Database/Mongo 连接池（B2），最后由唯一出口按原信号码（或失败码 `1`）退出。
 */
export const registerDalRuntimeShutdown = ({
  logger = silentShutdownLogger,
  processRef = process,
  signals = DEFAULT_SHUTDOWN_SIGNALS,
  closeResources = DEFAULT_DAL_CLOSE_RESOURCES,
  hostDrainTimeoutMs = DEFAULT_HOST_DRAIN_TIMEOUT_MS,
  closeTimeoutMs = DEFAULT_DAL_CLOSE_TIMEOUT_MS,
  drainWorkflowWorkers = defaultDrainWorkflowWorkers,
  onWorkflowDrainTimeout = defaultOnWorkflowDrainTimeout,
  closeBullMQRuntime = defaultCloseBullMQRuntime,
  workflowDrainTimeoutMs = DEFAULT_WORKFLOW_DRAIN_TIMEOUT_MS,
  workflowShutdownGraceMs = DEFAULT_WORKFLOW_SHUTDOWN_GRACE_MS
}: RegisterDalRuntimeShutdownOptions = {}) => {
  // 对仅调用 registerDalRuntimeShutdown 而未单独配置 STREAM_REDIS_URL 的宿主进程（如 pro/admin）自动补齐独立流式 Redis 初始化。
  ensureStreamRedisRuntimeConfigured({ logger });
  const context = getDalShutdownContext();
  const signalsKey = [...signals].sort().join(',');
  const existing = context.registration;
  if (
    existing?.processRef === processRef &&
    existing.closeResources === closeResources &&
    existing.drainWorkflowWorkers === drainWorkflowWorkers &&
    existing.onWorkflowDrainTimeout === onWorkflowDrainTimeout &&
    existing.closeBullMQRuntime === closeBullMQRuntime &&
    existing.hostDrainTimeoutMs === hostDrainTimeoutMs &&
    existing.workflowDrainTimeoutMs === workflowDrainTimeoutMs &&
    existing.workflowShutdownGraceMs === workflowShutdownGraceMs &&
    existing.closeTimeoutMs === closeTimeoutMs &&
    existing.signalsKey === signalsKey
  ) {
    return existing.unregister;
  }
  existing?.unregister();
  context.draining = false;
  resetWorkflowShutdownStop();

  let shutdownPromise: Promise<void> | undefined;
  let registered = true;
  const handlers = new Map<NodeJS.Signals, ProcessSignalListener>();
  const delegatedListeners = new Map<NodeJS.Signals, ProcessSignalListener[]>();

  const detachListeners = (restoreDelegated: boolean) => {
    if (!registered) return;
    registered = false;
    for (const [signal, handler] of handlers) {
      processRef.removeListener(signal, handler);
    }
    handlers.clear();

    if (restoreDelegated) {
      for (const [signal, priorListeners] of delegatedListeners) {
        for (const listener of priorListeners) {
          processRef.on(signal, listener);
        }
      }
    }
    delegatedListeners.clear();

    if (context.registration?.unregister === unregister) {
      context.registration = undefined;
    }
  };

  const unregister = () => {
    if (shutdownPromise !== undefined) return;
    detachListeners(true);
  };

  const handleSignal = (signal: NodeJS.Signals) => {
    // 清理期间保持监听器挂载，重复 SIGTERM/SIGINT 直接忽略，防止 Node 回退 OS 默认终止打断关闭。
    if (shutdownPromise !== undefined) return;

    // 第一时间同步置位，确保宿主断连监听器在信号同一 tick 即可区分服务端停机与客户端主动取消。
    context.draining = true;

    const hostListeners = delegatedListeners.get(signal) ?? [];
    const selfHandler = handlers.get(signal);
    const hasLateListeners = processRef
      .listeners(signal)
      .some((listener) => listener !== selfHandler);
    // 存在宿主监听器（前置或后置）时接管 exit，防止其在 DAL 资源释放完成前抢先退出进程。
    const hasHostDrainers = hostListeners.length > 0 || hasLateListeners;
    const exitGate = hasHostDrainers ? interceptProcessExit(processRef) : undefined;

    // 阶段 A1：在信号同一 tick 同步启动工作流 Worker 停拉新与优雅排空，异常记录日志但不阻断后续阶段。
    const startWorkflowDrain = (): Promise<void> => {
      try {
        return Promise.resolve(
          drainWorkflowWorkers({
            timeoutMs: workflowDrainTimeoutMs,
            onTimeout: onWorkflowDrainTimeout,
            shutdownGraceMs: workflowShutdownGraceMs
          })
        )
          .then(() => undefined)
          .catch((error) => {
            logger.error('Workflow worker drain failed after process shutdown signal', {
              signal,
              error
            });
          });
      } catch (error) {
        logger.error('Workflow worker drain failed after process shutdown signal', {
          signal,
          error
        });
        return Promise.resolve();
      }
    };
    const workflowDrainPromise = startWorkflowDrain();

    // 阶段 A2：在信号同一 tick 同步触发停机前钩子（如停 cron、中止 TTL 调度器），
    // 并有界等待在途任务收尾后再关闭 Redis/DB；单个钩子异常仅记日志，不阻塞关停。
    const startBeforeShutdownHooks = (): Promise<void> => {
      const hooks = [...(context.beforeShutdownHooks ?? [])];
      if (hooks.length === 0) {
        return Promise.resolve();
      }
      const hookPromises = hooks.map((hook) => {
        try {
          return Promise.resolve(hook()).catch((error) => {
            logger.error('Pre-shutdown hook failed after process shutdown signal', {
              signal,
              error
            });
          });
        } catch (error) {
          logger.error('Pre-shutdown hook failed after process shutdown signal', {
            signal,
            error
          });
          return Promise.resolve();
        }
      });
      const timeoutMs =
        Number.isFinite(hostDrainTimeoutMs) && hostDrainTimeoutMs > 0 ? hostDrainTimeoutMs : -1;
      return waitWithDeadline({
        promise: Promise.all(hookPromises).then(() => true),
        timeoutMs,
        onTimeout: () => false
      }).then((completed) => {
        if (!completed) {
          logger.error('Timed out waiting for pre-shutdown hooks after process shutdown signal', {
            signal,
            hostDrainTimeoutMs
          });
        }
      });
    };
    const beforeShutdownPromise = startBeforeShutdownHooks();

    shutdownPromise = (async () => {
      let exitCode = 1;
      try {
        // 1. 阶段 A：工作流 Worker 排空与宿主框架 HTTP 排空并行推进，期间 DB/Mongo/Redis 全部保持连通。
        const hostDrainPromise: Promise<void> =
          hasHostDrainers && exitGate !== undefined
            ? (async () => {
                for (const listener of hostListeners) {
                  void Promise.resolve()
                    .then(() => listener(signal))
                    .catch((error) =>
                      logger.error('Host shutdown listener failed', { signal, error })
                    );
                }
                const drained = await waitWithDeadline({
                  promise: exitGate.requested.then(() => true),
                  timeoutMs:
                    Number.isFinite(hostDrainTimeoutMs) && hostDrainTimeoutMs > 0
                      ? hostDrainTimeoutMs
                      : -1,
                  onTimeout: () => false
                });
                if (!drained) {
                  logger.error(
                    'Timed out waiting for host shutdown listeners to request process exit',
                    {
                      signal,
                      hostDrainTimeoutMs
                    }
                  );
                }
              })()
            : Promise.resolve();

        await Promise.all([workflowDrainPromise, hostDrainPromise, beforeShutdownPromise]);

        // 2. 阶段 B1 + B2 共享同一段 `closeTimeoutMs` 总截止时间：
        // B1 最多占用总关闭预算的一半，防止 B1 卡死耗尽整段预算而挤占 B2 的底层连接释放；
        // 若 B1 快速完成，B2 自动享有全部剩余预算；失败或超时记日志并影响退出码，绝不跳过 B2。
        type SingleCloseOutcome =
          | { status: 'ok' }
          | { status: 'timeout' }
          | { status: 'error'; error: unknown };

        const hasCloseDeadline = Number.isFinite(closeTimeoutMs) && closeTimeoutMs > 0;
        const closeDeadlineAt = hasCloseDeadline
          ? Date.now() + closeTimeoutMs
          : Number.POSITIVE_INFINITY;
        const bullmqCloseBudgetMs = hasCloseDeadline
          ? Math.max(1, Math.floor(closeTimeoutMs / 2))
          : -1;

        const bullmqCloseOutcome = await waitWithDeadline<SingleCloseOutcome>({
          promise: Promise.resolve()
            .then(closeBullMQRuntime)
            .then(
              (): SingleCloseOutcome => ({ status: 'ok' }),
              (error): SingleCloseOutcome => ({ status: 'error', error })
            ),
          timeoutMs: bullmqCloseBudgetMs,
          onTimeout: () => ({ status: 'timeout' })
        });

        let bullmqCloseFailed = false;
        if (bullmqCloseOutcome.status === 'timeout') {
          bullmqCloseFailed = true;
          logger.error('Timed out closing BullMQ runtime after process shutdown signal', {
            signal,
            closeTimeoutMs,
            bullmqCloseBudgetMs
          });
        } else if (bullmqCloseOutcome.status === 'error') {
          bullmqCloseFailed = true;
          logger.error('BullMQ runtime close failed after process shutdown signal', {
            signal,
            error: bullmqCloseOutcome.error
          });
        }

        // 3. 阶段 B2：在共享截止时间的剩余预算内并发关闭 Redis 与数据库/Mongo 连接池，单个失败不阻断其余释放。
        const remainingCloseBudgetMs = hasCloseDeadline
          ? Math.max(0, closeDeadlineAt - Date.now())
          : -1;
        const closeOutcome = await waitWithDeadline<{
          timedOut: boolean;
          results: PromiseSettledResult<void>[];
        }>({
          promise: Promise.allSettled(
            closeResources.map((close) => Promise.resolve().then(close))
          ).then((results) => ({ timedOut: false, results })),
          timeoutMs: remainingCloseBudgetMs,
          onTimeout: () => ({ timedOut: true, results: [] })
        });

        let resourcesCloseFailed = false;
        if (closeOutcome.timedOut) {
          resourcesCloseFailed = true;
          logger.error('Timed out closing DAL runtimes after process shutdown signal', {
            signal,
            closeTimeoutMs,
            remainingCloseBudgetMs
          });
        } else {
          const errors = closeOutcome.results.flatMap((result) =>
            result.status === 'rejected' ? [result.reason] : []
          );
          if (errors.length > 0) {
            resourcesCloseFailed = true;
            const error =
              errors.length === 1
                ? errors[0]
                : new AggregateError(errors, 'Multiple DAL runtimes failed to close');
            logger.error('DAL runtime close failed after process shutdown signal', { error });
          }
        }

        if (!bullmqCloseFailed && !resourcesCloseFailed) {
          logger.info('DAL runtimes closed after process shutdown signal');
          exitCode = exitGate?.requestedCode() ?? 0;
        }
      } catch (error) {
        logger.error('DAL runtime close failed after process shutdown signal', { error });
      } finally {
        // 4. 唯一退出出口：恢复原始 exit 后按宿主请求码（或失败码 1）退出。
        detachListeners(false);
        exitGate?.restore();
        processRef.exit(exitCode);
      }
    })();
  };

  for (const signal of signals) {
    const priorListeners = [...processRef.listeners(signal)];
    if (priorListeners.length > 0) {
      for (const listener of priorListeners) {
        processRef.removeListener(signal, listener);
      }
      delegatedListeners.set(signal, priorListeners);
    }

    const handler: ProcessSignalListener = (receivedSignal) =>
      handleSignal(receivedSignal ?? signal);
    handlers.set(signal, handler);
    processRef.on(signal, handler);
  }

  const registration: DalShutdownRegistration = {
    processRef,
    closeResources,
    drainWorkflowWorkers,
    onWorkflowDrainTimeout,
    closeBullMQRuntime,
    hostDrainTimeoutMs,
    workflowDrainTimeoutMs,
    workflowShutdownGraceMs,
    closeTimeoutMs,
    signalsKey,
    unregister
  };
  context.registration = registration;
  return unregister;
};

/**
 * 进程级双引擎 DAL Runtime 统一装配入口（供 `projects/app`、`pro/admin` 与测试启动层复用）。
 *
 * - 默认按 `serviceEnv.DB_DIALECT`（默认 `mongo`）装配对应方言驱动、连接拓扑与观测上报；
 * - `oceanbase` 模式下严格读取 `OCEANBASE_DB_URI` / `OCEANBASE_LOG_DB_URI` / `OCEANBASE_DB_READ_URI`，
 *   绝不回退或共享向量库 `OCEANBASE_URL` / `SEEKDB_URL`；
 * - 日志数据源遵循 `shared`（未配置或与主库同串时透明复用主库）与 `separate` 双态拓扑。
 */
export const configureDalRuntime = (options?: ConfigureDalRuntimeOptions): DbRuntime => {
  const dialect = options?.dialect ?? serviceEnv.DB_DIALECT;
  const maxConnections = options?.maxConnections ?? serviceEnv.DB_MAX_LINK;

  const dbRuntimeMetrics = createDbRuntimeMetrics();
  const metrics: DbMetrics = {
    operationCompleted: (metric) => {
      dbRuntimeMetrics.operationCompleted?.(metric);
      if (isProfiling()) {
        recordDbOperation({
          dialect: metric.dialect,
          table: metric.table,
          durationMs: metric.durationMs
        });
      }
    }
  };

  const buildMongoRuntimeConfig = ({
    mainWriteUrl,
    logWriteUrl,
    transactionRunner
  }: {
    mainWriteUrl?: string;
    logWriteUrl?: string;
    transactionRunner?: DbTransactionRunner;
  }) => {
    const normalizedMainUrl = (mainWriteUrl ?? process.env.MONGODB_URI ?? MONGO_URL).trim();
    const trimmedLogUrl = logWriteUrl?.trim() ?? '';
    // Mongo 环境变量装配下，仅当日志库连接串非空且与主库不同时进入 separate 模式；与主库同串时按 shared 单池处理。
    const effectiveLogWriteUrl =
      trimmedLogUrl.length > 0 && trimmedLogUrl !== normalizedMainUrl ? trimmedLogUrl : undefined;

    const mongoDeps = createMongoRuntimeDeps({
      getMainClient: () => connectionMongo,
      getLogClient: () =>
        effectiveLogWriteUrl !== undefined
          ? hasSeparateMongoLogUri
            ? connectionLogMongo
            : getSharedMongoLogConnection()
          : undefined
    });

    return {
      mainWriteUrl: normalizedMainUrl,
      logWriteUrl: effectiveLogWriteUrl,
      maxConnections,
      logger: getLogger(LogCategories.INFRA.MONGO),
      metrics,
      mongoModelBinder: mongoDeps.mongoModelBinder,
      transactionRunner: transactionRunner ?? mongoDeps.transactionRunner
    };
  };

  if (dialect === 'oceanbase') {
    const rawMainUrl =
      options?.mainWriteUrl ?? process.env.OCEANBASE_DB_URI ?? serviceEnv.OCEANBASE_DB_URI;
    if ((rawMainUrl?.trim() ?? '').length === 0) {
      throw new DbConfigurationError(
        'OCEANBASE_DB_URI must be configured when DB_DIALECT is "oceanbase" (vector DB OCEANBASE_URL / SEEKDB_URL is isolated and never used as fallback)'
      );
    }

    const rawLogUrl =
      options !== undefined && 'logWriteUrl' in options
        ? options.logWriteUrl
        : (process.env.OCEANBASE_LOG_DB_URI ?? serviceEnv.OCEANBASE_LOG_DB_URI);
    const rawReadUrl =
      options !== undefined && 'mainReadUrl' in options
        ? options.mainReadUrl
        : (process.env.OCEANBASE_DB_READ_URI ?? serviceEnv.OCEANBASE_DB_READ_URI);

    const topology = normalizeOceanBaseTopologyUrls({
      mainWriteUrl: rawMainUrl,
      mainReadUrl: rawReadUrl,
      logWriteUrl: rawLogUrl
    });

    const fallbackMongoMainUrl = (process.env.MONGODB_URI ?? '').trim();
    if (options?.requireLegacyMongo && fallbackMongoMainUrl.length === 0) {
      throw new DbConfigurationError(
        `Application startup in Phase 1A requires MONGODB_URI even when DB_DIALECT=${dialect} because legacy Mongo-backed startup modules are still active`
      );
    }

    const oceanBaseDeps = createOceanBaseRuntimeDeps({
      ...topology,
      maxConnections,
      ...options?.oceanBasePool
    });

    const oceanBaseLogger = getLogger(LogCategories.INFRA.OCEANBASE ?? LogCategories.INFRA.MONGO);
    // 渐进迁移混合模式：已接入 DAL 但尚未实现 OceanBase 的 Mongo 专用仓储及其事务继续通过伴生 Mongo Runtime 执行；
    // 已具备双实现的仓储仍严格路由到 OceanBase。仅当进程显式配置了 `process.env.MONGODB_URI` 时挂载，
    // 绝不回退 `serviceEnv.MONGODB_URI` 的本地开发默认串，保证纯 OceanBase 部署真正 fail-closed。
    const fallbackMongo =
      fallbackMongoMainUrl.length > 0
        ? buildMongoRuntimeConfig({
            mainWriteUrl: fallbackMongoMainUrl,
            logWriteUrl: process.env.MONGODB_LOG_URI
          })
        : undefined;

    return configureDbRuntime({
      dialect: 'oceanbase',
      ...topology,
      maxConnections,
      logger: oceanBaseLogger,
      metrics,
      oceanBaseExecutorResolver:
        options?.oceanBaseExecutorResolver ?? oceanBaseDeps.oceanBaseExecutorResolver,
      transactionRunner: options?.transactionRunner ?? oceanBaseDeps.transactionRunner,
      closeHandler: oceanBaseDeps.closeHandler,
      fallbackMongo
    });
  }

  const rawLogWriteUrl =
    options !== undefined && 'logWriteUrl' in options
      ? options.logWriteUrl
      : (process.env.MONGODB_LOG_URI ?? serviceEnv.MONGODB_LOG_URI);

  return configureDbRuntime({
    dialect: 'mongo',
    ...buildMongoRuntimeConfig({
      mainWriteUrl: options?.mainWriteUrl,
      logWriteUrl: rawLogWriteUrl,
      transactionRunner: options?.transactionRunner
    })
  });
};
