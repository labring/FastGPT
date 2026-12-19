import { hydrateWorkflowEditor } from '@fastgpt/workflow-core/editor/runtime';
import { materializeCanonicalWorkflow } from '@/global/core/workflow/materialize';
import { checkExecutionConnection } from '@fastgpt/workflow-core/edge/validation';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { TFunction } from 'i18next';
import {
  migrateStoreWorkflow,
  serializeWorkflowEditor,
  type StoreWorkflow
} from '@fastgpt/global/common/workflow/editor/protocol';
import type {
  WorkflowRuntimeOptions,
  WorkflowRuntimePort
} from '@fastgpt/global/core/workflow/editor/types';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  getSelectedInputRenderType,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import {
  normalizeFlowNodeInputType,
  serializeAgentTool
} from '@fastgpt/global/core/app/formEdit/utils';
import type { SelectedToolItemType } from '@fastgpt/global/core/app/formEdit/type';
import { normalizeAgentToolInputs } from '@fastgpt/global/core/workflow/migration/agentToolInput';
import type { AgentToolType } from '@fastgpt/global/core/app/tool/type';
import type { Edge, Node } from '@xyflow/react';
import {
  type FlowNodeItemType,
  type StoreNodeItemType
} from '@fastgpt/global/core/workflow/type/node';
import type { StoreEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';

// region codecContracts Workflow codec boundary contracts

type HydrateWorkflowEditorOptions = {
  input: unknown;
  chatConfig?: AppChatConfigType;
  t: TFunction;
};

// endregion

// region codecNormalization Workflow input normalization

const normalizeStoreNodeInput = (input: StoreNodeItemType['inputs'][number], isTool: boolean) => {
  const inputWithSelectedType = normalizeFlowNodeInputType(input, { isTool });
  return {
    ...inputWithSelectedType,
    selectedType: getSelectedInputRenderType(inputWithSelectedType)
  };
};

/**
 * 将画布形状归一化为 StoreWorkflow；保留旧保存路径的工具序列化、引用值和悬挂边过滤行为。
 * 定义放在 editor codec，避免 web/core 反向依赖 pageComponents。
 */
export const uiWorkflow2StoreWorkflow = ({
  nodes,
  edges
}: {
  nodes: Node<FlowNodeItemType, string | undefined>[];
  edges: Edge[];
}): { nodes: StoreNodeItemType[]; edges: StoreEdgeItemType[] } => {
  const toolNodeIds = new Set(
    edges
      .filter((edge) => edge.targetHandle === NodeOutputKeyEnum.selectedTools)
      .map((edge) => edge.target)
  );

  const formatNodes = nodes.map((item) => {
    const inputs =
      item.data.flowNodeType === FlowNodeTypeEnum.pluginInput
        ? item.data.inputs
        : item.data.inputs.map((input) =>
            normalizeStoreNodeInput(input, toolNodeIds.has(item.data.nodeId))
          );
    const selectedToolsInput = inputs.find((input) => input.key === NodeInputKeyEnum.selectedTools);
    if (
      item.data.flowNodeType === FlowNodeTypeEnum.agent &&
      selectedToolsInput &&
      !nodeInputIsReference(selectedToolsInput) &&
      Array.isArray(selectedToolsInput.value)
    ) {
      // Agent 工具统一收敛为 { key, mode } 和 config，避免完整 NodeIO 混入持久化协议。
      selectedToolsInput.value = selectedToolsInput.value.map(
        (tool: SelectedToolItemType | AgentToolType) => {
          if (!Array.isArray(tool.inputs)) return tool;
          if ('flowNodeType' in tool) return serializeAgentTool({ tool });

          const { inputs, config } = normalizeAgentToolInputs({
            rawInputs: tool.inputs,
            rawConfig: tool.config
          });
          return { ...tool, inputs, config };
        }
      );
    }

    return {
      nodeId: item.data.nodeId,
      parentNodeId: item.data.parentNodeId,
      name: item.data.name,
      intro: item.data.intro,
      avatar: item.data.avatar,
      flowNodeType: item.data.flowNodeType,
      showStatus: item.data.showStatus,
      position: item.position,
      version: item.data.version,
      versionLabel: item.data.versionLabel,
      isLatestVersion: item.data.isLatestVersion,
      metadataLocale: item.data.metadataLocale,
      inputs,
      outputs: item.data.outputs.map(({ invalidCondition: _, ...output }) => output),
      isFolded: item.data.isFolded,
      pluginId: item.data.pluginId,
      source: item.data.source,
      toolConfig: item.data.toolConfig,
      catchError: item.data.catchError
    };
  });

  const nodeIdSet = new Set(formatNodes.map((node) => node.nodeId));
  const formatEdges: StoreEdgeItemType[] = edges
    .map((item) => ({
      source: item.source,
      target: item.target,
      sourceHandle: item.sourceHandle || '',
      targetHandle: item.targetHandle || ''
    }))
    .filter(
      (item) =>
        item.sourceHandle !== '' &&
        item.targetHandle !== '' &&
        nodeIdSet.has(item.source) &&
        nodeIdSet.has(item.target)
    );

  return { nodes: formatNodes, edges: formatEdges };
};

// endregion

// region codecHydration Workflow materialization and runtime creation

/** 画布加载与版本切换先迁移存储数据，再使用与发布相同的模板和引用规则。 */
export const materializeWorkflow = ({ input, chatConfig, t }: HydrateWorkflowEditorOptions) => {
  const workflow = migrateStoreWorkflow(
    chatConfig ? { ...(input as Record<string, unknown>), chatConfig } : input
  );
  return materializeCanonicalWorkflow(workflow, t as (key: string) => string);
};

/** 让 Runtime 的 staged 连线、画布提交与容器附着复用 Core 判定，不序列化整份文档。 */
export const getWorkflowConnectionError: NonNullable<
  WorkflowRuntimeOptions['getConnectionError']
> = (query) => {
  const result = checkExecutionConnection({
    ...query,
    edges: [...query.edges],
    // Core 判定只读；此处仅消除 mutable 签名差异，保留 Runtime 的冻结快照和实时输出状态。
    getNodeById: query.getNodeById as (nodeId: string) => StoreNodeItemType | undefined
  });
  return result.allowed
    ? undefined
    : {
        code: 'invalid_edge',
        message: result.reason.code,
        diagnostic: result.reason
      };
};

/** 物化文档并注入 Core 连线规则，普通入口与 Session 共用同一判定。 */
export const hydrateRuntime = ({
  input,
  chatConfig,
  t,
  ...options
}: HydrateWorkflowEditorOptions & WorkflowRuntimeOptions): WorkflowRuntimePort =>
  hydrateWorkflowEditor(materializeWorkflow({ input, chatConfig, t }), {
    ...options,
    getConnectionError: getWorkflowConnectionError
  });

// endregion

// region codecSerialization Runtime export normalization

/**
 * 出站边界：读取 Runtime 完整导出，并用旧保存路径的 Workflow Normalization 原样包住
 * （工具输入模式归一、工具选择序列化、按节点存在性过滤边、剥离画布函数字段）。
 * 失效引用不再被裁剪：它们要留在数据里，配合根级 Reference Snapshots 展示历史名字。
 */

export const serializeRuntime = (runtime: WorkflowRuntimePort): StoreWorkflow => {
  const data = serializeWorkflowEditor(runtime);
  // 把 Runtime 导出包装成 reactflow 形状，
  // 直接复用 uiWorkflow2StoreWorkflow，一行不改既有归一化行为。
  const normalized = uiWorkflow2StoreWorkflow({
    nodes: data.nodes.map((node) => ({
      id: node.nodeId,
      position: node.position ?? { x: 0, y: 0 },
      data: node
    })) as Node<FlowNodeItemType, string | undefined>[],
    edges: data.edges as Edge<any>[]
  });

  // uiWorkflow2StoreWorkflow 只输出 nodes 与 edges，根级字段要在这里显式补齐。
  return {
    ...normalized,
    chatConfig: data.chatConfig,
    referenceSnapshots: data.referenceSnapshots
  } as StoreWorkflow;
};

// endregion
