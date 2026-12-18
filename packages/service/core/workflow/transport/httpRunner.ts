import { AsyncLocalStorage } from 'node:async_hooks';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type { ChatItemProjectedDTO } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import {
  MAX_WORKFLOW_RECOVERY_EPOCHS,
  workflowRunGateStore
} from '@fastgpt/dal/redis/workflow/runGate';
import {
  assertWorkflowRunInputSizeWithinLimit,
  workflowRunPayloadStore,
  type WorkflowRunInputPayload,
  type WorkflowRunResultPayload
} from '@fastgpt/dal/redis/workflow/runPayload';
import {
  workflowStreamStore,
  type ParsedWorkflowStreamEntry,
  type WorkflowStreamSseItem,
  type WorkflowStreamTerminalPayload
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
import { extractPartialAssistantResponsesFromStreamEntries } from '../stream/writer';
import {
  isWorkflowServiceUnavailableError,
  WORKFLOW_INTERRUPTED_I18N_MESSAGE,
  WorkflowServiceUnavailableError
} from './errors';
import {
  getWorkflowRunTransport,
  startLocalFallbackWorkflowRun,
  type WorkflowRunTransport
} from './index';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);

/** 排队等待超时默认 SLO（15s）：超时且任务尚未被 Worker 认领时移出队列并返回 HTTP 503。 */
export const WORKFLOW_QUEUE_WAIT_TIMEOUT_MS = 15_000;

/** 在 `preChatRound` 抢租与写库占位前做快速载荷体积预检，避免超大请求先消费断点或写入空占位。 */
export const assertWorkflowInputWithinTransportLimit = (
  parts: Record<string, unknown>,
  operation: string
): void => {
  assertWorkflowRunInputSizeWithinLimit({ serialized: JSON.stringify(parts), operation });
};

/** 工作流工具（`isPlugin`）文本表单已携带在 `pluginInputVariables`，此处剥离重复大文本仅保留附件项。 */
export const toTransportUserContent = (
  userContent: UserChatItemType & { dataId?: string },
  isPlugin: boolean
): UserChatItemType & { dataId?: string } =>
  isPlugin
    ? { ...userContent, value: userContent.value.filter((item) => !item.text) }
    : userContent;

/** 统一构造 HTTP 入口移交/取消/本机接管生成租约的 CAS 回调（被四入口共用）。 */
export const createTransportLeaseCallbacks = ({
  preparedRound,
  leaseValue,
  setLeaseHandedOff
}: {
  preparedRound: Pick<
    PreChatRoundResult,
    | 'handoffGenerationLease'
    | 'releaseGenerationLeaseIfOwned'
    | 'releaseGenerationLease'
    | 'generationLeaseLostSignal'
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
    if (released) setLeaseHandedOff(false);
    return released;
  },
  adoptLocalLease: () => {
    if (!leaseValue || !preparedRound.releaseGenerationLease) return undefined;
    setLeaseHandedOff(true);
    return () => preparedRound.releaseGenerationLease?.();
  },
  leaseLostSignal: preparedRound.generationLeaseLostSignal
});

/** 统一收口尚未进入执行阶段的预创建轮次：`query` 交互续跑优先原子回滚占位与断点，其余走 `failChatRound`。 */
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
  if (!preparedRound?.shouldPersistChatRound || !preparedRound.shouldFinalizePreparedRound) return;

  const fenceRunId = preparedRound.chatEpochArmed ? preparedRound.runId : undefined;
  if (preparedRound.activeCheckpoint && preparedRound.answeringInterrupt) {
    try {
      await rollbackUnstartedQueryInteractiveRound({
        sourceType,
        sourceId,
        chatId,
        responseChatItemId,
        activeCheckpoint: preparedRound.activeCheckpoint,
        answeringInterrupt: preparedRound.answeringInterrupt,
        ...(fenceRunId ? { fenceRunId } : {})
      });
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
    error,
    ...(fenceRunId ? { fenceRunId } : {})
  });
};

/** 原 SSE 连接观察者超时（护栏 ③）收尾：未收终止帧绝不伪发 `[DONE]`，明确输出流截断或落库错误。 */
export const writeZombieTimeoutStreamError = ({
  ctx,
  recovery
}: {
  ctx?: Pick<WorkflowStreamResponseContext, 'writeStreamError'>;
  recovery: Awaited<ReturnType<typeof resolveZombieTimeoutRound>>;
}): void => {
  if (recovery.status === 'committed') {
    ctx?.writeStreamError(
      recovery.aiItem.errorMsg
        ? new Error(recovery.aiItem.errorMsg)
        : new WorkflowServiceUnavailableError({
            reason: 'stream_truncated',
            message:
              'Workflow stream ended before completion frame; please refresh to load the saved result.'
          })
    );
    return;
  }
  ctx?.writeStreamError(new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE));
};

export type WorkflowTransportHttpRequest = {
  aborted?: boolean;
  socket?: {
    on?: (event: string, listener: (...args: any[]) => void) => unknown;
    off?: (event: string, listener: (...args: any[]) => void) => unknown;
  } | null;
  on?: (event: string, listener: (...args: any[]) => void) => unknown;
  off?: (event: string, listener: (...args: any[]) => void) => unknown;
};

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
  isV1AbortOnDisconnect?: boolean;
  clientAbortTracker?: WorkflowClientAbortTracker;
  stopSignalTarget?: { sourceType: ChatSourceTypeEnum; sourceId: string; chatId: string };
  leaseTarget?: {
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    chatId: string;
    roundToken?: string;
  };
  handoffLease?: () => void;
  onCancelUnstartedRound?: (error: unknown) => Promise<void> | void;
  releaseLeaseIfCancelled?: () => Promise<boolean | void>;
  adoptLocalLease?: () => (() => Promise<void> | void) | undefined;
  leaseLostSignal?: AbortSignal;
  onStarted?: () => Promise<void> | void;
  writeSseItem?: (item: WorkflowStreamSseItem) => boolean | void;
  onTerminal?: (params: {
    terminal: WorkflowStreamTerminalPayload;
    result?: WorkflowRunResultPayload;
    resultFetchError?: unknown;
  }) => Promise<void> | void;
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
 * 统一 HTTP 入口到 `WorkflowRunTransport` 的调度与流消费编排器（集中落地 4 条线上护栏）：
 * 1. 排队超时（15s）：原子 `removePendingJob()` + 持租围栏回滚释租 + 503；
 * 2. 流式 Redis 内存水位：命中红线切换 `startLocalFallbackWorkflowRun` 本机直跑（零 Redis 载荷/流写，停机/并发闸门 + 失租护栏 + 有界背压）；
 * 3. 观察者防假死（65s）：探活租约/Job，失活最终补拉后回查 DB 或报错；
 * 4. `v1` 客户端主动断连（`!isProcessDraining()`）：未开跑移出队列回滚释租，已开跑触发停止信号。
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
  adoptLocalLease,
  leaseLostSignal,
  onStarted,
  writeSseItem,
  onTerminal,
  onZombieTimeout
}: RunWorkflowViaTransportParams): Promise<RunWorkflowViaTransportOutcome> => {
  const { runId, epoch } = input;
  const runInRequestContext = AsyncLocalStorage.snapshot();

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

  const bindDisconnect = (listener: () => void) => {
    if (abortTracker) {
      abortTracker.stopSignal.addEventListener('abort', listener, { once: true });
    } else {
      req.on?.('aborted', listener);
      res.on?.('close', listener);
    }
  };
  const unbindDisconnect = (listener: () => void) => {
    if (abortTracker) {
      abortTracker.stopSignal.removeEventListener('abort', listener);
    } else {
      req.off?.('aborted', listener);
      res.off?.('close', listener);
    }
  };

  let cancelSettlementPromise: Promise<boolean> | undefined;
  /** 持租围栏内的统一未开跑取消收口：确认仍持有本轮租约 → DB 回滚 → CAS 释租。 */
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

  // 入队前 v1 断连快速退场（含 auth/preChatRound 阶段已断连的请求）
  const checkV1PreAbort = async () => {
    if (!isV1AbortOnDisconnect || isProcessDraining() || !abortTracker?.isClientAborted()) {
      return false;
    }
    await cancelUnstartedWithLeaseFence(new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE));
    if (ownsAbortTracker) abortTracker?.cleanup();
    return true;
  };
  if (await checkV1PreAbort()) return { kind: 'disconnected', cancelledBeforeStart: true };

  // 0. 护栏 ②：流式 Redis 高水位时直接走极简本机 API Pod 直跑，彻底隔离 BullMQ/Mux 状态机。
  if (transport.mode === 'bullmq' && transport.shouldFallbackToLocal) {
    if (await transport.shouldFallbackToLocal()) {
      if (await checkV1PreAbort()) return { kind: 'disconnected', cancelledBeforeStart: true };
      if (stream && leaseTarget?.roundToken && !isProcessDraining()) {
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
              error
            }
          );
        });
      }
      if (await checkV1PreAbort()) return { kind: 'disconnected', cancelledBeforeStart: true };

      let localHandle: ReturnType<typeof startLocalFallbackWorkflowRun>;
      try {
        localHandle = startLocalFallbackWorkflowRun({
          input,
          stream,
          res,
          canReadModerationRecords,
          idleTimeoutMs: observerIdleTimeoutMs,
          runInRequestContext,
          leaseLostSignal,
          adoptLocalLease,
          onStarted,
          writeSseItem,
          onTerminal
        });
      } catch (error) {
        await cancelUnstartedWithLeaseFence(error);
        if (ownsAbortTracker) abortTracker?.cleanup();
        throw error;
      }

      const onLocalDisconnect = () => {
        if (res.writableEnded) return;
        localHandle.detach({ abortExecutor: isV1AbortOnDisconnect && !isProcessDraining() });
      };
      bindDisconnect(onLocalDisconnect);
      try {
        return await localHandle.promise;
      } finally {
        unbindDisconnect(onLocalDisconnect);
        if (ownsAbortTracker) abortTracker?.cleanup();
      }
    }
  }

  // ==================== 标准 BullMQ + WorkflowStreamMux（及 Vitest Loopback）路径 ====================
  const deferred = Promise.withResolvers<RunWorkflowViaTransportOutcome>();
  deferred.promise.catch(() => undefined);

  let settled = false;
  let hasStarted = false;
  let enqueueInFlight = false;
  let disconnectedDuringEnqueue = false;
  let startedPromise: Promise<void> | undefined;
  let queueTimer: ReturnType<typeof setTimeout> | undefined;
  let activeDrainListener: (() => void) | undefined;
  let drainWaiter: (() => void) | undefined;
  let pendingResume = false;
  let subscription: Awaited<ReturnType<WorkflowRunTransport['subscribeStream']>> | undefined;
  let frameChain: Promise<void> = Promise.resolve();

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
        if (activeDrainListener === onDrain) activeDrainListener = undefined;
        if (drainWaiter === resolve) drainWaiter = undefined;
        resolve();
      };
      activeDrainListener = onDrain;
      drainWaiter = resolve;
      res.once?.('drain', onDrain);
    });
  };

  const detachListeners = () => {
    clearQueueTimer();
    if (activeDrainListener) {
      res.off?.('drain', activeDrainListener);
      activeDrainListener = undefined;
    }
    if (drainWaiter) {
      const resolve = drainWaiter;
      drainWaiter = undefined;
      resolve();
    }
    unbindDisconnect(handleClientDisconnect);
    if (ownsAbortTracker) abortTracker?.cleanup();
  };

  const finishWith = async (action: () => void): Promise<void> => {
    if (settled) return;
    settled = true;
    detachListeners();
    await subscription?.unsubscribe().catch((error) => {
      logger.warn('Failed to unsubscribe workflow stream subscription', { runId, epoch, error });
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

  const cancelOrStopEnqueuedV1Run = async (): Promise<boolean> => {
    let cancelledBeforeStart = false;
    if (!hasStarted) {
      cancelledBeforeStart = await transport.removePendingJob({ runId, epoch }).catch((error) => {
        logger.warn('Failed to remove pending v1 job on client disconnect', {
          runId,
          epoch,
          error
        });
        return false;
      });
      if (cancelledBeforeStart) {
        await transport.deleteInput(runId).catch(() => undefined);
        await cancelUnstartedWithLeaseFence(new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE));
      }
    }
    if (!cancelledBeforeStart && stopSignalTarget) {
      await setAgentRuntimeStop(stopSignalTarget).catch((error) => {
        logger.warn('Failed to set stop signal on v1 client disconnect', { runId, epoch, error });
      });
    }
    return cancelledBeforeStart;
  };

  const handleClientDisconnect = () => {
    if (settled || res.writableEnded) return;
    if (enqueueInFlight) {
      disconnectedDuringEnqueue = true;
      return;
    }
    if (!isV1AbortOnDisconnect || isProcessDraining()) {
      void finishWith(() =>
        deferred.resolve({ kind: 'disconnected', cancelledBeforeStart: false })
      );
      return;
    }
    void (async () => {
      const cancelledBeforeStart = await cancelOrStopEnqueuedV1Run();
      await finishWith(() => deferred.resolve({ kind: 'disconnected', cancelledBeforeStart }));
    })();
  };

  bindDisconnect(handleClientDisconnect);

  // 1. 入队（URL 剥离与 Zod 校验），成功后再移交租约。
  enqueueInFlight = true;
  try {
    await transport.enqueue({ input });
  } catch (error) {
    enqueueInFlight = false;
    if (isWorkflowServiceUnavailableError(error) && error.reason === 'enqueue_indeterminate') {
      handoffLease?.();
    } else {
      await cancelUnstartedWithLeaseFence(error);
    }
    detachListeners();
    throw error;
  }
  enqueueInFlight = false;

  if (disconnectedDuringEnqueue || (isV1AbortOnDisconnect && abortTracker?.isClientAborted())) {
    if (!isV1AbortOnDisconnect || isProcessDraining()) {
      handoffLease?.();
      await finishWith(() =>
        deferred.resolve({ kind: 'disconnected', cancelledBeforeStart: false })
      );
      return deferred.promise;
    }
    const cancelledBeforeStart = await cancelOrStopEnqueuedV1Run();
    if (!cancelledBeforeStart) handoffLease?.();
    await finishWith(() => deferred.resolve({ kind: 'disconnected', cancelledBeforeStart }));
    return deferred.promise;
  }

  handoffLease?.();
  if (settled) return deferred.promise;

  // 2. 启动护栏 ① 排队超时定时器（未收到开跑确认帧前生效）。
  if (queueTimeoutMs > 0 && Number.isFinite(queueTimeoutMs)) {
    queueTimer = setTimeout(() => {
      if (settled || hasStarted) return;
      void (async () => {
        let removed = false;
        try {
          removed = await transport.removePendingJob({ runId, epoch });
        } catch (error) {
          logger.warn('Queue timeout removePendingJob check failed; keeping stream open', {
            runId,
            epoch,
            error
          });
          return;
        }
        if (settled || hasStarted || !removed) return;
        const timeoutError = new WorkflowServiceUnavailableError({
          reason: 'queue_timeout',
          message: 'Workflow queue wait timed out. Please retry later.'
        });
        await transport.deleteInput(runId).catch(() => undefined);
        await cancelUnstartedWithLeaseFence(timeoutError);
        await finishWith(() => deferred.reject(timeoutError));
      })();
    }, queueTimeoutMs);
    queueTimer.unref?.();
  }

  const processFrameSequentially = (frame: ParsedWorkflowStreamEntry): boolean => {
    if (settled) return true;
    const shouldPauseMux = stream && frame.kind !== 'terminal';

    frameChain = frameChain
      .then(() =>
        runInRequestContext(async () => {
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
              if (writeSseItem(item) === false || res.writableNeedDrain === true) {
                await waitForDrain();
              }
            }
            return;
          }
          clearQueueTimer();
          hasStarted = true;
          let result: WorkflowRunResultPayload | undefined;
          let resultFetchError: unknown;
          const terminalEpoch = subscription?.getEpoch?.() ?? epoch;
          if (frame.payload.hasResultPayload) {
            try {
              result = await transport.getResult(runId, terminalEpoch);
            } catch (error) {
              resultFetchError = error;
              logger.warn('Failed to load workflow result payload from Redis', {
                runId,
                epoch: terminalEpoch,
                error
              });
            }
          }
          await onTerminal?.({ terminal: frame.payload, result, resultFetchError });
          await finishWith(() =>
            deferred.resolve({
              kind: 'terminal',
              terminal: frame.payload,
              result,
              resultFetchError
            })
          );
        })
      )
      .then(() => {
        if (!shouldPauseMux || settled) return;
        if (subscription) subscription.resume();
        else pendingResume = true;
      })
      .catch((error) => {
        void finishWith(() => deferred.reject(error));
      });

    return !shouldPauseMux;
  };

  try {
    const sub = await transport.subscribeStream({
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
            const state = await getChatGenerationLeaseState({
              sourceType: leaseTarget.sourceType,
              sourceId: leaseTarget.sourceId,
              chatId: leaseTarget.chatId,
              fallbackOnError: false
            });
            if (state.status !== ChatGenerateStatusEnum.generating) return false;
            if (state.runId !== undefined) return state.runId === runId;
            if (leaseTarget.roundToken !== undefined) return state.token === leaseTarget.roundToken;
            return true;
          }
        : () => transport.isRunAlive({ runId, epoch }),
      onFrame: processFrameSequentially,
      onGap: () => {
        frameChain = frameChain
          .then(() =>
            runInRequestContext(async () => {
              if (settled) return;
              clearQueueTimer();
              hasStarted = true;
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
          .catch((error) => void finishWith(() => deferred.reject(error)));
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
        void finishWith(() =>
          deferred.reject(
            new WorkflowServiceUnavailableError({
              reason: 'stream_truncated',
              message:
                'Workflow stream subscriber exceeded backpressure limit or stalled before completion'
            })
          )
        );
      },
      onError: (error) => void finishWith(() => deferred.reject(error))
    });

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
    if (settled) return deferred.promise;
    detachListeners();
    throw error;
  }

  return deferred.promise;
};

/**
 * 观察者防假死超时（护栏 ③）后的权威终态裁决（四入口共用）：
 * 点查本轮 AI 记录——已定稿返回 committed，DB 查错/缺失返回 unknown（不覆写），
 * 确认空白占位时原子封口 `wf:gate`、删除 `wf:input`、从已过审流回收半截回答并经 `fenceRunId` CAS 落盘失败，
 * 彻底阻断迟到 Stall Worker 在前端已收到失败后于后台幽灵执行或覆写记录。
 */
export const resolveZombieTimeoutRound = async ({
  sourceType,
  sourceId,
  chatId,
  responseChatItemId,
  shouldPersistChatRound,
  shouldFinalizePreparedRound,
  runId,
  epoch = 1
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  responseChatItemId: string;
  shouldPersistChatRound: boolean;
  shouldFinalizePreparedRound: boolean;
  /** 可选：当前运行 runId；提供时同步封口 `wf:gate`、删 `wf:input`、回收已过审半截流并用 `fenceRunId` 保护 DB CAS。 */
  runId?: string;
  /** 可选：当前观察代次（默认 1）。 */
  epoch?: number;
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
  if (runId) {
    // 无论持久化与否，一旦观察者判定超时放弃，立即原子封口闸门并删除输入载荷，阻断迟到 Stall Worker 后台幽灵执行。
    await Promise.allSettled([
      workflowRunGateStore.sealTerminal({ runId, reason: 'zombie_timeout' }),
      workflowRunPayloadStore.deleteInput(runId)
    ]);
  }
  if (!shouldPersistChatRound) return { status: 'failed' };

  const queryAuthoritativeAiItem = async (): Promise<ChatItemProjectedDTO | null> =>
    injectRepo(ChatItemRepoToken).findByDataId({
      sourceType,
      sourceId,
      chatId,
      dataId: responseChatItemId,
      obj: ChatRoleEnum.AI,
      fields: ['dataId', 'obj', 'value', 'memories', 'customFeedbacks', 'errorMsg']
    });

  let matched: ChatItemProjectedDTO | null;
  try {
    matched = await queryAuthoritativeAiItem();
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
  if (!matched) return { status: 'unknown' };

  const toCommittedResult = (item: ChatItemProjectedDTO) => {
    const val = Array.isArray(item.value) ? item.value : [];
    return {
      status: 'committed' as const,
      aiItem: {
        dataId: item.dataId ?? responseChatItemId,
        obj: ChatRoleEnum.AI as const,
        value: val as HistoricalAIChatItemType['value'],
        ...(item.memories ? { memories: item.memories } : {}),
        ...(item.customFeedbacks ? { customFeedbacks: item.customFeedbacks } : {}),
        ...(item.errorMsg ? { errorMsg: item.errorMsg } : {})
      }
    };
  };

  const value = Array.isArray(matched.value) ? matched.value : [];
  if (value.length > 0 || Boolean(matched.errorMsg)) {
    return toCommittedResult(matched);
  }

  if (shouldFinalizePreparedRound) {
    const partialAiValue = runId
      ? await (async () => {
          const allEntries: ParsedWorkflowStreamEntry[] = [];
          const maxEpoch = Math.max(epoch, MAX_WORKFLOW_RECOVERY_EPOCHS);
          for (let e = Math.max(1, epoch); e <= maxEpoch; e++) {
            const entries = await workflowStreamStore
              .rangeEntries({ runId, epoch: e, start: '-', end: '+', count: 2000 })
              .catch(() => []);
            allEntries.push(...entries);
          }
          return extractPartialAssistantResponsesFromStreamEntries(allEntries);
        })()
      : [];

    let fencedConflict = false;
    await failChatRound({
      sourceType,
      sourceId,
      chatId,
      responseChatItemId,
      error: new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE),
      ...(runId ? { fenceRunId: runId } : {}),
      ...(partialAiValue.length > 0 ? { partialAiValue } : {}),
      metadataPatch: {
        terminationStatus: 'interrupted',
        terminationReason: 'stall'
      },
      onGenerationConflict: () => {
        fencedConflict = true;
      }
    }).catch((error) => {
      logger.warn('Failed to mark orphaned prepared round failed after zombie timeout', {
        sourceType,
        sourceId,
        chatId,
        responseChatItemId,
        error
      });
    });

    // 若 CAS 失配说明 Worker 恰在最后毫秒完成了提交，复读权威 DB 记录避免误报失败。
    if (fencedConflict) {
      const latest = await queryAuthoritativeAiItem().catch(() => null);
      if (latest) {
        const latestVal = Array.isArray(latest.value) ? latest.value : [];
        if (latestVal.length > 0 || Boolean(latest.errorMsg)) {
          return toCommittedResult(latest);
        }
      }
    }
  }

  return { status: 'failed' };
};
