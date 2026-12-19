import { materializeNode } from '@/global/core/workflow/materializeNode';
import { cloneDeep } from 'lodash-es';
import { getSecretReferenceValue } from '@fastgpt/global/common/secret/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { stripAgentPromptRefs } from '@fastgpt/global/core/workflow/node/agent/promptRef/protocol';
import { getWorkflowSecretInputKind } from '@fastgpt/global/common/workflow/input';
import {
  getHandleId,
  getSelectedInputRenderType,
  getWorkflowReferenceSourceNodes,
  getWorkflowReferenceVariables,
  isValidReferenceValueFormat,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import { normalizeFlowNodeInputType } from '@fastgpt/global/core/app/formEdit/utils';
import {
  isToolParamInput,
  isWorkflowTemplateOutputLabel
} from '@fastgpt/global/common/workflow/editor/utils';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import { isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import {
  NodeInputKeyEnum,
  VARIABLE_NODE_ID,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { ClassifyQuestionAgentItemType } from '@fastgpt/global/core/workflow/template/system/classifyQuestion/type';
import type { IfElseListItemType } from '@fastgpt/global/core/workflow/template/system/ifElse/type';
import { initNewIfElseList } from '@fastgpt/global/common/workflow/condition';
import type {
  EditorVariablePickerType,
  FlowNodeInputItemType,
  FlowNodeOutputItemType,
  ReferenceItemValueType
} from '@fastgpt/global/core/workflow/type/io';
import type {
  FlowNodeItemType,
  FlowNodeTemplateType,
  StoreNodeItemType
} from '@fastgpt/global/core/workflow/type/node';
import { formatEditorVariablePickerIcon } from '@fastgpt/web/core/workflow/utils';
import type { Node, Edge, XYPosition } from '@xyflow/react';
import type { TFunction } from 'next-i18next';
import { getGlobalVariableNode } from './adapt';

/** 只有明确标记且来自模板登记的输出文案作为翻译键。 */
export const getWorkflowOutputDisplayLabel = ({
  label,
  localizeOutputLabel,
  translate
}: {
  label: string;
  localizeOutputLabel?: boolean;
  translate: (key: string) => string;
}) => (localizeOutputLabel && isWorkflowTemplateOutputLabel(label) ? translate(label) : label);

/**
 * 将节点模板转换为画布节点，并按创建时语言初始化可编辑文本。
 * `formatName` 在翻译完成后执行，用于基于实例名称追加重名序号。
 */
export const nodeTemplate2FlowNode = ({
  template,
  position,
  selected,
  parentNodeId,
  zIndex,
  t,
  formatName,
  initialModelId
}: {
  template: FlowNodeTemplateType;
  position: XYPosition;
  selected?: boolean;
  parentNodeId?: string;
  zIndex?: number;
  t: TFunction;
  formatName?: (name: string) => string;
  /** 新建业务显式解析后的默认 ID；恢复和复制不传。 */
  initialModelId?: string;
}): Node<FlowNodeItemType, FlowNodeTypeEnum> => {
  const translate = t as (key: string) => string;
  const name = translate(template.name);

  // 用持久化节点数据覆盖模板默认值。
  const moduleItem: FlowNodeItemType = {
    ...template,
    name: formatName?.(name) ?? name,
    intro: template.intro ? translate(template.intro) : template.intro,
    nodeId: getNanoid(),
    parentNodeId
  };

  // 仅创建时初始化主模型；已有值和引用模式原样保留，不读写持久化的上次选择记录。
  // 知识库搜索的辅助模型由参数弹窗负责，不在这里预填。
  moduleItem.inputs = moduleItem.inputs.map((input) => {
    const renderType = getSelectedInputRenderType(input);
    if (
      moduleItem.flowNodeType === FlowNodeTypeEnum.datasetSearchNode ||
      !initialModelId ||
      !isEmptyModelValue(input.value) ||
      (renderType !== FlowNodeInputTypeEnum.selectLLMModel &&
        renderType !== FlowNodeInputTypeEnum.settingLLMModel)
    )
      return input;
    return { ...input, value: initialModelId };
  });

  if (moduleItem.flowNodeType === FlowNodeTypeEnum.ifElseNode) {
    moduleItem.inputs = moduleItem.inputs.map((input) => {
      if (input.key !== NodeInputKeyEnum.ifElseList) return input;

      return {
        ...input,
        value: initNewIfElseList(input.value as IfElseListItemType[])
      };
    });
  }
  if (moduleItem.flowNodeType === FlowNodeTypeEnum.classifyQuestion) {
    moduleItem.inputs = moduleItem.inputs.map((input) => {
      if (input.key !== NodeInputKeyEnum.agents) return input;

      return {
        ...input,
        value: (input.value as ClassifyQuestionAgentItemType[]).map((item) => ({
          ...item,
          value: translate(item.value)
        }))
      };
    });
  }

  return {
    id: moduleItem.nodeId,
    type: moduleItem.flowNodeType,
    data: moduleItem,
    position: position,
    selected,
    zIndex
  };
};

type StoreNode2FlowNodeProps = {
  item: StoreNodeItemType;
  selected?: boolean;
  zIndex?: number;
  parentNodeId?: string;
  isTool?: boolean;
  t: TFunction;
};

/**
 * 将持久化节点恢复为画布节点，并在加载时实体化历史 i18n 文本。
 * 模板默认名称使用当前语言，用户填写的名称保留原文。
 *
 * 结构迁移不会解析需要服务端模型全集才能确认的 legacy model。模板合并前先按原始 key
 * 去重模型输入：canonical key 存在时删除 legacy key；只有 legacy key 时复用 canonical
 * 模板槽位但保留旧 key，等待保存边界解析为真实 modelId。
 */
export const storeNode2FlowNode = ({
  item: storeNode,
  selected = false,
  zIndex,
  parentNodeId,
  isTool = false,
  t
}: StoreNode2FlowNodeProps): Node<FlowNodeItemType, FlowNodeTypeEnum> => {
  const translate = t as (key: string) => string;
  const nodeItem = materializeNode({ storeNode, isTool, translate, parentNodeId });
  return {
    id: storeNode.nodeId,
    type: storeNode.flowNodeType,
    data: nodeItem,
    selected,
    position: storeNode.position || { x: 0, y: 0 },
    zIndex
  };
};

/** 保留变量声明，只允许密码默认值中的有效凭据引用随配置导出。 */
export const filterSensitiveChatConfig = (chatConfig: AppChatConfigType): AppChatConfigType => {
  if (!chatConfig.variables) return chatConfig;

  return {
    ...chatConfig,
    variables: chatConfig.variables.map((variable) => {
      if (variable.type !== VariableInputEnum.password) return variable;

      const { defaultValue, ...definition } = variable;
      const ref = getSecretReferenceValue(defaultValue);
      return ref ? { ...definition, defaultValue: { ref } } : definition;
    })
  };
};

export const filterSensitiveNodesData = (nodes: StoreNodeItemType[]) => {
  // 只清理已确认的凭据容器，避免误删普通业务字段中的 value/defaultValue。
  const cloneNodes = cloneDeep(nodes);
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  const keepSecretRef = (value: unknown) => isRecord(value) && 'ref' in value;
  const clearHeaderSecret = (value: unknown) => {
    if (!isRecord(value)) return;
    const references = Object.entries(value).filter(([, item]) => keepSecretRef(item));
    return references.length > 0 ? Object.fromEntries(references) : undefined;
  };
  const clearHeaderSecretField = (value: Record<string, unknown>) => {
    const headerSecret = clearHeaderSecret(value.headerSecret);
    if (headerSecret) {
      value.headerSecret = headerSecret;
    } else {
      delete value.headerSecret;
    }
    return value;
  };
  const clearSystemInputConfig = (input: StoreNodeItemType['inputs'][number]) => {
    if (!isRecord(input.value)) return;
    const configValue = input.value.value;
    if (!isRecord(configValue)) return;

    const secretKeys = new Set(
      (input.inputList ?? []).filter((item) => item.inputType === 'secret').map((item) => item.key)
    );
    input.value.value = Object.fromEntries(
      Object.entries(configValue).filter(
        ([key, value]) => secretKeys.has(key) && keepSecretRef(value)
      )
    );
  };
  const clearToolCredentials = (toolConfig: unknown) => {
    if (!isRecord(toolConfig)) return;

    (['mcpTool', 'httpTool'] as const).forEach((key) => {
      const tool = toolConfig[key];
      if (isRecord(tool) && 'headerSecret' in tool) {
        toolConfig[key] = clearHeaderSecretField(tool);
      }
    });

    (['mcpToolSet', 'httpToolSet'] as const).forEach((key) => {
      const toolSet = toolConfig[key];
      if (!isRecord(toolSet)) return;
      clearHeaderSecretField(toolSet);
      if (Array.isArray(toolSet.toolList)) {
        toolSet.toolList = toolSet.toolList.map((tool) =>
          isRecord(tool) && 'headerSecret' in tool ? clearHeaderSecretField(tool) : tool
        );
      }
    });
  };

  cloneNodes.forEach((node) => {
    clearToolCredentials(node.toolConfig);

    const selectedToolsInput = node.inputs.find(
      (input) => input.key === NodeInputKeyEnum.selectedTools
    );
    if (Array.isArray(selectedToolsInput?.value)) {
      selectedToolsInput.value.forEach((selectedTool) => {
        if (isRecord(selectedTool)) clearToolCredentials(selectedTool.toolConfig);
      });
    }
    // selected dataset
    if (node.flowNodeType === FlowNodeTypeEnum.datasetSearchNode) {
      node.inputs.forEach((input) => {
        if (input.key === NodeInputKeyEnum.datasetSelectList && !nodeInputIsReference(input)) {
          input.value = [];
        }
      });
    }

    if (node.flowNodeType === FlowNodeTypeEnum.agent) {
      node.inputs.forEach((input) => {
        if (input.key === NodeInputKeyEnum.skills || input.key === NodeInputKeyEnum.selectedTools) {
          input.value = [];
        } else if (
          input.key === NodeInputKeyEnum.datasetSelectList &&
          !nodeInputIsReference(input)
        ) {
          input.value = [];
        } else if (
          input.key === NodeInputKeyEnum.datasetParams &&
          input.value &&
          typeof input.value === 'object' &&
          !Array.isArray(input.value)
        ) {
          input.value = {
            ...input.value,
            datasets: []
          };
        } else if (
          input.key === NodeInputKeyEnum.aiSystemPrompt &&
          typeof input.value === 'string'
        ) {
          input.value = stripAgentPromptRefs(input.value);
        }
      });
    }

    for (const input of node.inputs) {
      const secretInputKind = getWorkflowSecretInputKind({
        flowNodeType: node.flowNodeType,
        inputKey: input.key
      });
      if (secretInputKind === 'systemConfig') {
        clearSystemInputConfig(input);
      }
      if (secretInputKind === 'headers') {
        const headerSecret = clearHeaderSecret(input.value);
        if (headerSecret) {
          input.value = headerSecret;
        } else {
          delete input.value;
        }
      }
      if (
        input.renderTypeList?.includes(FlowNodeInputTypeEnum.password) &&
        !nodeInputIsReference(input) &&
        !keepSecretRef(input.value) &&
        !isValidReferenceValueFormat(input.value)
      ) {
        input.value = undefined;
      }
    }
    return node;
  });
  return cloneNodes;
};

/* ====== 节点 IO 分类 ======= */

/**
 * 将工具输入和普通节点输入分开，避免 Agent 生成参数在节点内重复渲染。
 * isTool 由调用方按连线判定（见 useIsToolNode），本函数只做纯分类。
 */
export const splitToolInputsByMode = (inputs: FlowNodeInputItemType[], isTool: boolean) => {
  const toolInputs: FlowNodeInputItemType[] = [];
  const commonInputs: FlowNodeInputItemType[] = [];

  inputs.forEach((item) => {
    if (isTool && isToolParamInput(item)) {
      toolInputs.push(item);
      return;
    }

    commonInputs.push(normalizeFlowNodeInputType(item, { isTool }));
  });

  return {
    toolInputs,
    commonInputs
  };
};

/** 单次遍历把输出分成可展示的成功输出、隐藏输出与错误捕获输出。 */
export const splitNodeOutputs = (outputs: FlowNodeOutputItemType[]) => {
  const successOutputs: FlowNodeOutputItemType[] = [];
  const hiddenOutputs: FlowNodeOutputItemType[] = [];
  const errorOutputs: FlowNodeOutputItemType[] = [];

  outputs.forEach((item) => {
    if (
      item.type === FlowNodeOutputTypeEnum.dynamic ||
      item.type === FlowNodeOutputTypeEnum.static ||
      item.type === FlowNodeOutputTypeEnum.source
    ) {
      successOutputs.push(item);
    } else if (item.type === FlowNodeOutputTypeEnum.hidden) {
      hiddenOutputs.push(item);
    } else {
      errorOutputs.push(item);
    }
  });

  return {
    successOutputs,
    hiddenOutputs,
    errorOutputs
  };
};

/* ====== Reference ======= */
export const getRefData = ({
  variable,
  getNodeById,
  chatConfig
}: {
  variable?: ReferenceItemValueType;
  getNodeById: (nodeId: string | null | undefined) => FlowNodeItemType | undefined;
  chatConfig?: AppChatConfigType;
}) => {
  if (!variable)
    return {
      valueType: WorkflowIOValueTypeEnum.any,
      required: false
    };

  const node = getNodeById(variable[0]);
  if (!node && variable[0] === VARIABLE_NODE_ID) {
    const globalVariable = getWorkflowGlobalVariables({
      chatConfig: chatConfig ?? {}
    }).find((item) => item.key === variable[1]);
    return {
      valueType: globalVariable?.valueType ?? WorkflowIOValueTypeEnum.any,
      required: !!globalVariable?.required
    };
  }

  if (!node) {
    return {
      valueType: WorkflowIOValueTypeEnum.any,
      required: false
    };
  }

  const output = node.outputs.find((item) => item.id === variable[1]);
  if (!output)
    return {
      valueType: WorkflowIOValueTypeEnum.any,
      required: false
    };

  return {
    valueType: output.valueType,
    required: !!output.required
  };
};
/** 图查询只使用边端点与 handle，画布边和 Runtime 边都满足该形状。 */
export type WorkflowGraphEdge = {
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
};

/** 收集某个输出 handle 的断线命令，按降序索引保证同一批删除有效。 */
export const getOutputDisconnectCommands = ({
  edges,
  nodeId,
  outputKey
}: {
  edges: readonly WorkflowGraphEdge[];
  nodeId: string;
  outputKey: string;
}): { index: number }[] => {
  const handle = getHandleId({ nodeId, type: 'source', key: outputKey });
  const indexes: number[] = [];
  edges.forEach((edge, index) => {
    if (edge.source === nodeId && edge.sourceHandle === handle) indexes.push(index);
  });
  return indexes.sort((a, b) => b - a).map((index) => ({ index }));
};

/** 获取当前节点可引用的来源节点；作用域规则由 global reference 模块统一维护。 */
export const getNodeAllSource = ({
  nodeId,
  getNodeById,
  edges,
  chatConfig,
  t,
  includeChildren,
  childrenNodeIdListMap
}: {
  nodeId: string;
  getNodeById: (nodeId: string | null | undefined) => FlowNodeItemType | undefined;
  edges: Edge[];
  chatConfig: AppChatConfigType;
  t: TFunction;
  includeChildren?: boolean;
  childrenNodeIdListMap?: Record<string, string[]>;
}): FlowNodeItemType[] => {
  if (!getNodeById(nodeId)) return [];

  const sourceNodes = new Map(
    getWorkflowReferenceSourceNodes({
      nodeId,
      getNodeById,
      edges,
      includeChildren,
      childrenNodeIdListMap
    }).map((source) => [source.nodeId, source])
  );
  sourceNodes.set('system_global_variable', getGlobalVariableNode({ t, chatConfig }));

  return [...sourceNodes.values()];
};

/* ====== Variables ======= */
/* get workflowStart output to global variables */
export const getWorkflowGlobalVariables = ({
  chatConfig
}: {
  chatConfig: AppChatConfigType;
}): EditorVariablePickerType[] => {
  return formatEditorVariablePickerIcon(getWorkflowReferenceVariables({ chatConfig }));
};

const OPTIONAL_INTRO_NODE_TYPES = new Set<FlowNodeTypeEnum>([
  FlowNodeTypeEnum.workflowStart,
  FlowNodeTypeEnum.nestedStart,
  FlowNodeTypeEnum.loopRunStart,
  FlowNodeTypeEnum.nestedEnd
]);

/** 判断节点卡片是否渲染介绍区域：流程/循环起止类节点无介绍时不展示“节点缺少介绍”占位提示。 */
export const shouldRenderNodeIntro = ({
  flowNodeType,
  intro
}: {
  flowNodeType?: FlowNodeTypeEnum;
  intro?: string;
}): boolean => {
  if (intro?.trim()) return true;
  return !flowNodeType || !OPTIONAL_INTRO_NODE_TYPES.has(flowNodeType);
};
