import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import type {
  ActiveRunBootstrapMeta,
  ChatCheckpointRepository
} from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import {
  createRedisLogicalKey,
  streamRedisCacheAdapter,
  type RedisCacheAdapter,
  type RedisDynamicChannelSubscription,
  type RedisLogicalKey
} from '@fastgpt/dal/redis/adapter';
import { getConfiguredRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { getConfiguredStreamRedisRuntime } from '@fastgpt/dal/redis/runtime/connection';
import {
  markWorkflowRunNonReplayable,
  type WorkflowRunStateMutationStatus
} from '@fastgpt/dal/redis/workflow/runState';
import { delay } from '@fastgpt/global/common/system/utils';
import type {
  PendingInterruptEntry,
  WorkflowInterruptAnswerItem
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { ensureStreamRedisRuntimeConfigured } from '../../../common/db/dalRuntime';
import { getLogger, LogCategories } from '../../../common/logger';
import { WorkflowEpochSupersededError } from '../transport/epochAuthority';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);

const WORKFLOW_COMMAND_CHANNEL_PREFIX = 'wf:cmd';
const WORKFLOW_COMMAND_FALLBACK_POLL_MS = 1_000;
const WORKFLOW_COMMAND_WAKE_MESSAGE = 'wake';
const WORKFLOW_COMMAND_PROBE_MESSAGE = 'probe';
const WORKFLOW_COMMAND_PROBE_RETRY_DELAY_MS = 250;

const getWorkflowCommandChannel = (runId: string): RedisLogicalKey =>
  createRedisLogicalKey({
    namespace: WORKFLOW_COMMAND_CHANNEL_PREFIX,
    segments: [runId]
  });

const isStreamRedisReadyForDoorbell = (): boolean => {
  ensureStreamRedisRuntimeConfigured();
  return Boolean(getConfiguredStreamRedisRuntime() ?? getConfiguredRedisRuntime());
};

/**
 * 0-状态纯门铃唤醒：API 将热答卷持久化写入 DB `chat_checkpoints.activeRun.queuedAnswers` 后调用。
 * Redis 故障或未就绪时静默忽略，Worker 侧 1000ms 本地兜底定时器与收口栅栏保证 100% 消费不丢单。
 */
export const notifyWorkflowCommandWake = async (
  runId: string,
  redis: Pick<RedisCacheAdapter, 'publish'> = streamRedisCacheAdapter
): Promise<void> => {
  if (!runId) return;
  if (redis === streamRedisCacheAdapter && !isStreamRedisReadyForDoorbell()) {
    return;
  }
  await redis
    .publish({
      channel: getWorkflowCommandChannel(runId),
      message: WORKFLOW_COMMAND_WAKE_MESSAGE
    })
    .catch((error) => {
      logger.warn('Failed to publish workflow command wake doorbell; relying on DB fallback poll', {
        runId,
        error
      });
    });
};

/**
 * 0-状态 Pub/Sub 探活：向 `wf:cmd:{runId}` 发送无副作用 `'probe'` 读取存活订阅者数量。
 * 仅当流式 Redis 就绪且返回正数订阅者（首次未观察到正数时有界重试 1 次）时返回 `true`；
 * 连续 2 次无正数订阅者（0 订阅、流式 Redis 未就绪或发布异常）时 Fail-Closed 返回 `false`，
 * 由调用方复核租约与 DB `activeRun` 后拒收 409 或回落冷恢复，杜绝异常期间假 200 吞答卷。
 */
export const probeWorkflowCommandSubscribers = async ({
  runId,
  redis = streamRedisCacheAdapter,
  retryDelayMs = WORKFLOW_COMMAND_PROBE_RETRY_DELAY_MS
}: {
  runId: string;
  redis?: Pick<RedisCacheAdapter, 'publish'>;
  retryDelayMs?: number;
}): Promise<boolean> => {
  if (!runId) return false;
  const channel = getWorkflowCommandChannel(runId);
  const probeOnce = async (): Promise<number | undefined> => {
    if (redis === streamRedisCacheAdapter && !isStreamRedisReadyForDoorbell()) {
      return undefined;
    }
    try {
      const receivers = await redis.publish({ channel, message: WORKFLOW_COMMAND_PROBE_MESSAGE });
      return typeof receivers === 'number' && Number.isFinite(receivers) ? receivers : undefined;
    } catch (error) {
      logger.warn('Failed to probe workflow command subscribers; failing closed', {
        runId,
        error
      });
      return undefined;
    }
  };
  const hasSubscribers = (receivers: number | undefined): boolean =>
    typeof receivers === 'number' && receivers > 0;

  if (hasSubscribers(await probeOnce())) return true;
  if (retryDelayMs > 0) {
    await delay(retryDelayMs);
  }
  return hasSubscribers(await probeOnce());
};

type HotInterruptCloseResult =
  | { status: 'closing' }
  | { status: 'has_pending_cmds'; answers: WorkflowInterruptAnswerItem[] };

export type WorkflowHotInterruptController = {
  readonly enabled: boolean;
  /** 初始化时随 `initActiveRun` 预登记到 DB `activeRun.activeInterrupts` 的中断 ID 集合。 */
  readonly initialActiveIds: ReadonlySet<string>;
  /** 登记一个新挂起的活跃交互中断到 DB `activeRun.activeInterrupts`。 */
  registerActiveInterrupt: (entry: PendingInterruptEntry) => Promise<boolean>;
  /** 从 DB `activeRun.queuedAnswers` 只读拉取尚未确认的热答卷（配合 ackAppliedAnswers 去重）。 */
  drainPendingAnswers: () => Promise<WorkflowInterruptAnswerItem[]>;
  /** 确认给定 interruptId 已落入 Worker 内存，从 DB `activeRun.queuedAnswers` 精确移除。 */
  ackAppliedAnswers: (interruptIds: readonly string[]) => Promise<void>;
  /** 纯门铃等待（绝不消费 DB 队列），在收到 Redis 门铃或 1000ms 兜底定时器唤醒时 resolve。 */
  waitForWakeSignal: () => Promise<void>;
  /** 原子尝试封口 DB `activeRun`（无未消费答卷则移除 `activeRun` 或删空壳；有则原样返回）。 */
  tryBeginClosing: () => Promise<HotInterruptCloseResult>;
  /** 返回本轮运行是否已触达热交互态（写入过 DB `activeRun`），用于阻断跨 Epoch 自动重放。 */
  hasTouchedActiveRun: () => boolean;
  /** 停止本地订阅监听并唤醒等待者（不修改 DB `activeRun`）。 */
  stopListening: () => Promise<void>;
  /** 释放监听并在未正常封口（如取消/异常中止）时按 `runId` 精确清理 DB `activeRun`。 */
  cleanup: () => Promise<void>;
};

/**
 * Worker 进程单例 0-状态门铃多路复用器 `WorkflowCommandMux`：
 * 复用 1 条动态 Redis Pub/Sub 连接按本机活跃 `runId` 精确订阅 `wf:cmd:{runId}`，
 * 辅以 1000ms 本地兜底定时器；即使 Redis 不可用也保留本地定时器继续定时唤醒 DB 轮询。
 */
export class WorkflowCommandMux {
  private readonly redis?: Pick<RedisCacheAdapter, 'createDynamicChannelSubscriber'>;
  private readonly fallbackPollIntervalMs: number;
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly channelToRunId = new Map<RedisLogicalKey, string>();
  private readonly pendingSubscribes = new Set<string>();
  private subscription: RedisDynamicChannelSubscription | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;

  constructor({
    redis = streamRedisCacheAdapter,
    fallbackPollIntervalMs = WORKFLOW_COMMAND_FALLBACK_POLL_MS
  }: {
    redis?: Pick<RedisCacheAdapter, 'createDynamicChannelSubscriber'>;
    fallbackPollIntervalMs?: number;
  } = {}) {
    this.redis = redis;
    this.fallbackPollIntervalMs = fallbackPollIntervalMs;
  }

  private canUseRedisSubscriber(): boolean {
    if (!this.redis) return false;
    if (this.redis === streamRedisCacheAdapter) {
      return isStreamRedisReadyForDoorbell();
    }
    return true;
  }

  private ensureSubscription(): RedisDynamicChannelSubscription | undefined {
    if (this.subscription) return this.subscription;
    if (!this.canUseRedisSubscriber() || !this.redis) return undefined;
    this.subscription = this.redis.createDynamicChannelSubscriber({
      onMessage: ({ channel, message }) => {
        if (message === WORKFLOW_COMMAND_PROBE_MESSAGE) return;
        const runId = this.channelToRunId.get(channel);
        if (runId) {
          this.notifyRun(runId);
        }
      },
      onReconnect: () => {
        this.resubscribeMissingRuns();
        this.notifyAllRuns();
      },
      logger: {
        warn: (msg, meta) => logger.warn(msg, meta),
        error: (msg, meta) => logger.error(msg, meta)
      }
    });
    return this.subscription;
  }

  private ensurePollTimer() {
    if (this.pollTimer || this.fallbackPollIntervalMs <= 0) return;
    this.pollTimer = setInterval(() => {
      this.resubscribeMissingRuns();
      this.notifyAllRuns();
    }, this.fallbackPollIntervalMs);
    this.pollTimer.unref?.();
  }

  private async subscribeChannel(runId: string): Promise<void> {
    const channel = getWorkflowCommandChannel(runId);
    if (this.channelToRunId.has(channel) || this.pendingSubscribes.has(runId)) return;
    const sub = this.ensureSubscription();
    if (!sub) return;
    this.pendingSubscribes.add(runId);
    try {
      await sub.subscribe(channel);
      if (this.listeners.has(runId)) {
        this.channelToRunId.set(channel, runId);
      } else {
        await sub.unsubscribe(channel).catch(() => undefined);
      }
    } catch (error) {
      this.channelToRunId.delete(channel);
      logger.warn(
        'WorkflowCommandMux Redis subscribe failed; relying on local fallback poll timer',
        { runId, error }
      );
    } finally {
      this.pendingSubscribes.delete(runId);
    }
  }

  private resubscribeMissingRuns() {
    for (const runId of this.listeners.keys()) {
      void this.subscribeChannel(runId);
    }
  }

  private stopPollTimerIfIdle() {
    if (this.listeners.size > 0 || !this.pollTimer) return;
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private notifyRun(runId: string) {
    const callbacks = this.listeners.get(runId);
    if (!callbacks) return;
    for (const cb of callbacks) {
      try {
        cb();
      } catch (error) {
        logger.warn('WorkflowCommandMux listener threw error', { runId, error });
      }
    }
  }

  private notifyAllRuns() {
    for (const runId of this.listeners.keys()) {
      this.notifyRun(runId);
    }
  }

  async subscribe(runId: string, onWake: () => void): Promise<() => Promise<void>> {
    let callbacks = this.listeners.get(runId);
    const isFirst = !callbacks;
    if (!callbacks) {
      callbacks = new Set();
      this.listeners.set(runId, callbacks);
    }
    callbacks.add(onWake);
    this.ensurePollTimer();

    if (isFirst) {
      await this.subscribeChannel(runId);
    }

    let unsubscribed = false;
    return async () => {
      if (unsubscribed) return;
      unsubscribed = true;
      const current = this.listeners.get(runId);
      if (!current) return;
      current.delete(onWake);
      if (current.size === 0) {
        this.listeners.delete(runId);
        this.stopPollTimerIfIdle();
        const channel = getWorkflowCommandChannel(runId);
        this.channelToRunId.delete(channel);
        await this.subscription?.unsubscribe(channel).catch(() => undefined);
      }
    };
  }

  async close(): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.listeners.clear();
    this.channelToRunId.clear();
    this.pendingSubscribes.clear();
    const sub = this.subscription;
    this.subscription = undefined;
    await sub?.close().catch(() => undefined);
  }
}

const COMMAND_MUX_SYMBOL = Symbol.for('@fastgpt/service/workflow-command-mux');

type GlobalCommandMuxHolder = {
  mux?: WorkflowCommandMux;
  hookRegisteredRuntime?: object;
};

const getCommandMuxHolder = (): GlobalCommandMuxHolder => {
  const existing = Reflect.get(globalThis, COMMAND_MUX_SYMBOL) as
    | GlobalCommandMuxHolder
    | undefined;
  if (existing) return existing;
  const holder: GlobalCommandMuxHolder = {};
  Reflect.set(globalThis, COMMAND_MUX_SYMBOL, holder);
  return holder;
};

/** 获取进程唯一 `WorkflowCommandMux` 单例，并在 RedisRuntime 关闭前自动清理释放 subscriber 连接。 */
const getWorkflowCommandMux = (): WorkflowCommandMux => {
  ensureStreamRedisRuntimeConfigured();
  const holder = getCommandMuxHolder();
  holder.mux ??= new WorkflowCommandMux();

  const runtime = getConfiguredStreamRedisRuntime() ?? getConfiguredRedisRuntime();
  if (runtime && runtime.getState() === 'open' && holder.hookRegisteredRuntime !== runtime) {
    holder.hookRegisteredRuntime = runtime;
    const mux = holder.mux;
    runtime.registerBeforeCloseHook({
      name: 'workflow-command-mux',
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

type HotChannelCheckpointRepo = Partial<
  Pick<
    ChatCheckpointRepository,
    | 'findActiveRunByChat'
    | 'initActiveRun'
    | 'registerActiveRunInterrupt'
    | 'ackQueuedAnswers'
    | 'trySealActiveRun'
    | 'clearActiveRun'
  >
>;

/**
 * 为单次工作流运行创建基于 MongoDB `chat_checkpoints.activeRun` 单真相源的热中断控制器：
 * - 非交互全新运行零 DB 写入（仅在冷恢复携带兄弟待办或首次早推中断时懒初始化 `activeRun`）；
 * - 所有热答卷持久化在 DB `activeRun.queuedAnswers`，Redis 仅作 0-状态门铃加速唤醒；
 * - 静止收口通过 `trySealActiveRun` 单文档版本 CAS 与 API `enqueueActiveRunAnswers` 严格线性化。
 */
export const createWorkflowHotInterruptController = async ({
  teamId,
  sourceType,
  sourceId,
  chatId,
  aiChatItemDataId,
  appVersionId,
  runId,
  epoch = 1,
  ownsRunState = false,
  enabled = true,
  initialActiveEntries = [],
  initialConsumedIds = [],
  checkpointRepo: providedCheckpointRepo,
  mux: providedMux,
  markRunNonReplayable: providedMarkRunNonReplayable
}: ActiveRunBootstrapMeta & {
  epoch?: number;
  ownsRunState?: boolean;
  enabled?: boolean;
  initialActiveEntries?: readonly PendingInterruptEntry[];
  initialConsumedIds?: readonly string[];
  checkpointRepo?: HotChannelCheckpointRepo;
  mux?: Pick<WorkflowCommandMux, 'subscribe'>;
  markRunNonReplayable?: (runId: string, epoch?: number) => Promise<WorkflowRunStateMutationStatus>;
}): Promise<WorkflowHotInterruptController | undefined> => {
  if (!enabled || !runId || !chatId) return undefined;

  const rawCheckpointRepo = providedCheckpointRepo ?? injectRepo(ChatCheckpointRepoToken);
  if (
    !rawCheckpointRepo.findActiveRunByChat ||
    !rawCheckpointRepo.initActiveRun ||
    !rawCheckpointRepo.registerActiveRunInterrupt ||
    !rawCheckpointRepo.ackQueuedAnswers ||
    !rawCheckpointRepo.trySealActiveRun ||
    !rawCheckpointRepo.clearActiveRun
  ) {
    // 当前数据库方言尚未适配热中断收件箱时优雅降级为冷暂停模式。
    return undefined;
  }
  const checkpointRepo = {
    findActiveRunByChat: rawCheckpointRepo.findActiveRunByChat.bind(rawCheckpointRepo),
    initActiveRun: rawCheckpointRepo.initActiveRun.bind(rawCheckpointRepo),
    registerActiveRunInterrupt:
      rawCheckpointRepo.registerActiveRunInterrupt.bind(rawCheckpointRepo),
    ackQueuedAnswers: rawCheckpointRepo.ackQueuedAnswers.bind(rawCheckpointRepo),
    trySealActiveRun: rawCheckpointRepo.trySealActiveRun.bind(rawCheckpointRepo),
    clearActiveRun: rawCheckpointRepo.clearActiveRun.bind(rawCheckpointRepo)
  };
  const mux = providedMux ?? getWorkflowCommandMux();

  const scope = { sourceType, sourceId, chatId };
  const bootstrapMeta: ActiveRunBootstrapMeta = {
    teamId,
    sourceType,
    sourceId,
    chatId,
    aiChatItemDataId,
    ...(appVersionId ? { appVersionId } : {}),
    runId
  };
  const initialActiveIds = new Set<string>(initialActiveEntries.map((entry) => entry.interruptId));
  let activeRunInitialized = false;
  let hadDbWriteAttempt = false;
  let touchedActiveRun = false;
  let nonReplayableMarked = false;
  let sealed = false;
  let stopped = false;
  let unsubscribe: (() => Promise<void>) | undefined;
  let pendingResolvers: Array<() => void> = [];
  let wakeQueued = false;
  /** 已确认交付给 Worker 内存的 interruptId（用于 DB ack 瞬时失败时的幂等去重）。 */
  const ackedIds = new Set<string>();
  /** 进程内串行链：消除同 Worker 多并行分支同时早推触发 DB 单文档 CAS 互相竞争耗尽。 */
  let registerChain: Promise<void> = Promise.resolve();

  /**
   * 写入 MongoDB `activeRun` 前先单调标记当前 run 不可跨 Epoch 重放（即使写完即 SIGKILL 也不重放）：
   * - `ownsRunState === true`（或显式注入测试 hook）时严格带 `epoch` 写入并 Fail-Closed（非 `'ok'` 绝不写 DB `activeRun`）：
   *   仅 `'conflict'` 抛出 `WorkflowEpochSupersededError`；`'missing'` 抛出普通故障错误；Redis 瞬态异常原样重抛，
   *   使故障路径走 `workerRunner` 正常 `claimTerminal('error')` 结算，不静默挂死租约；
   * - `ownsRunState === false`（本地 fallback 无 `wf:run` 键）时跳过 Redis 标记，仅置 `touchedActiveRun = true`。
   */
  const markTouchedAndNonReplayable = async (): Promise<void> => {
    if (nonReplayableMarked) {
      touchedActiveRun = true;
      return;
    }
    if (providedMarkRunNonReplayable || ownsRunState) {
      const status = providedMarkRunNonReplayable
        ? await providedMarkRunNonReplayable(runId, epoch)
        : await markWorkflowRunNonReplayable(runId, epoch);
      if (status === 'conflict') {
        logger.warn(
          'Workflow run non-replayable mark rejected (epoch superseded or sealed); failing closed',
          { runId, epoch }
        );
        throw new WorkflowEpochSupersededError(runId, epoch);
      }
      if (status !== 'ok') {
        logger.warn('Workflow run state missing before hot interrupt write; failing run cleanly', {
          runId,
          epoch,
          status
        });
        throw new Error('Workflow run state missing before hot interrupt write');
      }
    }
    touchedActiveRun = true;
    nonReplayableMarked = true;
  };

  const notifyWaiters = () => {
    wakeQueued = true;
    const resolvers = pendingResolvers;
    pendingResolvers = [];
    for (const resolve of resolvers) {
      resolve();
    }
  };

  const filterUnappliedAnswers = async (
    items: readonly WorkflowInterruptAnswerItem[],
    { throwOnAckError = false } = {}
  ): Promise<WorkflowInterruptAnswerItem[]> => {
    const unapplied: WorkflowInterruptAnswerItem[] = [];
    const staleAckedIds: string[] = [];
    for (const item of items) {
      if (ackedIds.has(item.interruptId)) {
        staleAckedIds.push(item.interruptId);
      } else {
        unapplied.push(item);
      }
    }
    if (staleAckedIds.length > 0) {
      const ackPromise = checkpointRepo.ackQueuedAnswers({
        ...scope,
        runId,
        interruptIds: staleAckedIds
      });
      if (throwOnAckError) {
        await ackPromise;
      } else {
        await ackPromise.catch(() => undefined);
      }
    }
    return unapplied;
  };

  unsubscribe = await mux.subscribe(runId, notifyWaiters);

  if (initialActiveEntries.length > 0) {
    let initAttempted = false;
    try {
      await markTouchedAndNonReplayable();
      initAttempted = true;
      hadDbWriteAttempt = true;
      await checkpointRepo.initActiveRun({
        ...bootstrapMeta,
        initialActiveEntries,
        initialConsumedIds
      });
      activeRunInitialized = true;
    } catch (error) {
      const unsub = unsubscribe;
      unsubscribe = undefined;
      await unsub?.().catch(() => undefined);
      // 仅当真正发起过 initActiveRun 写库尝试后才尽力清理同 runId activeRun；
      // 若在 markTouchedAndNonReplayable 即 Fail-Closed 失权，绝不触碰 DB activeRun（防误删新 Epoch）。
      if (initAttempted) {
        await checkpointRepo.clearActiveRun({ ...scope, runId }).catch(() => undefined);
      }
      throw error;
    }
  }

  const controller: WorkflowHotInterruptController = {
    get enabled() {
      return !stopped && !sealed;
    },

    initialActiveIds,

    async registerActiveInterrupt(entry) {
      if (stopped || sealed) return false;
      const runTask = async (): Promise<boolean> => {
        if (stopped || sealed) return false;
        await markTouchedAndNonReplayable();
        hadDbWriteAttempt = true;
        try {
          const registered = await checkpointRepo.registerActiveRunInterrupt({
            ...bootstrapMeta,
            entry,
            allowBootstrap: !activeRunInitialized
          });
          if (registered) {
            activeRunInitialized = true;
          }
          return registered;
        } catch (error) {
          logger.warn('Failed to register active hot interrupt in DB; keeping cold fallback', {
            runId,
            interruptId: entry.interruptId,
            error
          });
          return false;
        }
      };
      const resultPromise = registerChain.then(runTask, runTask);
      registerChain = resultPromise.then(
        () => undefined,
        () => undefined
      );
      return resultPromise;
    },

    async drainPendingAnswers() {
      if (stopped || sealed || !hadDbWriteAttempt) return [];
      try {
        const activeRun = await checkpointRepo.findActiveRunByChat(scope);
        if (!activeRun || activeRun.runId !== runId) {
          return [];
        }
        const queued: WorkflowInterruptAnswerItem[] = activeRun.queuedAnswers.map(
          ({ interruptId, payload }) => ({
            interruptId,
            ...(payload !== undefined ? { payload } : {})
          })
        );
        return await filterUnappliedAnswers(queued);
      } catch (error) {
        logger.warn('Failed to drain hot interrupt answers from DB; will retry at next wake/seal', {
          runId,
          error
        });
        return [];
      }
    },

    async ackAppliedAnswers(interruptIds) {
      const idsToAck = Array.from(new Set(interruptIds.filter((id) => id.length > 0)));
      if (idsToAck.length === 0) return;
      for (const id of idsToAck) {
        ackedIds.add(id);
      }
      await checkpointRepo
        .ackQueuedAnswers({ ...scope, runId, interruptIds: idsToAck })
        .catch(() => undefined);
    },

    async waitForWakeSignal() {
      if (stopped || sealed) return;
      await new Promise<void>((resolve) => {
        if (stopped || sealed || wakeQueued) {
          wakeQueued = false;
          resolve();
          return;
        }
        pendingResolvers.push(() => {
          wakeQueued = false;
          resolve();
        });
      });
    },

    async tryBeginClosing(): Promise<HotInterruptCloseResult> {
      await registerChain;
      if (sealed || !hadDbWriteAttempt) {
        sealed = true;
        notifyWaiters();
        return { status: 'closing' };
      }

      const result = await checkpointRepo.trySealActiveRun({ ...scope, runId });
      if (result.status === 'has_pending_answers') {
        const unapplied = await filterUnappliedAnswers(result.answers, { throwOnAckError: true });
        return {
          status: 'has_pending_cmds',
          answers: unapplied
        };
      }

      sealed = true;
      notifyWaiters();
      return { status: 'closing' };
    },

    hasTouchedActiveRun() {
      return touchedActiveRun;
    },

    async stopListening() {
      stopped = true;
      notifyWaiters();
      const unsub = unsubscribe;
      unsubscribe = undefined;
      await unsub?.().catch(() => undefined);
    },

    async cleanup() {
      await controller.stopListening();
      await registerChain;
      if (!sealed && hadDbWriteAttempt) {
        try {
          await checkpointRepo.clearActiveRun({ ...scope, runId });
          sealed = true;
        } catch (error) {
          logger.warn('Failed to clear activeRun during hot interrupt cleanup', {
            runId,
            error
          });
        }
      }
    }
  };

  return controller;
};
