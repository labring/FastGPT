import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import type { ChatGenerationEpochGuard } from '@fastgpt/dal/db/repos/chat/repo.type';
import {
  workflowRealtimeMQService,
  type WorkflowRealtimeJobData
} from '@fastgpt/dal/redis/bullmq/services/workflowRealtime';
import {
  MAX_WORKFLOW_RECOVERY_EPOCHS,
  workflowRunStateStore,
  type WorkflowRunRecoveryReason,
  type WorkflowRunRecoveryTrigger,
  type WorkflowRunState
} from '@fastgpt/dal/redis/workflow/runState';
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
import {
  isServerConfigError,
  isUserConfigError,
  UserError
} from '@fastgpt/global/common/error/utils';
import {
  hasAIChatSemanticValue,
  hideInternalOnlyAIChatValue
} from '@fastgpt/global/core/chat/adapt';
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
import { runWithHttpRequestContext } from '../../../common/http/requestContext';
import { getLogger, LogCategories } from '../../../common/logger';
import { processError } from '../../../common/response';
import {
  getWorkflowShutdownSignal,
  WORKFLOW_SHUTDOWN_INTERRUPTED_ERROR,
  WORKFLOW_SHUTDOWN_STOP_REASON
} from '../../../common/system/abort';
import { runWithTraceCarrier } from '../../../common/tracing/client';
import { getChatItems } from '../../chat/controller';
import { supportsChatGenerationEpoch } from '../../chat/generationEpoch';
import {
  acquireChatGenerationLeaseForSettlement,
  acquireOrTakeoverChatGenerationLeaseForRecovery,
  CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS,
  getChatGenerationLeaseState,
  inspectChatGenerationLeaseForRecoveryFailure,
  renewChatGenerationLeaseByToken,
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
import { delAgentRuntimeStopSign, shouldWorkflowStop } from '../../chat/stop';
import type { ChatCheckpointDomainDTO } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import type { AnsweringInterruptInput } from '../checkpoint/type';
import type { DispatchFlowResponse, WorkflowRuntimeSummaryType } from '../dispatch/type';
import { createWorkflowRuntimeSummary } from '../dispatch/utils/summary';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import { WorkflowStepMemoContext } from '../memo/context';
import {
  extractPartialAssistantResponsesFromStreamEntries,
  WorkflowStreamWriter
} from '../stream/writer';
import { createWorkflowEpochAuthority, WorkflowEpochSupersededError } from './epochAuthority';
import { WORKFLOW_INTERRUPTED_I18N_MESSAGE, WorkflowServiceUnavailableError } from './errors';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);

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
    isUserError:
      !isServerConfigError(error) && (error instanceof UserError || isUserConfigError(error)),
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

/** 实时工作流 Worker（`appChat` / `appTest` / `skillDebug`）共享的执行与恢复选项。 */
export type RealtimeWorkerExecutionOptions = {
  writer: WorkflowStreamWriter;
  setResult: (result: WorkflowRunResultPayload) => Promise<void>;
  /** 可选本机降级直跑下由 HTTP 持租端透传的明确失租信号（续租 CAS 返回 false），统一阻断迟到 DB 写入。 */
  leaseLostSignal?: AbortSignal;
  /** 可选本机降级直跑下由执行器在 DB 终态落盘后立即调用的幂等释租回调（独立于慢客户端读流速度）。 */
  releaseLocalLease?: () => Promise<void> | void;
  /** 为 true 时表示本机进程内执行（未落盘 Redis `wf:input`），跳过冗余 Redis 读写。 */
  isLocalExecution?: boolean;
  /** 为 true 时表示阶段二 `epoch > 1` 接管续跑（停机交接或硬崩 stall 接管）。 */
  isRecovery?: boolean;
  /** 可选：触发本次续跑的来源原因（`shutdown` / `stall`，供 `streamReset` 控制事件透传）。 */
  recoveryReason?: WorkflowRunRecoveryTrigger;
  /** 上一代中断瞬间是否残留未落备忘的在途可见流（区分场景 1 中途崩与场景 2 已备忘后崩）。 */
  recoveredWithDirtyVisibleStream?: boolean;
  /** 为 true 时表示本轮已由阶段二队列在 Redis 建立并持有 `wf:run:{runId}`，启用原子终态认领与按代次条件清理。 */
  ownsRunState?: boolean;
  /** 接管续跑时从 `wf:run:{runId}` 继承的同一 `usageId`，避免跨代重复建账单头。 */
  reusedUsageId?: string;
};

/** 判断本轮是否因服务端优雅停机中止且已成功交接给下一代次（被 `appChat` / `appTest` / `skillDebug` 复用）。 */
export const tryHandoffWorkerOnShutdown = async ({
  stopped,
  stoppedByUser,
  allowHandoff = true,
  tryShutdownHandoff
}: {
  stopped?: boolean;
  stoppedByUser?: boolean;
  allowHandoff?: boolean;
  tryShutdownHandoff: () => Promise<boolean>;
}): Promise<boolean> =>
  Boolean(
    allowHandoff &&
    stopped &&
    !stoppedByUser &&
    getWorkflowShutdownSignal().aborted &&
    (await tryShutdownHandoff())
  );

/**
 * 统一先原子认领当前代次终态权，再提交工作流交互续跑或普通预创建轮次并标记 `finalized`
 * （被 `appChat` / `appTest` / `skillDebug` 复用）。
 * 返回 `true` 表示已成功提交（或无需持久化）；返回 `false` 表示终态权认领或 DB 代次/占位守卫失配，
 * 调用方须抑制后续副作用并静默退出。
 */
export const commitWorkerChatRound = async ({
  claimTerminalAuthority,
  saveParams,
  activeCheckpoint,
  answeringInterrupt,
  answeringInterrupts,
  shouldFinalizePreparedRound,
  markFinalized
}: {
  claimTerminalAuthority: () => Promise<boolean>;
  saveParams: SaveChatProps;
  activeCheckpoint?: ChatCheckpointDomainDTO;
  answeringInterrupt?: PendingInterruptEntry;
  answeringInterrupts?: AnsweringInterruptInput[];
  shouldFinalizePreparedRound: boolean;
  markFinalized: () => void;
}): Promise<boolean> => {
  if (!(await claimTerminalAuthority())) {
    return false;
  }

  let conflicted = false;
  const shouldGuardPending = !saveParams.generationGuard && shouldFinalizePreparedRound;
  const guardedSaveParams: SaveChatProps =
    saveParams.generationGuard || shouldGuardPending
      ? {
          ...saveParams,
          ...(shouldGuardPending ? { onlyIfPending: true } : {}),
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
      answeringInterrupts,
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
  /** 可选：在释放租约后、写入终止帧前发出的收尾控制帧（如引用补丁帧、`answerStop`）；支持同步或异步，始终在 `writer.finish` 之前完成。 */
  writeBeforeTerminal?: () => Promise<void> | void;
  /** 可选：终止帧落盘后执行的非关键后置回调（如计费累加、外链回调推送）。 */
  afterFinish?: () => Promise<void> | void;
  /** 为 true 时表示落库阶段命中代次 CAS 失配（被更新代次/轮次接管），须静默收口不发终态帧也不删共享载荷。 */
  suppressedByGenerationConflict?: boolean;
  /** 为 true 时表示停机中断结算返回 `unknown`（DB 结果未明），队列模式须保留共享载荷/租约保护并抛错，本地降级模式仍须收敛响应。 */
  suppressedByUnknownOutcome?: boolean;
  /** 为 true 时表示优雅停机超时且双闸门安全放行，已主动交接给 `epoch + 1`，保留租约与 Redis 载荷静默退出。 */
  handedOff?: boolean;
};

const writeWorkflowErrorResult = async (
  setResult: ((result: WorkflowRunResultPayload) => Promise<void>) | undefined,
  { runId, epoch, error }: { runId: string; epoch: number; error: WorkflowTransportErrorPayload }
) =>
  setResult?.({
    runId,
    epoch,
    status: 'error',
    error,
    errorMessage: error.message,
    errorCode: error.code,
    errorData: error.data
  }).catch(() => undefined);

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

/** 判断当前任务是否关联需要持久化的真实会话记录。 */
export const isPersistedChatRound = (input: {
  shouldPersistChatRound: boolean;
  chatId: string;
}): boolean =>
  Boolean(input.shouldPersistChatRound && input.chatId && !isSkipSaveChatId(input.chatId));

/**
 * 统一判定当前任务是否允许启用多代次接管与节点备忘重放：
 * - 非持久化无状态对话不依赖 `chats` 代次守卫，保持允许；
 * - 持久化对话须准备阶段已锚定（`chatEpochArmed !== false`）且当前生效 `ChatRepository` 支持代次认领，
 *   未适配方言回退为单轮执行并禁用无保护接管与备忘重放。
 */
export const canUsePersistedChatEpochRecovery = (input: {
  shouldPersistChatRound: boolean;
  chatId: string;
  chatEpochArmed?: boolean;
}): boolean =>
  !isPersistedChatRound(input) || (input.chatEpochArmed !== false && supportsChatGenerationEpoch());

export type InterruptedChatRoundSettlementStatus =
  | 'settled'
  | 'already_committed'
  | 'superseded'
  | 'unknown';

/**
 * 实时队列与定时任务共用的持久化轮次中断收尾器（统一有代次 CAS 与无代次兼容路径）：
 * - `useEpochCas === true`：保持原 `claimChatGenerationEpoch` + `failChatRound({ generationGuard })` 条件写；
 * - `useEpochCas === false`（未适配代次 CAS 的仓储）：遵循决策原子原则（DAL I2），
 *   仅当 `shouldFinalizePreparedRound === true && responseChatItemId` 时进入 `failChatRound({ onlyIfPending: true })`，
 *   在获取 `chats` 写锁后的同一事务内复核 AI 占位仍为空态；已提交返回 `'already_committed'`，状态不明返回 `'unknown'`。
 */
export const settleInterruptedChatRound = async ({
  sourceType,
  sourceId,
  chatId,
  responseChatItemId,
  shouldFinalizePreparedRound,
  useEpochCas,
  skipEpochClaim = false,
  generationGuard,
  error,
  terminationReason,
  partialAiValue,
  uid
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  responseChatItemId?: string;
  shouldFinalizePreparedRound: boolean;
  useEpochCas: boolean;
  skipEpochClaim?: boolean;
  generationGuard?: ChatGenerationEpochGuard;
  error: Error;
  terminationReason: string;
  partialAiValue?: AIChatItemValueItemType[];
  uid?: string;
}): Promise<InterruptedChatRoundSettlementStatus> => {
  const metadataPatch = { terminationStatus: 'interrupted', terminationReason };
  if (useEpochCas && generationGuard) {
    const claimParams = {
      sourceType,
      sourceId,
      chatId,
      genRunId: generationGuard.genRunId,
      genEpoch: generationGuard.genEpoch
    };
    if (!skipEpochClaim && !(await claimChatGenerationEpoch(claimParams))) {
      return 'superseded';
    }
    let conflicted = false;
    const outcome = await failChatRound({
      sourceType,
      sourceId,
      chatId,
      ...(shouldFinalizePreparedRound && responseChatItemId ? { responseChatItemId } : {}),
      error,
      generationGuard,
      metadataPatch,
      ...(partialAiValue?.length ? { partialAiValue } : {}),
      ...(uid ? { uid } : {}),
      onGenerationConflict: () => {
        conflicted = true;
      }
    });
    return conflicted ? 'superseded' : (outcome?.status ?? 'settled');
  }

  if (!shouldFinalizePreparedRound || !responseChatItemId) {
    return 'unknown';
  }

  const outcome = await failChatRound({
    sourceType,
    sourceId,
    chatId,
    responseChatItemId,
    error,
    onlyIfPending: true,
    metadataPatch,
    ...(partialAiValue?.length ? { partialAiValue } : {}),
    ...(uid ? { uid } : {})
  });
  return outcome?.status ?? 'settled';
};

const sanitizeShutdownPartialAiValue = (
  responses?: AIChatItemValueItemType[]
): AIChatItemValueItemType[] => {
  if (!responses?.length) return [];
  const cleaned: AIChatItemValueItemType[] = [];
  for (const item of responses) {
    if (!item.interactive || item.interactive.status === 'submitted') {
      if (hasAIChatSemanticValue(item)) {
        cleaned.push(item);
      }
      continue;
    }
    const { interactive: provisional, ...rest } = item;
    const provisionalToolCallId =
      provisional.type === 'agentAsk' || provisional.type === 'workflowBuilderPreview'
        ? provisional.params.toolCallId
        : undefined;
    if (provisionalToolCallId && rest.toolCallIds?.length) {
      const remaining = rest.toolCallIds.filter((id) => id !== provisionalToolCallId);
      if (remaining.length > 0) {
        rest.toolCallIds = remaining;
      } else {
        delete rest.toolCallIds;
      }
    }
    if (hasAIChatSemanticValue(rest)) {
      cleaned.push(hideInternalOnlyAIChatValue(rest));
    }
  }
  return cleaned;
};

/** 优雅停机未交接时的共享中断结算：复用 `settleInterruptedChatRound`/`failChatRound`，严禁删除既有冷断点。 */
export const settleWorkerShutdownInterruption = async ({
  input,
  sourceType,
  sourceId,
  claimTerminalAuthority,
  generationGuard,
  setResult,
  markFinalized,
  partialAiValue,
  afterFinish
}: {
  input: WorkflowRunInputPayload;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  claimTerminalAuthority: () => Promise<boolean>;
  generationGuard?: ChatGenerationEpochGuard;
  setResult?: (result: WorkflowRunResultPayload) => Promise<void>;
  markFinalized: () => void;
  partialAiValue?: AIChatItemValueItemType[];
  afterFinish?: () => Promise<void> | void;
}): Promise<RealtimeWorkerLifecycleResult> => {
  const { chatId, responseChatItemId, shouldFinalizePreparedRound } = input;
  const suppressed: RealtimeWorkerLifecycleResult = {
    suppressedByGenerationConflict: true,
    terminalPayload: { status: 'stopped', responseChatItemId }
  };
  if (!(await claimTerminalAuthority())) return suppressed;
  const error = new Error(WORKFLOW_SHUTDOWN_INTERRUPTED_ERROR);
  const serialized = serializeWorkflowTransportError(error);
  const terminalPayload: WorkflowStreamTerminalPayload = {
    status: 'error',
    error: serialized,
    hasResultPayload: !input.stream,
    responseChatItemId
  };
  if (isPersistedChatRound(input)) {
    const base = { sourceType, sourceId, chatId, error };
    const sanitizedPartial = shouldFinalizePreparedRound
      ? sanitizeShutdownPartialAiValue(partialAiValue)
      : [];
    const uid = String(('outLinkUid' in input && input.outLinkUid) || input.tmbId);
    const status =
      generationGuard || shouldFinalizePreparedRound
        ? await settleInterruptedChatRound({
            ...base,
            responseChatItemId,
            shouldFinalizePreparedRound,
            useEpochCas: Boolean(generationGuard),
            skipEpochClaim: true,
            generationGuard,
            terminationReason: WORKFLOW_SHUTDOWN_STOP_REASON,
            ...(sanitizedPartial.length > 0 ? { partialAiValue: sanitizedPartial, uid } : {})
          })
        : ((
            await failChatRound({
              ...base,
              metadataPatch: {
                terminationStatus: 'interrupted',
                terminationReason: WORKFLOW_SHUTDOWN_STOP_REASON
              }
            })
          )?.status ?? 'settled');
    if (status === 'superseded' || status === 'already_committed') return suppressed;
    if (status === 'unknown') return { suppressedByUnknownOutcome: true, terminalPayload };
  }
  markFinalized();
  if (!input.stream) {
    await writeWorkflowErrorResult(setResult, {
      runId: input.runId,
      epoch: input.epoch,
      error: serialized
    });
  }
  return { terminalPayload, ...(afterFinish ? { afterFinish } : {}) };
};

/**
 * 统一中断收口入口（硬崩 stall 达到重试上限、用户已停止、封口前崩溃、入队失败或缺失状态）：
 * 1. 接管或重抢同 `runId` 租约（若已被不同 `runId` 新对话占领则放弃写库）；
 * 2. 若为流式新创建轮次，从前一代流中回收已过审半截文本；
 * 3. 通过 `settleInterruptedChatRound`（有代次走 CAS、无代次先核验权威 AI 占位）收敛 DB 终态；
 * 4. 仅在确认需要补记中断（`settled`）时释放租约并写出终止错误帧解锁前端，已提交或状态不明时绝不发布相反终态。
 */
export const settleInterruptedRealtimeRun = async ({
  input,
  sourceType,
  sourceId,
  effectiveEpoch,
  previousEpoch,
  reason,
  state,
  setResult,
  createWriter = (opts) => new WorkflowStreamWriter(opts)
}: {
  input: WorkflowRunInputPayload;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  effectiveEpoch: number;
  previousEpoch: number;
  reason: WorkflowRunRecoveryReason | 'stopped' | 'enqueue_failed';
  state?: WorkflowRunState;
  setResult: (result: WorkflowRunResultPayload) => Promise<void>;
  createWriter?: (opts: { runId: string; epoch: number }) => WorkflowStreamWriter;
}): Promise<void> => {
  const terminationReason =
    state?.reason === WORKFLOW_SHUTDOWN_STOP_REASON
      ? WORKFLOW_SHUTDOWN_STOP_REASON
      : reason === 'stopped'
        ? 'stop'
        : 'stall';
  const interruptError = new Error(
    terminationReason === WORKFLOW_SHUTDOWN_STOP_REASON
      ? WORKFLOW_SHUTDOWN_INTERRUPTED_ERROR
      : WORKFLOW_INTERRUPTED_I18N_MESSAGE
  );

  let workerLease: WorkerChatGenerationLeaseHandle | undefined;
  let leaseReleased = false;
  let settlementStatus: InterruptedChatRoundSettlementStatus = 'unknown';
  let outcomeUnknown = false;
  const releaseLease = async () => {
    if (leaseReleased) return;
    leaseReleased = true;
    await workerLease?.release();
  };

  try {
    if (input.lease) {
      workerLease = await acquireChatGenerationLeaseForSettlement({
        sourceType: input.lease.sourceType,
        sourceId: input.lease.sourceId,
        chatId: input.lease.chatId,
        expectedValue: state?.leaseExpectedValue ?? input.lease.expectedValue,
        recovery: input.lease.recovery,
        runId: input.runId,
        epoch: effectiveEpoch
      });
      if (!workerLease.acquired) {
        logger.warn('Interrupted takeover skipped because chat lease belongs to another run', {
          runId: input.runId,
          effectiveEpoch,
          reason,
          chatId: input.chatId
        });
        return;
      }
    }

    const partialAiValue =
      input.stream && input.shouldPersistChatRound && input.shouldFinalizePreparedRound
        ? await collectPartialAssistantResponsesFromPreviousEpoch({
            runId: input.runId,
            previousEpoch
          })
        : [];

    if (isPersistedChatRound(input)) {
      const useEpochCas = canUsePersistedChatEpochRecovery(input);
      settlementStatus = await settleInterruptedChatRound({
        sourceType,
        sourceId,
        chatId: input.chatId,
        responseChatItemId: input.responseChatItemId,
        shouldFinalizePreparedRound: input.shouldFinalizePreparedRound,
        useEpochCas,
        generationGuard: useEpochCas
          ? { genRunId: input.runId, genEpoch: effectiveEpoch }
          : undefined,
        error: interruptError,
        terminationReason,
        ...(partialAiValue.length > 0 ? { partialAiValue } : {})
      });
    } else {
      settlementStatus = 'settled';
    }

    if (settlementStatus !== 'settled') {
      logger.warn('Interrupted takeover suppressed because chat round is not pending', {
        runId: input.runId,
        effectiveEpoch,
        reason,
        chatId: input.chatId,
        settlementStatus
      });
      return;
    }

    // 中断结算确认后在释租前清理死 activeRun（保留底层冷断点并物理删空壳），防止后续提交撞孤儿 activeRun 持续 409。
    if (isPersistedChatRound(input)) {
      try {
        await injectRepo(ChatCheckpointRepoToken).clearActiveRun?.({
          sourceType,
          sourceId,
          chatId: input.chatId,
          runId: input.runId
        });
      } catch {
        // best-effort 清理：不影响中断终态发布与释租。
      }
    }

    const serializedError = serializeWorkflowTransportError(interruptError);
    if (!input.stream) {
      await writeWorkflowErrorResult(setResult, {
        runId: input.runId,
        epoch: effectiveEpoch,
        error: serializedError
      });
    }

    await releaseLease();

    const terminalWriter = createWriter({ runId: input.runId, epoch: effectiveEpoch });
    await terminalWriter.finish({
      status: 'error',
      error: serializedError,
      hasResultPayload: !input.stream,
      responseChatItemId: input.responseChatItemId
    });
  } catch (err) {
    if (isDbTransactionOutcomeUnknownError(err) || settlementStatus === 'unknown') {
      outcomeUnknown = true;
      workerLease?.handoff();
    }
    throw err;
  } finally {
    if (outcomeUnknown || settlementStatus === 'unknown') {
      workerLease?.handoff();
    } else {
      await releaseLease();
      if (settlementStatus === 'settled' || settlementStatus === 'already_committed') {
        await workflowRunPayloadStore.deleteInput(input.runId).catch(() => undefined);
        if (input.chatId && !isSkipSaveChatId(input.chatId)) {
          await delAgentRuntimeStopSign({
            sourceType,
            sourceId,
            chatId: input.chatId,
            runId: input.runId
          }).catch(() => undefined);
        }
      }
      await workflowRunStateStore
        .deleteStateIfEpochMatches({ runId: input.runId, expectedEpoch: effectiveEpoch })
        .catch(() => undefined);
    }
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
  onBeforeLeaseRelease,
  leaseLostSignal,
  releaseLocalLease,
  isLocalExecution = false,
  isRecovery = false,
  recoveryReason,
  recoveredWithDirtyVisibleStream = false,
  ownsRunState = false,
  reusedUsageId,
  enqueueHandoffRun = (params) => workflowRealtimeMQService.enqueueRun(params),
  hasHandoffJob = (params) => workflowRealtimeMQService.hasJob(params)
}: RealtimeWorkerExecutionOptions & {
  input: WorkflowRunInputPayload;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  execute: (params: {
    externalStopSignal: AbortSignal;
    isLeaseLost: () => boolean;
    markFinalized: () => void;
    /** 落库/发终态前原子认领当前 epoch 终态发布权；返回 false 表示已被更高代次接管或封口，必须静默退出。 */
    claimTerminalAuthority: () => Promise<boolean>;
    generationGuard?: ChatGenerationEpochGuard;
    stepMemoContext?: WorkflowStepMemoContext;
    deferStopSignalCleanup?: boolean;
    reusedUsageId?: string;
    onUsageIdCreated?: (usageId: string) => Promise<void>;
    tryShutdownHandoff: () => Promise<boolean>;
  }) => Promise<RealtimeWorkerLifecycleResult>;
  onCleanupBeforeError?: () => void;
  /** 可选：在释放生成租约及 failChatRound 之前执行清理（并在 finally 幂等兜底，供热中断控制面按 runId 精确清理 DB activeRun）。 */
  onBeforeLeaseRelease?: () => Promise<void> | void;
  /** 可选覆盖优雅停机交接重投函数（单测可注入桩函数）。 */
  enqueueHandoffRun?: (params: WorkflowRealtimeJobData) => Promise<unknown>;
  /** 可选覆盖交接入队回执丢失时的任务存在性探测（单测可注入桩函数）。 */
  hasHandoffJob?: (params: { runId: string; epoch: number }) => Promise<boolean>;
}): Promise<void> => {
  const restoredRequestOrigins =
    input.requestContext.requestOrigins ??
    (input.requestContext.requestOrigin ? [input.requestContext.requestOrigin] : undefined);
  const runWithContext = <T>(fn: () => T) =>
    runWithTraceCarrier(input.requestContext, () =>
      runWithHttpRequestContext({ requestOrigins: restoredRequestOrigins }, fn)
    );
  return runWithContext(async () => {
    const leaseLostController = new AbortController();
    const isLeaseLost = () =>
      leaseLostController.signal.aborted || Boolean(leaseLostSignal?.aborted);
    let workerLease: WorkerChatGenerationLeaseHandle | undefined;
    let payloadHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let finalized = false;
    let leaseReleased = false;
    let epochClaimed = false;
    const authority = createWorkflowEpochAuthority({
      runId: input.runId,
      epoch: input.epoch,
      ownsRunState: ownsRunState && !isLocalExecution,
      getChatScope: () =>
        input.shouldPersistChatRound && input.chatId && !isSkipSaveChatId(input.chatId)
          ? { sourceType, sourceId, chatId: input.chatId }
          : undefined
    });

    const claimTerminalAuthority = async (): Promise<boolean> =>
      (await authority.claimTerminal()) === 'claimed';
    const persistedChat = isPersistedChatRound(input);
    const canUseRecoveryAndMemo =
      !persistedChat ||
      ((!isLocalExecution || Boolean(input.chatEpochArmed)) &&
        canUsePersistedChatEpochRecovery(input));
    // 跨进程队列模式与经真实 preChatRound 预锚定的本机高水位降级直跑均启用 DB 多代次 CAS，
    // 未适配方言（canUseRecoveryAndMemo=false）及未预锚定的单测 mock 本机直跑回退既有单轮语义。
    const activeGenerationGuard: ChatGenerationEpochGuard | undefined =
      persistedChat && canUseRecoveryAndMemo
        ? { genRunId: input.runId, genEpoch: input.epoch }
        : undefined;

    const renewRunRedisTtls = async () => {
      if (isLocalExecution || isLeaseLost() || authority.shouldPreserveSharedResources()) return;
      await Promise.allSettled([
        workflowRunPayloadStore.touchInput(input.runId),
        workflowRunStateStore.touchState(input.runId)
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
        !ownsRunState ||
        !canUseRecoveryAndMemo ||
        isLeaseLost() ||
        authority.shouldPreserveSharedResources() ||
        input.epoch >= MAX_WORKFLOW_RECOVERY_EPOCHS
      ) {
        return false;
      }

      const handoffLeaseValue = workerLease?.leaseValue ?? input.lease?.expectedValue ?? '';
      const handoffOutcome = await authority.handoffShutdown({
        maxEpochs: MAX_WORKFLOW_RECOVERY_EPOCHS,
        leaseExpectedValue: handoffLeaseValue,
        checkStopped:
          input.chatId && !isSkipSaveChatId(input.chatId)
            ? () =>
                shouldWorkflowStop({
                  sourceType,
                  sourceId,
                  chatId: input.chatId,
                  runId: input.runId
                })
            : undefined,
        touchSharedPayload: async () => {
          await Promise.allSettled([
            workflowRunPayloadStore.touchInput(input.runId),
            ...(input.lease && handoffLeaseValue
              ? [
                  renewChatGenerationLeaseByToken({
                    sourceType: input.lease.sourceType,
                    sourceId: input.lease.sourceId,
                    chatId: input.lease.chatId,
                    expectedValue: handoffLeaseValue
                  })
                ]
              : [])
          ]);
        },
        enqueueNextEpoch: (nextEpoch) =>
          enqueueHandoffRun({
            runId: input.runId,
            epoch: nextEpoch,
            kind: input.kind
          }),
        hasNextJob: (nextEpoch) => hasHandoffJob({ runId: input.runId, epoch: nextEpoch })
      });

      if (handoffOutcome.status === 'handed_off' || handoffOutcome.status === 'superseded') {
        workerLease?.handoff();
        return true;
      }
      logger.info('Workflow shutdown handoff blocked; settling locally as interrupted', {
        runId: input.runId,
        epoch: input.epoch,
        reason: handoffOutcome.reason
      });
      return false;
    };

    const onUsageIdCreated =
      isLocalExecution || !ownsRunState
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
                const failOutcome = await failChatRound({
                  sourceType,
                  sourceId,
                  chatId: input.chatId,
                  responseChatItemId: input.responseChatItemId,
                  error: new WorkflowServiceUnavailableError({
                    reason: 'queue_timeout',
                    message: 'Workflow generation lease expired before worker started'
                  }),
                  ...(activeGenerationGuard
                    ? {
                        ...(input.chatEpochArmed
                          ? { generationGuard: { genRunId: input.runId, genEpoch: 0 } }
                          : { fenceRunId: input.runId }),
                        onGenerationConflict: () => {
                          authority.markSuperseded();
                        }
                      }
                    : { onlyIfPending: true })
                }).catch((cleanupErr) => {
                  if (isDbTransactionOutcomeUnknownError(cleanupErr)) {
                    authority.markUnknown();
                    throw cleanupErr;
                  }
                  logger.warn('Failed to fail orphaned prepared chat round after lease miss', {
                    runId: input.runId,
                    chatId: input.chatId,
                    error: cleanupErr
                  });
                  return undefined;
                });
                if (
                  failOutcome?.status === 'already_committed' ||
                  failOutcome?.status === 'superseded'
                ) {
                  authority.markSuperseded();
                }
              }
            }
          }
          writer.dispose();
          return;
        }

        if (!isLocalExecution && ownsRunState && workerLease.leaseValue) {
          const patchOutcome = await authority.patchMetadata({
            leaseExpectedValue: workerLease.leaseValue
          });
          if (patchOutcome === 'superseded') {
            writer.dispose();
            return;
          }
        }
      } else if (!isLocalExecution) {
        // 无会话租约的纯实时 Run（如无持久化 /v1）同样按 10s 周期续期 wf:input 与 wf:run TTL。
        payloadHeartbeatTimer = setInterval(() => {
          void renewRunRedisTtls();
        }, CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS);
        payloadHeartbeatTimer.unref?.();
      }

      const externalStopSignal = leaseLostSignal
        ? AbortSignal.any([leaseLostController.signal, leaseLostSignal])
        : leaseLostController.signal;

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
          genEpoch: activeGenerationGuard.genEpoch
        });
        if (!epochClaimed) {
          // 区分「同 runId 已被更高代次接管」与「首次认领时会话已删或被新轮覆盖」：
          // 同 runId 已被高代次接管时静默让位，绝不清理继任者依赖的 wf:input/wf:run；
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

      // 方案 A（V1/V2 统一恢复）：
      // - 支持 streamReset 的客户端（Web）：续跑必发 streamReset 并回放已备忘输出与卡片；
      // - 不支持 streamReset 的纯追加流式客户端：
      //   * 场景 1（recoveredWithDirtyVisibleStream=true，流式节点中途崩溃）：后端仍照常跑完并落库完整答案，
      //     同时在流首发出 streamReset 触发 HTTP 层以显式错误关闭脏连接（绝不拼接半截旧文本 + 新文本）；
      //   * 场景 2（recoveredWithDirtyVisibleStream=false，流式节点已备忘、下游节点崩溃）：不发 streamReset，
      //     不回放已备忘文本，无缝续流后续节点输出。
      const shouldReplayMemoizedOutput = Boolean(
        isRecovery && input.stream && input.supportsStreamReset
      );
      const shouldEmitStreamReset = Boolean(
        isRecovery && input.stream && (input.supportsStreamReset || recoveredWithDirtyVisibleStream)
      );
      const needsVisibleStreamTracking = Boolean(
        ownsRunState && !isLocalExecution && input.stream && !input.supportsStreamReset
      );
      const stepMemoContext =
        isLocalExecution || !ownsRunState || !canUseRecoveryAndMemo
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
              replayVisibleOutputOnMemoHit: shouldReplayMemoizedOutput,
              verifyEpochActive: async () => {
                if (isLeaseLost() || authority.shouldPreserveSharedResources()) {
                  return false;
                }
                const currentState = await workflowRunStateStore
                  .getState(input.runId)
                  .catch(() => undefined);
                return currentState?.phase === 'running' && currentState.epoch === input.epoch;
              },
              ...(needsVisibleStreamTracking
                ? {
                    onVisibleStreamStateChange: async (inFlight: boolean) => {
                      const updated = await workflowRunStateStore.setInFlightVisibleStream({
                        runId: input.runId,
                        epoch: input.epoch,
                        inFlight
                      });
                      if (inFlight && !updated) {
                        throw new Error(
                          `Failed to mark in-flight visible stream state in primary Redis (runId=${input.runId}, epoch=${input.epoch})`
                        );
                      }
                    },
                    flushVisibleStream: () => writer.flushVisibleFrames()
                  }
                : {})
            });
      if (stepMemoContext && needsVisibleStreamTracking) {
        writer.setBeforeVisibleStreamWriteHook(() =>
          stepMemoContext.ensureInFlightVisibleStreamPersisted()
        );
      }
      if (stepMemoContext && input.epoch > 1) {
        await stepMemoContext.preload();
      }

      await writer.emitStarted();
      if (shouldEmitStreamReset) {
        // 若用户在续跑任务排队期间已发起主动停止，不清空前端已有气泡，直接交由执行内核快速收敛为 stopped。
        const stoppedBeforeReset =
          input.chatId && !isSkipSaveChatId(input.chatId)
            ? await shouldWorkflowStop({
                sourceType,
                sourceId,
                chatId: input.chatId,
                runId: input.runId
              }).catch(() => false)
            : false;
        if (!stoppedBeforeReset) {
          const resetEvent = workflowSseEvent.streamReset({
            epoch: input.epoch,
            ...(recoveryReason ? { reason: recoveryReason } : {})
          });
          writer.writeControlSse({
            event: resetEvent.event,
            data: JSON.stringify(resetEvent.data)
          });
        }
      }

      const outcome = await execute({
        externalStopSignal,
        isLeaseLost,
        markFinalized: () => {
          finalized = true;
        },
        claimTerminalAuthority,
        generationGuard: epochClaimed ? activeGenerationGuard : undefined,
        stepMemoContext,
        deferStopSignalCleanup: Boolean(ownsRunState && !isLocalExecution),
        reusedUsageId,
        onUsageIdCreated,
        tryShutdownHandoff
      });

      if (outcome.handedOff || authority.isHandedOff() || authority.isSuperseded()) {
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

      if (outcome.suppressedByUnknownOutcome) {
        if (ownsRunState && !isLocalExecution) {
          authority.markUnknown();
          throw new Error(WORKFLOW_SHUTDOWN_INTERRUPTED_ERROR);
        }
        finalized = true;
        if (
          !input.stream &&
          outcome.terminalPayload.status === 'error' &&
          outcome.terminalPayload.error
        ) {
          const error = outcome.terminalPayload.error;
          await writeWorkflowErrorResult(setResult, {
            runId: input.runId,
            epoch: input.epoch,
            error
          });
        }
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

      // 终态落库后先清理未封口热通道，再释放生成租约（不依赖客户端读流速度），避免客户端立即发起下一轮撞 409 或命中失效热收件箱。
      await Promise.resolve(onBeforeLeaseRelease?.()).catch(() => undefined);
      await releaseOwnedLease();

      // 写入引用补丁帧与 answerStop 等终态前控制帧，等待全部落入 writer 后再写入终止帧并将流 TTL 缩至 30s。
      await outcome.writeBeforeTerminal?.();
      await writer.finish(outcome.terminalPayload);

      if (outcome.afterFinish) {
        try {
          await outcome.afterFinish();
        } catch (afterFinishError) {
          logger.warn('Workflow afterFinish callback failed after terminal emission', {
            runId: input.runId,
            epoch: input.epoch,
            chatId: input.chatId,
            error: afterFinishError
          });
        }
      }
    } catch (error) {
      onCleanupBeforeError?.();
      await writer.fence();

      if (error instanceof WorkflowEpochSupersededError || authority.isSuperseded()) {
        authority.markSuperseded();
        writer.dispose();
        return;
      }

      // 若此前因 Redis 超时导致权威状态未知，或底层 DB 事务提交结果未知（DAL I3，如 OceanBase 6225）：
      // 严禁补写 failChatRound、发布 error 终态帧或清理共享运行状态/输入载荷，保留核验状态并原样上抛原错。
      if (isDbTransactionOutcomeUnknownError(error) || authority.isUnknown()) {
        authority.markUnknown();
        workerLease?.handoff();
        writer.dispose();
        throw error;
      }

      // 接租抛错时先核实租约归属：未知保留保护、他轮占租静默让位、同轮则挂载精确 CAS 释放器避免 60s 租约泄漏。
      if (!workerLease && input.lease) {
        const leaseOwnership = await inspectChatGenerationLeaseForRecoveryFailure({
          ...input.lease,
          runId: input.runId,
          epoch: input.epoch
        });
        if (leaseOwnership.ownership === 'unknown') {
          if (ownsRunState && !isLocalExecution) {
            authority.markUnknown();
            writer.dispose();
            throw error;
          }
        } else if (leaseOwnership.ownership === 'superseded') {
          authority.markSuperseded();
          writer.dispose();
          return;
        } else {
          workerLease = { acquired: true, release: leaseOwnership.release, handoff: () => {} };
        }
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

      // 确认持有当前代次终态权后，在 failChatRound 与释放生成租约前先清理未封口 activeRun，
      // 杜绝 dispatchWorkFlow 入口前抛错或异常早停期间敞开热收件箱，同时避免被接管旧代次误删高代 activeRun。
      await Promise.resolve(onBeforeLeaseRelease?.()).catch(() => undefined);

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
          const failOutcome = await failChatRound({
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
              : activeGenerationGuard
                ? {
                    fenceRunId: input.runId,
                    onGenerationConflict: () => {
                      authority.markSuperseded();
                    }
                  }
                : { onlyIfPending: true })
          });
          if (failOutcome?.status === 'already_committed' || failOutcome?.status === 'superseded') {
            authority.markSuperseded();
          } else if (ownsRunState && !isLocalExecution && failOutcome?.status === 'unknown') {
            authority.markUnknown();
          }
        } catch (persistenceError) {
          if (isDbTransactionOutcomeUnknownError(persistenceError)) {
            authority.markUnknown();
            workerLease?.handoff();
            writer.dispose();
            throw persistenceError;
          }
          effectiveError = persistenceError;
        }
      }

      if (authority.isUnknown()) {
        workerLease?.handoff();
        writer.dispose();
        throw effectiveError;
      }
      if (authority.isSuperseded()) {
        writer.dispose();
        return;
      }

      const serializedError = serializeWorkflowTransportError(effectiveError);
      if (!input.stream) {
        await writeWorkflowErrorResult(setResult, {
          runId: input.runId,
          epoch: input.epoch,
          error: serializedError
        });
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
      if (authority.shouldPreserveSharedResources()) {
        onCleanupBeforeError?.();
        workerLease?.handoff();
      } else {
        // 首次清理已在释租前执行；finally 仅作早退路径与首次 clearActiveRun 瞬时失败的幂等补偿。
        await Promise.resolve(onBeforeLeaseRelease?.()).catch(() => undefined);
        await releaseOwnedLease();
      }
      if (!isLocalExecution && !isLeaseLost() && authority.shouldCleanupOwnedResources()) {
        await workflowRunPayloadStore.deleteInput(input.runId).catch(() => undefined);
        if (ownsRunState) {
          await workflowRunStateStore
            .deleteStateIfEpochMatches({ runId: input.runId, expectedEpoch: input.epoch })
            .catch(() => undefined);
          if (input.chatId && !isSkipSaveChatId(input.chatId)) {
            await delAgentRuntimeStopSign({
              sourceType,
              sourceId,
              chatId: input.chatId,
              runId: input.runId
            }).catch(() => undefined);
          }
        }
      }
    }
  });
};
