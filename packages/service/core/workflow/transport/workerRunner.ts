import {
  workflowRunPayloadStore,
  type WorkflowRunInputPayload,
  type WorkflowRunResultPayload
} from '@fastgpt/dal/redis/workflow/runPayload';
import type {
  WorkflowStreamTerminalPayload,
  WorkflowTransportErrorPayload
} from '@fastgpt/dal/redis/workflow/stream';
import { isUserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import {
  ChatGenerateStatusEnum,
  NO_RECORD_CHAT_ID,
  type ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import type { HistoricalChatItemType } from '@fastgpt/global/core/chat/type';
import { concatHistories } from '@fastgpt/global/core/chat/utils';
import { getLogger, LogCategories } from '../../../common/logger';
import { processError } from '../../../common/response';
import {
  getWorkflowShutdownSignal,
  WORKFLOW_SHUTDOWN_INTERRUPTED_ERROR,
  WORKFLOW_SHUTDOWN_STOP_REASON
} from '../../../common/system/abort';
import { runWithTraceCarrier } from '../../../common/tracing/client';
import { getChatItems } from '../../chat/controller';
import {
  getChatGenerationLeaseState,
  takeoverChatGenerationLease,
  type WorkerChatGenerationLeaseHandle
} from '../../chat/generationLease';
import {
  finalizeChatRound,
  failChatRound,
  updateInteractiveChat,
  type Props as SaveChatProps
} from '../../chat/saveChat';
import type { ChatCheckpointDomainDTO } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import type { AnsweringInterruptInput } from '../checkpoint/type';
import { createChatStopController } from '../../chat/stop';
import type { DispatchFlowResponse, WorkflowRuntimeSummaryType } from '../dispatch/type';
import { createWorkflowRuntimeSummary } from '../dispatch/utils/summary';
import type { WorkflowStreamWriter } from '../stream/writer';
import { WORKFLOW_INTERRUPTED_I18N_MESSAGE, WorkflowServiceUnavailableError } from './errors';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);

/** 构造按 `runId` 严格隔离的停止信号键后缀（供 `v1` 断连取消独占，杜绝跨轮次污染同 `chatId` 的新轮次）。 */
export const buildWorkflowRunStopSignalChatId = (runId: string): string => `run:${runId}`;

/**
 * 统一将 Worker 侧抛出的任意异常经 `processError` 脱敏并序列化为结构化跨进程错误载荷，
 * 保留 `UserConfigError(400)` / `UserError` / 已知 `ERROR_RESPONSE` 业务码，避免落盘 Redis 或跨进程后泄露内部 URL 或退化为 500。
 */
export const serializeWorkflowTransportError = (error: unknown): WorkflowTransportErrorPayload => {
  const processed = processError({ error });
  return {
    code: processed.code,
    httpStatus: processed.httpStatus,
    statusText: processed.statusText,
    message: processed.message,
    isUserError: error instanceof UserError || isUserConfigError(error),
    ...(processed.data !== undefined ? { data: processed.data } : {}),
    ...(processed.zodError !== undefined ? { zodError: processed.zodError } : {})
  };
};

/** 调度拒绝可能没有任何节点响应。先提交轮次，再用错误终止帧通知流式调用方。 */
export const getScheduleFailure = (
  { stopped, scheduleError }: Pick<DispatchFlowResponse, 'scheduleError' | 'stopped'>,
  responseChatItemId: string
) =>
  !stopped && scheduleError
    ? {
        status: 'error' as const,
        error: serializeWorkflowTransportError(scheduleError),
        responseChatItemId
      }
    : undefined;

/** 统一提交工作流交互续跑或普通预创建轮次并标记 `finalized`（被 `appChat` / `appTest` / `skillDebug` 复用）。 */
export const commitWorkerChatRound = async ({
  saveParams,
  activeCheckpoint,
  answeringInterrupt,
  answeringInterrupts,
  shouldFinalizePreparedRound,
  markFinalized
}: {
  saveParams: SaveChatProps;
  activeCheckpoint?: ChatCheckpointDomainDTO;
  answeringInterrupt?: PendingInterruptEntry;
  answeringInterrupts?: AnsweringInterruptInput[];
  shouldFinalizePreparedRound: boolean;
  markFinalized: () => void;
}): Promise<void> => {
  if (activeCheckpoint && answeringInterrupt) {
    await updateInteractiveChat({
      activeCheckpoint,
      answeringInterrupt,
      answeringInterrupts,
      shouldFinalizePreparedRound,
      ...saveParams
    });
  } else if (shouldFinalizePreparedRound) {
    await finalizeChatRound(saveParams);
  }
  markFinalized();
};

/** 构造停机中断时的统一落库 metadata 与 runtimeSummary，保证所有实时 Worker 口径一致。 */
export const buildShutdownInterruptedFields = ({
  stopped,
  metadata,
  workflowRuntimeSummary
}: {
  stopped?: boolean;
  metadata?: Record<string, unknown>;
  workflowRuntimeSummary?: WorkflowRuntimeSummaryType;
}): {
  interruptedByShutdown: boolean;
  metadata: Record<string, unknown> | undefined;
  workflowRuntimeSummary: WorkflowRuntimeSummaryType | undefined;
} => {
  const interruptedByShutdown = Boolean(stopped && getWorkflowShutdownSignal().aborted);
  if (!interruptedByShutdown) {
    return {
      interruptedByShutdown: false,
      metadata,
      workflowRuntimeSummary
    };
  }
  const baseSummary: WorkflowRuntimeSummaryType =
    workflowRuntimeSummary ?? createWorkflowRuntimeSummary();
  return {
    interruptedByShutdown: true,
    metadata: {
      ...(metadata ?? {}),
      terminationStatus: 'interrupted',
      terminationReason: WORKFLOW_SHUTDOWN_STOP_REASON
    },
    workflowRuntimeSummary: {
      ...baseSummary,
      errorText: baseSummary.errorText || WORKFLOW_SHUTDOWN_INTERRUPTED_ERROR
    }
  };
};

/**
 * Worker 侧统一从数据库重建持久化历史消息并与入参附加历史拼接（`appChat`、`appTest`、`skillDebug` 共用）。
 *
 * 严格守住两条边界：
 * 1. `historyLimit === 0` 表示 Agent/ToolCall 全量恢复模式（`getChatItems` 依赖 `offset: 0, limit: 0` 开启 `includeInternalContext`），
 *    严禁 `+ 2` 变成 `limit: 2` 截断历史；
 * 2. 仅当 `shouldFinalizePreparedRound === true`（`preChatRound` 新插入了本轮空白占位）时剔除 `dataId === responseChatItemId`；
 *    `submit` 交互续跑（`shouldFinalizePreparedRound === false`）复用暂停轮 `dataId`，必须完整保留暂停轮消息与附件登记。
 */
export const loadWorkerPersistedHistories = async ({
  sourceType,
  sourceId,
  chatId,
  responseChatItemId,
  historyLimit,
  shouldFinalizePreparedRound,
  field,
  extraMessages = []
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  responseChatItemId: string;
  historyLimit: number;
  shouldFinalizePreparedRound: boolean;
  field: 'obj value memories' | 'obj value memories nodeOutputs';
  extraMessages?: HistoricalChatItemType[];
}): Promise<HistoricalChatItemType[]> => {
  if (!chatId || chatId === NO_RECORD_CHAT_ID) {
    return extraMessages;
  }

  const queryLimit =
    historyLimit === 0 ? 0 : shouldFinalizePreparedRound ? historyLimit + 2 : historyLimit;
  const { histories: rawHistories } = await getChatItems({
    sourceType,
    sourceId,
    chatId,
    offset: 0,
    limit: queryLimit,
    field
  });

  const withoutPreparedPlaceholder = shouldFinalizePreparedRound
    ? rawHistories.filter((item) => item.dataId !== responseChatItemId)
    : rawHistories;
  const dbHistories =
    historyLimit > 0 ? withoutPreparedPlaceholder.slice(-historyLimit) : withoutPreparedPlaceholder;
  return concatHistories(dbHistories, extraMessages);
};

export type RealtimeWorkerLifecycleResult = {
  /** 业务回调在提交完 DB 终态并准备写终态帧前返回的终止帧载荷。 */
  terminalPayload: WorkflowStreamTerminalPayload;
  /** 可选：在释放租约后、写入终止帧前发出的收尾控制帧（如 `answerStop`）。 */
  writeBeforeTerminal?: () => void;
  /** 可选：终止帧落盘后执行的非关键后置回调（如计费累加、外链回调推送）。 */
  afterFinish?: () => Promise<void> | void;
};

/**
 * 共享实时工作流 Worker 生命周期执行器（被 `appChat`、`appTest`、`skillDebug` 统一复用）。
 *
 * 严格守住以下跨进程不变量：
 * 1. `runWithTraceCarrier` 恢复上游 W3C Trace；
 * 2. `takeoverChatGenerationLease` 纳入 `try/catch/finally`：
 *    - CAS 接管返回 `acquired: false` 且当前无新活跃租约持有者时，对预创建的未收尾空占位幂等执行 `failChatRound`，避免排队 >60s 留下孤儿空消息；
 *    - `takeover` 抛错同样进入统一失败收尾并清 `wf:input`；
 * 3. `emitStarted()` → 执行业务内核（内含 `fence()` 与 DB 提交） → 释租 → `writeBeforeTerminal` → `writer.finish()` → `afterFinish`；
 * 4. 任一阶段异常统一 `markProfileError` → `writer.fence()` → `failChatRound` → 经 `processError` 脱敏序列化写入 `wf:result`（非流式）与 `terminal.error` → 释租 → `finally` 清理 `wf:input`。
 */
export const runRealtimeWorkerLifecycle = async ({
  input,
  sourceType,
  sourceId,
  writer,
  setResult,
  execute,
  onCleanupBeforeError,
  onBeforeLeaseRelease,
  listenRunScopedStopSignal = false,
  abortSignal,
  leaseLostSignal,
  releaseLocalLease,
  isLocalExecution = false
}: {
  input: WorkflowRunInputPayload;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  writer: WorkflowStreamWriter;
  setResult: (result: WorkflowRunResultPayload) => Promise<void>;
  execute: (params: {
    externalStopSignal: AbortSignal;
    isLeaseLost: () => boolean;
    markFinalized: () => void;
  }) => Promise<RealtimeWorkerLifecycleResult>;
  onCleanupBeforeError?: () => void;
  /** 可选：在释放生成租约及 failChatRound 之前执行清理（并在 finally 幂等兜底，供热中断控制面按 runId 精确清理 DB activeRun）。 */
  onBeforeLeaseRelease?: () => Promise<void> | void;
  /** 为 `v1` 开启按 `runId` 隔离的断连停止信号监听，与会话级 `chatId` 主动停止解耦，防跨轮误杀。 */
  listenRunScopedStopSignal?: boolean;
  /** 可选本机直跑模式下的内存中止信号（与失租及 run 级 Redis 停止信号合并为 `externalStopSignal`）。 */
  abortSignal?: AbortSignal;
  /** 可选本机降级直跑下由 HTTP 持租端透传的明确失租信号（续租 CAS 返回 false），统一阻断迟到 DB 写入。 */
  leaseLostSignal?: AbortSignal;
  /** 可选本机降级直跑下由执行器在 DB 终态落盘后立即调用的幂等释租回调（独立于慢客户端读流速度）。 */
  releaseLocalLease?: () => Promise<void> | void;
  /** 为 true 时表示本机进程内执行（未落盘 Redis `wf:input`，且 `v1` 断连走内存 `abortSignal`），跳过冗余 Redis 读写。 */
  isLocalExecution?: boolean;
}): Promise<void> => {
  return runWithTraceCarrier(input.requestContext, async () => {
    const leaseLostController = new AbortController();
    const isLeaseLost = () =>
      leaseLostController.signal.aborted || Boolean(leaseLostSignal?.aborted);
    let workerLease: WorkerChatGenerationLeaseHandle | undefined;
    let runStopController: Awaited<ReturnType<typeof createChatStopController>> | undefined;
    let finalized = false;
    let leaseReleased = false;

    const releaseOwnedLease = async () => {
      if (leaseReleased) return;
      leaseReleased = true;
      await workerLease?.release();
      if (releaseLocalLease) {
        await Promise.resolve(releaseLocalLease()).catch(() => undefined);
      }
    };

    const finishLeaseLost = async () => {
      logger.warn('Workflow generation lease lost; aborting without DB persistence', {
        runId: input.runId,
        epoch: input.epoch,
        chatId: input.chatId,
        isLocalExecution: Boolean(isLocalExecution)
      });
      const leaseLostError = serializeWorkflowTransportError(
        new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE)
      );
      if (!input.stream) {
        await setResult({
          runId: input.runId,
          epoch: input.epoch,
          status: 'error',
          error: leaseLostError,
          errorMessage: leaseLostError.message,
          errorCode: leaseLostError.code,
          errorData: leaseLostError.data
        }).catch(() => undefined);
      }
      await writer.finish({
        status: 'error',
        error: leaseLostError,
        hasResultPayload: !input.stream
      });
    };

    try {
      if (input.lease) {
        workerLease = await takeoverChatGenerationLease({
          sourceType: input.lease.sourceType,
          sourceId: input.lease.sourceId,
          chatId: input.lease.chatId,
          expectedValue: input.lease.expectedValue,
          recovery: input.lease.recovery,
          runId: input.runId,
          epoch: input.epoch,
          onLeaseLost: () => leaseLostController.abort('lease_lost')
        });

        if (!workerLease.acquired) {
          // 若租约因排队拥塞 >60s 过期且当前无新轮次接管，幂等收敛已预创建的空白 AI 占位，避免 DB 残留空记录。
          if (input.shouldPersistChatRound && input.shouldFinalizePreparedRound) {
            const currentLease = await getChatGenerationLeaseState({
              sourceType: input.lease.sourceType,
              sourceId: input.lease.sourceId,
              chatId: input.lease.chatId,
              fallbackOnError: true
            });
            if (currentLease.status !== ChatGenerateStatusEnum.generating) {
              await failChatRound({
                sourceType,
                sourceId,
                chatId: input.chatId,
                responseChatItemId: input.responseChatItemId,
                error: new WorkflowServiceUnavailableError({
                  reason: 'queue_timeout',
                  message: 'Workflow generation lease expired before worker started'
                })
              }).catch((cleanupErr) => {
                logger.warn('Failed to fail orphaned prepared chat round after lease miss', {
                  runId: input.runId,
                  chatId: input.chatId,
                  error: cleanupErr
                });
              });
            }
          }
          writer.dispose();
          return;
        }
      }

      if (listenRunScopedStopSignal && !isLocalExecution) {
        runStopController = await createChatStopController({
          sourceType,
          sourceId,
          chatId: buildWorkflowRunStopSignalChatId(input.runId)
        });
      }
      const stopSignals: AbortSignal[] = [leaseLostController.signal];
      if (leaseLostSignal) {
        stopSignals.push(leaseLostSignal);
      }
      if (runStopController) {
        stopSignals.push(runStopController.stopSignal);
      }
      if (abortSignal) {
        stopSignals.push(abortSignal);
      }
      const externalStopSignal =
        stopSignals.length === 1 ? stopSignals[0] : AbortSignal.any(stopSignals);

      // 若本机降级直跑在排队/启动前已明确失租，绝不启动执行或触碰 DB，直接结束本轮流。
      if (isLeaseLost()) {
        await finishLeaseLost();
        return;
      }

      await writer.emitStarted();

      const outcome = await execute({
        externalStopSignal,
        isLeaseLost,
        markFinalized: () => {
          finalized = true;
        }
      });

      // 失租分支：绝不触发计费/外链回调或伪造正常完成帧，直接向本轮专属流收尾错误帧防观察者干等。
      if (isLeaseLost()) {
        await finishLeaseLost();
        return;
      }

      // 终态落库后先清理未封口热通道，再释放生成租约（不依赖客户端读流速度），避免客户端立即发起下一轮撞 409 或命中失效热收件箱。
      await Promise.resolve(onBeforeLeaseRelease?.()).catch(() => undefined);
      await releaseOwnedLease();

      // 写入 answerStop 等终态前控制帧，再写入终止帧并将流 TTL 缩至 30s。
      outcome.writeBeforeTerminal?.();
      await writer.finish(outcome.terminalPayload);

      await outcome.afterFinish?.();
    } catch (error) {
      onCleanupBeforeError?.();
      await writer.fence();
      // 在 failChatRound 与释放生成租约前先清理未封口 activeRun，杜绝 dispatchWorkFlow 入口前抛错或异常早停期间敞开热收件箱。
      await Promise.resolve(onBeforeLeaseRelease?.()).catch(() => undefined);

      let effectiveError: unknown = error;
      // 已明确失去生成租约时严禁再回写 DB，防止脑裂旧 Worker 覆写新接管轮次或历史消息状态。
      if (
        !finalized &&
        !isLeaseLost() &&
        input.shouldPersistChatRound &&
        input.shouldFinalizePreparedRound
      ) {
        try {
          await failChatRound({
            sourceType,
            sourceId,
            chatId: input.chatId,
            responseChatItemId: input.responseChatItemId,
            error
          });
        } catch (persistenceError) {
          effectiveError = persistenceError;
        }
      }

      const serializedError = serializeWorkflowTransportError(effectiveError);
      if (!input.stream) {
        await setResult({
          runId: input.runId,
          epoch: input.epoch,
          status: 'error',
          error: serializedError,
          errorMessage: serializedError.message,
          errorCode: serializedError.code,
          errorData: serializedError.data
        }).catch(() => undefined);
      }

      await releaseOwnedLease();
      await writer.finish({
        status: 'error',
        error: serializedError,
        hasResultPayload: !input.stream
      });
    } finally {
      await runStopController?.cleanup().catch(() => undefined);
      // 幂等兜底：若前面早退或首次 clearActiveRun 瞬时失败，确保在释放生成租约前再次收敛未封口 activeRun。
      await Promise.resolve(onBeforeLeaseRelease?.()).catch(() => undefined);
      await releaseOwnedLease();
      if (!isLocalExecution) {
        await workflowRunPayloadStore.deleteInput(input.runId).catch(() => undefined);
      }
    }
  });
};
