import { NodeInputKeyEnum } from '../constants';
import { ModelTypeEnum } from '../../ai/constants';
import { i18nT } from '../../../common/i18n/utils';

/**
 * 标签过滤模型槽位：自动标签过滤模型仅在标签过滤切换到自动模式时启用；
 * 表单应用把主模型引用写入本槽位（稳定 ID 与旧名各占一个通道），
 * 工作流检索节点上仍由用户独立选择。
 */
const collectionFilterModelSlot = {
  legacyKey: NodeInputKeyEnum.collectionFilterModel,
  modelIdKey: NodeInputKeyEnum.collectionFilterModelId,
  label: i18nT('workflow:collection_filter_model'),
  type: ModelTypeEnum.llm,
  feature: 'collection_filter',
  featureKey: NodeInputKeyEnum.collectionFilterMatch,
  defaultWhenEmpty: false
} as const;

export const workflowSystemModelSlots = [
  {
    legacyKey: NodeInputKeyEnum.aiModel,
    modelIdKey: NodeInputKeyEnum.aiModelId,
    label: i18nT('common:core.ai.Model'),
    type: ModelTypeEnum.llm,
    feature: 'node_model',
    featureKey: undefined,
    defaultWhenEmpty: false
  },
  {
    legacyKey: NodeInputKeyEnum.datasetSearchRerankModel,
    modelIdKey: NodeInputKeyEnum.datasetSearchRerankModelId,
    label: i18nT('common:core.dataset.search.ReRank'),
    type: ModelTypeEnum.rerank,
    feature: 'rerank',
    featureKey: NodeInputKeyEnum.datasetSearchUsingReRank,
    defaultWhenEmpty: true
  },
  {
    legacyKey: NodeInputKeyEnum.datasetSearchExtensionModel,
    modelIdKey: NodeInputKeyEnum.datasetSearchExtensionModelId,
    label: i18nT('common:core.module.template.Query extension'),
    type: ModelTypeEnum.llm,
    feature: 'query_extension',
    featureKey: NodeInputKeyEnum.datasetSearchUsingExtensionQuery,
    defaultWhenEmpty: true
  },
  collectionFilterModelSlot
] as const;

/**
 * 标签过滤模型槽位的输入键：稳定 ID 与旧名两个通道。
 * 画布按同一份判定决定是否展示标签模型输入框，避免旧名键被漏判。
 */
export const collectionFilterModelInputKeys: readonly string[] = [
  collectionFilterModelSlot.modelIdKey,
  collectionFilterModelSlot.legacyKey
];

/**
 * Agent 知识库参数内的模型槽位。
 * Agent 运行时始终复用主模型抽取标签条件，不维护运行时不消费的并行模型槽位；
 * 自动标签过滤模型只属于工作流检索节点，仍由 workflowSystemModelSlots 提供。
 */
export const workflowDatasetParamModelSlots = [
  workflowSystemModelSlots[1],
  workflowSystemModelSlots[2]
] as const;

export const workflowModelKeyMappings = workflowSystemModelSlots.map(
  ({ legacyKey, modelIdKey }) => [legacyKey, modelIdKey] as const
);
