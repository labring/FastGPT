import { isValidEntityId, normalizeEntityId } from '../string/entityId';
import { ModelTypeEnum } from '../../core/ai/constants';
import { getModelReferenceValue, isEmptyModelValue } from '../../core/ai/model/reference';
import { isSystemModel } from '../../core/ai/model/utils';
import { AgentToolInputModeEnum } from '../../core/app/tool/constants';
import type { AppChatConfigType } from '../../core/app/type';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '../../core/workflow/constants';
import { FlowNodeInputTypeEnum, FlowNodeTypeEnum } from '../../core/workflow/node/constant';
import type { FlowNodeInputItemType } from '../../core/workflow/type/io';
import type { StoreNodeItemType } from '../../core/workflow/type/node';
import {
  workflowSystemModelSlots,
  workflowDatasetParamModelSlots
} from '../../core/workflow/model/constants';
import { legacySystemConfigNodeType } from '../../core/workflow/migration/legacy/systemConfig';
import { normalizeAgentToolInputs } from '../../core/workflow/migration/agentToolInput';
import type {
  WorkflowModelFeature,
  WorkflowModelReferenceStatus,
  WorkflowModelValidationIssue
} from '../../core/workflow/model/type';
import { getSelectedInputRenderType, nodeInputIsReference } from './reference';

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
export const readBsonObjectId = (value: unknown): string | undefined => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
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
    (value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (readPrimitiveStaticModelId('modelId' in value ? value.modelId : undefined) ??
        readPrimitiveStaticModelId('id' in value ? value.id : undefined))
      : undefined);
  if (!raw || isWorkflowModelExpression(raw)) return undefined;
  return raw;
};

/** 稳定 ID 精确匹配。只有旧工具选择器允许把保存的模型名称作为 ID 回退。 */
export const workflowModelReferenceIsAvailable = ({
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
  const hasModelId = !isEmptyModelValue(modelId);
  return references.some(
    (item) =>
      item.type === type &&
      (hasModelId
        ? item.modelId === String(modelId) ||
          (allowLegacyModelFallback && item.legacyModel === modelId)
        : item.legacyModel === model)
  );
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
  const legacyInputs = node.inputs.filter(
    (input) => input.key === slot.legacyKey && isWorkflowSystemModelInput({ node, input })
  );
  return { modelIdInputs, legacyInputs };
};

export type AgentSelectedToolModelEntry = {
  tool: Record<string, unknown>;
  toolIndex: number;
  inputKey: string;
  input?: FlowNodeInputItemType;
  value: unknown;
  required: boolean;
  valueSource: 'input' | 'config';
};

export type SelectedToolModelKeysResolver = (tool: Record<string, unknown>) => readonly string[];

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * 枚举 Agent 节点 `selectedTools` 中由手工配置的 `selectLLMModel` 模型引用。
 *
 * - 当调用方传入 `getSelectedToolModelKeys`（服务端批量写入场景）：
 *   严格以服务端工具定义返回的模型键集合为准，绝不信任历史存储里可能过时的 `tool.inputs[*].renderTypeList`，
 *   防止普通文本参数被误改写；确定合法模型键后兼容读取 `tool.config` 与旧版展开 `tool.inputs`。
 * - 当调用方未传入 `getSelectedToolModelKeys`（编辑器实时诊断场景）：
 *   读取已展开 `tool.inputs` 中的 `renderTypeList` 识别 `selectLLMModel`，跳过 `agentGenerated` 与变量引用。
 */
export const collectAgentSelectedToolModelEntries = ({
  selectedTools,
  getSelectedToolModelKeys
}: {
  selectedTools: unknown;
  getSelectedToolModelKeys?: SelectedToolModelKeysResolver;
}): AgentSelectedToolModelEntry[] => {
  if (!Array.isArray(selectedTools)) return [];

  const entries: AgentSelectedToolModelEntry[] = [];

  for (const [toolIndex, rawTool] of selectedTools.entries()) {
    if (!isPlainRecord(rawTool)) continue;

    const config = isPlainRecord(rawTool.config) ? rawTool.config : undefined;
    const savedModeMap = new Map<string, string>();
    const inputByKey = new Map<string, FlowNodeInputItemType>();

    if (Array.isArray(rawTool.inputs)) {
      for (const rawInput of rawTool.inputs) {
        if (!isPlainRecord(rawInput) || typeof rawInput.key !== 'string') continue;

        if (!savedModeMap.has(rawInput.key) && typeof rawInput.mode === 'string') {
          savedModeMap.set(rawInput.key, rawInput.mode);
        }

        if (!inputByKey.has(rawInput.key)) {
          inputByKey.set(rawInput.key, rawInput as FlowNodeInputItemType);
        }
      }
    }

    if (getSelectedToolModelKeys) {
      // 复用工作流历史归一化规则，确保 config[key] 为 null/undefined 时与运行时一致回退到旧输入值。
      const normalized = normalizeAgentToolInputs({
        rawInputs: rawTool.inputs,
        rawConfig: rawTool.config
      });
      const normalizedModeMap = new Map(normalized.inputs.map((item) => [item.key, item.mode]));
      const handledKeys = new Set<string>();
      for (const key of getSelectedToolModelKeys(rawTool)) {
        if (!key || handledKeys.has(key)) continue;
        if (
          savedModeMap.get(key) === AgentToolInputModeEnum.agentGenerated ||
          normalizedModeMap.get(key) === AgentToolInputModeEnum.agentGenerated
        ) {
          continue;
        }

        const toolInput = inputByKey.get(key);
        if (toolInput && nodeInputIsReference(toolInput)) continue;

        handledKeys.add(key);
        const hasOwnConfigValue = Boolean(
          config && Object.hasOwn(config, key) && config[key] !== undefined && config[key] !== null
        );
        if (hasOwnConfigValue) {
          entries.push({
            tool: rawTool,
            toolIndex,
            inputKey: key,
            ...(toolInput ? { input: toolInput } : {}),
            value: config![key],
            required: Boolean(toolInput?.required),
            valueSource: 'config'
          });
          continue;
        }

        if (
          Object.hasOwn(normalized.config, key) &&
          normalized.config[key] !== undefined &&
          normalized.config[key] !== null
        ) {
          entries.push({
            tool: rawTool,
            toolIndex,
            inputKey: key,
            ...(toolInput ? { input: toolInput } : {}),
            value: normalized.config[key],
            required: Boolean(toolInput?.required),
            valueSource: toolInput ? 'input' : 'config'
          });
          continue;
        }

        if (config && Object.hasOwn(config, key)) {
          entries.push({
            tool: rawTool,
            toolIndex,
            inputKey: key,
            ...(toolInput ? { input: toolInput } : {}),
            value: config[key],
            required: Boolean(toolInput?.required),
            valueSource: 'config'
          });
        }
      }
      continue;
    }

    for (const toolInput of inputByKey.values()) {
      if (
        !Array.isArray(toolInput.renderTypeList) ||
        savedModeMap.get(toolInput.key) === AgentToolInputModeEnum.agentGenerated ||
        nodeInputIsReference(toolInput) ||
        getSelectedInputRenderType(toolInput) !== FlowNodeInputTypeEnum.selectLLMModel
      ) {
        continue;
      }

      const configValue =
        config && Object.hasOwn(config, toolInput.key) ? config[toolInput.key] : undefined;
      const value = toolInput.value ?? configValue ?? toolInput.defaultValue;

      entries.push({
        tool: rawTool,
        toolIndex,
        inputKey: toolInput.key,
        input: toolInput,
        value,
        required: Boolean(toolInput.required),
        valueSource: 'input'
      });
    }
  }

  return entries;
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
  onReference: (params: {
    source:
      | 'systemInput'
      | 'customSelector'
      | 'legacyConfig'
      | 'datasetConfig'
      | 'chatConfig'
      | 'agentToolConfig';
    reference: { modelId?: unknown; model?: unknown };
    type: ModelTypeEnum;
    input?: FlowNodeInputItemType;
    referenceInput?: FlowNodeInputItemType;
    node?: StoreNodeItemType;
    config?: Record<string, unknown>;
    slot?: (typeof workflowSystemModelSlots)[number];
    legacyInputs?: FlowNodeInputItemType[];
    agentTool?: AgentSelectedToolModelEntry;
    isReferenceInput: (input: FlowNodeInputItemType) => boolean;
  }) => boolean | void;
}) => {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  const walkChatConfig = () => {
    if (isObject(chatConfig) && isObject(chatConfig.questionGuide)) {
      if (
        onReference({
          source: 'chatConfig',
          reference: chatConfig.questionGuide,
          type: ModelTypeEnum.llm,
          config: chatConfig.questionGuide,
          isReferenceInput: () => false
        })
      ) {
        return true;
      }
    }
    if (
      isObject(chatConfig) &&
      isObject(chatConfig.ttsConfig) &&
      chatConfig.ttsConfig.type === 'model'
    ) {
      return onReference({
        source: 'chatConfig',
        reference: chatConfig.ttsConfig,
        type: ModelTypeEnum.tts,
        config: chatConfig.ttsConfig,
        isReferenceInput: () => false
      });
    }
  };
  // 节点优先于 App 级配置，保持模型替换原有的同一引用去重顺序。
  if (!Array.isArray(nodes)) {
    walkChatConfig();
    return;
  }

  const referenceNodeById = new Map(referenceNodes?.map((node) => [node.nodeId, node]));

  for (const [nodeIndex, rawNode] of nodes.entries()) {
    if (
      !isObject(rawNode) ||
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
    // 基于原始输入全量位置建立同名映射（与迁移侧保留畸形输入位置保持一致），再过滤不可改写条目。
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
    for (const [inputIndex, rawInput] of rawNode.inputs.entries()) {
      const rawKey =
        isObject(rawInput) && typeof rawInput.key === 'string'
          ? rawInput.key
          : `inputs_${inputIndex}`;
      const count = seenCountByKey.get(rawKey) ?? 0;
      seenCountByKey.set(rawKey, count + 1);
      if (
        !isObject(rawInput) ||
        typeof rawInput.key !== 'string' ||
        (rawInput.renderTypeList !== undefined &&
          rawInput.renderTypeList !== null &&
          !Array.isArray(rawInput.renderTypeList))
      ) {
        continue;
      }
      const validInput = rawInput as FlowNodeInputItemType;
      validInputs.push(validInput);
      const matched = refInputsByKey.get(rawKey)?.[count];
      if (matched) referenceInputByRawInput.set(validInput, matched);
    }
    const getReferenceInput = (input: FlowNodeInputItemType) =>
      referenceInputByRawInput.get(input) ?? input;
    const isReferenceInput = (input: FlowNodeInputItemType) =>
      nodeInputIsReference(getReferenceInput(input));

    for (const slot of workflowSystemModelSlots) {
      const { modelIdInputs, legacyInputs } = getWorkflowNodeModelInputs({
        node: { flowNodeType: node.flowNodeType, inputs: validInputs },
        slot
      });
      const effectiveInputs = modelIdInputs.length > 0 ? modelIdInputs : legacyInputs;
      for (const input of effectiveInputs) {
        if (isReferenceInput(input)) {
          onSkippedReference?.();
          continue;
        }
        if (
          onReference({
            source: 'systemInput',
            reference: {
              modelId: input.key === slot.modelIdKey ? input.value : undefined,
              model: input.key === slot.legacyKey ? input.value : legacyInputs[0]?.value
            },
            type: slot.type,
            input,
            node,
            slot,
            legacyInputs,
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
        if (!input || isReferenceInput(input) || !isObject(input.value)) continue;
        if (type === ModelTypeEnum.tts && input.value.type !== 'model') continue;
        if (
          onReference({
            source: 'legacyConfig',
            reference: input.value,
            type,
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
        !isObject(paramsInput.value)
      ) {
        continue;
      }
      for (const slot of workflowDatasetParamModelSlots) {
        if (
          onReference({
            source: 'datasetConfig',
            reference: {
              modelId: paramsInput.value[slot.modelIdKey],
              model: paramsInput.value[slot.legacyKey]
            },
            type: slot.type,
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
            reference: {
              modelId: entry.value,
              model: undefined
            },
            type: ModelTypeEnum.llm,
            input: selectedToolsInput,
            node,
            config: isObject(entry.tool.config) ? entry.tool.config : undefined,
            agentTool: entry,
            isReferenceInput
          })
        ) {
          return;
        }
      }
    }
  }

  walkChatConfig();
};

/** 静态资源声明只收录明确开启的功能；动态开关在执行点按运行成员权限处理。 */
export const isWorkflowModelSlotEnabled = ({
  node,
  slot
}: {
  node: Pick<StoreNodeItemType, 'inputs'>;
  slot: (typeof workflowSystemModelSlots)[number];
}) => {
  if (!slot.featureKey) return true;
  const dataset = node.inputs.find((input) => input.key === NodeInputKeyEnum.datasetSelectList);
  const hasDataset =
    !dataset ||
    nodeInputIsReference(dataset) ||
    (Array.isArray(dataset.value) && dataset.value.length > 0);
  return (
    hasDataset &&
    node.inputs.some(
      (input) =>
        input.key === slot.featureKey && !nodeInputIsReference(input) && input.value === true
    )
  );
};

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
  models?: Array<{
    modelId: string;
    model: string;
    type: ModelTypeEnum;
    scope?: string;
    isSystem?: boolean;
    tmbId?: unknown;
  }>;
  defaultModelIds?: Partial<Record<ModelTypeEnum, string>>;
  modelReferencePolicy: 'preserve' | 'fallback' | 'validate' | 'import';
}) => {
  const validationIssues: WorkflowModelValidationIssue[] = [];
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
    if (modelReferencePolicy !== 'validate' || validationIssues.length === 0) return;
    const featureNames: Record<WorkflowModelFeature, string> = {
      query_extension: 'Query extension',
      question_guide: 'Question guide',
      rerank: 'Rerank',
      tts: 'TTS',
      node_model: 'Model'
    };
    throw new Error(
      validationIssues
        .map(
          (issue) =>
            `${featureNames[issue.feature]} model ${issue.code === 'model_required' ? 'is not configured' : 'is unavailable'}`
        )
        .join('; ')
    );
  };
  const getFallbackModelId = (type: ModelTypeEnum) => {
    const defaultModelId = defaultModelIds[type];
    const defaultModel = models.find(
      (item) => isSystemModel(item) && item.modelId === defaultModelId && item.type === type
    );
    if (defaultModel) return defaultModel.modelId;
    if (type in defaultModelIds && defaultModelId === undefined) return '';
    return models.find((item) => isSystemModel(item) && item.type === type)?.modelId ?? '';
  };
  const isDynamicModelValue = (value: unknown) =>
    Array.isArray(value) || isWorkflowModelExpression(value);
  const canMaterializeDefault =
    modelReferencePolicy === 'preserve' || modelReferencePolicy === 'validate';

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
    const matchedModelById = !isEmptyModelValue(modelId)
      ? models.find((item) => item.modelId === String(modelId) && item.type === type)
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
    if (modelReferencePolicy === 'fallback') return getFallbackModelId(type);

    const value = getModelReferenceValue({ modelId, model }) ?? modelId ?? model;
    if (!featureEnabled) return value;

    if (defaultWhenEmpty && isEmptyModelValue(value)) {
      const fallbackModelId = getFallbackModelId(type);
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
    feature
  }: {
    config?: Record<string, unknown>;
    legacyKey?: string;
    modelIdKey?: string;
    type: ModelTypeEnum;
    featureEnabled: boolean;
    feature: WorkflowModelFeature;
  }) => {
    if (!config) return;
    const modelId = config[modelIdKey];
    const model = config[legacyKey];
    if (modelId === undefined && model === undefined && (!canMaterializeDefault || !featureEnabled))
      return;
    if (isDynamicModelValue(modelId)) {
      delete config[legacyKey];
      return;
    }
    if (modelId === undefined && isDynamicModelValue(model)) {
      config[modelIdKey] = model;
      delete config[legacyKey];
      return;
    }

    config[modelIdKey] = resolveModelId({
      modelId,
      model,
      type,
      featureEnabled,
      defaultWhenEmpty: true,
      feature
    });
    delete config[legacyKey];
  };

  formatConfigModelReference({
    config: chatConfig?.questionGuide,
    type: ModelTypeEnum.llm,
    featureEnabled: chatConfig?.questionGuide?.open === true,
    feature: 'question_guide'
  });
  formatConfigModelReference({
    config: chatConfig?.ttsConfig,
    type: ModelTypeEnum.tts,
    featureEnabled: chatConfig?.ttsConfig?.type === 'model',
    feature: 'tts'
  });

  if (!nodes) {
    throwModelValidationErrors();
    return nodes;
  }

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
          targetInput.value = resolveModelId({
            modelId: targetInput.key === modelIdKey ? targetInput.value : undefined,
            model: targetInput.key === legacyKey ? targetInput.value : fallbackLegacyModel,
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
      } else {
        node.inputs = node.inputs.filter(
          (input) => !(input.key === legacyKey && isWorkflowSystemModelInput({ node, input }))
        );
      }
    }

    const datasetParamsInput = node.inputs.find(
      (input) => input.key === NodeInputKeyEnum.datasetParams
    );
    if (
      node.flowNodeType === FlowNodeTypeEnum.agent &&
      datasetParamsInput?.value &&
      typeof datasetParamsInput.value === 'object' &&
      !Array.isArray(datasetParamsInput.value)
    ) {
      const datasetParams = datasetParamsInput.value as Record<string, unknown>;
      const hasSelectedAgentDataset =
        Array.isArray(datasetParams.datasets) && datasetParams.datasets.length > 0;
      for (const slot of workflowDatasetParamModelSlots) {
        formatConfigModelReference({
          config: datasetParams,
          legacyKey: slot.legacyKey,
          modelIdKey: slot.modelIdKey,
          type: slot.type,
          featureEnabled: hasSelectedAgentDataset && datasetParams[slot.featureKey] === true,
          feature: slot.feature
        });
      }
    }
  });

  throwModelValidationErrors();

  return nodes;
};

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
  models?: Array<{
    modelId: string;
    model: string;
    type: ModelTypeEnum;
    scope?: string;
    isSystem?: boolean;
    tmbId?: unknown;
  }>;
}) => {
  const findModelName = ({ modelId, type }: { modelId: unknown; type: ModelTypeEnum }) => {
    if (typeof modelId !== 'string') return;
    return models.find(
      (item) => isSystemModel(item) && item.modelId === modelId && item.type === type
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

    const datasetParamsInput = node.inputs.find(
      (input) => input.key === NodeInputKeyEnum.datasetParams
    );
    if (
      node.flowNodeType !== FlowNodeTypeEnum.agent ||
      !datasetParamsInput?.value ||
      typeof datasetParamsInput.value !== 'object' ||
      Array.isArray(datasetParamsInput.value)
    ) {
      return;
    }

    const datasetParams = datasetParamsInput.value as Record<string, unknown>;
    for (const { legacyKey, modelIdKey, type } of workflowDatasetParamModelSlots) {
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
