import { maskSecretValue } from '../utils/maskSecretValue';
import { splitCombineToolId } from '@fastgpt/global/core/app/tool/utils';
import {
  filterWorkflowToolInputVariables,
  getWorkflowToolInputsFromStoreNodes
} from '@fastgpt/global/core/app/tool/workflowTool/utils';
import { chatValue2RuntimePrompt } from '@fastgpt/global/core/chat/adapt';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  getWorkflowEntryNodeIds,
  rewriteNodeOutputByHistories,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import {
  computedAppToolUsage,
  getAppToolOwnUsage,
  getAppToolOutputError
} from '../../../app/tool/runtime/utils';
import { getNodeErrResponse } from '../utils';
import { serverGetWorkflowToolRunUserQuery } from '../../../app/tool/workflowTool/utils';
import { type NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { runWorkflow } from '../index';
import { getUserChatInfo } from '../../../../support/user/team/utils';
import { dispatchRunTool } from '../child/runTool';
import type { AppToolRuntimeType } from '@fastgpt/global/core/app/tool/type';
import { decryptSecretValue } from '../../../../common/secret/utils';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import {
  getWorkflowFileInputsFromValue,
  getWorkflowFileVariableInputs,
  WorkflowVariableState
} from '../context/variables';
import { SystemToolRepo } from '../../../app/tool/systemTool/systemTool.repo';
import { createWorkflowRuntimeSummary, getWorkflowRuntimeSummary } from '../utils/summary';
import { runWithDerivedWorkflowFileContext, getWorkflowContext, runWithContext } from '../context';
import { createSystemToolResourceContext } from '../context/resource';
import { loadChildWorkflowWithResource } from '../../resource/service';
import type { WorkflowResourceContext } from '@fastgpt/global/core/workflow/runtime/type';
import { MODERATION_BLOCKED_REPLACE_TEXT } from '@fastgpt/global/core/plugin/moderation/constants';

type RunPluginProps = ModuleDispatchProps<{
  [NodeInputKeyEnum.forbidStream]?: boolean;
  [key: string]: any;
}>;
type RunPluginResponse = DispatchNodeResultType<
  {
    [key: string]: any;
  },
  {
    [NodeOutputKeyEnum.errorText]?: string;
  }
>;

/**
 * 工作流插件处理函数
 * 1. 系统工具 systemTool- 转发到 dispatchRunTool （为了兼容旧的数据）
 * 2. personal （自己的插件）
 * 3. commercial （系统级别的工作流插件）
 * 子流程未捕获错误和商业工具业务错误均交给父节点错误分支，原始异常仅在产生处记录。
 */
export const dispatchRunPlugin = async (props: RunPluginProps): Promise<RunPluginResponse> => {
  const parentVariableContext = getWorkflowContext().variableContext;
  const {
    node: { pluginId, version },
    runningAppInfo,
    query,
    params: { system_forbid_stream = false, ...data } // Plugin input
  } = props;
  if (!pluginId) {
    return getNodeErrResponse({ error: 'pluginId can not find' });
  }

  let workflowTool: AppToolRuntimeType | undefined;
  // 个人工具切换到自身 Version 快照，系统工具使用内部资源快照上下文；两个分支都必须赋值。
  let workflowToolResourceContext: WorkflowResourceContext;

  try {
    // Adapt <= 4.10 system tool
    const { source, pluginId: appId } = splitCombineToolId(pluginId);
    if (source === AppToolSourceEnum.systemTool) {
      return await dispatchRunTool({
        ...props,
        node: {
          ...props.node,
          toolConfig: {
            systemTool: {
              toolId: pluginId
            }
          }
        }
      });
    }

    if (source !== AppToolSourceEnum.commercial && source !== AppToolSourceEnum.personal) {
      return getNodeErrResponse({ error: 'pluginId can not find' });
    }

    /**
      1. Team app (personal): 走 team 权限校验
      2. Admin selected system tool (commercial): 系统级工具，不做用户态权限校验
    */
    const { files } = chatValue2RuntimePrompt(query);

    if (source === AppToolSourceEnum.personal) {
      const {
        appData: toolData,
        childVersion: toolVersion,
        resourceContext
      } = await loadChildWorkflowWithResource({
        appId,
        versionId: version,
        tmbId: props.runningUserInfo.tmbId,
        type: 'tool'
      });
      workflowToolResourceContext = resourceContext;

      workflowTool = {
        id: String(toolData._id),
        teamId: toolData.teamId,
        tmbId: toolData.tmbId,
        name: parseI18nString(toolData.name, props.lang),
        avatar: toolData.avatar || '',
        showStatus: true,
        currentCost: 0,
        systemKeyCost: 0,
        nodes: toolVersion.nodes,
        edges: toolVersion.edges,
        chatConfig: toolVersion.chatConfig,
        hasTokenFee: false
      };
    } else {
      const systemToolRepo = SystemToolRepo.getInstance();
      // commercial: 通过系统工具加载（内部会解析 associatedPluginId 对应的 app 版本）
      const systemTool = await systemToolRepo.getSystemToolWorkflowRuntime({
        pluginId,
        version
      });
      // 系统工具由管理员发布：内部静态资源命中快照直接使用，未命中快照的动态引用按运行人鉴权。
      workflowToolResourceContext = createSystemToolResourceContext({
        nodes: systemTool.nodes,
        chatConfig: systemTool.chatConfig
      });

      workflowTool = {
        id: pluginId,
        teamId: systemTool.teamId,
        tmbId: systemTool.tmbId,
        name: parseI18nString(systemTool.name, props.lang),
        avatar: systemTool.avatar || '',
        showStatus: true,
        currentCost: systemTool.currentCost ?? 0,
        systemKeyCost: systemTool.systemKeyCost ?? 0,
        nodes: systemTool.nodes,
        edges: systemTool.edges,
        chatConfig: systemTool.chatConfig,
        hasTokenFee: !!systemTool.hasTokenFee,
        associatedPluginId: systemTool.associatedPluginId
      };
    }
    const childWorkflowTool = workflowTool;

    const outputFilterMap =
      childWorkflowTool.nodes
        .find((node) => node.flowNodeType === FlowNodeTypeEnum.pluginOutput)
        ?.inputs.reduce<Record<string, boolean>>((acc, cur) => {
          acc[cur.key] = cur.isToolOutput === false ? false : true;
          return acc;
        }, {}) ?? {};
    const pluginInputs = getWorkflowToolInputsFromStoreNodes(childWorkflowTool.nodes);
    const maskedPasswords: Record<string, string> = {};
    const workflowToolVariables = filterWorkflowToolInputVariables({
      inputs: pluginInputs,
      variables: data
    });
    // 外层断点属于工具节点，只有内层断点可以恢复工具自身的队列。
    const interactive =
      props.lastInteractive?.type === 'childrenInteractive'
        ? props.lastInteractive.params.childrenResponse
        : undefined;
    const runtimeNodes = storeNodes2RuntimeNodes(
      childWorkflowTool.nodes,
      getWorkflowEntryNodeIds(childWorkflowTool.nodes, interactive)
    ).map((node) => {
      // Update workflowTool input value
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
              Array.isArray(val) &&
              hasExternalValue
            ) {
              workflowToolVariables[input.key] = val.map((item) =>
                typeof item === 'string' ? item : item.url
              );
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

    const { externalProvider } = await getUserChatInfo(runningAppInfo.tmbId);
    const childRunningAppInfo = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(childWorkflowTool.id),
      name: childWorkflowTool.name,
      teamId: childWorkflowTool.teamId || runningAppInfo.teamId,
      tmbId: childWorkflowTool.tmbId || runningAppInfo.tmbId,
      isChildApp: true
    };
    const childMemoryContext = getWorkflowContext().memoryContext.fork(
      props.node?.nodeId ? `node:${props.node.nodeId}` : undefined
    );
    const checkpointVariables = interactive
      ? childMemoryContext.readVariableCheckpoint({ runningAppInfo: childRunningAppInfo })
      : undefined;
    const childFileInputs = [
      ...files,
      ...getWorkflowFileVariableInputs({
        variablesConfig: childWorkflowTool.chatConfig?.variables,
        inputVariables: {},
        checkpointVariables
      }),
      ...childWorkflowTool.nodes.flatMap((node) =>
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
    const shouldStoreChildNodeResponses = !childWorkflowTool.associatedPluginId;
    const {
      flowUsages,
      assistantResponses,
      runTimes,
      system_memories,
      workflowRuntimeSummary,
      workflowInteractiveResponse,
      [DispatchNodeResponseKeyEnum.customFeedbacks]: customFeedbacks
    } = await runWithDerivedWorkflowFileContext({
      histories: props.histories,
      query: interactive ? query : undefined,
      files: childFileInputs,
      resourceContext: workflowToolResourceContext,
      fn: async ({
        resolveInputFile,
        query: childQuery,
        histories: childHistories,
        filterFiles
      }) => {
        const childRuntimeNodes = runtimeNodes.map((node) =>
          node.flowNodeType === FlowNodeTypeEnum.pluginInput
            ? {
                ...node,
                inputs: node.inputs.map((input) => ({
                  ...input,
                  value:
                    input.renderTypeList.includes(FlowNodeInputTypeEnum.fileSelect) &&
                    Array.isArray(input.value)
                      ? filterFiles(input.value)
                      : input.value
                }))
              }
            : node
        );
        const childVariableState = await WorkflowVariableState.create({
          timezone: props.timezone,
          runningAppInfo: childRunningAppInfo,
          uid: props.uid,
          chatId: props.chatId,
          responseChatItemId: props.responseChatItemId,
          histories: childHistories,
          variablesConfig: childWorkflowTool.chatConfig?.variables ?? [],
          inputVariables: {},
          checkpointVariables,
          externalVariables: externalProvider?.externalWorkflowVariables,
          sourceVariableState: parentVariableContext,
          resolveInputFile
        });
        const runtimeVariables = childVariableState.toRuntimeRecord();
        // 隐藏的系统工具只收紧当前 child 的响应策略，不修改 parent 或并行兄弟的 Scope。
        const childNodeResponseScope = getWorkflowContext().nodeResponseSink.getChildContext({
          workflowRuntimeSummary: createWorkflowRuntimeSummary(),
          ...(props.nodeResponseParentId !== undefined
            ? { defaultParentId: props.nodeResponseParentId }
            : {}),
          record: shouldStoreChildNodeResponses,
          emit: shouldStoreChildNodeResponses
        });
        const childContext = getWorkflowContext().getChildContext({
          ...(system_forbid_stream ? { workflowStreamResponse: undefined } : {}),
          memoryContext: childMemoryContext,
          variableContext: childVariableState,
          nodeResponseSink: childNodeResponseScope
        });
        const result = await runWithContext(childContext, () =>
          runWorkflow({
            ...props,
            // Rewrite stream mode
            ...(system_forbid_stream
              ? {
                  stream: false
                }
              : {}),
            runningAppInfo: childRunningAppInfo,
            histories: childHistories,
            lastInteractive: interactive,
            query: interactive
              ? childQuery
              : serverGetWorkflowToolRunUserQuery({
                  pluginInputs,
                  variables: {
                    ...runtimeVariables,
                    ...workflowToolVariables
                  },
                  files: filterFiles(files)
                }).value,
            chatConfig: childWorkflowTool.chatConfig ?? {},
            runtimeNodes: rewriteNodeOutputByHistories(childRuntimeNodes, interactive),
            runtimeEdges: storeEdges2RuntimeEdges(childWorkflowTool.edges, interactive)
          })
        );
        if (!interactive && !result.workflowInteractiveResponse) return result;
        return {
          ...result,
          system_memories: {
            ...result.system_memories,
            ...childMemoryContext.createVariableCheckpoint({
              runningAppInfo: childRunningAppInfo,
              variables: result.workflowInteractiveResponse
                ? childVariableState.toStoreRecord()
                : undefined
            })
          }
        };
      }
    });
    const runtimeSummary = getWorkflowRuntimeSummary({
      workflowRuntimeSummary
    });
    // 系统级 workflow tool 的内部模型调用对用户不可见，不计入当前用户 workflow/chat
    // 的 token summary；普通 plugin workflow 仍按 child summary 归属一次。
    const isToolModerationBlocked = Boolean(
      getWorkflowContext().runtimeControl.isToolCall && runtimeSummary.hasModerationBlock
    );
    const pluginOutput = isToolModerationBlocked ? undefined : runtimeSummary.pluginOutput;
    const pluginOutputError = isToolModerationBlocked
      ? undefined
      : getAppToolOutputError({
          plugin: workflowTool,
          pluginOutput
        });
    // 执行失败优先于工具业务输出；子流程已捕获的错误不继续向父流程传播；工具调用子流程命中内容审核时不作为错误上报。
    const errorText = isToolModerationBlocked
      ? undefined
      : runtimeSummary.errorCount > 0
        ? runtimeSummary.errorText || 'Run workflow tool failed'
        : pluginOutputError;

    const usagePoints = await computedAppToolUsage({
      plugin: workflowTool,
      childrenUsage: flowUsages,
      error: !isToolModerationBlocked && (errorText !== undefined || !pluginOutput)
    });
    const ownUsagePoints = getAppToolOwnUsage({
      plugin: workflowTool,
      error: !isToolModerationBlocked && (errorText !== undefined || !pluginOutput)
    });
    props.nodeSummary.mergeNodeSummary({
      ...(shouldStoreChildNodeResponses
        ? {
            llmInputTokens: runtimeSummary.llmInputTokens,
            llmOutputTokens: runtimeSummary.llmOutputTokens
          }
        : {}),
      totalPoints: Math.max(0, usagePoints - ownUsagePoints),
      ...(shouldStoreChildNodeResponses
        ? { citeCollectionIds: runtimeSummary.citeCollectionIds }
        : {}),
      hasAgentSandbox: runtimeSummary.hasAgentSandbox,
      ...(getWorkflowContext().runtimeControl.isToolCall && runtimeSummary.hasModerationBlock
        ? { hasModerationBlock: true }
        : {}),
      ...(getWorkflowContext().runtimeControl.isToolCall && runtimeSummary.hasToolResultModerated
        ? { hasToolResultModerated: true }
        : {})
    });
    // Child run not push usage
    props.usagePush([
      {
        moduleName: workflowTool.name,
        totalPoints: usagePoints
      }
    ]);
    const childResponseCount = runtimeSummary.childResponseCount;
    const toolResponse = isToolModerationBlocked
      ? MODERATION_BLOCKED_REPLACE_TEXT
      : pluginOutput
        ? Object.keys(pluginOutput)
            .filter((key) => outputFilterMap[key])
            .reduce<Record<string, any>>((acc, key) => {
              acc[key] = pluginOutput[key];
              return acc;
            }, {})
        : undefined;
    return {
      data: pluginOutput || {},
      ...(errorText !== undefined
        ? {
            error: {
              [NodeOutputKeyEnum.errorText]: errorText
            }
          }
        : {}),
      // 嵌套运行时，如果 childApp stream=false，实际上不会有任何内容输出给用户，所以不需要存储
      assistantResponses: system_forbid_stream || isToolModerationBlocked ? [] : assistantResponses,
      system_memories,
      [DispatchNodeResponseKeyEnum.interactive]: workflowInteractiveResponse
        ? { type: 'childrenInteractive', params: { childrenResponse: workflowInteractiveResponse } }
        : undefined,
      [DispatchNodeResponseKeyEnum.runTimes]: runTimes,
      [DispatchNodeResponseKeyEnum.nodeResponse]: {
        moduleLogo: workflowTool.avatar,
        totalPoints: ownUsagePoints,
        toolInput: { ...workflowToolVariables, ...maskedPasswords },
        ...(isToolModerationBlocked
          ? { toolRes: MODERATION_BLOCKED_REPLACE_TEXT }
          : { pluginOutput }),
        childResponseCount,
        ...(errorText !== undefined ? { errorText } : {})
      },
      [DispatchNodeResponseKeyEnum.toolResponse]:
        errorText !== undefined
          ? { ...(typeof toolResponse === 'object' ? toolResponse : {}), error: errorText }
          : toolResponse,
      [DispatchNodeResponseKeyEnum.customFeedbacks]: customFeedbacks
    };
  } catch (error) {
    return getNodeErrResponse({
      error,
      [DispatchNodeResponseKeyEnum.nodeResponse]: { moduleLogo: workflowTool?.avatar }
    });
  }
};
