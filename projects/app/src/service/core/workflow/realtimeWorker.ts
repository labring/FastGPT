import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { ChatCheckpointDomainDTO } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import { workflowRealtimeMQService } from '@fastgpt/dal/redis/bullmq/services/workflowRealtime';
import {
  MAX_WORKFLOW_RECOVERY_EPOCHS,
  workflowRunGateStore
} from '@fastgpt/dal/redis/workflow/runGate';
import {
  resolveWorkflowRunQuery,
  workflowRunPayloadStore,
  type WorkflowAppChatRunInput,
  type WorkflowAppTestRunInput,
  type WorkflowRunInputPayload,
  type WorkflowRunResultPayload,
  type WorkflowRunUserContent
} from '@fastgpt/dal/redis/workflow/runPayload';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import { APP_SANDBOX_ENABLED_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getWorkflowToolInputsFromStoreNodes } from '@fastgpt/global/core/app/tool/workflowTool/utils';
import type { AppChatConfigType, AppResourcesType } from '@fastgpt/global/core/app/type';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import type { ChatPublishSourceType } from '@fastgpt/global/core/chat/publishSource/type';
import type { AIChatItemType, HistoricalChatItemType } from '@fastgpt/global/core/chat/type';
import {
  removeEmptyUserInput,
  stripModerationRecordsFromNodeResponses
} from '@fastgpt/global/core/chat/utils';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import {
  getWorkflowEntryNodeIds,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import type { StoreEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { getUsageSourceByAuthType } from '@fastgpt/global/support/wallet/usage/tools';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { getWorkflowShutdownSignal } from '@fastgpt/service/common/system/abort';
import { executeSkillDebugRealtimeRun } from '@fastgpt/service/core/ai/skill/debugChat/worker';
import { appRecordService } from '@fastgpt/service/core/app/record/service';
import {
  serverGetWorkflowToolRunUserQuery,
  updateWorkflowToolInputByVariables
} from '@fastgpt/service/core/app/tool/workflowTool/utils';
import { getAppVersionById } from '@fastgpt/service/core/app/version/controller';
import type { Props as SaveChatProps } from '@fastgpt/service/core/chat/saveChat';
import {
  createGeneratedChatTitleSender,
  syncGeneratedChatTitleFromUserContent
} from '@fastgpt/service/core/chat/title';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';
import { getWorkflowResponseWrite } from '@fastgpt/service/core/workflow/dispatch/utils';
import { WorkflowStreamWriter } from '@fastgpt/service/core/workflow/stream/writer';
import {
  registerWorkflowLoopbackExecutor,
  type WorkflowRealtimeLoopbackExecutor
} from '@fastgpt/service/core/workflow/transport';
import { getWorkflowServiceUnavailableI18nMessage } from '@fastgpt/service/core/workflow/transport/errors';
import {
  buildShutdownInterruptedFields,
  commitWorkerChatRound,
  loadWorkerPersistedHistories,
  runRealtimeWorkerLifecycle,
  settleRedlineInterruptedRealtimeRun
} from '@fastgpt/service/core/workflow/transport/workerRunner';
import { updateApiKeyUsageById } from '@fastgpt/service/support/openapi/tools';
import { addOutLinkUsage, pushResult2Remote } from '@fastgpt/service/support/outLink/tools';
import { getRunningUserInfoByTmbId } from '@fastgpt/service/support/user/team/utils';
import {
  getWorkflowFinalResponseData,
  getWorkflowFinalResponseError,
  shouldRetainWorkflowNodeResponses
} from './nodeResponse';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);

type RealtimeRunExecutionProps<T extends WorkflowAppChatRunInput | WorkflowAppTestRunInput> = {
  input: T;
  writer: WorkflowStreamWriter;
  setResult: (result: WorkflowRunResultPayload) => Promise<void>;
  abortSignal?: AbortSignal;
  leaseLostSignal?: AbortSignal;
  releaseLocalLease?: () => Promise<void> | void;
  isLocalExecution?: boolean;
  isRecovery?: boolean;
  ownsRunGate?: boolean;
  reusedUsageId?: string;
};

/** 公共应用工作流运行态准备（`appChat` 与 `appTest` 共享）：还原插件输入、构造运行时节点/边/写流器与断点上下文。 */
const prepareAppWorkflowExecution = ({
  isPlugin,
  nodes,
  edges,
  input,
  writer,
  detail,
  stream,
  showRunningStatus
}: {
  isPlugin: boolean;
  nodes: StoreNodeItemType[];
  edges: StoreEdgeItemType[];
  input: WorkflowAppChatRunInput | WorkflowAppTestRunInput;
  writer: WorkflowStreamWriter;
  detail: boolean;
  stream: boolean;
  showRunningStatus: boolean;
}) => {
  const effectiveUserContent: WorkflowRunUserContent =
    isPlugin && !input.userContent.value.some((item) => item.text?.content !== undefined)
      ? {
          ...input.userContent,
          // 与 runtimePrompt2ChatsValue 一致：文件项在前，序列化工具表单文本在后
          value: [
            ...input.userContent.value,
            ...serverGetWorkflowToolRunUserQuery({
              pluginInputs: getWorkflowToolInputsFromStoreNodes(nodes),
              variables: input.pluginInputVariables ?? input.variables,
              files: []
            }).value
          ]
        }
      : input.userContent;

  let runtimeNodes = storeNodes2RuntimeNodes(nodes, getWorkflowEntryNodeIds(nodes));
  let runtimeVariables: Record<string, any> = { ...input.variables };
  if (isPlugin) {
    runtimeNodes = updateWorkflowToolInputByVariables({
      nodes: runtimeNodes,
      variables: input.pluginInputVariables ?? input.variables,
      inputFormat: 'legacyForm'
    });
    runtimeVariables = {};
  }

  const activeCheckpoint = input.activeCheckpoint as ChatCheckpointDomainDTO | undefined;
  const answeringInterrupt = input.answeringInterrupt as PendingInterruptEntry | undefined;

  return {
    effectiveUserContent,
    effectiveQuery: removeEmptyUserInput(
      resolveWorkflowRunQuery({ userContent: effectiveUserContent, query: input.query })
    ),
    runtimeNodes,
    runtimeEdges: storeEdges2RuntimeEdges(edges),
    runtimeVariables,
    activeCheckpoint,
    answeringInterrupt,
    checkpointContext: createWorkflowCheckpointContext(
      activeCheckpoint ? { checkpoint: activeCheckpoint, answeringInterrupt } : undefined
    ),
    workflowResponseWrite: getWorkflowResponseWrite({
      detail,
      streamResponse: stream,
      id: input.chatId,
      showNodeStatus: showRunningStatus,
      onWrite: (item) => writer.writeSse(item)
    }),
    controlResponseWrite: getWorkflowResponseWrite({
      detail,
      streamResponse: stream,
      id: input.chatId,
      showNodeStatus: showRunningStatus,
      onWrite: (item) => writer.writeControlSse(item)
    })
  };
};

/** 执行已发布应用实时对话（`/v1/chat/completions` 与 `/v2/chat/completions`）的 Worker 内核。 */
export const executeAppChatRealtimeRun = async ({
  input,
  writer,
  setResult,
  abortSignal,
  leaseLostSignal,
  releaseLocalLease,
  isLocalExecution,
  isRecovery,
  ownsRunGate,
  reusedUsageId
}: RealtimeRunExecutionProps<WorkflowAppChatRunInput>): Promise<void> => {
  const startTime = Date.now();
  const chatSource = { sourceType: ChatSourceTypeEnum.app, sourceId: input.appId };
  let titleSender: ReturnType<typeof createGeneratedChatTitleSender> | undefined;

  await runRealtimeWorkerLifecycle({
    input,
    ...chatSource,
    writer,
    setResult,
    abortSignal,
    leaseLostSignal,
    releaseLocalLease,
    isLocalExecution,
    isRecovery,
    ownsRunGate,
    reusedUsageId,
    onCleanupBeforeError: () => titleSender?.close(),
    listenRunScopedStopSignal: input.apiVersion === 'v1',
    execute: async ({
      externalStopSignal,
      isLeaseLost,
      markFinalized,
      claimTerminalAuthority,
      generationGuard,
      stepMemoContext,
      reusedUsageId: activeReusedUsageId,
      onUsageIdCreated,
      tryShutdownHandoff
    }) => {
      const app = await injectRepo(AppRepoToken).findById({ id: input.appId });
      if (!app) throw new Error(`App not found: ${input.appId}`);

      const [workflowVersion, runningUserInfo, newHistories] = await Promise.all([
        getAppVersionById({ appId: input.appId, versionId: input.appVersionId, app }),
        getRunningUserInfoByTmbId(input.tmbId, {
          verifyActiveAndCancellation: true,
          expectedTeamId: input.teamId,
          authPolicy: input.authPolicy
        }),
        loadWorkerPersistedHistories({
          ...chatSource,
          chatId: input.chatId,
          responseChatItemId: input.responseChatItemId,
          historyLimit: input.historyLimit,
          shouldFinalizePreparedRound: input.shouldFinalizePreparedRound,
          field: 'obj value memories nodeOutputs',
          extraMessages: (input.extraMessages ?? []) as HistoricalChatItemType[]
        })
      ]);

      const { versionId, nodes, edges, chatConfig, resources } = workflowVersion;
      const prepared = prepareAppWorkflowExecution({
        isPlugin: app.type === AppTypeEnum.workflowTool,
        nodes,
        edges,
        input,
        writer,
        detail: input.detail,
        stream: input.stream,
        showRunningStatus: input.showRunningStatus
      });

      const titleGeneration =
        input.shouldGenerateTitle && input.shouldPersistChatRound
          ? syncGeneratedChatTitleFromUserContent({
              ...chatSource,
              chatId: input.chatId,
              teamId: input.teamId,
              userContent: prepared.effectiveUserContent,
              shouldGenerateTitle: true,
              fixedTitle: input.fixedTitle,
              locale: input.requestContext.lang as localeType | undefined
            })
          : undefined;

      titleSender = createGeneratedChatTitleSender({
        titleGeneration,
        stream: input.stream,
        detail: input.detail,
        writeChatTitle: (payload) => prepared.controlResponseWrite(payload)
      });
      if (input.stream) void titleSender.start();

      const shouldCollectFinalResponseData = shouldRetainWorkflowNodeResponses({
        apiVersion: input.apiVersion,
        stream: input.stream,
        detail: input.detail,
        isShare: Boolean(input.shareId)
      });
      const needFlowResponsesInMemory =
        shouldCollectFinalResponseData &&
        (!input.stream || !input.shouldPersistChatRound || Boolean(input.shareId));

      const dispatchRes = await dispatchWorkFlow({
        apiVersion: input.apiVersion,
        lang: input.requestContext.lang as localeType | undefined,
        requestOrigin: input.requestContext.requestOrigin,
        requestId: input.requestContext.requestId,
        mode: 'chat',
        usageSource: getUsageSourceByAuthType({
          shareId: input.shareId,
          authType: input.authType as `${AuthUserTypeEnum}`
        }),
        usageId: activeReusedUsageId ?? prepared.activeCheckpoint?.usageId,
        runningAppInfo: {
          ...chatSource,
          name: app.name,
          teamId: String(app.teamId),
          tmbId: String(app.tmbId)
        },
        runningUserInfo: {
          ...runningUserInfo,
          ...(input.hasVerifiedMember && !input.isAnonymousVisitor
            ? { hasVerifiedMember: true }
            : {}),
          ...(input.isAnonymousVisitor ? { isAnonymousVisitor: true } : {})
        },
        uid: input.uid,
        chatId: input.chatId,
        responseChatItemId: input.responseChatItemId,
        runtimeNodes: prepared.runtimeNodes,
        runtimeEdges: prepared.runtimeEdges,
        variables: prepared.runtimeVariables,
        query: prepared.effectiveQuery,
        maxFileAmount: input.maxFileAmount,
        maxBytesPerFile: input.maxBytesPerFile,
        checkpointContext: prepared.checkpointContext,
        chatConfig,
        resourceContext: createWorkflowResourceContext({ resources, teamId: input.teamId }),
        histories: newHistories,
        stream: input.stream,
        retainDatasetCite: input.workflowRetainDatasetCite,
        workflowStreamResponse: prepared.workflowResponseWrite,
        ...(input.apiVersion === 'v2'
          ? { responseAllData: input.responseAllData, responseDetail: input.showCite }
          : {}),
        nodeResponseWriteConfig: {
          persistToDb: input.shouldPersistChatRound,
          retainInMemory: needFlowResponsesInMemory
        },
        entryModerationChecked: input.entryModerationChecked,
        authorizedFileManifest: input.authorizedFiles,
        runId: input.runId,
        externalStopSignal,
        stepMemoContext,
        onUsageIdCreated,
        runAnchorTime: input.enqueuedAt
      });

      await writer.fence();

      // 明确失租后严禁 DB 写入、用量记录、标题发帧或后置计费回调，杜绝脑裂覆盖新轮次。
      if (isLeaseLost()) {
        titleSender.close();
        return {
          terminalPayload: { status: 'stopped', responseChatItemId: input.responseChatItemId }
        };
      }

      if (
        dispatchRes.stopped &&
        !dispatchRes.stoppedByUser &&
        getWorkflowShutdownSignal().aborted &&
        (await tryShutdownHandoff())
      ) {
        titleSender.close();
        return {
          handedOff: true,
          terminalPayload: { status: 'stopped', responseChatItemId: input.responseChatItemId }
        };
      }

      const shutdownFields = buildShutdownInterruptedFields({
        stopped: dispatchRes.stopped,
        stoppedByUser: dispatchRes.stoppedByUser,
        metadata: input.metadata,
        workflowRuntimeSummary: dispatchRes.workflowRuntimeSummary
      });
      const aiResponse: AIChatItemType & { dataId?: string } = {
        dataId: input.responseChatItemId,
        obj: ChatRoleEnum.AI,
        value: dispatchRes.assistantResponses,
        memories: dispatchRes.system_memories,
        customFeedbacks: dispatchRes.customFeedbacks
      };

      const saveParams: SaveChatProps = {
        ...chatSource,
        chatId: input.chatId,
        versionId,
        teamId: input.teamId,
        tmbId: input.tmbId,
        nodes,
        appChatConfig: chatConfig,
        variables: dispatchRes.newVariables,
        outLinkUid: input.outLinkUid,
        source: input.source as `${ChatSourceEnum}`,
        publishSource: input.publishSource as ChatPublishSourceType | undefined,
        sourceName: input.sourceName,
        userContent: prepared.effectiveUserContent,
        aiContent: aiResponse,
        metadata: shutdownFields.metadata,
        systemMetadata: { originIp: input.requestContext.originIp },
        durationSeconds: dispatchRes.durationSeconds,
        workflowRuntimeSummary: shutdownFields.workflowRuntimeSummary,
        workflowSuspendResult: dispatchRes.workflowSuspendResult,
        usageId: dispatchRes.usageId,
        stopped: dispatchRes.stopped,
        ...(generationGuard ? { generationGuard } : {})
      };

      if (!(await claimTerminalAuthority())) {
        titleSender.close();
        return {
          suppressedByGenerationConflict: true,
          terminalPayload: { status: 'stopped', responseChatItemId: input.responseChatItemId }
        };
      }

      const committed = await commitWorkerChatRound({
        saveParams,
        activeCheckpoint: prepared.activeCheckpoint,
        answeringInterrupt: prepared.answeringInterrupt,
        shouldFinalizePreparedRound: input.shouldFinalizePreparedRound,
        markFinalized
      });
      if (!committed) {
        titleSender.close();
        return {
          suppressedByGenerationConflict: true,
          terminalPayload: { status: 'stopped', responseChatItemId: input.responseChatItemId }
        };
      }

      if (!input.shareId && input.source === ChatSourceEnum.online) {
        await appRecordService.recordUsage({
          appId: String(app._id),
          tmbId: input.tmbId,
          teamId: input.teamId
        });
      }

      logger.info(`completions running time: ${(Date.now() - startTime) / 1000}s`);

      const finalResponseData = getWorkflowFinalResponseData({
        flatNodeResponses: dispatchRes.flatNodeResponses,
        shouldCollect: needFlowResponsesInMemory
      });
      const finalError = getWorkflowFinalResponseError({
        workflowRuntimeSummary: saveParams.workflowRuntimeSummary,
        finalResponseData
      });
      const finalErrorText =
        typeof finalError === 'string' && finalError.length > 0 ? finalError : undefined;

      let generatedTitle: string | undefined;
      if (input.stream) {
        if (!dispatchRes.stopped) await titleSender.send();
      } else {
        generatedTitle = dispatchRes.stopped ? undefined : await titleSender.send();
      }
      titleSender.close();

      const shouldStoreResultPayload =
        !input.stream || (!input.shouldPersistChatRound && input.detail);
      if (shouldStoreResultPayload) {
        await setResult({
          runId: input.runId,
          epoch: input.epoch,
          status: dispatchRes.stopped ? 'stopped' : 'completed',
          assistantResponses: dispatchRes.assistantResponses,
          newVariables: dispatchRes.newVariables,
          ...(generatedTitle !== undefined ? { generatedTitle } : {}),
          ...(finalError !== undefined ? { finalError } : {}),
          ...(needFlowResponsesInMemory ? { flowResponses: finalResponseData } : {}),
          durationSeconds: dispatchRes.durationSeconds,
          stopped: Boolean(dispatchRes.stopped)
        });
      }

      const totalPoints = dispatchRes.flowUsages.reduce(
        (sum, item) => sum + (item.totalPoints || 0),
        0
      );
      return {
        writeBeforeTerminal: input.stream
          ? () => prepared.controlResponseWrite(workflowSseEvent.answerStop())
          : undefined,
        terminalPayload: {
          status: dispatchRes.stopped ? 'stopped' : 'completed',
          doneEvent: input.detail ? SseResponseEventEnum.answer : undefined,
          ...(finalErrorText !== undefined ? { finalError: finalErrorText } : {}),
          hasResultPayload: shouldStoreResultPayload,
          shouldBackfillFlowResponses: input.stream && input.apiVersion === 'v1' && input.detail,
          responseChatItemId: input.responseChatItemId
        },
        afterFinish: () => {
          if (input.shareId) {
            pushResult2Remote({
              outLinkUid: input.outLinkUid,
              shareId: input.shareId,
              appName: app.name,
              flowResponses: stripModerationRecordsFromNodeResponses(finalResponseData),
              chatId: input.chatId
            });
            void Promise.resolve(addOutLinkUsage({ shareId: input.shareId, totalPoints })).catch(
              () => undefined
            );
          }
          if (input.apiKeyId) {
            updateApiKeyUsageById({ apiKeyId: input.apiKeyId, totalPoints });
          }
        }
      };
    }
  });
};

/** 执行编辑器临时草稿测试（`chatTest`）的 Worker 内核。 */
export const executeAppTestRealtimeRun = async ({
  input,
  writer,
  setResult,
  abortSignal,
  leaseLostSignal,
  releaseLocalLease,
  isLocalExecution,
  isRecovery,
  ownsRunGate,
  reusedUsageId
}: RealtimeRunExecutionProps<WorkflowAppTestRunInput>): Promise<void> => {
  const chatSource = { sourceType: ChatSourceTypeEnum.app, sourceId: input.appId };

  await runRealtimeWorkerLifecycle({
    input,
    ...chatSource,
    writer,
    setResult,
    abortSignal,
    leaseLostSignal,
    releaseLocalLease,
    isLocalExecution,
    isRecovery,
    ownsRunGate,
    reusedUsageId,
    execute: async ({
      externalStopSignal,
      isLeaseLost,
      markFinalized,
      claimTerminalAuthority,
      generationGuard,
      stepMemoContext,
      reusedUsageId: activeReusedUsageId,
      onUsageIdCreated,
      tryShutdownHandoff
    }) => {
      const app = await injectRepo(AppRepoToken).findById({ id: input.appId });
      if (!app) throw new Error(`App not found: ${input.appId}`);

      const [runningUserInfo, newHistories] = await Promise.all([
        getRunningUserInfoByTmbId(input.tmbId, {
          verifyActiveAndCancellation: true,
          expectedTeamId: input.teamId,
          authPolicy: input.authPolicy
        }),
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

      const nodes = input.nodes as StoreNodeItemType[];
      const edges = input.edges as StoreEdgeItemType[];
      const chatConfig = input.chatConfig as AppChatConfigType;
      const resources = input.resources as AppResourcesType;
      const prepared = prepareAppWorkflowExecution({
        isPlugin: app.type === AppTypeEnum.workflowTool,
        nodes,
        edges,
        input,
        writer,
        detail: true,
        stream: true,
        showRunningStatus: true
      });

      const dispatchRes = await dispatchWorkFlow({
        apiVersion: 'v2',
        lang: input.requestContext.lang as localeType | undefined,
        requestOrigin: input.requestContext.requestOrigin,
        requestId: input.requestContext.requestId,
        mode: 'test',
        usageSource: UsageSourceEnum.fastgpt,
        usageId: activeReusedUsageId ?? prepared.activeCheckpoint?.usageId,
        uid: input.uid,
        runningAppInfo: {
          ...chatSource,
          name: input.appName,
          teamId: String(app.teamId),
          tmbId: String(app.tmbId)
        },
        runningUserInfo: { ...runningUserInfo, hasVerifiedMember: true },
        chatId: input.chatId,
        responseChatItemId: input.responseChatItemId,
        runtimeNodes: prepared.runtimeNodes,
        runtimeEdges: prepared.runtimeEdges,
        variables: prepared.runtimeVariables,
        query: prepared.effectiveQuery,
        maxFileAmount: input.maxFileAmount,
        maxBytesPerFile: input.maxBytesPerFile,
        checkpointContext: prepared.checkpointContext,
        chatConfig,
        histories: newHistories,
        stream: true,
        workflowStreamResponse: prepared.workflowResponseWrite,
        responseDetail: true,
        nodeResponseWriteConfig: {
          persistToDb: input.shouldPersistChatRound,
          retainInMemory: false
        },
        resourceContext: createWorkflowResourceContext({
          resources,
          teamId: input.teamId,
          isRoot: input.isRoot
        }),
        entryModerationChecked: input.entryModerationChecked,
        authorizedFileManifest: input.authorizedFiles,
        runId: input.runId,
        externalStopSignal,
        stepMemoContext,
        onUsageIdCreated,
        runAnchorTime: input.enqueuedAt
      });

      await writer.fence();

      if (isLeaseLost()) {
        return {
          terminalPayload: { status: 'stopped', responseChatItemId: input.responseChatItemId }
        };
      }

      if (
        dispatchRes.stopped &&
        !dispatchRes.stoppedByUser &&
        getWorkflowShutdownSignal().aborted &&
        (await tryShutdownHandoff())
      ) {
        return {
          handedOff: true,
          terminalPayload: { status: 'stopped', responseChatItemId: input.responseChatItemId }
        };
      }

      const shutdownFields = buildShutdownInterruptedFields({
        stopped: dispatchRes.stopped,
        stoppedByUser: dispatchRes.stoppedByUser,
        workflowRuntimeSummary: dispatchRes.workflowRuntimeSummary
      });
      const saveParams: SaveChatProps = {
        ...chatSource,
        chatId: input.chatId,
        teamId: input.teamId,
        tmbId: input.tmbId,
        nodes,
        appChatConfig: chatConfig,
        variables: dispatchRes.newVariables,
        source: ChatSourceEnum.test,
        sourceName: input.appName || '',
        userContent: prepared.effectiveUserContent,
        aiContent: {
          dataId: input.responseChatItemId,
          obj: ChatRoleEnum.AI,
          value: dispatchRes.assistantResponses,
          memories: dispatchRes.system_memories,
          customFeedbacks: dispatchRes.customFeedbacks
        },
        durationSeconds: dispatchRes.durationSeconds,
        systemMetadata: {
          originIp: input.requestContext.originIp,
          [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: input.appSandboxEnabled
        },
        ...(shutdownFields.metadata ? { metadata: shutdownFields.metadata } : {}),
        workflowRuntimeSummary: shutdownFields.workflowRuntimeSummary,
        workflowSuspendResult: dispatchRes.workflowSuspendResult,
        usageId: dispatchRes.usageId,
        stopped: dispatchRes.stopped,
        ...(generationGuard ? { generationGuard } : {})
      };

      if (!(await claimTerminalAuthority())) {
        return {
          suppressedByGenerationConflict: true,
          terminalPayload: { status: 'stopped', responseChatItemId: input.responseChatItemId }
        };
      }

      const committed = await commitWorkerChatRound({
        saveParams,
        activeCheckpoint: prepared.activeCheckpoint,
        answeringInterrupt: prepared.answeringInterrupt,
        shouldFinalizePreparedRound: input.shouldFinalizePreparedRound,
        markFinalized
      });
      if (!committed) {
        return {
          suppressedByGenerationConflict: true,
          terminalPayload: { status: 'stopped', responseChatItemId: input.responseChatItemId }
        };
      }

      return {
        writeBeforeTerminal: () => prepared.controlResponseWrite(workflowSseEvent.answerStop()),
        terminalPayload: {
          status: dispatchRes.stopped ? 'stopped' : 'completed',
          doneEvent: SseResponseEventEnum.answer,
          responseChatItemId: input.responseChatItemId
        }
      };
    }
  });
};

const appChatLoopbackAdapter: WorkflowRealtimeLoopbackExecutor = async (params) => {
  if (params.input.kind !== 'appChat') return;
  await executeAppChatRealtimeRun({
    ...params,
    input: params.input as Extract<WorkflowRunInputPayload, { kind: 'appChat' }>
  });
};

const appTestLoopbackAdapter: WorkflowRealtimeLoopbackExecutor = async (params) => {
  if (params.input.kind !== 'appTest') return;
  await executeAppTestRealtimeRun({
    ...params,
    input: params.input as Extract<WorkflowRunInputPayload, { kind: 'appTest' }>
  });
};

/** 幂等注册线上对话与草稿测试的本机/Loopback 执行器。 */
export const ensureAppWorkflowLoopbackRegistered = () => {
  registerWorkflowLoopbackExecutor('appChat', appChatLoopbackAdapter);
  registerWorkflowLoopbackExecutor('appTest', appTestLoopbackAdapter);
};

ensureAppWorkflowLoopbackRegistered();

const resolveRealtimeInputSource = (
  input: WorkflowRunInputPayload
): { sourceType: ChatSourceTypeEnum; sourceId: string } =>
  input.kind === 'skillDebug'
    ? { sourceType: ChatSourceTypeEnum.skillEdit, sourceId: input.skillId }
    : { sourceType: ChatSourceTypeEnum.app, sourceId: input.appId };

const createGateAwareStreamWriter = ({ runId, epoch }: { runId: string; epoch: number }) =>
  new WorkflowStreamWriter({
    runId,
    epoch,
    onBeforeFirstVisibleStreamWrite: async () => {
      // 严守 fail-closed：主 Redis 未确认置位 `hasEmittedVisibleStream = 1` 时必须抛错阻断可见流帧下发。
      const marked = await workflowRunGateStore.markVisibleStreamEmitted({ runId, epoch });
      if (!marked) {
        throw new Error(
          `Failed to mark visible stream gate in primary Redis (runId=${runId}, epoch=${epoch})`
        );
      }
    }
  });

const setWorkflowRealtimeResult = (result: WorkflowRunResultPayload) =>
  workflowRunPayloadStore.setResult(result);

const loadRealtimeInputOrEmitError = async (job: {
  id?: string;
  data: { runId: string; epoch: number; kind: string };
}): Promise<WorkflowRunInputPayload | undefined> => {
  const { runId, epoch, kind } = job.data;
  const input = await workflowRunPayloadStore.getInput(runId);
  if (input) return input;

  const writer = new WorkflowStreamWriter({ runId, epoch });
  logger.warn('Workflow realtime run input payload missing or expired; emitting terminal error', {
    jobId: job.id,
    runId,
    epoch,
    kind
  });
  await writer.finish({
    status: 'error',
    error: {
      code: 500,
      httpStatus: 500,
      statusText: 'error',
      message: getWorkflowServiceUnavailableI18nMessage('queue_timeout')
    }
  });
  return undefined;
};

const dispatchRealtimeInput = async ({
  effectiveInput,
  isRecovery,
  ownsRunGate,
  reusedUsageId
}: {
  effectiveInput: WorkflowRunInputPayload;
  isRecovery: boolean;
  ownsRunGate: boolean;
  reusedUsageId?: string;
}) => {
  const writer = ownsRunGate
    ? createGateAwareStreamWriter({
        runId: effectiveInput.runId,
        epoch: effectiveInput.epoch
      })
    : new WorkflowStreamWriter({
        runId: effectiveInput.runId,
        epoch: effectiveInput.epoch
      });
  const common = {
    writer,
    setResult: setWorkflowRealtimeResult,
    isRecovery,
    ownsRunGate,
    reusedUsageId
  };
  if (effectiveInput.kind === 'appChat') {
    await executeAppChatRealtimeRun({ input: effectiveInput, ...common });
  } else if (effectiveInput.kind === 'appTest') {
    await executeAppTestRealtimeRun({ input: effectiveInput, ...common });
  } else {
    await executeSkillDebugRealtimeRun({ input: effectiveInput, ...common });
  }
};

/**
 * 处理单条在线实时工作流队列任务（供 `initWorkflowRealtimeWorker` 注册与单测直调）：
 * - 首次 `epoch = 1` 运行原子初始化 `wf:gate:{runId}`；
 * - 停机交接重投（`job.data.epoch > 1`）与硬崩 stall 重投（`wf:gate:{runId}` 已存在或 `attemptsStarted > 1`）
 *   统一进入 `claimTakeoverEpoch` 双闸门裁决：安全则推进 `epoch + 1` 自动续跑，命中红线则 CAS 落 `interrupted`
 *   保留已过审半截 → 释租 → 推终止帧解锁前端。
 */
export const processWorkflowRealtimeJob = async (job: {
  id?: string;
  attemptsStarted?: number;
  data: { runId: string; epoch: number; kind: string };
}): Promise<void> => {
  const { runId, epoch } = job.data;
  const input = await loadRealtimeInputOrEmitError(job);
  if (!input) return;

  const attemptsStarted = Math.max(1, job.attemptsStarted ?? 1);
  const isTakeover = epoch > 1 || attemptsStarted > 1;

  if (!isTakeover) {
    // 严守 fail-closed：主 Redis 初始化异常向上抛出，不伪造初始化成功；
    // 返回 false 表示并发/重复投递命中已初始化的 epoch=1，直接按 stale_epoch 退出绝不抢占健康执行。
    const initialized = await workflowRunGateStore.initGate({
      runId,
      epoch: 1,
      leaseExpectedValue: input.lease?.expectedValue ?? '',
      usageId: (input.activeCheckpoint as ChatCheckpointDomainDTO | undefined)?.usageId ?? ''
    });
    if (!initialized) {
      logger.info('Workflow realtime epoch=1 skipped due to duplicate concurrent delivery', {
        jobId: job.id,
        runId,
        epoch
      });
      return;
    }
    await dispatchRealtimeInput({
      effectiveInput: { ...input, epoch: 1 },
      isRecovery: false,
      ownsRunGate: true
    });
    return;
  }

  // 严格按当前任务自身授权代次推导源代次与目标代次，绝不按 `existingGate.epoch + 1` 盲推进：
  // - 优雅停机交接 job(epoch=2, attemptsStarted=1)：expectedFromEpoch=1, targetEpoch=2；
  // - BullMQ stall 重投 job(epoch=1, attemptsStarted=2)：expectedFromEpoch=1, targetEpoch=2；
  //   若此前交接 job_2 已推进至 epoch=2，则迟到 stall 的 job_1 在 Lua 校验 `curEpoch(2) == 1` 失败返回 stale_epoch 零误杀。
  const expectedFromEpoch = attemptsStarted > 1 ? epoch + (attemptsStarted - 2) : epoch - 1;
  const targetEpoch = expectedFromEpoch + 1;
  const claim = await workflowRunGateStore.claimTakeoverEpoch({
    runId,
    expectedFromEpoch,
    targetEpoch,
    maxEpochs: MAX_WORKFLOW_RECOVERY_EPOCHS
  });

  if (claim.decision === 'stale_epoch') {
    logger.info('Workflow realtime takeover skipped due to stale epoch', {
      jobId: job.id,
      runId,
      jobEpoch: epoch,
      expectedFromEpoch,
      targetEpoch,
      activeEpoch: claim.epoch
    });
    return;
  }

  if (claim.decision === 'resume') {
    const effectiveInput: WorkflowRunInputPayload = {
      ...input,
      epoch: claim.epoch,
      ...(input.lease && claim.gate?.leaseExpectedValue
        ? {
            lease: {
              ...input.lease,
              expectedValue: claim.gate.leaseExpectedValue
            }
          }
        : {})
    };
    await dispatchRealtimeInput({
      effectiveInput,
      isRecovery: true,
      ownsRunGate: true,
      reusedUsageId: claim.gate?.usageId
    });
    return;
  }

  // 红线拦截或滚动窗口缺失闸门：统一经 epoch CAS 落盘 interrupted + 释租 + 推送终止帧解锁前端。
  const { sourceType, sourceId } = resolveRealtimeInputSource(input);
  await settleRedlineInterruptedRealtimeRun({
    input,
    sourceType,
    sourceId,
    effectiveEpoch: claim.epoch,
    previousEpoch: expectedFromEpoch,
    reason: claim.reason,
    gate: claim.gate,
    setResult: setWorkflowRealtimeResult
  });
};

/**
 * 滚动升级兼容排空处理器：消费阶段一旧队列 `workflowRealtime` 中由旧版 Pod 入队的剩余任务（禁接管与双闸门，
 * 与 `workflowRealtimeV2` 物理隔离，避免旧版 Worker 误消费新版停机交接/stall 续跑任务）。
 */
export const processLegacyWorkflowRealtimeJob = async (job: {
  id?: string;
  data: { runId: string; epoch: number; kind: string };
}): Promise<void> => {
  const input = await loadRealtimeInputOrEmitError(job);
  if (!input) return;

  await dispatchRealtimeInput({
    effectiveInput: { ...input, epoch: job.data.epoch },
    isRecovery: false,
    ownsRunGate: false
  });
};

/** 注册阶段二 `workflowRealtimeV2` 主 Worker 与阶段一 `workflowRealtime` 滚动排空 Worker（纳入两阶段优雅停机排空）。 */
export const initWorkflowRealtimeWorker = () => {
  workflowRealtimeMQService.getLegacyDrainWorker(processLegacyWorkflowRealtimeJob);
  return workflowRealtimeMQService.getWorker(processWorkflowRealtimeJob);
};
