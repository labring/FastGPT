import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { maskSecretValue } from '../../../../utils/maskSecretValue';
import {
  createWorkflowRuntimeSummary,
  getWorkflowRuntimeSummary,
  runtimeSummaryToNodeSummary
} from '../../../../utils/summary';
import {
  getWorkflowContext,
  runWithContext,
  runWithDerivedWorkflowFileContext
} from '../../../../context';
import type { DispatchSubAppResponse } from '../../type';
import { createSystemToolResourceContext } from '../../../../context/resource';
import { loadChildWorkflowWithResource } from '../../../../../resource/service';
import { getUserChatInfo } from '../../../../../../../support/user/team/utils';
import { runWorkflow } from '../../../../../../../core/workflow/dispatch';
import {
  getWorkflowEntryNodeIds,
  rewriteNodeOutputByHistories,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import { chatValue2RuntimePrompt } from '@fastgpt/global/core/chat/adapt';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { serverGetWorkflowToolRunUserQuery } from '../../../../../../app/tool/workflowTool/utils';
import {
  filterWorkflowToolInputVariables,
  getWorkflowToolInputsFromStoreNodes
} from '@fastgpt/global/core/app/tool/workflowTool/utils';
import type { RunWorkflowProps } from '../../../../type';
import { SystemToolRepo } from '../../../../../../app/tool/systemTool/systemTool.repo';
import { decryptSecretValue } from '../../../../../../../common/secret/utils';
import {
  getWorkflowFileInputsFromValue,
  getWorkflowFileVariableInputs,
  WorkflowVariableState
} from '../../../../context/variables';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { runChildAppWorkflow } from '../../../../child/runApp';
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
  | 'lastInteractive'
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
  const {
    flowUsages,
    workflowInteractiveResponse,
    resolvedVariables,
    variablesConfig,
    text,
    runtimeSummary
  } = await runChildAppWorkflow({
    ...data,
    lastInteractive: props.lastInteractive,
    appId: app.id,
    versionId: app.version,
    resourceType: 'tool',
    userChatInput,
    rawVariables: customAppVariables
  });

  const toolInput: Record<string, unknown> = { userChatInput, ...resolvedVariables };
  for (const { key, type } of variablesConfig ?? []) {
    if (type === VariableInputEnum.password && Object.hasOwn(resolvedVariables, key)) {
      toolInput[key] = maskSecretValue(decryptSecretValue(resolvedVariables[key]));
    }
  }

  // AgentV2 子应用固定关闭 stream；子流程 transcript 不属于父 Agent 的上下文，
  // 仅通过 response/nodeResponse/usage/interactive 返回，避免 child answer 被重复拼入最终回答。
  const hasModerationBlock = !!runtimeSummary.hasModerationBlock;
  const finalText = hasModerationBlock ? MODERATION_BLOCKED_REPLACE_TEXT : text;
  return {
    response: finalText,
    ...(!hasModerationBlock && !!runtimeSummary.errorCount
      ? { errorMessage: runtimeSummary.errorText || 'Run workflow failed' }
      : {}),
    usages: flowUsages,
    nodeSummary: runtimeSummaryToNodeSummary(runtimeSummary),
    interactive: workflowInteractiveResponse,
    nodeResponse: {
      moduleType: FlowNodeTypeEnum.appModule,
      moduleName: app.name,
      moduleLogo: app.avatar,
      totalPoints: 0,
      toolInput,
      toolRes: finalText,
      childResponseCount: runtimeSummary.childResponseCount
    }
  };
};

export const dispatchPlugin = async (props: Props): Promise<DispatchSubAppResponse> => {
  const { runningAppInfo, runningUserInfo, app, customAppVariables, userChatInput, ...data } =
    props;
  const memoryContext = getWorkflowContext().memoryContext;
  const { variableContext: variableState } = getWorkflowContext();
  // plugin 子应用不接收普通 userChatInput；这里解构只为了避免透传给 runWorkflow。
  void userChatInput;

  const {
    nodes,
    edges,
    chatConfig,
    childAppInfo,
    externalProviderTmbId,
    billingTool,
    resourceContext
  } = await (async () => {
    if (app.systemToolId) {
      const systemToolRuntime = await SystemToolRepo.getInstance().getSystemToolWorkflowRuntime({
        pluginId: app.systemToolId,
        version: app.version
      });

      return {
        nodes: systemToolRuntime.nodes,
        edges: systemToolRuntime.edges,
        chatConfig: systemToolRuntime.chatConfig ?? {},
        childAppInfo: {
          sourceId: systemToolRuntime.id,
          teamId: systemToolRuntime.teamId,
          tmbId: systemToolRuntime.tmbId,
          name: systemToolRuntime.name
        },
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

    return {
      nodes: childVersion.nodes,
      edges: childVersion.edges,
      chatConfig: childVersion.chatConfig,
      childAppInfo: {
        sourceId: String(appData._id),
        teamId: appData.teamId,
        tmbId: appData.tmbId,
        name: appData.name
      },
      externalProviderTmbId: appData.tmbId,
      billingTool: undefined,
      resourceContext
    };
  })();
  const pluginInputs = getWorkflowToolInputsFromStoreNodes(nodes);
  const maskedPasswords: Record<string, string> = {};
  const workflowToolVariables = filterWorkflowToolInputVariables({
    inputs: pluginInputs,
    variables: customAppVariables
  });

  // Rewrite children app variables
  const { externalProvider } = await getUserChatInfo(externalProviderTmbId);
  const childRunningAppInfo = {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: childAppInfo.sourceId,
    teamId: String(childAppInfo.teamId || runningAppInfo.teamId),
    tmbId: String(childAppInfo.tmbId || runningAppInfo.tmbId),
    name: childAppInfo.name,
    isChildApp: true
  };
  const childMemoryContext = memoryContext.fork(`app:${childRunningAppInfo.sourceId}`);
  const checkpointVariables = data.lastInteractive
    ? childMemoryContext.readVariableCheckpoint({ runningAppInfo: childRunningAppInfo })
    : undefined;
  const childFileInputs = [
    ...getWorkflowFileVariableInputs({
      variablesConfig: chatConfig.variables ?? [],
      inputVariables: {},
      checkpointVariables
    }),
    ...nodes.flatMap((node) =>
      node.flowNodeType === FlowNodeTypeEnum.pluginInput
        ? node.inputs.flatMap((input) =>
            input.renderTypeList.includes(FlowNodeInputTypeEnum.fileSelect)
              ? getWorkflowFileInputsFromValue({
                  value: workflowToolVariables[input.key] ?? input.value ?? input.defaultValue,
                  moduleMaxFileAmount: input.maxFiles
                })
              : []
          )
        : []
    )
  ];

  const outputFilterMap =
    nodes
      .find((node) => node.flowNodeType === FlowNodeTypeEnum.pluginOutput)
      ?.inputs.reduce<Record<string, boolean>>((acc, cur) => {
        acc[cur.key] = cur.isToolOutput === false ? false : true;
        return acc;
      }, {}) ?? {};

  const {
    assistantResponses = [],
    flowUsages,
    workflowRuntimeSummary,
    workflowInteractiveResponse,
    system_memories
  } = await runWithDerivedWorkflowFileContext({
    files: childFileInputs,
    resourceContext,
    fn: async ({ resolveInputFile, filterFiles }) => {
      const childrenVariableState = await WorkflowVariableState.create({
        timezone: data.timezone,
        runningAppInfo: childRunningAppInfo,
        chatId: data.chatId,
        responseChatItemId: data.responseChatItemId,
        histories: [],
        uid: data.uid,
        variablesConfig: chatConfig.variables ?? [],
        inputVariables: {},
        checkpointVariables,
        externalVariables: externalProvider?.externalWorkflowVariables,
        sourceVariableState: variableState,
        resolveInputFile
      });
      const runtimeVariables = childrenVariableState.toRuntimeRecord();
      const restoredRuntimeNodes = rewriteNodeOutputByHistories(
        storeNodes2RuntimeNodes(nodes, getWorkflowEntryNodeIds(nodes, data.lastInteractive)),
        data.lastInteractive
      );
      const runtimeNodes = restoredRuntimeNodes.map((node) => {
        // Update plugin input value
        if (node.flowNodeType === FlowNodeTypeEnum.pluginInput) {
          return {
            ...node,
            showStatus: false,
            inputs: node.inputs.map((input) => {
              const hasExternalValue = Object.prototype.hasOwnProperty.call(
                workflowToolVariables,
                input.key
              );
              let val = hasExternalValue ? workflowToolVariables[input.key] : input.value;
              val ??= input.defaultValue;
              if (input.renderTypeList.includes(FlowNodeInputTypeEnum.password)) {
                val = decryptSecretValue(val);
                if (hasExternalValue) maskedPasswords[input.key] = maskSecretValue(val);
              } else if (
                input.renderTypeList.includes(FlowNodeInputTypeEnum.fileSelect) &&
                Array.isArray(val)
              ) {
                val = filterFiles(val);
                if (hasExternalValue) {
                  workflowToolVariables[input.key] = val.map((item: any) =>
                    typeof item === 'string' ? item : item.url
                  );
                }
              }

              return {
                ...input,
                value: val
              };
            })
          };
        }
        return {
          ...node,
          showStatus: false
        };
      });
      const childContext = getWorkflowContext().getChildContext({
        workflowStreamResponse: undefined,
        memoryContext: childMemoryContext,
        runtimeControl: { isToolCall: true },
        variableContext: childrenVariableState,
        nodeResponseSink: getWorkflowContext().nodeResponseSink.getChildContext({
          workflowRuntimeSummary: createWorkflowRuntimeSummary(),
          ...(data.nodeResponseParentId !== undefined
            ? { defaultParentId: data.nodeResponseParentId }
            : {})
        })
      });
      const result = await runWithContext(childContext, () =>
        runWorkflow({
          ...data,
          runningAppInfo: childRunningAppInfo,
          runningUserInfo,
          runtimeNodes,
          runtimeEdges: storeEdges2RuntimeEdges(edges, data.lastInteractive),
          chatConfig,
          histories: [],
          query: data.lastInteractive
            ? data.query
            : serverGetWorkflowToolRunUserQuery({
                pluginInputs,
                variables: {
                  ...runtimeVariables,
                  ...workflowToolVariables
                }
              }).value,
          stream: false
        })
      );
      return {
        ...result,
        system_memories: {
          ...result.system_memories,
          ...childMemoryContext.createVariableCheckpoint({
            runningAppInfo: childRunningAppInfo,
            variables: result.workflowInteractiveResponse
              ? childrenVariableState.toStoreRecord()
              : undefined
          })
        }
      };
    }
  });
  memoryContext.merge(system_memories);

  const runtimeSummary = getWorkflowRuntimeSummary({
    workflowRuntimeSummary
  });
  const pluginOutput = runtimeSummary.pluginOutput;
  const pluginOutputError = billingTool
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
  const hasModerationBlock = !!runtimeSummary.hasModerationBlock;
  const response = hasModerationBlock
    ? MODERATION_BLOCKED_REPLACE_TEXT
    : filteredPluginOutput
      ? JSON.stringify(
          pluginOutputError
            ? { ...filteredPluginOutput, error: pluginOutputError }
            : filteredPluginOutput
        )
      : workflowInteractiveResponse
        ? assistantText
        : 'Run workflow tool failed';
  const errorMessage = hasModerationBlock
    ? undefined
    : !!runtimeSummary.errorCount
      ? runtimeSummary.errorText || 'Run workflow tool failed'
      : !pluginOutput
        ? 'Run workflow tool failed'
        : pluginOutputError;
  const usagePoints = billingTool
    ? await computedAppToolUsage({
        plugin: billingTool,
        childrenUsage: flowUsages,
        error: !!errorMessage
      })
    : flowUsages.reduce((sum, usage) => sum + usage.totalPoints, 0);
  const ownUsagePoints = billingTool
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
    interactive: workflowInteractiveResponse,
    nodeResponse: {
      moduleType: FlowNodeTypeEnum.pluginModule,
      moduleName: app.name,
      moduleLogo: app.avatar,
      totalPoints: ownUsagePoints,
      toolInput: { ...workflowToolVariables, ...maskedPasswords },
      toolRes: hasModerationBlock ? MODERATION_BLOCKED_REPLACE_TEXT : pluginOutput || {},
      childResponseCount: runtimeSummary.childResponseCount,
      ...(errorMessage ? { errorText: errorMessage } : {})
    }
  };
};
