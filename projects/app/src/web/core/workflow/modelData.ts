import type { WorkflowModelCheckData } from '@fastgpt/global/core/workflow/model/type';
import { isSystemModel } from '@fastgpt/global/core/ai/model/utils';
import { collectAgentSelectedToolModelEntries } from '@fastgpt/global/common/workflow/model/agentTool';
import {
  getWorkflowNodeModelInputs,
  isWorkflowModelExpression,
  isWorkflowSystemModelInput
} from '@fastgpt/global/common/workflow/model/parse';
import { getUserModelSummaries } from '@/web/core/ai/model/catalogApi';
import {
  getAutoRerankStatus,
  getModelDefault,
  getModelDetail,
  getModelReadIdentity,
  matchesModelFilter,
  peekModelCatalog,
  resolveModelDefault
} from '@/web/core/ai/model/modelData';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { getModelReferenceValue, isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import {
  getSelectedInputRenderType,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import { isActiveAutoDatasetTagFilterValue } from '@fastgpt/global/core/dataset/search/tagFilter/normalizer';

import {
  workflowDatasetParamModelSlots,
  workflowSystemModelSlots
} from '@fastgpt/global/core/workflow/model/constants';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type {
  DeepReadonly,
  WorkflowEnvironmentModel
} from '@fastgpt/global/core/workflow/editor/types';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { hasMultiEmbeddingAutoRerankRequirement } from '@fastgpt/workflow-core/validation/resource';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';

type WorkflowModelNodeData = Pick<StoreNodeItemType, 'flowNodeType' | 'inputs'>;
type WorkflowModelNode =
  | WorkflowModelNodeData
  | { data: WorkflowModelNodeData }
  | DeepReadonly<WorkflowModelNodeData>
  | { data: DeepReadonly<WorkflowModelNodeData> };

const getWorkflowModelNodeData = (node: WorkflowModelNode) =>
  ('data' in node ? node.data : node) as WorkflowModelNodeData;

/** Runtime 同步读取已验证目录和有效默认模型，目录冷启动期间暂不报错。 */
export const peekWorkflowEnvironmentModels = ():
  | {
      models: WorkflowEnvironmentModel[];
      defaultModelIds: WorkflowModelCheckData['defaultModelIds'];
    }
  | undefined => {
  const catalog = peekModelCatalog();
  if (!catalog) return undefined;

  return {
    models: catalog.modelList
      .filter((model) => matchesModelFilter(model, {}))
      .map((model) => ({
        modelId: model.modelId,
        ...(isSystemModel(model) ? { legacyModel: model.model } : {}),
        ...(model.isUpcomingDeprecation && { isUpcomingDeprecation: true }),
        type: model.type,
        config: model.config
      })),
    defaultModelIds: {
      [ModelTypeEnum.llm]: resolveModelDefault(catalog, { modelType: ModelTypeEnum.llm })?.modelId,
      [ModelTypeEnum.rerank]: resolveModelDefault(catalog, { modelType: ModelTypeEnum.rerank })
        ?.modelId,
      [ModelTypeEnum.tts]: resolveModelDefault(catalog, { modelType: ModelTypeEnum.tts })?.modelId
    }
  };
};

/**
 * 按实际引用读取模型校验信息。个人目录之外的模型通过应用草稿基线确认可用性，
 * 与知识库、工具的已有资源规则一致；摘要只用于当前校验，不能写入个人候选目录。
 */
export const getWorkflowModelCheckData = async ({
  nodes,
  chatConfig,
  appId
}: {
  nodes: readonly WorkflowModelNode[];
  chatConfig?: AppChatConfigType | DeepReadonly<AppChatConfigType>;
  appId?: string;
}): Promise<WorkflowModelCheckData> => {
  const references = new Map<string, { modelId?: string; model?: string }>();
  const legacySelectorValues = new Set<string>();
  const defaultTypes = new Set<ModelTypeEnum>();
  let needsAutoRerankCheck = false;
  const add = (modelId: unknown, model: unknown, defaultType?: ModelTypeEnum) => {
    const value = getModelReferenceValue({ modelId, model });
    if (isEmptyModelValue(value)) {
      if (defaultType) defaultTypes.add(defaultType);
      return;
    }
    if (typeof value !== 'string' || isWorkflowModelExpression(value)) return;
    const reference = !isEmptyModelValue(modelId) ? { modelId: value } : { model: value };
    references.set(JSON.stringify(reference), reference);
  };
  for (const node of nodes) {
    const data = getWorkflowModelNodeData(node);
    if (!needsAutoRerankCheck && hasMultiEmbeddingAutoRerankRequirement(data)) {
      needsAutoRerankCheck = true;
    }
    for (const slot of workflowSystemModelSlots) {
      const inputs = getWorkflowNodeModelInputs({ node: data, slot });
      const canonicalInputs = inputs.modelIdInputs.filter((input) => !nodeInputIsReference(input));
      const legacyInputs = inputs.legacyInputs.filter((input) => !nodeInputIsReference(input));
      const defaultType =
        slot.defaultWhenEmpty &&
        slot.featureKey &&
        data.inputs.some(({ key, value }) => key === slot.featureKey && value)
          ? slot.type
          : undefined;
      if (canonicalInputs.length > 0) {
        const fallbackLegacyValue = legacyInputs[0]?.value ?? legacyInputs[0]?.defaultValue;
        for (const canonical of canonicalInputs) {
          add(canonical.value ?? canonical.defaultValue, fallbackLegacyValue, defaultType);
        }
      } else {
        for (const legacy of legacyInputs) {
          add(undefined, legacy.value ?? legacy.defaultValue, defaultType);
        }
      }
      if (defaultType && inputs.modelIdInputs.length === 0 && inputs.legacyInputs.length === 0) {
        defaultTypes.add(defaultType);
      }
    }
    for (const input of data.inputs) {
      if (
        !nodeInputIsReference(input) &&
        !isWorkflowSystemModelInput({ node: data, input }) &&
        getSelectedInputRenderType(input) === FlowNodeInputTypeEnum.selectLLMModel
      ) {
        const value = input.value ?? input.defaultValue;
        add(value, undefined);
        // 旧 WorkflowTool 自定义选择器允许名称默认值，兼容限定在此输入边界。
        if (typeof value === 'string') legacySelectorValues.add(value);
      }
    }

    // 仅 Agent 知识库参数内的重排、问题优化参与校验，工具业务数据与向量模型快照不属于此范围。
    if (data.flowNodeType === FlowNodeTypeEnum.agent) {
      const selectedTools = data.inputs.find(
        (input) => input.key === NodeInputKeyEnum.selectedTools
      );
      if (selectedTools && !nodeInputIsReference(selectedTools)) {
        for (const { value } of collectAgentSelectedToolModelEntries({
          selectedTools: selectedTools.value
        })) {
          add(value, undefined);
          if (typeof value === 'string') legacySelectorValues.add(value);
        }
      }
      const datasetParams = data.inputs.find(
        (input) => input.key === NodeInputKeyEnum.datasetParams
      )?.value;
      const isActiveAutoTagFilter = isActiveAutoDatasetTagFilterValue(
        datasetParams?.[NodeInputKeyEnum.collectionFilterMatch]
      );
      for (const { legacyKey, modelIdKey, type, featureKey } of workflowDatasetParamModelSlots) {
        add(
          datasetParams?.[modelIdKey],
          legacyKey ? datasetParams?.[legacyKey] : undefined,
          modelIdKey === NodeInputKeyEnum.collectionFilterModelId
            ? isActiveAutoTagFilter
              ? type
              : undefined
            : featureKey && datasetParams?.[featureKey]
              ? type
              : undefined
        );
      }
    }
  }
  add(
    chatConfig?.questionGuide?.modelId,
    chatConfig?.questionGuide?.model,
    chatConfig?.questionGuide?.open === true ? ModelTypeEnum.llm : undefined
  );
  add(
    chatConfig?.ttsConfig?.modelId,
    chatConfig?.ttsConfig?.model,
    chatConfig?.ttsConfig?.type === 'model' ? ModelTypeEnum.tts : undefined
  );

  const identity = getModelReadIdentity()?.key;
  const refs = [...references.values()];
  const [details, defaultDetails, autoRerankStatus] = await Promise.all([
    Promise.all(
      refs.map(async (reference) => {
        const detail = await getModelDetail(reference);
        if (detail || !reference.modelId || !legacySelectorValues.has(reference.modelId))
          return detail;
        return getModelDetail({ model: reference.modelId });
      })
    ),
    Promise.all([...defaultTypes].map((modelType) => getModelDefault({ modelType }))),
    needsAutoRerankCheck ? getAutoRerankStatus().catch(() => undefined) : Promise.resolve(undefined)
  ]);
  const data: WorkflowModelCheckData = {
    // 默认模型只在需要展示下架告警时进入引用状态，普通默认 ID 继续单独保存。
    references: [
      ...details,
      ...defaultDetails.filter((model) => model?.isUpcomingDeprecation)
    ].flatMap((model) =>
      model
        ? [
            {
              modelId: model.modelId,
              type: model.type,
              ...(model.isUpcomingDeprecation && { isUpcomingDeprecation: true }),
              ...(isSystemModel(model) ? { legacyModel: model.model } : {})
            }
          ]
        : []
    ),
    defaultModelIds: Object.fromEntries(
      defaultDetails.flatMap((model) => (model ? [[model.type, model.modelId]] : []))
    ),
    ...(autoRerankStatus ? { autoRerankStatus } : {})
  };
  if (!appId) return data;

  // 只补查个人目录未命中的稳定 ID；服务端确认应用权限、基线与状态，校验器继续按真实类型检查。
  const missingIds = refs.flatMap((ref, index) =>
    !details[index] && ref.modelId ? [ref.modelId] : []
  );
  for (let offset = 0; offset < missingIds.length; offset += 100) {
    const { models: summaries } = await getUserModelSummaries({
      appId,
      modelIds: missingIds.slice(offset, offset + 100)
    });
    if (getModelReadIdentity()?.key !== identity) {
      throw new Error('Model viewer identity changed during loading');
    }
    for (const summary of summaries) {
      if (summary.status === 'active' && summary.type) {
        data.references.push({
          modelId: summary.modelId,
          type: summary.type,
          ...(summary.isUpcomingDeprecation && { isUpcomingDeprecation: true })
        });
      }
    }
  }
  return data;
};
