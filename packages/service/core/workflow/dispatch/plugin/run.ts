import { maskSecretValue } from '../utils/maskSecretValue';
import { isUnrecoverableWorkflowPersistenceError } from '../../../chat/nodeResponseStorage';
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
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import {
  computedAppToolUsage,
  getAppToolOwnUsage,
  getAppToolOutputError
} from '../../../app/tool/runtime/utils';
import { getNodeErrResponse, safePoints } from '../utils';
import { getOptionalToolInput } from '../utils/toolInput';
import { serverGetWorkflowToolRunUserQuery } from '../../../app/tool/workflowTool/utils';
import { type NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { RunWorkflowProps, WorkflowRuntimeSummaryType } from '../type';
import { dispatchRunTool } from '../child/runTool';
import type { AppToolRuntimeType } from '@fastgpt/global/core/app/tool/type';
import { decryptSecretValue } from '../../../../common/secret/utils';
import { hasConfiguredPasswordValue } from '@fastgpt/global/common/secret/utils';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import { getWorkflowFileInputsFromValue } from '../context/variables';
import { SystemToolRepo } from '../../../app/tool/systemTool/systemTool.repo';
import { executeChildWorkflow } from '../child/runApp';
import { getWorkflowContext, isInsideToolCall, pushWorkflowCallFrame } from '../context';
import type { WorkflowStepMemoContext } from '../../memo/context';
import { buildStepMemoKey, COMMERCIAL_PLUGIN_OWN_FEE_MEMO_NODE_ID } from '../../memo/policy';
import { createSystemToolResourceContext } from '../context/resource';
import { loadChildWorkflowWithResource } from '../../resource/service';
import type {
  RuntimeNodeItemType,
  WorkflowResourceContext
} from '@fastgpt/global/core/workflow/runtime/type';
import type { ChatItemMiniType, UserChatItemFileItemType } from '@fastgpt/global/core/chat/type';
import { MODERATION_BLOCKED_REPLACE_TEXT } from '@fastgpt/global/core/plugin/moderation/constants';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';

/**
 * 统一加载个人 / 商业版工作流插件运行时定义与资源上下文，供画布 `dispatchRunPlugin` 与 Agent `dispatchPlugin` 共用。
 */
export const loadPluginWorkflowTool = async ({
  source,
  appId,
  pluginId,
  version,
  tmbId,
  lang
}: {
  source: AppToolSourceEnum.personal | AppToolSourceEnum.commercial;
  appId: string;
  pluginId: string;
  version?: string;
  tmbId?: string;
  lang?: RunWorkflowProps['lang'];
}): Promise<{
  workflowTool: AppToolRuntimeType;
  resourceContext: WorkflowResourceContext;
  externalProviderTmbId?: string;
}> => {
  if (source === AppToolSourceEnum.personal) {
    const {
      appData: toolData,
      childVersion: toolVersion,
      resourceContext
    } = await loadChildWorkflowWithResource({
      appId,
      versionId: version,
      tmbId: tmbId ?? '',
      type: 'tool'
    });

    return {
      workflowTool: {
        id: String(toolData._id),
        teamId: toolData.teamId,
        tmbId: toolData.tmbId,
        name: parseI18nString(toolData.name, lang),
        avatar: toolData.avatar || '',
        showStatus: true,
        currentCost: 0,
        systemKeyCost: 0,
        nodes: toolVersion.nodes,
        edges: toolVersion.edges,
        chatConfig: toolVersion.chatConfig,
        hasTokenFee: false
      },
      resourceContext,
      externalProviderTmbId: toolData.tmbId
    };
  }

  // commercial: 通过系统工具加载（内部会解析 associatedPluginId 对应的 app 版本）
  const systemTool = await SystemToolRepo.getInstance().getSystemToolWorkflowRuntime({
    pluginId,
    version
  });
  // 系统工具由管理员发布：内部静态资源命中快照直接使用，未命中快照的动态引用按运行人鉴权。
  const resourceContext = createSystemToolResourceContext({
    nodes: systemTool.nodes,
    chatConfig: systemTool.chatConfig
  });

  return {
    workflowTool: {
      id: systemTool.id || pluginId,
      teamId: systemTool.teamId,
      tmbId: systemTool.tmbId,
      name: parseI18nString(systemTool.name, lang),
      avatar: systemTool.avatar || '',
      showStatus: true,
      currentCost: systemTool.currentCost ?? 0,
      systemKeyCost: systemTool.systemKeyCost ?? 0,
      nodes: systemTool.nodes,
      edges: systemTool.edges,
      chatConfig: systemTool.chatConfig ?? {},
      hasTokenFee: !!systemTool.hasTokenFee,
      associatedPluginId: systemTool.associatedPluginId
    },
    resourceContext,
    externalProviderTmbId: systemTool.tmbId
  };
};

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
  isCommercial?: boolean;
  memoryScopeSegment?: string;
  shouldStoreChildNodeResponses?: boolean;
  mergeMemoryToParent?: boolean;
};

/**
 * 统一执行插件子工作流（供画布 `dispatchRunPlugin` 与 Agent `dispatchPlugin` 共用）：
 * - 直接委托 `executeChildWorkflow` 统一管理子断点恢复/保存、记忆派生与文件上下文隔离；
 * - 通过 `prepareExecution` 在派生文件作用域内完成 `pluginInput` 密码解密、`fileSelect` 过滤与 `childQuery` 组装。
 */
export const runPluginWorkflow = async ({
  workflowTool,
  workflowToolResourceContext,
  rawVariables,
  externalProviderTmbId,
  queryFiles = [],
  forbidStream = false,
  isToolCall,
  isCommercial,
  memoryScopeSegment,
  shouldStoreChildNodeResponses = true,
  mergeMemoryToParent = false,
  ...workflowProps
}: RunPluginWorkflowParams) => {
  const parentContext = getWorkflowContext();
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

  const maskedPasswords: Record<string, string> = {};
  const extraFiles = [
    ...queryFiles,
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

  const workflowResult = await executeChildWorkflow({
    ...workflowProps,
    workflowToolCharge: { waivePoints: !!isCommercial && !workflowTool.hasTokenFee },
    query: undefined,
    childRunningAppInfo: {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(workflowTool.id),
      name: workflowTool.name,
      teamId: workflowTool.teamId || workflowProps.runningAppInfo.teamId,
      tmbId: workflowTool.tmbId || workflowProps.runningAppInfo.tmbId,
      isChildApp: true
    },
    externalProviderTmbId,
    childVersion: {
      nodes: workflowTool.nodes,
      edges: workflowTool.edges,
      chatConfig: workflowTool.chatConfig ?? {}
    },
    resourceContext: workflowToolResourceContext,
    histories: workflowProps.histories ?? [],
    inputVariables: {},
    extraFiles,
    memoryScope: { segment: memoryScopeSegment },
    stream: forbidStream ? false : Boolean(workflowProps.stream),
    workflowStreamResponse: forbidStream ? undefined : parentContext.workflowStreamResponse,
    runtimeControlOverrides: {
      callStack: pushWorkflowCallFrame(parentContext.runtimeControl, {
        kind: isToolCall ? 'tool' : 'workflow',
        appId: workflowTool.id
      })
    },
    // 隐藏的系统工具只收紧当前 child 的响应策略，不修改 parent 或并行兄弟的 Scope。
    nodeResponseScopeOverrides: {
      record: shouldStoreChildNodeResponses,
      emit: shouldStoreChildNodeResponses
    },
    prepareExecution: ({
      runtimeNodes,
      runtimeVariables,
      filterFiles,
      isResumingChild,
      isPaymentPauseResume
    }) => {
      // 显式循环先完成 pluginInput 变量归一化与文件过滤，避免单次使用 map 内联产生求值顺序隐患。
      const childRuntimeNodes: RuntimeNodeItemType[] = [];
      for (const node of runtimeNodes) {
        if (node.flowNodeType !== FlowNodeTypeEnum.pluginInput) {
          childRuntimeNodes.push({ ...node, showStatus: false });
          continue;
        }
        const nextInputs: RuntimeNodeItemType['inputs'] = [];
        for (const input of node.inputs) {
          const hasExternalValue = Object.prototype.hasOwnProperty.call(
            workflowToolVariables,
            input.key
          );
          const externalVal = hasExternalValue ? workflowToolVariables[input.key] : undefined;
          const isPasswordInput = input.renderTypeList.includes(FlowNodeInputTypeEnum.password);
          // 预览节点已剥离插件默认密码；调用方未覆写或传空占位时回退使用数据库保存的插件默认密码。
          const configuredPasswordValue = hasConfiguredPasswordValue(input.value)
            ? input.value
            : input.defaultValue;
          let val = isPasswordInput
            ? hasConfiguredPasswordValue(externalVal)
              ? externalVal
              : configuredPasswordValue
            : ((hasExternalValue ? externalVal : input.value) ?? input.defaultValue);
          if (isPasswordInput) {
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
          nextInputs.push({ ...input, value: val });
        }
        childRuntimeNodes.push({ ...node, showStatus: false, inputs: nextInputs });
      }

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

      return { runtimeNodes: childRuntimeNodes, query: childQuery };
    }
  });

  if (mergeMemoryToParent) {
    parentContext.memoryContext.merge(workflowResult[DispatchNodeResponseKeyEnum.memories]);
  }

  return {
    ...workflowResult,
    outputFilterMap,
    workflowToolVariables: { ...workflowToolVariables, ...maskedPasswords }
  };
};

/**
 * 统一结算工作流插件的输出裁剪、错误优先级与暂停/终态计费（供画布 `dispatchRunPlugin` 与 Agent `dispatchPlugin` 共用）。
 * - 商业版暂停轮仅结算已产生的子流程积分，固定费用留待正常完成后结算一次，避免重复扣费；
 * - 审核阻断与暂停态不视作执行失败。
 */
export const settlePluginWorkflowResult = async ({
  childCharge,
  workflowTool,
  isCommercial,
  runtimeSummary,
  flowUsages,
  outputFilterMap,
  isSuspended,
  isToolModerationBlocked,
  stepMemoContext,
  treatMissingOutputAsError = false
}: {
  workflowTool: AppToolRuntimeType;
  isCommercial: boolean;
  childCharge: Awaited<ReturnType<typeof runPluginWorkflow>>['childCharge'];
  runtimeSummary: WorkflowRuntimeSummaryType;
  flowUsages: ChatNodeUsageType[];
  outputFilterMap: Record<string, boolean>;
  isSuspended: boolean;
  isToolModerationBlocked: boolean;
  stepMemoContext?: WorkflowStepMemoContext;
  treatMissingOutputAsError?: boolean;
}) => {
  const pluginOutput =
    isToolModerationBlocked || isSuspended ? undefined : runtimeSummary.pluginOutput;
  const pluginOutputError =
    isCommercial && !isToolModerationBlocked && !isSuspended
      ? getAppToolOutputError({ plugin: workflowTool, pluginOutput })
      : undefined;
  // 执行失败优先于工具业务输出；暂停态与内容审核阻断不视作错误上报。
  const errorText =
    isToolModerationBlocked || isSuspended
      ? undefined
      : runtimeSummary.errorCount > 0
        ? runtimeSummary.errorText || 'Run workflow tool failed'
        : treatMissingOutputAsError && !pluginOutput
          ? 'Run workflow tool failed'
          : pluginOutputError;

  const hasBillingError =
    !isToolModerationBlocked && !isSuspended && (errorText !== undefined || !pluginOutput);
  const childrenPoints = flowUsages.reduce((sum, item) => sum + safePoints(item.totalPoints), 0);
  const usagePoints = isCommercial
    ? isSuspended
      ? workflowTool.hasTokenFee
        ? childrenPoints
        : 0
      : await computedAppToolUsage({
          plugin: workflowTool,
          childrenUsage: flowUsages,
          error: hasBillingError
        })
    : childrenPoints;
  const ownUsagePoints =
    isCommercial && !isSuspended
      ? getAppToolOwnUsage({ plugin: workflowTool, error: hasBillingError })
      : 0;
  const ownFeeAlreadyBilled = Boolean(
    ownUsagePoints > 0 &&
    stepMemoContext?.lookupMemo({
      memoKey: buildStepMemoKey({
        scopePath: stepMemoContext.scopePath,
        nodeId: COMMERCIAL_PLUGIN_OWN_FEE_MEMO_NODE_ID,
        activationIdx: 0
      })
    }).status === 'hit'
  );
  const billablePoints = ownFeeAlreadyBilled
    ? Math.max(0, usagePoints - ownUsagePoints)
    : usagePoints;
  // 跨代备忘重放时子节点 flowUsages 为空、积分已还原到 runtimeSummary.totalPoints；
  // 区分计费增量（billablePoints）与统计汇总（summaryChildPoints），避免漏计已备忘子节点积分。
  const totalChildPoints = Math.max(runtimeSummary.totalPoints ?? 0, childrenPoints);
  const summaryChildPoints = isCommercial
    ? !hasBillingError && workflowTool.hasTokenFee
      ? totalChildPoints
      : 0
    : totalChildPoints;

  const filteredPluginOutput = pluginOutput
    ? Object.keys(pluginOutput)
        .filter((key) => outputFilterMap[key])
        .reduce<Record<string, any>>((acc, key) => {
          acc[key] = pluginOutput[key];
          return acc;
        }, {})
    : undefined;

  return {
    pluginOutput,
    pluginOutputError,
    filteredPluginOutput,
    errorText,
    usages:
      flowUsages.length || billablePoints > 0
        ? [{ ...childCharge, totalPoints: billablePoints }]
        : [],
    ownUsagePoints,
    summaryChildPoints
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
    const loaded = await loadPluginWorkflowTool({
      source,
      appId,
      pluginId,
      version,
      tmbId: props.runningUserInfo?.tmbId,
      lang: props.lang
    });
    workflowTool = loaded.workflowTool;

    const shouldStoreChildNodeResponses = !workflowTool.associatedPluginId;
    const {
      flowUsages,
      childCharge,
      assistantResponses,
      runTimes,
      system_memories,
      workflowSuspendResult,
      runtimeSummary,
      isSuspended,
      outputFilterMap,
      workflowToolVariables,
      [DispatchNodeResponseKeyEnum.customFeedbacks]: customFeedbacks
    } = await runPluginWorkflow({
      isCommercial: source === AppToolSourceEnum.commercial,
      ...props,
      workflowTool,
      workflowToolResourceContext: loaded.resourceContext,
      rawVariables: data,
      externalProviderTmbId: runningAppInfo.tmbId,
      queryFiles: files,
      forbidStream: system_forbid_stream,
      memoryScopeSegment: props.node?.nodeId ? `node:${props.node.nodeId}` : undefined,
      shouldStoreChildNodeResponses
    });

    // 系统级 workflow tool 的内部模型调用对用户不可见，不计入当前用户 workflow/chat
    // 的 token summary；普通 plugin workflow 仍按 child summary 归属一次。
    const insideToolCall = isInsideToolCall(getWorkflowContext().runtimeControl);
    const isToolModerationBlocked = Boolean(insideToolCall && runtimeSummary.hasModerationBlock);
    const {
      pluginOutput,
      filteredPluginOutput,
      errorText,
      usages,
      ownUsagePoints,
      summaryChildPoints
    } = await settlePluginWorkflowResult({
      stepMemoContext: getWorkflowContext().stepMemoContext,
      childCharge,
      workflowTool,
      isCommercial: source === AppToolSourceEnum.commercial,
      runtimeSummary,
      flowUsages,
      outputFilterMap,
      isSuspended,
      isToolModerationBlocked
    });
    props.nodeSummary.mergeNodeSummary({
      ...(shouldStoreChildNodeResponses
        ? {
            llmInputTokens: runtimeSummary.llmInputTokens,
            llmOutputTokens: runtimeSummary.llmOutputTokens
          }
        : {}),
      totalPoints: summaryChildPoints,
      ...(shouldStoreChildNodeResponses
        ? { citeCollectionIds: runtimeSummary.citeCollectionIds }
        : {}),
      ...(insideToolCall && runtimeSummary.hasModerationBlock ? { hasModerationBlock: true } : {}),
      ...(insideToolCall && runtimeSummary.hasToolResultModerated
        ? { hasToolResultModerated: true }
        : {})
    });
    if (usages.length) props.usagePush(usages);
    const toolResponse = isToolModerationBlocked
      ? MODERATION_BLOCKED_REPLACE_TEXT
      : filteredPluginOutput;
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
        ...getOptionalToolInput(workflowToolVariables),
        ...(isToolModerationBlocked
          ? { toolRes: MODERATION_BLOCKED_REPLACE_TEXT }
          : { pluginOutput }),
        childResponseCount: runtimeSummary.childResponseCount,
        ...(errorText !== undefined ? { errorText } : {})
      },
      [DispatchNodeResponseKeyEnum.toolResponse]:
        errorText !== undefined
          ? { ...(typeof toolResponse === 'object' ? toolResponse : {}), error: errorText }
          : toolResponse,
      [DispatchNodeResponseKeyEnum.customFeedbacks]: customFeedbacks
    };
  } catch (error) {
    if (isUnrecoverableWorkflowPersistenceError(error)) throw error;
    return getNodeErrResponse({
      error,
      [DispatchNodeResponseKeyEnum.nodeResponse]: { moduleLogo: workflowTool?.avatar }
    });
  }
};
