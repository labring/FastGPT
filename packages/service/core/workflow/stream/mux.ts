import { getConfiguredRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { getConfiguredStreamRedisRuntime } from '@fastgpt/dal/redis/runtime/connection';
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

/** 无门铃事件时的兜底补拉周期（1s），避免 Pub/Sub 丢包造成客户端永久卡顿。 */
export const WORKFLOW_STREAM_FALLBACK_POLL_MS = 1_000;
/** 门铃批量合并窗口（2ms），把并发到达的多个门铃聚合成单次批量非阻塞 XREAD。 */
export const WORKFLOW_STREAM_COALESCE_READ_MS = 2;
/** 单次批量非阻塞 XREAD 最多携带的 Stream 数。 */
export const WORKFLOW_STREAM_MAX_BATCH_STREAMS = 64;
/** 单次 XRANGE/XREAD 每条流最多读取的 entry 数。 */
export const WORKFLOW_STREAM_READ_COUNT = 100;
/** 观察者无新帧防假死检测默认阈值（65s > 租约 60s TTL）。 */
export const WORKFLOW_STREAM_OBSERVER_IDLE_TIMEOUT_MS = 65_000;
/** 单订阅者私有背压队列上限（批次数与字节数），防止慢客户端撑爆进程堆内存。 */
export const WORKFLOW_STREAM_SUBSCRIBER_MAX_QUEUED_FRAMES = 256;
export const WORKFLOW_STREAM_SUBSCRIBER_MAX_QUEUED_BYTES = 4 * 1024 * 1024;

const isNodeResponseRecord = (value: unknown): value is ChatHistoryItemResType =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 按单个订阅者的 `canReadModerationRecords` 权限动态裁剪 SSE 事件项中的 `moderationRecords`。
 * 同一份 Redis Stream 可同时服务管理员与匿名访客，互不污染且绝不泄露内部审核记录。
 */
export const filterWorkflowStreamSseItemForSubscriber = ({
  item,
  canReadModerationRecords
}: {
  item: WorkflowStreamSseItem;
  canReadModerationRecords: boolean;
}): WorkflowStreamSseItem => {
  if (canReadModerationRecords || item.event !== SseResponseEventEnum.flowNodeResponse) {
    return item;
  }
  try {
    const parsed: unknown = JSON.parse(item.data);
    if (!isNodeResponseRecord(parsed)) {
      return item;
    }
    const stripped = stripModerationRecordsFromNodeResponses([parsed])[0];
    return {
      ...item,
      data: JSON.stringify(stripped)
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
  if (canReadModerationRecords || frame.kind !== 'sse') {
    return frame;
  }
  const hasNodeResponse = frame.payload.items.some(
    (item) => item.event === SseResponseEventEnum.flowNodeResponse
  );
  if (!hasNodeResponse) {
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

export type WorkflowStreamSubscribeOptions = {
  runId: string;
  epoch: number;
  /** 是否允许读取节点响应中的 `moderationRecords`（默认 false，遵循最小权限原则）。 */
  canReadModerationRecords?: boolean;
  /** 观察者防假死超时时间（毫秒，默认 65_000ms）。 */
  idleTimeoutMs?: number;
  /** 防假死探测时校验本轮生成租约是否仍存活；返回 false 表示 Worker 已失租或终止。 */
  checkLeaseAlive?: () => Promise<boolean>;
  /**
   * 订阅句柄同步就绪回调（在首个异步追平 / 帧投递之前调用），
   * 避免在 `await subscribe()` 返回前触发背压或 `drain` 时调用方尚无句柄可调用 `pause()` / `resume()`。
   */
  onSubscription?: (subscription: WorkflowStreamSubscription) => void;
  /**
   * 收到有序去重后的单帧回调。
   * 返回 `false` 表示下游 HTTP socket 触发背压（`res.write() === false`），Mux 将仅暂停当前订阅者，
   * 直到调用方在 `res.once('drain', ...)` 时触发 `subscription.resume()`，绝不拖累其他订阅者。
   */
  onFrame: (frame: ParsedWorkflowStreamEntry) => boolean | void;
  /**
   * 当历史追平阶段（订阅前已存在帧）全部实际投递完毕时回调（供 `/api/core/chat/resume` 切换 catchup → live 阶段）。
   * 若返回 `false`，表示写出阶段切换事件本身触发背压，Mux 将暂停当前订阅者直至调用方 `resume()`。
   */
  onCatchupComplete?: (info: { reachedTerminal: boolean }) => boolean | void;
  /** 观察者超时且确认失租、完成无竞态最终补拉后仍无终止帧时触发（护栏 ③）。 */
  onZombieTimeout?: () => Promise<void> | void;
  /** 检测到首帧非 0 或中间 seq 断档（如写入失败或外部裁剪导致缺帧）时触发并摘除当前订阅者。 */
  onGap?: (info: { expectedSeq: number; actualSeq: number }) => void;
  /** 单订阅者背压队列溢出时触发，仅摘除当前慢订阅者。 */
  onOverflow?: () => void;
  /** 读取异常回调。 */
  onError?: (error: unknown) => void;
};

export type WorkflowStreamSubscription = {
  /** 主动暂停当前订阅者投递（供异步写出链路检测到 `res.write() === false` 背压时隔离慢客户端）。 */
  pause: () => void;
  /** 解除背压暂停，排空当前订阅者私有队列。 */
  resume: () => void;
  /** 幂等取消订阅；若为该 `runId` 最后一个本地订阅者，自动 `UNSUBSCRIBE` 释放频道。 */
  unsubscribe: () => Promise<void>;
};

type ActiveSubscriber = {
  id: number;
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
  catchupBoundarySeq: number;
  liveBuffer: ParsedWorkflowStreamEntry[];
  liveBufferBytes: number;
  paused: boolean;
  /** 进入当前背压暂停态的起始时间戳（毫秒，未暂停为 0），与上游帧活跃度 `lastActivityAt` 严格正交。 */
  pausedSince: number;
  closed: boolean;
  checkingIdle: boolean;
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

const estimateFrameBytes = (frame: ParsedWorkflowStreamEntry): number => {
  if (frame.kind === 'sse') {
    let bytes = 64;
    for (const item of frame.payload.items) {
      bytes += item.data.length + (item.event?.length ?? 0);
    }
    return bytes;
  }
  return 256;
};

/**
 * 进程单例工作流流多路复用读侧 `WorkflowStreamMux`。
 *
 * - 独占 1 条共享 Pub/Sub 连接，仅按本机活跃 `runId` 精确 `SUBSCRIBE`/`UNSUBSCRIBE`；
 * - 严格先完成 `SUBSCRIBE` 再 `XRANGE` 追平历史首帧，杜绝丢首帧；
 * - 门铃到达后合并为非阻塞批量 `XREAD`（复用普通命令池），配合 1s 无门铃兜底补拉与重连全量补拉；
 * - 读者永不 `DEL` Stream key，多标签页/刷新续传天然并发无冲突；
 * - 单订阅者独立背压队列与权限动态裁剪，互不拖累、互不泄密。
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
  private readonly runRefCounts = new Map<string, number>();
  private readonly dirtyStreams = new Set<string>();
  private nextSubscriberId = 1;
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

  /** 返回当前本机活跃订阅的 Stream 数量（用于可观测性与测试）。 */
  getActiveStreamCount(): number {
    return this.streams.size;
  }

  /** 返回当前本机订阅的唯一 `runId` 数量。 */
  getActiveRunCount(): number {
    return this.runRefCounts.size;
  }

  private ensureNotifySubscriber(): NotifySubscriberHandle {
    this.closed = false;
    this.ensureFallbackTimer();
    if (this.notifySubscriber) {
      return this.notifySubscriber;
    }
    this.notifySubscriber = this.store.createNotifySubscriber({
      onDoorbell: (doorbell) => this.handleDoorbell(doorbell),
      onReconnect: () => this.handleReconnect(),
      logger
    });
    return this.notifySubscriber;
  }

  private ensureFallbackTimer() {
    if (this.fallbackTimer !== undefined) return;
    this.fallbackTimer = setInterval(() => {
      void this.runFallbackTick();
    }, this.fallbackPollIntervalMs);
    this.fallbackTimer.unref?.();
  }

  private stopFallbackTimerIfIdle() {
    if (this.streams.size === 0 && this.fallbackTimer !== undefined) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = undefined;
    }
  }

  private handleDoorbell(doorbell: WorkflowNotifyDoorbell) {
    const streamRef = `${doorbell.runId}:${doorbell.epoch}`;
    const bucket = this.streams.get(streamRef);
    if (!bucket) return;
    if (doorbell.seq <= bucket.lastPulledSeq && !doorbell.isTerminal) {
      return;
    }
    this.dirtyStreams.add(streamRef);
    this.scheduleBatchRead();
  }

  private handleReconnect() {
    for (const streamRef of this.streams.keys()) {
      this.dirtyStreams.add(streamRef);
    }
    this.scheduleBatchRead();
  }

  private scheduleBatchRead() {
    if (this.closed || this.batchTimer !== undefined || this.dirtyStreams.size === 0) {
      return;
    }
    this.batchTimer = setTimeout(() => {
      this.batchTimer = undefined;
      void this.flushDirtyStreams();
    }, this.coalesceReadMs);
    this.batchTimer.unref?.();
  }

  private async flushDirtyStreams(): Promise<void> {
    if (this.batchReading || this.closed) return;
    this.batchReading = true;
    try {
      while (!this.closed && this.dirtyStreams.size > 0) {
        const batchRefs: string[] = [];
        for (const ref of this.dirtyStreams) {
          this.dirtyStreams.delete(ref);
          if (this.streams.has(ref)) {
            batchRefs.push(ref);
            if (batchRefs.length >= this.maxBatchStreams) break;
          }
        }
        if (batchRefs.length === 0) break;

        const requests = batchRefs
          .map((ref) => this.streams.get(ref))
          .filter((bucket): bucket is ActiveStreamBucket => bucket !== undefined)
          .map((bucket) => ({
            runId: bucket.runId,
            epoch: bucket.epoch,
            cursor: bucket.cursor
          }));

        if (requests.length === 0) continue;

        const corruptedStreams: Array<{ streamRef: string; error: unknown }> = [];
        let resultMap: Map<string, ParsedWorkflowStreamEntry[]>;
        try {
          resultMap = await this.store.readStreamsNonBlocking({
            streams: requests,
            count: this.readCount,
            onStreamError: (info) => {
              corruptedStreams.push(info);
            }
          });
        } catch (error) {
          logger.warn('WorkflowStreamMux batched XREAD failed; fallback poll will retry', {
            streamCount: requests.length,
            error
          });
          break;
        }

        // 单流帧损坏按流隔离：仅通知该流订阅者并摘除该流桶，绝不阻塞同批其余正常流。
        for (const { streamRef, error } of corruptedStreams) {
          const brokenBucket = this.streams.get(streamRef);
          if (!brokenBucket) continue;
          logger.warn('WorkflowStreamMux isolated corrupted stream entry; detaching stream', {
            runId: brokenBucket.runId,
            epoch: brokenBucket.epoch,
            error
          });
          for (const sub of Array.from(brokenBucket.subscribers)) {
            if (sub.closed) continue;
            sub.closed = true;
            sub.queuedFrames = [];
            sub.queuedBytes = 0;
            void this.removeSubscriber(sub);
            try {
              sub.onError?.(error);
            } catch (callbackError) {
              logger.warn('WorkflowStreamMux subscriber onError callback threw', {
                runId: sub.runId,
                epoch: sub.epoch,
                error: callbackError
              });
            }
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
            if (entry.seq > bucket.lastPulledSeq) {
              bucket.lastPulledSeq = entry.seq;
            }
            for (const sub of Array.from(bucket.subscribers)) {
              if (sub.catchingUp) {
                this.bufferLiveFrameForCatchup(sub, entry);
              } else {
                this.deliverFrameToSubscriber(sub, entry);
              }
            }
          }

          // 若单次读满 readCount 且仍有活跃未终止订阅者，立即继续下一批拉取。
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
      if (!this.closed && this.dirtyStreams.size > 0) {
        this.scheduleBatchRead();
      }
    }
  }

  private bufferLiveFrameForCatchup(sub: ActiveSubscriber, entry: ParsedWorkflowStreamEntry) {
    if (sub.closed || sub.reachedTerminal || entry.seq <= sub.lastDeliveredSeq) return;
    if (sub.needExtraCatchupPass) {
      // 追平末尾已标记补跑 XRANGE，不再重复缓存内存帧，严格 O(1) 堆占用。
      return;
    }
    const frameBytes = estimateFrameBytes(entry);
    if (
      sub.liveBuffer.length >= this.maxQueuedFrames ||
      sub.liveBufferBytes + frameBytes > this.maxQueuedBytes
    ) {
      // 追平期间若实时帧累积超阈值，借助 Redis Stream 权威游标清空内存缓存并标记补跑一轮 XRANGE，既不丢帧也不 OOM。
      sub.liveBuffer.length = 0;
      sub.liveBufferBytes = 0;
      sub.needExtraCatchupPass = true;
      return;
    }
    sub.liveBuffer.push(entry);
    sub.liveBufferBytes += frameBytes;
  }

  private deliverFrameToSubscriber(sub: ActiveSubscriber, rawFrame: ParsedWorkflowStreamEntry) {
    if (sub.closed || sub.reachedTerminal) return;
    if (rawFrame.seq <= sub.lastDeliveredSeq) return;

    // 严格校验帧序号连续性（首帧必须为 0、后续必须逐一递增）：
    // 发现缺帧断档立即摘除订阅者并显式通知 onGap/onError，绝不把缺失中间帧的残缺流继续按成功收尾。
    const expectedSeq = sub.lastDeliveredSeq + 1;
    if (rawFrame.seq > expectedSeq) {
      logger.warn('WorkflowStreamMux detected missing workflow stream frame seq gap; detaching', {
        runId: sub.runId,
        epoch: sub.epoch,
        expectedSeq,
        actualSeq: rawFrame.seq
      });
      sub.closed = true;
      sub.pausedSince = 0;
      sub.queuedFrames.length = 0;
      sub.queuedBytes = 0;
      void this.removeSubscriber(sub);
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
    sub.lastStreamId = frame.id;
    sub.lastActivityAt = Date.now();

    if (sub.paused) {
      const frameBytes = estimateFrameBytes(frame);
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
        sub.closed = true;
        sub.queuedFrames.length = 0;
        sub.queuedBytes = 0;
        void this.removeSubscriber(sub);
        sub.onOverflow?.();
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
      if (frame.kind === 'terminal') {
        sub.reachedTerminal = true;
      }
      if (shouldContinue === false) {
        this.pauseSubscriber(sub);
      }
    } catch (error) {
      sub.onError?.(error);
    }
  }

  private fireCatchupComplete(sub: ActiveSubscriber) {
    if (sub.closed || !sub.pendingCatchupComplete) return;
    sub.pendingCatchupComplete = false;
    const callback = sub.onCatchupComplete;
    if (!callback) return;
    try {
      const shouldContinue = callback({ reachedTerminal: sub.reachedTerminal });
      if (shouldContinue === false) {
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
      // 保证 onCatchupComplete 严格在全部追平帧（seq <= catchupBoundarySeq）或 terminal 帧真正投递之后、
      // 且早于任何追平后新到达的实时帧（seq > catchupBoundarySeq）触发，防止 resumePhase: live 乱序或伪发。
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
      sub.queuedBytes = Math.max(0, sub.queuedBytes - estimateFrameBytes(next));
      this.invokeSubscriberFrame(sub, next);
    }

    // 若订阅者仍处于多页历史追平阶段且背压已解除，直接从 Redis Stream 上次游标续拉下一页，杜绝追平期背压溢出。
    if (
      sub.catchingUp &&
      !sub.catchupInFlight &&
      !sub.paused &&
      !sub.closed &&
      !sub.reachedTerminal
    ) {
      void this.runCatchupStep(sub, false);
    }
  }

  private async runFallbackTick(): Promise<void> {
    if (this.closed || this.streams.size === 0) return;

    const now = Date.now();
    for (const [streamRef, bucket] of this.streams) {
      if (now - bucket.lastReadAt >= this.fallbackPollIntervalMs) {
        this.dirtyStreams.add(streamRef);
      }

      for (const sub of Array.from(bucket.subscribers)) {
        if (sub.closed || sub.reachedTerminal) {
          continue;
        }
        // 订阅者持续背压暂停超过 idleTimeoutMs 且零排空进展（黑洞/假死客户端），按慢订阅者摘除。
        // 独立基于 pausedSince 判定（与上游帧到达时间 lastActivityAt 正交），
        // 既避免上游低频帧掩盖真实黑洞客户端，也避免下游持续健康排空队列时因上游已停写而被误杀。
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
            sub.closed = true;
            sub.pausedSince = 0;
            sub.queuedFrames.length = 0;
            sub.queuedBytes = 0;
            void this.removeSubscriber(sub);
            sub.onOverflow?.();
          }
          continue;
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

    if (this.dirtyStreams.size > 0) {
      this.scheduleBatchRead();
    }
  }

  /**
   * 观察者防假死护栏（护栏 ③）：
   * 1. 先检查本轮生成租约是否仍存活，若仍存活说明 Worker 正在长耗时节点正常执行，重置活跃时间继续等待；
   * 2. 若确认失租/换轮，再以无竞态最终 XRANGE 补拉一次，避免漏掉释租前一刻落盘的终止帧；
   * 3. 补拉仍无终止帧则触发 `onZombieTimeout` 交由入口回查 DB 或报错收尾。
   */
  private async checkSubscriberZombie(sub: ActiveSubscriber): Promise<void> {
    if (
      sub.closed ||
      sub.reachedTerminal ||
      sub.catchingUp ||
      sub.queuedFrames.some((f) => f.kind === 'terminal')
    ) {
      return;
    }
    try {
      if (sub.checkLeaseAlive) {
        const alive = await sub.checkLeaseAlive();
        if (alive) {
          sub.lastActivityAt = Date.now();
          return;
        }
      }

      // 失租确认后做一次无竞态最终补拉，避免漏掉释租瞬间刚写入的终止帧。
      const finishedCatchup = await this.catchUpSubscriberRange(sub);
      if (!finishedCatchup && !sub.closed) {
        // 补拉中途再次遇到下游背压（说明刚投递了新帧），交回批量补拉等待排空，不误判 zombie。
        this.dirtyStreams.add(sub.streamRef);
        this.scheduleBatchRead();
        return;
      }
      if (
        sub.closed ||
        sub.reachedTerminal ||
        sub.queuedFrames.some((f) => f.kind === 'terminal')
      ) {
        return;
      }

      sub.reachedTerminal = true;
      try {
        await sub.onZombieTimeout?.();
      } catch (callbackError) {
        // 回调自身抛错时必须退订并交给 onError 结束请求，防止 reachedTerminal=true 后请求永久挂起且桶泄漏。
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
    const bucket = this.streams.get(sub.streamRef);
    while (!sub.closed && !sub.reachedTerminal && !sub.paused) {
      const start = sub.lastStreamId ? `(${sub.lastStreamId}` : '-';
      const entries = await this.store.rangeEntries({
        runId: sub.runId,
        epoch: sub.epoch,
        start,
        end: '+',
        count: this.readCount
      });
      if (sub.closed || sub.reachedTerminal) return true;
      if (entries.length === 0) {
        if (sub.needExtraCatchupPass) {
          sub.needExtraCatchupPass = false;
          continue;
        }
        return true;
      }

      let pausedMidPage = false;
      for (const entry of entries) {
        if (sub.closed || sub.reachedTerminal) break;
        if (sub.paused) {
          // 下游触发背压：立即停止继续消费本页剩余帧与后续翻页，以 Redis Stream 自身作为零堆内存缓冲，
          // 待客户端 socket drain 调用 resume() 后再从 `(${sub.lastStreamId}` 续拉。
          pausedMidPage = true;
          break;
        }
        if (bucket) {
          bucket.lastReadAt = Date.now();
          if (entry.seq > bucket.lastPulledSeq) {
            bucket.lastPulledSeq = entry.seq;
            bucket.cursor = entry.id;
            // 守住共享游标推进不变量：凡推动 bucket.cursor 的新帧必须同步广播给同流全部其他订阅者，
            // 防止新接入订阅者的单路 XRANGE 推进共享 cursor 后，令已在线订阅者永久漏收帧或终止帧。
            for (const peer of Array.from(bucket.subscribers)) {
              if (peer === sub || peer.closed || peer.reachedTerminal) continue;
              if (peer.catchingUp) {
                this.bufferLiveFrameForCatchup(peer, entry);
              } else {
                this.deliverFrameToSubscriber(peer, entry);
              }
            }
          }
        }
        this.deliverFrameToSubscriber(sub, entry);
      }

      if (sub.closed || sub.reachedTerminal) return true;
      if (pausedMidPage || sub.paused) {
        return false;
      }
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
    if (sub.closed || sub.reachedTerminal || !sub.catchingUp || sub.catchupInFlight) {
      return;
    }
    sub.catchupInFlight = true;
    let failed = false;
    try {
      const finishedCatchup = await this.catchUpSubscriberRange(sub);
      if (!finishedCatchup || sub.closed) {
        return;
      }

      // 追平至流尾后正式切入实时态，合并追平末尾窗口内暂存的有序帧并按追平边界触发 onCatchupComplete。
      sub.catchingUp = false;
      if (sub.liveBuffer.length > 0) {
        const buffered = sub.liveBuffer.splice(0);
        sub.liveBufferBytes = 0;
        buffered.sort((a, b) => a.seq - b.seq);
        for (const frame of buffered) {
          this.deliverFrameToSubscriber(sub, frame);
        }
      }
      if (!sub.closed) {
        sub.pendingCatchupComplete = true;
        sub.catchupBoundarySeq = sub.lastDeliveredSeq;
        if (!sub.paused && (sub.reachedTerminal || sub.queuedFrames.length === 0)) {
          this.fireCatchupComplete(sub);
        }
      }
    } catch (error) {
      failed = true;
      if (propagateError) {
        throw error;
      }
      if (!sub.closed) {
        sub.onError?.(error);
      }
    } finally {
      sub.catchupInFlight = false;
      // 防竞态闭环：若在本次 XRANGE 因背压返回、尚未复位 catchupInFlight 前已触发 resumeSubscriber，
      // 在此无缝接续拉取剩余历史页，绝不挂起。
      if (!failed && sub.catchingUp && !sub.paused && !sub.closed && !sub.reachedTerminal) {
        void this.runCatchupStep(sub, false);
      }
    }
  }

  private async removeSubscriber(sub: ActiveSubscriber): Promise<void> {
    sub.closed = true;
    sub.pausedSince = 0;
    sub.liveBuffer.length = 0;
    sub.liveBufferBytes = 0;
    sub.queuedFrames.length = 0;
    sub.queuedBytes = 0;

    const bucket = this.streams.get(sub.streamRef);
    if (!bucket || !bucket.subscribers.delete(sub)) {
      return;
    }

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

    this.stopFallbackTimerIfIdle();
  }

  /**
   * 订阅指定 `(runId, epoch)` 的实时流：
   * 1. 先向共享 Pub/Sub 精确订阅 `wf:notify:{runId}` 并等待 Redis ACK；
   * 2. 再执行 `XRANGE` 追平订阅前已写入的全部历史帧（零丢首帧）；
   * 3. 随后通过门铃 + 非阻塞批量 `XREAD` + 1s 兜底持续投递实时帧。
   */
  async subscribe(options: WorkflowStreamSubscribeOptions): Promise<WorkflowStreamSubscription> {
    const streamRef = `${options.runId}:${options.epoch}`;
    const notify = this.ensureNotifySubscriber();

    const sub: ActiveSubscriber = {
      id: this.nextSubscriberId++,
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
      catchupBoundarySeq: -1,
      liveBuffer: [],
      liveBufferBytes: 0,
      paused: false,
      pausedSince: 0,
      closed: false,
      checkingIdle: false,
      queuedFrames: [],
      queuedBytes: 0
    };

    const handle: WorkflowStreamSubscription = {
      pause: () => this.pauseSubscriber(sub),
      resume: () => this.resumeSubscriber(sub),
      unsubscribe: () => this.removeSubscriber(sub)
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

    const prevRunCount = this.runRefCounts.get(options.runId) ?? 0;
    this.runRefCounts.set(options.runId, prevRunCount + 1);

    // 同步暴露订阅句柄给调用方，确保多页 XRANGE 追平期间发生的背压 pause/drain 均可立即驱动句柄而不死锁。
    options.onSubscription?.(handle);

    try {
      // 严格先完成 SUBSCRIBE ACK，再按背压节流执行 XRANGE 追平，保证零丢首帧且不冲爆慢客户端缓冲。
      await notify.subscribeRun(options.runId);
      await this.runCatchupStep(sub, true);
    } catch (error) {
      await this.removeSubscriber(sub);
      throw error;
    }

    return handle;
  }

  /** 关闭整个 Mux（停机阶段 B2 经 RedisRuntime beforeCloseHook 自动调用）。 */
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
      for (const sub of bucket.subscribers) {
        sub.closed = true;
        sub.pausedSince = 0;
        sub.liveBuffer.length = 0;
        sub.liveBufferBytes = 0;
        sub.queuedFrames.length = 0;
        sub.queuedBytes = 0;
      }
      bucket.subscribers.clear();
    }
    this.streams.clear();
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

/**
 * 获取进程唯一 `WorkflowStreamMux` 单例，并自动挂载至流式 Redis Runtime 的 `beforeCloseHook`
 * （停机阶段 B2 关闭流式 Redis 或默认 Redis 前自动释放订阅连接与定时器）。
 */
export const getWorkflowStreamMux = (): WorkflowStreamMux => {
  ensureStreamRedisRuntimeConfigured();
  const holder = getMuxHolder();
  if (!holder.mux) {
    holder.mux = new WorkflowStreamMux();
  }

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
