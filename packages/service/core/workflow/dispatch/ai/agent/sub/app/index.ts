import { runtimeSummaryToNodeSummary } from '../../../../utils/summary';
import type { DispatchSubAppResponse } from '../../type';
import { createSystemToolResourceContext } from '../../../../context/resource';
import { loadChildWorkflowWithResource } from '../../../../../resource/service';
import { chatValue2RuntimePrompt } from '@fastgpt/global/core/chat/adapt';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { RunWorkflowProps } from '../../../../type';
import { SystemToolRepo } from '../../../../../../app/tool/systemTool/systemTool.repo';
import type { AppToolRuntimeType } from '@fastgpt/global/core/app/tool/type';
import { runChildAppWorkflow } from '../../../../child/runApp';
import { runPluginWorkflow } from '../../../../plugin/run';
import {
  computedAppToolUsage,
  getAppToolOwnUsage,
  getAppToolOutputError
} from '../../../../../../app/tool/runtime/utils';
import { MODERATION_BLOCKED_REPLACE_TEXT } from '@fastgpt/global/core/plugin/moderation/constants';

type Props = Pick<
  RunWorkflowProps,
  | 'lang'
  | 'requestOrigin'
  | 'timezone'
  | 'externalProvider'
  | 'uid'
  | 'chatId'
  | 'responseChatItemId'
  | 'usageId'
  | 'runningAppInfo'
  | 'runningUserInfo'
  | 'retainDatasetCite'
  | 'nodeResponseParentId'
  | 'query'
> & {
  app: {
    name: string;
    avatar?: string;
    id: string;
    // Agent 工具固定版本需要与 schema 加载阶段保持一致。
    version?: string;
    /** 系统 Workflow Tool 的 commercial id；存在时跳过用户态 App 鉴权。 */
    systemToolId?: string;
  };
  userChatInput: string;
  customAppVariables: Record<string, any>;
};

export const dispatchApp = async (props: Props): Promise<DispatchSubAppResponse> => {
  const { app, customAppVariables, userChatInput, ...data } = props;
  const { flowUsages, workflowSuspendResult, resolvedVariables, text, runtimeSummary } =
    await runChildAppWorkflow({
      ...data,
      appId: app.id,
      versionId: app.version,
      resourceType: 'tool',
      userChatInput,
      rawVariables: customAppVariables
    });

  // AgentV2 子应用固定关闭 stream；子流程 transcript 不属于父 Agent 的上下文，
  // 仅通过 response/nodeResponse/usage/interactive 返回，避免 child answer 被重复拼入最终回答。
  const hasModerationBlock = !!runtimeSummary.hasModerationBlock;
  const isSuspended = Boolean(workflowSuspendResult);
  const finalText = hasModerationBlock ? MODERATION_BLOCKED_REPLACE_TEXT : text;
  return {
    response: finalText,
    ...(!hasModerationBlock && !isSuspended && !!runtimeSummary.errorCount
      ? { errorMessage: runtimeSummary.errorText || 'Run workflow failed' }
      : {}),
    usages: flowUsages,
    nodeSummary: runtimeSummaryToNodeSummary(runtimeSummary),
    interactive: workflowSuspendResult?.pendingInterrupts,
    nodeResponse: {
      moduleType: FlowNodeTypeEnum.appModule,
      moduleName: app.name,
      moduleLogo: app.avatar,
      totalPoints: 0,
      toolInput: {
        userChatInput,
        ...resolvedVariables
      },
      toolRes: finalText,
      childResponseCount: runtimeSummary.childResponseCount
    }
  };
};

export const dispatchPlugin = async (props: Props): Promise<DispatchSubAppResponse> => {
  const { runningAppInfo, runningUserInfo, app, customAppVariables, userChatInput, ...data } =
    props;
  // plugin 子应用不接收普通 userChatInput；这里解构只为了避免透传给 runWorkflow。
  void userChatInput;

  const { workflowTool, externalProviderTmbId, billingTool, resourceContext } = await (async () => {
    if (app.systemToolId) {
      const systemToolRuntime = await SystemToolRepo.getInstance().getSystemToolWorkflowRuntime({
        pluginId: app.systemToolId,
        version: app.version
      });

      const resolvedTool: AppToolRuntimeType = {
        id: systemToolRuntime.id,
        teamId: systemToolRuntime.teamId,
        tmbId: systemToolRuntime.tmbId,
        name: systemToolRuntime.name,
        avatar: systemToolRuntime.avatar || '',
        showStatus: true,
        currentCost: systemToolRuntime.currentCost ?? 0,
        systemKeyCost: systemToolRuntime.systemKeyCost ?? 0,
        nodes: systemToolRuntime.nodes,
        edges: systemToolRuntime.edges,
        chatConfig: systemToolRuntime.chatConfig ?? {},
        hasTokenFee: !!systemToolRuntime.hasTokenFee,
        associatedPluginId: systemToolRuntime.associatedPluginId
      };

      return {
        workflowTool: resolvedTool,
        // 系统 Workflow 没有调用者可访问的 App 记录，沿用当前工作流的用户上下文。
        externalProviderTmbId: systemToolRuntime.tmbId ?? runningAppInfo.tmbId,
        billingTool: systemToolRuntime,
        // 系统工具由管理员发布：内部静态资源直接写入快照免鉴权，未命中快照的资源仍按运行人鉴权。
        resourceContext: createSystemToolResourceContext({
          nodes: systemToolRuntime.nodes,
          chatConfig: systemToolRuntime.chatConfig
        })
      };
    }

    // 个人工具按资源快照或运行人校验 App 权限，并切换到工具自身的 Version 快照。
    const { appData, childVersion, resourceContext } = await loadChildWorkflowWithResource({
      appId: app.id,
      versionId: app.version,
      tmbId: runningUserInfo.tmbId,
      type: 'tool'
    });

    const resolvedTool: AppToolRuntimeType = {
      id: String(appData._id),
      teamId: appData.teamId,
      tmbId: appData.tmbId,
      name: appData.name,
      avatar: appData.avatar || '',
      showStatus: true,
      currentCost: 0,
      systemKeyCost: 0,
      nodes: childVersion.nodes,
      edges: childVersion.edges,
      chatConfig: childVersion.chatConfig,
      hasTokenFee: false
    };

    return {
      workflowTool: resolvedTool,
      externalProviderTmbId: appData.tmbId,
      billingTool: undefined,
      resourceContext
    };
  })();

  const {
    assistantResponses = [],
    flowUsages,
    workflowSuspendResult,
    runtimeSummary,
    isSuspended,
    childrenPoints,
    outputFilterMap,
    workflowToolVariables
  } = await runPluginWorkflow({
    ...data,
    runningAppInfo,
    runningUserInfo,
    workflowTool,
    workflowToolResourceContext: resourceContext,
    rawVariables: customAppVariables,
    externalProviderTmbId,
    histories: [],
    stream: false,
    forbidStream: true,
    isToolCall: true,
    memoryScopeSegment: `app:${workflowTool.id}`,
    shouldStoreChildNodeResponses: true,
    mergeMemoryToParent: true
  });

  const hasModerationBlock = !!runtimeSummary.hasModerationBlock;
  const pluginOutput = isSuspended ? undefined : runtimeSummary.pluginOutput;
  const pluginOutputError =
    billingTool && !isSuspended
      ? getAppToolOutputError({ plugin: billingTool, pluginOutput })
      : undefined;
  const { text: assistantText } = chatValue2RuntimePrompt(assistantResponses);
  const filteredPluginOutput = pluginOutput
    ? Object.keys(pluginOutput)
        .filter((key) => outputFilterMap[key])
        .reduce<Record<string, any>>((acc, key) => {
          acc[key] = pluginOutput[key];
          return acc;
        }, {})
    : undefined;

  const response = hasModerationBlock
    ? MODERATION_BLOCKED_REPLACE_TEXT
    : filteredPluginOutput
      ? JSON.stringify(
          pluginOutputError
            ? { ...filteredPluginOutput, error: pluginOutputError }
            : filteredPluginOutput
        )
      : isSuspended
        ? assistantText
        : 'Run workflow tool failed';

  // 先判挂起再判 !pluginOutput，根除子插件交互暂停时误报错误并清零计费的缺陷。
  const errorMessage =
    hasModerationBlock || isSuspended
      ? undefined
      : !!runtimeSummary.errorCount
        ? runtimeSummary.errorText || 'Run workflow tool failed'
        : !pluginOutput
          ? 'Run workflow tool failed'
          : pluginOutputError;

  const usagePoints = billingTool
    ? isSuspended
      ? billingTool.hasTokenFee
        ? childrenPoints
        : 0
      : await computedAppToolUsage({
          plugin: billingTool,
          childrenUsage: flowUsages,
          error: !!errorMessage
        })
    : childrenPoints;
  const ownUsagePoints =
    billingTool && !isSuspended
      ? getAppToolOwnUsage({ plugin: billingTool, error: !!errorMessage })
      : 0;
  const childUsagePoints = Math.max(0, usagePoints - ownUsagePoints);
  const runtimeNodeSummary = runtimeSummaryToNodeSummary(
    app.systemToolId
      ? {
          ...runtimeSummary,
          // System workflow internals are invisible to the caller and must not affect its
          // user-facing LLM token summary.
          llmInputTokens: 0,
          llmOutputTokens: 0
        }
      : runtimeSummary
  );
  const nodeSummary = (() => {
    const summary = { ...runtimeNodeSummary };
    delete summary.totalPoints;
    if (childUsagePoints) summary.totalPoints = childUsagePoints;
    return Object.keys(summary).length > 0 ? summary : undefined;
  })();
  const usages = billingTool
    ? [
        {
          moduleName: app.name,
          totalPoints: usagePoints
        }
      ]
    : flowUsages;

  // AgentV2 插件子流程同样固定关闭 stream，不把 child transcript 透传给父 Agent。
  return {
    response,
    ...(errorMessage ? { errorMessage } : {}),
    usages,
    nodeSummary,
    interactive: workflowSuspendResult?.pendingInterrupts,
    nodeResponse: {
      moduleType: FlowNodeTypeEnum.pluginModule,
      moduleName: app.name,
      moduleLogo: app.avatar,
      totalPoints: ownUsagePoints,
      toolInput: workflowToolVariables,
      toolRes: hasModerationBlock ? MODERATION_BLOCKED_REPLACE_TEXT : pluginOutput || {},
      childResponseCount: runtimeSummary.childResponseCount,
      ...(errorMessage ? { errorText: errorMessage } : {})
    }
  };
};
