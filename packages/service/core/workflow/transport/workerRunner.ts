import type { ChatGenerationEpochGuard } from '@fastgpt/dal/db/repos/chat/repo.type';
import {
  workflowRealtimeMQService,
  type WorkflowRealtimeJobData
} from '@fastgpt/dal/redis/bullmq/services/workflowRealtime';
import {
  MAX_WORKFLOW_RECOVERY_EPOCHS,
  workflowRunGateStore,
  type WorkflowRunGateState,
  type WorkflowRunTakeoverReason
} from '@fastgpt/dal/redis/workflow/runGate';
import {
  workflowRunPayloadStore,
  type WorkflowRunInputPayload,
  type WorkflowRunResultPayload
} from '@fastgpt/dal/redis/workflow/runPayload';
import {
  workflowStreamStore,
  type ParsedWorkflowStreamEntry,
  type WorkflowStreamTerminalPayload,
  type WorkflowTransportErrorPayload
} from '@fastgpt/dal/redis/workflow/stream';
import { isUserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import {
  ChatGenerateStatusEnum,
  isSkipSaveChatId,
  NO_RECORD_CHAT_ID,
  type ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import type {
  AIChatItemValueItemType,
  HistoricalChatItemType
} from '@fastgpt/global/core/chat/type';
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
  acquireOrTakeoverChatGenerationLeaseForRecovery,
  CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS,
  getChatGenerationLeaseState,
  takeoverChatGenerationLease,
  type WorkerChatGenerationLeaseHandle
} from '../../chat/generationLease';
import {
  claimChatGenerationEpoch,
  finalizeChatRound,
  failChatRound,
  updateInteractiveChat,
  type Props as SaveChatProps
} from '../../chat/saveChat';
import { shouldWorkflowStop, createChatStopController } from '../../chat/stop';
import type { ChatCheckpointDomainDTO } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import type { WorkflowRuntimeSummaryType } from '../dispatch/type';
import { createWorkflowRuntimeSummary } from '../dispatch/utils/summary';
import { WorkflowStepMemoContext } from '../memo/context';
import {
  extractPartialAssistantResponsesFromStreamEntries,
  WorkflowStreamWriter
} from '../stream/writer';
import { createWorkflowEpochAuthority, WorkflowEpochSupersededError } from './epochAuthority';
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

/**
 * 统一提交工作流交互续跑或普通预创建轮次并标记 `finalized`（被 `appChat` / `appTest` / `skillDebug` 复用）。
 * 返回 `true` 表示已成功提交（或无需持久化）；返回 `false` 表示命中 `generationGuard` 代次 CAS 失配，调用方须抑制后续副作用。
 */
export const commitWorkerChatRound = async ({
  saveParams,
  activeCheckpoint,
  answeringInterrupt,
  shouldFinalizePreparedRound,
  markFinalized
}: {
  saveParams: SaveChatProps;
  activeCheckpoint?: ChatCheckpointDomainDTO;
  answeringInterrupt?: PendingInterruptEntry;
  shouldFinalizePreparedRound: boolean;
  markFinalized: () => void;
}): Promise<boolean> => {
  let conflicted = false;
  const guardedSaveParams: SaveChatProps = saveParams.generationGuard
    ? {
        ...saveParams,
        onGenerationConflict: () => {
          conflicted = true;
          saveParams.onGenerationConflict?.();
        }
      }
    : saveParams;

  if (activeCheckpoint && answeringInterrupt) {
    await updateInteractiveChat({
      activeCheckpoint,
      answeringInterrupt,
      shouldFinalizePreparedRound,
      ...guardedSaveParams
    });
  } else if (shouldFinalizePreparedRound) {
    await finalizeChatRound(guardedSaveParams);
  }
  if (conflicted) {
    return false;
  }
  markFinalized();
  return true;
};

/** 构造停机中断时的统一落库 metadata 与 runtimeSummary，保证所有实时 Worker 口径一致。 */
export const buildShutdownInterruptedFields = ({
  stopped,
  stoppedByUser,
  metadata,
  workflowRuntimeSummary
}: {
  stopped?: boolean;
  stoppedByUser?: boolean;
  metadata?: Record<string, unknown>;
  workflowRuntimeSummary?: WorkflowRuntimeSummaryType;
}): {
  interruptedByShutdown: boolean;
  metadata: Record<string, unknown> | undefined;
  workflowRuntimeSummary: WorkflowRuntimeSummaryType | undefined;
} => {
  const interruptedByShutdown = Boolean(
    stopped && !stoppedByUser && getWorkflowShutdownSignal().aborted
  );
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
  /** 为 true 时表示落库阶段命中代次 CAS 失配（被更新代次/轮次接管），须静默收口不发终态帧也不删共享载荷。 */
  suppressedByGenerationConflict?: boolean;
  /** 为 true 时表示优雅停机超时且双闸门安全放行，已主动交接给 `epoch + 1`，保留租约与 Redis 载荷静默退出。 */
  handedOff?: boolean;
};

/** 从指定代次流中分批拉取已过审的可见部分回答文本，供硬崩红线中断收敛时回填 `chatitems.value`。 */
const collectPartialAssistantResponsesFromPreviousEpoch = async ({
  runId,
  previousEpoch
}: {
  runId: string;
  previousEpoch: number;
}): Promise<AIChatItemValueItemType[]> => {
  if (previousEpoch < 1) return [];
  const entries: ParsedWorkflowStreamEntry[] = [];
  let cursor = '-';
  const pageSize = 200;
  const maxPages = 50;

  try {
    for (let page = 0; page < maxPages; page++) {
      const batch = await workflowStreamStore.rangeEntries({
        runId,
        epoch: previousEpoch,
        start: cursor,
        end: '+',
        count: pageSize
      });
      if (batch.length === 0) break;
      entries.push(...batch);
      if (batch.length < pageSize) break;
      cursor = `(${batch[batch.length - 1].id}`;
    }
  } catch (error) {
    logger.warn('Failed to collect partial stream entries during redline interrupted recovery', {
      runId,
      previousEpoch,
      error
    });
    return [];
  }

  return extractPartialAssistantResponsesFromStreamEntries(entries);
};

/**
 * 统一红线中断收口入口（停机交接拒跑或 Worker 硬崩 stall 命中 `hasEmittedVisibleStream` / `inFlightNonIdempotentWrite` / 上限 / 缺失闸门）：
 * 1. 接管或重抢同 `runId` 租约（若已被不同 `runId` 新对话占领则放弃写库）；
 * 2. 若因已吐可见流中断且属新创建轮次，从前一代流中回收已过审半截文本；
 * 3. 通过 `chats.{ genRunId, genEpoch }` CAS 落盘 `interrupted` 终态并保留已过审半截；
 * 4. 释放生成租约 → 向新代次 `wf:stream:{runId}:{effectiveEpoch}` 写出终止错误帧立刻解锁前端 → 清理 `wf:input` 与 `wf:gate`。
 */
export const settleRedlineInterruptedRealtimeRun = async ({
  input,
  sourceType,
  sourceId,
  effectiveEpoch,
  previousEpoch,
  reason,
  gate,
  setResult,
  createWriter = (opts) => new WorkflowStreamWriter(opts)
}: {
  input: WorkflowRunInputPayload;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  effectiveEpoch: number;
  previousEpoch: number;
  reason: WorkflowRunTakeoverReason;
  gate?: WorkflowRunGateState;
  setResult: (result: WorkflowRunResultPayload) => Promise<void>;
  createWriter?: (opts: { runId: string; epoch: number }) => WorkflowStreamWriter;
}): Promise<void> => {
  const terminationReason =
    gate?.handoffReason === WORKFLOW_SHUTDOWN_STOP_REASON ? WORKFLOW_SHUTDOWN_STOP_REASON : 'stall';
  const interruptError = new Error(
    terminationReason === WORKFLOW_SHUTDOWN_STOP_REASON
      ? WORKFLOW_SHUTDOWN_INTERRUPTED_ERROR
      : WORKFLOW_INTERRUPTED_I18N_MESSAGE
  );

  let workerLease: WorkerChatGenerationLeaseHandle | undefined;
  let leaseReleased = false;
  let generationConflict = false;
  const releaseLease = async () => {
    if (leaseReleased) return;
    leaseReleased = true;
    await workerLease?.release();
  };

  try {
    if (input.lease) {
      workerLease = await acquireOrTakeoverChatGenerationLeaseForRecovery({
        sourceType: input.lease.sourceType,
        sourceId: input.lease.sourceId,
        chatId: input.lease.chatId,
        expectedValue: gate?.leaseExpectedValue ?? input.lease.expectedValue,
        recovery: input.lease.recovery,
        runId: input.runId,
        epoch: effectiveEpoch
      });
      if (!workerLease.acquired) {
        logger.warn(
          'Redline interrupted takeover skipped because chat lease belongs to another run',
          {
            runId: input.runId,
            effectiveEpoch,
            reason,
            chatId: input.chatId
          }
        );
        return;
      }
    }

    const partialAiValue =
      (reason === 'visible_stream' || Boolean(gate?.hasEmittedVisibleStream)) &&
      input.shouldPersistChatRound &&
      input.shouldFinalizePreparedRound
        ? await collectPartialAssistantResponsesFromPreviousEpoch({
            runId: input.runId,
            previousEpoch
          })
        : [];

    if (input.shouldPersistChatRound && input.chatId && !isSkipSaveChatId(input.chatId)) {
      const generationGuard: ChatGenerationEpochGuard = {
        genRunId: input.runId,
        genEpoch: effectiveEpoch
      };
      const epochClaimed = await claimChatGenerationEpoch({
        sourceType,
        sourceId,
        chatId: input.chatId,
        genRunId: generationGuard.genRunId,
        genEpoch: generationGuard.genEpoch
      });
      if (!epochClaimed) {
        generationConflict = true;
        logger.warn('Redline interrupted takeover suppressed by chat generation epoch CAS', {
          runId: input.runId,
          effectiveEpoch,
          reason,
          chatId: input.chatId
        });
      } else {
        await failChatRound({
          sourceType,
          sourceId,
          chatId: input.chatId,
          responseChatItemId: input.responseChatItemId,
          error: interruptError,
          generationGuard,
          metadataPatch: {
            terminationStatus: 'interrupted',
            terminationReason
          },
          ...(partialAiValue.length > 0 ? { partialAiValue } : {}),
          onGenerationConflict: () => {
            generationConflict = true;
          }
        });
      }
    }

    if (generationConflict) {
      return;
    }

    const serializedError = serializeWorkflowTransportError(interruptError);
    if (!input.stream) {
      await setResult({
        runId: input.runId,
        epoch: effectiveEpoch,
        status: 'error',
        error: serializedError,
        errorMessage: serializedError.message,
        errorCode: serializedError.code,
        errorData: serializedError.data
      }).catch(() => undefined);
    }

    await releaseLease();

    const terminalWriter = createWriter({ runId: input.runId, epoch: effectiveEpoch });
    await terminalWriter.finish({
      status: 'error',
      error: serializedError,
      hasResultPayload: !input.stream,
      responseChatItemId: input.responseChatItemId
    });
  } finally {
    await releaseLease();
    if (!generationConflict) {
      await workflowRunPayloadStore.deleteInput(input.runId).catch(() => undefined);
    }
    await workflowRunGateStore
      .deleteGateIfEpochMatches({ runId: input.runId, expectedEpoch: effectiveEpoch })
      .catch(() => undefined);
  }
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
  listenRunScopedStopSignal = false,
  abortSignal,
  leaseLostSignal,
  releaseLocalLease,
  isLocalExecution = false,
  isRecovery = false,
  ownsRunGate = false,
  reusedUsageId,
  enqueueHandoffRun = (params) => workflowRealtimeMQService.enqueueRun(params),
  hasHandoffJob = (params) => workflowRealtimeMQService.hasJob(params)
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
    /** 落库/发终态前原子认领当前 epoch 终态发布权；返回 false 表示已被更高代次接管或封口，必须静默退出。 */
    claimTerminalAuthority: () => Promise<boolean>;
    generationGuard?: ChatGenerationEpochGuard;
    stepMemoContext?: WorkflowStepMemoContext;
    reusedUsageId?: string;
    onUsageIdCreated?: (usageId: string) => Promise<void>;
    tryShutdownHandoff: () => Promise<boolean>;
  }) => Promise<RealtimeWorkerLifecycleResult>;
  onCleanupBeforeError?: () => void;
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
  /** 为 true 时表示阶段二 `epoch > 1` 接管续跑（停机交接或硬崩 stall 接管）。 */
  isRecovery?: boolean;
  /** 为 true 时表示本轮已由阶段二队列在 Redis 建立并持有 `wf:gate:{runId}`，启用原子终态认领与按代次条件清理。 */
  ownsRunGate?: boolean;
  /** 接管续跑时从 `wf:gate:{runId}` 继承的同一 `usageId`，避免跨代重复建账单头。 */
  reusedUsageId?: string;
  /** 可选覆盖优雅停机交接重投函数（单测可注入桩函数）。 */
  enqueueHandoffRun?: (params: WorkflowRealtimeJobData) => Promise<unknown>;
  /** 可选覆盖交接入队回执丢失时的任务存在性探测（单测可注入桩函数）。 */
  hasHandoffJob?: (params: { runId: string; epoch: number }) => Promise<boolean>;
}): Promise<void> => {
  return runWithTraceCarrier(input.requestContext, async () => {
    const leaseLostController = new AbortController();
    const isLeaseLost = () =>
      leaseLostController.signal.aborted || Boolean(leaseLostSignal?.aborted);
    let workerLease: WorkerChatGenerationLeaseHandle | undefined;
    let runStopController: Awaited<ReturnType<typeof createChatStopController>> | undefined;
    let payloadHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let finalized = false;
    let leaseReleased = false;
    let epochClaimed = false;
    const authority = createWorkflowEpochAuthority({
      runId: input.runId,
      epoch: input.epoch,
      ownsRunGate: ownsRunGate && !isLocalExecution,
      getChatScope: () =>
        input.shouldPersistChatRound && input.chatId && !isSkipSaveChatId(input.chatId)
          ? { sourceType, sourceId, chatId: input.chatId }
          : undefined
    });

    const claimTerminalAuthority = async (): Promise<boolean> =>
      (await authority.claimTerminal()) === 'claimed';
    // 跨进程队列模式与经真实 preChatRound 预锚定的本机高水位降级直跑均启用 DB 多代次 CAS，
    // 仅跳过未预锚定的单测 mock 直跑（chatEpochArmed 未置位且 isLocalExecution=true）。
    const activeGenerationGuard: ChatGenerationEpochGuard | undefined =
      (!isLocalExecution || Boolean(input.chatEpochArmed)) &&
      input.shouldPersistChatRound &&
      input.chatId &&
      !isSkipSaveChatId(input.chatId)
        ? { genRunId: input.runId, genEpoch: input.epoch }
        : undefined;

    const renewRunRedisTtls = async () => {
      if (isLocalExecution || isLeaseLost() || authority.shouldPreserveSharedResources()) return;
      await Promise.allSettled([
        workflowRunPayloadStore.touchInput(input.runId),
        workflowRunGateStore.touchGate(input.runId)
      ]);
    };

    const releaseOwnedLease = async () => {
      if (leaseReleased || authority.shouldPreserveSharedResources()) return;
      leaseReleased = true;
      await workerLease?.release();
      if (releaseLocalLease) {
        await Promise.resolve(releaseLocalLease()).catch(() => undefined);
      }
    };

    const tryShutdownHandoff = async (): Promise<boolean> => {
      if (
        isLocalExecution ||
        !ownsRunGate ||
        isLeaseLost() ||
        authority.shouldPreserveSharedResources() ||
        writer.hasEmittedVisibleStream() ||
        input.epoch >= MAX_WORKFLOW_RECOVERY_EPOCHS
      ) {
        return false;
      }
      // 交接前再次核验用户是否已发起主动 Stop，绝不把已停止的对话交接给 epoch+1 续跑。
      if (
        input.chatId &&
        !isSkipSaveChatId(input.chatId) &&
        (await shouldWorkflowStop({
          sourceType,
          sourceId,
          chatId: input.chatId,
          runId: input.runId
        }).catch(() => false))
      ) {
        return false;
      }

      const decision = await workflowRunGateStore
        .requestHandoffIfSafe({
          runId: input.runId,
          expectedEpoch: input.epoch,
          maxEpochs: MAX_WORKFLOW_RECOVERY_EPOCHS,
          reason: WORKFLOW_SHUTDOWN_STOP_REASON,
          leaseExpectedValue: workerLease?.leaseValue ?? input.lease?.expectedValue ?? ''
        })
        .catch((err) => {
          logger.warn('Failed to check workflow run gate before shutdown handoff', {
            runId: input.runId,
            epoch: input.epoch,
            error: err
          });
          return { allowed: false as const, reason: 'missing' as const };
        });
      if (!decision.allowed) {
        logger.info('Workflow shutdown handoff blocked by run gate; settling as interrupted', {
          runId: input.runId,
          epoch: input.epoch,
          reason: decision.reason
        });
        return false;
      }

      try {
        await workflowRunPayloadStore.touchInput(input.runId).catch(() => undefined);
        await enqueueHandoffRun({
          runId: input.runId,
          epoch: input.epoch + 1,
          kind: input.kind
        });
        authority.markHandedOff();
        workerLease?.handoff();
        logger.info('Workflow run handed off to next epoch after shutdown drain timeout', {
          runId: input.runId,
          fromEpoch: input.epoch,
          toEpoch: input.epoch + 1,
          kind: input.kind
        });
        return true;
      } catch (enqueueError) {
        logger.warn(
          'Workflow shutdown handoff enqueue threw; verifying successor ownership before fallback',
          {
            runId: input.runId,
            epoch: input.epoch,
            error: enqueueError
          }
        );
        // 入队回执丢失时经统一权威状态机核验：确认未入队才回退；确认已交接静默让位；核验异常结果未知则保留保护并上抛。
        const verification = await authority.verifyHandoffEnqueueError({
          enqueueError,
          hasNextJob: () => hasHandoffJob({ runId: input.runId, epoch: input.epoch + 1 })
        });
        if (verification === 'confirmed_handed_off') {
          workerLease?.handoff();
          return true;
        }
        await workflowRunGateStore
          .patchMetadata({
            runId: input.runId,
            epoch: input.epoch,
            handoffRequested: false,
            handoffReason: ''
          })
          .catch(() => undefined);
        return false;
      }
    };

    const onUsageIdCreated =
      isLocalExecution || !ownsRunGate
        ? undefined
        : async (usageId: string) => {
            const patchOutcome = await authority.patchMetadata({ usageId });
            if (patchOutcome === 'superseded') {
              throw new WorkflowEpochSupersededError(input.runId, input.epoch);
            }
          };

    const finishLeaseLost = async () => {
      // 若已被更高代次接管（如旧 Worker GC 卡顿丢锁后 epoch=2 已接手），静默退出绝不发旧终态帧或覆盖非流式结果。
      if (!(await claimTerminalAuthority())) {
        logger.warn(
          'Workflow generation lease lost after successor epoch takeover; aborting silently',
          {
            runId: input.runId,
            epoch: input.epoch,
            chatId: input.chatId
          }
        );
        writer.dispose();
        return;
      }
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
        const leaseAcquireFn = isRecovery
          ? acquireOrTakeoverChatGenerationLeaseForRecovery
          : takeoverChatGenerationLease;
        workerLease = await leaseAcquireFn({
          sourceType: input.lease.sourceType,
          sourceId: input.lease.sourceId,
          chatId: input.lease.chatId,
          expectedValue: input.lease.expectedValue,
          recovery: input.lease.recovery,
          runId: input.runId,
          epoch: input.epoch,
          onLeaseLost: () => leaseLostController.abort('lease_lost'),
          onHeartbeat: renewRunRedisTtls
        });

        if (!workerLease.acquired) {
          // 若租约因排队拥塞 >60s 过期且当前无新轮次接管，必须先认领本代次终态权并带 DB CAS（仅清理未认领 genEpoch=0 且未完成的同 runId 空占位），
          // 杜绝首代在初始化闸门后、接租前暂停，待第二代提交释租后恢复误把成功答复写成 queue_timeout。
          if (!isRecovery && input.shouldPersistChatRound && input.shouldFinalizePreparedRound) {
            const currentLease = await getChatGenerationLeaseState({
              sourceType: input.lease.sourceType,
              sourceId: input.lease.sourceId,
              chatId: input.lease.chatId,
              fallbackOnError: true
            });
            if (currentLease.status !== ChatGenerateStatusEnum.generating) {
              const terminalOutcome = await authority.claimTerminal('queue_timeout');
              if (terminalOutcome === 'claimed') {
                await failChatRound({
                  sourceType,
                  sourceId,
                  chatId: input.chatId,
                  responseChatItemId: input.responseChatItemId,
                  error: new WorkflowServiceUnavailableError({
                    reason: 'queue_timeout',
                    message: 'Workflow generation lease expired before worker started'
                  }),
                  ...(input.chatEpochArmed
                    ? { generationGuard: { genRunId: input.runId, genEpoch: 0 } }
                    : { fenceRunId: input.runId }),
                  onGenerationConflict: () => {
                    authority.markSuperseded();
                  }
                }).catch((cleanupErr) => {
                  logger.warn('Failed to fail orphaned prepared chat round after lease miss', {
                    runId: input.runId,
                    chatId: input.chatId,
                    error: cleanupErr
                  });
                });
              }
            }
          }
          writer.dispose();
          return;
        }

        if (!isLocalExecution && ownsRunGate && workerLease.leaseValue) {
          const patchOutcome = await authority.patchMetadata({
            leaseExpectedValue: workerLease.leaseValue
          });
          if (patchOutcome === 'superseded') {
            writer.dispose();
            return;
          }
        }
      } else if (!isLocalExecution) {
        // 无会话租约的纯实时 Run（如无持久化 /v1）同样按 10s 周期续期 wf:input 与 wf:gate TTL。
        payloadHeartbeatTimer = setInterval(() => {
          void renewRunRedisTtls();
        }, CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS);
        payloadHeartbeatTimer.unref?.();
      }

      if (listenRunScopedStopSignal && !isLocalExecution) {
        runStopController = await createChatStopController({
          sourceType,
          sourceId,
          chatId: buildWorkflowRunStopSignalChatId(input.runId),
          runId: input.runId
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

      // 原子推进 chats.{genRunId, genEpoch}，作为数据库层多代次防双写的第一道守卫。
      if (activeGenerationGuard) {
        epochClaimed = await claimChatGenerationEpoch({
          sourceType,
          sourceId,
          chatId: input.chatId,
          genRunId: activeGenerationGuard.genRunId,
          genEpoch: activeGenerationGuard.genEpoch,
          // 仅在滚动升级兼容旧版 API Pod（未预写 genRunId）且刚通过 Redis 租约 CAS 证实持锁时放行。
          allowUnarmedEpoch1:
            input.epoch === 1 && !input.chatEpochArmed && Boolean(workerLease?.acquired)
        });
        if (!epochClaimed) {
          // 区分「同 runId 已被更高代次接管」与「首次认领时会话已删或被新轮覆盖」：
          // 同 runId 已被高代次接管时静默让位，绝不清理继任者依赖的 wf:input/wf:gate；
          // 否则本 runId 已永久失效，立即写终态错误帧并清理本 runId 的 Redis 热键解锁等待中的观察者。
          if (input.epoch > 1 || !(await claimTerminalAuthority())) {
            authority.markSuperseded();
            logger.warn(
              'Workflow generation epoch claim rejected (superseded by higher epoch); aborting without execution',
              {
                runId: input.runId,
                epoch: input.epoch,
                chatId: input.chatId
              }
            );
            writer.dispose();
            return;
          }

          logger.warn(
            'Workflow generation epoch=1 claim rejected (chat deleted or replaced by newer round); emitting terminal error',
            {
              runId: input.runId,
              epoch: input.epoch,
              chatId: input.chatId
            }
          );
          const claimErr = serializeWorkflowTransportError(
            new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE)
          );
          if (!input.stream) {
            await setResult({
              runId: input.runId,
              epoch: input.epoch,
              status: 'error',
              error: claimErr,
              errorMessage: claimErr.message,
              errorCode: claimErr.code,
              errorData: claimErr.data
            }).catch(() => undefined);
          }
          await releaseOwnedLease();
          await writer.finish({
            status: 'error',
            error: claimErr,
            hasResultPayload: !input.stream
          });
          return;
        }
      }

      const stepMemoContext =
        isLocalExecution || !ownsRunGate
          ? undefined
          : new WorkflowStepMemoContext({
              runId: input.runId,
              epoch: input.epoch,
              teamId: input.teamId,
              sourceType,
              sourceId,
              chatId: input.chatId,
              responseChatItemId: input.responseChatItemId,
              canPersistMemos: Boolean(
                input.shouldPersistChatRound && input.chatId && !isSkipSaveChatId(input.chatId)
              ),
              trackRedisGate: true
            });
      if (stepMemoContext && input.epoch > 1) {
        await stepMemoContext.preload();
      }

      await writer.emitStarted();

      const outcome = await execute({
        externalStopSignal,
        isLeaseLost,
        markFinalized: () => {
          finalized = true;
        },
        claimTerminalAuthority,
        generationGuard: epochClaimed ? activeGenerationGuard : undefined,
        stepMemoContext,
        reusedUsageId,
        onUsageIdCreated,
        tryShutdownHandoff
      });

      if (outcome.handedOff || authority.isHandedOff()) {
        authority.markHandedOff();
        writer.dispose();
        return;
      }

      if (outcome.suppressedByGenerationConflict) {
        authority.markSuperseded();
        logger.warn(
          'Workflow commit suppressed by generation epoch CAS conflict; skipping stream terminal and side effects',
          {
            runId: input.runId,
            epoch: input.epoch,
            chatId: input.chatId
          }
        );
        writer.dispose();
        return;
      }

      // 失租分支：绝不触发计费/外链回调或伪造正常完成帧，经终态认领后再向本轮流收尾错误帧防观察者干等。
      if (isLeaseLost()) {
        await finishLeaseLost();
        return;
      }

      if (!(await claimTerminalAuthority())) {
        writer.dispose();
        return;
      }

      // 终态落库后先释放生成租约（不依赖客户端读流速度），避免客户端立即发起下一轮撞 409。
      await releaseOwnedLease();

      // 写入 answerStop 等终态前控制帧，再写入终止帧并将流 TTL 缩至 30s。
      outcome.writeBeforeTerminal?.();
      await writer.finish(outcome.terminalPayload);

      await outcome.afterFinish?.();
    } catch (error) {
      onCleanupBeforeError?.();
      await writer.fence();

      if (error instanceof WorkflowEpochSupersededError || authority.isSuperseded()) {
        authority.markSuperseded();
        writer.dispose();
        return;
      }

      // 若此前因 Redis 超时等导致权威状态未知，严禁伪造成功或覆盖继任者：保留租约/闸门/载荷保护并上抛。
      if (authority.isUnknown()) {
        workerLease?.handoff();
        writer.dispose();
        throw error;
      }

      // 异常路径同样经统一权威状态机认领当前 epoch 终态权；确认被接管则静默退出，结果未知则保留保护并上抛。
      let terminalOutcome: 'claimed' | 'superseded';
      try {
        terminalOutcome = await authority.claimTerminal('error');
      } catch {
        workerLease?.handoff();
        writer.dispose();
        throw error;
      }
      if (terminalOutcome === 'superseded') {
        writer.dispose();
        return;
      }

      let effectiveError: unknown = error;
      // 已明确失去生成租约时严禁再回写 DB，防止脑裂旧 Worker 覆写新接管轮次或历史消息状态。
      if (
        !finalized &&
        !isLeaseLost() &&
        !authority.isSuperseded() &&
        input.shouldPersistChatRound &&
        input.shouldFinalizePreparedRound
      ) {
        try {
          await failChatRound({
            sourceType,
            sourceId,
            chatId: input.chatId,
            responseChatItemId: input.responseChatItemId,
            error,
            ...(epochClaimed && activeGenerationGuard
              ? {
                  generationGuard: activeGenerationGuard,
                  onGenerationConflict: () => {
                    authority.markSuperseded();
                  }
                }
              : {})
          });
        } catch (persistenceError) {
          effectiveError = persistenceError;
        }
      }

      if (authority.isSuperseded()) {
        writer.dispose();
        return;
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
      if (payloadHeartbeatTimer !== undefined) {
        clearInterval(payloadHeartbeatTimer);
        payloadHeartbeatTimer = undefined;
      }
      if (!isLeaseLost() && authority.shouldCleanupOwnedResources()) {
        await runStopController?.cleanup().catch(() => undefined);
      } else {
        // 未确认持有本代次终态权（失租、代次冲突、已交接或状态未知）时仅停本地监听，严禁删除继任代次依赖的共享停止信号。
        runStopController?.dispose();
      }
      if (authority.shouldPreserveSharedResources()) {
        workerLease?.handoff();
      } else {
        await releaseOwnedLease();
      }
      if (!isLocalExecution && !isLeaseLost() && authority.shouldCleanupOwnedResources()) {
        await workflowRunPayloadStore.deleteInput(input.runId).catch(() => undefined);
        if (ownsRunGate) {
          await workflowRunGateStore
            .deleteGateIfEpochMatches({ runId: input.runId, expectedEpoch: input.epoch })
            .catch(() => undefined);
        }
      }
    }
  });
};
