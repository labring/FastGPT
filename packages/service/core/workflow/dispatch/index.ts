import type { InvokeSessionType } from '../../../support/invoke/type';
import { filterWorkflowEdges } from '@fastgpt/global/core/workflow/runtime/utils';
import { assertWorkflowDocumentStructure } from '@fastgpt/global/common/workflow/connection';
import { workflowScheduleMessages } from './schedule/messages';
import type {
  AuthorizedFileManifestItem,
  WorkflowRunEntryModerationState
} from '@fastgpt/dal/redis/workflow/runPayload';
import { createChatStopController } from '../../chat/stop';
import {
  createPollingAbortSignal,
  getWorkflowShutdownSignal,
  isStopRequested
} from '../../../common/system/abort';
import { markProfileError, profileStage } from '../../../common/profiling';

import { SpanStatusCode } from '@opentelemetry/api';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import {
  compactAssistantPlanSnapshots,
  normalizeAIChatValue
} from '@fastgpt/global/core/chat/adapt';
import type { HistoricalChatItemType } from '@fastgpt/global/core/chat/type';
import type { WorkflowDispatchProps } from '../types/runtime';
import type {
  RuntimeNodeItemType,
  WorkflowResourceContext
} from '@fastgpt/global/core/workflow/runtime/type';
import { UserError } from '@fastgpt/global/common/error/utils';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import { getLogger, LogCategories } from '../../../common/logger';
import type { DispatchFlowResponse, RunWorkflowProps } from './type';
import { rewriteRuntimeWorkFlow, filterOrphanEdges } from './utils/index';
import { getEntryPointRuntimeVariables, WorkflowVariableState } from './context/variables';
import { getUserChatInfo } from '../../../support/user/team/utils';
import { checkTeamAIPoints } from '../../../support/permission/teamLimit';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import type { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import {
  createChatUsageRecord,
  getChatUsageOrigin
} from '../../../support/wallet/usage/controller';
import { addPreviewUrlToChatItems } from '../../chat/utils';
import { observeWorkflowRun } from '../metrics';
import { withActiveSpan } from '../../../common/tracing';
import { onWorkflowEnd, onWorkflowStart } from '../../../common/langfuse/workflow';
import {
  createWorkflowRuntimeControl,
  getWorkflowContext,
  getWorkflowDepth,
  isInsideToolCall,
  isRootWorkflow,
  runWithContext,
  type WorkflowRuntimeControl
} from './context';
import { WorkflowMemoryContext } from './context/memory';
import { createClientAbortTracker } from './utils/clientAbort';
import type { IncomingMessage } from 'node:http';
import type { NodeHttpResponse } from '../../../types/http';
import type { WorkflowNodeResponseWriteConfig } from './utils/entry';
import { createWorkflowEntryNodeResponseSink } from './context/nodeResponse';
import { ChatSourceTypeEnum, isSkipSaveChatId } from '@fastgpt/global/core/chat/constants';
import { isWorkflowSseResponseInitialized } from './context/streamResponse';
import { getWorkflowSource } from './utils/source';
import { prepareWorkflowFileContext } from './context/file';
import { isFatalRethrowError, WorkflowQueue } from './queue';
import type { WorkflowResponseType } from '@fastgpt/global/core/workflow/runtime/sse';
import { getWorkflowMaxRunTimes, getWorkflowParallelMaxConcurrency } from '../constants';
import { DEFAULT_WORKFLOW_MAX_CONCURRENCY } from './context/concurrency';
import { createWorkflowRuntimeSummary } from './utils/summary';
import { checkEntryModeration, consumeEntryModerationChecked } from '../../plugin/moderation/entry';
import { createWorkflowCheckpointContext } from '../checkpoint/context';
import type { WorkflowCheckpointContext } from '../checkpoint/type';
import type { WorkflowStepMemoContext } from '../memo/context';
import type { WorkflowHotInterruptController } from '../interrupt/hotChannel';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);

// 显式声明入口接受的运行参数，避免运行期新增字段自动成为入口依赖。
type Props = Pick<
  WorkflowDispatchProps,
  | 'lang'
  | 'requestOrigin'
  | 'runningAppInfo'
  | 'runningUserInfo'
  | 'uid'
  | 'chatId'
  | 'responseChatItemId'
  | 'query'
  | 'chatConfig'
  | 'stream'
  | 'retainDatasetCite'
  | 'nodeResponseParentId'
  | 'usageId'
> & {
  histories: readonly HistoricalChatItemType[];
  workflowStreamResponse?: WorkflowResponseType;
  mode: WorkflowRuntimeControl['mode'];
  /** 可选覆盖叶子节点停止宽限期（毫秒），用于测试覆盖默认 1000ms。 */
  leafStopGraceMs?: number;
  /** 入口协议配置：用于停止检测和响应 Context，不属于节点参数。 */
  apiVersion?: RunWorkflowProps['apiVersion'];
  responseAllData?: boolean;
  responseDetail?: boolean;
  showFullText?: boolean;
  canDownloadSource?: boolean;
  isPublicShare?: boolean;
  isOutLink?: boolean;
  isPlugin?: boolean;
  variables: Record<string, any>;
  runtimeNodes: RuntimeNodeItemType[];
  runtimeEdges: RuntimeEdgeItemType[];
  req?: IncomingMessage;
  res?: NodeHttpResponse; // 仅供入口 SSE 校验和 v1 断连检测使用，不传入 runtime 或节点执行上下文。
  debugSchedule?: RunWorkflowProps['debugSchedule'];
  /** 服务端断点运行期上下文；未传入时由内核自动创建全新上下文。 */
  checkpointContext?: WorkflowCheckpointContext;
  /** 可选根运行热中断控制器（运行期即时推卡与原子围栏热唤醒）。 */
  hotInterruptController?: WorkflowHotInterruptController;
  /** 画布单步调试模式下本轮待续跑的交互节点 ID 列表。 */
  debugResumeNodeIds?: string[];
  nodeResponseWriteConfig: WorkflowNodeResponseWriteConfig;
  agentSandboxPrepareActions?: RunWorkflowProps['agentSandboxPrepareActions'];
  maxFileAmount: number; //已在持久化前计算完成的用户级 Workflow 文件数量和大小上限
  maxBytesPerFile: number;
  resourceContext: WorkflowResourceContext; //本次运行的资源快照，必填：App 入口传选中 Version 的快照；Test/Debug 传当前请求临时快照；
  /** 可选：跨进程入口已审标记，避免 Worker 重复执行 Entry Guard 审核。 */
  entryModerationChecked?: WorkflowRunEntryModerationState;
  /** 可选：跨进程透传请求 ID（Worker 无 HTTP req 时供审核记录与观测使用）。 */
  requestId?: string;
  /** 可选：跨进程文件授权清单，供 Worker 校验并懒签发临时 URL。 */
  authorizedFileManifest?: readonly AuthorizedFileManifestItem[];
  /** 可选：跨进程工作流运行 ID（供停止信号按 runId 隔离与节点备忘使用）。 */
  runId?: string;
  /** 可选：由外层多代次 Worker 在权威终态落库后统一清理 `runId` 停止信号，避免 `dispatchWorkFlow` 返回后至 DB 提交前崩机丢失停止意图。 */
  deferStopSignalCleanup?: boolean;
  /** 可选：外部停止信号（如 Worker CAS 失租中止信号或 v1 run 级断连信号），与内部 stopSignal 合并传播。 */
  externalStopSignal?: AbortSignal;
  /** 可选：阶段二节点级备忘上下文（提供 runId/epoch 级备忘短路、确定性 ID 与三态恢复上下文）。 */
  stepMemoContext?: WorkflowStepMemoContext;
  /** 可选：首次创建 `usageId` 后触发回调，供 Worker 将 `usageId` 记入 `wf:run:{runId}` 供跨代复用。 */
  onUsageIdCreated?: (usageId: string) => Promise<void> | void;
};

// Run workflow：支持传入 usageSource 配合可选复用 usageId（交互续跑场景），或单独传入 usageId / concatUsage。
type WorkflowUsageProps =
  | {
      usageSource: UsageSourceEnum;
      usageId?: string;
      concatUsage?: never;
      evaluationUsage?: never;
    }
  | {
      usageSource?: never;
      usageId: string;
      concatUsage?: never;
      evaluationUsage?: never;
    }
  | {
      usageSource?: never;
      usageId?: never;
      concatUsage: (items: ChatNodeUsageType[]) => void;
      evaluationUsage?: InvokeSessionType['evaluation'];
    };

/**
 * 构建入口运行上下文并执行工作流。
 *
 * req/res 只用于入口的 HTTP 协议校验和取消检测；提前从参数中取出，避免通过 data
 * 透传给 runWorkflow、子工作流或节点。节点只通过流式输出和停止检查接口访问这些能力。
 * 文件限额同样只用于构建文件上下文和初始化变量，节点从文件上下文统一读取。
 */
export async function dispatchWorkFlow({
  req,
  res,
  maxFileAmount,
  maxBytesPerFile,
  variables,
  resourceContext,
  nodeResponseWriteConfig,
  mode,
  leafStopGraceMs,
  apiVersion,
  responseAllData,
  responseDetail,
  showFullText,
  canDownloadSource,
  isPublicShare,
  isOutLink,
  isPlugin,
  workflowStreamResponse,
  checkpointContext,
  hotInterruptController,
  debugResumeNodeIds,
  usageSource,
  isWorkflowTool,
  evaluationUsage,
  usageId,
  concatUsage,
  entryModerationChecked,
  requestId,
  authorizedFileManifest,
  runId,
  deferStopSignalCleanup,
  externalStopSignal,
  stepMemoContext,
  onUsageIdCreated,
  ...data
}: Props & WorkflowUsageProps & { isWorkflowTool?: boolean }): Promise<DispatchFlowResponse> {
  const { stream, runningUserInfo, runningAppInfo, histories, query, chatId } = data;
  const responseChatItemId = data.responseChatItemId;
  if (stream && res && !isWorkflowSseResponseInitialized(res)) {
    // HTTP SSE 响应必须由调用入口提前初始化，dispatch 只执行 workflow，不隐式管理响应协议。
    return Promise.reject(
      new Error('Workflow SSE response must be initialized before dispatchWorkFlow')
    );
  }
  const chatSource = getWorkflowSource(runningAppInfo);
  const clientAbortTracker =
    apiVersion === 'v1' && (req || res) ? createClientAbortTracker({ req: req, res }) : undefined;
  // 主动停止与 HTTP 协议版本解耦：MCP、定时触发及跨进程 Worker 内的 v1 运行（无 req/res）均监听同一信号。
  const stopController =
    clientAbortTracker !== undefined
      ? undefined
      : await createChatStopController({ ...chatSource, chatId, ...(runId ? { runId } : {}) });
  const baseStopSignal = clientAbortTracker?.stopSignal ?? stopController?.stopSignal;
  const stopSignal = (() => {
    if (baseStopSignal && externalStopSignal) {
      return AbortSignal.any([baseStopSignal, externalStopSignal]);
    }
    return baseStopSignal ?? externalStopSignal;
  })();
  const checkIsStopping = () =>
    Boolean(stopSignal?.aborted) ||
    (clientAbortTracker?.isClientAborted() ?? stopController?.checkIsStopping() ?? false);
  const shutdownSignal = getWorkflowShutdownSignal();
  let resolvedStoppedByUser = false;
  const resolveStoppedByUser = async (): Promise<boolean> => {
    if (resolvedStoppedByUser) return true;
    if (!stopController) return false;
    if (stopController.isStoppedByUser()) {
      resolvedStoppedByUser = true;
      return true;
    }
    if (shutdownSignal.aborted) {
      resolvedStoppedByUser = await stopController.checkStoppedByUser();
      return resolvedStoppedByUser;
    }
    return false;
  };

  try {
    // 锚点 1：信息接入平台（Entry Guard）- 校验用户输入与全局变量/表单输入，违规直接阻断且不写入节点响应
    const entryChecked = consumeEntryModerationChecked({
      chatId,
      responseChatItemId,
      entryModerationChecked
    });
    if (!entryChecked.queryChecked || (!entryChecked.variablesChecked && variables)) {
      const entryNode = data.runtimeNodes?.find((item) => item.isEntry) || data.runtimeNodes?.[0];
      await checkEntryModeration({
        query: entryChecked.queryChecked ? undefined : query,
        variables: entryChecked.variablesChecked ? undefined : variables,
        signal: stopSignal,
        context: {
          teamId: runningUserInfo.teamId,
          tmbId: runningUserInfo.tmbId,
          appId: runningAppInfo.sourceId,
          chatId,
          responseChatItemId,
          nodeId: entryNode?.nodeId,
          nodeName: entryNode?.name,
          requestId:
            requestId ??
            (typeof req?.headers?.['x-request-id'] === 'string'
              ? req.headers['x-request-id']
              : undefined)
        }
      });
    }
    if (checkIsStopping()) {
      const stoppedByUser = await resolveStoppedByUser();
      return {
        flowUsages: [],
        debugResponse: {
          memoryEdges: [],
          memoryNodes: [],
          entryNodeIds: [],
          nodeResponses: {}
        },
        [DispatchNodeResponseKeyEnum.runTimes]: 0,
        [DispatchNodeResponseKeyEnum.assistantResponses]: [],
        [DispatchNodeResponseKeyEnum.toolResponse]: null,
        [DispatchNodeResponseKeyEnum.newVariables]: WorkflowVariableState.toInitialStoreRecord({
          variablesConfig: data.chatConfig?.variables,
          inputVariables: variables,
          maxFileAmount
        }),
        workflowRuntimeSummary: createWorkflowRuntimeSummary(),
        durationSeconds: 0,
        stopped: true,
        ...(stoppedByUser ? { stoppedByUser: true } : {})
      };
    }

    /* Init function */
    // Check point
    await profileStage({ event: 'wf.points.check' }, () =>
      checkTeamAIPoints(runningUserInfo.teamId)
    );

    const {
      fileContext,
      getPreviewUrl,
      query: runtimeQuery,
      histories: preparedHistories
    } = await profileStage({ event: 'wf.file.context' }, () =>
      prepareWorkflowFileContext({
        query,
        histories,
        scope: {
          sourceType: runningAppInfo.sourceType,
          sourceId: runningAppInfo.sourceId,
          uid: data.uid,
          chatId
        },
        maxFileAmount: maxFileAmount,
        maxBytesPerFile: maxBytesPerFile,
        ...(authorizedFileManifest ? { authorizedManifest: authorizedFileManifest } : {})
      })
    );
    const getHistoryPreviewUrl = async (key: string) => {
      try {
        return await getPreviewUrl(key);
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        logger.warn('Skip unavailable workflow history file', { key, message: error.message });
      }
    };

    const [{ timezone, externalProvider }, newUsageId, runtimeHistories] = await profileStage(
      { event: 'wf.init' },
      () =>
        Promise.all([
          runningUserInfo.externalProvider
            ? {
                timezone: runningUserInfo.timezone ?? 'Asia/Shanghai',
                externalProvider: runningUserInfo.externalProvider
              }
            : getUserChatInfo(runningUserInfo.tmbId),
          (() => {
            if (!usageSource) return usageId;
            return createChatUsageRecord({
              appName: runningAppInfo.name,
              usageId,
              teamId: runningUserInfo.teamId,
              tmbId: runningUserInfo.tmbId,
              ...getChatUsageOrigin({
                relatedObjectName: runningAppInfo.name,
                source: usageSource,
                debug: mode === 'test',
                isWorkflowTool,
                appId:
                  runningAppInfo.sourceType === ChatSourceTypeEnum.app
                    ? runningAppInfo.sourceId
                    : undefined,
                skillId:
                  runningAppInfo.sourceType === ChatSourceTypeEnum.skillEdit
                    ? runningAppInfo.sourceId
                    : undefined
              })
            });
          })(),
          // 复用 Context 的鉴权和请求级签名缓存，刷新 history 里其它服务端文件引用。
          addPreviewUrlToChatItems({
            histories: preparedHistories,
            type: 'chatFlow',
            getPreviewUrl: getHistoryPreviewUrl
          })
        ])
    );

    if (!usageId && newUsageId && onUsageIdCreated) {
      await onUsageIdCreated(newUsageId);
    }

    const variableState = await profileStage({ event: 'wf.variable.state' }, () =>
      WorkflowVariableState.create({
        timezone,
        runningAppInfo,
        uid: data.uid,
        chatId,
        responseChatItemId,
        histories: runtimeHistories,
        variablesConfig: data.chatConfig?.variables,
        inputVariables: variables,
        externalVariables: externalProvider.externalWorkflowVariables,
        runtimeOnlyVariables: getEntryPointRuntimeVariables({
          entryPoints: data.chatConfig?.entryPoints,
          inputVariables: variables
        }),
        maxFileAmount: maxFileAmount,
        resolveInputFile: async (file) => {
          const ref = await fileContext.register({
            file,
            source: 'variable'
          });
          if (!ref) throw new UserError('Invalid workflow variable file');
          return ref.modelUrl;
        }
      })
    );

    // 为本次工作流执行建立独立的流输出闸门：脱钩或结束后阻断孤儿节点继续写 SSE，同时不影响入口写收尾事件。
    let workflowStreamClosed = false;
    const gatedWorkflowStreamResponse: WorkflowResponseType | undefined = workflowStreamResponse
      ? (eventParams) => {
          if (workflowStreamClosed) return;
          workflowStreamResponse(eventParams);
        }
      : undefined;

    const nodeResponseSink = await profileStage({ event: 'wf.sink.create' }, () =>
      createWorkflowEntryNodeResponseSink({
        teamId: data.runningAppInfo.teamId,
        sourceType: data.runningAppInfo.sourceType,
        sourceId: data.runningAppInfo.sourceId,
        chatId,
        chatItemDataId: responseChatItemId,
        nodeResponseWriteConfig,
        ...(stepMemoContext
          ? { runId: stepMemoContext.runId, runEpoch: stepMemoContext.epoch }
          : {}),
        apiVersion: apiVersion,
        responseAllData: responseAllData,
        responseDetail: responseDetail,
        showFullText,
        canDownloadSource,
        isPublicShare,
        isOutLink,
        isPlugin
      })
    );

    const activeCheckpointContext = checkpointContext ?? createWorkflowCheckpointContext();
    const maxRunTimes = getWorkflowMaxRunTimes();
    // 默认按 10 限制整条工作流的叶子并发；若管理员在后台显式调高了并行节点并发上限，则同步放宽总上限避免静默降速。
    const configuredParallelMax = getWorkflowParallelMaxConcurrency();
    const maxLeafConcurrency = Math.max(
      DEFAULT_WORKFLOW_MAX_CONCURRENCY,
      Number.isFinite(configuredParallelMax) ? configuredParallelMax : 0
    );
    const persistSubagent =
      Boolean(chatId && responseChatItemId) &&
      nodeResponseWriteConfig?.persistToDb !== false &&
      !isSkipSaveChatId(chatId);

    const guardParentChat =
      nodeResponseWriteConfig?.guardParentChat ??
      (Boolean(chatId) &&
        nodeResponseWriteConfig?.persistToDb !== false &&
        !isSkipSaveChatId(chatId));

    return await runWithContext(
      {
        runtimeControl: createWorkflowRuntimeControl({
          mode,
          appId: runningAppInfo.sourceId,
          maxRunTimes,
          maxLeafConcurrency,
          persistSubagent,
          ...(guardParentChat ? { guardParentChat: true } : {}),
          leafStopGraceMs
        }),
        checkIsStopping,
        stopSignal,
        workflowStreamResponse: gatedWorkflowStreamResponse,
        variableContext: variableState,
        memoryContext: WorkflowMemoryContext.fromHistories(runtimeHistories, {
          rootSource: runningAppInfo
        }),
        nodeResponseSink,
        checkpointContext: activeCheckpointContext,
        ...(stepMemoContext ? { stepMemoContext } : {}),
        mcpClientMemory: {},
        fileContext,
        resourceContext,
        evaluationUsage,
        sandboxContext: {
          sourceType: runningAppInfo.sourceType,
          sourceId: runningAppInfo.sourceId,
          teamId: runningAppInfo.teamId,
          userId: data.uid,
          chatId,
          responseChatItemId
        }
      },
      async (ctx) => {
        const closeWorkflowSinks = async () => {
          workflowStreamClosed = true;
          variableState.close();
          await nodeResponseSink.close();
        };
        try {
          const result = await runWorkflow({
            ...data,
            apiVersion,
            responseChatItemId,
            query: runtimeQuery,
            histories: runtimeHistories,
            timezone,
            externalProvider,
            usageId: newUsageId,
            concatUsage,
            checkpointContext: activeCheckpointContext,
            hotInterruptController,
            debugResumeNodeIds
          });
          await closeWorkflowSinks();
          // HTTP 200/SSE 正常收尾也可能包含根运行错误；只按最终摘要判断，避免子层错误误报。
          const { errorText, errorCount } = result.workflowRuntimeSummary;
          if (errorText || errorCount) markProfileError(errorText || 'Workflow run failed');

          const stopped = checkIsStopping();
          const stoppedByUser = stopped ? await resolveStoppedByUser() : false;
          return {
            ...result,
            ...(newUsageId ? { usageId: newUsageId } : {}),
            ...(stopped ? { stopped: true } : {}),
            ...(stoppedByUser ? { stoppedByUser: true } : {}),
            // 子工作流只消费 summary；完整详情由共享 writer 持久化。
            ...(nodeResponseWriteConfig.retainInMemory
              ? { flatNodeResponses: nodeResponseSink.getFlatNodeResponses() }
              : {})
          };
        } catch (error) {
          if (isFatalRethrowError(error)) {
            await closeWorkflowSinks().catch(() => undefined);
          } else {
            await closeWorkflowSinks();
          }
          throw error;
        } finally {
          Object.values(ctx.mcpClientMemory).forEach((client) => {
            client.closeConnection();
          });
        }
      }
    );
  } finally {
    // 失租/代次冲突（externalStopSignal）或非用户停止触发的优雅停机交接窗口严禁删除 Redis 共享 runId 停止键，
    // 仅停止本地监听；仅在确属终态收尾（正常结束、报错或用户主动 Stop）时才清理 Redis 停止键。
    clientAbortTracker?.cleanup();
    const shouldPreserveSharedStopSignal =
      Boolean(deferStopSignalCleanup) ||
      Boolean(externalStopSignal?.aborted) ||
      (shutdownSignal.aborted && !resolvedStoppedByUser);
    if (shouldPreserveSharedStopSignal) {
      stopController?.dispose();
    } else {
      await stopController?.cleanup();
    }
  }
}

/** 执行当前层工作流，维护独立摘要，并在返回或抛出前完成本层错误上报。 */
export const runWorkflow = async (data: RunWorkflowProps): Promise<DispatchFlowResponse> => {
  const context = getWorkflowContext();
  // 进入子工作流调度器时向父节点的追踪器登记，动态标记父节点为非叶子，避免父层提前脱钩。
  const exitParentScheduler = context.childSchedulerTracker?.enter();
  // 兼容仅传入 checkIsStopping 的单测或内部调用，统一桥接为可监听的 AbortSignal；
  // 桥接信号直接交给本层 Queue 与节点作用域，不在此处 getChildContext 克隆调用方的 runtimeControl。
  const { signal: bridgedSignal, cleanup: cleanupStopSignalBridge } = createPollingAbortSignal({
    stopSignal: context.stopSignal,
    checkIsStopping: context.checkIsStopping
  });

  // 上层已准备本次运行的变量与独立响应 Scope；runtime 只消费完整 Context。
  const { variableContext, nodeResponseSink, runtimeControl, workflowStreamResponse } = context;
  const { workflowRuntimeSummary } = nodeResponseSink;

  // 从不可变调用栈派生当前深度与根层标记，避免可变计数器与双 finally 恢复。
  const currentWorkflowDepth = getWorkflowDepth(runtimeControl);

  try {
    if (currentWorkflowDepth > 20) {
      const depthErrorText = workflowScheduleMessages.depthLimit;
      workflowRuntimeSummary.errorCount += 1;
      if (!workflowRuntimeSummary.errorText) {
        workflowRuntimeSummary.errorText = depthErrorText;
      }
      return {
        scheduleError: new UserError(depthErrorText),
        flowUsages: [],
        debugResponse: {
          memoryEdges: [],
          memoryNodes: [],
          entryNodeIds: [],
          nodeResponses: {}
        },
        [DispatchNodeResponseKeyEnum.runTimes]: 1,
        [DispatchNodeResponseKeyEnum.assistantResponses]: [],
        [DispatchNodeResponseKeyEnum.toolResponse]: { error: depthErrorText },
        [DispatchNodeResponseKeyEnum.newVariables]: variableContext.toStoreRecord(),
        workflowRuntimeSummary,
        durationSeconds: 0
      };
    }

    const isRootRuntime = isRootWorkflow(runtimeControl);

    return await observeWorkflowRun({
      attributes: {
        mode: runtimeControl.mode,
        isRoot: isRootRuntime
      },
      fn: () => {
        onWorkflowStart({
          isRootRuntime,
          mode: runtimeControl.mode,
          sessionId: data.chatId ?? '',
          userId: String(data.runningUserInfo.tmbId),
          appId: String(data.runningAppInfo.sourceId),
          appName: data.runningAppInfo.name,
          input: data.query
        });
        return withActiveSpan(
          {
            name: isRootRuntime ? 'workflow.run' : 'workflow.child.run',
            tracerName: 'fastgpt.workflow',
            attributes: {
              'fastgpt.workflow.mode': runtimeControl.mode,
              'fastgpt.workflow.depth': currentWorkflowDepth,
              'fastgpt.workflow.is_root': isRootRuntime,
              'fastgpt.workflow.app_version': data.apiVersion,
              'fastgpt.workflow.is_tool_call': isInsideToolCall(runtimeControl),
              'fastgpt.workflow.node_count': data.runtimeNodes.length,
              'fastgpt.workflow.edge_count': data.runtimeEdges.length
            }
          },
          async (workflowSpan) => {
            const startTime = Date.now();
            // 仅预检执行边。旧断点中的工具挂载边可能指向尚未展开的 MCP 子工具。
            assertWorkflowDocumentStructure({
              nodes: data.runtimeNodes,
              edges: filterWorkflowEdges(data.runtimeEdges)
            });
            await rewriteRuntimeWorkFlow({
              teamId: data.runningAppInfo.teamId,
              tmbId: data.runningUserInfo.tmbId,
              nodes: data.runtimeNodes,
              edges: data.runtimeEdges,
              lang: data.lang
            });
            // 外部工具集和 HTTP 已展开；内联 MCP 的旧暂停边先还原为聚合连接，
            // 待 ToolCall 可运行后再读取当前鉴权，避免启动阶段消费尚未产生的上游输出。
            data.runtimeEdges = filterOrphanEdges({
              edges: data.runtimeEdges,
              nodes: data.runtimeNodes,
              workflowId: data.runningAppInfo.sourceId
            });
            // Init default value
            data.retainDatasetCite = data.retainDatasetCite ?? true;

            // Start process with entry nodes or resumed checkpoint cursor
            const entryNodes = data.runtimeNodes.filter((item) => item.isEntry);
            // 统一清空全部节点的 isEntry（叶子交互节点已切换为一次性 consumeLeafInterrupt，不再依赖 isEntry 白名单）。
            data.runtimeNodes.forEach((item) => {
              item.isEntry = false;
            });

            const activeCheckpointContext =
              data.checkpointContext ??
              context.checkpointContext ??
              createWorkflowCheckpointContext();
            const priorDagCursor =
              runtimeControl.mode === 'debug' ? undefined : activeCheckpointContext.readDagCursor();

            logger.debug('Workflow run start', {
              remainingSteps: runtimeControl.budget.remainingSteps,
              ...getWorkflowSource(data.runningAppInfo)
            });
            const workflowQueue = new WorkflowQueue({
              data,
              workflowRuntimeSummary,
              stopSignal: bridgedSignal,
              checkpointContext: activeCheckpointContext,
              priorDagCursor,
              hotInterruptController: data.hotInterruptController
            });
            let runError: unknown;
            try {
              await workflowQueue.run(entryNodes.map((node) => node.nodeId));
            } catch (error) {
              runError = error;
              throw error;
            } finally {
              if (isFatalRethrowError(runError)) {
                await workflowQueue.flushUsage().catch(() => undefined);
              } else {
                await workflowQueue.flushUsage();
              }
            }
            if (workflowQueue.fatalError) {
              throw workflowQueue.fatalError;
            }
            const isStoppingNow = isStopRequested({
              stopSignal: bridgedSignal,
              checkIsStopping: context.checkIsStopping
            });
            // 收口本层断点（仅根层向客户端发射扁平 ClientInteractiveCard SSE 与挂载卡片）。
            const suspendResult = !isStoppingNow ? workflowQueue.finalizeSuspension() : undefined;

            workflowQueue.releaseLocalOutputs();
            const durationSeconds = +((Date.now() - startTime) / 1000).toFixed(2);

            workflowSpan.setAttribute('fastgpt.workflow.duration_seconds', durationSeconds);
            workflowSpan.setAttribute('fastgpt.workflow.run_times', workflowQueue.workflowRunTimes);
            workflowSpan.setAttribute(
              'fastgpt.workflow.has_interactive_response',
              Boolean(suspendResult)
            );
            workflowSpan.setStatus({ code: SpanStatusCode.OK });

            onWorkflowEnd({
              isRootRuntime,
              mode: runtimeControl.mode,
              output: workflowQueue.chatAssistantResponse
            });

            if (isRootRuntime) {
              workflowStreamResponse?.(workflowSseEvent.workflowDuration(durationSeconds));
            }

            const outputMemories = workflowQueue.memoryContext.isForked
              ? workflowQueue.memoryContext.getDelta()
              : workflowQueue.memoryContext.toRecord();

            return {
              flowUsages: workflowQueue.chatNodeUsages,
              ...(workflowQueue.scheduleError
                ? { scheduleError: workflowQueue.scheduleError }
                : {}),
              debugResponse: workflowQueue.getDebugResponse(),
              workflowInteractiveResponse: suspendResult?.clientCard,
              workflowSuspendResult: suspendResult,
              ...(workflowQueue.hotAnsweredInterrupts.length > 0
                ? { hotAnsweredInterrupts: workflowQueue.hotAnsweredInterrupts }
                : {}),
              ...(data.usageId ? { usageId: data.usageId } : {}),
              [DispatchNodeResponseKeyEnum.runTimes]: workflowQueue.workflowRunTimes,
              [DispatchNodeResponseKeyEnum.assistantResponses]: normalizeAIChatValue(
                compactAssistantPlanSnapshots(workflowQueue.chatAssistantResponse)
              ),
              [DispatchNodeResponseKeyEnum.toolResponse]: workflowQueue.toolRunResponse,
              [DispatchNodeResponseKeyEnum.newVariables]: variableContext.toStoreRecord(),
              [DispatchNodeResponseKeyEnum.memories]:
                Object.keys(outputMemories).length > 0 ? outputMemories : undefined,
              [DispatchNodeResponseKeyEnum.customFeedbacks]:
                workflowQueue.customFeedbackList.length > 0
                  ? workflowQueue.customFeedbackList
                  : undefined,
              workflowRuntimeSummary: workflowQueue.workflowRuntimeSummary,
              durationSeconds
            };
          }
        );
      },
      options: {
        getRunTimes: (result) => result[DispatchNodeResponseKeyEnum.runTimes]
      }
    });
  } finally {
    cleanupStopSignalBridge();
    exitParentScheduler?.();
  }
};
