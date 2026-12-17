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
import { getWorkflowToolInputsFromStoreNodes } from '@fastgpt/global/core/app/tool/workflowTool/utils';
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
import {
  finalizeChatRound,
  type Props as SaveChatProps,
  updateInteractiveChat
} from '@fastgpt/service/core/chat/saveChat';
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
  loadWorkerPersistedHistories,
  runRealtimeWorkerLifecycle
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

/**
 * 为工作流工具（`isPlugin`）按单份 `pluginInputVariables` 无损还原完整 `userContent`（保留已校验附件项），
 * 兼容滚动升级期已携带序列化文本的旧载荷，避免大文本工具输入在 Redis 传输中重复占用两倍体积。
 */
const resolveWorkerUserContent = ({
  isPlugin,
  nodes,
  input
}: {
  isPlugin: boolean;
  nodes: StoreNodeItemType[];
  input: Pick<
    WorkflowAppChatRunInput | WorkflowAppTestRunInput,
    'userContent' | 'pluginInputVariables' | 'variables'
  >;
}): WorkflowRunUserContent => {
  if (!isPlugin || input.userContent.value.some((item) => item.text?.content !== undefined)) {
    return input.userContent;
  }
  const reconstructed = serverGetWorkflowToolRunUserQuery({
    pluginInputs: getWorkflowToolInputsFromStoreNodes(nodes),
    variables: input.pluginInputVariables ?? input.variables,
    files: []
  });
  return {
    ...input.userContent,
    // 与 runtimePrompt2ChatsValue 一致：文件项在前，序列化工具表单文本在后
    value: [...input.userContent.value, ...reconstructed.value]
  };
};

/**
 * 执行已发布应用实时对话（`/v1/chat/completions` 与 `/v2/chat/completions`）的 Worker 内核。
 *
 * 严格安全与性能边界（生产 BullMQ 与单测 Loopback 100% 同构，无测试旁路）：
 * - 按 `appId` / `appVersionId` / `tmbId` 实时查库加载应用版本与运行人信息（按 HTTP 权威 `authPolicy` 复验）；
 * - 首轮自动标题生成收敛到 Worker 内与主输出共享唯一 `WorkflowStreamWriter`，杜绝 HTTP/Worker 双写交错；
 * - `flowResponses`（`detail=true`）不写入 Redis Stream：持久化轮次由 HTTP/resume 查 DB 补发，无持久化 `/v1` 与非流式写入 `wf:result:{runId}`；
 * - 统一委托 `runRealtimeWorkerLifecycle` 保证 `fence → DB 提交 → 释租 → answerStop → finish(EXPIRE 30s)` 严格顺序。
 */
export const executeAppChatRealtimeRun = async ({
  input,
  writer,
  setResult,
  abortSignal,
  isLocalExecution
}: {
  input: WorkflowAppChatRunInput;
  writer: WorkflowStreamWriter;
  setResult: (result: WorkflowRunResultPayload) => Promise<void>;
  abortSignal?: AbortSignal;
  isLocalExecution?: boolean;
}): Promise<void> => {
  const startTime = Date.now();
  const chatSource = {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: input.appId
  };
  let titleSender: ReturnType<typeof createGeneratedChatTitleSender> | undefined;

  await runRealtimeWorkerLifecycle({
    input,
    ...chatSource,
    writer,
    setResult,
    abortSignal,
    isLocalExecution,
    onCleanupBeforeError: () => {
      titleSender?.close();
    },
    listenRunScopedStopSignal: input.apiVersion === 'v1',
    execute: async ({ externalStopSignal, isLeaseLost, markFinalized }) => {
      const app = await injectRepo(AppRepoToken).findById({ id: input.appId });
      if (!app) {
        throw new Error(`App not found: ${input.appId}`);
      }

      const [workflowVersion, runningUserInfo, newHistories] = await Promise.all([
        getAppVersionById({
          appId: input.appId,
          versionId: input.appVersionId,
          app
        }),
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
      const isPlugin = app.type === AppTypeEnum.workflowTool;
      const effectiveUserContent = resolveWorkerUserContent({ isPlugin, nodes, input });
      const effectiveQuery = resolveWorkflowRunQuery({
        userContent: effectiveUserContent,
        query: input.query
      });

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

      const workflowResponseWrite = getWorkflowResponseWrite({
        detail: input.detail,
        streamResponse: input.stream,
        id: input.chatId,
        showNodeStatus: input.showRunningStatus,
        onWrite: (item) => writer.writeSse(item)
      });

      const controlResponseWrite = getWorkflowResponseWrite({
        detail: input.detail,
        streamResponse: input.stream,
        id: input.chatId,
        showNodeStatus: input.showRunningStatus,
        onWrite: (item) => writer.writeControlSse(item)
      });

      const titleGeneration =
        input.shouldGenerateTitle && input.shouldPersistChatRound
          ? syncGeneratedChatTitleFromUserContent({
              ...chatSource,
              chatId: input.chatId,
              teamId: input.teamId,
              userContent: effectiveUserContent,
              shouldGenerateTitle: true,
              fixedTitle: input.fixedTitle,
              locale: input.requestContext.lang as localeType | undefined
            })
          : undefined;

      titleSender = createGeneratedChatTitleSender({
        titleGeneration,
        stream: input.stream,
        detail: input.detail,
        writeChatTitle: (payload) => controlResponseWrite(payload)
      });
      if (input.stream) {
        void titleSender.start();
      }

      const activeCheckpoint = input.activeCheckpoint as ChatCheckpointDomainDTO | undefined;
      const answeringInterrupt = input.answeringInterrupt as PendingInterruptEntry | undefined;
      const checkpointContext = createWorkflowCheckpointContext(
        activeCheckpoint
          ? {
              checkpoint: activeCheckpoint,
              answeringInterrupt
            }
          : undefined
      );

      const shouldCollectFinalResponseData = shouldRetainWorkflowNodeResponses({
        apiVersion: input.apiVersion,
        stream: input.stream,
        detail: input.detail,
        isShare: Boolean(input.shareId)
      });
      const needFlowResponsesInMemory =
        shouldCollectFinalResponseData &&
        (!input.stream || !input.shouldPersistChatRound || Boolean(input.shareId));

      const {
        flowUsages,
        assistantResponses,
        newVariables,
        durationSeconds,
        system_memories,
        customFeedbacks,
        workflowRuntimeSummary,
        flatNodeResponses,
        workflowSuspendResult,
        usageId: workflowUsageId,
        stopped
      } = await dispatchWorkFlow({
        apiVersion: input.apiVersion,
        lang: input.requestContext.lang as localeType | undefined,
        requestOrigin: input.requestContext.requestOrigin,
        requestId: input.requestContext.requestId,
        mode: 'chat',
        usageSource: getUsageSourceByAuthType({
          shareId: input.shareId,
          authType: input.authType as `${AuthUserTypeEnum}`
        }),
        usageId: activeCheckpoint?.usageId,
        runningAppInfo: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: String(app._id),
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
        runtimeNodes,
        runtimeEdges: storeEdges2RuntimeEdges(edges),
        variables: runtimeVariables,
        query: removeEmptyUserInput(effectiveQuery),
        maxFileAmount: input.maxFileAmount,
        maxBytesPerFile: input.maxBytesPerFile,
        checkpointContext,
        chatConfig,
        resourceContext: createWorkflowResourceContext({
          resources,
          teamId: input.teamId
        }),
        histories: newHistories,
        stream: input.stream,
        retainDatasetCite: input.workflowRetainDatasetCite,
        workflowStreamResponse: workflowResponseWrite,
        ...(input.apiVersion === 'v2'
          ? {
              responseAllData: input.responseAllData,
              responseDetail: input.showCite
            }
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

      // 明确失租后严禁再执行 DB 写入、用量记录、标题发帧或后置计费回调，杜绝脑裂旧 Worker 覆盖新轮次。
      if (isLeaseLost()) {
        titleSender.close();
        return {
          terminalPayload: {
            status: 'stopped',
            responseChatItemId: input.responseChatItemId
          }
        };
      }

      const shutdownFields = buildShutdownInterruptedFields({
        stopped,
        metadata: input.metadata,
        workflowRuntimeSummary
      });
      const aiResponse: AIChatItemType & { dataId?: string } = {
        dataId: input.responseChatItemId,
        obj: ChatRoleEnum.AI,
        value: assistantResponses,
        memories: system_memories,
        customFeedbacks
      };

      const saveParams: SaveChatProps = {
        ...chatSource,
        chatId: input.chatId,
        versionId,
        teamId: input.teamId,
        tmbId: input.tmbId,
        nodes,
        appChatConfig: chatConfig,
        variables: newVariables,
        outLinkUid: input.outLinkUid,
        source: input.source as `${ChatSourceEnum}`,
        publishSource: input.publishSource as ChatPublishSourceType | undefined,
        sourceName: input.sourceName,
        userContent: effectiveUserContent,
        aiContent: aiResponse,
        metadata: shutdownFields.metadata,
        systemMetadata: {
          originIp: input.requestContext.originIp
        },
        durationSeconds,
        workflowRuntimeSummary: shutdownFields.workflowRuntimeSummary,
        workflowSuspendResult,
        usageId: workflowUsageId,
        stopped
      };

      if (activeCheckpoint && answeringInterrupt) {
        await updateInteractiveChat({
          activeCheckpoint,
          answeringInterrupt,
          shouldFinalizePreparedRound: input.shouldFinalizePreparedRound,
          ...saveParams
        });
      } else if (input.shouldFinalizePreparedRound) {
        await finalizeChatRound(saveParams);
      }
      markFinalized();

      if (!input.shareId && input.source === ChatSourceEnum.online) {
        await appRecordService.recordUsage({
          appId: String(app._id),
          tmbId: input.tmbId,
          teamId: input.teamId
        });
      }

      logger.info(`completions running time: ${(Date.now() - startTime) / 1000}s`);

      const finalResponseData = getWorkflowFinalResponseData({
        flatNodeResponses,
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
        if (!stopped) {
          await titleSender.send();
        }
        titleSender.close();
      } else {
        generatedTitle = stopped ? undefined : await titleSender.send();
        titleSender.close();
      }

      const shouldStoreResultPayload =
        !input.stream || (!input.shouldPersistChatRound && input.detail);
      if (shouldStoreResultPayload) {
        await setResult({
          runId: input.runId,
          epoch: input.epoch,
          status: stopped ? 'stopped' : 'completed',
          assistantResponses,
          newVariables,
          ...(generatedTitle !== undefined ? { generatedTitle } : {}),
          ...(finalError !== undefined ? { finalError } : {}),
          ...(needFlowResponsesInMemory ? { flowResponses: finalResponseData } : {}),
          durationSeconds,
          stopped: Boolean(stopped)
        });
      }

      const totalPoints = flowUsages.reduce((sum, item) => sum + (item.totalPoints || 0), 0);
      return {
        writeBeforeTerminal: input.stream
          ? () => controlResponseWrite(workflowSseEvent.answerStop())
          : undefined,
        terminalPayload: {
          status: stopped ? 'stopped' : 'completed',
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
            void Promise.resolve(
              addOutLinkUsage({
                shareId: input.shareId,
                totalPoints
              })
            ).catch(() => undefined);
          }
          if (input.apiKeyId) {
            updateApiKeyUsageById({
              apiKeyId: input.apiKeyId,
              totalPoints
            });
          }
        }
      };
    }
  });
};

/**
 * 执行编辑器临时草稿测试（`chatTest`）的 Worker 内核。
 */
export const executeAppTestRealtimeRun = async ({
  input,
  writer,
  setResult,
  abortSignal,
  isLocalExecution
}: {
  input: WorkflowAppTestRunInput;
  writer: WorkflowStreamWriter;
  setResult: (result: WorkflowRunResultPayload) => Promise<void>;
  abortSignal?: AbortSignal;
  isLocalExecution?: boolean;
}): Promise<void> => {
  const chatSource = {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: input.appId
  };

  await runRealtimeWorkerLifecycle({
    input,
    ...chatSource,
    writer,
    setResult,
    abortSignal,
    isLocalExecution,
    execute: async ({ externalStopSignal, isLeaseLost, markFinalized }) => {
      const app = await injectRepo(AppRepoToken).findById({ id: input.appId });
      if (!app) {
        throw new Error(`App not found: ${input.appId}`);
      }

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
      const isPlugin = app.type === AppTypeEnum.workflowTool;
      const effectiveUserContent = resolveWorkerUserContent({ isPlugin, nodes, input });
      const effectiveQuery = resolveWorkflowRunQuery({
        userContent: effectiveUserContent,
        query: input.query
      });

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

      const workflowResponseWrite = getWorkflowResponseWrite({
        detail: true,
        streamResponse: true,
        id: input.chatId,
        showNodeStatus: true,
        onWrite: (item) => writer.writeSse(item)
      });

      const controlResponseWrite = getWorkflowResponseWrite({
        detail: true,
        streamResponse: true,
        id: input.chatId,
        showNodeStatus: true,
        onWrite: (item) => writer.writeControlSse(item)
      });

      const activeCheckpoint = input.activeCheckpoint as ChatCheckpointDomainDTO | undefined;
      const answeringInterrupt = input.answeringInterrupt as PendingInterruptEntry | undefined;
      const checkpointContext = createWorkflowCheckpointContext(
        activeCheckpoint
          ? {
              checkpoint: activeCheckpoint,
              answeringInterrupt
            }
          : undefined
      );

      const {
        assistantResponses,
        system_memories,
        newVariables,
        durationSeconds,
        customFeedbacks,
        workflowRuntimeSummary,
        workflowSuspendResult,
        usageId: workflowUsageId,
        stopped
      } = await dispatchWorkFlow({
        apiVersion: 'v2',
        lang: input.requestContext.lang as localeType | undefined,
        requestOrigin: input.requestContext.requestOrigin,
        requestId: input.requestContext.requestId,
        mode: 'test',
        usageSource: UsageSourceEnum.fastgpt,
        usageId: activeCheckpoint?.usageId,
        uid: input.uid,
        runningAppInfo: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: String(app._id),
          name: input.appName,
          teamId: String(app.teamId),
          tmbId: String(app.tmbId)
        },
        runningUserInfo: {
          ...runningUserInfo,
          hasVerifiedMember: true
        },
        chatId: input.chatId,
        responseChatItemId: input.responseChatItemId,
        runtimeNodes,
        runtimeEdges: storeEdges2RuntimeEdges(edges),
        variables: runtimeVariables,
        query: removeEmptyUserInput(effectiveQuery),
        maxFileAmount: input.maxFileAmount,
        maxBytesPerFile: input.maxBytesPerFile,
        checkpointContext,
        chatConfig,
        histories: newHistories,
        stream: true,
        workflowStreamResponse: workflowResponseWrite,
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

      // 明确失租后严禁任何持久化回写，防止覆盖新接管轮次。
      if (isLeaseLost()) {
        return {
          terminalPayload: {
            status: 'stopped',
            responseChatItemId: input.responseChatItemId
          }
        };
      }

      const shutdownFields = buildShutdownInterruptedFields({
        stopped,
        workflowRuntimeSummary
      });
      const aiResponse: AIChatItemType & { dataId?: string } = {
        dataId: input.responseChatItemId,
        obj: ChatRoleEnum.AI,
        value: assistantResponses,
        memories: system_memories,
        customFeedbacks
      };

      const saveParams: SaveChatProps = {
        ...chatSource,
        chatId: input.chatId,
        teamId: input.teamId,
        tmbId: input.tmbId,
        nodes,
        appChatConfig: chatConfig,
        variables: newVariables,
        source: ChatSourceEnum.test,
        sourceName: input.appName || '',
        userContent: effectiveUserContent,
        aiContent: aiResponse,
        durationSeconds,
        systemMetadata: {
          originIp: input.requestContext.originIp,
          [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: input.appSandboxEnabled
        },
        ...(shutdownFields.metadata ? { metadata: shutdownFields.metadata } : {}),
        workflowRuntimeSummary: shutdownFields.workflowRuntimeSummary,
        workflowSuspendResult,
        usageId: workflowUsageId,
        stopped
      };

      if (activeCheckpoint && answeringInterrupt) {
        await updateInteractiveChat({
          activeCheckpoint,
          answeringInterrupt,
          shouldFinalizePreparedRound: input.shouldFinalizePreparedRound,
          ...saveParams
        });
      } else if (input.shouldFinalizePreparedRound) {
        await finalizeChatRound(saveParams);
      }
      markFinalized();

      return {
        writeBeforeTerminal: () => controlResponseWrite(workflowSseEvent.answerStop()),
        terminalPayload: {
          status: stopped ? 'stopped' : 'completed',
          doneEvent: SseResponseEventEnum.answer,
          responseChatItemId: input.responseChatItemId
        }
      };
    }
  });
};

const appChatLoopbackAdapter: WorkflowRealtimeLoopbackExecutor = async ({
  input,
  writer,
  setResult,
  abortSignal,
  isLocalExecution
}) => {
  if (input.kind !== 'appChat') return;
  await executeAppChatRealtimeRun({
    input: input as Extract<WorkflowRunInputPayload, { kind: 'appChat' }>,
    writer,
    setResult,
    abortSignal,
    isLocalExecution
  });
};

const appTestLoopbackAdapter: WorkflowRealtimeLoopbackExecutor = async ({
  input,
  writer,
  setResult,
  abortSignal,
  isLocalExecution
}) => {
  if (input.kind !== 'appTest') return;
  await executeAppTestRealtimeRun({
    input: input as Extract<WorkflowRunInputPayload, { kind: 'appTest' }>,
    writer,
    setResult,
    abortSignal,
    isLocalExecution
  });
};

/** 幂等注册线上对话与草稿测试的 Loopback 执行器。 */
export const ensureAppWorkflowLoopbackRegistered = () => {
  registerWorkflowLoopbackExecutor('appChat', appChatLoopbackAdapter);
  registerWorkflowLoopbackExecutor('appTest', appTestLoopbackAdapter);
};

ensureAppWorkflowLoopbackRegistered();

/**
 * 处理单条在线实时工作流队列任务（供 `initWorkflowRealtimeWorker` 注册与单测直调）。
 */
export const processWorkflowRealtimeJob = async (job: {
  id?: string;
  data: { runId: string; epoch: number; kind: string };
}): Promise<void> => {
  const { runId, epoch } = job.data;
  const writer = new WorkflowStreamWriter({
    runId,
    epoch
  });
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
    await executeAppChatRealtimeRun({
      input,
      writer,
      setResult
    });
    return;
  }

  if (input.kind === 'appTest') {
    await executeAppTestRealtimeRun({
      input,
      writer,
      setResult
    });
    return;
  }

  await executeSkillDebugRealtimeRun({
    input,
    writer,
    setResult
  });
};

/**
 * 初始化在线实时对话工作流 BullMQ Worker（`QueueNames.workflowRealtime`），
 * 自动纳入两阶段优雅停机排空（`WORKFLOW_QUEUE_NAMES`）。
 */
export const initWorkflowRealtimeWorker = () =>
  workflowRealtimeMQService.getWorker(processWorkflowRealtimeJob);
