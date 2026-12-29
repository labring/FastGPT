import { AsyncLocalStorage } from 'node:async_hooks';
import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import type {
  ChatGenerationEpochGuard,
  ChatGenerationStateDTO
} from '@fastgpt/dal/db/repos/chat/repo.type';
import type { ChatItemProjectedDTO } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import {
  MAX_WORKFLOW_TERMINAL_STREAM_EPOCH,
  workflowRunStateStore
} from '@fastgpt/dal/redis/workflow/runState';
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
import {
  SseResponseEventEnum,
  StreamResumeUnavailableReasonEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { isProcessDraining } from '../../../common/db/dalRuntime';
import { getLogger, LogCategories } from '../../../common/logger';
import { inspectPreparedAiRound } from '../../chat/generationEpoch';
import { getChatGenerationLeaseState } from '../../chat/generationLease';
import { setStreamResumeUnavailableState } from '../../chat/resume';
import { failChatRound } from '../../chat/saveChat';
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
  sanitizeOutLinkErrorMessage,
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
      if (isDbTransactionOutcomeUnknownError(rollbackError)) {
        throw rollbackError;
      }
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
    ...(fenceRunId ? { fenceRunId } : { onlyIfPending: true })
  });
};

/** 原 SSE 连接观察者超时（护栏 ③）收尾：未收终止帧绝不伪发 `[DONE]`，明确输出流截断或落库错误。 */
export const writeZombieTimeoutStreamError = ({
  ctx,
  recovery,
  isOutLink = false
}: {
  ctx?: Pick<WorkflowStreamResponseContext, 'writeStreamError'>;
  recovery: Awaited<ReturnType<typeof resolveZombieTimeoutRound>>;
  isOutLink?: boolean;
}): void => {
  if (recovery.status === 'committed') {
    ctx?.writeStreamError(
      recovery.aiItem.errorMsg
        ? new Error(
            isOutLink
              ? sanitizeOutLinkErrorMessage(recovery.aiItem.errorMsg)
              : recovery.aiItem.errorMsg
          )
        : new WorkflowServiceUnavailableError({
            reason: 'stream_truncated',
            message:
              'Workflow stream ended before completion frame; please refresh to load the saved result.'
          })
    );
    return;
  }
  if (recovery.status === 'unknown') {
    ctx?.writeStreamError(
      new WorkflowServiceUnavailableError({
        reason: 'stream_truncated',
        message:
          'Workflow completion state is currently unknown; please refresh to verify the saved result.'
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
  clientAbortTracker?: WorkflowClientAbortTracker;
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
  /** 纯追加 SSE 客户端（不支持 streamReset）遭遇流式节点中途崩溃后的新代次 streamReset 时触发，用于显式报错断连而不中止后台续跑。 */
  onDirtyStreamReset?: (error: WorkflowServiceUnavailableError) => Promise<void> | void;
  onTerminal?: (params: {
    terminal: WorkflowStreamTerminalPayload;
    result?: WorkflowRunResultPayload;
    resultFetchError?: unknown;
  }) => Promise<void> | void;
  onZombieTimeout?: (info: { epoch: number }) => Promise<void> | void;
};

export type RunWorkflowViaTransportOutcome =
  | {
      kind: 'terminal';
      terminal: WorkflowStreamTerminalPayload;
      result?: WorkflowRunResultPayload;
      resultFetchError?: unknown;
    }
  | { kind: 'zombie' }
  | { kind: 'disconnected' };

/**
 * 统一 HTTP 入口到 `WorkflowRunTransport` 的调度与流消费编排器（集中落地 4 条线上护栏）：
 * 1. 排队超时（15s）：原子 `removePendingJob()` + 持租围栏回滚释租 + 503；
 * 2. 流式 Redis 内存水位：命中红线切换 `startLocalFallbackWorkflowRun` 本机直跑（零 Redis 载荷/流写，停机/并发闸门 + 失租护栏 + 有界背压）；
 * 3. 观察者防假死（65s）：探活租约/Job，失活最终补拉后回查 DB 或报错；
 * 4. 统一断连与纯追加流保护：V1/V2 网络断连均仅退订 SSE、不中止后台执行；不支持 `streamReset` 的纯追加流收到上代中途崩溃引发的 `streamReset` 时以显式错误关闭脏连接。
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
  clientAbortTracker,
  leaseTarget,
  handoffLease,
  onCancelUnstartedRound,
  releaseLeaseIfCancelled,
  adoptLocalLease,
  leaseLostSignal,
  onStarted,
  writeSseItem,
  onDirtyStreamReset,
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
      let outcomeUnknownError: unknown;
      try {
        await onCancelUnstartedRound?.(reasonError);
      } catch (rollbackError) {
        if (isDbTransactionOutcomeUnknownError(rollbackError)) {
          outcomeUnknownError = rollbackError;
        } else {
          logger.warn('Failed to settle unstarted round inside lease fence', {
            runId,
            epoch,
            error: rollbackError
          });
        }
      } finally {
        // DAL I3：事务提交结果未知时绝不释放租约掩盖未决状态，改走 handoffLease 保留核验窗口并向上透传原错。
        if (outcomeUnknownError) {
          handoffLease?.();
        } else {
          await releaseLeaseIfCancelled?.().catch(() => undefined);
        }
      }
      if (outcomeUnknownError) {
        throw outcomeUnknownError;
      }
      return true;
    })();
    return cancelSettlementPromise;
  };

  // 0. 护栏 ②：流式 Redis 高水位时直接走极简本机 API Pod 直跑，彻底隔离 BullMQ/Mux 状态机。
  if (transport.mode === 'bullmq' && transport.shouldFallbackToLocal) {
    if (await transport.shouldFallbackToLocal()) {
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
          handoffLocalLease: handoffLease,
          onStarted,
          writeSseItem,
          onTerminal
        });
      } catch (error) {
        try {
          await cancelUnstartedWithLeaseFence(error);
        } finally {
          if (ownsAbortTracker) abortTracker?.cleanup();
        }
        throw error;
      }

      const onLocalDisconnect = () => {
        if (res.writableEnded) return;
        localHandle.detach();
      };
      bindDisconnect(onLocalDisconnect);
      if (abortTracker?.isClientAborted() || req.aborted) {
        onLocalDisconnect();
      }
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
  let disconnectedDuringEnqueue = Boolean(abortTracker?.isClientAborted() || req.aborted);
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

  const handleClientDisconnect = () => {
    if (settled || res.writableEnded) return;
    if (enqueueInFlight) {
      disconnectedDuringEnqueue = true;
      return;
    }
    void finishWith(() => deferred.resolve({ kind: 'disconnected' }));
  };

  bindDisconnect(handleClientDisconnect);

  // 1. 入队（URL 剥离与 Zod 校验），成功后再移交租约。
  enqueueInFlight = true;
  try {
    await transport.enqueue({ input });
  } catch (error) {
    enqueueInFlight = false;
    try {
      if (isWorkflowServiceUnavailableError(error) && error.reason === 'enqueue_indeterminate') {
        handoffLease?.();
      } else {
        await cancelUnstartedWithLeaseFence(error);
      }
    } finally {
      detachListeners();
    }
    throw error;
  }
  enqueueInFlight = false;

  if (disconnectedDuringEnqueue) {
    handoffLease?.();
    await finishWith(() => deferred.resolve({ kind: 'disconnected' }));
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
        try {
          await cancelUnstartedWithLeaseFence(timeoutError);
        } catch (cancelError) {
          await finishWith(() => deferred.reject(cancelError));
          return;
        }
        await transport.deleteInput(runId).catch(() => undefined);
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
              // 不支持 streamReset 的纯追加流遇到流式节点中途崩溃后的续跑重置帧：
              // 以显式中断错误关闭脏连接（绝不把新代次回答拼在半截旧回答后），同时不中止后台 Worker 继续跑完并落库。
              if (item.event === SseResponseEventEnum.streamReset && !input.supportsStreamReset) {
                const dirtyResetError = new WorkflowServiceUnavailableError({
                  reason: 'stream_truncated',
                  message: WORKFLOW_INTERRUPTED_I18N_MESSAGE
                });
                if (onDirtyStreamReset) {
                  await onDirtyStreamReset(dirtyResetError);
                  await finishWith(() => deferred.resolve({ kind: 'disconnected' }));
                } else {
                  await finishWith(() => deferred.reject(dirtyResetError));
                }
                return;
              }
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
      supportsStreamReset: !stream || !input.stream || Boolean(input.supportsStreamReset),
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
            if (state.status === ChatGenerateStatusEnum.generating) {
              if (state.runId !== undefined) return state.runId === runId;
              if (leaseTarget.roundToken !== undefined)
                return state.token === leaseTarget.roundToken;
              return true;
            }
            // 对齐 /resume：租约在 scheduled(E+1) 排队或高代刚激活瞬间过期时复核 wf:run，避免误发非传输 error 中断前端自动重连。
            const runState = await workflowRunStateStore.getState(runId);
            if (!runState) return false;
            const liveEpoch = subscription?.getEpoch?.() ?? epoch;
            return (
              runState.phase === 'scheduled' ||
              (runState.phase === 'running' && runState.epoch > liveEpoch)
            );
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
      onZombieTimeout: async (info) => {
        if (settled) return;
        const liveEpoch = info?.epoch ?? subscription?.getEpoch?.() ?? epoch;
        try {
          await runInRequestContext(() => Promise.resolve(onZombieTimeout?.({ epoch: liveEpoch })));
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
 * 携带 `runId` 时须先通过按代次 CAS `claimTerminalIfEpochMatches` 原子认领终态封口：
 * - 仅当 CAS 返回 `'ok'`（或未提供 `runId`）时才删除 `wf:input` 并对空白占位经 `fenceRunId` + `onlyIfPending` 落盘失败；
 * - 若返回 `'conflict'` / `'missing'` 或 Redis 异常（如已被高代次接管或状态未决），严禁删 `wf:input` 或写 `failChatRound`，
 *   仅只读回查权威 AI 记录（已提交返回 `committed`，否则返回 `unknown`）。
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
  /** 可选：当前运行 runId；提供时按代次 CAS 认领 `wf:run` 封口，仅成功时删 `wf:input`、回收半截流并用 `fenceRunId` 保护 DB CAS。 */
  runId?: string;
  /** 可选：当前观察代次（默认 1，升代后须传入订阅者实时 epoch）。 */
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
  let canSettleFailure = !runId;
  if (runId) {
    const sealStatus = await workflowRunStateStore
      .claimTerminalIfEpochMatches({
        runId,
        expectedEpoch: epoch,
        reason: 'zombie_timeout'
      })
      .catch((error) => {
        logger.warn(
          'Zombie timeout claimTerminalIfEpochMatches failed; falling back to read-only DB inspection',
          { runId, epoch, error }
        );
        return undefined;
      });
    canSettleFailure = sealStatus === 'ok';
    if (canSettleFailure) {
      await workflowRunPayloadStore.deleteInput(runId).catch(() => undefined);
    }
  }
  if (!shouldPersistChatRound) return { status: canSettleFailure ? 'failed' : 'unknown' };

  const inspection = await inspectPreparedAiRound({
    sourceType,
    sourceId,
    chatId,
    responseChatItemId
  });
  if (inspection.status === 'unknown') return { status: 'unknown' };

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

  if (inspection.status === 'committed') {
    return toCommittedResult(inspection.aiItem);
  }

  if (!canSettleFailure) {
    return { status: 'unknown' };
  }

  if (shouldFinalizePreparedRound) {
    // 落盘失败前先读 DB 当前代次状态：已被更高代次认领立即放弃，否则优先走 (genRunId, genEpoch) 严格双字段 CAS。
    let generationGuard: ChatGenerationEpochGuard | undefined;
    if (runId) {
      let genState: ChatGenerationStateDTO | null | undefined;
      try {
        const findGenerationState = injectRepo(ChatRepoToken).findGenerationStateBySourceChatId;
        if (findGenerationState) {
          genState = await findGenerationState({
            sourceType,
            sourceId: String(sourceId),
            chatId
          });
        }
      } catch (error) {
        logger.warn(
          'Zombie timeout failed to inspect chat generation state; aborting failChatRound',
          { sourceType, sourceId, chatId, runId, epoch, error }
        );
        return { status: 'unknown' };
      }
      if (genState?.genRunId && genState.genRunId !== runId) {
        return { status: 'unknown' };
      }
      if (genState?.genRunId === runId && typeof genState.genEpoch === 'number') {
        if (genState.genEpoch > epoch) {
          return { status: 'unknown' };
        }
        if (Number.isInteger(genState.genEpoch) && genState.genEpoch >= 0) {
          generationGuard = { genRunId: runId, genEpoch: genState.genEpoch };
        }
      }
    }

    const partialAiValue = runId
      ? await (async () => {
          const allEntries: ParsedWorkflowStreamEntry[] = [];
          const maxEpoch = Math.max(epoch, MAX_WORKFLOW_TERMINAL_STREAM_EPOCH);
          for (let e = 1; e <= maxEpoch; e++) {
            const entries = await workflowStreamStore
              .rangeEntries({ runId, epoch: e, start: '-', end: '+', count: 2000 })
              .catch(() => []);
            allEntries.push(...entries);
          }
          return extractPartialAssistantResponsesFromStreamEntries(allEntries);
        })()
      : [];

    let fencedConflict = false;
    let outcomeUnknown = false;
    const failOutcome = await failChatRound({
      sourceType,
      sourceId,
      chatId,
      responseChatItemId,
      error: new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE),
      onlyIfPending: true,
      ...(generationGuard ? { generationGuard } : runId ? { fenceRunId: runId } : {}),
      ...(partialAiValue.length > 0 ? { partialAiValue } : {}),
      metadataPatch: {
        terminationStatus: 'interrupted',
        terminationReason: 'stall'
      },
      onGenerationConflict: () => {
        fencedConflict = true;
      }
    }).catch((error) => {
      if (isDbTransactionOutcomeUnknownError(error)) {
        outcomeUnknown = true;
        logger.warn(
          'Zombie timeout failChatRound outcome unknown; checking authoritative DB before deciding status',
          {
            sourceType,
            sourceId,
            chatId,
            responseChatItemId,
            error
          }
        );
        return undefined;
      }
      logger.warn('Failed to mark orphaned prepared round failed after zombie timeout', {
        sourceType,
        sourceId,
        chatId,
        responseChatItemId,
        error
      });
      return { status: 'unknown' as const };
    });

    if (failOutcome?.status === 'already_committed') {
      return toCommittedResult(failOutcome.aiItem);
    }
    if (failOutcome?.status === 'unknown') {
      return { status: 'unknown' };
    }

    // 若 CAS 失配说明 Worker 恰在最后毫秒推进代次或完成提交，复读权威 DB 记录避免误报失败；
    // 若提交结果未知（如 OceanBase 6225）或被高代次接管仍处于待完成态，仅查到已落盘记录才判 committed，否则返回 unknown。
    if (fencedConflict || failOutcome?.status === 'superseded' || outcomeUnknown) {
      const latest = await inspectPreparedAiRound({
        sourceType,
        sourceId,
        chatId,
        responseChatItemId
      });
      if (latest.status === 'committed') {
        return toCommittedResult(latest.aiItem);
      }
      return { status: 'unknown' };
    }
  }

  // 僵尸超时确认按失败结算后同步清理同 runId 孤儿 activeRun（保留底层冷断点），避免 Redis 降级期间持续 409。
  if (runId) {
    try {
      await injectRepo(ChatCheckpointRepoToken).clearActiveRun?.({
        sourceType,
        sourceId: String(sourceId),
        chatId,
        runId
      });
    } catch {
      // best-effort 清理：不影响已完成结算的状态返回。
    }
  }

  return { status: 'failed' };
};
