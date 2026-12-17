import {
  WORKFLOW_STREAM_ACTIVE_TTL_SECONDS,
  WORKFLOW_STREAM_TERMINAL_TTL_SECONDS,
  workflowStreamStore,
  type ParsedWorkflowStreamEntry,
  type WorkflowStreamSseItem,
  type WorkflowStreamStore,
  type WorkflowStreamTerminalPayload
} from '@fastgpt/dal/redis/workflow/stream';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { ensureStreamRedisRuntimeConfigured } from '../../../common/db/dalRuntime';
import { getLogger, LogCategories } from '../../../common/logger';
import { isVisibleWorkflowStreamSseItem } from '../memo/policy';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);

export const WORKFLOW_STREAM_BATCH_INTERVAL_MS = 25;
export const WORKFLOW_STREAM_BATCH_MAX_BYTES = 8 * 1024;
export const WORKFLOW_STREAM_THROTTLE_TIER1_BYTES = 256 * 1024;
export const WORKFLOW_STREAM_THROTTLE_TIER1_INTERVAL_MS = 100;
export const WORKFLOW_STREAM_THROTTLE_TIER2_BYTES = 1024 * 1024;
export const WORKFLOW_STREAM_THROTTLE_TIER2_INTERVAL_MS = 200;
export const WORKFLOW_STREAM_HARD_CAP_BYTES = 16 * 1024 * 1024;
export const WORKFLOW_STREAM_KEEPALIVE_INTERVAL_MS = 30_000;

const IMMEDIATE_FLUSH_EVENTS = new Set<string>([
  SseResponseEventEnum.interactive,
  SseResponseEventEnum.flowNodeStatus,
  SseResponseEventEnum.error,
  SseResponseEventEnum.workflowDuration,
  SseResponseEventEnum.updateVariables,
  SseResponseEventEnum.sandboxStatus,
  SseResponseEventEnum.skillCall,
  'chatTitle',
  'done'
]);

const CAP_EXEMPT_EVENTS = new Set<string>([
  SseResponseEventEnum.interactive,
  SseResponseEventEnum.error,
  'chatTitle',
  'done'
]);

const isAnswerStopData = (data: string): boolean =>
  data === '[DONE]' || data.includes('"finish_reason":"stop"');

/**
 * 从已过审流帧中提取已输出给客户端的部分可见回答/思考文本，供 Worker 硬崩红线接管时保留半截输出。
 * 所有已写入 `wf:stream:{runId}:{epoch}` 的文本增量均已经过输出审核并下发过客户端，直接回填不引入未审泄漏。
 */
export const extractPartialAssistantResponsesFromStreamEntries = (
  entries: readonly ParsedWorkflowStreamEntry[]
): AIChatItemValueItemType[] => {
  let reasoningContent = '';
  let textContent = '';

  for (const entry of entries) {
    if (entry.kind !== 'sse') continue;
    for (const item of entry.payload.items) {
      if (
        item.event !== undefined &&
        item.event !== SseResponseEventEnum.answer &&
        item.event !== SseResponseEventEnum.fastAnswer
      ) {
        continue;
      }
      if (!item.data || item.data === '[DONE]') continue;
      try {
        const parsed: unknown = JSON.parse(item.data);
        if (typeof parsed !== 'object' || parsed === null || !('choices' in parsed)) continue;
        const rawChoices = (parsed as { choices?: unknown }).choices;
        if (!Array.isArray(rawChoices)) continue;
        for (const choice of rawChoices) {
          if (typeof choice !== 'object' || choice === null || !('delta' in choice)) continue;
          const delta = (choice as { delta?: unknown }).delta;
          if (typeof delta !== 'object' || delta === null) continue;
          const deltaRecord = delta as { content?: unknown; reasoning_content?: unknown };
          if (typeof deltaRecord.reasoning_content === 'string') {
            reasoningContent += deltaRecord.reasoning_content;
          }
          if (typeof deltaRecord.content === 'string') {
            textContent += deltaRecord.content;
          }
        }
      } catch {
        // 忽略非 JSON 控制帧
      }
    }
  }

  if (!reasoningContent && !textContent) return [];
  return [
    {
      ...(reasoningContent ? { reasoning: { content: reasoningContent } } : {}),
      ...(textContent ? { text: { content: textContent } } : {})
    }
  ];
};

export type WorkflowStreamWriterOptions = {
  runId: string;
  epoch: number;
  store?: Pick<WorkflowStreamStore, 'appendFrameAndNotify' | 'expireStream'>;
  batchIntervalMs?: number;
  batchMaxBytes?: number;
  activeTtlSeconds?: number;
  terminalTtlSeconds?: number;
  keepAliveIntervalMs?: number;
  throttleTier1Bytes?: number;
  throttleTier1IntervalMs?: number;
  throttleTier2Bytes?: number;
  throttleTier2IntervalMs?: number;
  hardCapBytes?: number;
  /** 首次向 Redis Stream 写出用户可见流帧前触发的同步前置钩子（用于原子置位 `hasEmittedVisibleStream` 闸门）。 */
  onBeforeFirstVisibleStreamWrite?: () => Promise<void>;
  onLocalFrame?: (frame: {
    seq: number;
    kind: 'started' | 'sse' | 'terminal';
    payload: unknown;
  }) => void;
};

/**
 * 生产级工作流流式写侧（Worker 独享）：
 * 25ms 微批 / 8KB 即刷 / 控制帧直刷 + 单次 Lua 原子写与门铃 + 累计字节自适应节流 + `fence → DB → 释租 → finish(EXPIRE 30s)`。
 */
export class WorkflowStreamWriter {
  private readonly runId: string;
  private readonly epoch: number;
  private readonly store: Pick<WorkflowStreamStore, 'appendFrameAndNotify' | 'expireStream'>;
  private readonly batchIntervalMs: number;
  private readonly batchMaxBytes: number;
  private readonly activeTtlSeconds: number;
  private readonly terminalTtlSeconds: number;
  private readonly keepAliveIntervalMs: number;
  private readonly throttleTier1Bytes: number;
  private readonly throttleTier1IntervalMs: number;
  private readonly throttleTier2Bytes: number;
  private readonly throttleTier2IntervalMs: number;
  private readonly hardCapBytes: number;
  private readonly onBeforeFirstVisibleStreamWrite?: () => Promise<void>;
  private readonly onLocalFrame?: WorkflowStreamWriterOptions['onLocalFrame'];

  private seq = 0;
  private pendingItems: WorkflowStreamSseItem[] = [];
  private pendingBytes = 0;
  private cumulativeBytes = 0;
  private capWarningLogged = false;
  private truncated = false;
  private visibleStreamEmitted = false;
  private visibleStreamHookMarked = false;
  private visibleStreamGateFailed = false;
  private lastTtlTouchAt = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private keepAliveTimer: ReturnType<typeof setInterval> | undefined;
  private writeQueue: Promise<void> = Promise.resolve();
  private fenced = false;
  private closed = false;
  private finishPromise: Promise<void> | undefined;

  constructor({
    runId,
    epoch,
    store = workflowStreamStore,
    batchIntervalMs = WORKFLOW_STREAM_BATCH_INTERVAL_MS,
    batchMaxBytes = WORKFLOW_STREAM_BATCH_MAX_BYTES,
    activeTtlSeconds = WORKFLOW_STREAM_ACTIVE_TTL_SECONDS,
    terminalTtlSeconds = WORKFLOW_STREAM_TERMINAL_TTL_SECONDS,
    keepAliveIntervalMs = WORKFLOW_STREAM_KEEPALIVE_INTERVAL_MS,
    throttleTier1Bytes = WORKFLOW_STREAM_THROTTLE_TIER1_BYTES,
    throttleTier1IntervalMs = WORKFLOW_STREAM_THROTTLE_TIER1_INTERVAL_MS,
    throttleTier2Bytes = WORKFLOW_STREAM_THROTTLE_TIER2_BYTES,
    throttleTier2IntervalMs = WORKFLOW_STREAM_THROTTLE_TIER2_INTERVAL_MS,
    hardCapBytes = WORKFLOW_STREAM_HARD_CAP_BYTES,
    onBeforeFirstVisibleStreamWrite,
    onLocalFrame
  }: WorkflowStreamWriterOptions) {
    this.runId = runId;
    this.epoch = epoch;
    this.store = store;
    this.batchIntervalMs = batchIntervalMs;
    this.batchMaxBytes = batchMaxBytes;
    this.activeTtlSeconds = activeTtlSeconds;
    this.terminalTtlSeconds = terminalTtlSeconds;
    this.keepAliveIntervalMs = keepAliveIntervalMs;
    this.throttleTier1Bytes = throttleTier1Bytes;
    this.throttleTier1IntervalMs = throttleTier1IntervalMs;
    this.throttleTier2Bytes = throttleTier2Bytes;
    this.throttleTier2IntervalMs = throttleTier2IntervalMs;
    this.hardCapBytes = hardCapBytes;
    this.onBeforeFirstVisibleStreamWrite = onBeforeFirstVisibleStreamWrite;
    this.onLocalFrame = onLocalFrame;
    if (!onLocalFrame && store === workflowStreamStore) ensureStreamRedisRuntimeConfigured();
  }

  getCumulativeBytes(): number {
    return this.cumulativeBytes;
  }

  /** 是否已有用户可见流帧进入本 writer 的发送链路。 */
  hasEmittedVisibleStream(): boolean {
    return this.visibleStreamEmitted;
  }

  getCurrentBatchIntervalMs(): number {
    if (this.cumulativeBytes >= this.throttleTier2Bytes) return this.throttleTier2IntervalMs;
    if (this.cumulativeBytes >= this.throttleTier1Bytes) return this.throttleTier1IntervalMs;
    return this.batchIntervalMs;
  }

  private clearTimers() {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.keepAliveTimer !== undefined) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = undefined;
    }
  }

  private startKeepAlive() {
    if (this.onLocalFrame || this.keepAliveTimer !== undefined || this.closed) return;
    this.keepAliveTimer = setInterval(() => {
      if (this.closed) {
        this.clearTimers();
        return;
      }
      const now = Date.now();
      if (now - this.lastTtlTouchAt < this.keepAliveIntervalMs) return;
      this.lastTtlTouchAt = now;
      void this.store
        .expireStream({ runId: this.runId, epoch: this.epoch, ttlSeconds: this.activeTtlSeconds })
        .catch((error) => {
          logger.warn('Workflow stream keepalive EXPIRE failed', {
            runId: this.runId,
            epoch: this.epoch,
            error
          });
        });
    }, this.keepAliveIntervalMs);
    this.keepAliveTimer.unref?.();
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(task).catch((error) => {
      this.truncated = true;
      this.lastTtlTouchAt = 0;
      logger.warn('Workflow stream write failed', { runId: this.runId, epoch: this.epoch, error });
    });
    this.writeQueue = next;
    return next;
  }

  private shouldTouchActiveTtl(): number {
    const now = Date.now();
    if (this.lastTtlTouchAt === 0 || now - this.lastTtlTouchAt >= this.keepAliveIntervalMs) {
      this.lastTtlTouchAt = now;
      return this.activeTtlSeconds;
    }
    return 0;
  }

  private async ensureVisibleStreamGateArmed(): Promise<void> {
    if (this.visibleStreamHookMarked) return;
    if (this.visibleStreamGateFailed) {
      throw new Error(
        `Visible stream gate previously failed (runId=${this.runId}, epoch=${this.epoch}); blocking visible output`
      );
    }
    try {
      await this.onBeforeFirstVisibleStreamWrite?.();
      this.visibleStreamHookMarked = true;
    } catch (error) {
      this.visibleStreamGateFailed = true;
      throw error;
    }
  }

  private dispatchFrame(
    kind: 'started' | 'sse' | 'terminal',
    payload: unknown,
    ttlSeconds: number,
    containsVisibleStream = false
  ): Promise<void> {
    const seq = this.seq++;
    if (containsVisibleStream) {
      this.visibleStreamEmitted = true;
    }
    if (this.onLocalFrame) {
      return this.enqueueWrite(async () => {
        if (containsVisibleStream) {
          await this.ensureVisibleStreamGateArmed();
        }
        this.onLocalFrame?.({ seq, kind, payload });
      });
    }
    return this.enqueueWrite(async () => {
      // 严守 happens-before 与 fail-closed：仅在主 Redis 确认置位 `hasEmittedVisibleStream = 1` 后才下发可见流帧；
      // 置位失败必须阻断当前与后续所有可见流帧下发，绝不放行未置位流导致硬崩重跑拼字。
      if (containsVisibleStream) {
        await this.ensureVisibleStreamGateArmed();
      }
      await this.store.appendFrameAndNotify({
        runId: this.runId,
        epoch: this.epoch,
        frame: { kind, seq, payload } as Parameters<
          WorkflowStreamStore['appendFrameAndNotify']
        >[0]['frame'],
        ttlSeconds
      });
    });
  }

  emitStarted(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.startKeepAlive();
    return this.dispatchFrame(
      'started',
      { startedAt: Date.now() },
      this.shouldTouchActiveTtl() || this.activeTtlSeconds
    );
  }

  private flushPendingBuffer(): Promise<void> {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.pendingItems.length === 0) return this.writeQueue;
    const items = this.pendingItems;
    this.pendingItems = [];
    this.pendingBytes = 0;
    const containsVisibleStream = items.some(isVisibleWorkflowStreamSseItem);
    return this.dispatchFrame('sse', { items }, this.shouldTouchActiveTtl(), containsVisibleStream);
  }

  private appendSseItem({
    event,
    data,
    immediate = false,
    bypassCap = false
  }: {
    event?: string;
    data: string;
    immediate?: boolean;
    bypassCap?: boolean;
  }) {
    const itemBytes =
      Buffer.byteLength(data, 'utf8') + (event ? Buffer.byteLength(event, 'utf8') : 0);
    const isCapExempt =
      bypassCap || (event !== undefined && CAP_EXEMPT_EVENTS.has(event)) || isAnswerStopData(data);
    if (!isCapExempt && this.cumulativeBytes + itemBytes > this.hardCapBytes) {
      this.truncated = true;
      if (!this.capWarningLogged) {
        this.capWarningLogged = true;
        logger.warn('Workflow stream reached per-run cumulative byte cap; dropping excess frames', {
          runId: this.runId,
          epoch: this.epoch,
          cumulativeBytes: this.cumulativeBytes,
          hardCapBytes: this.hardCapBytes
        });
      }
      return;
    }

    this.cumulativeBytes += itemBytes;
    this.pendingItems.push({ ...(event !== undefined ? { event } : {}), data });
    this.pendingBytes += itemBytes;

    const intervalMs = this.getCurrentBatchIntervalMs();
    if (
      immediate ||
      intervalMs <= 0 ||
      this.pendingBytes >= this.batchMaxBytes ||
      (event !== undefined && IMMEDIATE_FLUSH_EVENTS.has(event)) ||
      isAnswerStopData(data)
    ) {
      void this.flushPendingBuffer();
      return;
    }

    if (this.flushTimer === undefined) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        void this.flushPendingBuffer();
      }, intervalMs);
      this.flushTimer.unref?.();
    }
  }

  writeSse(params: { event?: string; data: string; immediate?: boolean }): void {
    if (this.fenced || this.closed) return;
    this.appendSseItem({ ...params, bypassCap: false });
  }

  writeControlSse({
    event,
    data,
    immediate = true
  }: {
    event?: string;
    data: string;
    immediate?: boolean;
  }): void {
    if (this.closed) return;
    this.appendSseItem({ event, data, immediate, bypassCap: true });
  }

  async fence(): Promise<void> {
    this.fenced = true;
    await this.flushPendingBuffer();
    await this.writeQueue;
  }

  async flush(): Promise<void> {
    await this.flushPendingBuffer();
    await this.writeQueue;
  }

  finish(terminalPayload: WorkflowStreamTerminalPayload): Promise<void> {
    if (this.finishPromise) return this.finishPromise;
    this.fenced = true;
    this.closed = true;
    this.clearTimers();

    this.finishPromise = (async () => {
      if (this.pendingItems.length > 0) await this.flushPendingBuffer();
      await this.writeQueue;
      await this.dispatchFrame(
        'terminal',
        { ...terminalPayload, ...(this.truncated ? { truncated: true } : {}) },
        this.terminalTtlSeconds
      );
      await this.writeQueue;
    })();
    return this.finishPromise;
  }

  dispose(): void {
    this.fenced = true;
    this.closed = true;
    this.clearTimers();
  }
}
