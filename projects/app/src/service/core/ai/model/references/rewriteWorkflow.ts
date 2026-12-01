import { cloneDeep } from 'lodash-es';
import {
  collectAgentSelectedToolModelEntries,
  getWorkflowNodeModelInputs,
  isWorkflowSystemModelInput,
  type SelectedToolModelKeysResolver
} from '@fastgpt/global/common/workflow/model';
import {
  getSelectedInputRenderType,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import type { AIModelDataType, ModelReferenceType } from '@fastgpt/global/core/ai/model/schema';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { legacySystemConfigNodeType } from '@fastgpt/global/core/workflow/migration/legacy/systemConfig';
import {
  workflowDatasetParamModelSlots,
  workflowSystemModelSlots
} from '@fastgpt/global/core/workflow/model/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { getStaticModelReference } from './reference';

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** 只改写原工作流中可静态确定的模型槽位，保留存量节点结构、变量与表达式。 */
export const rewritePublishedWorkflow = ({
  nodes: sourceNodes,
  chatConfig: sourceChatConfig,
  referenceNodes,
  resolveTarget,
  isKnownModelId,
  getSelectedToolModelKeys
}: {
  nodes: StoreNodeItemType[];
  chatConfig?: AppChatConfigType;
  referenceNodes: StoreNodeItemType[];
  resolveTarget: (
    reference: ModelReferenceType,
    type: ModelTypeEnum
  ) => AIModelDataType | undefined;
  isKnownModelId: (id: string) => boolean;
  getSelectedToolModelKeys: SelectedToolModelKeysResolver;
}) => {
  const nodes = cloneDeep(sourceNodes);
  const chatConfig = cloneDeep(sourceChatConfig);
  const referenceNodeById = new Map(referenceNodes.map((node) => [node.nodeId, node]));
  let replacedReferences = 0;
  let skippedReferences = 0;

  const getTarget = (value: { modelId?: unknown; model?: unknown }, type: ModelTypeEnum) => {
    const reference = getStaticModelReference(value);
    if (!reference) {
      skippedReferences++;
      return;
    }
    return resolveTarget(reference, type);
  };
  const getSelectorTarget = (value: unknown) =>
    getTarget(
      typeof value === 'string' && !isKnownModelId(value) ? { model: value } : { modelId: value },
      ModelTypeEnum.llm
    );

  const replaceConfigReference = (
    config: Record<string, unknown>,
    { modelIdKey, legacyKey, type }: { modelIdKey: string; legacyKey: string; type: ModelTypeEnum }
  ) => {
    const target = getTarget({ modelId: config[modelIdKey], model: config[legacyKey] }, type);
    if (!target) return;
    config[modelIdKey] = target.modelId;
    if (!isEmptyModelValue(config[legacyKey])) config[legacyKey] = target.model;
    if (target.type === ModelTypeEnum.tts) {
      config.voice = target.config.voices.find(({ value }) => value.trim())?.value;
    }
    replacedReferences++;
  };

  nodes.forEach((node, index) => {
    if (!isObject(node) || !Array.isArray(node.inputs) || !node.inputs.every(isObject)) return;
    const referenceNode = node.nodeId ? referenceNodeById.get(node.nodeId) : referenceNodes[index];
    const getReferenceInput = (input: StoreNodeItemType['inputs'][number]) =>
      referenceNode?.inputs.find(({ key }) => key === input.key) ?? input;
    const isReferenceInput = (input: StoreNodeItemType['inputs'][number]) =>
      nodeInputIsReference(getReferenceInput(input));

    for (const slot of workflowSystemModelSlots) {
      const { modelIdInputs, legacyInputs } = getWorkflowNodeModelInputs({ node, slot });
      for (const input of modelIdInputs.length > 0 ? modelIdInputs : legacyInputs) {
        if (isReferenceInput(input)) {
          skippedReferences++;
          continue;
        }
        const isStableId = input.key === slot.modelIdKey;
        const target = getTarget(
          {
            modelId: isStableId ? input.value : undefined,
            model: isStableId ? legacyInputs[0]?.value : input.value
          },
          slot.type
        );
        if (!target) continue;
        if (isStableId) {
          input.value = target.modelId;
          legacyInputs.forEach((legacy) => {
            if (!isReferenceInput(legacy)) legacy.value = target.model;
          });
        } else {
          input.value = target.model;
          node.inputs.push({ ...input, key: slot.modelIdKey, value: target.modelId });
        }
        replacedReferences++;
      }
    }

    for (const input of node.inputs) {
      const referenceInput = getReferenceInput(input);
      if (isWorkflowSystemModelInput({ node: referenceNode ?? node, input: referenceInput }))
        continue;
      if (getSelectedInputRenderType(referenceInput) !== FlowNodeInputTypeEnum.selectLLMModel)
        continue;
      if (isReferenceInput(input)) {
        skippedReferences++;
        continue;
      }
      const target = getSelectorTarget(referenceInput.value ?? referenceInput.defaultValue);
      if (!target) continue;
      if (
        (input.value === undefined || input.value === null) &&
        input.defaultValue !== undefined &&
        input.defaultValue !== null
      ) {
        input.defaultValue = target.modelId;
      } else {
        input.value = target.modelId;
      }
      replacedReferences++;
    }

    if (String(node.flowNodeType) === legacySystemConfigNodeType) {
      for (const [inputKey, type] of [
        [NodeInputKeyEnum.questionGuide, ModelTypeEnum.llm],
        [NodeInputKeyEnum.tts, ModelTypeEnum.tts]
      ] as const) {
        const input = node.inputs.find(({ key }) => key === inputKey);
        if (!input || isReferenceInput(input) || !isObject(input.value)) continue;
        if (type === ModelTypeEnum.tts && input.value.type !== 'model') continue;
        replaceConfigReference(input.value, { modelIdKey: 'modelId', legacyKey: 'model', type });
      }
    }
    if (node.flowNodeType !== FlowNodeTypeEnum.agent) return;

    const params = node.inputs.find(({ key }) => key === NodeInputKeyEnum.datasetParams);
    if (params && !isReferenceInput(params) && isObject(params.value)) {
      for (const slot of workflowDatasetParamModelSlots) replaceConfigReference(params.value, slot);
    }

    const tools = node.inputs.find(({ key }) => key === NodeInputKeyEnum.selectedTools);
    if (!tools || isReferenceInput(tools) || !Array.isArray(tools.value)) return;
    for (const entry of collectAgentSelectedToolModelEntries({
      selectedTools: tools.value,
      getSelectedToolModelKeys
    })) {
      const target = getSelectorTarget(entry.value);
      if (!target) continue;

      const config = isObject(entry.tool.config) ? entry.tool.config : undefined;
      if (entry.valueSource === 'config') {
        if (config) config[entry.inputKey] = target.modelId;
        if (entry.input?.value !== undefined && entry.input.value !== null) {
          entry.input.value = target.modelId;
        }
      } else if (entry.input) {
        if (
          (entry.input.value === undefined || entry.input.value === null) &&
          entry.input.defaultValue !== undefined &&
          entry.input.defaultValue !== null
        ) {
          entry.input.defaultValue = target.modelId;
        } else {
          entry.input.value = target.modelId;
        }
        if (config && Object.hasOwn(config, entry.inputKey))
          config[entry.inputKey] = target.modelId;
      }
      replacedReferences++;
    }
  });

  if (isObject(chatConfig?.questionGuide)) {
    replaceConfigReference(chatConfig.questionGuide, {
      modelIdKey: 'modelId',
      legacyKey: 'model',
      type: ModelTypeEnum.llm
    });
  }
  if (isObject(chatConfig?.ttsConfig) && chatConfig.ttsConfig.type === 'model') {
    replaceConfigReference(chatConfig.ttsConfig, {
      modelIdKey: 'modelId',
      legacyKey: 'model',
      type: ModelTypeEnum.tts
    });
  }
  return { nodes, chatConfig, replacedReferences, skippedReferences };
};
