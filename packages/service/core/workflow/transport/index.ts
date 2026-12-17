import { AsyncLocalStorage } from 'node:async_hooks';
import {
  workflowRealtimeMQService,
  type WorkflowRealtimeMQService
} from '@fastgpt/dal/redis/bullmq/services/workflowRealtime';
import {
  assertWorkflowRunInputSizeWithinLimit,
  workflowRunPayloadStore,
  WorkflowRunInputPayloadSchema,
  WorkflowRunResultPayloadSchema,
  type WorkflowRunInputPayload,
  type WorkflowRunPayloadStore,
  type WorkflowRunResultPayload
} from '@fastgpt/dal/redis/workflow/runPayload';
import type { ParsedWorkflowStreamEntry } from '@fastgpt/dal/redis/workflow/stream';
import { getLogger, LogCategories } from '../../../common/logger';
import {
  registerLocalWorkflowDrainer,
  type LocalWorkflowRunDrainParams
} from '../../../common/system/abort';
import { stripPrivateFileUrlsForTransport } from '../dispatch/context/file';
import { checkWorkflowStreamRedisMemoryPressure } from '../stream/memoryGuard';
import {
  filterWorkflowStreamFrameForSubscriber,
  getWorkflowStreamMux,
  type WorkflowStreamMux,
  type WorkflowStreamSubscribeOptions,
  type WorkflowStreamSubscription
} from '../stream/mux';
import { WorkflowStreamWriter } from '../stream/writer';
import { WorkflowServiceUnavailableError } from './errors';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);
/** 在模块初始化期捕获空 AsyncLocalStorage 快照，供 Loopback 执行器切断 HTTP 请求上下文泄漏，真实模拟跨进程隔离。 */
const runOutsideAsyncLocalStorage = AsyncLocalStorage.snapshot();

/**
 * 统一在入队前剥离 `wf:input:{runId}` 中所有携带私有 S3 `key` 文件项的临时预签名 URL，
 * 确保无论是生产 BullMQ 还是单测 Loopback 都绝不将临时签名下载链接落盘或跨进程透传。
 */
export const sanitizeWorkflowRunInputForTransport = <T extends WorkflowRunInputPayload>(
  input: T
): T => {
  const authorizedObjectKeys = new Set<string>();
  for (const item of input.authorizedFiles) {
    if (item.sourceType === 'chatObject') {
      authorizedObjectKeys.add(item.objectKey);
    }
  }
  const sanitizedBase = {
    ...input,
    userContent: stripPrivateFileUrlsForTransport(input.userContent, authorizedObjectKeys),
    ...(input.query !== undefined
      ? { query: stripPrivateFileUrlsForTransport(input.query, authorizedObjectKeys) }
      : {}),
    ...(input.extraMessages !== undefined
      ? {
          extraMessages: stripPrivateFileUrlsForTransport(input.extraMessages, authorizedObjectKeys)
        }
      : {}),
    ...(input.activeCheckpoint !== undefined
      ? {
          activeCheckpoint: stripPrivateFileUrlsForTransport(
            input.activeCheckpoint,
            authorizedObjectKeys
          )
        }
      : {}),
    ...(input.answeringInterrupt !== undefined
      ? {
          answeringInterrupt: stripPrivateFileUrlsForTransport(
            input.answeringInterrupt,
            authorizedObjectKeys
          )
        }
      : {})
  };
  if (input.kind === 'appChat' || input.kind === 'appTest') {
    return {
      ...sanitizedBase,
      variables: stripPrivateFileUrlsForTransport(input.variables, authorizedObjectKeys),
      ...(input.pluginInputVariables !== undefined
        ? {
            pluginInputVariables: stripPrivateFileUrlsForTransport(
              input.pluginInputVariables,
              authorizedObjectKeys
            )
          }
        : {})
    } as T;
  }
  return sanitizedBase as T;
};

export type WorkflowRunTransportEnqueueParams = {
  input: WorkflowRunInputPayload;
};

export type WorkflowRunTransport = {
  readonly mode: 'bullmq' | 'loopback';
  /** 检查流式 Redis 是否触发内存水位需要降级为当前 API Pod 本机直跑（仅 BullMQ 传输实现）。 */
  shouldFallbackToLocal?: () => Promise<boolean>;
  enqueue: (params: WorkflowRunTransportEnqueueParams) => Promise<void>;
  removePendingJob: (params: { runId: string; epoch: number }) => Promise<boolean>;
  /** 探测无租约（如无持久化 v1）任务在底层调度器中是否仍存活；探测异常原样上抛供调用方下轮重试。 */
  isRunAlive: (params: { runId: string; epoch: number }) => Promise<boolean>;
  subscribeStream: (options: WorkflowStreamSubscribeOptions) => Promise<WorkflowStreamSubscription>;
  getResult: (runId: string) => Promise<WorkflowRunResultPayload | undefined>;
  deleteInput: (runId: string) => Promise<boolean>;
  /** 本机直跑模式下通过内存 AbortSignal 毫秒级中止在途执行（用于 v1 客户端主动断连）。 */
  abortRun?: (params: { runId: string; epoch: number }) => void;
  /** 订阅本机直跑执行器完全落盘退出（含 finally）后的回调；若已退出则立即异步触发。 */
  onRunSettled?: (
    params: { runId: string; epoch: number },
    callback: () => Promise<void> | void
  ) => void;
};

export type WorkflowRealtimeLoopbackExecutor = (params: {
  input: WorkflowRunInputPayload;
  writer: WorkflowStreamWriter;
  setResult: (result: WorkflowRunResultPayload) => Promise<void>;
  /** 本机直跑模式下的内存中止信号（v1 客户端主动断连时同步触发）。 */
  abortSignal?: AbortSignal;
  /** 标识当前处于进程内 Loopback / 本机降级直跑，跳过 Redis `wf:input` 清理与 run 级 Redis stop 订阅。 */
  isLocalExecution?: boolean;
}) => Promise<void>;

/**
 * 生产环境 BullMQ + WorkflowStreamMux 传输实现：
 * - 通过 `shouldFallbackToLocal()` 评估流式 Redis 内存水位（护栏 ②），超限时由上层无感降级为本机 API Pod 直跑；
 * - 正常路径下剥离私有文件临时签名 URL，先落盘 `wf:input:{runId}` 再投递轻量 BullMQ Job（失败按核验结果回滚）；
 * - 读侧复用进程单例 `WorkflowStreamMux`。
 */
export class BullMQWorkflowRunTransport implements WorkflowRunTransport {
  readonly mode = 'bullmq' as const;

  private readonly mqService: Pick<
    WorkflowRealtimeMQService,
    'enqueueRun' | 'removePendingJob' | 'isJobAlive'
  > & {
    hasJob?: WorkflowRealtimeMQService['hasJob'];
  };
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
    > & {
      hasJob?: WorkflowRealtimeMQService['hasJob'];
    };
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
    const status = await this.checkMemoryPressure();
    return status.blocked;
  }

  async enqueue({ input }: WorkflowRunTransportEnqueueParams): Promise<void> {
    const sanitizedInput = sanitizeWorkflowRunInputForTransport(input);
    const parsedInput = WorkflowRunInputPayloadSchema.parse(sanitizedInput);
    await this.payloadStore.setInput(parsedInput);
    try {
      await this.mqService.enqueueRun({
        runId: parsedInput.runId,
        epoch: parsedInput.epoch,
        kind: parsedInput.kind
      });
    } catch (error) {
      // 入队应答丢失属于“结果未知”：先通过 removePendingJob + hasJob 核验任务是否确实未启动。
      // 仅确认未入队或已原子移出等待态时才清理 wf:input；否则保留载荷并抛结果未知错误，防误删运行中任务输入。
      let confirmedNotStarted = false;
      try {
        const removed = await this.mqService.removePendingJob({
          runId: parsedInput.runId,
          epoch: parsedInput.epoch
        });
        if (removed) {
          confirmedNotStarted = true;
        } else if (this.mqService.hasJob) {
          confirmedNotStarted = !(await this.mqService.hasJob({
            runId: parsedInput.runId,
            epoch: parsedInput.epoch
          }));
        }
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

  isRunAlive(params: { runId: string; epoch: number }): Promise<boolean> {
    return this.mqService.isJobAlive(params);
  }

  subscribeStream(options: WorkflowStreamSubscribeOptions): Promise<WorkflowStreamSubscription> {
    return this.getMux().subscribe(options);
  }

  getResult(runId: string): Promise<WorkflowRunResultPayload | undefined> {
    return this.payloadStore.getResult(runId);
  }

  deleteInput(runId: string): Promise<boolean> {
    return this.payloadStore.deleteInput(runId);
  }
}

type LoopbackSubscriber = {
  canReadModerationRecords: boolean;
  onFrame: (frame: ParsedWorkflowStreamEntry) => boolean | void;
  onCatchupComplete?: (info: { reachedTerminal: boolean }) => boolean | void;
  onGap?: (info: { expectedSeq: number; actualSeq: number }) => void;
  onError?: (error: unknown) => void;
  paused: boolean;
  closed: boolean;
  reachedTerminal: boolean;
  pendingCatchupComplete: boolean;
  catchupBoundarySeq: number;
  lastDeliveredSeq: number;
  queuedFrames: ParsedWorkflowStreamEntry[];
};

type LoopbackRunState = {
  runId: string;
  epoch: number;
  input: WorkflowRunInputPayload;
  frames: ParsedWorkflowStreamEntry[];
  subscribers: Set<LoopbackSubscriber>;
  abortController: AbortController;
  settledCallbacks: Array<() => Promise<void> | void>;
  /** 生产降级模式（`retainFrames: false`）下仅在首个订阅者接入前短时缓冲帧，接入或脱钩后立刻置 false。 */
  allowPreSubscribeBuffer: boolean;
  started: boolean;
  cancelled: boolean;
  finished: boolean;
  settled: boolean;
  result?: WorkflowRunResultPayload;
};

const TRANSPORT_REGISTRY_SYMBOL = Symbol.for('@fastgpt/service/workflow-run-transport-registry');

type TransportRegistry = {
  overrideTransport?: WorkflowRunTransport;
  bullmqTransport?: BullMQWorkflowRunTransport;
  loopbackTransport?: LoopbackWorkflowRunTransport;
  localFallbackTransport?: LoopbackWorkflowRunTransport;
  loopbackExecutors: Map<string, WorkflowRealtimeLoopbackExecutor>;
};

const getTransportRegistry = (): TransportRegistry => {
  const existing = Reflect.get(globalThis, TRANSPORT_REGISTRY_SYMBOL) as
    | TransportRegistry
    | undefined;
  if (existing) return existing;
  const created: TransportRegistry = {
    loopbackExecutors: new Map()
  };
  Reflect.set(globalThis, TRANSPORT_REGISTRY_SYMBOL, created);
  return created;
};

/**
 * 注册进程内 Loopback 执行器（供 Vitest 空桩环境驱动与生产 100% 同构的 Worker 内核与帧编解码）。
 */
export const registerWorkflowLoopbackExecutor = (
  kind: WorkflowRunInputPayload['kind'],
  executor: WorkflowRealtimeLoopbackExecutor
): void => {
  getTransportRegistry().loopbackExecutors.set(kind, executor);
};

/**
 * 进程内 Loopback 传输实现（同时承担 Vitest 默认无 Redis 传输与生产流式 Redis 内存超水位时的本机 API Pod 降级直跑）：
 * - 严格经过相同的 URL 剥离、JSON 往返、`WorkflowRunInputPayloadSchema` 校验、`WorkflowStreamWriter` 帧协议与 Worker 内核；
 * - 生产降级模式（`retainFrames: false`）在订阅者接入或脱钩后绝不累积 `frames` 历史，并在结束/异常/退订后立即释放 `runs` 与 `results`；
 * - 生产降级模式（`trackForShutdownDrain: true`）纳入阶段 A 优雅停机排空，确保在途本机直跑先于 DB/Redis 关闭前完成落库。
 */
export class LoopbackWorkflowRunTransport implements WorkflowRunTransport {
  readonly mode = 'loopback' as const;
  private readonly retainFrames: boolean;
  private readonly runs = new Map<string, LoopbackRunState>();
  private readonly results = new Map<string, WorkflowRunResultPayload>();
  private readonly activeRuns = new Set<string>();
  private readonly idleWaiters = new Set<() => void>();

  constructor({
    retainFrames = true,
    trackForShutdownDrain = false
  }: {
    /** 是否在订阅者接入后保留完整历史帧供多订阅者重放（Vitest 默认 true；生产本机降级为 false 实现零帧堆积）。 */
    retainFrames?: boolean;
    /** 是否将活跃本机直跑纳入进程优雅停机阶段 A 排空（生产本机降级单例为 true）。 */
    trackForShutdownDrain?: boolean;
  } = {}) {
    this.retainFrames = retainFrames;
    if (trackForShutdownDrain) {
      registerLocalWorkflowDrainer((params) => this.drainActiveRuns(params));
    }
  }

  private async waitForIdleWithin(timeoutMs: number): Promise<boolean> {
    if (this.activeRuns.size === 0) return true;
    let onIdle: (() => void) | undefined;
    const idlePromise = new Promise<void>((resolve) => {
      onIdle = resolve;
      this.idleWaiters.add(resolve);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        await idlePromise;
        return true;
      }
      return await Promise.race([
        idlePromise.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref?.();
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onIdle) this.idleWaiters.delete(onIdle);
    }
  }

  /** 阶段 A 停机排空：等待本机降级直跑在途任务落库退出，超预算触发本地 shutdown 信号并给予收尾宽限期。 */
  async drainActiveRuns({
    timeoutMs,
    onTimeout,
    shutdownGraceMs
  }: LocalWorkflowRunDrainParams): Promise<void> {
    if (this.activeRuns.size === 0) return;
    const finishedWithinBudget = await this.waitForIdleWithin(timeoutMs);
    if (finishedWithinBudget || this.activeRuns.size === 0) return;
    await onTimeout();
    if (this.activeRuns.size > 0 && shutdownGraceMs > 0) {
      await this.waitForIdleWithin(shutdownGraceMs);
    }
  }

  private stopBufferingFrames(state: LoopbackRunState) {
    state.allowPreSubscribeBuffer = false;
    if (!this.retainFrames) {
      state.frames.length = 0;
    }
  }

  private cleanupRunIfIdle(key: string, state: LoopbackRunState) {
    if (state.subscribers.size > 0) return;
    if (state.finished) {
      state.frames.length = 0;
      state.result = undefined;
      this.results.delete(state.runId);
    }
    if (state.settled) {
      this.runs.delete(key);
    }
  }

  private markRunSettled(key: string, state: LoopbackRunState) {
    if (state.settled) return;
    state.finished = true;
    state.settled = true;
    this.activeRuns.delete(key);
    if (this.activeRuns.size === 0) {
      for (const resolve of Array.from(this.idleWaiters)) {
        resolve();
      }
      this.idleWaiters.clear();
    }
    const callbacks = state.settledCallbacks.splice(0);
    for (const callback of callbacks) {
      void Promise.resolve()
        .then(() => callback())
        .catch((error) => {
          logger.warn('Loopback workflow run settled callback failed', {
            runId: state.runId,
            epoch: state.epoch,
            error
          });
        });
    }
    this.cleanupRunIfIdle(key, state);
  }

  private invokeSubFrame(sub: LoopbackSubscriber, frame: ParsedWorkflowStreamEntry) {
    if (sub.closed || sub.reachedTerminal) return;
    try {
      const keepGoing = sub.onFrame(frame);
      if (frame.kind === 'terminal') {
        sub.reachedTerminal = true;
      }
      if (keepGoing === false && !sub.reachedTerminal && !sub.closed) {
        sub.paused = true;
      }
    } catch (error) {
      sub.onError?.(error);
    }
  }

  private fireCatchupComplete(sub: LoopbackSubscriber) {
    if (sub.closed || !sub.pendingCatchupComplete) return;
    sub.pendingCatchupComplete = false;
    const callback = sub.onCatchupComplete;
    if (!callback) return;
    try {
      const keepGoing = callback({ reachedTerminal: sub.reachedTerminal });
      if (keepGoing === false && !sub.reachedTerminal && !sub.closed) {
        sub.paused = true;
      }
    } catch (error) {
      sub.onError?.(error);
    }
  }

  private deliverToSub(sub: LoopbackSubscriber, rawFrame: ParsedWorkflowStreamEntry) {
    if (sub.closed || sub.reachedTerminal || rawFrame.seq <= sub.lastDeliveredSeq) return;
    const expectedSeq = sub.lastDeliveredSeq + 1;
    if (rawFrame.seq > expectedSeq) {
      sub.closed = true;
      sub.queuedFrames.length = 0;
      if (sub.onGap) {
        sub.onGap({ expectedSeq, actualSeq: rawFrame.seq });
      } else {
        sub.onError?.(
          new Error(
            `Workflow stream frame gap detected (expected seq ${expectedSeq}, got ${rawFrame.seq})`
          )
        );
      }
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
    this.invokeSubFrame(sub, frame);
  }

  private scheduleExecution(key: string, state: LoopbackRunState) {
    queueMicrotask(() =>
      runOutsideAsyncLocalStorage(() => {
        if (state.cancelled || state.started) return;
        state.started = true;

        const executor = getTransportRegistry().loopbackExecutors.get(state.input.kind);
        if (!executor) {
          const missingErrorFrame: ParsedWorkflowStreamEntry = {
            id: `${Date.now()}-0`,
            seq: 0,
            kind: 'terminal',
            payload: {
              status: 'error',
              error: { message: `No loopback executor registered for kind: ${state.input.kind}` }
            }
          };
          if (this.retainFrames || state.allowPreSubscribeBuffer) {
            state.frames.push(missingErrorFrame);
          }
          state.finished = true;
          for (const sub of Array.from(state.subscribers)) {
            this.deliverToSub(sub, missingErrorFrame);
          }
          this.markRunSettled(key, state);
          return;
        }

        const writer = new WorkflowStreamWriter({
          runId: state.runId,
          epoch: state.epoch,
          // 进程内直跑不经 Redis，关闭微批合帧与节流延迟；生产降级直跑不受 Redis 16MB 流截断上限约束。
          batchIntervalMs: 0,
          throttleTier1IntervalMs: 0,
          throttleTier2IntervalMs: 0,
          ...(this.retainFrames ? {} : { hardCapBytes: Number.POSITIVE_INFINITY }),
          onLocalFrame: ({ seq, kind, payload }) => {
            const entry = {
              id: `${Date.now()}-${seq}`,
              seq,
              kind,
              payload
            } as ParsedWorkflowStreamEntry;
            if (this.retainFrames || state.allowPreSubscribeBuffer) {
              state.frames.push(entry);
            }
            if (entry.kind === 'terminal') {
              state.finished = true;
            }
            for (const sub of Array.from(state.subscribers)) {
              this.deliverToSub(sub, entry);
            }
          }
        });

        void (async () => {
          try {
            await executor({
              input: state.input,
              writer,
              abortSignal: state.abortController.signal,
              isLocalExecution: true,
              setResult: async (result) => {
                const parsed = WorkflowRunResultPayloadSchema.parse(
                  JSON.parse(JSON.stringify(result))
                );
                state.result = parsed;
                this.results.set(parsed.runId, parsed);
              }
            });
          } catch (error) {
            logger.error('Loopback workflow executor threw unhandled error', {
              runId: state.runId,
              error
            });
            await writer.finish({
              status: 'error',
              error: {
                message: error instanceof Error ? error.message : String(error)
              }
            });
          } finally {
            writer.dispose();
            this.markRunSettled(key, state);
          }
        })();
      })
    );
  }

  async enqueue({ input }: WorkflowRunTransportEnqueueParams): Promise<void> {
    const sanitizedInput = sanitizeWorkflowRunInputForTransport(input);
    // 强制经过 JSON 往返、大小硬上限与 Zod 解析，与生产 Redis `wf:input:{runId}` 保持完全一致的跨进程契约边界。
    const parsedInput = WorkflowRunInputPayloadSchema.parse(
      JSON.parse(JSON.stringify(sanitizedInput))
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
      abortController: new AbortController(),
      settledCallbacks: [],
      allowPreSubscribeBuffer: true,
      started: false,
      cancelled: false,
      finished: false,
      settled: false
    };
    this.runs.set(key, state);
    this.activeRuns.add(key);
    this.scheduleExecution(key, state);
  }

  async removePendingJob({ runId, epoch }: { runId: string; epoch: number }): Promise<boolean> {
    const key = `${runId}:${epoch}`;
    const state = this.runs.get(key);
    if (!state || state.started || state.finished || state.settled) return false;
    state.cancelled = true;
    this.stopBufferingFrames(state);
    this.markRunSettled(key, state);
    return true;
  }

  abortRun({ runId, epoch }: { runId: string; epoch: number }): void {
    const state = this.runs.get(`${runId}:${epoch}`);
    if (!state || state.settled) return;
    if (state.subscribers.size === 0) {
      this.stopBufferingFrames(state);
    }
    if (!state.abortController.signal.aborted) {
      state.abortController.abort('client_disconnected');
    }
  }

  onRunSettled(
    { runId, epoch }: { runId: string; epoch: number },
    callback: () => Promise<void> | void
  ): void {
    const state = this.runs.get(`${runId}:${epoch}`);
    if (!state || state.settled) {
      void Promise.resolve()
        .then(() => callback())
        .catch((error) => {
          logger.warn('Loopback workflow run settled callback failed', { runId, epoch, error });
        });
      return;
    }
    if (state.subscribers.size === 0) {
      this.stopBufferingFrames(state);
    }
    state.settledCallbacks.push(callback);
  }

  async isRunAlive({ runId, epoch }: { runId: string; epoch: number }): Promise<boolean> {
    const state = this.runs.get(`${runId}:${epoch}`);
    return Boolean(state && !state.cancelled && !state.finished && !state.settled);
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
      pendingCatchupComplete: false,
      catchupBoundarySeq: -1,
      lastDeliveredSeq: -1,
      queuedFrames: []
    };

    const handle: WorkflowStreamSubscription = {
      pause: () => {
        if (!sub.closed && !sub.reachedTerminal) {
          sub.paused = true;
        }
      },
      resume: () => {
        if (sub.closed || !sub.paused) return;
        sub.paused = false;
        while (!sub.closed && !sub.paused) {
          if (
            sub.pendingCatchupComplete &&
            (sub.reachedTerminal ||
              sub.queuedFrames.length === 0 ||
              sub.queuedFrames[0].seq > sub.catchupBoundarySeq)
          ) {
            this.fireCatchupComplete(sub);
            if (sub.closed || sub.paused) break;
          }
          if (sub.reachedTerminal || sub.queuedFrames.length === 0) break;
          const next = sub.queuedFrames.shift()!;
          this.invokeSubFrame(sub, next);
        }
      },
      unsubscribe: async () => {
        sub.closed = true;
        sub.queuedFrames.length = 0;
        state?.subscribers.delete(sub);
        if (state) {
          if (state.subscribers.size === 0) {
            this.stopBufferingFrames(state);
          }
          this.cleanupRunIfIdle(key, state);
        }
      }
    };

    options.onSubscription?.(handle);

    if (state) {
      state.allowPreSubscribeBuffer = false;
      state.subscribers.add(sub);
      const initialFrames = this.retainFrames ? state.frames : state.frames.splice(0);
      for (const frame of initialFrames) {
        this.deliverToSub(sub, frame);
      }
    }
    if (!sub.closed) {
      sub.pendingCatchupComplete = true;
      sub.catchupBoundarySeq = sub.lastDeliveredSeq;
      if (!sub.paused && (sub.reachedTerminal || sub.queuedFrames.length === 0)) {
        this.fireCatchupComplete(sub);
      }
    }

    return handle;
  }

  async getResult(runId: string): Promise<WorkflowRunResultPayload | undefined> {
    return this.results.get(runId);
  }

  async deleteInput(runId: string): Promise<boolean> {
    let deleted = false;
    for (const [key, state] of this.runs) {
      if (state.runId === runId && !state.started) {
        state.cancelled = true;
        this.stopBufferingFrames(state);
        this.markRunSettled(key, state);
        deleted = true;
      }
    }
    if (deleted) {
      this.results.delete(runId);
    }
    return deleted;
  }
}

/**
 * 获取生产流式 Redis 内存超水位时的本机 API Pod 降级直跑传输单例（零历史帧堆积 + 接入阶段 A 优雅停机排空）。
 */
export const getLocalFallbackWorkflowRunTransport = (): LoopbackWorkflowRunTransport => {
  const registry = getTransportRegistry();
  registry.localFallbackTransport ??= new LoopbackWorkflowRunTransport({
    retainFrames: false,
    trackForShutdownDrain: true
  });
  return registry.localFallbackTransport;
};

/**
 * 获取当前进程的实时工作流传输层：
 * - 生产环境默认使用 `BullMQWorkflowRunTransport`；
 * - Vitest 测试环境默认使用进程内 `LoopbackWorkflowRunTransport`（可通过 `setWorkflowRunTransportForTest` 覆盖为真实 BullMQ 传输）。
 */
export const getWorkflowRunTransport = (): WorkflowRunTransport => {
  const registry = getTransportRegistry();
  if (registry.overrideTransport) {
    return registry.overrideTransport;
  }
  if (process.env.VITEST === 'true') {
    registry.loopbackTransport ??= new LoopbackWorkflowRunTransport();
    return registry.loopbackTransport;
  }
  registry.bullmqTransport ??= new BullMQWorkflowRunTransport();
  return registry.bullmqTransport;
};

/** 仅单测使用：显式指定或重置全局 `WorkflowRunTransport`。 */
export const setWorkflowRunTransportForTest = (transport: WorkflowRunTransport | undefined) => {
  getTransportRegistry().overrideTransport = transport;
};
