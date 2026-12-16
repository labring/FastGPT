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
import { stripPrivateFileUrlsForTransport } from '../dispatch/context/file';
import { assertWorkflowStreamRedisMemoryHealthy } from '../stream/memoryGuard';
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
  enqueue: (params: WorkflowRunTransportEnqueueParams) => Promise<void>;
  removePendingJob: (params: { runId: string; epoch: number }) => Promise<boolean>;
  /** 探测无租约（如无持久化 v1）任务在底层调度器中是否仍存活；探测异常原样上抛供调用方下轮重试。 */
  isRunAlive: (params: { runId: string; epoch: number }) => Promise<boolean>;
  subscribeStream: (options: WorkflowStreamSubscribeOptions) => Promise<WorkflowStreamSubscription>;
  getResult: (runId: string) => Promise<WorkflowRunResultPayload | undefined>;
  deleteInput: (runId: string) => Promise<boolean>;
};

export type WorkflowRealtimeLoopbackExecutor = (params: {
  input: WorkflowRunInputPayload;
  writer: WorkflowStreamWriter;
  setResult: (result: WorkflowRunResultPayload) => Promise<void>;
}) => Promise<void>;

/**
 * 生产环境 BullMQ + WorkflowStreamMux 传输实现：
 * - 入队前强制校验流式 Redis 内存水位（护栏 ②）并剥离私有文件临时签名 URL；
 * - 先落盘 `wf:input:{runId}`（主 Redis）再投递轻量 BullMQ Job（失败回滚清理 `wf:input`）；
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
  private readonly checkMemoryHealthy: () => Promise<void>;

  constructor({
    mqService = workflowRealtimeMQService,
    payloadStore = workflowRunPayloadStore,
    getMux = getWorkflowStreamMux,
    checkMemoryHealthy = () => assertWorkflowStreamRedisMemoryHealthy()
  }: {
    mqService?: Pick<
      WorkflowRealtimeMQService,
      'enqueueRun' | 'removePendingJob' | 'isJobAlive'
    > & {
      hasJob?: WorkflowRealtimeMQService['hasJob'];
    };
    payloadStore?: Pick<WorkflowRunPayloadStore, 'setInput' | 'deleteInput' | 'getResult'>;
    getMux?: () => Pick<WorkflowStreamMux, 'subscribe'>;
    checkMemoryHealthy?: () => Promise<void>;
  } = {}) {
    this.mqService = mqService;
    this.payloadStore = payloadStore;
    this.getMux = getMux;
    this.checkMemoryHealthy = checkMemoryHealthy;
  }

  async enqueue({ input }: WorkflowRunTransportEnqueueParams): Promise<void> {
    await this.checkMemoryHealthy();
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
  started: boolean;
  cancelled: boolean;
  finished: boolean;
  result?: WorkflowRunResultPayload;
};

const TRANSPORT_REGISTRY_SYMBOL = Symbol.for('@fastgpt/service/workflow-run-transport-registry');

type TransportRegistry = {
  overrideTransport?: WorkflowRunTransport;
  bullmqTransport?: BullMQWorkflowRunTransport;
  loopbackTransport?: LoopbackWorkflowRunTransport;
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
 * Vitest 默认进程内 Loopback 传输：
 * 仅在进程内替代 BullMQ 队列投递，严格经过相同的 URL 剥离、JSON 序列化往返、
 * `WorkflowRunInputPayloadSchema` 校验、`WorkflowStreamWriter` 帧协议与 Worker 内核，无任何业务旁路。
 */
export class LoopbackWorkflowRunTransport implements WorkflowRunTransport {
  readonly mode = 'loopback' as const;
  private readonly runs = new Map<string, LoopbackRunState>();
  private readonly results = new Map<string, WorkflowRunResultPayload>();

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

  private scheduleExecution(state: LoopbackRunState) {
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
          state.frames.push(missingErrorFrame);
          state.finished = true;
          for (const sub of Array.from(state.subscribers)) {
            this.deliverToSub(sub, missingErrorFrame);
          }
          return;
        }

        const writer = new WorkflowStreamWriter({
          runId: state.runId,
          epoch: state.epoch,
          // 单测 Loopback 使用极短合帧窗口，避免无意义的真实 timer 延迟。
          batchIntervalMs: 0,
          onLocalFrame: ({ seq, kind, payload }) => {
            const entry = {
              id: `${Date.now()}-${seq}`,
              seq,
              kind,
              payload
            } as ParsedWorkflowStreamEntry;
            state.frames.push(entry);
            if (entry.kind === 'terminal') {
              state.finished = true;
            }
            for (const sub of Array.from(state.subscribers)) {
              this.deliverToSub(sub, entry);
            }
          }
        });

        void executor({
          input: state.input,
          writer,
          setResult: async (result) => {
            const parsed = WorkflowRunResultPayloadSchema.parse(JSON.parse(JSON.stringify(result)));
            state.result = parsed;
            this.results.set(parsed.runId, parsed);
          }
        }).catch((error) => {
          logger.error('Loopback workflow executor threw unhandled error', {
            runId: state.runId,
            error
          });
          void writer.finish({
            status: 'error',
            error: {
              message: error instanceof Error ? error.message : String(error)
            }
          });
        });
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
      started: false,
      cancelled: false,
      finished: false
    };
    this.runs.set(key, state);
    this.scheduleExecution(state);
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
        if (state && state.finished && state.subscribers.size === 0) {
          this.runs.delete(key);
        }
      }
    };

    options.onSubscription?.(handle);

    if (state) {
      state.subscribers.add(sub);
      for (const frame of state.frames) {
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
