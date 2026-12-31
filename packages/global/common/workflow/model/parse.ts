import { isValidEntityId, normalizeEntityId } from '../../string/entityId';
import { isPlainRecord } from '../../system/utils';
import type { ModelTypeEnum } from '../../../core/ai/constants';
import { isEmptyModelValue } from '../../../core/ai/model/reference';
import { NodeInputKeyEnum } from '../../../core/workflow/constants';
import type { workflowSystemModelSlots } from '../../../core/workflow/model/constants';
import type { WorkflowModelReferenceStatus } from '../../../core/workflow/model/type';
import { FlowNodeInputTypeEnum, FlowNodeTypeEnum } from '../../../core/workflow/node/constant';
import type { FlowNodeInputItemType } from '../../../core/workflow/type/io';
import type { StoreNodeItemType } from '../../../core/workflow/type/node';
import { nodeInputIsReference } from '../reference';
import { isActiveAutoDatasetTagFilterValue } from '../../../core/dataset/search/tagFilter/normalizer';

/** 工作流模型格式化与导出共用的最小模型目录项契约。 */
export type WorkflowModelCatalogItem = {
  modelId: string;
  model: string;
  type: ModelTypeEnum;
  scope?: string;
  isSystem?: boolean;
  tmbId?: unknown;
};

const systemLLMNodeTypes = new Set<FlowNodeTypeEnum>([
  FlowNodeTypeEnum.chatNode,
  FlowNodeTypeEnum.classifyQuestion,
  FlowNodeTypeEnum.contentExtract,
  FlowNodeTypeEnum.queryExtension,
  FlowNodeTypeEnum.agent,
  FlowNodeTypeEnum.toolCall
]);

const externalModelInputNodeTypes = new Set<FlowNodeTypeEnum>([
  FlowNodeTypeEnum.tool,
  FlowNodeTypeEnum.toolSet,
  FlowNodeTypeEnum.pluginModule,
  FlowNodeTypeEnum.appModule,
  FlowNodeTypeEnum.runApp,
  FlowNodeTypeEnum.pluginInput,
  FlowNodeTypeEnum.formInput,
  FlowNodeTypeEnum.workflowStart
]);

/** 识别整体由工作流变量提供的模型表达式；实际模型 ID 由执行点解析并鉴权。 */
export const isWorkflowModelExpression = (value: unknown) =>
  typeof value === 'string' && /^\{\{.*\}\}$/.test(value);

/** 识别 BSON ObjectId 类对象并返回小写 24 位十六进制 ID，无数据库驱动依赖。 */
const readBsonObjectId = (value: unknown): string | undefined => {
  if (!isPlainRecord(value)) return undefined;
  const bsonType = '_bsontype' in value ? value._bsontype : undefined;
  if (bsonType !== 'ObjectId' && bsonType !== 'ObjectID') return undefined;
  if ('toHexString' in value && typeof value.toHexString === 'function') {
    const hex: unknown = value.toHexString();
    if (typeof hex === 'string' && isValidEntityId(hex)) return normalizeEntityId(hex);
  }
  const str = String(value);
  return isValidEntityId(str) ? normalizeEntityId(str) : undefined;
};

const readPrimitiveStaticModelId = (value: unknown): string | undefined => {
  const objectId = readBsonObjectId(value);
  if (objectId) return objectId;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
};

/**
 * 统一解析工作流与工具配置中的静态模型标识，供资源提取、工具候选预筛与批量替换共用。
 * 支持字符串、有限数字、BSON ObjectId 以及 `{ modelId }` / `{ id }` 历史对象；排除动态表达式 `{{...}}`。
 */
export const extractStaticModelId = (value: unknown): string | undefined => {
  const raw =
    readPrimitiveStaticModelId(value) ??
    (isPlainRecord(value)
      ? (readPrimitiveStaticModelId(value.modelId) ?? readPrimitiveStaticModelId(value.id))
      : undefined);
  if (!raw || isWorkflowModelExpression(raw)) return undefined;
  return raw;
};

/** 稳定 ID 精确匹配。只有旧工具选择器允许把保存的模型名称作为 ID 回退。 */
export const findWorkflowModelReference = ({
  references,
  type,
  modelId,
  model,
  allowLegacyModelFallback = false
}: {
  references: readonly WorkflowModelReferenceStatus[];
  type: ModelTypeEnum;
  modelId?: unknown;
  model?: unknown;
  allowLegacyModelFallback?: boolean;
}) => {
  if (!isEmptyModelValue(modelId)) {
    const normalizedModelId = normalizeEntityId(String(modelId));
    const match = references.find(
      (item) => item.type === type && normalizeEntityId(item.modelId) === normalizedModelId
    );
    if (match || !allowLegacyModelFallback) return match;
    model = modelId;
  }
  if (typeof model !== 'string') return undefined;
  return references.find((item) => item.type === type && item.legacyModel === model);
};

/**
 * 判断模型字段是否属于 FastGPT 系统模型引用。
 * 外部工具可以自由声明 model/rerankModel 等同名参数，即使使用 selectLLMModel 控件也不能改写其参数 key。
 */
export const isWorkflowSystemModelInput = ({
  node,
  input
}: {
  node: Pick<StoreNodeItemType, 'flowNodeType'>;
  input: FlowNodeInputItemType;
}) => {
  if (externalModelInputNodeTypes.has(node.flowNodeType)) return false;

  if (input.key === NodeInputKeyEnum.aiModel || input.key === NodeInputKeyEnum.aiModelId) {
    const renderTypeList = input.renderTypeList ?? [];
    return (
      renderTypeList.includes(FlowNodeInputTypeEnum.selectLLMModel) ||
      renderTypeList.includes(FlowNodeInputTypeEnum.settingLLMModel) ||
      systemLLMNodeTypes.has(node.flowNodeType)
    );
  }

  if (
    input.key === NodeInputKeyEnum.datasetSearchRerankModel ||
    input.key === NodeInputKeyEnum.datasetSearchRerankModelId ||
    input.key === NodeInputKeyEnum.datasetSearchExtensionModel ||
    input.key === NodeInputKeyEnum.datasetSearchExtensionModelId
  ) {
    return (
      node.flowNodeType === FlowNodeTypeEnum.datasetSearchNode ||
      node.flowNodeType === FlowNodeTypeEnum.agent
    );
  }

  if (
    input.key === NodeInputKeyEnum.collectionFilterModelId ||
    input.key === NodeInputKeyEnum.collectionFilterModel
  ) {
    return node.flowNodeType === FlowNodeTypeEnum.datasetSearchNode;
  }

  return false;
};

/** 识别系统模型槽位中的全部 canonical / legacy 输入，避免各入口自行选择重复 key。 */
export const getWorkflowNodeModelInputs = ({
  node,
  slot
}: {
  node: Pick<StoreNodeItemType, 'flowNodeType' | 'inputs'>;
  slot: (typeof workflowSystemModelSlots)[number];
}) => {
  const modelIdInputs = node.inputs.filter(
    (input) => input.key === slot.modelIdKey && isWorkflowSystemModelInput({ node, input })
  );
  const legacyInputs = slot.legacyKey
    ? node.inputs.filter(
        (input) => input.key === slot.legacyKey && isWorkflowSystemModelInput({ node, input })
      )
    : [];
  return { modelIdInputs, legacyInputs };
};

/** 静态资源声明只收录明确开启的功能；动态开关在执行点按运行成员权限处理。 */
export const isWorkflowModelSlotEnabled = ({
  node,
  slot
}: {
  node: Pick<StoreNodeItemType, 'inputs'> & { flowNodeType?: FlowNodeTypeEnum };
  slot: (typeof workflowSystemModelSlots)[number];
}) => {
  if (!slot.featureKey) return true;
  if (
    slot.modelIdKey === NodeInputKeyEnum.collectionFilterModelId &&
    node.flowNodeType &&
    node.flowNodeType !== FlowNodeTypeEnum.datasetSearchNode
  ) {
    return false;
  }
  const dataset = node.inputs.find((input) => input.key === NodeInputKeyEnum.datasetSelectList);
  const hasDataset =
    !dataset ||
    nodeInputIsReference(dataset) ||
    (Array.isArray(dataset.value) && dataset.value.length > 0);
  if (!hasDataset) return false;
  if (slot.modelIdKey === NodeInputKeyEnum.collectionFilterModelId) {
    const filterInput = node.inputs.find(
      (input) => input.key === NodeInputKeyEnum.collectionFilterMatch
    );
    return (
      !!filterInput &&
      !nodeInputIsReference(filterInput) &&
      isActiveAutoDatasetTagFilterValue(filterInput.value)
    );
  }
  return node.inputs.some(
    (input) => input.key === slot.featureKey && !nodeInputIsReference(input) && input.value === true
  );
};

/** 读取 Agent 节点上的知识库检索配置对象，非 Agent 或非对象值返回 undefined。 */
export const getAgentDatasetParams = (
  node: Pick<StoreNodeItemType, 'flowNodeType' | 'inputs'>
): Record<string, unknown> | undefined => {
  if (node.flowNodeType !== FlowNodeTypeEnum.agent) return undefined;
  const input = node.inputs.find((item) => item.key === NodeInputKeyEnum.datasetParams);
  return isPlainRecord(input?.value) ? input.value : undefined;
};

/**
 * 读取工作流主模型引用（chat 节点的 aiModelId / aiModel）。
 * 表单应用的标签过滤模型复用主模型：主模型只有旧名时按同一引用解析，
 * 不要求用户选择没有入口的隐藏模型。
 * 开启沙箱后主模型改由 toolCall 节点承载，两种图都要能取到同一份引用。
 */
export const getWorkflowMainModelReference = ({
  nodes
}: {
  nodes: ReadonlyArray<Pick<StoreNodeItemType, 'flowNodeType' | 'inputs'>> | undefined;
}): { modelId?: string; model?: string } => {
  const mainModelNode =
    nodes?.find((node) => node.flowNodeType === FlowNodeTypeEnum.chatNode) ??
    nodes?.find((node) => node.flowNodeType === FlowNodeTypeEnum.toolCall);
  if (!mainModelNode) return {};
  const modelId = mainModelNode.inputs.find(
    (input) => input.key === NodeInputKeyEnum.aiModelId
  )?.value;
  const model = mainModelNode.inputs.find((input) => input.key === NodeInputKeyEnum.aiModel)?.value;
  return {
    ...(typeof modelId === 'string' && modelId ? { modelId } : {}),
    ...(typeof model === 'string' && model ? { model } : {})
  };
};

/**
 * 标签过滤模型输入是否由应用配置派生。
 * 派生输入没有用户可选入口（不是模型选择器），缺省时复用应用主模型；
 * 工作流检索节点上用户可选择的模型槽位不受此规则影响。
 */
export const isAppDerivedCollectionFilterModelInput = (input: FlowNodeInputItemType) =>
  input.key === NodeInputKeyEnum.collectionFilterModelId &&
  !input.renderTypeList.includes(FlowNodeInputTypeEnum.selectLLMModel);
