import { getConfiguredRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { getConfiguredStreamRedisRuntime } from '@fastgpt/dal/redis/runtime/connection';
import {
  workflowInterruptControlStore,
  type TryBeginClosingResult,
  type WorkflowInterruptControlStore
} from '@fastgpt/dal/redis/workflow/interruptControl';
import type {
  PendingInterruptEntry,
  WorkflowInterruptAnswerItem
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { ensureStreamRedisRuntimeConfigured } from '../../../common/db/dalRuntime';
import { getLogger, LogCategories } from '../../../common/logger';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);

export const WORKFLOW_COMMAND_FALLBACK_POLL_MS = 1_000;

export type WorkflowHotInterruptController = {
  readonly enabled: boolean;
  /** 登记一个新挂起的活跃交互中断，供 API 侧原子校验与刷新页面读回。 */
  registerActiveInterrupt: (entry: PendingInterruptEntry) => Promise<boolean>;
  /** 非阻塞排空当前已到达的全部热答卷指令（仅由 WorkflowQueue 主循环串行调用）。 */
  drainPendingAnswers: () => Promise<WorkflowInterruptAnswerItem[]>;
  /** 纯门铃等待（绝不消费 cmds 队列），在有新热答卷门铃或控制器关闭时 resolve，供主循环 Promise.race 使用。 */
  waitForWakeSignal: () => Promise<void>;
  /** 原子尝试进入 CLOSING 围栏：若恰好有迟到热答卷则弹出返回 has_pending_cmds。 */
  tryBeginClosing: () => Promise<TryBeginClosingResult>;
  /** 停止本地订阅监听（在离开 WorkflowQueue 后即可调用，不删除 Redis 键）。 */
  stopListening: () => Promise<void>;
  /** 释放订阅并删除 Redis 临时控制键（须在 DB 落库并释放租约之后调用）。 */
  cleanup: () => Promise<void>;
};

type CommandSubscriberHandle = ReturnType<WorkflowInterruptControlStore['createCommandSubscriber']>;

export type WorkflowCommandMuxOptions = {
  store?: Pick<WorkflowInterruptControlStore, 'createCommandSubscriber'>;
  fallbackPollIntervalMs?: number;
};

/**
 * Worker 进程单例热指令多路复用器 `WorkflowCommandMux`：
 * 复用 1 条动态 Redis Pub/Sub 连接按本机活跃 `runId` 精确订阅 `wf:cmd:{runId}`，
 * 辅以 1000ms 低频兜底唤醒，杜绝并发多运行导致连接数膨胀或网络抖动丢门铃。
 */
export class WorkflowCommandMux {
  private readonly store: Pick<WorkflowInterruptControlStore, 'createCommandSubscriber'>;
  private readonly fallbackPollIntervalMs: number;
  private readonly listeners = new Map<string, Set<() => void>>();
  private subscriber: CommandSubscriberHandle | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;

  constructor({
    store = workflowInterruptControlStore,
    fallbackPollIntervalMs = WORKFLOW_COMMAND_FALLBACK_POLL_MS
  }: WorkflowCommandMuxOptions = {}) {
    this.store = store;
    this.fallbackPollIntervalMs = fallbackPollIntervalMs;
  }

  private ensureSubscriber(): CommandSubscriberHandle {
    if (this.subscriber) return this.subscriber;
    this.subscriber = this.store.createCommandSubscriber({
      onWake: (runId) => {
        this.notifyRun(runId);
      },
      onReconnect: () => {
        this.notifyAllRuns();
      },
      logger: {
        warn: (msg, meta) => logger.warn(msg, meta),
        error: (msg, meta) => logger.error(msg, meta)
      }
    });
    return this.subscriber;
  }

  private ensurePollTimer() {
    if (this.pollTimer || this.fallbackPollIntervalMs <= 0) return;
    this.pollTimer = setInterval(() => {
      this.notifyAllRuns();
    }, this.fallbackPollIntervalMs);
    this.pollTimer.unref?.();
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
      try {
        await this.ensureSubscriber().subscribeRun(runId);
      } catch (error) {
        callbacks.delete(onWake);
        if (callbacks.size === 0) {
          this.listeners.delete(runId);
          this.stopPollTimerIfIdle();
        }
        throw error;
      }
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
        await this.subscriber?.unsubscribeRun(runId).catch(() => undefined);
      }
    };
  }

  async close(): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.listeners.clear();
    const sub = this.subscriber;
    this.subscriber = undefined;
    await sub?.close().catch(() => undefined);
  }
}

const COMMAND_MUX_SYMBOL = Symbol.for('@fastgpt/service/workflow-command-mux');

export const getWorkflowCommandMux = (): WorkflowCommandMux => {
  const existing = Reflect.get(globalThis, COMMAND_MUX_SYMBOL) as WorkflowCommandMux | undefined;
  if (existing) return existing;
  const created = new WorkflowCommandMux();
  Reflect.set(globalThis, COMMAND_MUX_SYMBOL, created);
  return created;
};

const isStreamRedisReadyForHotChannel = (): boolean => {
  ensureStreamRedisRuntimeConfigured();
  return Boolean(getConfiguredStreamRedisRuntime() ?? getConfiguredRedisRuntime());
};

/**
 * 为单次工作流运行创建热中断控制器：
 * - Redis 不可用、本机无 Redis 测试模式或初始化失败时自动静默降级为 disabled，无缝回退 Commit 1 冷路径；
 * - 激活后通过 `WorkflowCommandMux` 共享连接监听唤醒，由 `tryBeginClosing` 原子围栏收口。
 */
export const createWorkflowHotInterruptController = async ({
  runId,
  enabled = true,
  store = workflowInterruptControlStore,
  mux = getWorkflowCommandMux()
}: {
  runId: string;
  enabled?: boolean;
  store?: Pick<
    WorkflowInterruptControlStore,
    'initRun' | 'registerActiveInterrupt' | 'drainPendingCmds' | 'tryBeginClosing' | 'cleanupRun'
  >;
  mux?: Pick<WorkflowCommandMux, 'subscribe'>;
}): Promise<WorkflowHotInterruptController | undefined> => {
  if (!enabled || !runId) return undefined;
  if (store === workflowInterruptControlStore && !isStreamRedisReadyForHotChannel()) {
    return undefined;
  }

  let active = false;
  let cleaned = false;
  let unsubscribe: (() => Promise<void>) | undefined;
  let pendingResolvers: Array<() => void> = [];
  let wakeQueued = false;

  const notifyWaiters = () => {
    wakeQueued = true;
    const resolvers = pendingResolvers;
    pendingResolvers = [];
    for (const resolve of resolvers) {
      resolve();
    }
  };

  try {
    await store.initRun({ runId });
    unsubscribe = await mux.subscribe(runId, notifyWaiters);
    active = true;
  } catch (error) {
    logger.warn(
      'Failed to initialize workflow hot interrupt controller; falling back to cold mode',
      {
        runId,
        error
      }
    );
    await unsubscribe?.().catch(() => undefined);
    await store.cleanupRun({ runId }).catch(() => undefined);
    return undefined;
  }

  const degrade = (operation: string, error: unknown) => {
    if (!active) return;
    active = false;
    logger.warn('Workflow hot interrupt channel degraded to cold mode', {
      runId,
      operation,
      error
    });
    notifyWaiters();
  };

  const waitForSignal = () =>
    new Promise<void>((resolve) => {
      if (!active || wakeQueued) {
        wakeQueued = false;
        resolve();
        return;
      }
      pendingResolvers.push(() => {
        wakeQueued = false;
        resolve();
      });
    });

  const controller: WorkflowHotInterruptController = {
    get enabled() {
      return active;
    },

    async registerActiveInterrupt(entry) {
      if (!active) return false;
      try {
        return await store.registerActiveInterrupt({ runId, entry });
      } catch (error) {
        degrade('registerActiveInterrupt', error);
        return false;
      }
    },

    async drainPendingAnswers() {
      if (!active) return [];
      try {
        return await store.drainPendingCmds({ runId });
      } catch (error) {
        degrade('drainPendingAnswers', error);
        return [];
      }
    },

    async waitForWakeSignal() {
      if (!active) return;
      await waitForSignal();
    },

    async tryBeginClosing() {
      if (!active) return { status: 'not_running' };
      try {
        const result = await store.tryBeginClosing({ runId });
        if (result.status !== 'has_pending_cmds') {
          active = false;
          notifyWaiters();
        }
        return result;
      } catch (error) {
        degrade('tryBeginClosing', error);
        return { status: 'not_running' };
      }
    },

    async stopListening() {
      active = false;
      notifyWaiters();
      const unsub = unsubscribe;
      unsubscribe = undefined;
      await unsub?.().catch(() => undefined);
    },

    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      await controller.stopListening();
      await store.cleanupRun({ runId }).catch(() => undefined);
    }
  };

  return controller;
};

/** 内存版热中断控制器（专供 Vitest 确定性验证并行热唤醒与 CLOSING 围栏竞态）。 */
export const createInMemoryHotInterruptController = (): {
  controller: WorkflowHotInterruptController;
  getState: () => 'RUNNING' | 'CLOSING' | 'CLEANED';
  listActive: () => PendingInterruptEntry[];
  submitAnswers: (
    answers: readonly WorkflowInterruptAnswerItem[]
  ) =>
    | { status: 'hot_accepted'; acceptedInterruptIds: string[] }
    | { status: 'closing' }
    | { status: 'not_running' }
    | { status: 'already_submitted'; interruptId: string }
    | { status: 'invalid_interrupt'; interruptId: string };
} => {
  let state: 'RUNNING' | 'CLOSING' | 'CLEANED' = 'RUNNING';
  const activeMap = new Map<string, PendingInterruptEntry>();
  const consumedSet = new Set<string>();
  const cmds: WorkflowInterruptAnswerItem[] = [];
  let waiters: Array<() => void> = [];

  let wakeQueued = false;

  const notify = () => {
    wakeQueued = true;
    const list = waiters;
    waiters = [];
    for (const fn of list) fn();
  };

  const controller: WorkflowHotInterruptController = {
    get enabled() {
      return state === 'RUNNING';
    },
    async registerActiveInterrupt(entry) {
      if (state !== 'RUNNING' || consumedSet.has(entry.interruptId)) return false;
      activeMap.set(entry.interruptId, entry);
      return true;
    },
    async drainPendingAnswers() {
      if (cmds.length === 0) return [];
      wakeQueued = false;
      return cmds.splice(0, cmds.length);
    },
    async waitForWakeSignal() {
      if (state !== 'RUNNING') return;
      if (wakeQueued || cmds.length > 0) {
        wakeQueued = false;
        return;
      }
      await new Promise<void>((resolve) => {
        waiters.push(() => {
          wakeQueued = false;
          resolve();
        });
      });
    },
    async tryBeginClosing() {
      if (cmds.length > 0) {
        return { status: 'has_pending_cmds', answers: cmds.splice(0, cmds.length) };
      }
      if (state !== 'RUNNING') return { status: 'not_running' };
      state = 'CLOSING';
      notify();
      return { status: 'closing' };
    },
    async stopListening() {
      if (state === 'RUNNING') {
        state = 'CLOSING';
      }
      notify();
    },
    async cleanup() {
      state = 'CLEANED';
      activeMap.clear();
      cmds.length = 0;
      notify();
    }
  };

  return {
    controller,
    getState: () => state,
    listActive: () => Array.from(activeMap.values()),
    submitAnswers(answers) {
      if (state === 'CLEANED') return { status: 'not_running' };
      if (state !== 'RUNNING') return { status: 'closing' };
      const seen = new Set<string>();
      for (const item of answers) {
        if (seen.has(item.interruptId)) {
          return { status: 'invalid_interrupt', interruptId: item.interruptId };
        }
        seen.add(item.interruptId);
        if (!activeMap.has(item.interruptId)) {
          if (consumedSet.has(item.interruptId)) {
            return { status: 'already_submitted', interruptId: item.interruptId };
          }
          return { status: 'invalid_interrupt', interruptId: item.interruptId };
        }
      }
      const accepted: string[] = [];
      for (const item of answers) {
        activeMap.delete(item.interruptId);
        consumedSet.add(item.interruptId);
        cmds.push(item);
        accepted.push(item.interruptId);
      }
      notify();
      return { status: 'hot_accepted', acceptedInterruptIds: accepted };
    }
  };
};
