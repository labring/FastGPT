import {
  resolveWorkflowRunQuery,
  type WorkflowSkillDebugRunInput
} from '@fastgpt/dal/redis/workflow/runPayload';
import type { ChatCheckpointDomainDTO } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { skillDebugFileSelectConfig } from '@fastgpt/global/core/ai/skill/constants';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import type {
  AIChatItemType,
  ChatHistoryItemResType,
  HistoricalChatItemType
} from '@fastgpt/global/core/chat/type';
import { removeEmptyUserInput } from '@fastgpt/global/core/chat/utils';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import {
  DispatchNodeResponseKeyEnum,
  SseResponseEventEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { getLogger, LogCategories } from '../../../../common/logger';
import { assertAuthModels } from '../../../../support/permission/model/auth';
import { getRunningUserInfoByTmbId } from '../../../../support/user/team/utils';
import { formatModelChars2Points } from '../../../../support/wallet/usage/utils';
import type { Props as SaveChatProps } from '../../../chat/saveChat';
import {
  createWorkflowCheckpointContext,
  resolveAnsweringInterruptInputs
} from '../../../workflow/checkpoint/context';
import { dispatchWorkFlow } from '../../../workflow/dispatch';
import { createRegisterSkillScanDirectoriesAction } from '../../../workflow/dispatch/ai/agent/sub/sandbox/prepare';
import { createWorkflowResourceContext } from '../../../workflow/dispatch/context/resource';
import { getWorkflowResponseWrite } from '../../../workflow/dispatch/utils';
import {
  registerWorkflowLoopbackExecutor,
  type WorkflowRealtimeLoopbackExecutor
} from '../../../workflow/transport';
import {
  buildShutdownInterruptedFields,
  commitWorkerChatRound,
  getScheduleFailure,
  loadWorkerPersistedHistories,
  runRealtimeWorkerLifecycle,
  settleWorkerShutdownInterruption,
  tryHandoffWorkerOnShutdown,
  type RealtimeWorkerExecutionOptions
} from '../../../workflow/transport/workerRunner';
import { buildDebugRuntimeNodes } from './runtime';

const logger = getLogger(LogCategories.MODULE.AGENT_SKILLS);

/** 剥离仅用于持久化多代次替换的内部 `runId`/`runEpoch` 字段（含递归子节点），防止泄露到公开调试 SSE。 */
const stripNodeResponseRunMetadata = (
  response: ChatHistoryItemResType & { runId?: unknown; runEpoch?: unknown }
): ChatHistoryItemResType => {
  const { runId: _runId, runEpoch: _runEpoch, ...rest } = response;
  const next: ChatHistoryItemResType = { ...rest };
  for (const field of childrenResponseFields) {
    const children = response[field];
    if (Array.isArray(children) && children.length > 0) {
      next[field] = children.map(stripNodeResponseRunMetadata);
    }
  }
  return next;
};

/**
 * 执行 Skill 编辑态调试对话的 Worker 内核（生产 BullMQ 与单测 Loopback 100% 同构复用）。
 */
export const executeSkillDebugRealtimeRun = async ({
  input,
  ...runtimeOptions
}: RealtimeWorkerExecutionOptions & {
  input: WorkflowSkillDebugRunInput;
}): Promise<void> => {
  const chatSource = {
    sourceType: ChatSourceTypeEnum.skillEdit,
    sourceId: input.skillId
  };

  await runRealtimeWorkerLifecycle({
    input,
    ...chatSource,
    ...runtimeOptions,
    execute: async ({
      externalStopSignal,
      isLeaseLost,
      markFinalized,
      claimTerminalAuthority,
      generationGuard,
      stepMemoContext,
      deferStopSignalCleanup,
      reusedUsageId: activeReusedUsageId,
      onUsageIdCreated,
      tryShutdownHandoff
    }) => {
      const [runningUserInfo, modelHandle, newHistories] = await Promise.all([
        getRunningUserInfoByTmbId(input.tmbId, {
          verifyActiveAndCancellation: true,
          expectedTeamId: input.teamId,
          authPolicy: input.authPolicy
        }),
        assertAuthModels({
          actor: { teamId: input.teamId, tmbId: input.tmbId, isRoot: input.isRoot },
          modelIds: [input.modelId],
          type: ModelTypeEnum.llm
        }).then((res) => res.handle),
        loadWorkerPersistedHistories({
          ...chatSource,
          chatId: input.chatId,
          responseChatItemId: input.responseChatItemId,
          historyLimit: input.historyLimit,
          shouldFinalizePreparedRound: input.shouldFinalizePreparedRound,
          field: 'obj value memories',
          extraMessages: (input.extraMessages ?? []) as HistoricalChatItemType[]
        })
      ]);

      const { runtimeNodes, runtimeEdges } = buildDebugRuntimeNodes({
        skillId: input.skillId,
        modelId: input.modelId,
        systemPrompt: input.systemPrompt
      });

      const activeCheckpoint = input.activeCheckpoint as ChatCheckpointDomainDTO | undefined;
      const answeringInterrupt = input.answeringInterrupt as PendingInterruptEntry | undefined;
      const answeringInterrupts = resolveAnsweringInterruptInputs({
        checkpoint: activeCheckpoint,
        answeringInterrupt,
        interruptAnswers: input.interruptAnswers
      });
      const checkpointContext = createWorkflowCheckpointContext(
        activeCheckpoint
          ? {
              checkpoint: activeCheckpoint,
              answeringInterrupt,
              answeringInterrupts
            }
          : undefined
      );

      const workflowResponseWrite = getWorkflowResponseWrite({
        detail: true,
        streamResponse: true,
        id: input.chatId,
        showNodeStatus: true,
        onWrite: (item) => runtimeOptions.writer.writeSse(item)
      });

      const effectiveQuery = resolveWorkflowRunQuery(input);

      const {
        flatNodeResponses,
        assistantResponses,
        system_memories,
        durationSeconds,
        customFeedbacks,
        workflowRuntimeSummary,
        workflowSuspendResult,
        usageId: workflowUsageId,
        scheduleError,
        stopped,
        stoppedByUser
      } = await dispatchWorkFlow({
        apiVersion: 'v2',
        lang: input.requestContext.lang as localeType | undefined,
        requestOrigin: input.requestContext.requestOrigin,
        requestId: input.requestContext.requestId,
        mode: 'test',
        usageSource: UsageSourceEnum.fastgpt,
        usageId: activeReusedUsageId ?? activeCheckpoint?.usageId,
        uid: input.uid,
        runningAppInfo: {
          sourceType: ChatSourceTypeEnum.skillEdit,
          sourceId: input.skillId,
          name: input.skillName,
          teamId: input.teamId,
          tmbId: input.tmbId
        },
        runningUserInfo: {
          ...runningUserInfo,
          hasVerifiedMember: true
        },
        chatId: input.chatId,
        responseChatItemId: input.responseChatItemId,
        runtimeNodes,
        runtimeEdges,
        variables: {},
        query: removeEmptyUserInput(effectiveQuery),
        maxFileAmount: input.maxFileAmount,
        maxBytesPerFile: input.maxBytesPerFile,
        checkpointContext,
        chatConfig: {
          fileSelectConfig: skillDebugFileSelectConfig
        },
        histories: newHistories,
        stream: true,
        workflowStreamResponse: workflowResponseWrite,
        responseDetail: true,
        nodeResponseWriteConfig: {
          persistToDb: true,
          retainInMemory: true
        },
        resourceContext: createWorkflowResourceContext({
          resources: [{ type: 'model', id: input.modelId }],
          teamId: input.teamId,
          isRoot: input.isRoot
        }),
        entryModerationChecked: input.entryModerationChecked,
        authorizedFileManifest: input.authorizedFiles,
        ...(input.skillScanDirectories && input.skillScanDirectories.length > 0
          ? {
              agentSandboxPrepareActions: [
                createRegisterSkillScanDirectoriesAction(input.skillScanDirectories)
              ]
            }
          : {}),
        runId: input.runId,
        ...(deferStopSignalCleanup ? { deferStopSignalCleanup: true } : {}),
        externalStopSignal,
        stepMemoContext,
        onUsageIdCreated
      });

      const computedFlowResponses = (flatNodeResponses || []).map((item) => {
        if (item.totalPoints && item.totalPoints > 0) return item;

        if (item.model && (item.inputTokens !== undefined || item.outputTokens !== undefined)) {
          try {
            const usageModel = modelHandle.findModelData({ model: item.model });
            if (!usageModel) return item;
            const { totalPoints } = formatModelChars2Points({
              model: usageModel,
              inputTokens: item.inputTokens ?? 0,
              outputTokens: item.outputTokens ?? 0,
              cacheReadTokens: item.cacheReadTokens,
              cacheCreationTokens: item.cacheCreationTokens
            });
            if (totalPoints > 0) {
              return {
                ...item,
                totalPoints
              };
            }
          } catch (e) {
            logger.error('recompute debug points error', { error: e });
          }
        }
        return item;
      });

      computedFlowResponses.forEach((nodeResponse) => {
        workflowResponseWrite(
          workflowSseEvent.flowNodeResponse(stripNodeResponseRunMetadata(nodeResponse))
        );
      });

      await runtimeOptions.writer.fence();

      // 明确失租后跳过所有持久化回写，避免脑裂旧 Worker 覆写已接管的新轮次。
      if (isLeaseLost()) {
        return {
          terminalPayload: {
            status: 'stopped',
            responseChatItemId: input.responseChatItemId
          }
        };
      }

      if (
        await tryHandoffWorkerOnShutdown({
          stopped,
          stoppedByUser,
          tryShutdownHandoff
        })
      ) {
        return {
          handedOff: true,
          terminalPayload: {
            status: 'stopped',
            responseChatItemId: input.responseChatItemId
          }
        };
      }

      const shutdownFields = buildShutdownInterruptedFields({
        stopped,
        stoppedByUser,
        workflowRuntimeSummary
      });
      if (shutdownFields.interruptedByShutdown && Boolean(activeCheckpoint)) {
        return settleWorkerShutdownInterruption({
          input,
          ...chatSource,
          claimTerminalAuthority,
          generationGuard,
          setResult: runtimeOptions.setResult,
          markFinalized,
          partialAiValue: assistantResponses
        });
      }
      const aiResponse: AIChatItemType & { dataId?: string } = {
        dataId: input.responseChatItemId,
        obj: ChatRoleEnum.AI,
        value: assistantResponses,
        memories: system_memories,
        [DispatchNodeResponseKeyEnum.nodeResponse]: computedFlowResponses,
        customFeedbacks
      };

      const saveParams: SaveChatProps = {
        ...chatSource,
        chatId: input.chatId,
        teamId: input.teamId,
        tmbId: input.tmbId,
        nodes: [],
        appChatConfig: {},
        variables: {},
        source: ChatSourceEnum.test,
        userContent: input.userContent,
        aiContent: aiResponse,
        durationSeconds,
        workflowRuntimeSummary: shutdownFields.workflowRuntimeSummary,
        systemMetadata: { originIp: input.requestContext.originIp },
        ...(shutdownFields.metadata ? { metadata: shutdownFields.metadata } : {}),
        workflowSuspendResult,
        usageId: workflowUsageId,
        stopped,
        ...(generationGuard ? { generationGuard } : {})
      };

      if (
        !(await commitWorkerChatRound({
          claimTerminalAuthority,
          saveParams,
          activeCheckpoint,
          answeringInterrupt: answeringInterrupt ?? answeringInterrupts?.[0]?.entry,
          answeringInterrupts,
          shouldFinalizePreparedRound: input.shouldFinalizePreparedRound,
          markFinalized
        }))
      ) {
        return {
          suppressedByGenerationConflict: true,
          terminalPayload: {
            status: 'stopped',
            responseChatItemId: input.responseChatItemId
          }
        };
      }

      const failure = getScheduleFailure({ stopped, scheduleError }, input.responseChatItemId);
      if (failure) return { terminalPayload: failure };
      return {
        writeBeforeTerminal: () => {
          const stopEvent = workflowSseEvent.answerStop();
          runtimeOptions.writer.writeControlSse({
            event: SseResponseEventEnum.answer,
            data: JSON.stringify(stopEvent.data)
          });
        },
        terminalPayload: {
          status: stopped ? 'stopped' : 'completed',
          doneEvent: SseResponseEventEnum.answer,
          responseChatItemId: input.responseChatItemId
        }
      };
    }
  });
};

const skillDebugLoopbackAdapter: WorkflowRealtimeLoopbackExecutor = async (params) => {
  if (params.input.kind !== 'skillDebug') return;
  await executeSkillDebugRealtimeRun({
    ...params,
    input: params.input
  });
};

/** 幂等注册 Skill 调试对话的 Loopback 执行器。 */
export const ensureSkillDebugLoopbackRegistered = () => {
  registerWorkflowLoopbackExecutor('skillDebug', skillDebugLoopbackAdapter);
};

ensureSkillDebugLoopbackRegistered();
