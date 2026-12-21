import { WorkflowCheckIssueCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  hasMultipleDatasetEmbeddingModels,
  type AutoRerankStatus
} from '@fastgpt/global/core/dataset/search/utils';
import { normalizeSelectedDatasets } from '@fastgpt/global/common/workflow/input';
import {
  getSelectedInputRenderType,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import { isToolInputValueConfigured } from '@fastgpt/global/core/app/formEdit/utils';
import { isTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
import {
  getWorkflowPluginDataIssue,
  getAbnormalWorkflowAgentTools,
  getAgentDatasetResourceSource,
  getWorkflowResourceIssues,
  getWorkflowSandboxIssue
} from './resourceRules';
import type {
  FlowNodeItemType,
  StoreNodeItemType,
  WorkflowCheckIssue
} from '@fastgpt/global/core/workflow/type/node';
import { type SelectedToolItemType } from '@fastgpt/global/core/app/formEdit/type';
type WorkflowRuleIssue = Pick<WorkflowCheckIssue, 'code' | 'inputKey' | 'params'> & {
  messageCode?: WorkflowCheckIssueCodeEnum;
};

/** pluginData.error 可能是 statusText 或 getErrText 翻译后的 message，需两种都识别。 */
export const resolvePluginDataErrorIssueCode = (
  error: string
):
  | WorkflowCheckIssueCodeEnum.resourceNoPermission
  | WorkflowCheckIssueCodeEnum.toolMissing
  | WorkflowCheckIssueCodeEnum.toolLoadFailed => {
  const issue = getWorkflowPluginDataIssue(error);
  if (issue === 'no_permission') return WorkflowCheckIssueCodeEnum.resourceNoPermission;
  if (issue === 'missing') return WorkflowCheckIssueCodeEnum.toolMissing;
  return WorkflowCheckIssueCodeEnum.toolLoadFailed;
};

export type WorkflowSandboxCheckData = {
  showSandbox?: boolean;
  enableSandbox?: boolean;
};

/** 沙盒依赖规则与展示解耦，表单与画布巡检、运行和发布共用同一结果。 */
export const checkAgentSandboxIssues = ({
  useAgentSandbox,
  hasSkills,
  showSandbox,
  enableSandbox
}: WorkflowSandboxCheckData & {
  useAgentSandbox: boolean;
  hasSkills: boolean;
}): WorkflowRuleIssue[] => {
  const sandboxIssue = getWorkflowSandboxIssue({
    useSandbox: useAgentSandbox,
    hasSkills,
    configured: Boolean(showSandbox),
    planSupported: Boolean(enableSandbox)
  });
  if (sandboxIssue === 'skills_unavailable') {
    return [
      {
        code: WorkflowCheckIssueCodeEnum.sandboxSkillUnavailable,
        inputKey: NodeInputKeyEnum.skills
      }
    ];
  }
  if (sandboxIssue === 'not_configured') {
    return [
      {
        code: WorkflowCheckIssueCodeEnum.sandboxSystemUnavailable,
        inputKey: NodeInputKeyEnum.useAgentSandbox
      }
    ];
  }
  if (sandboxIssue === 'plan_not_supported') {
    return [
      {
        code: WorkflowCheckIssueCodeEnum.sandboxPlanUnavailable,
        inputKey: NodeInputKeyEnum.useAgentSandbox
      }
    ];
  }
  return [];
};

/** 扫描 Agent 内嵌资源；保留出错工具供表单展示精确错误，画布使用对应的 Agent 汇总文案。 */
export const checkAgentResourceIssues = ({
  selectedTools = [],
  skills = [],
  datasets = [],
  datasetInputKey = NodeInputKeyEnum.datasetSelectList
}: {
  selectedTools?: SelectedToolItemType[];
  skills?: { error?: string }[];
  datasets?: { error?: string }[];
  datasetInputKey?: string;
}): (WorkflowRuleIssue & { tool?: SelectedToolItemType })[] => {
  const issues: (WorkflowRuleIssue & { tool?: SelectedToolItemType })[] = [];
  for (const tool of getAbnormalWorkflowAgentTools(selectedTools)) {
    issues.push({
      code: WorkflowCheckIssueCodeEnum.agentToolAbnormal,
      inputKey: NodeInputKeyEnum.selectedTools,
      tool
    });
  }
  for (const { items, inputKey, resourceKind, messageCode } of [
    {
      items: datasets,
      inputKey: datasetInputKey,
      resourceKind: 'dataset',
      messageCode: WorkflowCheckIssueCodeEnum.agentDatasetAbnormal
    },
    {
      items: skills,
      inputKey: NodeInputKeyEnum.skills,
      resourceKind: 'skill',
      messageCode: WorkflowCheckIssueCodeEnum.agentSkillAbnormal
    }
  ]) {
    for (const issue of getWorkflowResourceIssues(items)) {
      issues.push({
        code:
          issue === 'no_permission'
            ? WorkflowCheckIssueCodeEnum.resourceNoPermission
            : WorkflowCheckIssueCodeEnum.resourceMissing,
        inputKey,
        params: { resourceKind },
        messageCode
      });
    }
  }
  return issues;
};

/** 收集节点内静态绑定多 Embedding 知识库且未显式开启重排（非全文）的输入键。 */
export const collectMultiEmbeddingAutoRerankInputKeys = (
  data: Pick<StoreNodeItemType, 'flowNodeType' | 'inputs'>
): string[] => {
  const inputKeys: string[] = [];
  const inputs = new Map(data.inputs.map((input) => [input.key, input]));
  const isAgentNode = data.flowNodeType === FlowNodeTypeEnum.agent;
  const isDatasetSearchOrAgent =
    data.flowNodeType === FlowNodeTypeEnum.datasetSearchNode || isAgentNode;

  if (isDatasetSearchOrAgent) {
    const datasetsInput = inputs.get(NodeInputKeyEnum.datasetSelectList);
    const searchModeInput = inputs.get(NodeInputKeyEnum.datasetSearchMode);
    const usingReRankInput = inputs.get(NodeInputKeyEnum.datasetSearchUsingReRank);
    const searchMode =
      searchModeInput && !nodeInputIsReference(searchModeInput)
        ? (searchModeInput.value ?? searchModeInput.defaultValue)
        : undefined;
    const usingReRank =
      usingReRankInput && !nodeInputIsReference(usingReRankInput)
        ? (usingReRankInput.value ?? usingReRankInput.defaultValue)
        : undefined;
    if (
      datasetsInput &&
      !nodeInputIsReference(datasetsInput) &&
      Array.isArray(datasetsInput.value) &&
      searchMode !== DatasetSearchModeEnum.fullTextRecall &&
      usingReRank !== true &&
      hasMultipleDatasetEmbeddingModels(normalizeSelectedDatasets(datasetsInput.value))
    ) {
      inputKeys.push(NodeInputKeyEnum.datasetSelectList);
    }
  }

  const datasetParamsInput = inputs.get(NodeInputKeyEnum.datasetParams);
  if (
    datasetParamsInput &&
    !nodeInputIsReference(datasetParamsInput) &&
    typeof datasetParamsInput.value === 'object' &&
    datasetParamsInput.value !== null &&
    !Array.isArray(datasetParamsInput.value)
  ) {
    const params = datasetParamsInput.value as {
      datasets?: unknown;
      searchMode?: unknown;
      usingReRank?: unknown;
    };
    if (
      Array.isArray(params.datasets) &&
      params.searchMode !== DatasetSearchModeEnum.fullTextRecall &&
      params.usingReRank !== true &&
      hasMultipleDatasetEmbeddingModels(normalizeSelectedDatasets(params.datasets))
    ) {
      inputKeys.push(NodeInputKeyEnum.datasetParams);
    }
  }

  for (const input of data.inputs) {
    if (
      nodeInputIsReference(input) ||
      getSelectedInputRenderType(input) !== FlowNodeInputTypeEnum.selectDataset ||
      (isDatasetSearchOrAgent && input.key === NodeInputKeyEnum.datasetSelectList) ||
      input.key === NodeInputKeyEnum.datasetParams ||
      !Array.isArray(input.value)
    ) {
      continue;
    }
    if (hasMultipleDatasetEmbeddingModels(normalizeSelectedDatasets(input.value))) {
      inputKeys.push(input.key);
    }
  }

  return inputKeys;
};

/** 判断节点是否依赖系统默认重排模型（用于按需读取模型目录中的 `autoRerankStatus`）。 */
export const hasMultiEmbeddingAutoRerankRequirement = (
  data: Pick<StoreNodeItemType, 'flowNodeType' | 'inputs'>
): boolean => collectMultiEmbeddingAutoRerankInputKeys(data).length > 0;

/** 仅根据当前环境和资源快照补充诊断，静态配置由 Core 检查。 */
export const checkWorkflowNodeResourceRules = ({
  data,
  sandbox,
  autoRerankStatus,
  checkAgentResources = true
}: {
  data: StoreNodeItemType & Pick<FlowNodeItemType, 'status'>;
  sandbox?: WorkflowSandboxCheckData;
  /** 系统默认重排可用状态；仅在确认系统未配置默认重排时于前端直接阻断跨 Embedding 节点。 */
  autoRerankStatus?: AutoRerankStatus;
  checkAgentResources?: boolean;
}): WorkflowRuleIssue[] => {
  const issues: WorkflowRuleIssue[] = [];
  const inputs = new Map(data.inputs.map((input) => [input.key, input]));
  if ((data.status ?? data.pluginData?.status) === PluginStatusEnum.Offline) {
    issues.push({ code: WorkflowCheckIssueCodeEnum.toolOffline });
  } else if (data.pluginData?.error) {
    issues.push({ code: resolvePluginDataErrorIssueCode(data.pluginData.error) });
  }

  // 密钥激活是运行/发布前置条件，普通串联工具与 selectedTools 挂载工具都需要检查。
  const systemInputConfig = inputs.get(NodeInputKeyEnum.systemInputConfig);
  const toolSource =
    data.toolConfig?.systemTool?.source ?? data.toolConfig?.systemToolSet?.source ?? data.source;
  const effectiveHasSystemSecret = isTeamPluginSource(toolSource) ? false : data.hasSystemSecret;
  if (
    systemInputConfig &&
    !isToolInputValueConfigured({
      input: systemInputConfig,
      hasSystemSecret: effectiveHasSystemSecret,
      allowOptionalUnconfiguredSecret: true
    })
  ) {
    issues.push({
      code: WorkflowCheckIssueCodeEnum.toolWaitingConfig,
      inputKey: NodeInputKeyEnum.systemInputConfig
    });
  }

  /** 资源删除/权限标记来自服务端快照，不根据客户端身份重新鉴权。 */
  const addResourceIssues = (value: unknown, inputKey: string) => {
    getWorkflowResourceIssues(value).forEach((issue) =>
      issues.push({
        code:
          issue === 'no_permission'
            ? WorkflowCheckIssueCodeEnum.resourceNoPermission
            : WorkflowCheckIssueCodeEnum.resourceMissing,
        inputKey
      })
    );
  };
  const isAgentNode = data.flowNodeType === FlowNodeTypeEnum.agent;
  if (isAgentNode && checkAgentResources) {
    // 与 getAgentDatasetParams 一致：存在聚合配置时，资源检查只使用其中的知识库。
    const datasetSource = getAgentDatasetResourceSource({
      datasetParams: inputs.get(NodeInputKeyEnum.datasetParams)?.value,
      datasetSelectList: inputs.get(NodeInputKeyEnum.datasetSelectList)?.value
    });
    const skills = inputs.get(NodeInputKeyEnum.skills)?.value;
    const tools = inputs.get(NodeInputKeyEnum.selectedTools)?.value;
    issues.push(
      ...checkAgentResourceIssues({
        selectedTools: Array.isArray(tools) ? tools : [],
        skills: Array.isArray(skills) ? skills : [],
        datasets: Array.isArray(datasetSource.value) ? datasetSource.value : [],
        datasetInputKey: datasetSource.inputKey
      })
    );
  } else if (!isAgentNode) {
    addResourceIssues(
      inputs.get(NodeInputKeyEnum.datasetSelectList)?.value,
      NodeInputKeyEnum.datasetSelectList
    );
    addResourceIssues(inputs.get(NodeInputKeyEnum.skills)?.value, NodeInputKeyEnum.skills);
  }
  if (
    checkAgentResources &&
    sandbox &&
    // 未开启沙盒却选择技能由静态输入规则报告，这里只检查已开启的环境能力。
    inputs.get(NodeInputKeyEnum.useAgentSandbox)?.value &&
    (isAgentNode || data.flowNodeType === FlowNodeTypeEnum.toolCall)
  ) {
    const skills = inputs.get(NodeInputKeyEnum.skills)?.value;
    issues.push(
      ...checkAgentSandboxIssues({
        ...sandbox,
        useAgentSandbox: true,
        hasSkills: isAgentNode && Array.isArray(skills) && skills.length > 0
      })
    );
  }

  // 系统未配置默认重排模型时，静态绑定多 Embedding 知识库且未显式开启重排的非全文节点直接在前端标红阻断。
  if (autoRerankStatus === 'unconfigured') {
    for (const inputKey of collectMultiEmbeddingAutoRerankInputKeys(data)) {
      issues.push({
        code: WorkflowCheckIssueCodeEnum.multiEmbeddingRerankUnconfigured,
        inputKey
      });
    }
  }

  return issues;
};
