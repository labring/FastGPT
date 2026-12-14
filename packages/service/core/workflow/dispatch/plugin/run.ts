import z from 'zod';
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
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import {
  computedAppToolUsage,
  getAppToolOwnUsage,
  getAppToolOutputError
} from '../../../app/tool/runtime/utils';
import { getNodeErrResponse, safePoints } from '../utils';
import { serverGetWorkflowToolRunUserQuery } from '../../../app/tool/workflowTool/utils';
import { type NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { runWorkflow } from '../index';
import type { RunWorkflowProps } from '../type';
import { getUserChatInfo } from '../../../../support/user/team/utils';
import { dispatchRunTool } from '../child/runTool';
import type { AppToolRuntimeType } from '@fastgpt/global/core/app/tool/type';
import { anyValueDecrypt } from '../../../../common/secret/utils';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import {
  getWorkflowFileInputsFromValue,
  getWorkflowFileVariableInputs,
  WorkflowVariableState
} from '../context/variables';
import { SystemToolRepo } from '../../../app/tool/systemTool/systemTool.repo';
import { createWorkflowRuntimeSummary, getWorkflowRuntimeSummary } from '../utils/summary';
import {
  runWithDerivedWorkflowFileContext,
  getWorkflowContext,
  isWorkflowStopping,
  runWithContext
} from '../context';
import { createSystemToolResourceContext } from '../context/resource';
import { loadChildWorkflowWithResource } from '../../resource/service';
import type { WorkflowResourceContext } from '@fastgpt/global/core/workflow/runtime/type';
import type { ChatItemMiniType, UserChatItemFileItemType } from '@fastgpt/global/core/chat/type';
import { MODERATION_BLOCKED_REPLACE_TEXT } from '@fastgpt/global/core/plugin/moderation/constants';

const PluginCheckpointStateSchema = z.object({
  childVariables: z.record(z.string(), z.any()).optional(),
  clearedVariableKeys: z.array(z.string()).optional(),
  childMemories: z.record(z.string(), z.any()).optional()
});

export type RunPluginWorkflowParams = Omit<
  RunWorkflowProps,
  'runtimeNodes' | 'runtimeEdges' | 'chatConfig' | 'histories' | 'stream'
> & {
  stream?: boolean;
  histories?: ChatItemMiniType[];
  workflowTool: AppToolRuntimeType;
  workflowToolResourceContext: WorkflowResourceContext;
  rawVariables: Record<string, any>;
  externalProviderTmbId: string;
  queryFiles?: UserChatItemFileItemType[];
  forbidStream?: boolean;
  isToolCall?: boolean;
  memoryScopeSegment?: string;
  shouldStoreChildNodeResponses?: boolean;
  mergeMemoryToParent?: boolean;
};

/**
 * 统一执行插件子工作流（供画布 `dispatchRunPlugin` 与 Agent `dispatchPlugin` 共用）：
 * - 通过 `checkpointContext`（`forkScope('child')` + 本地 `PluginCheckpointStateSchema`）保存/恢复插件变量与子记忆；
 * - 欠费暂停恢复时不覆盖插件入参；
 * - 暂停时不因 `!pluginOutput` 误报错误，且商业版插件自身固定费用仅在正常完成时计费一次。
 */
export const runPluginWorkflow = async ({
  workflowTool,
  workflowToolResourceContext,
  rawVariables,
  externalProviderTmbId,
  queryFiles = [],
  forbidStream = false,
  isToolCall,
  memoryScopeSegment,
  shouldStoreChildNodeResponses = true,
  mergeMemoryToParent = false,
  ...workflowProps
}: RunPluginWorkflowParams) => {
  const parentContext = getWorkflowContext();
  const parentVariableContext = parentContext.variableContext;
  const parentMemoryContext = parentContext.memoryContext;
  const parentCheckpointContext = parentContext.checkpointContext;

  const isResumingChild = Boolean(parentCheckpointContext?.isOnResumePath());
  const restoredState = isResumingChild
    ? parentCheckpointContext?.readNodeState(PluginCheckpointStateSchema)
    : undefined;
  const checkpointVariables = restoredState
    ? (() => {
        const restored: Record<string, unknown> = { ...(restoredState.childVariables ?? {}) };
        for (const key of restoredState.clearedVariableKeys ?? []) {
          restored[key] = undefined;
        }
        return restored;
      })()
    : undefined;
  const isPaymentPauseResume =
    parentCheckpointContext?.answeringInterrupt?.prompt.type === 'paymentPause';

  const outputFilterMap =
    workflowTool.nodes
      .find((node) => node.flowNodeType === FlowNodeTypeEnum.pluginOutput)
      ?.inputs.reduce<Record<string, boolean>>((acc, cur) => {
        acc[cur.key] = cur.isToolOutput === false ? false : true;
        return acc;
      }, {}) ?? {};

  const pluginInputs = getWorkflowToolInputsFromStoreNodes(workflowTool.nodes);
  const workflowToolVariables = filterWorkflowToolInputVariables({
    inputs: pluginInputs,
    variables: rawVariables
  });

  const { externalProvider } = await getUserChatInfo(externalProviderTmbId);
  const childRunningAppInfo = {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: String(workflowTool.id),
    name: workflowTool.name,
    teamId: workflowTool.teamId || workflowProps.runningAppInfo.teamId,
    tmbId: workflowTool.tmbId || workflowProps.runningAppInfo.tmbId,
    isChildApp: true
  };

  const childMemoryContext = parentMemoryContext.fork(memoryScopeSegment, {
    hasInteractiveResume: isResumingChild
  });
  if (restoredState?.childMemories) {
    childMemoryContext.merge(restoredState.childMemories);
  }
  const childCheckpointContext = parentCheckpointContext?.forkScope('child');

  const childFileInputs = [
    ...queryFiles,
    ...getWorkflowFileVariableInputs({
      variablesConfig: workflowTool.chatConfig?.variables ?? [],
      inputVariables: {},
      checkpointVariables
    }),
    ...workflowTool.nodes.flatMap((node) =>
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

  const baseRuntimeNodes = storeNodes2RuntimeNodes(
    workflowTool.nodes,
    isResumingChild ? [] : getWorkflowEntryNodeIds(workflowTool.nodes)
  );

  const workflowResult = await runWithDerivedWorkflowFileContext({
    histories: workflowProps.histories ?? [],
    files: childFileInputs,
    resourceContext: workflowToolResourceContext,
    fn: async ({ resolveInputFile, histories: childHistories, filterFiles }) => {
      const childRuntimeNodes = baseRuntimeNodes.map((node) => {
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
                val = anyValueDecrypt(val);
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

      const childVariableState = await WorkflowVariableState.create({
        timezone: workflowProps.timezone,
        runningAppInfo: childRunningAppInfo,
        uid: workflowProps.uid,
        chatId: workflowProps.chatId,
        responseChatItemId: workflowProps.responseChatItemId,
        histories: childHistories,
        variablesConfig: workflowTool.chatConfig?.variables ?? [],
        inputVariables: {},
        checkpointVariables,
        externalVariables: externalProvider?.externalWorkflowVariables,
        sourceVariableState: parentVariableContext,
        resolveInputFile
      });
      const runtimeVariables = childVariableState.toRuntimeRecord();

      const derivedParentContext = getWorkflowContext();
      // 隐藏的系统工具只收紧当前 child 的响应策略，不修改 parent 或并行兄弟的 Scope。
      const childNodeResponseScope = derivedParentContext.nodeResponseSink.getChildContext({
        workflowRuntimeSummary: createWorkflowRuntimeSummary(),
        ...(workflowProps.nodeResponseParentId !== undefined
          ? { defaultParentId: workflowProps.nodeResponseParentId }
          : {}),
        record: shouldStoreChildNodeResponses,
        emit: shouldStoreChildNodeResponses
      });
      const childContext = derivedParentContext.getChildContext({
        ...(forbidStream ? { workflowStreamResponse: undefined } : {}),
        memoryContext: childMemoryContext,
        checkpointContext: childCheckpointContext,
        ...(isToolCall !== undefined ? { runtimeControl: { isToolCall } } : {}),
        variableContext: childVariableState,
        nodeResponseSink: childNodeResponseScope
      });

      const childQuery =
        isResumingChild && !isPaymentPauseResume
          ? workflowProps.query
          : serverGetWorkflowToolRunUserQuery({
              pluginInputs,
              variables: {
                ...runtimeVariables,
                ...workflowToolVariables
              },
              ...(queryFiles.length > 0 ? { files: filterFiles(queryFiles) } : {})
            }).value;

      const result = await runWithContext(childContext, () =>
        runWorkflow({
          ...workflowProps,
          checkpointContext: childCheckpointContext,
          stream: forbidStream ? false : Boolean(workflowProps.stream),
          runningAppInfo: childRunningAppInfo,
          histories: childHistories,
          query: childQuery,
          chatConfig: workflowTool.chatConfig ?? {},
          runtimeNodes: childRuntimeNodes,
          runtimeEdges: storeEdges2RuntimeEdges(workflowTool.edges)
        })
      );

      if (result.workflowSuspendResult) {
        const childMemoryDelta = childMemoryContext.getDelta();
        const storeVariables = childVariableState.toStoreRecord();
        const clearedVariableKeys = Object.entries(storeVariables)
          .filter(([, value]) => value === undefined)
          .map(([key]) => key);
        parentCheckpointContext?.writeNodeState({
          childVariables: storeVariables,
          ...(clearedVariableKeys.length > 0 ? { clearedVariableKeys } : {}),
          ...(Object.keys(childMemoryDelta).length > 0 ? { childMemories: childMemoryDelta } : {})
        });
      } else if (!isWorkflowStopping(derivedParentContext)) {
        parentCheckpointContext?.clearScope();
      }

      return result;
    }
  });

  if (mergeMemoryToParent) {
    parentMemoryContext.merge(workflowResult[DispatchNodeResponseKeyEnum.memories]);
  }

  const runtimeSummary = getWorkflowRuntimeSummary({
    workflowRuntimeSummary: workflowResult.workflowRuntimeSummary
  });
  const isSuspended = Boolean(workflowResult.workflowSuspendResult);
  const childrenPoints = workflowResult.flowUsages.reduce(
    (sum, item) => sum + safePoints(item.totalPoints),
    0
  );

  return {
    ...workflowResult,
    runtimeSummary,
    isSuspended,
    childrenPoints,
    outputFilterMap,
    workflowToolVariables
  };
};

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

    const shouldStoreChildNodeResponses = !workflowTool.associatedPluginId;
    const {
      flowUsages,
      assistantResponses,
      runTimes,
      system_memories,
      workflowSuspendResult,
      runtimeSummary,
      isSuspended,
      childrenPoints,
      outputFilterMap,
      workflowToolVariables,
      [DispatchNodeResponseKeyEnum.customFeedbacks]: customFeedbacks
    } = await runPluginWorkflow({
      ...props,
      workflowTool,
      workflowToolResourceContext,
      rawVariables: data,
      externalProviderTmbId: runningAppInfo.tmbId,
      queryFiles: files,
      forbidStream: system_forbid_stream,
      memoryScopeSegment: props.node?.nodeId ? `node:${props.node.nodeId}` : undefined,
      shouldStoreChildNodeResponses
    });

    // 系统级 workflow tool 的内部模型调用对用户不可见，不计入当前用户 workflow/chat
    // 的 token summary；普通 plugin workflow 仍按 child summary 归属一次。
    const isToolModerationBlocked = Boolean(
      getWorkflowContext().runtimeControl.isToolCall && runtimeSummary.hasModerationBlock
    );
    const pluginOutput =
      isToolModerationBlocked || isSuspended ? undefined : runtimeSummary.pluginOutput;
    const pluginOutputError =
      isToolModerationBlocked || isSuspended
        ? undefined
        : getAppToolOutputError({
            plugin: workflowTool,
            pluginOutput
          });
    // 执行失败优先于工具业务输出；暂停态不视作错误；工具调用子流程命中内容审核时不作为错误上报。
    const errorText =
      isToolModerationBlocked || isSuspended
        ? undefined
        : runtimeSummary.errorCount > 0
          ? runtimeSummary.errorText || 'Run workflow tool failed'
          : pluginOutputError;

    // 暂停轮仅结算已产生的子流程积分（商业插件自身固定费用留待正常完成后结算一次，避免重复扣费）。
    const isCommercialPlugin = source === AppToolSourceEnum.commercial;
    const usagePoints = isSuspended
      ? isCommercialPlugin
        ? workflowTool.hasTokenFee
          ? childrenPoints
          : 0
        : childrenPoints
      : await computedAppToolUsage({
          plugin: workflowTool,
          childrenUsage: flowUsages,
          error: !isToolModerationBlocked && (errorText !== undefined || !pluginOutput)
        });
    const ownUsagePoints = isSuspended
      ? 0
      : getAppToolOwnUsage({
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
      [DispatchNodeResponseKeyEnum.interactive]: workflowSuspendResult
        ? {
            type: 'suspended',
            pendingInterrupts: workflowSuspendResult.pendingInterrupts
          }
        : undefined,
      [DispatchNodeResponseKeyEnum.runTimes]: runTimes,
      [DispatchNodeResponseKeyEnum.nodeResponse]: {
        moduleLogo: workflowTool.avatar,
        totalPoints: ownUsagePoints,
        toolInput: workflowToolVariables,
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
