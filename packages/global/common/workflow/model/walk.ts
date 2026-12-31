import { ModelTypeEnum } from '../../../core/ai/constants';
import { NodeInputKeyEnum } from '../../../core/workflow/constants';
import { legacySystemConfigNodeType } from '../../../core/workflow/migration/legacy/systemConfig';
import {
  workflowDatasetParamModelSlots,
  workflowSystemModelSlots
} from '../../../core/workflow/model/constants';
import { FlowNodeInputTypeEnum, FlowNodeTypeEnum } from '../../../core/workflow/node/constant';
import type { FlowNodeInputItemType } from '../../../core/workflow/type/io';
import type { StoreNodeItemType } from '../../../core/workflow/type/node';
import { isPlainRecord } from '../../system/utils';
import { isActiveAutoDatasetTagFilterValue } from '../../../core/dataset/search/tagFilter/normalizer';
import { getSelectedInputRenderType, nodeInputIsReference } from '../reference';
import {
  collectAgentSelectedToolModelEntries,
  type AgentSelectedToolModelEntry,
  type SelectedToolModelKeysResolver
} from './agentTool';
import {
  getWorkflowNodeModelInputs,
  isWorkflowModelSlotEnabled,
  isWorkflowSystemModelInput
} from './parse';

type WorkflowModelReferenceSource =
  | 'systemInput'
  | 'customSelector'
  | 'legacyConfig'
  | 'datasetConfig'
  | 'chatConfig'
  | 'agentToolConfig';

type WorkflowModelReferenceCallback = (params: {
  source: WorkflowModelReferenceSource;
  reference: { modelId?: unknown };
  type: ModelTypeEnum;
  /** 与发布提取共用同一套功能启用规则，标识该槽位是否应登记到资源快照。 */
  isEnabled: boolean;
  input?: FlowNodeInputItemType;
  referenceInput?: FlowNodeInputItemType;
  node?: StoreNodeItemType;
  config?: Record<string, unknown>;
  slot?: (typeof workflowSystemModelSlots)[number];
  agentTool?: AgentSelectedToolModelEntry;
  isReferenceInput: (input: FlowNodeInputItemType) => boolean;
}) => boolean | void;

const isValidRawNodeInput = (rawInput: unknown): rawInput is FlowNodeInputItemType =>
  isPlainRecord(rawInput) &&
  typeof rawInput.key === 'string' &&
  (rawInput.renderTypeList === undefined ||
    rawInput.renderTypeList === null ||
    Array.isArray(rawInput.renderTypeList));

/**
 * 基于原始输入全量位置建立同名映射（与迁移侧保留畸形输入位置保持一致），再过滤不可改写条目，
 * 避免排在前面的畸形输入或变量引用把后续同名静态选择器配错位置。
 */
const pairNodeInputs = ({
  rawInputs,
  referenceNode
}: {
  rawInputs: unknown[];
  referenceNode?: StoreNodeItemType;
}) => {
  const validInputs: FlowNodeInputItemType[] = [];
  const referenceInputByRawInput = new WeakMap<FlowNodeInputItemType, FlowNodeInputItemType>();
  const refInputsByKey = new Map<string, FlowNodeInputItemType[]>();

  if (referenceNode) {
    for (const refInput of referenceNode.inputs) {
      const list = refInputsByKey.get(refInput.key);
      if (list) list.push(refInput);
      else refInputsByKey.set(refInput.key, [refInput]);
    }
  }

  const seenCountByKey = new Map<string, number>();
  for (const [inputIndex, rawInput] of rawInputs.entries()) {
    const rawKey =
      isPlainRecord(rawInput) && typeof rawInput.key === 'string'
        ? rawInput.key
        : `inputs_${inputIndex}`;
    const count = seenCountByKey.get(rawKey) ?? 0;
    seenCountByKey.set(rawKey, count + 1);
    if (!isValidRawNodeInput(rawInput)) continue;

    validInputs.push(rawInput);
    const matched = refInputsByKey.get(rawKey)?.[count];
    if (matched) referenceInputByRawInput.set(rawInput, matched);
  }

  return { validInputs, referenceInputByRawInput };
};

const walkChatConfigReferences = ({
  chatConfig,
  onReference
}: {
  chatConfig: unknown;
  onReference: WorkflowModelReferenceCallback;
}) => {
  if (!isPlainRecord(chatConfig)) return false;

  if (isPlainRecord(chatConfig.questionGuide)) {
    if (
      onReference({
        source: 'chatConfig',
        reference: { modelId: chatConfig.questionGuide.modelId },
        type: ModelTypeEnum.llm,
        isEnabled: chatConfig.questionGuide.open === true,
        config: chatConfig.questionGuide,
        isReferenceInput: () => false
      })
    ) {
      return true;
    }
  }

  if (isPlainRecord(chatConfig.ttsConfig) && chatConfig.ttsConfig.type === 'model') {
    return Boolean(
      onReference({
        source: 'chatConfig',
        reference: { modelId: chatConfig.ttsConfig.modelId },
        type: ModelTypeEnum.tts,
        isEnabled: true,
        config: chatConfig.ttsConfig,
        isReferenceInput: () => false
      })
    );
  }

  return false;
};

/**
 * 遍历工作流内所有可静态定位的系统模型引用。
 *
 * `referenceNodes` 用于对照迁移后的输入模式，以识别只挂在历史 renderType 上的变量引用。
 * 回调返回 true 时立即停止，供替换与只读扫描共用同一套槽位覆盖范围。
 */
export const walkWorkflowModelReferences = ({
  nodes,
  chatConfig,
  referenceNodes,
  getSelectedToolModelKeys,
  includeCustomSelectors = false,
  onSkippedReference,
  onReference
}: {
  nodes?: unknown;
  chatConfig?: unknown;
  referenceNodes?: StoreNodeItemType[];
  getSelectedToolModelKeys?: SelectedToolModelKeysResolver;
  /** 为 true 时额外遍历非系统模型槽位的 selectLLMModel 自定义选择器输入。 */
  includeCustomSelectors?: boolean;
  /** 遇到变量引用输入而跳过时通知调用方。 */
  onSkippedReference?: () => void;
  onReference: WorkflowModelReferenceCallback;
}) => {
  // 节点优先于 App 级配置，保持模型替换原有的同一引用去重顺序。
  if (!Array.isArray(nodes)) {
    walkChatConfigReferences({ chatConfig, onReference });
    return;
  }

  const referenceNodeById = new Map(referenceNodes?.map((node) => [node.nodeId, node]));

  for (const [nodeIndex, rawNode] of nodes.entries()) {
    if (
      !isPlainRecord(rawNode) ||
      typeof rawNode.flowNodeType !== 'string' ||
      (rawNode.nodeId !== undefined && typeof rawNode.nodeId !== 'string') ||
      !Array.isArray(rawNode.inputs)
    ) {
      continue;
    }

    const node = rawNode as StoreNodeItemType;
    const lookupNodeId =
      node.nodeId ||
      (typeof rawNode.moduleId === 'string' && rawNode.moduleId
        ? rawNode.moduleId
        : `legacy-${nodeIndex}`);
    const referenceNode = referenceNodeById.get(lookupNodeId) ?? referenceNodes?.[nodeIndex];
    const { validInputs, referenceInputByRawInput } = pairNodeInputs({
      rawInputs: rawNode.inputs,
      referenceNode
    });
    const getReferenceInput = (input: FlowNodeInputItemType) =>
      referenceInputByRawInput.get(input) ?? input;
    const isReferenceInput = (input: FlowNodeInputItemType) =>
      nodeInputIsReference(getReferenceInput(input));

    for (const slot of workflowSystemModelSlots) {
      const normalizedNode = { flowNodeType: node.flowNodeType, inputs: validInputs };
      const { modelIdInputs } = getWorkflowNodeModelInputs({
        node: normalizedNode,
        slot
      });
      const isEnabled = isWorkflowModelSlotEnabled({ node: normalizedNode, slot });
      for (const input of modelIdInputs) {
        if (isReferenceInput(input)) {
          onSkippedReference?.();
          continue;
        }
        if (
          onReference({
            source: 'systemInput',
            reference: { modelId: input.value },
            type: slot.type,
            isEnabled,
            input,
            node,
            slot,
            isReferenceInput
          })
        ) {
          return;
        }
      }
    }

    if (includeCustomSelectors) {
      for (const input of validInputs) {
        const referenceInput = getReferenceInput(input);
        if (isWorkflowSystemModelInput({ node: referenceNode ?? node, input: referenceInput })) {
          continue;
        }
        if (getSelectedInputRenderType(referenceInput) !== FlowNodeInputTypeEnum.selectLLMModel) {
          continue;
        }
        if (isReferenceInput(input)) {
          onSkippedReference?.();
          continue;
        }
        if (
          onReference({
            source: 'customSelector',
            reference: { modelId: referenceInput.value ?? referenceInput.defaultValue },
            type: ModelTypeEnum.llm,
            isEnabled: true,
            input,
            referenceInput,
            node,
            isReferenceInput
          })
        ) {
          return;
        }
      }
    }

    if ((node.flowNodeType as string) === legacySystemConfigNodeType) {
      for (const [inputKey, type] of [
        [NodeInputKeyEnum.questionGuide, ModelTypeEnum.llm],
        [NodeInputKeyEnum.tts, ModelTypeEnum.tts]
      ] as const) {
        const input = validInputs.find(({ key }) => key === inputKey);
        if (!input || isReferenceInput(input) || !isPlainRecord(input.value)) continue;
        if (type === ModelTypeEnum.tts && input.value.type !== 'model') continue;
        if (
          onReference({
            source: 'legacyConfig',
            reference: { modelId: input.value.modelId },
            type,
            isEnabled: type === ModelTypeEnum.llm ? input.value.open === true : true,
            input,
            node,
            config: input.value,
            isReferenceInput
          })
        ) {
          return;
        }
      }
    }

    for (const paramsInput of validInputs) {
      if (
        paramsInput.key !== NodeInputKeyEnum.datasetParams ||
        isReferenceInput(paramsInput) ||
        !isPlainRecord(paramsInput.value)
      ) {
        continue;
      }
      const hasSelectedDatasets =
        Array.isArray(paramsInput.value.datasets) && paramsInput.value.datasets.length > 0;
      for (const slot of workflowDatasetParamModelSlots) {
        if (
          onReference({
            source: 'datasetConfig',
            reference: { modelId: paramsInput.value[slot.modelIdKey] },
            type: slot.type,
            isEnabled:
              hasSelectedDatasets &&
              (slot.modelIdKey === NodeInputKeyEnum.collectionFilterModelId
                ? isActiveAutoDatasetTagFilterValue(
                    paramsInput.value[NodeInputKeyEnum.collectionFilterMatch]
                  )
                : paramsInput.value[slot.featureKey] === true),
            input: paramsInput,
            node,
            config: paramsInput.value,
            slot,
            isReferenceInput
          })
        ) {
          return;
        }
      }
    }

    if (node.flowNodeType !== FlowNodeTypeEnum.agent) continue;

    for (const selectedToolsInput of validInputs) {
      if (
        selectedToolsInput.key !== NodeInputKeyEnum.selectedTools ||
        isReferenceInput(selectedToolsInput) ||
        !Array.isArray(selectedToolsInput.value)
      ) {
        continue;
      }
      const toolModelEntries = collectAgentSelectedToolModelEntries({
        selectedTools: selectedToolsInput.value,
        getSelectedToolModelKeys
      });
      for (const entry of toolModelEntries) {
        if (
          onReference({
            source: 'agentToolConfig',
            reference: { modelId: entry.value },
            type: ModelTypeEnum.llm,
            isEnabled: true,
            input: selectedToolsInput,
            node,
            config: isPlainRecord(entry.tool.config) ? entry.tool.config : undefined,
            agentTool: entry,
            isReferenceInput
          })
        ) {
          return;
        }
      }
    }
  }

  walkChatConfigReferences({ chatConfig, onReference });
};
