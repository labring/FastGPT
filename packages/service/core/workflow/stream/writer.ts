import {
  WORKFLOW_STREAM_ACTIVE_TTL_SECONDS,
  WORKFLOW_STREAM_TERMINAL_TTL_SECONDS,
  workflowStreamStore,
  type WorkflowStreamSseItem,
  type WorkflowStreamStore,
  type WorkflowStreamTerminalPayload
} from '@fastgpt/dal/redis/workflow/stream';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { ensureStreamRedisRuntimeConfigured } from '../../../common/db/dalRuntime';
import { getLogger, LogCategories } from '../../../common/logger';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);

/** 默认微批合帧窗口（25ms），将高频 Token Delta 合成为低 QPS 的单次 Lua 原子写。 */
export const WORKFLOW_STREAM_BATCH_INTERVAL_MS = 25;
/** 单批待刷字节上限（8KB），达到后不等定时器立即刷盘。 */
export const WORKFLOW_STREAM_BATCH_MAX_BYTES = 8 * 1024;
/** 自适应节流档位：累计字节达 256KB 后合帧间隔拉长至 100ms，达 1MB 后拉长至 200ms。 */
export const WORKFLOW_STREAM_THROTTLE_TIER1_BYTES = 256 * 1024;
export const WORKFLOW_STREAM_THROTTLE_TIER1_INTERVAL_MS = 100;
export const WORKFLOW_STREAM_THROTTLE_TIER2_BYTES = 1024 * 1024;
export const WORKFLOW_STREAM_THROTTLE_TIER2_INTERVAL_MS = 200;
/** 单条实时流累计写入字节硬上限（16MB），防止死循环/异常输出拖垮流式 Redis 内存。 */
export const WORKFLOW_STREAM_HARD_CAP_BYTES = 16 * 1024 * 1024;
/** 活跃流定期 EXPIRE 续期周期（30s）。 */
export const WORKFLOW_STREAM_KEEPALIVE_INTERVAL_MS = 30_000;

/** 必须立即刷盘的控制/状态事件集合，确保低延迟交互与状态感知。 */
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

/** 即使触发 16MB 单流字节硬上限也不得丢弃的关键交互/错误/收尾控制事件。 */
const CAP_EXEMPT_EVENTS = new Set<string>([
  SseResponseEventEnum.interactive,
  SseResponseEventEnum.error,
  'chatTitle',
  'done'
]);

const isAnswerStopData = (data: string): boolean =>
  data === '[DONE]' || data.includes('"finish_reason":"stop"');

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
  /** 可选：测试进程内 Loopback 回调，跳过 Redis 直接投递相同帧协议。 */
  onLocalFrame?: (frame: {
    seq: number;
    kind: 'started' | 'sse' | 'terminal';
    payload: unknown;
  }) => void;
};

/**
 * 生产级工作流流式通道写侧（Worker 独享写权）。
 *
 * - 25ms 微批合帧 + 8KB 即时刷盘；`interactive` / `flowNodeStatus` / `error` / `answerStop` / `[DONE]` 立即刷；
 * - 单次 Lua 原子执行 `XADD + 按需 EXPIRE + 轻门铃 PUBLISH`；
 * - 按单流累计字节自适应节流（25ms → 100ms → 200ms）并设硬字节上限；
 * - 严格收尾顺序：`fence()` 阻断孤儿节点 → 外部完成 DB 终态与租约释放 → `finish()` 写入终止帧并将 TTL 缩至 30s。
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
  private readonly onLocalFrame?: WorkflowStreamWriterOptions['onLocalFrame'];

  private seq = 0;
  private pendingItems: WorkflowStreamSseItem[] = [];
  private pendingBytes = 0;
  private cumulativeBytes = 0;
  private capWarningLogged = false;
  private truncated = false;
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
    this.onLocalFrame = onLocalFrame;
    if (!onLocalFrame && store === workflowStreamStore) {
      ensureStreamRedisRuntimeConfigured();
    }
  }

  /** 返回当前累计写入字节数（供监控与测试断言使用）。 */
  getCumulativeBytes(): number {
    return this.cumulativeBytes;
  }

  /** 按单流累计字节计算当前自适应微批间隔。 */
  getCurrentBatchIntervalMs(): number {
    if (this.cumulativeBytes >= this.throttleTier2Bytes) {
      return this.throttleTier2IntervalMs;
    }
    if (this.cumulativeBytes >= this.throttleTier1Bytes) {
      return this.throttleTier1IntervalMs;
    }
    return this.batchIntervalMs;
  }

  private clearFlushTimer() {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  private clearKeepAliveTimer() {
    if (this.keepAliveTimer !== undefined) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = undefined;
    }
  }

  private startKeepAlive() {
    if (this.onLocalFrame || this.keepAliveTimer !== undefined || this.closed) return;
    this.keepAliveTimer = setInterval(() => {
      if (this.closed) {
        this.clearKeepAliveTimer();
        return;
      }
      const now = Date.now();
      if (now - this.lastTtlTouchAt < this.keepAliveIntervalMs) return;
      this.lastTtlTouchAt = now;
      void this.store
        .expireStream({
          runId: this.runId,
          epoch: this.epoch,
          ttlSeconds: this.activeTtlSeconds
        })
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

  /**
   * 串行写入队列：流式 Redis 瞬时异常只记告警并降级，绝不向上抛错阻断 Worker 主库终态落盘与租约释放。
   */
  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(task).catch((error) => {
      // 任何流帧写入失败均标记截断，并重置 TTL 刷新时间戳确保后续首次成功写入补设 EXPIRE；仍不向上抛错阻断 DB 落盘。
      this.truncated = true;
      this.lastTtlTouchAt = 0;
      logger.warn('Workflow stream write failed', {
        runId: this.runId,
        epoch: this.epoch,
        error
      });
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

  private dispatchFrame({
    kind,
    payload,
    ttlSeconds
  }: {
    kind: 'started' | 'sse' | 'terminal';
    payload: unknown;
    ttlSeconds: number;
  }): Promise<void> {
    const seq = this.seq++;
    if (this.onLocalFrame) {
      return this.enqueueWrite(async () => {
        this.onLocalFrame?.({ seq, kind, payload });
      });
    }

    return this.enqueueWrite(async () => {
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

  /**
   * 写入开跑确认帧（`kind: 'started'`）并立即刷盘。
   * HTTP 入口收到该帧后即可确认任务已离队开跑，解除排队超时 503 定时器并初始化 SSE 响应头。
   */
  emitStarted(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.startKeepAlive();
    const ttlSeconds = this.shouldTouchActiveTtl() || this.activeTtlSeconds;
    return this.dispatchFrame({
      kind: 'started',
      payload: { startedAt: Date.now() },
      ttlSeconds
    });
  }

  private flushPendingBuffer(): Promise<void> {
    this.clearFlushTimer();
    if (this.pendingItems.length === 0) {
      return this.writeQueue;
    }
    const items = this.pendingItems;
    this.pendingItems = [];
    this.pendingBytes = 0;

    return this.dispatchFrame({
      kind: 'sse',
      payload: { items },
      ttlSeconds: this.shouldTouchActiveTtl()
    });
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
    this.pendingItems.push({
      ...(event !== undefined ? { event } : {}),
      data
    });
    this.pendingBytes += itemBytes;

    const intervalMs = this.getCurrentBatchIntervalMs();
    const mustFlushNow =
      immediate ||
      intervalMs <= 0 ||
      this.pendingBytes >= this.batchMaxBytes ||
      (event !== undefined && IMMEDIATE_FLUSH_EVENTS.has(event)) ||
      isAnswerStopData(data);

    if (mustFlushNow) {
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

  /** 写入普通工作流 SSE 事件（`fence()` 之后自动忽略孤儿节点迟到写入）。 */
  writeSse({
    event,
    data,
    immediate = false
  }: {
    event?: string;
    data: string;
    immediate?: boolean;
  }): void {
    if (this.fenced || this.closed) return;
    this.appendSseItem({ event, data, immediate, bypassCap: false });
  }

  /**
   * 写入运行编排级控制帧（如 Worker 侧首轮自动标题 `chatTitle` 与 `answerStop`），
   * 允许在 `fence()` 之后、`finish()` 之前有序写入且不受累计字节软上限丢弃。
   */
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

  /**
   * 封锁工作流节点侧写入并刷空当前待发缓冲（严禁晚到的孤儿节点污染终态流）。
   * 调用方应在 `fence()` 后提交 DB 终态与释放租约，再调用 `finish()` 落盘终止帧。
   */
  async fence(): Promise<void> {
    this.fenced = true;
    await this.flushPendingBuffer();
    await this.writeQueue;
  }

  /** 刷盘当前已缓冲事件，不关闭流（供测试与阶段性同步使用）。 */
  async flush(): Promise<void> {
    await this.flushPendingBuffer();
    await this.writeQueue;
  }

  /**
   * 写入终态终止帧并将流 TTL 缩短为 30 秒（读者永不 `DEL`，自然过期）。
   * 幂等可重复调用，确保任何异常路径都不会漏发终态通知。
   */
  finish(terminalPayload: WorkflowStreamTerminalPayload): Promise<void> {
    if (this.finishPromise) return this.finishPromise;

    this.fenced = true;
    this.closed = true;
    this.clearFlushTimer();
    this.clearKeepAliveTimer();

    this.finishPromise = (async () => {
      if (this.pendingItems.length > 0) {
        await this.flushPendingBuffer();
      }
      // 等待此前全部在途帧写完（或捕获失败置位 truncated）后再构造终态帧，确保写失败绝不漏标 truncated: true。
      await this.writeQueue;
      await this.dispatchFrame({
        kind: 'terminal',
        payload: {
          ...terminalPayload,
          ...(this.truncated ? { truncated: true } : {})
        },
        ttlSeconds: this.terminalTtlSeconds
      });
      await this.writeQueue;
    })();

    return this.finishPromise;
  }

  /** 仅释放定时器不写终止帧（用于 Worker 启动前 CAS 抢租失败直接退出）。 */
  dispose(): void {
    this.fenced = true;
    this.closed = true;
    this.clearFlushTimer();
    this.clearKeepAliveTimer();
  }
}
