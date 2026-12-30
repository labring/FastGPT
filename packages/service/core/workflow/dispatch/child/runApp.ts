import { PendingUsageSchema, toolCharge, workflowSummary } from '../utils/usage';
import { chargeLabels, UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { summarizeUsage } from '@fastgpt/global/support/wallet/usage/tools';
import z from 'zod';
import { isUnrecoverableWorkflowPersistenceError } from '../../../chat/nodeResponseStorage';
import type {
  ChatItemMiniType,
  UserChatItemFileItemType,
  UserChatItemValueItemType
} from '@fastgpt/global/core/chat/type';
import { createWorkflowRuntimeSummary, getWorkflowRuntimeSummary } from '../utils/summary';

import { runWorkflow } from '../index';
import type { RunWorkflowProps } from '../type';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import {
  getWorkflowEntryNodeIds,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import { type NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';

import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { getNodeErrResponse, getHistories, safePoints } from '../utils';
import { getWorkflowFileVariableInputs, WorkflowVariableState } from '../context/variables';
import { chatValue2RuntimePrompt, runtimePrompt2ChatsValue } from '@fastgpt/global/core/chat/adapt';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import {
  getWorkflowContext,
  hasAppCycle,
  isInsideToolCall,
  isWorkflowStopping,
  pushWorkflowCallFrame,
  runWithDerivedWorkflowFileContext,
  runWithContext,
  type WorkflowRuntimeControl
} from '../context';
import { UserError } from '@fastgpt/global/common/error/utils';
import type { WorkflowFileInput } from '../context/file';
import { WorkflowMemoryContext } from '../context/memory';
import type { WorkflowNodeResponseScopeOptions } from '../context/nodeResponse';
import type { WorkflowCheckpointContext } from '../../checkpoint/type';
import type { WorkflowResponseType } from '@fastgpt/global/core/workflow/runtime/sse';
import type {
  RuntimeNodeItemType,
  WorkflowResourceContext
} from '@fastgpt/global/core/workflow/runtime/type';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import { loadChildWorkflowWithResource } from '../../resource/service';
import { getUserChatInfo } from '../../../../support/user/team/utils';
import { MODERATION_BLOCKED_REPLACE_TEXT } from '@fastgpt/global/core/plugin/moderation/constants';

export const ChildWorkflowCheckpointStateSchema = z.object({
  pendingUsage: PendingUsageSchema,
  childVariables: z.record(z.string(), z.any()).optional(),
  clearedVariableKeys: z.array(z.string()).optional(),
  childMemories: z.record(z.string(), z.any()).optional()
});
export type ChildWorkflowCheckpointState = z.infer<typeof ChildWorkflowCheckpointStateSchema>;

/** 从子工作流断点状态还原变量覆盖快照（保留显式清空为 undefined 的键）。 */
const restoreChildCheckpointVariables = (
  state?: Pick<ChildWorkflowCheckpointState, 'childVariables' | 'clearedVariableKeys'>
): Record<string, unknown> | undefined => {
  if (!state) return undefined;
  const restored: Record<string, unknown> = { ...(state.childVariables ?? {}) };
  for (const key of state.clearedVariableKeys ?? []) {
    restored[key] = undefined;
  }
  return restored;
};

/** 统一保存或清理子工作流断点状态（暂停时自动派生 clearedVariableKeys 与记忆差量，非停止终态清理作用域）。 */
const finalizeChildWorkflowCheckpoint = ({
  parentCheckpointContext,
  isSuspended,
  isStopping,
  storeVariables,
  childMemoryContext,
  extraState
}: {
  parentCheckpointContext?: WorkflowCheckpointContext;
  isSuspended: boolean;
  isStopping: boolean;
  storeVariables?: Record<string, unknown>;
  childMemoryContext: WorkflowMemoryContext;
  extraState?: Record<string, unknown>;
}) => {
  if (!parentCheckpointContext) return;
  if (isSuspended) {
    const clearedVariableKeys = storeVariables
      ? Object.entries(storeVariables)
          .filter(([, value]) => value === undefined)
          .map(([key]) => key)
      : [];
    const childMemoryDelta = childMemoryContext.getDelta();
    parentCheckpointContext.writeNodeState({
      ...extraState,
      childVariables: storeVariables,
      ...(clearedVariableKeys.length ? { clearedVariableKeys } : {}),
      ...(Object.keys(childMemoryDelta).length > 0 ? { childMemories: childMemoryDelta } : {})
    });
  } else if (!isStopping) {
    parentCheckpointContext.clearScope();
  }
};

export type ExecuteChildWorkflowMemoryScope = {
  segment?: string;
  history?: ChatItemMiniType[] | number;
  histories?: ChatItemMiniType[];
  isolated?: boolean;
};

export type ExecuteChildWorkflowPrepareParams = {
  runtimeNodes: RuntimeNodeItemType[];
  runtimeVariables: Record<string, any>;
  filterFiles: <File extends WorkflowFileInput>(files: File[]) => File[];
  isResumingChild: boolean;
  isPaymentPauseResume: boolean;
};

export type ExecuteChildWorkflowParams = Omit<
  RunWorkflowProps,
  | 'runtimeNodes'
  | 'runtimeEdges'
  | 'chatConfig'
  | 'histories'
  | 'stream'
  | 'query'
  | 'runningAppInfo'
> & {
  childRunningAppInfo: RunWorkflowProps['runningAppInfo'];
  externalProviderTmbId?: string;
  childVersion: {
    nodes: AppVersionSchemaType['nodes'];
    edges: AppVersionSchemaType['edges'];
    chatConfig?: AppVersionSchemaType['chatConfig'];
  };
  resourceContext: WorkflowResourceContext;
  query?: RunWorkflowProps['query'];
  histories: ChatItemMiniType[];
  inputVariables: Record<string, any>;
  extraFiles?: WorkflowFileInput[];
  memoryScope?: ExecuteChildWorkflowMemoryScope;
  restoredCheckpointState?: ChildWorkflowCheckpointState;
  stream: boolean;
  workflowStreamResponse?: WorkflowResponseType;
  workflowToolCharge?: { waivePoints: boolean };
  runtimeControlOverrides?: Partial<WorkflowRuntimeControl>;
  nodeResponseScopeOverrides?: Omit<WorkflowNodeResponseScopeOptions, 'workflowRuntimeSummary'>;
  prepareExecution?: (params: ExecuteChildWorkflowPrepareParams) => {
    runtimeNodes?: RuntimeNodeItemType[];
    query?: UserChatItemValueItemType[];
  };
  getCheckpointExtraState?: (
    result: Awaited<ReturnType<typeof runWorkflow>>
  ) => Record<string, unknown> | undefined;
};

/**
 * 纯基础设施内核：统一执行子应用、工作流插件与 Tool 子 Agent 工作流，零 `isTool` / `resourceType` 分支。
 *
 * 集中收敛子断点读写/派生/清理、记忆作用域派生、派生文件上下文、子变量初始化与运行时摘要聚合；
 * 上层编排仅通过 `prepareExecution` 与 `getCheckpointExtraState` 注入插件入参或子 Agent 扩展断点字段。
 */
export const executeChildWorkflow = async ({
  childRunningAppInfo,
  externalProviderTmbId,
  childVersion,
  resourceContext,
  query,
  histories,
  inputVariables,
  extraFiles = [],
  memoryScope,
  restoredCheckpointState,
  stream,
  workflowStreamResponse,
  runtimeControlOverrides,
  workflowToolCharge,
  nodeResponseScopeOverrides,
  prepareExecution,
  getCheckpointExtraState,
  ...workflowProps
}: ExecuteChildWorkflowParams) => {
  const parentContext = getWorkflowContext();
  const parentCheckpointContext = parentContext.checkpointContext;
  const isResumingChild = Boolean(parentCheckpointContext?.isOnResumePath());
  // 跨应用压栈公共入口统一拦截递归环路（覆盖画布子应用、插件与子 Agent 工具），保留同 App 容器与合法断点恢复语义。
  if (!isResumingChild && hasAppCycle(parentContext.runtimeControl, childRunningAppInfo.sourceId)) {
    throw new UserError(
      `Recursive workflow invocation detected for app "${childRunningAppInfo.name}" (${childRunningAppInfo.sourceId}).`
    );
  }
  const isPaymentPauseResume = Boolean(parentCheckpointContext?.hasPaymentPauseInScope('child'));
  const restoredState =
    restoredCheckpointState ??
    (isResumingChild
      ? parentCheckpointContext?.readNodeState(ChildWorkflowCheckpointStateSchema)
      : undefined);
  const checkpointVariables = restoreChildCheckpointVariables(restoredState);

  const childMemoryContext = memoryScope?.isolated
    ? WorkflowMemoryContext.fromRecord({})
    : parentContext.memoryContext.fork(memoryScope?.segment, {
        history: memoryScope?.history,
        histories: memoryScope?.histories,
        hasInteractiveResume: isResumingChild
      });
  if (restoredState?.childMemories) {
    childMemoryContext.merge(restoredState.childMemories);
  }
  const childCheckpointContext = parentCheckpointContext?.forkScope('child');

  const { nodes, edges, chatConfig = {} } = childVersion;
  const baseRuntimeNodes = storeNodes2RuntimeNodes(
    nodes,
    isResumingChild ? [] : getWorkflowEntryNodeIds(nodes)
  );
  const runtimeEdges = storeEdges2RuntimeEdges(edges);

  const { externalProvider } = await getUserChatInfo(
    externalProviderTmbId ?? childRunningAppInfo.tmbId
  );

  return runWithDerivedWorkflowFileContext({
    query,
    histories,
    files: [
      ...extraFiles,
      ...getWorkflowFileVariableInputs({
        variablesConfig: chatConfig.variables ?? [],
        inputVariables,
        checkpointVariables
      })
    ],
    resourceContext,
    fn: async ({ resolveInputFile, query: childQuery, histories: childHistories, filterFiles }) => {
      const childrenVariableState = await WorkflowVariableState.create({
        timezone: workflowProps.timezone,
        runningAppInfo: childRunningAppInfo,
        chatId: workflowProps.chatId,
        responseChatItemId: workflowProps.responseChatItemId,
        histories: childHistories,
        uid: workflowProps.uid,
        variablesConfig: chatConfig.variables ?? [],
        inputVariables,
        checkpointVariables,
        externalVariables: externalProvider?.externalWorkflowVariables,
        sourceVariableState: getWorkflowContext().variableContext,
        resolveInputFile
      });

      const prepared = prepareExecution?.({
        runtimeNodes: baseRuntimeNodes,
        runtimeVariables: childrenVariableState.toRuntimeRecord(),
        filterFiles,
        isResumingChild,
        isPaymentPauseResume
      });
      const runtimeNodes = prepared?.runtimeNodes ?? baseRuntimeNodes;
      const effectiveQuery = prepared?.query ?? childQuery;

      const derivedParentContext = getWorkflowContext();
      const { sourceId, name } = childRunningAppInfo;
      const summary = workflowSummary({
        usageId: workflowProps.usageId,
        scopePath: parentCheckpointContext?.scopePath,
        call: { kind: workflowToolCharge ? 'tool' : 'app', targetId: sourceId },
        pending: isResumingChild ? restoredState?.pendingUsage : undefined
      });
      // 本层汇总和回调共用已加载的调用目标。嵌套回调始终归到最外层汇总行。
      const charge = {
        summaryId: summary.summaryId,
        ...(workflowToolCharge
          ? toolCharge(sourceId, name)
          : {
              itemType: UsageItemTypeEnum.appCall as const,
              appId: sourceId,
              moduleName: name || chargeLabels.appCall
            })
      };
      const parentCharge = derivedParentContext.parentCharge;
      const childContext = derivedParentContext.getChildContext({
        parentCharge: {
          ...(parentCharge ?? charge),
          waivePoints: parentCharge?.waivePoints || workflowToolCharge?.waivePoints
        },
        workflowStreamResponse,
        memoryContext: childMemoryContext,
        checkpointContext: childCheckpointContext,
        stepMemoContext: derivedParentContext.stepMemoContext?.forkScope('child'),
        ...(runtimeControlOverrides ? { runtimeControl: runtimeControlOverrides } : {}),
        variableContext: childrenVariableState,
        nodeResponseSink: derivedParentContext.nodeResponseSink.getChildContext({
          workflowRuntimeSummary: createWorkflowRuntimeSummary(),
          ...(workflowProps.nodeResponseParentId !== undefined
            ? { defaultParentId: workflowProps.nodeResponseParentId }
            : {}),
          ...nodeResponseScopeOverrides
        })
      });

      const result = await runWithContext(childContext, () =>
        runWorkflow({
          ...workflowProps,
          checkpointContext: childCheckpointContext,
          stream,
          runningAppInfo: childRunningAppInfo,
          runtimeNodes,
          runtimeEdges,
          histories: childHistories,
          query: effectiveQuery,
          chatConfig
        })
      );

      const isSuspended = Boolean(result.workflowSuspendResult);
      const isStopping = isWorkflowStopping(derivedParentContext);
      finalizeChildWorkflowCheckpoint({
        parentCheckpointContext,
        isSuspended,
        isStopping,
        storeVariables: isSuspended ? childrenVariableState.toStoreRecord() : undefined,
        childMemoryContext,
        extraState: isSuspended
          ? {
              ...getCheckpointExtraState?.(result),
              ...summary.checkpoint()
            }
          : undefined
      });

      const runtimeSummary = getWorkflowRuntimeSummary({
        workflowRuntimeSummary: result.workflowRuntimeSummary
      });

      return {
        ...result,
        childCharge: { ...charge, ...summarizeUsage(result.flowUsages) },
        childRunningAppInfo,
        runtimeSummary,
        isSuspended,
        isStopping,
        isResumingChild,
        childQuery: effectiveQuery,
        childHistories
      };
    }
  });
};

/**
 * 加载并执行画布子应用工作流（供画布 `appModule` 与兼容旧节点 `abandoned/runApp` 使用）。
 * Tool 模式子 Agent 位于 `dispatch/ai/agent/sub/app/`，此处仅保留画布语义。
 */
export const runChildAppWorkflow = async ({
  appId,
  versionId,
  userChatInput,
  history,
  userInputFiles = [],
  rawVariables = {},
  forbidStream = false,
  ...workflowProps
}: Omit<
  RunWorkflowProps,
  'runtimeNodes' | 'runtimeEdges' | 'chatConfig' | 'histories' | 'stream'
> & {
  stream?: boolean;
  histories?: ChatItemMiniType[];
  node?: { nodeId?: string };
  usagePush?: ModuleDispatchProps<any>['usagePush'];
  nodeSummary?: ModuleDispatchProps<any>['nodeSummary'];
  appId: string;
  versionId?: string;
  userChatInput: string;
  history?: ChatItemMiniType[] | number;
  userInputFiles?: UserChatItemFileItemType[];
  rawVariables?: Record<string, any>;
  forbidStream?: boolean;
}) => {
  const { appData, childVersion, resourceContext } = await loadChildWorkflowWithResource({
    appId,
    versionId,
    tmbId: workflowProps.runningUserInfo.tmbId,
    type: 'agent'
  });
  const targetAppId = String(appData._id);
  const isChatAgent = appData.type === AppTypeEnum.chatAgent;

  const parentContext = getWorkflowContext();
  if (!forbidStream && workflowProps.stream) {
    parentContext.workflowStreamResponse?.(workflowSseEvent.answerDelta('\n'));
  }

  const { fileUrlList: _omitFileUrlList, ...childrenAppVariables } = rawVariables;
  const parentCheckpointContext = parentContext.checkpointContext;
  const isResumingChild = Boolean(parentCheckpointContext?.isOnResumePath());
  const isPaymentPauseResume = Boolean(parentCheckpointContext?.hasPaymentPauseInScope('child'));

  // 欠费暂停恢复时绝不以 "continue" 覆盖子应用真实入参（防止子流程 WorkflowStart 尚未执行时入参被破坏）。
  const theQuery =
    isResumingChild && !isPaymentPauseResume
      ? workflowProps.query
      : runtimePrompt2ChatsValue({ files: userInputFiles, text: userChatInput });

  // ChatAgent 不支持外部配置聊天记录，运行时直接透传父级历史并由内部 AgentNode 应用默认 50 轮限制。
  const effectiveHistory = isChatAgent ? undefined : history;
  const parentHistories = workflowProps.histories ?? [];
  const inputHistories = isChatAgent
    ? parentHistories
    : getHistories(effectiveHistory, parentHistories);

  const workflowResult = await executeChildWorkflow({
    ...workflowProps,
    childRunningAppInfo: {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: targetAppId,
      teamId: String(appData.teamId),
      tmbId: String(appData.tmbId),
      name: appData.name,
      isChildApp: true
    },
    childVersion,
    resourceContext,
    query: theQuery,
    histories: inputHistories,
    inputVariables: childrenAppVariables,
    memoryScope: {
      segment: workflowProps.node?.nodeId ? `node:${workflowProps.node.nodeId}` : undefined,
      history: effectiveHistory,
      histories: inputHistories
    },
    stream: forbidStream ? false : Boolean(workflowProps.stream),
    workflowStreamResponse: forbidStream ? undefined : parentContext.workflowStreamResponse,
    runtimeControlOverrides: {
      callStack: pushWorkflowCallFrame(parentContext.runtimeControl, {
        kind: 'workflow',
        appId: targetAppId
      })
    }
  });

  // ChatAgent 的 AgentNode 将包含工具中间轮次与交互恢复前序轮次的完整过程文本写入 toolResponse，
  // 而 assistantResponses 仅保留当前轮次的聊天气泡，优先取 toolResponse 以与原生 AgentNode 保持一致。
  const text =
    isChatAgent && typeof workflowResult.toolResponse === 'string'
      ? workflowResult.toolResponse
      : chatValue2RuntimePrompt(workflowResult.assistantResponses).text;
  const { runtimeSummary, childCharge, flowUsages } = workflowResult;
  const totalPoints = flowUsages.reduce((sum, item) => sum + safePoints(item.totalPoints), 0);
  if (flowUsages.length) workflowProps.usagePush?.([{ ...childCharge, totalPoints }]);
  workflowProps.nodeSummary?.mergeNodeSummary({
    llmInputTokens: runtimeSummary.llmInputTokens,
    llmOutputTokens: runtimeSummary.llmOutputTokens,
    totalPoints: Math.max(runtimeSummary.totalPoints ?? 0, totalPoints),
    citeCollectionIds: runtimeSummary.citeCollectionIds
  });

  const completeMessages = workflowResult.childHistories.concat(
    workflowResult.isResumingChild
      ? []
      : [{ obj: ChatRoleEnum.Human, value: workflowResult.childQuery }],
    { obj: ChatRoleEnum.AI, value: workflowResult.assistantResponses }
  );

  return {
    ...workflowResult,
    appData,
    text,
    completeMessages
  };
};

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.userChatInput]: string;
  [NodeInputKeyEnum.history]?: ChatItemMiniType[] | number;
  [NodeInputKeyEnum.fileUrlList]?: string[];
  [NodeInputKeyEnum.forbidStream]?: boolean;
}>;
type Response = DispatchNodeResultType<{
  [NodeOutputKeyEnum.answerText]: string;
  [NodeOutputKeyEnum.history]: ChatItemMiniType[];
}>;

/**
 * 执行子应用并保留输出、消耗和交互状态。子流程未捕获错误投影到父节点错误分支；
 * 原始异常已在子流程记录，这里只传递失败文本，避免逐层重复记录同一异常。
 */
export const dispatchRunAppNode = async (props: Props): Promise<Response> => {
  const {
    query,
    node: { pluginId: appId, version },
    params: {
      system_forbid_stream = false,
      userChatInput,
      history,
      fileUrlList,
      ...childrenAppVariables
    }
  } = props;
  const { files } = chatValue2RuntimePrompt(query);
  const isResumingChild = Boolean(getWorkflowContext().checkpointContext?.isOnResumePath());
  const userInputFiles = fileUrlList
    ? await getWorkflowContext().fileContext.prepareFiles({
        files: fileUrlList.map((url) => ({ url }))
      })
    : files;

  if (!isResumingChild && !userChatInput && userInputFiles.length === 0) {
    return getNodeErrResponse({ error: 'Input is empty' });
  }
  if (!appId) {
    return getNodeErrResponse({ error: 'pluginId is empty' });
  }

  try {
    const {
      appData,
      assistantResponses,
      runTimes,
      workflowSuspendResult,
      system_memories,
      customFeedbacks,
      completeMessages,
      text,
      runtimeSummary
    } = await runChildAppWorkflow({
      ...props,
      appId,
      versionId: version,
      userChatInput,
      history,
      userInputFiles,
      rawVariables: childrenAppVariables,
      forbidStream: system_forbid_stream
    });

    // 详情由子流程独立发布，父流程需要从摘要显式接收未捕获错误，才能触发自己的错误分支。
    const insideToolCall = isInsideToolCall(getWorkflowContext().runtimeControl);
    const isToolModerationBlocked = Boolean(insideToolCall && runtimeSummary.hasModerationBlock);
    if (insideToolCall) {
      props.nodeSummary?.mergeNodeSummary({
        ...(runtimeSummary.hasModerationBlock ? { hasModerationBlock: true } : {}),
        ...(runtimeSummary.hasToolResultModerated ? { hasToolResultModerated: true } : {})
      });
    }
    const effectiveText = isToolModerationBlocked ? MODERATION_BLOCKED_REPLACE_TEXT : text;
    const errorText =
      !isToolModerationBlocked && !workflowSuspendResult && runtimeSummary.errorCount > 0
        ? runtimeSummary.errorText || 'Run workflow failed'
        : undefined;
    return {
      data: {
        [NodeOutputKeyEnum.answerText]: effectiveText,
        [NodeOutputKeyEnum.history]: completeMessages
      },
      ...(errorText !== undefined && {
        error: { [NodeOutputKeyEnum.errorText]: errorText }
      }),
      [DispatchNodeResponseKeyEnum.answerText]: isToolModerationBlocked ? undefined : effectiveText,
      system_memories,
      [DispatchNodeResponseKeyEnum.interactive]: workflowSuspendResult
        ? {
            type: 'suspended',
            pendingInterrupts: workflowSuspendResult.pendingInterrupts
          }
        : undefined,
      assistantResponses: system_forbid_stream || isToolModerationBlocked ? [] : assistantResponses,
      [DispatchNodeResponseKeyEnum.runTimes]: runTimes,
      [DispatchNodeResponseKeyEnum.nodeResponse]: {
        moduleLogo: appData.avatar,
        query: userChatInput,
        ...(isToolModerationBlocked
          ? { toolRes: MODERATION_BLOCKED_REPLACE_TEXT }
          : { textOutput: effectiveText }),
        childResponseCount: runtimeSummary.childResponseCount,
        ...(errorText !== undefined && { errorText })
      },
      [DispatchNodeResponseKeyEnum.toolResponse]: errorText ?? effectiveText,
      [DispatchNodeResponseKeyEnum.customFeedbacks]: customFeedbacks
    };
  } catch (error) {
    if (isUnrecoverableWorkflowPersistenceError(error)) throw error;
    return getNodeErrResponse({ error });
  }
};
