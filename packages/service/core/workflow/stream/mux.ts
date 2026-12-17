import { getConfiguredRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { getConfiguredStreamRedisRuntime } from '@fastgpt/dal/redis/runtime/connection';
import { MAX_WORKFLOW_RECOVERY_EPOCHS } from '@fastgpt/dal/redis/workflow/runGate';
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
  idleTimeoutMs?: number;
  checkLeaseAlive?: () => Promise<boolean>;
  onSubscription?: (subscription: WorkflowStreamSubscription) => void;
  onFrame: (frame: ParsedWorkflowStreamEntry) => boolean | void;
  onCatchupComplete?: (info: { reachedTerminal: boolean }) => boolean | void;
  onZombieTimeout?: () => Promise<void> | void;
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
  idleTimeoutMs: number;
  checkLeaseAlive?: () => Promise<boolean>;
  onFrame: (frame: ParsedWorkflowStreamEntry) => boolean | void;
  onCatchupComplete?: (info: { reachedTerminal: boolean }) => boolean | void;
  onZombieTimeout?: () => Promise<void> | void;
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

  private clearSubscriberState(sub: ActiveSubscriber) {
    sub.closed = true;
    sub.pausedSince = 0;
    sub.queuedFrames.length = 0;
    sub.queuedBytes = 0;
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
        for (const [streamRef, bucket] of this.streams) {
          this.dirtyStreams.add(streamRef);
          for (const sub of Array.from(bucket.subscribers)) {
            if (
              !sub.closed &&
              !sub.reachedTerminal &&
              sub.epoch < MAX_WORKFLOW_RECOVERY_EPOCHS &&
              !sub.probingHigherEpoch
            ) {
              void this.probeAndPromoteHigherEpoch(sub);
            }
          }
        }
        this.scheduleBatchRead();
      },
      logger
    });
    return this.notifySubscriber;
  }

  /** 探测更高代次流是否存在（供初始追平、重连与 1s 兜底对账实现无门铃升代，严格遵守周期轮询兜底原则）。 */
  private async detectHigherEpoch(sub: ActiveSubscriber): Promise<number | undefined> {
    if (sub.closed || sub.reachedTerminal || sub.epoch >= MAX_WORKFLOW_RECOVERY_EPOCHS) {
      return undefined;
    }
    const maxCandidate = Math.max(MAX_WORKFLOW_RECOVERY_EPOCHS, sub.pendingTargetEpoch ?? 0);
    for (let candidate = sub.epoch + 1; candidate <= maxCandidate; candidate++) {
      try {
        const entries = await this.store.rangeEntries({
          runId: sub.runId,
          epoch: candidate,
          start: '-',
          end: '+',
          count: 1
        });
        if (entries.length > 0) {
          return candidate;
        }
      } catch (error) {
        logger.warn('WorkflowStreamMux failed to probe higher epoch stream', {
          runId: sub.runId,
          fromEpoch: sub.epoch,
          candidateEpoch: candidate,
          error
        });
      }
    }
    return undefined;
  }

  private async probeAndPromoteHigherEpoch(sub: ActiveSubscriber): Promise<void> {
    if (sub.closed || sub.reachedTerminal || sub.probingHigherEpoch) return;
    sub.probingHigherEpoch = true;
    try {
      const nextEpoch = await this.detectHigherEpoch(sub);
      if (nextEpoch !== undefined && nextEpoch > sub.epoch) {
        this.requestSubscriberEpochPromotion(sub, nextEpoch);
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
    sub.lastActivityAt = Date.now();
    sub.catchingUp = true;
    sub.needExtraCatchupPass = true;
    if (!sub.catchupInFlight && !sub.paused) {
      void this.runCatchupStep(sub, false);
    }
  }

  /** 在确认当前代次流尾帧与 `queuedFrames` 均已完全交付后，原子将订阅者迁入高代次 Stream 桶。 */
  private switchSubscriberToEpoch(sub: ActiveSubscriber, nextEpoch: number) {
    if (sub.closed || sub.reachedTerminal || nextEpoch <= sub.epoch) return;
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

  private deliverFrameToSubscriber(sub: ActiveSubscriber, rawFrame: ParsedWorkflowStreamEntry) {
    if (sub.closed || sub.reachedTerminal || rawFrame.seq <= sub.lastDeliveredSeq) return;
    const expectedSeq = sub.lastDeliveredSeq + 1;
    if (rawFrame.seq > expectedSeq) {
      logger.warn('WorkflowStreamMux detected missing workflow stream frame seq gap; detaching', {
        runId: sub.runId,
        epoch: sub.epoch,
        expectedSeq,
        actualSeq: rawFrame.seq
      });
      this.detachSubscriber(sub, () => {
        if (sub.onGap) sub.onGap({ expectedSeq, actualSeq: rawFrame.seq });
        else {
          sub.onError?.(
            new Error(
              `Workflow stream frame gap detected (expected seq ${expectedSeq}, got ${rawFrame.seq})`
            )
          );
        }
      });
      return;
    }

    const frame = filterWorkflowStreamFrameForSubscriber({
      frame: rawFrame,
      canReadModerationRecords: sub.canReadModerationRecords
    });
    // 若已登记更高代次目标，跳过旧代次迟到的 error terminal 帧，防止旧僵尸代次打断已升代的新流观察。
    if (
      frame.kind === 'terminal' &&
      frame.payload.status === 'error' &&
      sub.pendingTargetEpoch !== undefined &&
      sub.pendingTargetEpoch > sub.epoch
    ) {
      sub.lastDeliveredSeq = frame.seq;
      sub.lastStreamId = frame.id;
      sub.lastActivityAt = Date.now();
      return;
    }
    sub.lastDeliveredSeq = frame.seq;
    sub.lastStreamId = frame.id;
    sub.lastActivityAt = Date.now();

    if (sub.paused) {
      const frameBytes = estimateWorkflowStreamFrameBytes(frame);
      if (
        sub.queuedFrames.length >= this.maxQueuedFrames ||
        sub.queuedBytes + frameBytes > this.maxQueuedBytes
      ) {
        logger.warn('Slow workflow stream subscriber exceeded backpressure buffer; detaching', {
          runId: sub.runId,
          epoch: sub.epoch,
          queuedFrames: sub.queuedFrames.length,
          queuedBytes: sub.queuedBytes
        });
        this.detachSubscriber(sub, () => sub.onOverflow?.());
        return;
      }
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

    if (
      (sub.catchingUp || sub.pendingTargetEpoch !== undefined) &&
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
      if (now - bucket.lastReadAt >= this.fallbackPollIntervalMs) this.dirtyStreams.add(streamRef);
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
                queuedFrames: sub.queuedFrames.length
              }
            );
            this.detachSubscriber(sub, () => sub.onOverflow?.());
          }
          continue;
        }
        if (
          !sub.catchingUp &&
          sub.epoch < MAX_WORKFLOW_RECOVERY_EPOCHS &&
          !sub.probingHigherEpoch
        ) {
          void this.probeAndPromoteHigherEpoch(sub);
        }
        if (
          sub.catchingUp ||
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
    }
    if (this.dirtyStreams.size > 0) this.scheduleBatchRead();
  }

  /** 观察者防假死（护栏 ③）：查租约存活 → 失租后最终 XRANGE 补拉与高代次探测 → 仍无终止帧则交由上层回查 DB/报错。 */
  private async checkSubscriberZombie(sub: ActiveSubscriber): Promise<void> {
    const hasPendingTerminal = () =>
      sub.closed || sub.reachedTerminal || sub.queuedFrames.some((f) => f.kind === 'terminal');
    if (sub.catchingUp || hasPendingTerminal()) return;
    try {
      const higherEpoch = await this.detectHigherEpoch(sub);
      if (higherEpoch !== undefined && higherEpoch > sub.epoch) {
        this.requestSubscriberEpochPromotion(sub, higherEpoch);
        return;
      }
      if (sub.checkLeaseAlive && (await sub.checkLeaseAlive())) {
        sub.lastActivityAt = Date.now();
        return;
      }
      const finishedCatchup = await this.catchUpSubscriberRange(sub);
      if (!finishedCatchup && !sub.closed) {
        this.dirtyStreams.add(sub.streamRef);
        this.scheduleBatchRead();
        return;
      }
      if (hasPendingTerminal()) return;
      const lateHigherEpoch = await this.detectHigherEpoch(sub);
      if (lateHigherEpoch !== undefined && lateHigherEpoch > sub.epoch) {
        this.requestSubscriberEpochPromotion(sub, lateHigherEpoch);
        return;
      }

      sub.reachedTerminal = true;
      try {
        await sub.onZombieTimeout?.();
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
        if (sub.paused) return false;
        if (bucket) {
          bucket.lastReadAt = Date.now();
          if (entry.seq > bucket.lastPulledSeq) {
            bucket.lastPulledSeq = entry.seq;
            bucket.cursor = entry.id;
            for (const peer of Array.from(bucket.subscribers)) {
              if (peer !== sub) this.routeEntryToSubscriber(peer, entry);
            }
          }
        }
        // 追平期间在旧代次遇到 error terminal 时先探测是否存在已启动的高代次流，防止旧僵尸代次误终止观察者。
        if (
          entry.kind === 'terminal' &&
          entry.payload.status === 'error' &&
          sub.epoch < MAX_WORKFLOW_RECOVERY_EPOCHS
        ) {
          const higherEpoch = await this.detectHigherEpoch(sub);
          if (higherEpoch !== undefined && higherEpoch > sub.epoch) {
            sub.pendingTargetEpoch =
              sub.pendingTargetEpoch === undefined
                ? higherEpoch
                : Math.max(sub.pendingTargetEpoch, higherEpoch);
            return true;
          }
        }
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
        const finishedCatchup = await this.catchUpSubscriberRange(sub);
        if (!finishedCatchup || sub.closed) return;
        // 同步复查：内层 catchUpSubscriberRange 返回后、此处恢复前的微任务窗口内，
        // 兄弟订阅者或批量 XREAD 可能推进共享游标并置位 needExtraCatchupPass；仍落后则保持追平继续从自身 lastStreamId 补读。
        if (sub.needExtraCatchupPass && !sub.reachedTerminal && !sub.paused) {
          sub.needExtraCatchupPass = false;
          continue;
        }
        if (sub.reachedTerminal || sub.paused || sub.queuedFrames.length > 0) {
          break;
        }
        // 当前代次尾帧与缓冲已完全排空交付：若存在已登记或新探测到的高代次流，零丢帧切至新代次继续追平。
        let nextTargetEpoch =
          sub.pendingTargetEpoch !== undefined && sub.pendingTargetEpoch > sub.epoch
            ? sub.pendingTargetEpoch
            : undefined;
        if (nextTargetEpoch === undefined && sub.epoch < MAX_WORKFLOW_RECOVERY_EPOCHS) {
          nextTargetEpoch = await this.detectHigherEpoch(sub);
        }
        if (nextTargetEpoch !== undefined && nextTargetEpoch > sub.epoch && !sub.closed) {
          this.switchSubscriberToEpoch(sub, nextTargetEpoch);
          continue;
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
      if (!failed && sub.catchingUp && !sub.paused && !sub.closed && !sub.reachedTerminal) {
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
