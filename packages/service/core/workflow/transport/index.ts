import { AsyncLocalStorage } from 'node:async_hooks';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import {
  WORKFLOW_REALTIME_DEFAULT_CONCURRENCY,
  workflowRealtimeMQService,
  type WorkflowRealtimeMQService
} from '@fastgpt/dal/redis/bullmq/services/workflowRealtime';
import { workflowRunStateStore } from '@fastgpt/dal/redis/workflow/runState';
import {
  assertWorkflowRunInputSizeWithinLimit,
  workflowRunPayloadStore,
  WorkflowRunInputPayloadSchema,
  WorkflowRunResultPayloadSchema,
  type WorkflowRunInputPayload,
  type WorkflowRunPayloadStore,
  type WorkflowRunResultPayload
} from '@fastgpt/dal/redis/workflow/runPayload';
import type {
  ParsedWorkflowStreamEntry,
  WorkflowStreamSseItem,
  WorkflowStreamTerminalPayload
} from '@fastgpt/dal/redis/workflow/stream';
import { isProcessDraining } from '../../../common/db/dalRuntime';
import { getCurrentRequestOrigins } from '../../../common/http/requestContext';
import { getLogger, LogCategories } from '../../../common/logger';
import {
  registerLocalWorkflowDrainer,
  type LocalWorkflowRunDrainParams
} from '../../../common/system/abort';
import { stripPrivateFileUrlsForTransport } from '../dispatch/context/file';
import { checkWorkflowStreamRedisMemoryPressure } from '../stream/memoryGuard';
import {
  estimateWorkflowStreamFrameBytes,
  filterWorkflowStreamFrameForSubscriber,
  getWorkflowStreamMux,
  WORKFLOW_STREAM_OBSERVER_IDLE_TIMEOUT_MS,
  WORKFLOW_STREAM_SUBSCRIBER_MAX_QUEUED_BYTES,
  WORKFLOW_STREAM_SUBSCRIBER_MAX_QUEUED_FRAMES,
  type WorkflowStreamMux,
  type WorkflowStreamSubscribeOptions,
  type WorkflowStreamSubscription
} from '../stream/mux';
import { WorkflowStreamWriter } from '../stream/writer';
import { WorkflowServiceUnavailableError } from './errors';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);
/** 模块初始化期捕获空 AsyncLocalStorage 快照，切断 HTTP 请求上下文泄漏到工作流执行内核。 */
const runOutsideAsyncLocalStorage = AsyncLocalStorage.snapshot();

/** 入队前剥离 `wf:input:{runId}` 中私有 S3 文件临时预签名 URL，确保跨进程与本机路径遵循同一最小载荷契约。 */
export const sanitizeWorkflowRunInputForTransport = <T extends WorkflowRunInputPayload>(
  input: T
): T => {
  const authorizedObjectKeys = new Set<string>();
  for (const item of input.authorizedFiles) {
    if (item.sourceType === 'chatObject') authorizedObjectKeys.add(item.objectKey);
  }
  const strip = <V>(value: V) => stripPrivateFileUrlsForTransport(value, authorizedObjectKeys);
  const currentRequestOrigins = getCurrentRequestOrigins();
  const requestContext =
    input.requestContext.requestOrigins === undefined && currentRequestOrigins?.length
      ? { ...input.requestContext, requestOrigins: [...currentRequestOrigins] }
      : input.requestContext;
  const base = {
    ...input,
    requestContext,
    userContent: strip(input.userContent),
    ...(input.query !== undefined ? { query: strip(input.query) } : {}),
    ...(input.extraMessages !== undefined ? { extraMessages: strip(input.extraMessages) } : {}),
    ...(input.activeCheckpoint !== undefined
      ? { activeCheckpoint: strip(input.activeCheckpoint) }
      : {}),
    ...(input.answeringInterrupt !== undefined
      ? { answeringInterrupt: strip(input.answeringInterrupt) }
      : {}),
    ...(input.interruptAnswers !== undefined
      ? { interruptAnswers: strip(input.interruptAnswers) }
      : {})
  };
  if (input.kind === 'appChat' || input.kind === 'appTest') {
    return {
      ...base,
      variables: strip(input.variables),
      ...(input.pluginInputVariables !== undefined
        ? { pluginInputVariables: strip(input.pluginInputVariables) }
        : {})
    } as T;
  }
  return base as T;
};

export type WorkflowRunTransportEnqueueParams = {
  input: WorkflowRunInputPayload;
};

export type WorkflowRunTransport = {
  readonly mode: 'bullmq' | 'loopback';
  /** 检查流式 Redis 内存水位是否需降级为当前 API Pod 本机直跑（仅 BullMQ 传输实现）。 */
  shouldFallbackToLocal?: () => Promise<boolean>;
  enqueue: (params: WorkflowRunTransportEnqueueParams) => Promise<void>;
  removePendingJob: (params: { runId: string; epoch: number }) => Promise<boolean>;
  /** 探测无租约（如无持久化 v1）任务在底层调度器中是否仍存活；探测异常原样上抛供调用方下轮重试。 */
  isRunAlive: (params: { runId: string; epoch: number }) => Promise<boolean>;
  subscribeStream: (options: WorkflowStreamSubscribeOptions) => Promise<WorkflowStreamSubscription>;
  getResult: (
    runId: string,
    expectedEpoch?: number
  ) => Promise<WorkflowRunResultPayload | undefined>;
  deleteInput: (runId: string) => Promise<boolean>;
};

export type WorkflowRealtimeLoopbackExecutor = (params: {
  input: WorkflowRunInputPayload;
  writer: WorkflowStreamWriter;
  setResult: (result: WorkflowRunResultPayload) => Promise<void>;
  /** 本机降级直跑模式下由 HTTP 持租端透传的明确失租信号（续租 CAS 返回 false）。 */
  leaseLostSignal?: AbortSignal;
  /** 本机降级直跑模式下由执行器在 DB 落盘后立即调用的幂等释租回调（独立于慢客户端读流速度）。 */
  releaseLocalLease?: () => Promise<void> | void;
  /** 标识进程内执行（未写 Redis `wf:input`），跳过冗余 Redis 读写。 */
  isLocalExecution?: boolean;
}) => Promise<void>;

/**
 * 生产环境 BullMQ + WorkflowStreamMux 传输实现。
 */
export class BullMQWorkflowRunTransport implements WorkflowRunTransport {
  readonly mode = 'bullmq' as const;

  private readonly mqService: Pick<
    WorkflowRealtimeMQService,
    'enqueueRun' | 'removePendingJob' | 'isJobAlive'
  > & { hasJob?: WorkflowRealtimeMQService['hasJob'] };
  private readonly payloadStore: Pick<
    WorkflowRunPayloadStore,
    'setInput' | 'deleteInput' | 'getResult'
  >;
  private readonly getMux: () => Pick<WorkflowStreamMux, 'subscribe'>;
  private readonly checkMemoryPressure: () => Promise<{ blocked: boolean }>;

  constructor({
    mqService = workflowRealtimeMQService,
    payloadStore = workflowRunPayloadStore,
    getMux = getWorkflowStreamMux,
    checkMemoryPressure = () => checkWorkflowStreamRedisMemoryPressure()
  }: {
    mqService?: Pick<
      WorkflowRealtimeMQService,
      'enqueueRun' | 'removePendingJob' | 'isJobAlive'
    > & { hasJob?: WorkflowRealtimeMQService['hasJob'] };
    payloadStore?: Pick<WorkflowRunPayloadStore, 'setInput' | 'deleteInput' | 'getResult'>;
    getMux?: () => Pick<WorkflowStreamMux, 'subscribe'>;
    checkMemoryPressure?: () => Promise<{ blocked: boolean }>;
  } = {}) {
    this.mqService = mqService;
    this.payloadStore = payloadStore;
    this.getMux = getMux;
    this.checkMemoryPressure = checkMemoryPressure;
  }

  async shouldFallbackToLocal(): Promise<boolean> {
    return (await this.checkMemoryPressure()).blocked;
  }

  async enqueue({ input }: WorkflowRunTransportEnqueueParams): Promise<void> {
    const parsedInput = WorkflowRunInputPayloadSchema.parse(
      sanitizeWorkflowRunInputForTransport(input)
    );
    await this.payloadStore.setInput(parsedInput);
    try {
      await this.mqService.enqueueRun({
        runId: parsedInput.runId,
        epoch: parsedInput.epoch,
        kind: parsedInput.kind
      });
    } catch (error) {
      let confirmedNotStarted = false;
      try {
        const removed = await this.mqService.removePendingJob({
          runId: parsedInput.runId,
          epoch: parsedInput.epoch
        });
        confirmedNotStarted =
          removed ||
          Boolean(
            this.mqService.hasJob &&
            !(await this.mqService.hasJob({ runId: parsedInput.runId, epoch: parsedInput.epoch }))
          );
      } catch {
        confirmedNotStarted = false;
      }

      if (confirmedNotStarted) {
        await this.payloadStore.deleteInput(parsedInput.runId).catch(() => undefined);
        throw error;
      }
      throw new WorkflowServiceUnavailableError({
        reason: 'enqueue_indeterminate',
        message:
          'Workflow enqueue outcome is indeterminate; worker may have already claimed the run',
        cause: error
      });
    }
  }

  removePendingJob(params: { runId: string; epoch: number }): Promise<boolean> {
    return this.mqService.removePendingJob(params);
  }

  async isRunAlive(params: { runId: string; epoch: number }): Promise<boolean> {
    if (await this.mqService.isJobAlive(params)) return true;
    const state = await workflowRunStateStore.getState(params.runId).catch(() => undefined);
    if (!state || state.phase === 'terminal_sealed') return false;
    const activeEpoch = state.phase === 'scheduled' ? state.scheduledEpoch : state.epoch;
    if (activeEpoch > 0 && activeEpoch !== params.epoch) {
      return this.mqService.isJobAlive({ runId: params.runId, epoch: activeEpoch });
    }
    return false;
  }

  subscribeStream(options: WorkflowStreamSubscribeOptions): Promise<WorkflowStreamSubscription> {
    return this.getMux().subscribe(options);
  }

  getResult(runId: string, expectedEpoch?: number): Promise<WorkflowRunResultPayload | undefined> {
    return this.payloadStore.getResult(runId, expectedEpoch);
  }

  deleteInput(runId: string): Promise<boolean> {
    return this.payloadStore.deleteInput(runId);
  }
}

type TransportRegistry = {
  overrideTransport?: WorkflowRunTransport;
  bullmqTransport?: BullMQWorkflowRunTransport;
  loopbackTransport?: LoopbackWorkflowRunTransport;
  loopbackExecutors: Map<string, WorkflowRealtimeLoopbackExecutor>;
  activeLocalRuns: Set<Promise<void>>;
  localDrainerRegistered: boolean;
  localMaxConcurrencyOverride?: number;
};

const TRANSPORT_REGISTRY_SYMBOL = Symbol.for('@fastgpt/service/workflow-run-transport-registry');

const getTransportRegistry = (): TransportRegistry => {
  const existing = Reflect.get(globalThis, TRANSPORT_REGISTRY_SYMBOL) as
    | TransportRegistry
    | undefined;
  if (existing) return existing;
  const created: TransportRegistry = {
    loopbackExecutors: new Map(),
    activeLocalRuns: new Set(),
    localDrainerRegistered: false
  };
  Reflect.set(globalThis, TRANSPORT_REGISTRY_SYMBOL, created);
  return created;
};

const waitSettledWithin = async (
  promises: readonly Promise<void>[],
  timeoutMs: number
): Promise<boolean> => {
  if (promises.length === 0) return true;
  const allDone = Promise.allSettled(promises).then(() => true);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return allDone;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      allDone,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const ensureLocalFallbackDrainerRegistered = (registry: TransportRegistry) => {
  if (registry.localDrainerRegistered) return;
  registry.localDrainerRegistered = true;
  registerLocalWorkflowDrainer(
    async ({ timeoutMs, onTimeout, shutdownGraceMs }: LocalWorkflowRunDrainParams) => {
      if (registry.activeLocalRuns.size === 0) return;
      const done = await waitSettledWithin(Array.from(registry.activeLocalRuns), timeoutMs);
      if (done || registry.activeLocalRuns.size === 0) return;
      await onTimeout();
      if (registry.activeLocalRuns.size > 0 && shutdownGraceMs > 0) {
        await waitSettledWithin(Array.from(registry.activeLocalRuns), shutdownGraceMs);
      }
    }
  );
};

/** 注册进程内工作流执行器（供高水位本机直跑与 Vitest 无 Redis 单测复用同一 Worker 内核）。 */
export const registerWorkflowLoopbackExecutor = (
  kind: WorkflowRunInputPayload['kind'],
  executor: WorkflowRealtimeLoopbackExecutor
): void => {
  getTransportRegistry().loopbackExecutors.set(kind, executor);
};

export type LocalFallbackHttpResponse = {
  closed?: boolean;
  destroyed?: boolean;
  writableEnded?: boolean;
  writableNeedDrain?: boolean;
  once?: (event: string, listener: () => void) => unknown;
  off?: (event: string, listener: () => void) => unknown;
};

export type LocalFallbackExecutionHandle = {
  /** HTTP 侧断连时调用：立刻清空本地背压缓冲与监听器（不中止后台执行器，遵循统一 V1/V2 断连语义）。 */
  detach: () => void;
  promise: Promise<
    | {
        kind: 'terminal';
        terminal: WorkflowStreamTerminalPayload;
        result?: WorkflowRunResultPayload;
      }
    | { kind: 'disconnected' }
  >;
};

/**
 * 流式 Redis 超水位时的极简本机 API Pod 直跑执行器：
 * - 同步原子准入：处于 `isProcessDraining()` 或活跃并发达到上限（默认 50）立即抛 503，绝不绕过停机排空或造第二套内存排队队列；
 * - 零 Redis 载荷/流写入、零历史帧堆积；复用 Mux 256 帧 / 4 MiB / 暂停超时保护，慢连接溢出时清缓冲并以 `stream_truncated` 结束不完整 HTTP 流；
 * - 透传持租端 `leaseLostSignal` 与 `releaseLocalLease`，明确失租立即中止并阻断 DB 覆写，正常/异常落盘后立刻释租（独立于慢客户端读流速度）；
 * - 全部已准入任务同步登记至 `activeLocalRuns` 并接入阶段 A 优雅停机排空。
 */
export const startLocalFallbackWorkflowRun = ({
  input,
  stream,
  res,
  canReadModerationRecords,
  idleTimeoutMs = WORKFLOW_STREAM_OBSERVER_IDLE_TIMEOUT_MS,
  maxConcurrency,
  maxQueuedFrames = WORKFLOW_STREAM_SUBSCRIBER_MAX_QUEUED_FRAMES,
  maxQueuedBytes = WORKFLOW_STREAM_SUBSCRIBER_MAX_QUEUED_BYTES,
  runInRequestContext,
  leaseLostSignal,
  adoptLocalLease,
  handoffLocalLease,
  onStarted,
  writeSseItem,
  onTerminal
}: {
  input: WorkflowRunInputPayload;
  stream: boolean;
  res: LocalFallbackHttpResponse;
  canReadModerationRecords: boolean;
  idleTimeoutMs?: number;
  maxConcurrency?: number;
  maxQueuedFrames?: number;
  maxQueuedBytes?: number;
  runInRequestContext: <T>(fn: () => T) => T;
  leaseLostSignal?: AbortSignal;
  adoptLocalLease?: () => (() => Promise<void> | void) | undefined;
  /** DAL I3：执行器遇到事务结果未知错误时停止本地续租、保留租约至 TTL，防止提前释租。 */
  handoffLocalLease?: () => void;
  onStarted?: () => Promise<void> | void;
  writeSseItem?: (item: WorkflowStreamSseItem) => boolean | void;
  onTerminal?: (params: {
    terminal: WorkflowStreamTerminalPayload;
    result?: WorkflowRunResultPayload;
  }) => Promise<void> | void;
}): LocalFallbackExecutionHandle => {
  const registry = getTransportRegistry();
  ensureLocalFallbackDrainerRegistered(registry);

  // 1. 同步原子准入闸门（位于任何 await 之前，杜绝 SIGTERM 排空启动后仍有新降级任务漏入）。
  if (isProcessDraining()) {
    throw new WorkflowServiceUnavailableError({
      reason: 'queue_timeout',
      message: 'Workflow server is draining; rejecting new local fallback run'
    });
  }
  const effectiveMaxConcurrency =
    maxConcurrency ?? registry.localMaxConcurrencyOverride ?? WORKFLOW_REALTIME_DEFAULT_CONCURRENCY;
  if (registry.activeLocalRuns.size >= effectiveMaxConcurrency) {
    throw new WorkflowServiceUnavailableError({
      reason: 'queue_timeout',
      message: 'Local workflow fallback concurrency limit reached. Please retry later.'
    });
  }

  const executor = registry.loopbackExecutors.get(input.kind);
  if (!executor) {
    throw new Error(`No local workflow executor registered for kind: ${input.kind}`);
  }

  // 本机降级不移交 Worker CAS 换 token：保留 API Pod 原 token 续租并将失租信号与落盘释租权直接注入执行器。
  const localInput = WorkflowRunInputPayloadSchema.parse(
    sanitizeWorkflowRunInputForTransport({ ...input, lease: undefined })
  );
  const rawReleaseLocalLease = adoptLocalLease?.();
  let localLeaseReleased = false;
  const releaseLocalLease = rawReleaseLocalLease
    ? async () => {
        if (localLeaseReleased) return;
        localLeaseReleased = true;
        await Promise.resolve(rawReleaseLocalLease()).catch(() => undefined);
      }
    : undefined;
  const httpDeferred = Promise.withResolvers<
    | {
        kind: 'terminal';
        terminal: WorkflowStreamTerminalPayload;
        result?: WorkflowRunResultPayload;
      }
    | { kind: 'disconnected' }
  >();
  httpDeferred.promise.catch(() => undefined);

  let httpDetached = false;
  let starting = false;
  let paused = false;
  let pauseTimer: ReturnType<typeof setTimeout> | undefined;
  let drainListener: (() => void) | undefined;
  let localResult: WorkflowRunResultPayload | undefined;
  let terminalResult: WorkflowRunResultPayload | undefined;
  let queuedBytes = 0;
  const queuedFrames: ParsedWorkflowStreamEntry[] = [];

  const clearPauseTimer = () => {
    if (pauseTimer !== undefined) {
      clearTimeout(pauseTimer);
      pauseTimer = undefined;
    }
  };

  const cleanupHttp = () => {
    clearPauseTimer();
    if (drainListener && typeof res.off === 'function') {
      res.off('drain', drainListener);
      drainListener = undefined;
    }
    queuedFrames.length = 0;
    queuedBytes = 0;
    terminalResult = undefined;
  };

  const failHttp = (error: unknown) => {
    if (httpDetached) return;
    httpDetached = true;
    cleanupHttp();
    httpDeferred.reject(error);
  };

  const detachWithOverflow = (reason: 'buffer_limit' | 'paused_idle_timeout') => {
    logger.warn('Slow local fallback workflow client detached', {
      runId: localInput.runId,
      epoch: localInput.epoch,
      reason,
      queuedFrames: queuedFrames.length,
      queuedBytes
    });
    failHttp(
      new WorkflowServiceUnavailableError({
        reason: 'stream_truncated',
        message:
          'Workflow stream subscriber exceeded backpressure limit or stalled before completion'
      })
    );
  };

  const pauseHttp = () => {
    if (httpDetached || paused) return;
    paused = true;
    if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
      pauseTimer = setTimeout(() => {
        pauseTimer = undefined;
        if (!httpDetached && paused) detachWithOverflow('paused_idle_timeout');
      }, idleTimeoutMs);
      pauseTimer.unref?.();
    }
    if (typeof res.once === 'function' && !drainListener) {
      const onDrain = () => {
        drainListener = undefined;
        clearPauseTimer();
        paused = false;
        flushQueue();
      };
      drainListener = onDrain;
      res.once('drain', onDrain);
    }
  };

  const deliverFrame = (frame: ParsedWorkflowStreamEntry) => {
    if (httpDetached) return;
    if (frame.kind === 'started') {
      starting = true;
      void Promise.resolve()
        .then(() => runInRequestContext(() => onStarted?.()))
        .then(() => {
          starting = false;
          if (!httpDetached) flushQueue();
        }, failHttp);
      return;
    }

    if (frame.kind === 'sse') {
      if (!stream || !writeSseItem) return;
      for (let i = 0; i < frame.payload.items.length; i++) {
        if (httpDetached || res.closed || res.writableEnded || res.destroyed) return;
        let ok: boolean | void;
        try {
          ok = runInRequestContext(() => writeSseItem(frame.payload.items[i]));
        } catch (error) {
          failHttp(error);
          return;
        }
        if (ok === false || res.writableNeedDrain === true) {
          if (i + 1 < frame.payload.items.length) {
            const remainder: ParsedWorkflowStreamEntry = {
              ...frame,
              payload: { items: frame.payload.items.slice(i + 1) }
            };
            const remainderBytes = estimateWorkflowStreamFrameBytes(remainder);
            if (
              queuedFrames.length >= maxQueuedFrames ||
              queuedBytes + remainderBytes > maxQueuedBytes
            ) {
              detachWithOverflow('buffer_limit');
              return;
            }
            queuedFrames.unshift(remainder);
            queuedBytes += remainderBytes;
          }
          pauseHttp();
          return;
        }
      }
      return;
    }

    // terminal 帧：直接消费单次 terminalResult 并立即清空引用，绝不驻留 Map。
    const resultSnapshot = terminalResult ?? localResult;
    terminalResult = undefined;
    localResult = undefined;
    httpDetached = true;
    cleanupHttp();
    void Promise.resolve()
      .then(() =>
        runInRequestContext(() => onTerminal?.({ terminal: frame.payload, result: resultSnapshot }))
      )
      .then(
        () =>
          httpDeferred.resolve({
            kind: 'terminal',
            terminal: frame.payload,
            result: resultSnapshot
          }),
        (error) => httpDeferred.reject(error)
      );
  };

  const flushQueue = () => {
    while (!httpDetached && !starting && !paused && queuedFrames.length > 0) {
      const next = queuedFrames.shift()!;
      queuedBytes = Math.max(0, queuedBytes - estimateWorkflowStreamFrameBytes(next));
      deliverFrame(next);
    }
  };

  let terminalReceived = false;
  const writer = new WorkflowStreamWriter({
    runId: localInput.runId,
    epoch: localInput.epoch,
    batchIntervalMs: 0,
    throttleTier1IntervalMs: 0,
    throttleTier2IntervalMs: 0,
    hardCapBytes: Number.POSITIVE_INFINITY,
    onLocalFrame: ({ seq, kind, payload }) => {
      if (kind === 'terminal') {
        terminalReceived = true;
      }
      if (httpDetached || (!stream && kind === 'sse')) return;
      if (kind === 'terminal') {
        terminalResult = localResult;
        localResult = undefined;
      }
      const frame = filterWorkflowStreamFrameForSubscriber({
        frame: { id: `${Date.now()}-${seq}`, seq, kind, payload } as ParsedWorkflowStreamEntry,
        canReadModerationRecords
      });
      if (starting || paused || queuedFrames.length > 0) {
        const frameBytes = estimateWorkflowStreamFrameBytes(frame);
        if (queuedFrames.length >= maxQueuedFrames || queuedBytes + frameBytes > maxQueuedBytes) {
          detachWithOverflow('buffer_limit');
          return;
        }
        queuedFrames.push(frame);
        queuedBytes += frameBytes;
        return;
      }
      deliverFrame(frame);
    }
  });

  // 2. 同步登记在途执行 Promise（先于微任务启动），确保并发与阶段 A 优雅停机排空零竞态窗口。
  const runDone = Promise.withResolvers<void>();
  registry.activeLocalRuns.add(runDone.promise);

  queueMicrotask(() =>
    runOutsideAsyncLocalStorage(() => {
      void (async () => {
        let outcomeUnknownError: unknown;
        try {
          await executor({
            input: localInput,
            writer,
            leaseLostSignal,
            releaseLocalLease,
            isLocalExecution: true,
            setResult: async (result) => {
              localResult = WorkflowRunResultPayloadSchema.parse(result);
            }
          });
        } catch (error) {
          if (isDbTransactionOutcomeUnknownError(error)) {
            outcomeUnknownError = error;
            logger.error('Local fallback workflow executor hit unknown DB transaction outcome', {
              runId: localInput.runId,
              error
            });
            handoffLocalLease?.();
            if (!httpDetached) {
              httpDetached = true;
              cleanupHttp();
              httpDeferred.reject(error);
            }
            return;
          }
          logger.error('Local fallback workflow executor threw unhandled error', {
            runId: localInput.runId,
            error
          });
          await Promise.resolve(releaseLocalLease?.()).catch(() => undefined);
          await writer.finish({
            status: 'error',
            error: { message: error instanceof Error ? error.message : String(error) }
          });
        } finally {
          // 防止 executor 提前 return 且未写 terminal 帧时导致 httpDeferred 永久悬空死锁；
          // DAL I3 事务结果未知时保留租约并跳过常规错误终态帧与兜底释租。
          if (outcomeUnknownError === undefined && !terminalReceived && !httpDetached) {
            await writer
              .finish({
                status: 'error',
                error: { message: 'Workflow local executor exited without emitting terminal frame' }
              })
              .catch(() => undefined);
          }
          writer.dispose();
          if (outcomeUnknownError === undefined) {
            await Promise.resolve(releaseLocalLease?.()).catch(() => undefined);
          }
          localResult = undefined;
          registry.activeLocalRuns.delete(runDone.promise);
          runDone.resolve();
        }
      })();
    })
  );

  return {
    detach: () => {
      if (httpDetached) return;
      httpDetached = true;
      cleanupHttp();
      httpDeferred.resolve({ kind: 'disconnected' });
    },
    promise: httpDeferred.promise
  };
};

type LoopbackSubscriber = {
  canReadModerationRecords: boolean;
  onFrame: (frame: ParsedWorkflowStreamEntry) => boolean | void;
  onCatchupComplete?: (info: { reachedTerminal: boolean }) => boolean | void;
  onGap?: (info: { expectedSeq: number; actualSeq: number }) => void;
  onError?: (error: unknown) => void;
  paused: boolean;
  closed: boolean;
  reachedTerminal: boolean;
  lastDeliveredSeq: number;
  queuedFrames: ParsedWorkflowStreamEntry[];
};

type LoopbackRunState = {
  runId: string;
  epoch: number;
  input: WorkflowRunInputPayload;
  frames: ParsedWorkflowStreamEntry[];
  subscribers: Set<LoopbackSubscriber>;
  started: boolean;
  cancelled: boolean;
  finished: boolean;
};

/**
 * Vitest 默认无 Redis 进程内轻量 Loopback 测试传输桩：
 * 保留相同的 URL 剥离、JSON 往返与 Zod 校验、空 ALS 隔离及 `WorkflowStreamWriter` 帧协议，不承担生产本机调度职责。
 */
export class LoopbackWorkflowRunTransport implements WorkflowRunTransport {
  readonly mode = 'loopback' as const;
  private readonly runs = new Map<string, LoopbackRunState>();
  private readonly results = new Map<string, WorkflowRunResultPayload>();

  private deliverToSub(sub: LoopbackSubscriber, rawFrame: ParsedWorkflowStreamEntry) {
    if (sub.closed || sub.reachedTerminal || rawFrame.seq <= sub.lastDeliveredSeq) return;
    const expectedSeq = sub.lastDeliveredSeq + 1;
    if (rawFrame.seq > expectedSeq) {
      sub.closed = true;
      sub.queuedFrames.length = 0;
      if (sub.onGap) sub.onGap({ expectedSeq, actualSeq: rawFrame.seq });
      else
        sub.onError?.(new Error(`Workflow stream frame gap (${expectedSeq} -> ${rawFrame.seq})`));
      return;
    }
    const frame = filterWorkflowStreamFrameForSubscriber({
      frame: rawFrame,
      canReadModerationRecords: sub.canReadModerationRecords
    });
    sub.lastDeliveredSeq = frame.seq;
    if (sub.paused) {
      sub.queuedFrames.push(frame);
      return;
    }
    try {
      const keepGoing = sub.onFrame(frame);
      if (frame.kind === 'terminal') sub.reachedTerminal = true;
      if (keepGoing === false && !sub.reachedTerminal && !sub.closed) sub.paused = true;
    } catch (error) {
      sub.onError?.(error);
    }
  }

  async enqueue({ input }: WorkflowRunTransportEnqueueParams): Promise<void> {
    const parsedInput = WorkflowRunInputPayloadSchema.parse(
      JSON.parse(JSON.stringify(sanitizeWorkflowRunInputForTransport(input)))
    );
    assertWorkflowRunInputSizeWithinLimit({
      serialized: JSON.stringify(parsedInput),
      operation: 'loopbackWorkflowTransport.enqueue'
    });
    const key = `${parsedInput.runId}:${parsedInput.epoch}`;
    const state: LoopbackRunState = {
      runId: parsedInput.runId,
      epoch: parsedInput.epoch,
      input: parsedInput,
      frames: [],
      subscribers: new Set(),
      started: false,
      cancelled: false,
      finished: false
    };
    this.runs.set(key, state);

    queueMicrotask(() =>
      runOutsideAsyncLocalStorage(() => {
        if (state.cancelled || state.started) return;
        state.started = true;
        const executor = getTransportRegistry().loopbackExecutors.get(state.input.kind);
        if (!executor) {
          const errFrame: ParsedWorkflowStreamEntry = {
            id: `${Date.now()}-0`,
            seq: 0,
            kind: 'terminal',
            payload: {
              status: 'error',
              error: { message: `No loopback executor registered for kind: ${state.input.kind}` }
            }
          };
          state.frames.push(errFrame);
          state.finished = true;
          for (const sub of Array.from(state.subscribers)) this.deliverToSub(sub, errFrame);
          return;
        }
        const writer = new WorkflowStreamWriter({
          runId: state.runId,
          epoch: state.epoch,
          batchIntervalMs: 0,
          onLocalFrame: ({ seq, kind, payload }) => {
            const entry = {
              id: `${Date.now()}-${seq}`,
              seq,
              kind,
              payload
            } as ParsedWorkflowStreamEntry;
            state.frames.push(entry);
            if (entry.kind === 'terminal') state.finished = true;
            for (const sub of Array.from(state.subscribers)) this.deliverToSub(sub, entry);
          }
        });
        void executor({
          input: state.input,
          writer,
          isLocalExecution: true,
          setResult: async (result) => {
            const parsed = WorkflowRunResultPayloadSchema.parse(JSON.parse(JSON.stringify(result)));
            this.results.set(parsed.runId, parsed);
          }
        })
          .then(
            () => {
              if (!state.finished) {
                return writer.finish({
                  status: 'error',
                  error: {
                    message: 'Workflow loopback executor exited without emitting terminal frame'
                  }
                });
              }
            },
            (error) =>
              writer.finish({
                status: 'error',
                error: { message: error instanceof Error ? error.message : String(error) }
              })
          )
          .catch(() => undefined);
      })
    );
  }

  async removePendingJob({ runId, epoch }: { runId: string; epoch: number }): Promise<boolean> {
    const key = `${runId}:${epoch}`;
    const state = this.runs.get(key);
    if (!state || state.started || state.finished) return false;
    state.cancelled = true;
    this.runs.delete(key);
    return true;
  }

  async isRunAlive({ runId, epoch }: { runId: string; epoch: number }): Promise<boolean> {
    const state = this.runs.get(`${runId}:${epoch}`);
    return Boolean(state && !state.cancelled && !state.finished);
  }

  async subscribeStream(
    options: WorkflowStreamSubscribeOptions
  ): Promise<WorkflowStreamSubscription> {
    const key = `${options.runId}:${options.epoch}`;
    const state = this.runs.get(key);
    const sub: LoopbackSubscriber = {
      canReadModerationRecords: Boolean(options.canReadModerationRecords),
      onFrame: options.onFrame,
      onCatchupComplete: options.onCatchupComplete,
      onGap: options.onGap,
      onError: options.onError,
      paused: false,
      closed: false,
      reachedTerminal: false,
      lastDeliveredSeq: -1,
      queuedFrames: []
    };
    const handle: WorkflowStreamSubscription = {
      pause: () => {
        if (!sub.closed && !sub.reachedTerminal) sub.paused = true;
      },
      resume: () => {
        if (sub.closed || !sub.paused) return;
        sub.paused = false;
        while (!sub.closed && !sub.paused && !sub.reachedTerminal && sub.queuedFrames.length > 0) {
          const next = sub.queuedFrames.shift()!;
          try {
            const keepGoing = sub.onFrame(next);
            if (next.kind === 'terminal') sub.reachedTerminal = true;
            if (keepGoing === false && !sub.reachedTerminal && !sub.closed) sub.paused = true;
          } catch (error) {
            sub.onError?.(error);
          }
        }
      },
      unsubscribe: async () => {
        sub.closed = true;
        sub.queuedFrames.length = 0;
        state?.subscribers.delete(sub);
        if (state && state.finished && state.subscribers.size === 0) {
          this.runs.delete(key);
          this.results.delete(state.runId);
        }
      },
      getEpoch: () => options.epoch
    };
    options.onSubscription?.(handle);
    if (state) {
      state.subscribers.add(sub);
      for (const frame of state.frames) this.deliverToSub(sub, frame);
    }
    if (!sub.closed && !sub.paused) {
      sub.onCatchupComplete?.({ reachedTerminal: sub.reachedTerminal });
    }
    return handle;
  }

  async getResult(
    runId: string,
    expectedEpoch?: number
  ): Promise<WorkflowRunResultPayload | undefined> {
    const result = this.results.get(runId);
    if (!result) return undefined;
    if (expectedEpoch !== undefined && result.epoch !== expectedEpoch) return undefined;
    return result;
  }

  async deleteInput(runId: string): Promise<boolean> {
    let deleted = false;
    for (const [key, state] of this.runs) {
      if (state.runId === runId && !state.started) {
        this.runs.delete(key);
        deleted = true;
      }
    }
    return deleted;
  }
}

/**
 * 获取当前进程的实时工作流传输层：
 * - 生产环境默认使用 `BullMQWorkflowRunTransport`；
 * - Vitest 测试环境默认使用进程内 `LoopbackWorkflowRunTransport`（可通过 `setWorkflowRunTransportForTest` 覆盖）。
 */
export const getWorkflowRunTransport = (): WorkflowRunTransport => {
  const registry = getTransportRegistry();
  if (registry.overrideTransport) return registry.overrideTransport;
  if (process.env.VITEST === 'true') {
    registry.loopbackTransport ??= new LoopbackWorkflowRunTransport();
    return registry.loopbackTransport;
  }
  registry.bullmqTransport ??= new BullMQWorkflowRunTransport();
  return registry.bullmqTransport;
};

/** 仅单测使用：显式指定或重置全局 `WorkflowRunTransport` 与本机降级并发上限。 */
export const setWorkflowRunTransportForTest = (transport: WorkflowRunTransport | undefined) => {
  getTransportRegistry().overrideTransport = transport;
};

export const setLocalFallbackMaxConcurrencyForTest = (limit: number | undefined) => {
  getTransportRegistry().localMaxConcurrencyOverride = limit;
};
