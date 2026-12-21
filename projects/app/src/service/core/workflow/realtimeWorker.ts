import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { ChatCheckpointDomainDTO } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import { workflowRealtimeMQService } from '@fastgpt/dal/redis/bullmq/services/workflowRealtime';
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
import { getInteractiveContinuationMode } from '@fastgpt/global/core/workflow/template/system/interactive/constants';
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
import {
  createWorkflowCheckpointContext,
  resolveAnsweringInterruptInputs
} from '@fastgpt/service/core/workflow/checkpoint/context';
import type { AnsweringInterruptInput } from '@fastgpt/service/core/workflow/checkpoint/type';
import {
  createWorkflowHotInterruptController,
  type WorkflowHotInterruptController
} from '@fastgpt/service/core/workflow/interrupt/hotChannel';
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
  getScheduleFailure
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
  const answeringInterrupts = resolveAnsweringInterruptInputs({
    checkpoint: activeCheckpoint,
    answeringInterrupt,
    interruptAnswers: input.interruptAnswers
  });

  return {
    effectiveUserContent,
    effectiveQuery: removeEmptyUserInput(
      resolveWorkflowRunQuery({ userContent: effectiveUserContent, query: input.query })
    ),
    runtimeNodes,
    runtimeEdges: storeEdges2RuntimeEdges(edges),
    runtimeVariables,
    activeCheckpoint,
    answeringInterrupt: answeringInterrupt ?? answeringInterrupts?.[0]?.entry,
    answeringInterrupts,
    checkpointContext: createWorkflowCheckpointContext(
      activeCheckpoint
        ? { checkpoint: activeCheckpoint, answeringInterrupt, answeringInterrupts }
        : undefined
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

/** 为 appChat / appTest 共用：从当前断点筛出未回答的 submit 型兄弟待办，初始化 DB Durable Inbox 热中断控制器。 */
const initRunHotInterruptController = ({
  prepared,
  teamId,
  sourceType,
  sourceId,
  chatId,
  aiChatItemDataId,
  appVersionId,
  runId,
  enabled
}: {
  prepared: Pick<
    Awaited<ReturnType<typeof prepareAppWorkflowExecution>>,
    'activeCheckpoint' | 'checkpointContext'
  >;
  teamId: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  aiChatItemDataId: string;
  appVersionId?: string;
  runId: string;
  enabled: boolean;
}) => {
  const initialCarryoverHotInterrupts = prepared.activeCheckpoint
    ? prepared.activeCheckpoint.pendingInterrupts.filter(
        (entry) =>
          entry.priority === 1 &&
          getInteractiveContinuationMode(entry.prompt.type) === 'submit' &&
          !prepared.checkpointContext.answeringInterrupts.has(entry.interruptId)
      )
    : [];
  // 热收件箱单真相源位于 MongoDB chat_checkpoints.activeRun（零 Redis 键写入），
  // 即使流式 Redis 命中内存水位降级为本机直跑（isLocalExecution）仍可安全开启早推与热唤醒。
  return createWorkflowHotInterruptController({
    teamId,
    sourceType,
    sourceId,
    chatId,
    aiChatItemDataId,
    ...(appVersionId ? { appVersionId } : {}),
    runId,
    enabled,
    initialActiveEntries: initialCarryoverHotInterrupts,
    initialConsumedIds: Array.from(prepared.checkpointContext.answeringInterrupts.keys())
  });
};

const mergeAnsweringInterrupts = (
  coldAnswered?: readonly AnsweringInterruptInput[],
  hotAnswered?: readonly AnsweringInterruptInput[]
): AnsweringInterruptInput[] | undefined => {
  const combined = [...(coldAnswered ?? []), ...(hotAnswered ?? [])];
  return combined.length > 0 ? combined : undefined;
};

/** 执行已发布应用实时对话（`/v1/chat/completions` 与 `/v2/chat/completions`）的 Worker 内核。 */
export const executeAppChatRealtimeRun = async ({
  input,
  writer,
  setResult,
  abortSignal,
  leaseLostSignal,
  releaseLocalLease,
  isLocalExecution
}: RealtimeRunExecutionProps<WorkflowAppChatRunInput>): Promise<void> => {
  const startTime = Date.now();
  const chatSource = { sourceType: ChatSourceTypeEnum.app, sourceId: input.appId };
  let titleSender: ReturnType<typeof createGeneratedChatTitleSender> | undefined;
  let hotInterruptController: WorkflowHotInterruptController | undefined;

  await runRealtimeWorkerLifecycle({
    input,
    ...chatSource,
    writer,
    setResult,
    abortSignal,
    leaseLostSignal,
    releaseLocalLease,
    isLocalExecution,
    onCleanupBeforeError: () => {
      titleSender?.close();
      void hotInterruptController?.stopListening();
    },
    onAfterLeaseReleased: async () => {
      await hotInterruptController?.cleanup();
    },
    listenRunScopedStopSignal: input.apiVersion === 'v1',
    execute: async ({ externalStopSignal, isLeaseLost, markFinalized }) => {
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

      hotInterruptController = await initRunHotInterruptController({
        prepared,
        teamId: input.teamId,
        ...chatSource,
        chatId: input.chatId,
        aiChatItemDataId: input.responseChatItemId,
        ...(versionId ? { appVersionId: String(versionId) } : {}),
        runId: input.runId,
        enabled: input.shouldPersistChatRound && input.stream
      });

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
        usageId: prepared.activeCheckpoint?.usageId,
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
        hotInterruptController,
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
        externalStopSignal
      });

      await writer.fence();

      // 明确失租后严禁 DB 写入、用量记录、标题发帧或后置计费回调，杜绝脑裂覆盖新轮次。
      if (isLeaseLost()) {
        titleSender.close();
        return {
          terminalPayload: { status: 'stopped', responseChatItemId: input.responseChatItemId }
        };
      }

      const shutdownFields = buildShutdownInterruptedFields({
        stopped: dispatchRes.stopped,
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

      const mergedAnsweringInterrupts = mergeAnsweringInterrupts(
        prepared.answeringInterrupts,
        dispatchRes.hotAnsweredInterrupts
      );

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
        ...(mergedAnsweringInterrupts ? { answeringInterrupts: mergedAnsweringInterrupts } : {}),
        workflowSuspendResult: dispatchRes.workflowSuspendResult,
        usageId: dispatchRes.usageId,
        stopped: dispatchRes.stopped
      };

      await commitWorkerChatRound({
        saveParams,
        activeCheckpoint: prepared.activeCheckpoint,
        answeringInterrupt: prepared.answeringInterrupt,
        answeringInterrupts: mergedAnsweringInterrupts,
        shouldFinalizePreparedRound: input.shouldFinalizePreparedRound,
        markFinalized
      });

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

      const scheduleFailure = input.stream
        ? getScheduleFailure(dispatchRes, input.responseChatItemId)
        : undefined;
      const shouldStoreResultPayload =
        !input.stream || (!scheduleFailure && !input.shouldPersistChatRound && input.detail);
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
        writeBeforeTerminal:
          input.stream && !scheduleFailure
            ? () => prepared.controlResponseWrite(workflowSseEvent.answerStop())
            : undefined,
        terminalPayload: scheduleFailure ?? {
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
  isLocalExecution
}: RealtimeRunExecutionProps<WorkflowAppTestRunInput>): Promise<void> => {
  const chatSource = { sourceType: ChatSourceTypeEnum.app, sourceId: input.appId };
  let hotInterruptController: WorkflowHotInterruptController | undefined;

  await runRealtimeWorkerLifecycle({
    input,
    ...chatSource,
    writer,
    setResult,
    abortSignal,
    leaseLostSignal,
    releaseLocalLease,
    isLocalExecution,
    onCleanupBeforeError: () => {
      void hotInterruptController?.stopListening();
    },
    onAfterLeaseReleased: async () => {
      await hotInterruptController?.cleanup();
    },
    execute: async ({ externalStopSignal, isLeaseLost, markFinalized }) => {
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

      hotInterruptController = await initRunHotInterruptController({
        prepared,
        teamId: input.teamId,
        ...chatSource,
        chatId: input.chatId,
        aiChatItemDataId: input.responseChatItemId,
        runId: input.runId,
        enabled: input.shouldPersistChatRound
      });

      const dispatchRes = await dispatchWorkFlow({
        apiVersion: 'v2',
        lang: input.requestContext.lang as localeType | undefined,
        requestOrigin: input.requestContext.requestOrigin,
        requestId: input.requestContext.requestId,
        mode: 'test',
        usageSource: UsageSourceEnum.fastgpt,
        usageId: prepared.activeCheckpoint?.usageId,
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
        hotInterruptController,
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
        externalStopSignal
      });

      await writer.fence();

      if (isLeaseLost()) {
        return {
          terminalPayload: { status: 'stopped', responseChatItemId: input.responseChatItemId }
        };
      }

      const shutdownFields = buildShutdownInterruptedFields({
        stopped: dispatchRes.stopped,
        workflowRuntimeSummary: dispatchRes.workflowRuntimeSummary
      });
      const mergedAnsweringInterrupts = mergeAnsweringInterrupts(
        prepared.answeringInterrupts,
        dispatchRes.hotAnsweredInterrupts
      );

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
        ...(mergedAnsweringInterrupts ? { answeringInterrupts: mergedAnsweringInterrupts } : {}),
        workflowSuspendResult: dispatchRes.workflowSuspendResult,
        usageId: dispatchRes.usageId,
        stopped: dispatchRes.stopped
      };

      await commitWorkerChatRound({
        saveParams,
        activeCheckpoint: prepared.activeCheckpoint,
        answeringInterrupt: prepared.answeringInterrupt,
        answeringInterrupts: mergedAnsweringInterrupts,
        shouldFinalizePreparedRound: input.shouldFinalizePreparedRound,
        markFinalized
      });

      const scheduleFailure = getScheduleFailure(dispatchRes, input.responseChatItemId);
      if (scheduleFailure) return { terminalPayload: scheduleFailure };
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

/** 处理单条在线实时工作流队列任务（供 `initWorkflowRealtimeWorker` 注册与单测直调）。 */
export const processWorkflowRealtimeJob = async (job: {
  id?: string;
  data: { runId: string; epoch: number; kind: string };
}): Promise<void> => {
  const { runId, epoch } = job.data;
  const writer = new WorkflowStreamWriter({ runId, epoch });
  const input = await workflowRunPayloadStore.getInput(runId);
  if (!input) {
    logger.warn('Workflow realtime run input payload missing or expired; emitting terminal error', {
      jobId: job.id,
      runId,
      epoch,
      kind: job.data.kind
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
    return;
  }

  const setResult = (result: WorkflowRunResultPayload) => workflowRunPayloadStore.setResult(result);
  if (input.kind === 'appChat') {
    await executeAppChatRealtimeRun({ input, writer, setResult });
  } else if (input.kind === 'appTest') {
    await executeAppTestRealtimeRun({ input, writer, setResult });
  } else {
    await executeSkillDebugRealtimeRun({ input, writer, setResult });
  }
};

/** 注册 `workflowRealtime` BullMQ Worker（纳入两阶段优雅停机排空）。 */
export const initWorkflowRealtimeWorker = () =>
  workflowRealtimeMQService.getWorker(processWorkflowRealtimeJob);
