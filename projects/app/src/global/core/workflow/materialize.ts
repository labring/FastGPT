import { materializeNode } from './materializeNode';
import { NodeOutputKeyEnum, VARIABLE_NODE_ID } from '@fastgpt/global/core/workflow/constants';
import { filterWorkflowEdgesWithExistingNodes } from '@fastgpt/global/common/workflow/connection';
import { migrateStoreWorkflow } from '@fastgpt/global/common/workflow/editor/protocol';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  getSelectedInputRenderType,
  getWorkflowDatasetFilterInputKind,
  indexWorkflowReferenceSnapshotOutputs,
  isWorkflowReferenceItem,
  mapWorkflowInputReferenceValues,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import {
  StoreNodeItemTypeSchema,
  type FlowNodeItemType,
  type StoreNodeItemType
} from '@fastgpt/global/core/workflow/type/node';
import type { CanonicalWorkflowData } from '@fastgpt/global/core/workflow/migration/schema';
import { datasetSearchUsesLegacyFilter } from './datasetFilter';

/** 只转换无歧义的旧 key。草稿快照中记录的旧 ID 不得误绑到同名新输出。 */
function normalizeLegacyReferences(workflow: CanonicalWorkflowData) {
  const nodesById = new Map(workflow.nodes.map((node) => [node.nodeId, node]));
  const snapshotOutputIds = indexWorkflowReferenceSnapshotOutputs(workflow.referenceSnapshots);

  // Store 优先保留现有 ID 和快照记录的旧 ID，仅将唯一匹配的旧 key 迁移为 ID。
  const normalizeReference = (value: unknown) => {
    if (!isWorkflowReferenceItem(value)) return value;
    const [sourceNodeId, selector] = value;
    const outputs = nodesById.get(sourceNodeId)?.outputs;
    if (
      sourceNodeId === VARIABLE_NODE_ID ||
      !outputs ||
      snapshotOutputIds.get(sourceNodeId)?.has(selector) ||
      outputs.some((output) => output.id === selector)
    ) {
      return value;
    }
    const matches = outputs.filter((output) => output.key === selector);
    return matches.length === 1 ? [sourceNodeId, matches[0].id] : value;
  };

  const normalizeNodeReferences = ({ flowNodeType, inputs }: StoreNodeItemType) => {
    for (const input of inputs) {
      const isDatasetFilter =
        getWorkflowDatasetFilterInputKind(input, flowNodeType) === 'direct' &&
        !nodeInputIsReference(input);
      // 已物化的整项筛选保存的是 ID。只有旧版搜索节点的文本控件允许用 key 引用整项。
      const usesLegacyFilterKey =
        isDatasetFilter &&
        flowNodeType === FlowNodeTypeEnum.datasetSearchNode &&
        getSelectedInputRenderType(input) === FlowNodeInputTypeEnum.textarea &&
        input.renderTypeList.includes(FlowNodeInputTypeEnum.textarea) &&
        datasetSearchUsesLegacyFilter(inputs);

      for (const field of ['value', 'defaultValue'] as const) {
        const value: unknown = input[field];
        if (
          value === undefined ||
          (isDatasetFilter && !usesLegacyFilterKey && isWorkflowReferenceItem(value))
        ) {
          continue;
        }
        input[field] = mapWorkflowInputReferenceValues({
          input,
          flowNodeType,
          value,
          mapValue: (value, includeCanonicalReferences) => {
            if (!includeCanonicalReferences || !Array.isArray(value)) return value;
            return isWorkflowReferenceItem(value)
              ? normalizeReference(value)
              : value.map(normalizeReference);
          }
        });
      }
    }
  };

  workflow.nodes.forEach(normalizeNodeReferences);
}

/** 入参是本次写入或编辑器载入的独立副本。只原地迁移无歧义的旧引用。返回的端口供编辑和发布校验使用。 */
export const materializeCanonicalWorkflow = (
  workflow: CanonicalWorkflowData,
  translate: (key: string) => string = (key) => key
): CanonicalWorkflowData => {
  normalizeLegacyReferences(workflow);
  // 入站过滤历史遗留的悬挂边；旧保存路径同样会在导出时过滤。
  const canonicalEdges = filterWorkflowEdgesWithExistingNodes(workflow);
  const toolNodeIds = new Set(
    canonicalEdges
      .filter((edge) => edge.targetHandle === NodeOutputKeyEnum.selectedTools)
      .map((edge) => edge.target)
  );
  const templateOutputsByNodeId = new Map<string, FlowNodeItemType['outputs']>();
  // Materialization：复用现有模板物化，
  // 保证字段命令按 key 能解析到模板新增而存量数据缺失的字段（ADR 0001）。
  const nodes = workflow.nodes.map((node) => {
    const data = materializeNode({
      storeNode: node,
      isTool: toolNodeIds.has(node.nodeId),
      translate
    });
    templateOutputsByNodeId.set(node.nodeId, data.outputs);
    return StoreNodeItemTypeSchema.parse({ ...data, position: node.position ?? { x: 0, y: 0 } });
  });

  // 物化会重新引入模板默认的容器尺寸字段，再走一次 migration 统一清理，保证严格 canonical。
  const canonical = migrateStoreWorkflow({
    nodes,
    edges: canonicalEdges,
    chatConfig: workflow.chatConfig,
    // 第二次 migration 只会保留声明过的根字段，快照必须显式带上。
    referenceSnapshots: workflow.referenceSnapshots
  });
  return {
    ...canonical,
    nodes: canonical.nodes.map((node) => ({
      ...node,
      // Runtime 需要模板回调重算输出可用性；出站 codec 会剥离它，不进持久化数据。
      outputs: node.outputs.map((output) => {
        const invalidCondition = templateOutputsByNodeId
          .get(node.nodeId)
          ?.find((templateOutput) => templateOutput.id === output.id)?.invalidCondition;
        return typeof invalidCondition === 'function' ? { ...output, invalidCondition } : output;
      })
    }))
  };
};
