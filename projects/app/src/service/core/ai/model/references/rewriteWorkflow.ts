import { cloneDeep } from 'lodash-es';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { SelectedToolModelKeysResolver } from '@fastgpt/global/common/workflow/model/agentTool';
import {
  extractStaticModelId,
  readBsonObjectId
} from '@fastgpt/global/common/workflow/model/parse';
import { walkWorkflowModelReferences } from '@fastgpt/global/common/workflow/model/walk';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import type { AIModelDataType, ModelReferenceType } from '@fastgpt/global/core/ai/model/schema';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { getStaticModelReference } from './reference';

export type ModelReplacement = { source: ModelReferenceType; target: AIModelDataType };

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
  let skippedReferences = 0;
  const replacements: ModelReplacement[] = [];

  const getTarget = (value: { modelId?: unknown; model?: unknown }, type: ModelTypeEnum) => {
    const reference = getStaticModelReference(value);
    if (!reference) {
      skippedReferences++;
      return;
    }
    const target = resolveTarget(reference, type);
    if (target) replacements.push({ source: reference, target });
    return target;
  };
  const getSelectorTarget = (value: unknown) => {
    const objectId = readBsonObjectId(value);
    if (objectId) {
      const reference: ModelReferenceType = { modelId: objectId };
      const target = resolveTarget(reference, ModelTypeEnum.llm);
      if (target) replacements.push({ source: reference, target });
      return target;
    }
    const rawId = extractStaticModelId(value);
    if (!rawId) {
      skippedReferences++;
      return;
    }
    const normalizedId = normalizeEntityId(rawId);
    const reference: ModelReferenceType = isKnownModelId(normalizedId)
      ? { modelId: normalizedId }
      : { model: rawId };
    const target = resolveTarget(reference, ModelTypeEnum.llm);
    if (target) replacements.push({ source: reference, target });
    return target;
  };

  const replaceConfigReference = ({
    config,
    modelIdKey,
    legacyKey,
    type
  }: {
    config: Record<string, unknown>;
    modelIdKey: string;
    legacyKey: string;
    type: ModelTypeEnum;
  }) => {
    const target = getTarget({ modelId: config[modelIdKey], model: config[legacyKey] }, type);
    if (!target) return;
    config[modelIdKey] = target.modelId;
    if (!isEmptyModelValue(config[legacyKey])) config[legacyKey] = target.model;
    if (target.type === ModelTypeEnum.tts) {
      config.voice = target.config.voices.find(({ value }) => value.trim())?.value;
    }
  };

  walkWorkflowModelReferences({
    nodes,
    chatConfig,
    referenceNodes,
    getSelectedToolModelKeys,
    includeCustomSelectors: true,
    onSkippedReference: () => {
      skippedReferences++;
    },
    onReference: ({
      source,
      reference,
      type,
      input,
      node,
      config,
      slot,
      legacyInputs,
      agentTool,
      isReferenceInput
    }) => {
      if (source === 'systemInput' && input && node && slot) {
        const target = getTarget(reference, type);
        if (!target) return;
        if (input.key === slot.modelIdKey) {
          input.value = target.modelId;
          legacyInputs?.forEach((legacy) => {
            if (!isReferenceInput(legacy)) legacy.value = target.model;
          });
        } else {
          input.value = target.model;
          node.inputs.push({ ...input, key: slot.modelIdKey, value: target.modelId });
        }
        return;
      }

      if (source === 'customSelector' && input) {
        const target = getSelectorTarget(reference.modelId);
        if (!target) return;
        if (
          (input.value === undefined || input.value === null) &&
          input.defaultValue !== undefined &&
          input.defaultValue !== null
        ) {
          input.defaultValue = target.modelId;
        } else {
          input.value = target.modelId;
        }
        return;
      }

      if (source === 'legacyConfig' || source === 'chatConfig') {
        if (!config) return;
        replaceConfigReference({ config, modelIdKey: 'modelId', legacyKey: 'model', type });
        return;
      }

      if (source === 'datasetConfig' && config && slot) {
        replaceConfigReference({
          config,
          modelIdKey: slot.modelIdKey,
          legacyKey: slot.legacyKey,
          type
        });
        return;
      }

      if (source === 'agentToolConfig' && agentTool) {
        const target = getSelectorTarget(agentTool.value);
        if (!target) return;
        if (agentTool.valueSource === 'config') {
          if (config) config[agentTool.inputKey] = target.modelId;
          if (agentTool.input?.value !== undefined && agentTool.input.value !== null) {
            agentTool.input.value = target.modelId;
          }
        } else if (agentTool.input) {
          if (
            (agentTool.input.value === undefined || agentTool.input.value === null) &&
            agentTool.input.defaultValue !== undefined &&
            agentTool.input.defaultValue !== null
          ) {
            agentTool.input.defaultValue = target.modelId;
          } else {
            agentTool.input.value = target.modelId;
          }
          if (config && Object.hasOwn(config, agentTool.inputKey)) {
            config[agentTool.inputKey] = target.modelId;
          }
        }
      }
    }
  });

  return {
    nodes,
    chatConfig,
    replacedReferences: replacements.length,
    skippedReferences,
    replacements
  };
};
