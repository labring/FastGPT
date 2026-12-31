import { normalizeEntityId } from '../../string/entityId';
import { ModelTypeEnum } from '../../../core/ai/constants';
import { getModelReferenceValue, isEmptyModelValue } from '../../../core/ai/model/reference';
import { isSystemModel } from '../../../core/ai/model/utils';
import type { AppChatConfigType } from '../../../core/app/type';
import { WorkflowIOValueTypeEnum } from '../../../core/workflow/constants';
import {
  workflowDatasetParamModelSlots,
  workflowSystemModelSlots
} from '../../../core/workflow/model/constants';
import type {
  WorkflowModelFeature,
  WorkflowModelValidationIssue
} from '../../../core/workflow/model/type';
import { FlowNodeInputTypeEnum } from '../../../core/workflow/node/constant';
import type { FlowNodeInputItemType } from '../../../core/workflow/type/io';
import type { StoreNodeItemType } from '../../../core/workflow/type/node';
import { nodeInputIsReference } from '../reference';
import {
  getAgentDatasetParams,
  getWorkflowMainModelReference,
  getWorkflowNodeModelInputs,
  isAppDerivedCollectionFilterModelInput,
  isWorkflowModelExpression,
  isWorkflowModelSlotEnabled,
  isWorkflowSystemModelInput,
  type WorkflowModelCatalogItem
} from './parse';

const featureNames: Record<WorkflowModelFeature, string> = {
  query_extension: 'Query extension',
  question_guide: 'Question guide',
  rerank: 'Rerank',
  tts: 'TTS',
  node_model: 'Model',
  collection_filter: 'Tag filter'
};

const isDynamicModelValue = (value: unknown) =>
  Array.isArray(value) || isWorkflowModelExpression(value);

const getSystemFallbackModelId = ({
  models,
  defaultModelIds,
  type
}: {
  models: readonly WorkflowModelCatalogItem[];
  defaultModelIds: Partial<Record<ModelTypeEnum, string>>;
  type: ModelTypeEnum;
}) => {
  const defaultModelId = defaultModelIds[type];
  const normalizedDefaultModelId =
    defaultModelId !== undefined ? normalizeEntityId(defaultModelId) : undefined;
  const defaultModel = models.find(
    (item) =>
      isSystemModel(item) &&
      normalizeEntityId(item.modelId) === normalizedDefaultModelId &&
      item.type === type
  );
  if (defaultModel) return defaultModel.modelId;
  if (type in defaultModelIds && defaultModelId === undefined) return '';
  return models.find((item) => isSystemModel(item) && item.type === type)?.modelId ?? '';
};

const formatValidationErrorMessage = (issues: readonly WorkflowModelValidationIssue[]) =>
  issues
    .map(
      (issue) =>
        `${featureNames[issue.feature]} model ${issue.code === 'model_required' ? 'is not configured' : 'is unavailable'}`
    )
    .join('; ');

/**
 * 在 Workflow 写入与调试边界统一格式化模型引用。
 *
 * 动态引用只迁移到 canonical key，不做静态校验。静态引用优先按 modelId、其次按 legacy model
 * 精确解析；无法解析时：
 * - import：清空为 undefined；
 * - fallback：回退到有效系统默认同类型模型，再回退到首个 active 同类型模型；
 * - preserve / validate：共享同一套归一化与开启态空值默认回填逻辑（功能未开启时仅归一化 key 并保留原值），
 *   唯一区别是 validate 会在存在未配置或不可用模型时抛出校验错误阻断发布。
 */
export const formatModels = ({
  nodes,
  chatConfig,
  models = [],
  defaultModelIds = {},
  modelReferencePolicy
}: {
  nodes: StoreNodeItemType[] | undefined;
  chatConfig?: AppChatConfigType;
  models?: WorkflowModelCatalogItem[];
  defaultModelIds?: Partial<Record<ModelTypeEnum, string>>;
  modelReferencePolicy: 'preserve' | 'fallback' | 'validate' | 'import';
}) => {
  const validationIssues: WorkflowModelValidationIssue[] = [];
  const canMaterializeDefault =
    modelReferencePolicy === 'preserve' || modelReferencePolicy === 'validate';

  /** 发布校验只保留功能级信息，服务端错误作为客户端的兜底提示。 */
  const addValidationIssue = (issue: WorkflowModelValidationIssue) => {
    const duplicated = validationIssues.some(
      (item) =>
        item.code === issue.code &&
        item.feature === issue.feature &&
        item.modelRef === issue.modelRef
    );
    if (!duplicated) validationIssues.push(issue);
  };

  const throwModelValidationErrors = () => {
    if (modelReferencePolicy === 'validate' && validationIssues.length > 0) {
      throw new Error(formatValidationErrorMessage(validationIssues));
    }
  };

  const resolveModelId = ({
    modelId,
    model,
    type,
    featureEnabled,
    defaultWhenEmpty = false,
    feature
  }: {
    modelId?: unknown;
    model?: unknown;
    type: ModelTypeEnum;
    featureEnabled: boolean;
    defaultWhenEmpty?: boolean;
    feature: WorkflowModelFeature;
  }) => {
    const normalizedModelId = !isEmptyModelValue(modelId)
      ? normalizeEntityId(String(modelId))
      : undefined;
    const matchedModelById = normalizedModelId
      ? models.find(
          (item) => normalizeEntityId(item.modelId) === normalizedModelId && item.type === type
        )
      : undefined;
    // 旧 model 标识与跨环境导入只允许匹配系统模型，避免误命中团队私有模型。
    const matchedModelByName =
      typeof model === 'string'
        ? models.find((item) => isSystemModel(item) && item.model === model && item.type === type)
        : undefined;
    const matchedModel =
      matchedModelById ??
      (isEmptyModelValue(modelId) || modelReferencePolicy === 'import'
        ? matchedModelByName
        : undefined);
    if (matchedModel) return matchedModel.modelId;

    if (modelReferencePolicy === 'import') return undefined;
    if (modelReferencePolicy === 'fallback') {
      return getSystemFallbackModelId({ models, defaultModelIds, type });
    }

    const value = getModelReferenceValue({ modelId, model }) ?? modelId ?? model;
    if (!featureEnabled) return value;

    if (defaultWhenEmpty && isEmptyModelValue(value)) {
      const fallbackModelId = getSystemFallbackModelId({ models, defaultModelIds, type });
      if (fallbackModelId) return fallbackModelId;
    }

    addValidationIssue({
      code: isEmptyModelValue(value) ? 'model_required' : 'model_unavailable',
      feature,
      ...(isEmptyModelValue(value) ? {} : { modelRef: String(value) })
    });
    return value ?? '';
  };

  const formatConfigModelReference = ({
    config,
    legacyKey = 'model',
    modelIdKey = 'modelId',
    type,
    featureEnabled,
    feature,
    defaultWhenEmpty = true
  }: {
    config?: Record<string, unknown>;
    legacyKey?: string | null;
    modelIdKey?: string;
    type: ModelTypeEnum;
    featureEnabled: boolean;
    feature: WorkflowModelFeature;
    /** 空值是否回填默认模型，与 checkWorkflowModels 的同名参数保持同一口径。 */
    defaultWhenEmpty?: boolean;
  }) => {
    if (!config) return;
    const resolvedLegacyKey = legacyKey === null ? undefined : (legacyKey ?? 'model');
    const modelId = config[modelIdKey];
    const model = resolvedLegacyKey ? config[resolvedLegacyKey] : undefined;
    if (modelId === undefined && model === undefined && (!canMaterializeDefault || !featureEnabled))
      return;
    if (isDynamicModelValue(modelId)) {
      if (resolvedLegacyKey) delete config[resolvedLegacyKey];
      return;
    }
    if (modelId === undefined && isDynamicModelValue(model)) {
      config[modelIdKey] = model;
      if (resolvedLegacyKey) delete config[resolvedLegacyKey];
      return;
    }

    config[modelIdKey] = resolveModelId({
      modelId,
      model,
      type,
      featureEnabled,
      defaultWhenEmpty,
      feature
    });
    if (resolvedLegacyKey) delete config[resolvedLegacyKey];
  };

  formatConfigModelReference({
    config: chatConfig?.questionGuide,
    type: ModelTypeEnum.llm,
    featureEnabled: chatConfig?.questionGuide?.open === true,
    feature: 'question_guide',
    defaultWhenEmpty: true
  });
  formatConfigModelReference({
    config: chatConfig?.ttsConfig,
    type: ModelTypeEnum.tts,
    featureEnabled: chatConfig?.ttsConfig?.type === 'model',
    feature: 'tts',
    defaultWhenEmpty: true
  });

  if (!nodes) {
    throwModelValidationErrors();
    return nodes;
  }

  // 表单应用的标签过滤模型复用主模型：主模型引用在此统一解析，各节点不再各自兜底。
  const mainModelReference = getWorkflowMainModelReference({ nodes });

  nodes.forEach((node) => {
    for (const slot of workflowSystemModelSlots) {
      const { legacyKey, modelIdKey, type, feature, defaultWhenEmpty } = slot;
      const { modelIdInputs, legacyInputs } = getWorkflowNodeModelInputs({ node, slot });
      const featureEnabled = isWorkflowModelSlotEnabled({ node, slot });

      const candidateSynthesizedInput: FlowNodeInputItemType | undefined =
        modelIdInputs.length === 0 &&
        legacyInputs.length === 0 &&
        canMaterializeDefault &&
        featureEnabled &&
        defaultWhenEmpty
          ? {
              key: modelIdKey,
              label: '',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              valueType: WorkflowIOValueTypeEnum.string
            }
          : undefined;
      const synthesizedInput =
        candidateSynthesizedInput &&
        isWorkflowSystemModelInput({ node, input: candidateSynthesizedInput })
          ? candidateSynthesizedInput
          : undefined;
      const targetInputs =
        modelIdInputs.length > 0
          ? modelIdInputs
          : legacyInputs.length > 0
            ? legacyInputs
            : synthesizedInput
              ? [synthesizedInput]
              : [];
      if (targetInputs.length === 0) continue;

      const fallbackLegacyModel = legacyInputs[0]?.value;
      for (const targetInput of targetInputs) {
        if (!nodeInputIsReference(targetInput) && !isDynamicModelValue(targetInput.value)) {
          const modelId = targetInput.key === modelIdKey ? targetInput.value : undefined;
          const model =
            legacyKey && targetInput.key === legacyKey ? targetInput.value : fallbackLegacyModel;
          // 派生输入缺省时继承主模型引用（含旧名），不再要求选择没有入口的标签模型。
          const inheritsMainModel =
            isAppDerivedCollectionFilterModelInput(targetInput) && isEmptyModelValue(modelId);
          targetInput.value = resolveModelId({
            modelId: inheritsMainModel ? mainModelReference.modelId : modelId,
            model: inheritsMainModel ? (model ?? mainModelReference.model) : model,
            type,
            featureEnabled,
            defaultWhenEmpty,
            feature
          });
        }
        targetInput.key = modelIdKey;
      }
      if (synthesizedInput) {
        node.inputs.push(synthesizedInput);
      } else if (legacyKey) {
        node.inputs = node.inputs.filter(
          (input) => !(input.key === legacyKey && isWorkflowSystemModelInput({ node, input }))
        );
      }
    }

    const datasetParams = getAgentDatasetParams(node);
    if (!datasetParams) return;

    const hasSelectedAgentDataset =
      Array.isArray(datasetParams.datasets) && datasetParams.datasets.length > 0;
    for (const slot of workflowDatasetParamModelSlots) {
      formatConfigModelReference({
        config: datasetParams,
        legacyKey: slot.legacyKey ?? null,
        modelIdKey: slot.modelIdKey,
        type: slot.type,
        featureEnabled: hasSelectedAgentDataset && datasetParams[slot.featureKey] === true,
        feature: slot.feature,
        defaultWhenEmpty: slot.defaultWhenEmpty
      });
    }
  });

  throwModelValidationErrors();

  return nodes;
};
