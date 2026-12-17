import { AsyncLocalStorage } from 'node:async_hooks';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type { ChatItemProjectedDTO } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import {
  assertWorkflowRunInputSizeWithinLimit,
  type WorkflowRunInputPayload,
  type WorkflowRunResultPayload
} from '@fastgpt/dal/redis/workflow/runPayload';
import type {
  ParsedWorkflowStreamEntry,
  WorkflowStreamSseItem,
  WorkflowStreamTerminalPayload
} from '@fastgpt/dal/redis/workflow/stream';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  type ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import type { HistoricalAIChatItemType, UserChatItemType } from '@fastgpt/global/core/chat/type';
import { StreamResumeUnavailableReasonEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { isProcessDraining } from '../../../common/db/dalRuntime';
import { getLogger, LogCategories } from '../../../common/logger';
import { getChatGenerationLeaseState } from '../../chat/generationLease';
import { setStreamResumeUnavailableState } from '../../chat/resume';
import { failChatRound } from '../../chat/saveChat';
import { setAgentRuntimeStop } from '../../chat/stop';
import {
  rollbackUnstartedQueryInteractiveRound,
  type PreChatRoundResult
} from '../../chat/utils/prepare';
import type { WorkflowStreamResponseContext } from '../dispatch/context/streamResponse';
import { createClientAbortTracker } from '../dispatch/utils/clientAbort';
import { WORKFLOW_STREAM_OBSERVER_IDLE_TIMEOUT_MS } from '../stream/mux';
import {
  isWorkflowServiceUnavailableError,
  WORKFLOW_INTERRUPTED_I18N_MESSAGE,
  WorkflowServiceUnavailableError
} from './errors';
import {
  getLocalFallbackWorkflowRunTransport,
  getWorkflowRunTransport,
  type WorkflowRunTransport
} from './index';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);

/** 排队等待超时默认 SLO（15s）：超时且任务尚未被 Worker 认领时移出队列并返回 HTTP 503。 */
export const WORKFLOW_QUEUE_WAIT_TIMEOUT_MS = 15_000;

/**
 * 在 `preChatRound` 抢租与写库占位前做快速载荷体积预检，避免超大请求先消费断点或写入空占位再于入队时被拒。
 */
export const assertWorkflowInputWithinTransportLimit = (
  parts: Record<string, unknown>,
  operation: string
): void => {
  assertWorkflowRunInputSizeWithinLimit({
    serialized: JSON.stringify(parts),
    operation
  });
};

/**
 * 构造跨进程传输用 `userContent`：工作流工具（`isPlugin`）的文本表单载荷已完整携带在
 * `pluginInputVariables` 中，此处剥离序列化大文本仅保留已校验附件项，由 Worker 侧无损还原，
 * 避免大文本工具请求在预检与 `wf:input` 中重复计入两次而超过 12 MiB 上限。
 */
export const toTransportUserContent = (
  userContent: UserChatItemType & { dataId?: string },
  isPlugin: boolean
): UserChatItemType & { dataId?: string } =>
  isPlugin
    ? {
        ...userContent,
        value: userContent.value.filter((item) => !item.text)
      }
    : userContent;

/**
 * 统一构造 HTTP 入口移交/取消生成租约的 CAS 回调（被 `completionsTransport`、`chatTest`、`skill/debugChat` 共用）。
 */
export const createTransportLeaseCallbacks = ({
  preparedRound,
  leaseValue,
  setLeaseHandedOff
}: {
  preparedRound: Pick<
    PreChatRoundResult,
    'handoffGenerationLease' | 'releaseGenerationLeaseIfOwned' | 'releaseGenerationLease'
  >;
  leaseValue?: string;
  setLeaseHandedOff: (handedOff: boolean) => void;
}) => ({
  handoffLease: () => {
    if (leaseValue && preparedRound.handoffGenerationLease) {
      setLeaseHandedOff(true);
      preparedRound.handoffGenerationLease();
    }
  },
  releaseLeaseIfCancelled: async () => {
    const released = preparedRound.releaseGenerationLeaseIfOwned
      ? await preparedRound.releaseGenerationLeaseIfOwned()
      : leaseValue
        ? false
        : (await preparedRound.releaseGenerationLease?.(), true);
    if (released) {
      setLeaseHandedOff(false);
    }
    return released;
  },
  /**
   * 本机内存降级直跑下客户端提前断连/流写异常时保留当前 API Pod 租约（不停止本地续租、保持同一 token），
   * 仅标记 `leaseHandedOff = true` 阻止外层 HTTP catch/finally 提前释租或误回滚，返回释租函数待本机执行器退出后调用。
   */
  retainLeaseForDetachedLocalRun: () => {
    if (!leaseValue || !preparedRound.releaseGenerationLease) return undefined;
    setLeaseHandedOff(true);
    return () => preparedRound.releaseGenerationLease?.();
  },
  /** 本机内存降级直跑正常收到终态帧后，在向客户端写出 `[DONE]` / JSON 响应前主动幂等释放当前 API Pod 租约。 */
  releaseLocalFallbackLease: async () => {
    await preparedRound.releaseGenerationLease?.();
  }
});

/**
 * 统一收口尚未进入 Worker 执行阶段的预创建轮次（入队失败 / 503 排队超时 / `v1` 开跑前断连）：
 * - 对 `query` 交互续跑优先原子回滚未开跑占位并恢复断点与 `'pending'` 卡片，保证用户重试原 `interruptId` 成功；
 * - 其余普通预创建轮次或回滚条件不满足时回退调用 `failChatRound`。
 */
export const settleUnstartedPreparedRound = async ({
  sourceType,
  sourceId,
  chatId,
  responseChatItemId,
  preparedRound,
  error
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  responseChatItemId: string;
  preparedRound?: PreChatRoundResult;
  error: unknown;
}): Promise<void> => {
  if (!preparedRound?.shouldPersistChatRound || !preparedRound.shouldFinalizePreparedRound) {
    return;
  }

  if (preparedRound.activeCheckpoint && preparedRound.answeringInterrupt) {
    try {
      await rollbackUnstartedQueryInteractiveRound({
        sourceType,
        sourceId,
        chatId,
        responseChatItemId,
        activeCheckpoint: preparedRound.activeCheckpoint,
        answeringInterrupt: preparedRound.answeringInterrupt
      });
      // 若守卫返回 false 说明占位已非本轮未开跑尾部（如已被 Worker 写入或已有新轮次），严禁再盲目 failChatRound。
      return;
    } catch (rollbackError) {
      logger.warn(
        'Failed to rollback unstarted query interactive round; falling back to failChatRound',
        {
          sourceType,
          sourceId,
          chatId,
          responseChatItemId,
          error: rollbackError
        }
      );
    }
  }

  await failChatRound({
    sourceType,
    sourceId,
    chatId,
    responseChatItemId,
    error
  });
};

/**
 * 流式 HTTP 原连接观察者超时（护栏 ③）统一收尾：
 * 未收到终止帧即缺乏流完整性证明——即使 DB 已落库答案，原 SSE 连接也绝不可伪发 `[DONE]`，
 * 须明确输出流截断错误引导客户端刷新/恢复完整持久化结果，杜绝尾帧丢失静默成功。
 */
export const writeZombieTimeoutStreamError = ({
  ctx,
  recovery
}: {
  ctx?: Pick<WorkflowStreamResponseContext, 'writeStreamError'>;
  recovery: Awaited<ReturnType<typeof resolveZombieTimeoutRound>>;
}): void => {
  if (recovery.status === 'committed') {
    if (recovery.aiItem.errorMsg) {
      ctx?.writeStreamError(new Error(recovery.aiItem.errorMsg));
      return;
    }
    ctx?.writeStreamError(
      new WorkflowServiceUnavailableError({
        reason: 'stream_truncated',
        message:
          'Workflow stream ended before completion frame; please refresh to load the saved result.'
      })
    );
    return;
  }
  ctx?.writeStreamError(new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE));
};

/** 传输编排所需的最小 HTTP 请求事件接口（`NodeHttpRequest` / `NextApiRequest` 天然满足）。 */
export type WorkflowTransportHttpRequest = {
  aborted?: boolean;
  socket?: {
    on?: (event: string, listener: (...args: any[]) => void) => unknown;
    off?: (event: string, listener: (...args: any[]) => void) => unknown;
  } | null;
  on?: (event: string, listener: (...args: any[]) => void) => unknown;
  off?: (event: string, listener: (...args: any[]) => void) => unknown;
};

/** 传输编排所需的最小 HTTP 响应背压与连接关闭接口（`NodeHttpResponse` / `NextApiResponse` 天然满足）。 */
export type WorkflowTransportHttpResponse = {
  closed?: boolean;
  destroyed?: boolean;
  errored?: Error | null;
  writableEnded?: boolean;
  writableFinished?: boolean;
  writableNeedDrain?: boolean;
  on?: (event: string, listener: (...args: any[]) => void) => unknown;
  once?: (event: string, listener: (...args: any[]) => void) => unknown;
  off?: (event: string, listener: (...args: any[]) => void) => unknown;
};

export type WorkflowClientAbortTracker = ReturnType<typeof createClientAbortTracker>;

export type RunWorkflowViaTransportParams = {
  input: WorkflowRunInputPayload;
  transport?: WorkflowRunTransport;
  stream: boolean;
  req: WorkflowTransportHttpRequest;
  res: WorkflowTransportHttpResponse;
  canReadModerationRecords: boolean;
  queueTimeoutMs?: number;
  observerIdleTimeoutMs?: number;
  /** `/v1/chat/completions` 开启：客户端主动断连且非服务端停机时取消排队任务或写入 stop 信号（护栏 ④）。 */
  isV1AbortOnDisconnect?: boolean;
  /** 可选由入口层同步创建的统一断连追踪器（复用 `createClientAbortTracker` 捕获前置异步期断连并屏蔽服务端错误）。 */
  clientAbortTracker?: WorkflowClientAbortTracker;
  /** `v1` 断连写入 stop 信号的目标（无持久化 v1 使用 `NO_RECORD_HISTORIES:{runId}` 防互杀）。 */
  stopSignalTarget?: {
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    chatId: string;
  };
  /** 持久化会话租约定位信息，供观察者防假死护栏 ③ 核对本轮 `runId` / `roundToken` 租约是否仍存活。 */
  leaseTarget?: {
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    chatId: string;
    /** 本轮生成租约 token，供非流式（租约不暴露 runId）请求精确核对本轮存活态。 */
    roundToken?: string;
  };
  /** 入队成功后调用：停止 HTTP 侧续租定时器，将租约续租与释放权正式移交 Worker。 */
  handoffLease?: () => void;
  /**
   * 确认任务未开跑且本端仍持有生成租约时，在释租之前执行的 DB 回滚/收口回调（如 `settleUnstartedPreparedRound`）。
   * 严格先完成 DB 事务再释放生成租约，彻底防止释租后新轮次并发抢跑与旧轮次迟到回滚交错。
   */
  onCancelUnstartedRound?: (error: unknown) => Promise<void> | void;
  /**
   * 入队后但在 Worker 开跑前触发取消（护栏 ① 排队超时或护栏 ④ v1 提前断连）时 CAS 释放本端初始租约。
   * 返回 `true` 表示确实释放了己方初始租约（Worker 未曾接管）；返回 `false` 时外层不得回退 `leaseHandedOff`。
   */
  releaseLeaseIfCancelled?: () => Promise<boolean | void>;
  /** 本机内存降级直跑下客户端断连/异常早退时保留本机续租并延后释租直至本机执行器完全退出。 */
  retainLeaseForDetachedLocalRun?: () => (() => Promise<void> | void) | undefined;
  /** 本机内存降级直跑正常收到终态帧后、写出响应终态前主动释放本机租约，防止客户端立即续聊撞 409。 */
  releaseLocalFallbackLease?: () => Promise<void>;
  /** 收到开跑确认帧（`kind: 'started'`）时触发，用于此时才初始化 SSE 响应头（确保 503 可正常返回）。 */
  onStarted?: () => Promise<void> | void;
  /** 收到流式 SSE 事件项时写入响应；返回 `false` 表示 socket 背压，仅暂停当前订阅者直至 `drain`。 */
  writeSseItem?: (item: WorkflowStreamSseItem) => boolean | void;
  /** 收到终态帧后的收尾回调（如补发 `flowResponses`、`[DONE]` 或回读 `wf:result` 输出 JSON）。 */
  onTerminal?: (params: {
    terminal: WorkflowStreamTerminalPayload;
    result?: WorkflowRunResultPayload;
    resultFetchError?: unknown;
  }) => Promise<void> | void;
  /** 观察者超时且确认失租、完成最终补拉后仍无终止帧时的兜底处理（护栏 ③）。 */
  onZombieTimeout?: () => Promise<void> | void;
};

export type RunWorkflowViaTransportOutcome =
  | {
      kind: 'terminal';
      terminal: WorkflowStreamTerminalPayload;
      result?: WorkflowRunResultPayload;
      resultFetchError?: unknown;
    }
  | { kind: 'zombie' }
  | { kind: 'disconnected'; cancelledBeforeStart: boolean };

/**
 * 统一 HTTP 入口到 `WorkflowRunTransport` 的调度与流消费编排器，集中落地 4 条线上护栏：
 *
 * 1. 排队超时（15s）：原子 `removePendingJob()` 仅移除等待态任务；成功移除则清理 `wf:input`、CAS 释租并抛 503；
 *    若已被 Worker 认领或已完结则无缝继续消费流；
 * 2. 流式 Redis 内存水位：命中红线时不抛 503，自动降级为当前 API Pod 本机直跑（不写 `wf:input`/`wf:result`/`wf:stream`，
 *    不入队 BullMQ，持久化流式会话静默写入绑定同 token 的 `memoryPressure` 不可续流标记并保留本机租约续期至落盘完成）；
 * 3. 观察者防假死（65s）：持久化请求以 `fallbackOnError: false` 查租约（瞬态错下轮重试），无持久化请求经
 *    `transport.isRunAlive` 查队列 Job 存活态，确认失活后经 Mux 无竞态最终补拉仍无终止帧再触发回查/报错；
 * 4. `v1` 主动断连（且 `!isProcessDraining()`）：未开跑原子 `removePendingJob()` + CAS 释租；已开跑写隔离 stop 信号（本机降级走内存 AbortSignal）。
 */
export const runWorkflowViaTransport = async ({
  input,
  transport = getWorkflowRunTransport(),
  stream,
  req,
  res,
  canReadModerationRecords,
  queueTimeoutMs = WORKFLOW_QUEUE_WAIT_TIMEOUT_MS,
  observerIdleTimeoutMs = WORKFLOW_STREAM_OBSERVER_IDLE_TIMEOUT_MS,
  isV1AbortOnDisconnect = false,
  clientAbortTracker,
  stopSignalTarget,
  leaseTarget,
  handoffLease,
  onCancelUnstartedRound,
  releaseLeaseIfCancelled,
  retainLeaseForDetachedLocalRun,
  releaseLocalFallbackLease,
  onStarted,
  writeSseItem,
  onTerminal,
  onZombieTimeout
}: RunWorkflowViaTransportParams): Promise<RunWorkflowViaTransportOutcome> => {
  const { runId, epoch } = input;
  // 捕获 HTTP 请求侧 AsyncLocalStorage 快照（含 withRequestProfile / i18n / tracing）：
  // 生产进程单例 WorkflowStreamMux 的 Redis 事件循环与 Loopback 隔离执行器均脱离请求 ALS，
  // 必须在回调入口切回请求上下文，避免 markProfileError / 翻译 / 链路上下文丢失。
  const runInRequestContext = AsyncLocalStorage.snapshot();
  const deferred = Promise.withResolvers<RunWorkflowViaTransportOutcome>();
  // 预先挂载空 catch 防止在 `subscribeStream` 挂起期间 `queueTimer` 提前 reject 触发 UnhandledPromiseRejection。
  deferred.promise.catch(() => undefined);

  let effectiveTransport: WorkflowRunTransport = transport;
  let isMemoryPressureFallback = false;
  let localLeaseRetained = false;
  let settled = false;
  let hasStarted = false;
  let hasReceivedTerminal = false;
  let enqueueInFlight = false;
  let disconnectedDuringEnqueue = false;
  let startedPromise: Promise<void> | undefined;
  let queueTimer: ReturnType<typeof setTimeout> | undefined;
  let activeDrainListener: (() => void) | undefined;
  let drainWaiter: (() => void) | undefined;
  let pendingResume = false;
  let subscription: Awaited<ReturnType<WorkflowRunTransport['subscribeStream']>> | undefined;
  let frameChain: Promise<void> = Promise.resolve();

  // 统一复用 `createClientAbortTracker`（当入口未传入且 req/res 支持事件监听时内部兜底创建），
  // 自动处理 `req.aborted` 快照与服务端 socket/response error 屏蔽，避免与既有 clientAbort 契约分叉。
  const ownsAbortTracker =
    !clientAbortTracker && typeof req.on === 'function' && typeof res.on === 'function';
  const abortTracker: WorkflowClientAbortTracker | undefined =
    clientAbortTracker ??
    (ownsAbortTracker
      ? createClientAbortTracker({
          req: req as Parameters<typeof createClientAbortTracker>[0]['req'],
          res: res as Parameters<typeof createClientAbortTracker>[0]['res']
        })
      : undefined);

  const clearQueueTimer = () => {
    if (queueTimer !== undefined) {
      clearTimeout(queueTimer);
      queueTimer = undefined;
    }
  };

  const waitForDrain = (): Promise<void> => {
    if (
      settled ||
      res.closed ||
      res.writableEnded ||
      res.destroyed ||
      typeof res.once !== 'function'
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const onDrain = () => {
        if (activeDrainListener === onDrain) {
          activeDrainListener = undefined;
        }
        if (drainWaiter === resolve) {
          drainWaiter = undefined;
        }
        resolve();
      };
      activeDrainListener = onDrain;
      drainWaiter = resolve;
      res.once?.('drain', onDrain);
    });
  };

  const resumeSubscription = () => {
    if (settled) return;
    if (subscription) {
      subscription.resume();
    } else {
      pendingResume = true;
    }
  };

  const detachListeners = () => {
    clearQueueTimer();
    if (activeDrainListener && typeof res.off === 'function') {
      res.off('drain', activeDrainListener);
      activeDrainListener = undefined;
    }
    if (drainWaiter) {
      const resolve = drainWaiter;
      drainWaiter = undefined;
      resolve();
    }
    if (abortTracker) {
      abortTracker.stopSignal.removeEventListener('abort', handleClientDisconnect);
      if (ownsAbortTracker) {
        abortTracker.cleanup();
      }
    } else {
      if (typeof req.off === 'function') {
        req.off('aborted', handleClientDisconnect);
      }
      if (typeof res.off === 'function') {
        res.off('close', handleClientDisconnect);
      }
    }
  };

  const finishWith = async (action: () => void): Promise<void> => {
    if (settled) return;
    settled = true;
    detachListeners();
    await subscription?.unsubscribe().catch((error) => {
      logger.warn('Failed to unsubscribe workflow stream subscription', {
        runId,
        epoch,
        error
      });
    });
    action();
  };

  const ensureStartedInitialized = () => {
    if (!hasStarted) {
      hasStarted = true;
      clearQueueTimer();
    }
    startedPromise ??= Promise.resolve().then(() => onStarted?.());
    return startedPromise;
  };

  let cancelSettlementPromise: Promise<boolean> | undefined;
  /**
   * 持租围栏内的统一未开跑取消收口：
   * 先确认当前 Redis 生成租约仍归本 HTTP 轮次（token 匹配）→ 执行 DB 回滚/收口 → 最后才 CAS 释租，
   * 保证 B 轮在回滚提交前无法拿到租约，且 A 轮一旦失租绝不触碰 DB。
   */
  const cancelUnstartedWithLeaseFence = (reasonError: unknown): Promise<boolean> => {
    cancelSettlementPromise ??= (async () => {
      let stillOwnsLease = true;
      if (leaseTarget?.roundToken) {
        try {
          const state = await getChatGenerationLeaseState({
            sourceType: leaseTarget.sourceType,
            sourceId: leaseTarget.sourceId,
            chatId: leaseTarget.chatId,
            fallbackOnError: false
          });
          stillOwnsLease =
            state.status === ChatGenerateStatusEnum.generating &&
            state.token === leaseTarget.roundToken;
        } catch (error) {
          logger.warn('Failed to verify HTTP lease ownership before unstarted round rollback', {
            runId,
            epoch,
            error
          });
          stillOwnsLease = false;
        }
      }

      if (!stillOwnsLease) {
        // 核验发现租约已不归属本轮或无法核验：停止 HTTP 本地续租，绝不回滚 DB 或释租。
        handoffLease?.();
        return false;
      }

      try {
        await onCancelUnstartedRound?.(reasonError);
      } catch (rollbackError) {
        logger.warn('Failed to settle unstarted round inside lease fence', {
          runId,
          epoch,
          error: rollbackError
        });
      } finally {
        await releaseLeaseIfCancelled?.().catch(() => undefined);
      }
      return true;
    })();
    return cancelSettlementPromise;
  };

  const retainLocalFallbackLeaseUntilSettled = () => {
    if (!isMemoryPressureFallback || localLeaseRetained || !effectiveTransport.onRunSettled) {
      return;
    }
    const releaseDetachedLease = retainLeaseForDetachedLocalRun?.();
    if (!releaseDetachedLease) return;
    localLeaseRetained = true;
    effectiveTransport.onRunSettled({ runId, epoch }, releaseDetachedLease);
  };

  const cancelOrStopEnqueuedV1Run = async (): Promise<boolean> => {
    let cancelledBeforeStart = false;
    if (!hasStarted) {
      try {
        cancelledBeforeStart = await effectiveTransport.removePendingJob({ runId, epoch });
      } catch (error) {
        logger.warn('Failed to remove pending v1 job on client disconnect', {
          runId,
          epoch,
          error
        });
      }
      if (cancelledBeforeStart) {
        await effectiveTransport.deleteInput(runId).catch(() => undefined);
        await cancelUnstartedWithLeaseFence(new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE));
      }
    }

    if (!cancelledBeforeStart) {
      if (isMemoryPressureFallback && effectiveTransport.abortRun) {
        // 本机降级直跑直接通过内存 AbortController 毫秒级中止，不向高压 Redis 写 stop 标记。
        effectiveTransport.abortRun({ runId, epoch });
      } else if (stopSignalTarget) {
        await setAgentRuntimeStop(stopSignalTarget).catch((error) => {
          logger.warn('Failed to set stop signal on v1 client disconnect', {
            runId,
            epoch,
            error
          });
        });
      }
    }

    return cancelledBeforeStart;
  };

  const handleClientDisconnect = () => {
    if (settled || res.writableEnded) return;

    // `transport.enqueue` 飞行期（如正在写 `wf:input` 尚未落进 BullMQ）暂存断连事件，
    // 待 `enqueue` 落定后立刻执行原子移除或移交，避免抢在入队前调 `removePendingJob` 误返 false。
    if (enqueueInFlight) {
      disconnectedDuringEnqueue = true;
      return;
    }

    // 非 v1 入口（v2 / chatTest / skillDebug）：客户端断连仅退订本地 Mux，Worker（或本机降级执行器）继续跑完供 /resume 续传或回读。
    if (!isV1AbortOnDisconnect) {
      retainLocalFallbackLeaseUntilSettled();
      void finishWith(() =>
        deferred.resolve({ kind: 'disconnected', cancelledBeforeStart: false })
      );
      return;
    }

    // 服务端停机排空期间导致的连接断开绝不误杀在途任务，让执行器正常完成落库。
    if (isProcessDraining()) {
      retainLocalFallbackLeaseUntilSettled();
      void finishWith(() =>
        deferred.resolve({ kind: 'disconnected', cancelledBeforeStart: false })
      );
      return;
    }

    // 护栏 ④：v1 客户端主动断连
    void (async () => {
      const cancelledBeforeStart = await cancelOrStopEnqueuedV1Run();
      if (!cancelledBeforeStart) {
        retainLocalFallbackLeaseUntilSettled();
      }
      await finishWith(() => deferred.resolve({ kind: 'disconnected', cancelledBeforeStart }));
    })();
  };

  // 入队前检查：若入口层 tracker 已捕获到客户端在 auth/preChatRound 期间主动断连，v1 在持租围栏内回滚并释租退场不入队。
  if (isV1AbortOnDisconnect && !isProcessDraining() && abortTracker?.isClientAborted()) {
    await cancelUnstartedWithLeaseFence(new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE));
    detachListeners();
    return { kind: 'disconnected', cancelledBeforeStart: true };
  }

  // 0. 护栏 ②：检查流式 Redis 内存水位。超水位时不返回 503，自动切换为本机 API Pod 直跑
  //    （不写 wf:input / wf:result / wf:stream、不入队 BullMQ，仅牺牲本轮跨 Pod 续传）。
  if (transport.mode === 'bullmq' && transport.shouldFallbackToLocal) {
    const shouldFallback = await transport.shouldFallbackToLocal();
    if (shouldFallback) {
      isMemoryPressureFallback = true;
      effectiveTransport = getLocalFallbackWorkflowRunTransport();
      if (stream && leaseTarget?.roundToken) {
        await setStreamResumeUnavailableState(
          {
            teamId: input.teamId,
            sourceType: leaseTarget.sourceType,
            sourceId: leaseTarget.sourceId,
            chatId: leaseTarget.chatId
          },
          {
            reason: StreamResumeUnavailableReasonEnum.memoryPressure,
            token: leaseTarget.roundToken
          }
        ).catch((error) => {
          logger.warn(
            'Failed to mark stream resume unavailable during local memory-pressure fallback',
            {
              runId,
              epoch,
              sourceType: leaseTarget.sourceType,
              sourceId: leaseTarget.sourceId,
              chatId: leaseTarget.chatId,
              error
            }
          );
        });
      }
      if (isV1AbortOnDisconnect && !isProcessDraining() && abortTracker?.isClientAborted()) {
        await cancelUnstartedWithLeaseFence(new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE));
        detachListeners();
        return { kind: 'disconnected', cancelledBeforeStart: true };
      }
    }
  }

  if (abortTracker) {
    abortTracker.stopSignal.addEventListener('abort', handleClientDisconnect, { once: true });
  } else {
    if (typeof req.on === 'function') {
      req.on('aborted', handleClientDisconnect);
    }
    if (typeof res.on === 'function') {
      res.on('close', handleClientDisconnect);
    }
  }

  // 本机降级直跑时不向 Worker 移交租约 CAS 换 token：继续由当前 API Pod 原 token 续租并确保与 memoryPressure 标记严格对齐。
  const transportInput: WorkflowRunInputPayload = isMemoryPressureFallback
    ? { ...input, lease: undefined }
    : input;

  // 1. 经有效 Transport 入队或启动本机直跑（含 URL 剥离与 Zod 校验），成功后再按模式处理租约交接。
  enqueueInFlight = true;
  try {
    await effectiveTransport.enqueue({ input: transportInput });
  } catch (error) {
    enqueueInFlight = false;
    if (isWorkflowServiceUnavailableError(error) && error.reason === 'enqueue_indeterminate') {
      // 入队应答丢失且任务可能已被 Worker 接管（或无法核验）：停止 HTTP 本地续租，绝不删租约、绝不回滚 DB。
      handoffLease?.();
    } else {
      await cancelUnstartedWithLeaseFence(error);
    }
    detachListeners();
    throw error;
  }
  enqueueInFlight = false;

  // 若在 `enqueue` 飞行期客户端断连，按入口语义立刻收尾，绝不启动 `queueTimer` 或多余 `subscribeStream`。
  if (disconnectedDuringEnqueue || (isV1AbortOnDisconnect && abortTracker?.isClientAborted())) {
    if (!isV1AbortOnDisconnect || isProcessDraining()) {
      if (isMemoryPressureFallback) {
        retainLocalFallbackLeaseUntilSettled();
      } else {
        handoffLease?.();
      }
      await finishWith(() =>
        deferred.resolve({ kind: 'disconnected', cancelledBeforeStart: false })
      );
      return deferred.promise;
    }
    const cancelledBeforeStart = await cancelOrStopEnqueuedV1Run();
    if (!cancelledBeforeStart) {
      if (isMemoryPressureFallback) {
        retainLocalFallbackLeaseUntilSettled();
      } else {
        // 未能抢在开跑前移除任务，说明 Worker 已接管或即将执行，交出 HTTP 侧续租心跳由 Worker 兜底收尾。
        handoffLease?.();
      }
    }
    await finishWith(() => deferred.resolve({ kind: 'disconnected', cancelledBeforeStart }));
    return deferred.promise;
  }

  if (!isMemoryPressureFallback) {
    handoffLease?.();
  }

  if (settled) {
    return deferred.promise;
  }

  // 2. 启动护栏 ① 排队超时定时器（仅适用于 BullMQ 队列拥塞，且仅在未收到开跑确认帧前生效）。
  if (!isMemoryPressureFallback && queueTimeoutMs > 0 && Number.isFinite(queueTimeoutMs)) {
    queueTimer = setTimeout(() => {
      if (settled || hasStarted) return;
      void (async () => {
        let removed = false;
        try {
          removed = await effectiveTransport.removePendingJob({ runId, epoch });
        } catch (error) {
          logger.warn('Queue timeout removePendingJob check failed; keeping stream open', {
            runId,
            epoch,
            error
          });
          return;
        }
        if (settled || hasStarted) return;
        if (removed) {
          const timeoutError = new WorkflowServiceUnavailableError({
            reason: 'queue_timeout',
            message: 'Workflow queue wait timed out. Please retry later.'
          });
          await effectiveTransport.deleteInput(runId).catch(() => undefined);
          await cancelUnstartedWithLeaseFence(timeoutError);
          await finishWith(() => deferred.reject(timeoutError));
        }
        // removed === false 说明 Worker 已认领、正在执行或已完结，继续无缝消费流。
      })();
    }, queueTimeoutMs);
    queueTimer.unref?.();
  }

  const processFrameSequentially = (frame: ParsedWorkflowStreamEntry): boolean => {
    if (settled) return true;

    // 流式场景对非终止帧同步返回 false 立即暂停 Mux 推帧，待本帧（含异步 onStarted 与逐项 drain）
    // 完整写出后再由 resumeSubscription 放行下一帧，防止慢连接下 frameChain 无界积压。
    const shouldPauseMux = stream && frame.kind !== 'terminal';

    const runStep = async () => {
      if (settled) return;

      if (frame.kind === 'started') {
        await ensureStartedInitialized();
        return;
      }

      if (frame.kind === 'sse') {
        await ensureStartedInitialized();
        if (settled || !stream || !writeSseItem) return;
        for (const item of frame.payload.items) {
          if (settled || res.closed || res.writableEnded || res.destroyed) return;
          const ok = writeSseItem(item);
          const needDrain = ok === false || res.writableNeedDrain === true;
          if (needDrain) {
            await waitForDrain();
          }
        }
        return;
      }

      if (frame.kind === 'terminal') {
        clearQueueTimer();
        hasStarted = true;
        hasReceivedTerminal = true;
        let result: WorkflowRunResultPayload | undefined;
        let resultFetchError: unknown;
        if (frame.payload.hasResultPayload) {
          try {
            result = await effectiveTransport.getResult(runId);
          } catch (error) {
            resultFetchError = error;
            logger.warn('Failed to load workflow result payload from Redis', {
              runId,
              epoch,
              error
            });
          }
        }

        // 本机内存降级直跑下由 API Pod 持有租约；收到终态帧说明本机执行器已完成 DB 落盘，
        // 在写出 `[DONE]` / JSON 响应前释放租约，防止客户端立即发起下一轮撞 409。
        if (isMemoryPressureFallback) {
          await releaseLocalFallbackLease?.().catch(() => undefined);
        }

        await onTerminal?.({
          terminal: frame.payload,
          result,
          resultFetchError
        });
        await finishWith(() =>
          deferred.resolve({
            kind: 'terminal',
            terminal: frame.payload,
            result,
            resultFetchError
          })
        );
      }
    };

    // 串行消费帧回调，保证 started 初始化完成后才写出首条 SSE 及终态补发，并始终运行于 HTTP 请求 ALS 内。
    frameChain = frameChain
      .then(() => runInRequestContext(runStep))
      .then(() => {
        if (shouldPauseMux && !settled) {
          resumeSubscription();
        }
      })
      .catch((error) => {
        if (isMemoryPressureFallback && !hasReceivedTerminal) {
          retainLocalFallbackLeaseUntilSettled();
        }
        void finishWith(() => deferred.reject(error));
      });

    return !shouldPauseMux;
  };

  try {
    const sub = await effectiveTransport.subscribeStream({
      runId,
      epoch,
      canReadModerationRecords,
      idleTimeoutMs: observerIdleTimeoutMs,
      onSubscription: (handle) => {
        subscription = handle;
        if (pendingResume) {
          pendingResume = false;
          handle.resume();
        }
      },
      checkLeaseAlive: leaseTarget
        ? async () => {
            // 严禁 fallbackOnError: true：单次 Redis 读超时必须抛给 Mux checkSubscriberZombie 捕获留待下轮重试。
            const state = await getChatGenerationLeaseState({
              sourceType: leaseTarget.sourceType,
              sourceId: leaseTarget.sourceId,
              chatId: leaseTarget.chatId,
              fallbackOnError: false
            });
            if (state.status !== ChatGenerateStatusEnum.generating) {
              return false;
            }
            if (state.runId !== undefined) {
              return state.runId === runId;
            }
            if (leaseTarget.roundToken !== undefined) {
              return state.token === leaseTarget.roundToken;
            }
            return true;
          }
        : () => effectiveTransport.isRunAlive({ runId, epoch }),
      onFrame: (frame) => processFrameSequentially(frame),
      onGap: () => {
        frameChain = frameChain
          .then(() =>
            runInRequestContext(async () => {
              if (settled) return;
              clearQueueTimer();
              hasStarted = true;
              if (isMemoryPressureFallback && !hasReceivedTerminal) {
                retainLocalFallbackLeaseUntilSettled();
              }
              await finishWith(() =>
                deferred.reject(
                  new WorkflowServiceUnavailableError({
                    reason: 'stream_truncated',
                    message: 'Workflow stream was truncated before completion'
                  })
                )
              );
            })
          )
          .catch((error) => {
            if (isMemoryPressureFallback && !hasReceivedTerminal) {
              retainLocalFallbackLeaseUntilSettled();
            }
            void finishWith(() => deferred.reject(error));
          });
      },
      onZombieTimeout: async () => {
        if (settled) return;
        try {
          await runInRequestContext(() => Promise.resolve(onZombieTimeout?.()));
          await finishWith(() => deferred.resolve({ kind: 'zombie' }));
        } catch (error) {
          await finishWith(() => deferred.reject(error));
        }
      },
      onOverflow: () => {
        if (isMemoryPressureFallback && !hasReceivedTerminal) {
          retainLocalFallbackLeaseUntilSettled();
        }
        void finishWith(() =>
          deferred.resolve({ kind: 'disconnected', cancelledBeforeStart: false })
        );
      },
      onError: (error) => {
        if (isMemoryPressureFallback && !hasReceivedTerminal) {
          retainLocalFallbackLeaseUntilSettled();
        }
        void finishWith(() => deferred.reject(error));
      }
    });

    // 若在等待 `subscribeStream` 完成期间已断连或排队超时（settled === true），立即退订防 Mux 桶与 1s 轮询永久泄漏。
    if (settled) {
      if (subscription !== sub) {
        await sub.unsubscribe().catch((error) => {
          logger.warn('Failed to clean up late workflow stream subscription after settle', {
            runId,
            epoch,
            error
          });
        });
      }
      return deferred.promise;
    }

    subscription = sub;
    if (pendingResume) {
      pendingResume = false;
      sub.resume();
    }
  } catch (error) {
    if (settled) {
      return deferred.promise;
    }
    if (isMemoryPressureFallback && !hasReceivedTerminal) {
      retainLocalFallbackLeaseUntilSettled();
    }
    detachListeners();
    throw error;
  }

  return deferred.promise;
};

/**
 * 观察者防假死超时（护栏 ③）后的权威终态裁决（四入口共用）：
 * - 通过 `ChatItemRepo.findByDataId` 精确点查本轮 AI 记录（不受会话条数分页上限影响）：
 *   - 若已定稿（含内容或 `errorMsg`），按已提交终态返回，绝不误报 500；
 *   - 若 DB 查询抛错或记录不存在，返回 `unknown`，**严禁盲目调用 `failChatRound` 覆写权威记录**；
 *   - 仅当精确查到本轮 AI 记录且确认仍为空白未定稿占位（`value.length === 0 && !errorMsg`）且 `shouldFinalizePreparedRound` 为真时，才条件式调用 `failChatRound` 收敛。
 */
export const resolveZombieTimeoutRound = async ({
  sourceType,
  sourceId,
  chatId,
  responseChatItemId,
  shouldPersistChatRound,
  shouldFinalizePreparedRound
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  responseChatItemId: string;
  shouldPersistChatRound: boolean;
  shouldFinalizePreparedRound: boolean;
}): Promise<
  | {
      status: 'committed';
      aiItem: Pick<
        HistoricalAIChatItemType,
        'dataId' | 'obj' | 'value' | 'memories' | 'customFeedbacks' | 'errorMsg'
      >;
    }
  | { status: 'failed' }
  | { status: 'unknown' }
> => {
  if (!shouldPersistChatRound) {
    return { status: 'failed' };
  }

  let matched: ChatItemProjectedDTO | null;
  try {
    matched = await injectRepo(ChatItemRepoToken).findByDataId({
      sourceType,
      sourceId,
      chatId,
      dataId: responseChatItemId,
      obj: ChatRoleEnum.AI,
      fields: ['dataId', 'obj', 'value', 'memories', 'customFeedbacks', 'errorMsg']
    });
  } catch (error) {
    logger.warn('Failed to query authoritative DB state during zombie timeout recovery', {
      sourceType,
      sourceId,
      chatId,
      responseChatItemId,
      error
    });
    return { status: 'unknown' };
  }

  if (!matched) {
    return { status: 'unknown' };
  }

  const value = Array.isArray(matched.value) ? matched.value : [];
  if (value.length > 0 || Boolean(matched.errorMsg)) {
    return {
      status: 'committed',
      aiItem: {
        dataId: matched.dataId ?? responseChatItemId,
        obj: ChatRoleEnum.AI,
        value: value as HistoricalAIChatItemType['value'],
        ...(matched.memories ? { memories: matched.memories } : {}),
        ...(matched.customFeedbacks ? { customFeedbacks: matched.customFeedbacks } : {}),
        ...(matched.errorMsg ? { errorMsg: matched.errorMsg } : {})
      }
    };
  }

  if (shouldFinalizePreparedRound) {
    await failChatRound({
      sourceType,
      sourceId,
      chatId,
      responseChatItemId,
      error: new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE)
    }).catch((error) => {
      logger.warn('Failed to mark orphaned prepared round failed after zombie timeout', {
        sourceType,
        sourceId,
        chatId,
        responseChatItemId,
        error
      });
    });
  }

  return { status: 'failed' };
};
