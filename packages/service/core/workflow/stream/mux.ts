import { getConfiguredRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { getConfiguredStreamRedisRuntime } from '@fastgpt/dal/redis/runtime/connection';
import { MAX_WORKFLOW_TERMINAL_STREAM_EPOCH } from '@fastgpt/dal/redis/workflow/runState';
import {
  workflowStreamStore,
  type ParsedWorkflowStreamEntry,
  type WorkflowNotifyDoorbell,
  type WorkflowStreamSseItem,
  type WorkflowStreamStore
} from '@fastgpt/dal/redis/workflow/stream';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { stripModerationRecordsFromNodeResponses } from '@fastgpt/global/core/chat/utils';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { ensureStreamRedisRuntimeConfigured } from '../../../common/db/dalRuntime';
import { getLogger, LogCategories } from '../../../common/logger';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);

export const WORKFLOW_STREAM_FALLBACK_POLL_MS = 1_000;
export const WORKFLOW_STREAM_COALESCE_READ_MS = 2;
export const WORKFLOW_STREAM_MAX_BATCH_STREAMS = 64;
export const WORKFLOW_STREAM_READ_COUNT = 100;
export const WORKFLOW_STREAM_OBSERVER_IDLE_TIMEOUT_MS = 65_000;
export const WORKFLOW_STREAM_SUBSCRIBER_MAX_QUEUED_FRAMES = 256;
export const WORKFLOW_STREAM_SUBSCRIBER_MAX_QUEUED_BYTES = 4 * 1024 * 1024;
export const WORKFLOW_STREAM_MAX_TERMINAL_ERROR_PROBE_RETRIES = 5;

const isNodeResponseRecord = (value: unknown): value is ChatHistoryItemResType =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 按订阅者 `canReadModerationRecords` 权限动态裁剪 SSE 节点响应中的 `moderationRecords`。 */
export const filterWorkflowStreamSseItemForSubscriber = ({
  item,
  canReadModerationRecords
}: {
  item: WorkflowStreamSseItem;
  canReadModerationRecords: boolean;
}): WorkflowStreamSseItem => {
  if (canReadModerationRecords || item.event !== SseResponseEventEnum.flowNodeResponse) return item;
  try {
    const parsed: unknown = JSON.parse(item.data);
    if (!isNodeResponseRecord(parsed)) return item;
    return {
      ...item,
      data: JSON.stringify(stripModerationRecordsFromNodeResponses([parsed])[0])
    };
  } catch {
    return item;
  }
};

/** 对整帧 `ParsedWorkflowStreamEntry` 按订阅者权限裁剪（`sse` 帧逐项裁剪，其余帧原样透传）。 */
export const filterWorkflowStreamFrameForSubscriber = ({
  frame,
  canReadModerationRecords
}: {
  frame: ParsedWorkflowStreamEntry;
  canReadModerationRecords: boolean;
}): ParsedWorkflowStreamEntry => {
  if (
    canReadModerationRecords ||
    frame.kind !== 'sse' ||
    !frame.payload.items.some((item) => item.event === SseResponseEventEnum.flowNodeResponse)
  ) {
    return frame;
  }
  return {
    ...frame,
    payload: {
      items: frame.payload.items.map((item) =>
        filterWorkflowStreamSseItemForSubscriber({ item, canReadModerationRecords })
      )
    }
  };
};

export const estimateWorkflowStreamFrameBytes = (frame: ParsedWorkflowStreamEntry): number => {
  if (frame.kind !== 'sse') return 256;
  let bytes = 64;
  for (const item of frame.payload.items) {
    bytes += item.data.length + (item.event?.length ?? 0);
  }
  return bytes;
};

export type WorkflowStreamSubscribeOptions = {
  runId: string;
  epoch: number;
  canReadModerationRecords?: boolean;
  /** 订阅者是否支持 `streamReset` 清泡重置（默认 true）；纯追加流（false）跨代追平严格按 `epoch + 1` 逐代校验与交付，严禁跳代漏帧。 */
  supportsStreamReset?: boolean;
  idleTimeoutMs?: number;
  checkLeaseAlive?: () => Promise<boolean>;
  onSubscription?: (subscription: WorkflowStreamSubscription) => void;
  onFrame: (frame: ParsedWorkflowStreamEntry) => boolean | void;
  onCatchupComplete?: (info: { reachedTerminal: boolean }) => boolean | void;
  onZombieTimeout?: (info?: { epoch: number }) => Promise<void> | void;
  onGap?: (info: { expectedSeq: number; actualSeq: number }) => void;
  onOverflow?: () => void;
  onError?: (error: unknown) => void;
};

export type WorkflowStreamSubscription = {
  pause: () => void;
  resume: () => void;
  unsubscribe: () => Promise<void>;
  /** 返回当前订阅者所处代次（升代后反映最新 epoch，供非流式读取按代次隔离的 `wf:result`）。 */
  getEpoch?: () => number;
};

type ActiveSubscriber = {
  runId: string;
  epoch: number;
  streamRef: string;
  canReadModerationRecords: boolean;
  supportsStreamReset: boolean;
  idleTimeoutMs: number;
  checkLeaseAlive?: () => Promise<boolean>;
  onFrame: (frame: ParsedWorkflowStreamEntry) => boolean | void;
  onCatchupComplete?: (info: { reachedTerminal: boolean }) => boolean | void;
  onZombieTimeout?: (info?: { epoch: number }) => Promise<void> | void;
  onGap?: (info: { expectedSeq: number; actualSeq: number }) => void;
  onOverflow?: () => void;
  onError?: (error: unknown) => void;
  lastDeliveredSeq: number;
  lastStreamId: string;
  lastActivityAt: number;
  reachedTerminal: boolean;
  catchingUp: boolean;
  catchupInFlight: boolean;
  needExtraCatchupPass: boolean;
  pendingCatchupComplete: boolean;
  catchupCompleteFired: boolean;
  catchupBoundarySeq: number;
  paused: boolean;
  pausedSince: number;
  closed: boolean;
  checkingIdle: boolean;
  /** 已发现的更高代次目标；必须先将当前代次尾帧与 `queuedFrames` 全部排空交付后再切换，严禁丢帧。 */
  pendingTargetEpoch?: number;
  probingHigherEpoch: boolean;
  /** 纯追加流探测确认目标代次非空并切入后置位，直至实际读到至少一帧清除；若首轮追平空读且高代次已存在则判定失帧，严禁静默跳代。 */
  expectNonEmptyCatchup: boolean;
  /** 已消费并暂存在订阅者有界内存缓冲内的未确认旧代次 error terminal，防止暂停跨越 30s TTL 后重查 Redis 丢帧。 */
  pendingErrorTerminal?: ParsedWorkflowStreamEntry;
  pendingErrorTerminalBytes: number;
  /** 追平遇旧代次 error terminal 且高代次探测遇 Redis 瞬时异常时挂起有界兜底重试，严禁忙循环或误投未确认错误。 */
  pendingTerminalProbeRetry: boolean;
  terminalProbeRetryCount: number;
  lastTerminalProbeError?: unknown;
  queuedFrames: ParsedWorkflowStreamEntry[];
  queuedBytes: number;
};

type ActiveStreamBucket = {
  runId: string;
  epoch: number;
  streamRef: string;
  cursor: string;
  lastPulledSeq: number;
  lastReadAt: number;
  subscribers: Set<ActiveSubscriber>;
};

type HigherEpochProbeResult =
  | { kind: 'none' }
  | { kind: 'promote'; targetEpoch: number }
  | { kind: 'missing_intermediate'; missingEpoch: number; higherEpoch: number }
  | { kind: 'error'; error: unknown };

type NotifySubscriberHandle = ReturnType<WorkflowStreamStore['createNotifySubscriber']>;

export type WorkflowStreamMuxOptions = {
  store?: Pick<
    WorkflowStreamStore,
    'rangeEntries' | 'readStreamsNonBlocking' | 'createNotifySubscriber'
  >;
  fallbackPollIntervalMs?: number;
  coalesceReadMs?: number;
  maxBatchStreams?: number;
  readCount?: number;
  maxQueuedFrames?: number;
  maxQueuedBytes?: number;
};

/**
 * 进程单例工作流流多路复用读侧 `WorkflowStreamMux`：
 * 共享单 Pub/Sub 连接按本机活跃 `runId` 精确订阅，先 `SUBSCRIBE` 后 `XRANGE` 追平零丢首帧，
 * 门铃合并批量非阻塞 `XREAD` + 1s 兜底补拉 + 单订阅者独立背压与权限裁剪，读者永不 `DEL` Stream key。
 */
export class WorkflowStreamMux {
  private readonly store: Pick<
    WorkflowStreamStore,
    'rangeEntries' | 'readStreamsNonBlocking' | 'createNotifySubscriber'
  >;
  private readonly fallbackPollIntervalMs: number;
  private readonly coalesceReadMs: number;
  private readonly maxBatchStreams: number;
  private readonly readCount: number;
  private readonly maxQueuedFrames: number;
  private readonly maxQueuedBytes: number;

  private readonly streams = new Map<string, ActiveStreamBucket>();
  private readonly subscribersByRunId = new Map<string, Set<ActiveSubscriber>>();
  private readonly runRefCounts = new Map<string, number>();
  private readonly dirtyStreams = new Set<string>();
  private notifySubscriber: NotifySubscriberHandle | undefined;
  private batchTimer: ReturnType<typeof setTimeout> | undefined;
  private batchReading = false;
  private fallbackTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor({
    store = workflowStreamStore,
    fallbackPollIntervalMs = WORKFLOW_STREAM_FALLBACK_POLL_MS,
    coalesceReadMs = WORKFLOW_STREAM_COALESCE_READ_MS,
    maxBatchStreams = WORKFLOW_STREAM_MAX_BATCH_STREAMS,
    readCount = WORKFLOW_STREAM_READ_COUNT,
    maxQueuedFrames = WORKFLOW_STREAM_SUBSCRIBER_MAX_QUEUED_FRAMES,
    maxQueuedBytes = WORKFLOW_STREAM_SUBSCRIBER_MAX_QUEUED_BYTES
  }: WorkflowStreamMuxOptions = {}) {
    this.store = store;
    this.fallbackPollIntervalMs = fallbackPollIntervalMs;
    this.coalesceReadMs = coalesceReadMs;
    this.maxBatchStreams = maxBatchStreams;
    this.readCount = readCount;
    this.maxQueuedFrames = maxQueuedFrames;
    this.maxQueuedBytes = maxQueuedBytes;
  }

  getActiveStreamCount(): number {
    return this.streams.size;
  }

  getActiveRunCount(): number {
    return this.runRefCounts.size;
  }

  private clearPendingErrorTerminal(sub: ActiveSubscriber) {
    if (sub.pendingErrorTerminalBytes > 0) {
      sub.queuedBytes = Math.max(0, sub.queuedBytes - sub.pendingErrorTerminalBytes);
      sub.pendingErrorTerminalBytes = 0;
    }
    sub.pendingErrorTerminal = undefined;
    sub.pendingTerminalProbeRetry = false;
    sub.terminalProbeRetryCount = 0;
    sub.lastTerminalProbeError = undefined;
  }

  private canBufferSubscriberFrame(sub: ActiveSubscriber, frameBytes: number): boolean {
    const queuedFrames = sub.queuedFrames.length + (sub.pendingErrorTerminal ? 1 : 0);
    return (
      queuedFrames < this.maxQueuedFrames && sub.queuedBytes + frameBytes <= this.maxQueuedBytes
    );
  }

  private ensureSubscriberBufferCapacity(sub: ActiveSubscriber, frameBytes: number): boolean {
    if (!this.canBufferSubscriberFrame(sub, frameBytes)) {
      logger.warn('Slow workflow stream subscriber exceeded backpressure buffer; detaching', {
        runId: sub.runId,
        epoch: sub.epoch,
        queuedFrames: sub.queuedFrames.length + (sub.pendingErrorTerminal ? 1 : 0),
        queuedBytes: sub.queuedBytes
      });
      this.detachSubscriber(sub, () => sub.onOverflow?.());
      return false;
    }
    return true;
  }

  private bufferPendingErrorTerminal(
    sub: ActiveSubscriber,
    frame: ParsedWorkflowStreamEntry
  ): boolean {
    if (sub.pendingErrorTerminal) {
      sub.expectNonEmptyCatchup = false;
      sub.lastDeliveredSeq = frame.seq;
      sub.lastStreamId = frame.id;
      sub.lastActivityAt = Date.now();
      return true;
    }
    const frameBytes = estimateWorkflowStreamFrameBytes(frame);
    if (!this.ensureSubscriberBufferCapacity(sub, frameBytes)) return false;
    sub.expectNonEmptyCatchup = false;
    sub.lastDeliveredSeq = frame.seq;
    sub.lastStreamId = frame.id;
    sub.lastActivityAt = Date.now();
    sub.pendingErrorTerminal = frame;
    sub.pendingErrorTerminalBytes = frameBytes;
    sub.queuedBytes += frameBytes;
    return true;
  }

  private async resolvePendingErrorTerminal(
    sub: ActiveSubscriber
  ): Promise<'promoted' | 'delivered' | 'retry' | 'detached' | 'paused'> {
    if (!sub.pendingErrorTerminal || sub.closed || sub.reachedTerminal) return 'detached';
    if (sub.paused || sub.queuedFrames.length > 0) return 'paused';
    const targetStreamRef = sub.streamRef;
    const probe = await this.probeNextEpoch(sub);
    if (sub.closed || sub.reachedTerminal) return 'detached';
    if (sub.paused) return 'paused';
    if (sub.streamRef !== targetStreamRef) return 'promoted';
    if (probe.kind === 'promote' && probe.targetEpoch > sub.epoch) {
      this.switchSubscriberToEpoch(sub, probe.targetEpoch, { expectNonEmpty: true });
      return 'promoted';
    }
    if (probe.kind === 'missing_intermediate') {
      this.detachSubscriberOnMissingIntermediateEpoch(sub, probe.missingEpoch, probe.higherEpoch);
      return 'detached';
    }
    if (probe.kind === 'error') {
      sub.catchingUp = true;
      sub.pendingTerminalProbeRetry = true;
      sub.terminalProbeRetryCount += 1;
      sub.lastTerminalProbeError = probe.error;
      if (this.isTerminalProbeExhausted(sub, Date.now())) {
        this.detachSubscriberOnTerminalProbeExhausted(sub);
        return 'detached';
      }
      return 'retry';
    }
    const frame = sub.pendingErrorTerminal;
    if (!frame) return 'detached';
    this.clearPendingErrorTerminal(sub);
    this.invokeSubscriberFrame(sub, frame);
    return 'delivered';
  }

  private resumeOrDetachPendingTerminalProbe(sub: ActiveSubscriber, now: number) {
    if (this.isTerminalProbeExhausted(sub, now)) {
      this.detachSubscriberOnTerminalProbeExhausted(sub);
      return;
    }
    if (!sub.paused && !sub.catchupInFlight) void this.runCatchupStep(sub, false);
  }

  private clearSubscriberState(sub: ActiveSubscriber) {
    sub.closed = true;
    sub.pausedSince = 0;
    sub.expectNonEmptyCatchup = false;
    this.clearPendingErrorTerminal(sub);
    sub.queuedFrames.length = 0;
    sub.queuedBytes = 0;
  }

  private isTerminalProbeExhausted(sub: ActiveSubscriber, now: number): boolean {
    return (
      sub.terminalProbeRetryCount > WORKFLOW_STREAM_MAX_TERMINAL_ERROR_PROBE_RETRIES ||
      now - sub.lastActivityAt >= sub.idleTimeoutMs
    );
  }

  private detachSubscriberOnTerminalProbeExhausted(sub: ActiveSubscriber) {
    if (sub.closed || sub.reachedTerminal) return;
    const err =
      sub.lastTerminalProbeError ??
      new Error(`Workflow stream higher-epoch probe failed (${sub.terminalProbeRetryCount}x)`);
    logger.warn('WorkflowStreamMux exhausted old-error terminal probes; detaching', {
      runId: sub.runId,
      epoch: sub.epoch,
      retryCount: sub.terminalProbeRetryCount,
      error: err
    });
    const exhaustedEpoch = sub.epoch;
    this.detachSubscriber(sub, () => {
      if (sub.onZombieTimeout) {
        void Promise.resolve(sub.onZombieTimeout({ epoch: exhaustedEpoch })).catch((e) =>
          sub.onError?.(e)
        );
      } else {
        sub.onError?.(err);
      }
    });
  }

  private detachSubscriber(sub: ActiveSubscriber, notify?: () => void) {
    this.clearSubscriberState(sub);
    void this.removeSubscriber(sub);
    try {
      notify?.();
    } catch (error) {
      logger.warn('WorkflowStreamMux subscriber callback threw during detach', {
        runId: sub.runId,
        epoch: sub.epoch,
        error
      });
    }
  }

  private ensureNotifySubscriber(): NotifySubscriberHandle {
    this.closed = false;
    if (this.fallbackTimer === undefined) {
      this.fallbackTimer = setInterval(
        () => void this.runFallbackTick(),
        this.fallbackPollIntervalMs
      );
      this.fallbackTimer.unref?.();
    }
    this.notifySubscriber ??= this.store.createNotifySubscriber({
      onDoorbell: (doorbell) => this.handleDoorbell(doorbell),
      onReconnect: () => {
        const now = Date.now();
        for (const [streamRef, bucket] of this.streams) {
          let hasLiveSubscriber = false;
          for (const sub of Array.from(bucket.subscribers)) {
            if (sub.closed || sub.reachedTerminal) continue;
            if (sub.pendingTerminalProbeRetry) {
              this.resumeOrDetachPendingTerminalProbe(sub, now);
              continue;
            }
            if (!sub.catchingUp && !sub.pendingErrorTerminal) {
              hasLiveSubscriber = true;
              if (sub.epoch < MAX_WORKFLOW_TERMINAL_STREAM_EPOCH && !sub.probingHigherEpoch) {
                void this.probeAndPromoteHigherEpoch(sub);
              }
            }
          }
          if (hasLiveSubscriber) this.dirtyStreams.add(streamRef);
        }
        this.scheduleBatchRead();
      },
      logger
    });
    return this.notifySubscriber;
  }

  /**
   * 探测更高代次流：
   * - `supportsStreamReset === true`：倒序探测最新有帧代次，支持跨多代次一步直跳，减少回放已废弃中间代次；
   * - `supportsStreamReset === false`（纯追加 SSE）：严格按 `sub.epoch + 1` 顺序探测；
   *   若 `sub.epoch + 1` 确认无帧而更高代次已有帧，返回 `missing_intermediate` 由上层触发 `onGap`；
   *   若 Redis 瞬时探测异常，返回 `error` 保留 `pendingTargetEpoch` 待下轮兜底重试，绝不误报 `onGap`。
   */
  private async probeNextEpoch(sub: ActiveSubscriber): Promise<HigherEpochProbeResult> {
    if (sub.closed || sub.reachedTerminal || sub.epoch >= MAX_WORKFLOW_TERMINAL_STREAM_EPOCH) {
      return { kind: 'none' };
    }
    const maxCandidate = Math.max(MAX_WORKFLOW_TERMINAL_STREAM_EPOCH, sub.pendingTargetEpoch ?? 0);

    if (sub.supportsStreamReset) {
      let probeError: { error: unknown } | undefined;
      for (let candidate = maxCandidate; candidate > sub.epoch; candidate--) {
        try {
          const entries = await this.store.rangeEntries({
            runId: sub.runId,
            epoch: candidate,
            start: '-',
            end: '+',
            count: 1
          });
          if (entries.length > 0) return { kind: 'promote', targetEpoch: candidate };
        } catch (error) {
          probeError = { error };
          logger.warn('WorkflowStreamMux failed to probe higher epoch stream', {
            runId: sub.runId,
            fromEpoch: sub.epoch,
            candidateEpoch: candidate,
            error
          });
        }
      }
      return probeError ? { kind: 'error', error: probeError.error } : { kind: 'none' };
    }

    const nextEpoch = sub.epoch + 1;
    try {
      const nextEntries = await this.store.rangeEntries({
        runId: sub.runId,
        epoch: nextEpoch,
        start: '-',
        end: '+',
        count: 1
      });
      if (nextEntries.length > 0) {
        return { kind: 'promote', targetEpoch: nextEpoch };
      }
    } catch (error) {
      logger.warn('WorkflowStreamMux failed to probe next sequential epoch stream', {
        runId: sub.runId,
        fromEpoch: sub.epoch,
        candidateEpoch: nextEpoch,
        error
      });
      return { kind: 'error', error };
    }

    for (let candidate = nextEpoch + 1; candidate <= maxCandidate; candidate++) {
      try {
        const entries = await this.store.rangeEntries({
          runId: sub.runId,
          epoch: candidate,
          start: '-',
          end: '+',
          count: 1
        });
        if (entries.length > 0) {
          return {
            kind: 'missing_intermediate',
            missingEpoch: nextEpoch,
            higherEpoch: candidate
          };
        }
      } catch (error) {
        logger.warn(
          'WorkflowStreamMux failed to probe higher epoch stream for sequential gap check',
          {
            runId: sub.runId,
            fromEpoch: sub.epoch,
            candidateEpoch: candidate,
            error
          }
        );
        return { kind: 'error', error };
      }
    }
    return { kind: 'none' };
  }

  private detachSubscriberOnMissingIntermediateEpoch(
    sub: ActiveSubscriber,
    missingEpoch: number,
    higherEpoch: number
  ) {
    if (sub.closed || sub.reachedTerminal) return;
    logger.warn(
      'WorkflowStreamMux detected missing intermediate epoch stream for pure-append subscriber; detaching with gap',
      {
        runId: sub.runId,
        currentEpoch: sub.epoch,
        missingEpoch,
        higherEpoch
      }
    );
    this.detachSubscriber(sub, () => {
      if (sub.onGap) {
        sub.onGap({ expectedSeq: 0, actualSeq: -1 });
      } else {
        sub.onError?.(
          new Error(
            `Workflow stream intermediate epoch ${missingEpoch} missing while epoch ${higherEpoch} is active`
          )
        );
      }
    });
  }

  private detachIfExpectedEpochExpired(sub: ActiveSubscriber, higherEpoch: number): boolean {
    if (!sub.supportsStreamReset && sub.expectNonEmptyCatchup && sub.lastDeliveredSeq === -1) {
      this.detachSubscriberOnMissingIntermediateEpoch(sub, sub.epoch, higherEpoch);
      return true;
    }
    return false;
  }

  private async probeAndPromoteHigherEpoch(sub: ActiveSubscriber): Promise<void> {
    if (sub.closed || sub.reachedTerminal || sub.catchingUp || sub.probingHigherEpoch) return;
    sub.probingHigherEpoch = true;
    const probeEpoch = sub.epoch;
    try {
      const probe = await this.probeNextEpoch(sub);
      if (sub.closed || sub.reachedTerminal || sub.catchingUp || sub.epoch !== probeEpoch) return;
      const higherEpoch =
        probe.kind === 'promote' && probe.targetEpoch > sub.epoch
          ? probe.targetEpoch
          : probe.kind === 'missing_intermediate'
            ? probe.higherEpoch
            : undefined;
      if (higherEpoch !== undefined && !this.detachIfExpectedEpochExpired(sub, higherEpoch)) {
        this.requestSubscriberEpochPromotion(sub, higherEpoch);
      }
    } finally {
      sub.probingHigherEpoch = false;
    }
  }

  /**
   * 登记代次升级请求：不立即清空旧代次未读缓冲或抛弃旧 Stream 尾帧，
   * 而是先通过 `runCatchupStep` 将旧代次全部尾帧与 `queuedFrames` 排空交付，再切换至新代次从头追平。
   */
  private requestSubscriberEpochPromotion(sub: ActiveSubscriber, nextEpoch: number) {
    if (sub.closed || sub.reachedTerminal || nextEpoch <= sub.epoch) return;
    sub.pendingTargetEpoch = Math.max(sub.pendingTargetEpoch ?? 0, nextEpoch);
    // 旧代次 error terminal 探测重试期间仅合并目标代次，不重置重试预算或活跃时间，避免连续门铃引发无限探测风暴。
    if (sub.pendingTerminalProbeRetry) return;
    sub.lastActivityAt = Date.now();
    sub.catchingUp = true;
    sub.needExtraCatchupPass = true;
    if (!sub.catchupInFlight && !sub.paused) {
      void this.runCatchupStep(sub, false);
    }
  }

  /** 在确认当前代次流尾帧与 `queuedFrames` 均已完全交付后，原子将订阅者迁入高代次 Stream 桶。 */
  private switchSubscriberToEpoch(
    sub: ActiveSubscriber,
    nextEpoch: number,
    options?: { expectNonEmpty?: boolean }
  ) {
    if (sub.closed || sub.reachedTerminal || nextEpoch <= sub.epoch) return;
    this.clearPendingErrorTerminal(sub);
    const oldBucket = this.streams.get(sub.streamRef);
    if (oldBucket) {
      oldBucket.subscribers.delete(sub);
      if (oldBucket.subscribers.size === 0) {
        this.streams.delete(sub.streamRef);
        this.dirtyStreams.delete(sub.streamRef);
      }
    }

    const nextStreamRef = `${sub.runId}:${nextEpoch}`;
    sub.epoch = nextEpoch;
    sub.streamRef = nextStreamRef;
    sub.pendingTargetEpoch =
      sub.pendingTargetEpoch !== undefined && sub.pendingTargetEpoch > nextEpoch
        ? sub.pendingTargetEpoch
        : undefined;
    sub.lastDeliveredSeq = -1;
    sub.lastStreamId = '';
    sub.lastActivityAt = Date.now();
    sub.catchingUp = true;
    sub.needExtraCatchupPass = false;
    sub.expectNonEmptyCatchup = Boolean(!sub.supportsStreamReset && options?.expectNonEmpty);

    let nextBucket = this.streams.get(nextStreamRef);
    if (!nextBucket) {
      nextBucket = {
        runId: sub.runId,
        epoch: nextEpoch,
        streamRef: nextStreamRef,
        cursor: '0-0',
        lastPulledSeq: -1,
        lastReadAt: Date.now(),
        subscribers: new Set()
      };
      this.streams.set(nextStreamRef, nextBucket);
    }
    nextBucket.subscribers.add(sub);
  }

  private handleDoorbell(doorbell: WorkflowNotifyDoorbell) {
    const runSubscribers = this.subscribersByRunId.get(doorbell.runId);
    if (runSubscribers) {
      for (const sub of Array.from(runSubscribers)) {
        if (!sub.closed && !sub.reachedTerminal && doorbell.epoch > sub.epoch) {
          this.requestSubscriberEpochPromotion(sub, doorbell.epoch);
        }
      }
    }
    const streamRef = `${doorbell.runId}:${doorbell.epoch}`;
    const bucket = this.streams.get(streamRef);
    if (!bucket || (doorbell.seq <= bucket.lastPulledSeq && !doorbell.isTerminal)) return;
    this.dirtyStreams.add(streamRef);
    this.scheduleBatchRead();
  }

  private scheduleBatchRead() {
    if (this.closed || this.batchTimer !== undefined || this.dirtyStreams.size === 0) return;
    this.batchTimer = setTimeout(() => {
      this.batchTimer = undefined;
      void this.flushDirtyStreams();
    }, this.coalesceReadMs);
    this.batchTimer.unref?.();
  }

  private routeEntryToSubscriber(sub: ActiveSubscriber, entry: ParsedWorkflowStreamEntry) {
    if (sub.closed || sub.reachedTerminal || entry.seq <= sub.lastDeliveredSeq) return;
    if (sub.catchingUp) {
      // 追平暂停态收到紧邻下一帧且缓冲有余量时直接入队/暂存，防止跨 30s TTL 后补读失帧；缓冲满则退回补读不误触发 onOverflow。
      if (sub.paused && !sub.catchupInFlight && entry.seq === sub.lastDeliveredSeq + 1) {
        const filtered = filterWorkflowStreamFrameForSubscriber({
          frame: entry,
          canReadModerationRecords: sub.canReadModerationRecords
        });
        if (this.canBufferSubscriberFrame(sub, estimateWorkflowStreamFrameBytes(filtered))) {
          this.deliverFrameToSubscriber(sub, entry);
          return;
        }
      }
      // 追平期间不缓存内存副本，直接标记末尾补跑一轮 XRANGE 从 Redis 权威游标续读，O(1) 堆占用且零丢帧。
      sub.needExtraCatchupPass = true;
      return;
    }
    this.deliverFrameToSubscriber(sub, entry);
  }

  private async flushDirtyStreams(): Promise<void> {
    if (this.batchReading || this.closed) return;
    this.batchReading = true;
    try {
      while (!this.closed && this.dirtyStreams.size > 0) {
        const requests: Array<{ runId: string; epoch: number; cursor: string }> = [];
        for (const ref of this.dirtyStreams) {
          this.dirtyStreams.delete(ref);
          const bucket = this.streams.get(ref);
          if (bucket) {
            requests.push({ runId: bucket.runId, epoch: bucket.epoch, cursor: bucket.cursor });
            if (requests.length >= this.maxBatchStreams) break;
          }
        }
        if (requests.length === 0) break;

        const corruptedStreams: Array<{ streamRef: string; error: unknown }> = [];
        let resultMap: Map<string, ParsedWorkflowStreamEntry[]>;
        try {
          resultMap = await this.store.readStreamsNonBlocking({
            streams: requests,
            count: this.readCount,
            onStreamError: (info) => corruptedStreams.push(info)
          });
        } catch (error) {
          logger.warn('WorkflowStreamMux batched XREAD failed; fallback poll will retry', {
            streamCount: requests.length,
            error
          });
          break;
        }

        for (const { streamRef, error } of corruptedStreams) {
          const broken = this.streams.get(streamRef);
          if (!broken) continue;
          logger.warn('WorkflowStreamMux isolated corrupted stream entry; detaching stream', {
            runId: broken.runId,
            epoch: broken.epoch,
            error
          });
          for (const sub of Array.from(broken.subscribers)) {
            if (!sub.closed) this.detachSubscriber(sub, () => sub.onError?.(error));
          }
        }

        const now = Date.now();
        for (const req of requests) {
          const ref = `${req.runId}:${req.epoch}`;
          const bucket = this.streams.get(ref);
          if (!bucket) continue;
          bucket.lastReadAt = now;

          const entries = resultMap.get(ref);
          if (!entries || entries.length === 0) continue;

          for (const entry of entries) {
            bucket.cursor = entry.id;
            if (entry.seq > bucket.lastPulledSeq) bucket.lastPulledSeq = entry.seq;
            for (const sub of Array.from(bucket.subscribers)) {
              this.routeEntryToSubscriber(sub, entry);
            }
          }

          if (
            entries.length >= this.readCount &&
            Array.from(bucket.subscribers).some((sub) => !sub.closed && !sub.reachedTerminal)
          ) {
            this.dirtyStreams.add(ref);
          }
        }
      }
    } finally {
      this.batchReading = false;
      if (!this.closed && this.dirtyStreams.size > 0) this.scheduleBatchRead();
    }
  }

  private checkSubscriberFrameSeq(
    sub: ActiveSubscriber,
    frame: ParsedWorkflowStreamEntry
  ): 'ok' | 'skip' | 'gap' {
    if (sub.closed || sub.reachedTerminal || frame.seq <= sub.lastDeliveredSeq) return 'skip';
    const expectedSeq = sub.lastDeliveredSeq + 1;
    if (frame.seq > expectedSeq) {
      logger.warn('WorkflowStreamMux detected missing workflow stream frame seq gap; detaching', {
        runId: sub.runId,
        epoch: sub.epoch,
        expectedSeq,
        actualSeq: frame.seq
      });
      this.detachSubscriber(sub, () => {
        if (sub.onGap) sub.onGap({ expectedSeq, actualSeq: frame.seq });
        else {
          sub.onError?.(
            new Error(
              `Workflow stream frame gap detected (expected seq ${expectedSeq}, got ${frame.seq})`
            )
          );
        }
      });
      return 'gap';
    }
    return 'ok';
  }

  private deliverFrameToSubscriber(sub: ActiveSubscriber, rawFrame: ParsedWorkflowStreamEntry) {
    if (this.checkSubscriberFrameSeq(sub, rawFrame) !== 'ok') return;

    const frame = filterWorkflowStreamFrameForSubscriber({
      frame: rawFrame,
      canReadModerationRecords: sub.canReadModerationRecords
    });

    if (
      frame.kind === 'terminal' &&
      frame.payload.status === 'error' &&
      sub.epoch < MAX_WORKFLOW_TERMINAL_STREAM_EPOCH
    ) {
      // 未确认旧代次 error terminal 消费并暂存于订阅者有界内存缓冲：暂停态跨 30s TTL 恢复无需重查 Redis，活跃态立即进入统一探测。
      if (!this.bufferPendingErrorTerminal(sub, frame)) return;
      if (!sub.paused) {
        sub.catchingUp = true;
        if (!sub.catchupInFlight) void this.runCatchupStep(sub, false);
      }
      return;
    }

    sub.expectNonEmptyCatchup = false;
    sub.lastDeliveredSeq = frame.seq;
    sub.lastStreamId = frame.id;
    sub.lastActivityAt = Date.now();

    if (sub.paused) {
      const frameBytes = estimateWorkflowStreamFrameBytes(frame);
      if (!this.ensureSubscriberBufferCapacity(sub, frameBytes)) return;
      sub.queuedFrames.push(frame);
      sub.queuedBytes += frameBytes;
      return;
    }

    this.invokeSubscriberFrame(sub, frame);
  }

  private pauseSubscriber(sub: ActiveSubscriber) {
    if (sub.closed || sub.reachedTerminal || sub.paused) return;
    sub.paused = true;
    sub.pausedSince = Date.now();
  }

  private invokeSubscriberFrame(sub: ActiveSubscriber, frame: ParsedWorkflowStreamEntry) {
    if (sub.closed || sub.reachedTerminal) return;
    try {
      const shouldContinue = sub.onFrame(frame);
      if (frame.kind === 'terminal') sub.reachedTerminal = true;
      if (shouldContinue === false) this.pauseSubscriber(sub);
    } catch (error) {
      sub.onError?.(error);
    }
  }

  private fireCatchupComplete(sub: ActiveSubscriber) {
    if (sub.closed || !sub.pendingCatchupComplete) return;
    sub.pendingCatchupComplete = false;
    // 跨代次切换后不重复发射 `onCatchupComplete`，避免 `/resume` 等调用方重复下发 `live` 相位事件。
    if (sub.catchupCompleteFired) return;
    sub.catchupCompleteFired = true;
    try {
      if (sub.onCatchupComplete?.({ reachedTerminal: sub.reachedTerminal }) === false) {
        this.pauseSubscriber(sub);
      }
    } catch (error) {
      sub.onError?.(error);
    }
  }

  private resumeSubscriber(sub: ActiveSubscriber) {
    if (sub.closed || !sub.paused) return;
    sub.paused = false;
    sub.pausedSince = 0;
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
      sub.queuedBytes = Math.max(0, sub.queuedBytes - estimateWorkflowStreamFrameBytes(next));
      this.invokeSubscriberFrame(sub, next);
    }

    if (sub.catchingUp && sub.reachedTerminal && !sub.closed) {
      sub.catchingUp = false;
      sub.pendingCatchupComplete = true;
      sub.catchupBoundarySeq = sub.lastDeliveredSeq;
      if (!sub.paused) this.fireCatchupComplete(sub);
    }

    if (
      (sub.catchingUp ||
        sub.pendingTargetEpoch !== undefined ||
        sub.pendingErrorTerminal !== undefined) &&
      !sub.catchupInFlight &&
      !sub.paused &&
      !sub.closed &&
      !sub.reachedTerminal &&
      sub.queuedFrames.length === 0
    ) {
      sub.catchingUp = true;
      void this.runCatchupStep(sub, false);
    }
  }

  private async runFallbackTick(): Promise<void> {
    if (this.closed || this.streams.size === 0) return;
    const now = Date.now();
    for (const [streamRef, bucket] of this.streams) {
      let hasLiveSubscriber = false;
      for (const sub of Array.from(bucket.subscribers)) {
        if (sub.closed || sub.reachedTerminal) continue;
        if (sub.paused) {
          if (sub.pausedSince > 0 && now - sub.pausedSince >= sub.idleTimeoutMs) {
            logger.warn(
              'Paused workflow stream subscriber stalled beyond idle timeout; detaching',
              {
                runId: sub.runId,
                epoch: sub.epoch,
                catchingUp: sub.catchingUp,
                queuedFrames: sub.queuedFrames.length + (sub.pendingErrorTerminal ? 1 : 0)
              }
            );
            this.detachSubscriber(sub, () => sub.onOverflow?.());
            continue;
          }
          if (!sub.catchingUp && !sub.pendingTerminalProbeRetry && !sub.pendingErrorTerminal) {
            hasLiveSubscriber = true;
          }
          continue;
        }
        if (sub.pendingTerminalProbeRetry) {
          this.resumeOrDetachPendingTerminalProbe(sub, now);
          continue;
        }
        if (!sub.catchingUp && !sub.pendingErrorTerminal) hasLiveSubscriber = true;
        if (
          !sub.catchingUp &&
          !sub.pendingErrorTerminal &&
          sub.epoch < MAX_WORKFLOW_TERMINAL_STREAM_EPOCH &&
          !sub.probingHigherEpoch
        ) {
          void this.probeAndPromoteHigherEpoch(sub);
        }
        if (
          sub.catchingUp ||
          sub.pendingErrorTerminal !== undefined ||
          sub.checkingIdle ||
          !sub.onZombieTimeout ||
          now - sub.lastActivityAt < sub.idleTimeoutMs
        ) {
          continue;
        }
        sub.checkingIdle = true;
        void this.checkSubscriberZombie(sub).finally(() => {
          sub.checkingIdle = false;
        });
      }
      if (hasLiveSubscriber && now - bucket.lastReadAt >= this.fallbackPollIntervalMs) {
        this.dirtyStreams.add(streamRef);
      }
    }
    if (this.dirtyStreams.size > 0) this.scheduleBatchRead();
  }

  /** 观察者防假死（护栏 ③）：查租约存活 → 失租后最终 XRANGE 补拉与高代次探测 → 仍无终止帧则交由上层回查 DB/报错。 */
  private async checkSubscriberZombie(sub: ActiveSubscriber): Promise<void> {
    const startEpoch = sub.epoch;
    const startStreamRef = sub.streamRef;
    const startLastActivityAt = sub.lastActivityAt;
    const startLastDeliveredSeq = sub.lastDeliveredSeq;
    const hasPendingTerminal = () =>
      sub.closed ||
      sub.reachedTerminal ||
      sub.pendingErrorTerminal !== undefined ||
      sub.queuedFrames.some((f) => f.kind === 'terminal');
    // 跨每次 await 校验代次、流引用与活跃度/游标快照，防止并发升代或同毫秒新帧抵达后把旧检查误判为假死。
    const isCheckStale = () =>
      sub.closed ||
      sub.reachedTerminal ||
      sub.catchingUp ||
      sub.paused ||
      sub.epoch !== startEpoch ||
      sub.streamRef !== startStreamRef ||
      sub.lastActivityAt !== startLastActivityAt ||
      sub.lastDeliveredSeq !== startLastDeliveredSeq ||
      hasPendingTerminal();
    if (isCheckStale()) return;
    try {
      const probe = await this.probeNextEpoch(sub);
      if (isCheckStale()) return;
      if (probe.kind === 'promote' && probe.targetEpoch > sub.epoch) {
        if (!this.detachIfExpectedEpochExpired(sub, probe.targetEpoch)) {
          this.requestSubscriberEpochPromotion(sub, probe.targetEpoch);
        }
        return;
      }
      if (probe.kind === 'missing_intermediate') {
        if (!this.detachIfExpectedEpochExpired(sub, probe.higherEpoch)) {
          this.requestSubscriberEpochPromotion(sub, probe.higherEpoch);
        }
        return;
      }
      if (probe.kind === 'error') {
        return;
      }
      if (sub.checkLeaseAlive) {
        const leaseAlive = await sub.checkLeaseAlive();
        if (isCheckStale()) return;
        if (leaseAlive) {
          sub.lastActivityAt = Date.now();
          return;
        }
      }
      const finishedCatchup = await this.catchUpSubscriberRange(sub);
      if (sub.epoch !== startEpoch) {
        if (
          sub.catchingUp &&
          !sub.catchupInFlight &&
          !sub.paused &&
          !sub.closed &&
          !sub.reachedTerminal
        ) {
          void this.runCatchupStep(sub, false);
        }
        return;
      }
      if (isCheckStale()) return;
      if (!finishedCatchup && !sub.closed) {
        if (!sub.pendingTerminalProbeRetry && !sub.pendingErrorTerminal) {
          this.dirtyStreams.add(sub.streamRef);
          this.scheduleBatchRead();
        }
        return;
      }
      const lateProbe = await this.probeNextEpoch(sub);
      if (isCheckStale()) return;
      if (lateProbe.kind === 'promote' && lateProbe.targetEpoch > sub.epoch) {
        if (!this.detachIfExpectedEpochExpired(sub, lateProbe.targetEpoch)) {
          this.requestSubscriberEpochPromotion(sub, lateProbe.targetEpoch);
        }
        return;
      }
      if (lateProbe.kind === 'missing_intermediate') {
        if (!this.detachIfExpectedEpochExpired(sub, lateProbe.higherEpoch)) {
          this.detachSubscriberOnMissingIntermediateEpoch(
            sub,
            lateProbe.missingEpoch,
            lateProbe.higherEpoch
          );
        }
        return;
      }
      if (lateProbe.kind === 'error') {
        return;
      }

      if (isCheckStale()) return;
      sub.reachedTerminal = true;
      try {
        await sub.onZombieTimeout?.({ epoch: startEpoch });
      } catch (callbackError) {
        await this.removeSubscriber(sub);
        sub.onError?.(callbackError);
      }
    } catch (error) {
      logger.warn('WorkflowStreamMux zombie observer check failed', {
        runId: sub.runId,
        epoch: sub.epoch,
        error
      });
    }
  }

  private async catchUpSubscriberRange(sub: ActiveSubscriber): Promise<boolean> {
    const targetStreamRef = sub.streamRef;
    const targetEpoch = sub.epoch;
    const bucket = this.streams.get(targetStreamRef);
    const syncBucket = (entry: ParsedWorkflowStreamEntry) => {
      if (!bucket) return;
      bucket.lastReadAt = Date.now();
      if (entry.seq > bucket.lastPulledSeq) {
        bucket.lastPulledSeq = entry.seq;
        bucket.cursor = entry.id;
        for (const peer of Array.from(bucket.subscribers)) {
          if (peer !== sub) this.routeEntryToSubscriber(peer, entry);
        }
      }
    };
    while (
      !sub.closed &&
      !sub.reachedTerminal &&
      !sub.paused &&
      sub.streamRef === targetStreamRef
    ) {
      const entries = await this.store.rangeEntries({
        runId: sub.runId,
        epoch: targetEpoch,
        start: sub.lastStreamId ? `(${sub.lastStreamId}` : '-',
        end: '+',
        count: this.readCount
      });
      if (sub.streamRef !== targetStreamRef) return false;
      if (sub.closed || sub.reachedTerminal) return true;
      if (entries.length === 0) {
        if (sub.needExtraCatchupPass) {
          sub.needExtraCatchupPass = false;
          continue;
        }
        return true;
      }

      for (const entry of entries) {
        if (sub.streamRef !== targetStreamRef) return false;
        if (sub.closed || sub.reachedTerminal) return true;
        if (sub.paused) {
          if (
            entry.kind === 'terminal' &&
            entry.payload.status === 'error' &&
            sub.epoch < MAX_WORKFLOW_TERMINAL_STREAM_EPOCH
          ) {
            const seqState = this.checkSubscriberFrameSeq(sub, entry);
            if (seqState === 'skip') continue;
            if (seqState === 'gap') return true;
            if (!this.canBufferSubscriberFrame(sub, estimateWorkflowStreamFrameBytes(entry))) {
              return false;
            }
            this.bufferPendingErrorTerminal(sub, entry);
            return false;
          }
          if (entry.seq <= sub.lastDeliveredSeq) continue;
          const filtered = filterWorkflowStreamFrameForSubscriber({
            frame: entry,
            canReadModerationRecords: sub.canReadModerationRecords
          });
          if (!this.canBufferSubscriberFrame(sub, estimateWorkflowStreamFrameBytes(filtered))) {
            return false;
          }
          syncBucket(entry);
          this.deliverFrameToSubscriber(sub, entry);
          continue;
        }
        // 旧代次遇 error terminal 先缓冲入有界内存并经统一探测确认：仅确认 none 才更新桶游标、路由兄弟并交付。
        if (
          entry.kind === 'terminal' &&
          entry.payload.status === 'error' &&
          sub.epoch < MAX_WORKFLOW_TERMINAL_STREAM_EPOCH
        ) {
          const seqState = this.checkSubscriberFrameSeq(sub, entry);
          if (seqState !== 'ok') {
            if (seqState === 'skip') continue;
            return true;
          }
          if (!this.bufferPendingErrorTerminal(sub, entry)) return true;
          const outcome = await this.resolvePendingErrorTerminal(sub);
          if (outcome === 'delivered') {
            syncBucket(entry);
            return true;
          }
          return outcome === 'detached';
        }
        syncBucket(entry);
        this.deliverFrameToSubscriber(sub, entry);
      }

      if (sub.streamRef !== targetStreamRef) return false;
      if (sub.closed || sub.reachedTerminal) return true;
      if (sub.paused) return false;
      if (entries.length < this.readCount) {
        if (sub.needExtraCatchupPass) {
          sub.needExtraCatchupPass = false;
          continue;
        }
        return true;
      }
    }
    return sub.closed || sub.reachedTerminal;
  }

  private async runCatchupStep(sub: ActiveSubscriber, propagateError: boolean): Promise<void> {
    if (sub.closed || sub.reachedTerminal || !sub.catchingUp || sub.catchupInFlight) return;
    sub.catchupInFlight = true;
    let failed = false;
    try {
      while (!sub.closed && !sub.reachedTerminal && !sub.paused) {
        if (sub.pendingErrorTerminal !== undefined && sub.queuedFrames.length === 0) {
          const outcome = await this.resolvePendingErrorTerminal(sub);
          if (outcome === 'promoted') continue;
          if (outcome === 'delivered') break;
          return;
        }
        const prevEpoch = sub.epoch;
        const finishedCatchup = await this.catchUpSubscriberRange(sub);
        if (!finishedCatchup) {
          if (sub.epoch !== prevEpoch && !sub.closed && !sub.reachedTerminal && !sub.paused) {
            continue;
          }
          return;
        }
        if (sub.closed) return;
        // 同步复查：内层 catchUpSubscriberRange 返回后、此处恢复前的微任务窗口内，
        // 兄弟订阅者或批量 XREAD 可能推进共享游标并置位 needExtraCatchupPass；仍落后则保持追平继续从自身 lastStreamId 补读。
        if (sub.needExtraCatchupPass && !sub.reachedTerminal && !sub.paused) {
          sub.needExtraCatchupPass = false;
          continue;
        }
        if (sub.reachedTerminal || sub.paused || sub.queuedFrames.length > 0) {
          break;
        }
        // 当前代次尾帧与缓冲已完全排空交付：
        // - `supportsStreamReset=true`：支持跨代次直跳至最新高代次；
        // - `supportsStreamReset=false`（纯追加 SSE）：严格先探 `sub.epoch + 1` 逐代追平，中间代次缺失立即 `onGap`。
        if (
          sub.supportsStreamReset &&
          sub.pendingTargetEpoch !== undefined &&
          sub.pendingTargetEpoch > sub.epoch
        ) {
          this.switchSubscriberToEpoch(sub, sub.pendingTargetEpoch);
          continue;
        }
        if (sub.epoch < MAX_WORKFLOW_TERMINAL_STREAM_EPOCH) {
          const probeEpoch = sub.epoch;
          const probe = await this.probeNextEpoch(sub);
          if (sub.closed || sub.reachedTerminal || sub.paused) return;
          if (sub.epoch !== probeEpoch) continue;
          // 异步高代探测期间若批量 XREAD 推进了当前代共享游标，先回追当前代新增尾帧/终止帧，再决定升代或进入 live。
          if (sub.needExtraCatchupPass) {
            sub.needExtraCatchupPass = false;
            continue;
          }
          if (probe.kind === 'promote' && probe.targetEpoch > sub.epoch) {
            if (
              !sub.supportsStreamReset &&
              this.detachIfExpectedEpochExpired(sub, probe.targetEpoch)
            ) {
              return;
            }
            this.switchSubscriberToEpoch(
              sub,
              probe.targetEpoch,
              sub.supportsStreamReset ? undefined : { expectNonEmpty: true }
            );
            continue;
          }
          if (!sub.supportsStreamReset && probe.kind === 'missing_intermediate') {
            if (!this.detachIfExpectedEpochExpired(sub, probe.higherEpoch)) {
              this.detachSubscriberOnMissingIntermediateEpoch(
                sub,
                probe.missingEpoch,
                probe.higherEpoch
              );
            }
            return;
          }
        }
        break;
      }
      if (sub.closed || (sub.paused && !sub.reachedTerminal)) return;
      sub.catchingUp = false;
      sub.pendingCatchupComplete = true;
      sub.catchupBoundarySeq = sub.lastDeliveredSeq;
      if (!sub.paused && (sub.reachedTerminal || sub.queuedFrames.length === 0)) {
        this.fireCatchupComplete(sub);
      }
    } catch (error) {
      failed = true;
      if (propagateError) throw error;
      if (!sub.closed) sub.onError?.(error);
    } finally {
      sub.catchupInFlight = false;
      if (
        !failed &&
        sub.catchingUp &&
        !sub.paused &&
        !sub.closed &&
        !sub.reachedTerminal &&
        !sub.pendingTerminalProbeRetry
      ) {
        void this.runCatchupStep(sub, false);
      }
    }
  }

  private async removeSubscriber(sub: ActiveSubscriber): Promise<void> {
    this.clearSubscriberState(sub);
    const runSubscribers = this.subscribersByRunId.get(sub.runId);
    if (runSubscribers) {
      runSubscribers.delete(sub);
      if (runSubscribers.size === 0) {
        this.subscribersByRunId.delete(sub.runId);
      }
    }

    const bucket = this.streams.get(sub.streamRef);
    if (!bucket || !bucket.subscribers.delete(sub)) return;

    if (bucket.subscribers.size === 0) {
      this.streams.delete(sub.streamRef);
      this.dirtyStreams.delete(sub.streamRef);
    }

    const nextCount = (this.runRefCounts.get(sub.runId) ?? 1) - 1;
    if (nextCount <= 0) {
      this.runRefCounts.delete(sub.runId);
      await this.notifySubscriber?.unsubscribeRun(sub.runId).catch((error) => {
        logger.warn('WorkflowStreamMux failed to unsubscribe notify channel', {
          runId: sub.runId,
          error
        });
      });
    } else {
      this.runRefCounts.set(sub.runId, nextCount);
    }

    if (this.streams.size === 0 && this.fallbackTimer !== undefined) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = undefined;
    }
  }

  async subscribe(options: WorkflowStreamSubscribeOptions): Promise<WorkflowStreamSubscription> {
    const streamRef = `${options.runId}:${options.epoch}`;
    const notify = this.ensureNotifySubscriber();

    const sub: ActiveSubscriber = {
      runId: options.runId,
      epoch: options.epoch,
      streamRef,
      canReadModerationRecords: Boolean(options.canReadModerationRecords),
      supportsStreamReset: options.supportsStreamReset ?? true,
      idleTimeoutMs: options.idleTimeoutMs ?? WORKFLOW_STREAM_OBSERVER_IDLE_TIMEOUT_MS,
      checkLeaseAlive: options.checkLeaseAlive,
      onFrame: options.onFrame,
      onCatchupComplete: options.onCatchupComplete,
      onZombieTimeout: options.onZombieTimeout,
      onGap: options.onGap,
      onOverflow: options.onOverflow,
      onError: options.onError,
      lastDeliveredSeq: -1,
      lastStreamId: '',
      lastActivityAt: Date.now(),
      reachedTerminal: false,
      catchingUp: true,
      catchupInFlight: false,
      needExtraCatchupPass: false,
      pendingCatchupComplete: false,
      catchupCompleteFired: false,
      catchupBoundarySeq: -1,
      paused: false,
      pausedSince: 0,
      closed: false,
      checkingIdle: false,
      probingHigherEpoch: false,
      expectNonEmptyCatchup: false,
      pendingErrorTerminalBytes: 0,
      pendingTerminalProbeRetry: false,
      terminalProbeRetryCount: 0,
      queuedFrames: [],
      queuedBytes: 0
    };

    const handle: WorkflowStreamSubscription = {
      pause: () => this.pauseSubscriber(sub),
      resume: () => this.resumeSubscriber(sub),
      unsubscribe: () => this.removeSubscriber(sub),
      getEpoch: () => sub.epoch
    };

    let bucket = this.streams.get(streamRef);
    if (!bucket) {
      bucket = {
        runId: options.runId,
        epoch: options.epoch,
        streamRef,
        cursor: '0-0',
        lastPulledSeq: -1,
        lastReadAt: Date.now(),
        subscribers: new Set()
      };
      this.streams.set(streamRef, bucket);
    }
    bucket.subscribers.add(sub);
    let runSubscribers = this.subscribersByRunId.get(options.runId);
    if (!runSubscribers) {
      runSubscribers = new Set();
      this.subscribersByRunId.set(options.runId, runSubscribers);
    }
    runSubscribers.add(sub);
    this.runRefCounts.set(options.runId, (this.runRefCounts.get(options.runId) ?? 0) + 1);
    options.onSubscription?.(handle);

    try {
      await notify.subscribeRun(options.runId);
      await this.runCatchupStep(sub, true);
    } catch (error) {
      await this.removeSubscriber(sub);
      throw error;
    }
    return handle;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.batchTimer !== undefined) {
      clearTimeout(this.batchTimer);
      this.batchTimer = undefined;
    }
    if (this.fallbackTimer !== undefined) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = undefined;
    }
    this.dirtyStreams.clear();
    for (const bucket of this.streams.values()) {
      for (const sub of bucket.subscribers) this.clearSubscriberState(sub);
      bucket.subscribers.clear();
    }
    this.streams.clear();
    this.subscribersByRunId.clear();
    this.runRefCounts.clear();

    const notify = this.notifySubscriber;
    this.notifySubscriber = undefined;
    await notify?.close();
  }
}

const WORKFLOW_STREAM_MUX_SYMBOL = Symbol.for('@fastgpt/service/workflow-stream-mux');

type GlobalMuxHolder = {
  mux?: WorkflowStreamMux;
  hookRegisteredRuntime?: object;
};

const getMuxHolder = (): GlobalMuxHolder => {
  const existing = Reflect.get(globalThis, WORKFLOW_STREAM_MUX_SYMBOL) as
    | GlobalMuxHolder
    | undefined;
  if (existing) return existing;
  const holder: GlobalMuxHolder = {};
  Reflect.set(globalThis, WORKFLOW_STREAM_MUX_SYMBOL, holder);
  return holder;
};

/** 获取进程唯一 `WorkflowStreamMux` 单例，并在停机阶段 B2 关闭流式/默认 Redis 前自动释放资源。 */
export const getWorkflowStreamMux = (): WorkflowStreamMux => {
  ensureStreamRedisRuntimeConfigured();
  const holder = getMuxHolder();
  holder.mux ??= new WorkflowStreamMux();

  const runtime = getConfiguredStreamRedisRuntime() ?? getConfiguredRedisRuntime();
  if (runtime && runtime.getState() === 'open' && holder.hookRegisteredRuntime !== runtime) {
    holder.hookRegisteredRuntime = runtime;
    const mux = holder.mux;
    runtime.registerBeforeCloseHook({
      name: 'workflow-stream-mux',
      close: async () => {
        await mux.close();
        if (holder.mux === mux) {
          holder.mux = undefined;
          holder.hookRegisteredRuntime = undefined;
        }
      }
    });
  }
  return holder.mux;
};

export const resetWorkflowStreamMuxForTest = async (): Promise<void> => {
  const holder = getMuxHolder();
  const mux = holder.mux;
  holder.mux = undefined;
  holder.hookRegisteredRuntime = undefined;
  await mux?.close();
};
