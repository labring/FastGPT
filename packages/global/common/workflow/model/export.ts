import { normalizeEntityId } from '../../string/entityId';
import { ModelTypeEnum } from '../../../core/ai/constants';
import { isSystemModel } from '../../../core/ai/model/utils';
import type { AppChatConfigType } from '../../../core/app/type';
import {
  workflowDatasetParamModelSlots,
  workflowSystemModelSlots
} from '../../../core/workflow/model/constants';
import type { StoreNodeItemType } from '../../../core/workflow/type/node';
import { nodeInputIsReference } from '../reference';
import {
  getAgentDatasetParams,
  isWorkflowSystemModelInput,
  type WorkflowModelCatalogItem
} from './parse';

/**
 * 为 JSON 导出补充可跨环境解析的 legacy model 名称，同时保留当前环境的 modelId。
 *
 * 只处理 FastGPT 系统模型引用；插件自定义的同名参数不会被改写。动态引用没有可反查的
 * 静态模型，因此不生成 legacy 字段。无法从当前模型目录解析的 ID 保持原样。
 */
export const addModelNamesToWorkflow = ({
  nodes,
  chatConfig,
  models = []
}: {
  nodes?: StoreNodeItemType[];
  chatConfig?: AppChatConfigType;
  models?: WorkflowModelCatalogItem[];
}) => {
  const findModelName = ({ modelId, type }: { modelId: unknown; type: ModelTypeEnum }) => {
    if (typeof modelId !== 'string') return;
    const normalizedModelId = normalizeEntityId(modelId);
    return models.find(
      (item) =>
        isSystemModel(item) &&
        normalizeEntityId(item.modelId) === normalizedModelId &&
        item.type === type
    )?.model;
  };
  const addConfigModelName = ({
    config,
    legacyKey = 'model',
    modelIdKey = 'modelId',
    type
  }: {
    config?: Record<string, unknown>;
    legacyKey?: string;
    modelIdKey?: string;
    type: ModelTypeEnum;
  }) => {
    if (!config) return;
    const model = findModelName({ modelId: config[modelIdKey], type });
    if (model !== undefined) config[legacyKey] = model;
  };

  addConfigModelName({ config: chatConfig?.questionGuide, type: ModelTypeEnum.llm });
  addConfigModelName({ config: chatConfig?.ttsConfig, type: ModelTypeEnum.tts });

  nodes?.forEach((node) => {
    for (const { legacyKey, modelIdKey, type } of workflowSystemModelSlots) {
      if (!legacyKey) continue;
      const modelIdInput = node.inputs.find((input) => input.key === modelIdKey);
      if (
        !modelIdInput ||
        nodeInputIsReference(modelIdInput) ||
        !isWorkflowSystemModelInput({ node, input: modelIdInput })
      ) {
        continue;
      }

      const model = findModelName({ modelId: modelIdInput.value, type });
      if (model === undefined) continue;

      const legacyInput = node.inputs.find(
        (input) => input.key === legacyKey && isWorkflowSystemModelInput({ node, input })
      );
      if (legacyInput) {
        legacyInput.value = model;
      } else {
        node.inputs.push({ ...modelIdInput, key: legacyKey, value: model });
      }
    }

    const datasetParams = getAgentDatasetParams(node);
    if (!datasetParams) return;

    for (const { legacyKey, modelIdKey, type } of workflowDatasetParamModelSlots) {
      if (!legacyKey) continue;
      addConfigModelName({
        config: datasetParams,
        legacyKey,
        modelIdKey,
        type
      });
    }
  });

  return nodes;
};
