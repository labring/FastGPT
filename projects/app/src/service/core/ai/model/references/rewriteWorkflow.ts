import { cloneDeep } from 'lodash-es';
import type { SelectedToolModelKeysResolver } from '@fastgpt/global/common/workflow/model/agentTool';
import { walkWorkflowModelReferences } from '@fastgpt/global/common/workflow/model/walk';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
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
  matchesModelId,
  getSelectedToolModelKeys
}: {
  nodes: StoreNodeItemType[];
  chatConfig?: AppChatConfigType;
  referenceNodes: StoreNodeItemType[];
  resolveTarget: (
    reference: ModelReferenceType,
    type: ModelTypeEnum
  ) => AIModelDataType | undefined;
  matchesModelId?: (modelId: string) => boolean;
  getSelectedToolModelKeys: SelectedToolModelKeysResolver;
}) => {
  const nodes = cloneDeep(sourceNodes);
  const chatConfig = cloneDeep(sourceChatConfig);
  let skippedReferences = 0;
  const replacements: ModelReplacement[] = [];
  const unreplacedModelIds: string[] = [];

  const getTarget = (value: { modelId?: unknown }, type: ModelTypeEnum) => {
    const reference = getStaticModelReference(value);
    if (!reference) {
      skippedReferences++;
      return;
    }
    const target = resolveTarget(reference, type);
    if (target) {
      replacements.push({ source: reference, target });
    } else if (matchesModelId?.(reference.modelId)) {
      unreplacedModelIds.push(reference.modelId);
    }
    return target;
  };

  const replaceConfigReference = ({
    config,
    modelIdKey,
    type
  }: {
    config: Record<string, unknown>;
    modelIdKey: string;
    type: ModelTypeEnum;
  }) => {
    const target = getTarget({ modelId: config[modelIdKey] }, type);
    if (!target) return;
    config[modelIdKey] = target.modelId;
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
    onReference: ({ source, reference, type, input, config, slot, agentTool }) => {
      if (source === 'systemInput' && input) {
        const target = getTarget(reference, type);
        if (!target) return;
        input.value = target.modelId;
        return;
      }

      if (source === 'customSelector' && input) {
        const target = getTarget(reference, ModelTypeEnum.llm);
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
        replaceConfigReference({ config, modelIdKey: 'modelId', type });
        return;
      }

      if (source === 'datasetConfig' && config && slot) {
        replaceConfigReference({
          config,
          modelIdKey: slot.modelIdKey,
          type
        });
        return;
      }

      if (source === 'agentToolConfig' && agentTool) {
        const target = getTarget({ modelId: agentTool.value }, ModelTypeEnum.llm);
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
    replacements,
    unreplacedModelIds
  };
};
