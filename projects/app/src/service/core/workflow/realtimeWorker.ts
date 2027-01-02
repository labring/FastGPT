import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { ChatCheckpointDomainDTO } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { workflowRealtimeMQService } from '@fastgpt/dal/redis/bullmq/services/workflowRealtime';
import {
  MAX_WORKFLOW_RECOVERY_EPOCHS,
  workflowRunStateStore,
  type WorkflowRunRecoveryTrigger
} from '@fastgpt/dal/redis/workflow/runState';
import {
  resolveWorkflowRunQuery,
  WORKFLOW_RUN_RESULT_MAX_BYTES,
  workflowRunPayloadStore,
  type WorkflowAppChatRunInput,
  type WorkflowAppTestRunInput,
  type WorkflowRunInputPayload,
  type WorkflowRunResultPayload,
  type WorkflowRunUserContent
} from '@fastgpt/dal/redis/workflow/runPayload';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import {
  APP_SANDBOX_ENABLED_CHAT_METADATA_KEY,
  SANDBOX_USER_ID_CHAT_METADATA_KEY
} from '@fastgpt/global/core/ai/sandbox/constants';
import { resolveAppSandboxUserId } from '@fastgpt/service/core/ai/sandbox/utils/id';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getWorkflowToolInputsFromStoreNodes } from '@fastgpt/global/core/app/tool/workflowTool/utils';
import type { AppChatConfigType, AppResourcesType } from '@fastgpt/global/core/app/type';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum,
  isSkipSaveChatId
} from '@fastgpt/global/core/chat/constants';
import type { ChatPublishSourceType } from '@fastgpt/global/core/chat/publishSource/type';
import type {
  AIChatItemType,
  ChatHistoryItemResType,
  HistoricalChatItemType
} from '@fastgpt/global/core/chat/type';
import {
  removeEmptyUserInput,
  stripModerationRecordsFromNodeResponses
} from '@fastgpt/global/core/chat/utils';
import { sanitizeNodeResponseQuotes } from '@fastgpt/service/core/chat/responseProjection';
import {
  getChildrenResponses,
  selectEffectiveNodeResponseRows
} from '@fastgpt/global/core/chat/utils/mergeNode';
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
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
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
import { renewChatGenerationLeaseByToken } from '@fastgpt/service/core/chat/generationLease';
import { composeNodeResponseDetail } from '@fastgpt/service/core/chat/nodeResponseStorage';
import { hydrateNodeResponseRows } from '@fastgpt/service/core/chat/offload';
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
import { shouldWorkflowStop } from '@fastgpt/service/core/chat/stop';
import { resolveWorkflowEpochJobEntry } from '@fastgpt/service/core/workflow/transport/recovery';
import {
  buildShutdownInterruptedFields,
  canUsePersistedChatEpochRecovery,
  commitWorkerChatRound,
  loadWorkerPersistedHistories,
  runRealtimeWorkerLifecycle,
  getScheduleFailure,
  settleInterruptedRealtimeRun,
  settleWorkerShutdownInterruption,
  tryHandoffWorkerOnShutdown,
  type RealtimeWorkerExecutionOptions
} from '@fastgpt/service/core/workflow/transport/workerRunner';
import { updateApiKeyUsageById } from '@fastgpt/service/support/openapi/tools';
import { addOutLinkUsage, pushResult2Remote } from '@fastgpt/service/support/outLink/tools';
import { getRunningUserInfoByTmbId } from '@fastgpt/service/support/user/team/utils';
import {
  filterWorkflowFinalResponseData,
  getWorkflowFinalResponseData,
  getWorkflowFinalResponseError,
  shouldRetainWorkflowNodeResponses
} from './nodeResponse';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);

/** 将已归并（含跨代恢复历史备忘节点）的节点详情树摊平为含 `parentId` 的扁平数组，供终态引用补丁帧统一裁剪。 */
const flattenNodeResponsesForQuotePatch = (
  nodes: readonly ChatHistoryItemResType[],
  parentId?: string
): ChatHistoryItemResType[] => {
  const result: ChatHistoryItemResType[] = [];
  for (const node of nodes) {
    const resolvedParentId = node.parentId ?? parentId;
    const {
      childrenResponses: _childrenResponses,
      pluginDetail: _pluginDetail,
      toolDetail: _toolDetail,
      loopDetail: _loopDetail,
      parallelDetail: _parallelDetail,
      loopRunDetail: _loopRunDetail,
      ...flatNode
    } = node;
    result.push({
      ...flatNode,
      ...(resolvedParentId !== undefined ? { parentId: resolvedParentId } : {})
    });
    const children = getChildrenResponses(node);
    if (children.length > 0) {
      result.push(...flattenNodeResponsesForQuotePatch(children, node.id || resolvedParentId));
    }
  }
  return result;
};

type RealtimeRunExecutionProps<T extends WorkflowAppChatRunInput | WorkflowAppTestRunInput> =
  RealtimeWorkerExecutionOptions & {
    input: T;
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
  epoch,
  ownsRunState,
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
  epoch: number;
  ownsRunState: boolean;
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
    epoch,
    ownsRunState,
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

const recordAppChatChannelUsage = async ({
  input,
  dispatchRes
}: {
  input: Pick<WorkflowAppChatRunInput, 'shareId' | 'apiKeyId'>;
  dispatchRes: {
    flowUsages: Array<{ totalPoints?: number }>;
    workflowRuntimeSummary?: { totalPoints?: number };
  };
}): Promise<void> => {
  const flowUsagePoints = dispatchRes.flowUsages.reduce(
    (sum, item) => sum + (item.totalPoints || 0),
    0
  );
  // 跨代续跑命中备忘的节点跳过 usagePush，优先从包含全轮节点的 workflowRuntimeSummary.totalPoints 读取积分，
  // 防止外链与 API Key 额度统计漏算前一代已备忘节点消耗。
  const totalPoints = Math.max(
    dispatchRes.workflowRuntimeSummary?.totalPoints ?? 0,
    flowUsagePoints
  );
  const tasks: Promise<unknown>[] = [];
  if (input.shareId) {
    tasks.push(Promise.resolve(addOutLinkUsage({ shareId: input.shareId, totalPoints })));
  }
  if (input.apiKeyId) {
    tasks.push(Promise.resolve(updateApiKeyUsageById({ apiKeyId: input.apiKeyId, totalPoints })));
  }
  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
};

/** 执行已发布应用实时对话（`/v1/chat/completions` 与 `/v2/chat/completions`）的 Worker 内核。 */
export const executeAppChatRealtimeRun = async ({
  input,
  ...runtimeOptions
}: RealtimeRunExecutionProps<WorkflowAppChatRunInput>): Promise<void> => {
  const startTime = Date.now();
  const chatSource = { sourceType: ChatSourceTypeEnum.app, sourceId: input.appId };
  let titleSender: ReturnType<typeof createGeneratedChatTitleSender> | undefined;
  let hotInterruptController: WorkflowHotInterruptController | undefined;

  await runRealtimeWorkerLifecycle({
    input,
    ...chatSource,
    ...runtimeOptions,
    onCleanupBeforeError: () => {
      titleSender?.close();
      void hotInterruptController?.stopListening();
    },
    onBeforeLeaseRelease: async () => {
      await hotInterruptController?.cleanup();
    },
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
        writer: runtimeOptions.writer,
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
        epoch: input.epoch,
        ownsRunState: Boolean(runtimeOptions.ownsRunState && !runtimeOptions.isLocalExecution),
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
        ...(input.sandboxUserId ? { sandboxUserId: input.sandboxUserId } : {}),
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
        isOutLink: input.authType === AuthUserTypeEnum.outLink || Boolean(input.shareId),
        isPlugin: app.type === AppTypeEnum.workflowTool,
        ...(input.apiVersion === 'v2'
          ? {
              responseAllData:
                input.responseAllData &&
                input.authType !== AuthUserTypeEnum.outLink &&
                !input.shareId,
              responseDetail: input.showCite,
              ...(input.showFullText !== undefined ? { showFullText: input.showFullText } : {}),
              canDownloadSource: input.canDownloadSource,
              isPublicShare: Boolean(input.shareId)
            }
          : {}),
        nodeResponseWriteConfig: {
          persistToDb: input.shouldPersistChatRound,
          retainInMemory: needFlowResponsesInMemory
        },
        entryModerationChecked: input.entryModerationChecked,
        authorizedFileManifest: input.authorizedFiles,
        runId: input.runId,
        ...(deferStopSignalCleanup ? { deferStopSignalCleanup: true } : {}),
        externalStopSignal,
        stepMemoContext,
        onUsageIdCreated
      });

      await runtimeOptions.writer.fence();

      // 明确失租后严禁 DB 写入、用量记录、标题发帧或后置计费回调，杜绝脑裂覆盖新轮次。
      if (isLeaseLost()) {
        titleSender.close();
        return {
          terminalPayload: { status: 'stopped', responseChatItemId: input.responseChatItemId }
        };
      }

      if (
        await tryHandoffWorkerOnShutdown({
          stopped: dispatchRes.stopped,
          stoppedByUser: dispatchRes.stoppedByUser,
          allowHandoff: !hotInterruptController?.hasTouchedActiveRun(),
          tryShutdownHandoff
        })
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
      if (
        shutdownFields.interruptedByShutdown &&
        (Boolean(prepared.activeCheckpoint) ||
          Boolean(hotInterruptController?.hasTouchedActiveRun()))
      ) {
        titleSender.close();
        return settleWorkerShutdownInterruption({
          input,
          ...chatSource,
          claimTerminalAuthority,
          generationGuard,
          setResult: runtimeOptions.setResult,
          markFinalized,
          partialAiValue: dispatchRes.assistantResponses,
          afterFinish: () => recordAppChatChannelUsage({ input, dispatchRes })
        });
      }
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
        systemMetadata: {
          originIp: input.requestContext.originIp,
          ...(input.sandboxUserId
            ? { [SANDBOX_USER_ID_CHAT_METADATA_KEY]: input.sandboxUserId }
            : {})
        },
        durationSeconds: dispatchRes.durationSeconds,
        workflowRuntimeSummary: shutdownFields.workflowRuntimeSummary,
        ...(mergedAnsweringInterrupts ? { answeringInterrupts: mergedAnsweringInterrupts } : {}),
        workflowSuspendResult: dispatchRes.workflowSuspendResult,
        usageId: dispatchRes.usageId,
        stopped: dispatchRes.stopped,
        ...(generationGuard ? { generationGuard } : {})
      };

      if (
        !(await commitWorkerChatRound({
          claimTerminalAuthority,
          saveParams,
          activeCheckpoint: prepared.activeCheckpoint,
          answeringInterrupt: prepared.answeringInterrupt,
          answeringInterrupts: mergedAnsweringInterrupts,
          shouldFinalizePreparedRound: input.shouldFinalizePreparedRound,
          markFinalized
        }))
      ) {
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

      const scheduleFailure = input.stream
        ? getScheduleFailure(dispatchRes, input.responseChatItemId)
        : undefined;
      const shouldStoreResultPayload =
        !input.stream || (!scheduleFailure && !input.shouldPersistChatRound && input.detail);

      let finalResponseData = getWorkflowFinalResponseData({
        flatNodeResponses: dispatchRes.flatNodeResponses,
        shouldCollect: needFlowResponsesInMemory
      });
      // 先基于当前权威代次内存结果裁定 finalError，避免跨代续跑出现详情降级落库失败（P1-5）时
      // 回读 DB 中残留的旧代次失败行反向污染本次已成功代次的 finalError。
      const finalError = getWorkflowFinalResponseError({
        workflowRuntimeSummary: saveParams.workflowRuntimeSummary,
        finalResponseData
      });
      const finalErrorText =
        typeof finalError === 'string' && finalError.length > 0 ? finalError : undefined;

      let backfillFailed = false;
      // 跨代续跑命中备忘的节点不进入当前代次 flatNodeResponses：
      // 回读 DB 中非当前代次的历史行并与当前代次权威内存行归并，既补全前序备忘节点详情，
      // 又确保当前代次详情降级落库失败（P1-5）时内存成功结果覆盖旧代次失败行，同时避免正常落库行被重复累加。
      if (
        ((!input.stream && shouldStoreResultPayload) || Boolean(input.shareId)) &&
        needFlowResponsesInMemory &&
        runtimeOptions.isRecovery &&
        input.shouldPersistChatRound &&
        input.chatId &&
        !isSkipSaveChatId(input.chatId)
      ) {
        try {
          const persistedRows = await injectRepo(ChatItemResponseRepoToken).listByChatItemDataIds({
            ...chatSource,
            chatId: input.chatId,
            chatItemDataIds: [input.responseChatItemId],
            mode: 'full'
          });
          const historicalPersistedRows = persistedRows.filter(
            (row) => row.data?.runId !== input.runId || row.data?.runEpoch !== input.epoch
          );
          if (historicalPersistedRows.length > 0) {
            const inMemoryRows = (dispatchRes.flatNodeResponses ?? []).map((response) => {
              const stamped: ChatHistoryItemResType & { runId?: string; runEpoch?: number } =
                response;
              return {
                data: {
                  ...stamped,
                  ...(stamped.runId === undefined ? { runId: input.runId } : {}),
                  ...(stamped.runEpoch === undefined ? { runEpoch: input.epoch } : {})
                }
              };
            });
            const effectiveRows = selectEffectiveNodeResponseRows([
              ...historicalPersistedRows,
              ...inMemoryRows
            ]);
            const hydratedRows = await hydrateNodeResponseRows({
              rows: effectiveRows,
              sourceType: chatSource.sourceType,
              sourceId: chatSource.sourceId
            });
            finalResponseData = composeNodeResponseDetail(hydratedRows);
          }
        } catch (error) {
          backfillFailed = true;
          logger.warn(
            'Failed to backfill persisted node responses for recovery; falling back to in-memory responses',
            {
              runId: input.runId,
              epoch: input.epoch,
              chatId: input.chatId,
              responseChatItemId: input.responseChatItemId,
              error
            }
          );
        }
      }

      let generatedTitle: string | undefined;
      if (input.stream) {
        if (!dispatchRes.stopped) await titleSender.send();
      } else {
        generatedTitle = dispatchRes.stopped ? undefined : await titleSender.send();
      }
      titleSender.close();

      if (shouldStoreResultPayload) {
        const baseResultPayload: WorkflowRunResultPayload = {
          runId: input.runId,
          epoch: input.epoch,
          status: dispatchRes.stopped ? 'stopped' : 'completed',
          assistantResponses: dispatchRes.assistantResponses,
          newVariables: dispatchRes.newVariables,
          ...(generatedTitle !== undefined ? { generatedTitle } : {}),
          ...(finalError !== undefined ? { finalError } : {}),
          durationSeconds: dispatchRes.durationSeconds,
          stopped: Boolean(dispatchRes.stopped)
        };
        let resultPayload: WorkflowRunResultPayload =
          needFlowResponsesInMemory && !(backfillFailed && input.shouldPersistChatRound)
            ? { ...baseResultPayload, flowResponses: finalResponseData }
            : baseResultPayload;
        if (
          needFlowResponsesInMemory &&
          input.shouldPersistChatRound &&
          Buffer.byteLength(JSON.stringify(resultPayload), 'utf8') > WORKFLOW_RUN_RESULT_MAX_BYTES
        ) {
          logger.warn(
            'Workflow non-stream flowResponses exceeded wf:result max bytes; omitting from Redis so HTTP backfills from DB',
            {
              runId: input.runId,
              epoch: input.epoch,
              chatId: input.chatId,
              maxBytes: WORKFLOW_RUN_RESULT_MAX_BYTES
            }
          );
          resultPayload = baseResultPayload;
        }
        await runtimeOptions.setResult(resultPayload);
      }

      const isPublicShare = input.authType === AuthUserTypeEnum.outLink || Boolean(input.shareId);
      // 仅受限 v2 分享流需按最终回答补发引用。跨代恢复使用已归并的节点树。
      const citedQuotePatchFrames = (() => {
        if (
          !input.stream ||
          input.apiVersion !== 'v2' ||
          !isPublicShare ||
          !input.showCite ||
          input.showFullText === true ||
          scheduleFailure
        )
          return [];
        return filterWorkflowFinalResponseData({
          responseData:
            finalResponseData.length > 0
              ? flattenNodeResponsesForQuotePatch(finalResponseData)
              : (dispatchRes.flatNodeResponses ?? []),
          responseDetail: true,
          showFullText: false,
          isPublicShare,
          isPlugin: app.type === AppTypeEnum.workflowTool,
          aiResponseValue: dispatchRes.assistantResponses
        })
          .filter((node) => Array.isArray(node.quoteList) && node.quoteList.length > 0)
          .map((node) => ({
            id: node.id,
            ...(node.parentId !== undefined ? { parentId: node.parentId } : {}),
            nodeId: node.nodeId,
            moduleName: node.moduleName,
            moduleType: node.moduleType,
            quoteList: node.quoteList
          }));
      })();
      return {
        writeBeforeTerminal:
          input.stream && !scheduleFailure
            ? () => {
                for (const patchFrame of citedQuotePatchFrames) {
                  prepared.controlResponseWrite(workflowSseEvent.flowNodeResponse(patchFrame));
                }
                prepared.controlResponseWrite(workflowSseEvent.answerStop());
              }
            : undefined,
        terminalPayload: scheduleFailure ?? {
          status: dispatchRes.stopped ? 'stopped' : 'completed',
          doneEvent: input.detail ? SseResponseEventEnum.answer : undefined,
          ...(finalErrorText !== undefined ? { finalError: finalErrorText } : {}),
          hasResultPayload: shouldStoreResultPayload,
          shouldBackfillFlowResponses: input.stream && input.apiVersion === 'v1' && input.detail,
          responseChatItemId: input.responseChatItemId
        },
        afterFinish: async () => {
          if (input.shareId) {
            pushResult2Remote({
              outLinkUid: input.outLinkUid,
              shareId: input.shareId,
              appName: app.name,
              flowResponses: sanitizeNodeResponseQuotes({
                nodeResponses: stripModerationRecordsFromNodeResponses(finalResponseData),
                isPublicShare: true,
                showCite: input.showCite,
                showFullText: input.showFullText,
                canDownloadSource: input.canDownloadSource,
                aiResponseValue: dispatchRes.assistantResponses
              }),
              chatId: input.chatId
            });
          }
          await recordAppChatChannelUsage({ input, dispatchRes });
        }
      };
    }
  });
};

/** 执行编辑器临时草稿测试（`chatTest`）的 Worker 内核。 */
export const executeAppTestRealtimeRun = async ({
  input,
  ...runtimeOptions
}: RealtimeRunExecutionProps<WorkflowAppTestRunInput>): Promise<void> => {
  const chatSource = { sourceType: ChatSourceTypeEnum.app, sourceId: input.appId };
  let hotInterruptController: WorkflowHotInterruptController | undefined;

  await runRealtimeWorkerLifecycle({
    input,
    ...chatSource,
    ...runtimeOptions,
    onCleanupBeforeError: () => {
      void hotInterruptController?.stopListening();
    },
    onBeforeLeaseRelease: async () => {
      await hotInterruptController?.cleanup();
    },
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
        writer: runtimeOptions.writer,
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
        epoch: input.epoch,
        ownsRunState: Boolean(runtimeOptions.ownsRunState && !runtimeOptions.isLocalExecution),
        enabled: input.shouldPersistChatRound
      });

      const dispatchRes = await dispatchWorkFlow({
        apiVersion: 'v2',
        lang: input.requestContext.lang as localeType | undefined,
        requestOrigin: input.requestContext.requestOrigin,
        requestId: input.requestContext.requestId,
        mode: 'test',
        isWorkflowTool: app.type === AppTypeEnum.workflowTool,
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
        runId: input.runId,
        ...(deferStopSignalCleanup ? { deferStopSignalCleanup: true } : {}),
        externalStopSignal,
        stepMemoContext,
        onUsageIdCreated
      });

      await runtimeOptions.writer.fence();

      if (isLeaseLost()) {
        return {
          terminalPayload: { status: 'stopped', responseChatItemId: input.responseChatItemId }
        };
      }

      if (
        await tryHandoffWorkerOnShutdown({
          stopped: dispatchRes.stopped,
          stoppedByUser: dispatchRes.stoppedByUser,
          allowHandoff: !hotInterruptController?.hasTouchedActiveRun(),
          tryShutdownHandoff
        })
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
      if (
        shutdownFields.interruptedByShutdown &&
        (Boolean(prepared.activeCheckpoint) ||
          Boolean(hotInterruptController?.hasTouchedActiveRun()))
      ) {
        return settleWorkerShutdownInterruption({
          input,
          ...chatSource,
          claimTerminalAuthority,
          generationGuard,
          setResult: runtimeOptions.setResult,
          markFinalized,
          partialAiValue: dispatchRes.assistantResponses
        });
      }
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
          [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: input.appSandboxEnabled,
          [SANDBOX_USER_ID_CHAT_METADATA_KEY]: resolveAppSandboxUserId({
            type: 'member',
            tmbId: input.tmbId
          })
        },
        ...(shutdownFields.metadata ? { metadata: shutdownFields.metadata } : {}),
        workflowRuntimeSummary: shutdownFields.workflowRuntimeSummary,
        ...(mergedAnsweringInterrupts ? { answeringInterrupts: mergedAnsweringInterrupts } : {}),
        workflowSuspendResult: dispatchRes.workflowSuspendResult,
        usageId: dispatchRes.usageId,
        stopped: dispatchRes.stopped,
        ...(generationGuard ? { generationGuard } : {})
      };

      if (
        !(await commitWorkerChatRound({
          claimTerminalAuthority,
          saveParams,
          activeCheckpoint: prepared.activeCheckpoint,
          answeringInterrupt: prepared.answeringInterrupt,
          answeringInterrupts: mergedAnsweringInterrupts,
          shouldFinalizePreparedRound: input.shouldFinalizePreparedRound,
          markFinalized
        }))
      ) {
        return {
          suppressedByGenerationConflict: true,
          terminalPayload: { status: 'stopped', responseChatItemId: input.responseChatItemId }
        };
      }

      const scheduleFailure = getScheduleFailure(dispatchRes, input.responseChatItemId);
      if (scheduleFailure) return { terminalPayload: scheduleFailure };
      return {
        writeBeforeTerminal: () => {
          prepared.controlResponseWrite(workflowSseEvent.answerStop());
        },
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
    input: params.input
  });
};

const appTestLoopbackAdapter: WorkflowRealtimeLoopbackExecutor = async (params) => {
  if (params.input.kind !== 'appTest') return;
  await executeAppTestRealtimeRun({
    ...params,
    input: params.input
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
  recoveryReason,
  recoveredWithDirtyVisibleStream,
  reusedUsageId
}: {
  effectiveInput: WorkflowRunInputPayload;
  isRecovery: boolean;
  recoveryReason?: WorkflowRunRecoveryTrigger;
  recoveredWithDirtyVisibleStream?: boolean;
  reusedUsageId?: string;
}) => {
  const writer = new WorkflowStreamWriter({
    runId: effectiveInput.runId,
    epoch: effectiveInput.epoch
  });
  const common = {
    writer,
    setResult: setWorkflowRealtimeResult,
    isRecovery,
    recoveryReason,
    recoveredWithDirtyVisibleStream,
    ownsRunState: true,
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

const toRecoveryTrigger = (reason: string | undefined): WorkflowRunRecoveryTrigger | undefined =>
  reason === 'shutdown' || reason === 'stall' ? reason : undefined;

/**
 * 处理单条在线实时工作流队列任务（每代次独立对应 `job(runId, epoch)`）：
 * 1. `attemptsStarted === 1 && epoch === 1`：原子初始化 `wf:run:{runId}` 并执行首代；
 * 2. `attemptsStarted === 1 && epoch > 1`：原子激活 `scheduled(epoch) → running(epoch)` 并执行续跑代次；
 * 3. `attemptsStarted > 1`（BullMQ 硬崩 stall 触发）：绝不在旧 Job 内硬跑下一代，而是走统一 `scheduleWorkflowEpochRecovery`
 *    投递全新 `job(runId, epoch + 1)`（默认最多自动续跑 3 次）或立即收敛落盘 `interrupted` 释租并推终止帧解锁前端。
 */
export const processWorkflowRealtimeJob = async (job: {
  id?: string;
  attemptsStarted?: number;
  data: { runId: string; epoch: number; kind: string };
}): Promise<void> => {
  const { runId, epoch } = job.data;
  const input = await loadRealtimeInputOrEmitError(job);
  if (!input) return;

  const { sourceType, sourceId } = resolveRealtimeInputSource(input);
  const maxEpochs = canUsePersistedChatEpochRecovery(input) ? MAX_WORKFLOW_RECOVERY_EPOCHS : 1;
  const entry = await resolveWorkflowEpochJobEntry({
    runId,
    epoch,
    attemptsStarted: job.attemptsStarted,
    maxEpochs,
    initRun: () =>
      workflowRunStateStore.initRun({
        runId,
        epoch: 1,
        leaseExpectedValue: input.lease?.expectedValue ?? '',
        usageId: (input.activeCheckpoint as ChatCheckpointDomainDTO | undefined)?.usageId ?? ''
      }),
    checkStopped:
      input.chatId && !isSkipSaveChatId(input.chatId)
        ? () =>
            shouldWorkflowStop({
              sourceType,
              sourceId,
              chatId: input.chatId,
              runId
            })
        : undefined,
    touchSharedPayload: async () => {
      const state = input.lease
        ? await workflowRunStateStore.getState(runId).catch(() => undefined)
        : undefined;
      const leaseExpectedValue = state?.leaseExpectedValue ?? input.lease?.expectedValue;
      await Promise.allSettled([
        workflowRunPayloadStore.touchInput(runId),
        ...(input.lease && leaseExpectedValue
          ? [
              renewChatGenerationLeaseByToken({
                sourceType: input.lease.sourceType,
                sourceId: input.lease.sourceId,
                chatId: input.lease.chatId,
                expectedValue: leaseExpectedValue
              })
            ]
          : [])
      ]);
    },
    enqueueNextEpoch: (nextEpoch) =>
      workflowRealtimeMQService.enqueueRun({
        runId,
        epoch: nextEpoch,
        kind: input.kind
      }),
    hasNextJob: (nextEpoch) => workflowRealtimeMQService.hasJob({ runId, epoch: nextEpoch })
  });

  if (entry.action === 'skip') {
    logger.info('Workflow realtime job skipped after epoch ownership check', {
      jobId: job.id,
      runId,
      epoch,
      attemptsStarted: job.attemptsStarted ?? 1
    });
    return;
  }

  if (entry.action === 'settle_interrupted') {
    await settleInterruptedRealtimeRun({
      input,
      sourceType,
      sourceId,
      effectiveEpoch: entry.effectiveEpoch,
      previousEpoch: entry.previousEpoch,
      reason: entry.reason,
      state: entry.state,
      setResult: setWorkflowRealtimeResult
    });
    return;
  }

  if (!entry.isRecovery) {
    await dispatchRealtimeInput({
      effectiveInput: { ...input, epoch: entry.epoch },
      isRecovery: false
    });
    return;
  }

  const effectiveInput: WorkflowRunInputPayload = {
    ...input,
    epoch: entry.epoch,
    ...(input.lease && entry.state?.leaseExpectedValue
      ? {
          lease: {
            ...input.lease,
            expectedValue: entry.state.leaseExpectedValue
          }
        }
      : {})
  };
  await dispatchRealtimeInput({
    effectiveInput,
    isRecovery: true,
    recoveryReason: toRecoveryTrigger(entry.state?.reason),
    recoveredWithDirtyVisibleStream: Boolean(entry.state?.recoveredWithDirtyVisibleStream),
    reusedUsageId: entry.state?.usageId
  });
};

/** 注册 `workflowRealtime` BullMQ Worker（纳入两阶段优雅停机排空）。 */
export const initWorkflowRealtimeWorker = () =>
  workflowRealtimeMQService.getWorker(processWorkflowRealtimeJob);
