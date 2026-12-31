import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import {
  extractStaticModelId,
  getWorkflowNodeModelInputs,
  isWorkflowModelSlotEnabled,
  isWorkflowSystemModelInput
} from '@fastgpt/global/common/workflow/model/parse';
import {
  AppResourcesSchema,
  type AppResource,
  type AppResourcesType
} from '@fastgpt/global/core/app/type';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { splitCombineToolId, splitToolsetToolPluginId } from '@fastgpt/global/core/app/tool/utils';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { isActiveAutoDatasetTagFilterValue } from '@fastgpt/global/core/dataset/search/tagFilter/normalizer';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';

import {
  getSelectedInputRenderType,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import {
  workflowDatasetParamModelSlots,
  workflowSystemModelSlots
} from '@fastgpt/global/core/workflow/model/constants';

const getValueList = (value: unknown) =>
  Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];

const getObjectValue = (value: unknown, key: string) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  return (value as Record<string, unknown>)[key];
};

const getStringValue = (value: unknown) => {
  if (typeof value === 'string' && value) return value;
  if (typeof value === 'number') return String(value);
  return;
};

const getEntityId = (value: unknown, specificKey?: string) =>
  getStringValue(value) ??
  (specificKey ? getStringValue(getObjectValue(value, specificKey)) : undefined) ??
  getStringValue(getObjectValue(value, 'id'));

/** 资源快照统一按 type + 规范化后的实体 id 去重与查表（兼容历史大写 Hex ObjectId，保留非 Hex 字符串原样大小写）。 */
export const getAppResourceKey = (resource: AppResource) =>
  `${resource.type}:${normalizeEntityId(resource.id)}`;

/** 从应用资源快照读取规范化后的稳定模型 ID。 */
export const getAppResourceModelIds = (resources: unknown): string[] =>
  Array.isArray(resources)
    ? resources.flatMap((resource) =>
        isRecord(resource) && resource.type === 'model' && typeof resource.id === 'string'
          ? [normalizeEntityId(resource.id)]
          : []
      )
    : [];

/** 判断资源快照是否声明了指定资源。 */
export const hasAppResource = ({
  resources,
  resource
}: {
  resources: AppResourcesType;
  resource: AppResource;
}) => {
  const key = getAppResourceKey(resource);
  return resources.some((item) => getAppResourceKey(item) === key);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 从历史 `resourceRefs.skillIds` 取出有效 skill id。
 * 该字段在本次重构前已存在于 App / Version，4163 `$unset` 前读路径仍要 merge。
 */
export const getLegacySkillIds = (resourceRefs: unknown): string[] => {
  if (!isRecord(resourceRefs) || !Array.isArray(resourceRefs.skillIds)) return [];
  return resourceRefs.skillIds.filter(
    (id): id is string => typeof id === 'string' && id.length > 0
  );
};

const normalizeToolNames = (toolNames?: string[]) => {
  const names = Array.from(new Set(toolNames?.filter(Boolean) ?? [])).sort();
  return names.length ? names : undefined;
};

const normalizeAppResource = (resource: AppResource): AppResource => {
  if (resource.type !== 'tool') {
    return {
      ...resource,
      id: normalizeEntityId(resource.id)
    };
  }

  // MCP/HTTP 节点保存的是 child tool id，但权限主体是 toolset app。
  // 快照落库和读取都统一到 parent id，避免同一资源在差量比较时被拆成两条。
  const normalizedTool = resource.id.includes('/')
    ? normalizeAppToolResource(resource.id)
    : undefined;
  const toolNames = normalizeToolNames([
    ...(resource.data?.toolNames ?? []),
    ...(normalizedTool?.toolName ? [normalizedTool.toolName] : [])
  ]);
  return {
    type: 'tool',
    id: normalizeEntityId(normalizedTool?.id ?? resource.id),
    ...(toolNames ? { data: { toolNames } } : {})
  };
};

/** 合并并稳定化资源快照，供提取器和迁移脚本共用。 */
export const mergeAppResources = (resources: AppResourcesType): AppResourcesType => {
  const resourceMap = new Map<string, AppResource>();

  resources.forEach((resource) => {
    const normalizedResource = normalizeAppResource(resource);
    const key = getAppResourceKey(normalizedResource);
    const current = resourceMap.get(key);
    if (!current) {
      resourceMap.set(key, normalizedResource);
      return;
    }

    if (normalizedResource.type !== 'tool' || current.type !== 'tool') return;
    if (!normalizedResource.data?.toolNames) {
      resourceMap.set(key, { type: 'tool', id: normalizedResource.id });
      return;
    }
    if (!current.data?.toolNames) {
      resourceMap.set(key, { type: 'tool', id: normalizedResource.id });
      return;
    }

    resourceMap.set(key, {
      type: 'tool',
      id: normalizedResource.id,
      data: {
        toolNames: Array.from(
          new Set([...current.data.toolNames, ...normalizedResource.data.toolNames])
        ).sort()
      }
    });
  });

  return Array.from(resourceMap.values()).sort((a, b) => {
    const typeCompare = a.type.localeCompare(b.type);
    if (typeCompare) return typeCompare;

    const idCompare = a.id.localeCompare(b.id);
    if (idCompare) return idCompare;

    return 0;
  });
};

/** 将工作流中的完整工具 ID 转为应用资源权限主体。 */
export const normalizeAppToolResource = (toolId: unknown) => {
  const id = getStringValue(toolId);
  if (!id) return;

  try {
    const { source, pluginId, authAppId } = splitCombineToolId(id);
    if (
      source === AppToolSourceEnum.systemTool ||
      source === AppToolSourceEnum.commercial ||
      source === AppToolSourceEnum.community
    ) {
      return;
    }

    const parentId = authAppId ?? pluginId;
    if (!parentId) return;

    if (source === AppToolSourceEnum.mcp || source === AppToolSourceEnum.http) {
      const { parentId: parsedParentId, toolName } = splitToolsetToolPluginId(pluginId);
      return {
        id: parsedParentId || parentId,
        ...(toolName ? { toolName } : {})
      };
    }

    return { id: parentId };
  } catch {
    return;
  }
};

const flowNodeTypeSet = new Set<string>(Object.values(FlowNodeTypeEnum));
const flowNodeInputTypeSet = new Set<string>(Object.values(FlowNodeInputTypeEnum));

const isFlowNodeType = (value: unknown): value is FlowNodeTypeEnum =>
  typeof value === 'string' && flowNodeTypeSet.has(value);

const isFlowNodeInputType = (value: unknown): value is FlowNodeInputTypeEnum =>
  typeof value === 'string' && flowNodeInputTypeSet.has(value);

/** 将未校验的节点输入归一化为可用于资源提取与引用判定的 `FlowNodeInputItemType`。 */
export const toExtractableInput = (raw: unknown): FlowNodeInputItemType | undefined => {
  if (!isRecord(raw) || typeof raw.key !== 'string') return undefined;
  const renderTypeList = Array.isArray(raw.renderTypeList)
    ? raw.renderTypeList.filter(isFlowNodeInputType)
    : [];
  const selectedType = isFlowNodeInputType(raw.selectedType) ? raw.selectedType : undefined;
  return {
    key: raw.key,
    label: typeof raw.label === 'string' ? raw.label : raw.key,
    renderTypeList,
    ...(selectedType !== undefined ? { selectedType } : {}),
    ...(Object.hasOwn(raw, 'value') ? { value: raw.value } : {}),
    ...(Object.hasOwn(raw, 'defaultValue') ? { defaultValue: raw.defaultValue } : {})
  };
};

/** 从工作流节点和对话配置提取稳定、扁平的资源快照。 */
export const extractAppResources = ({
  nodes = [],
  chatConfig
}: {
  nodes?: readonly unknown[];
  chatConfig?: unknown;
}): AppResourcesType => {
  const resources: AppResource[] = [];
  const addResource = (resource: AppResource) => resources.push(resource);

  const addTool = (toolId: unknown) => {
    const resource = normalizeAppToolResource(toolId);
    if (!resource) return;
    addResource({
      type: 'tool',
      id: resource.id,
      ...(resource.toolName ? { data: { toolNames: [resource.toolName] } } : {})
    });
  };

  const addDataset = (value: unknown) => {
    getValueList(value).forEach((item) => {
      const id = getEntityId(item, 'datasetId');
      if (id) addResource({ type: 'dataset', id });
      const nested = getObjectValue(item, 'datasets');
      if (nested) addDataset(nested);
    });
  };

  const addSkills = (value: unknown) => {
    getValueList(value).forEach((item) => {
      const id = getEntityId(item, 'skillId');
      if (id) addResource({ type: 'skill', id });
    });
  };

  /** 统一提取 canonical `modelId` 静态资源引用，排除空值与动态表达式 `{{...}}`。 */
  const addModelReference = (modelId: unknown) => {
    const canonicalId = extractStaticModelId(modelId);
    if (canonicalId) {
      addResource({ type: 'model', id: canonicalId });
    }
  };

  /** 从知识库搜索配置中提取已开启的模型 ID（rerankModelId / datasetSearchExtensionModelId）。 */
  const addDatasetParamsModels = (params: unknown) => {
    if (!isRecord(params)) return;
    if (!Array.isArray(params.datasets) || params.datasets.length === 0) return;
    for (const { featureKey, modelIdKey } of workflowDatasetParamModelSlots) {
      const enabled =
        modelIdKey === NodeInputKeyEnum.collectionFilterModelId
          ? isActiveAutoDatasetTagFilterValue(params[NodeInputKeyEnum.collectionFilterMatch])
          : params[featureKey] === true;
      if (enabled) {
        addModelReference(params[modelIdKey]);
      }
    }
  };

  nodes.forEach((rawNode) => {
    if (!isRecord(rawNode) || !isFlowNodeType(rawNode.flowNodeType)) return;
    const flowNodeType = rawNode.flowNodeType;
    const pluginId =
      typeof rawNode.pluginId === 'string' && rawNode.pluginId ? rawNode.pluginId : undefined;
    const toolConfig = isRecord(rawNode.toolConfig) ? rawNode.toolConfig : undefined;

    if (flowNodeType === FlowNodeTypeEnum.appModule && pluginId) {
      addResource({ type: 'agent', id: pluginId });
    }
    if (flowNodeType === FlowNodeTypeEnum.pluginModule) addTool(pluginId);
    if (flowNodeType === FlowNodeTypeEnum.tool && pluginId) addTool(pluginId);
    if (flowNodeType === FlowNodeTypeEnum.toolSet && pluginId) {
      const mcpToolSet = toolConfig?.mcpToolSet;
      const httpToolSet = toolConfig?.httpToolSet;
      if (isRecord(mcpToolSet)) {
        if ('toolId' in mcpToolSet) addTool(mcpToolSet.toolId);
      } else if (isRecord(httpToolSet)) {
        if ('toolId' in httpToolSet) addTool(httpToolSet.toolId);
      } else {
        addTool(pluginId);
      }
    }
    const mcpTool = toolConfig?.mcpTool;
    if (isRecord(mcpTool) && 'toolId' in mcpTool) addTool(mcpTool.toolId);
    const httpTool = toolConfig?.httpTool;
    if (isRecord(httpTool) && 'toolId' in httpTool) addTool(httpTool.toolId);

    const inputs = Array.isArray(rawNode.inputs)
      ? rawNode.inputs.flatMap((rawInput) => {
          const input = toExtractableInput(rawInput);
          return input ? [input] : [];
        })
      : [];
    const extractableNode = { flowNodeType, inputs };
    for (const slot of workflowSystemModelSlots) {
      if (!isWorkflowModelSlotEnabled({ node: extractableNode, slot })) continue;
      const { modelIdInputs } = getWorkflowNodeModelInputs({ node: extractableNode, slot });
      modelIdInputs.forEach((input) => {
        if (nodeInputIsReference(input)) return;
        addModelReference(input.value);
      });
    }

    inputs.forEach((input) => {
      if (nodeInputIsReference(input)) return;
      if (
        getSelectedInputRenderType(input) === FlowNodeInputTypeEnum.selectLLMModel &&
        !isWorkflowSystemModelInput({ node: extractableNode, input })
      ) {
        addModelReference(input.value ?? input.defaultValue);
      }
      if (
        getSelectedInputRenderType(input) === FlowNodeInputTypeEnum.selectDataset &&
        input.key !== NodeInputKeyEnum.datasetSelectList &&
        input.key !== NodeInputKeyEnum.datasetParams
      ) {
        // 仅提取用户在节点上显式绑定的知识库，不采信插件静态 Schema 默认值。
        addDataset(input.value);
      }
      if (input.key === NodeInputKeyEnum.skills) {
        addSkills(input.value);
      }
      if (input.key === NodeInputKeyEnum.datasetSelectList) {
        addDataset(input.value);
      }
      if (input.key === NodeInputKeyEnum.datasetParams) {
        addDataset(input.value);
        addDatasetParamsModels(input.value);
      }
      if (input.key === NodeInputKeyEnum.selectedTools) {
        getValueList(input.value).forEach((tool) => {
          const toolId = getObjectValue(tool, 'id') ?? getObjectValue(tool, 'toolId');
          addTool(toolId);
        });
      }
      if (input.key === NodeInputKeyEnum.runAppSelectApp) {
        const id = getEntityId(input.value, 'appId');
        if (id) addResource({ type: 'agent', id });
      }
    });
  });

  if (isRecord(chatConfig)) {
    if (isRecord(chatConfig.questionGuide) && chatConfig.questionGuide.open === true) {
      addModelReference(chatConfig.questionGuide.modelId);
    }
    if (isRecord(chatConfig.ttsConfig) && chatConfig.ttsConfig.type === 'model') {
      addModelReference(chatConfig.ttsConfig.modelId);
    }
  }

  return mergeAppResources(resources);
};

/**
 * 解析一条 Version 上的 resources。
 * 数组（含空数组）视为已落库快照；缺字段则按 nodes 提取，并合并旧 resourceRefs.skillIds。
 */
export const resolveStoredAppResources = ({
  resources,
  nodes,
  chatConfig,
  resourceRefs
}: {
  resources?: unknown;
  nodes?: readonly unknown[];
  chatConfig?: unknown;
  resourceRefs?: unknown;
}): AppResourcesType => {
  if (Array.isArray(resources)) {
    const parsed = AppResourcesSchema.safeParse(resources);
    if (parsed.success) return mergeAppResources(parsed.data);
  }

  const extracted = extractAppResources({
    nodes: nodes ?? [],
    chatConfig
  });
  return mergeAppResources([
    ...extracted,
    ...getLegacySkillIds(resourceRefs).map((id) => ({
      type: 'skill' as const,
      id
    }))
  ]);
};

/**
 * 相对上一版快照拆出无需重验的资源和新增 ACL 资源。
 * toolNames 随本次 extract 走，不单独作为权限增量。
 */
export const splitExtractedAppResources = ({
  extracted,
  baseline
}: {
  extracted: AppResourcesType;
  baseline: AppResourcesType;
}) => {
  const baselineKeys = new Set(baseline.map((resource) => getAppResourceKey(resource)));
  const kept: AppResourcesType = [];
  const added: AppResourcesType = [];

  extracted.forEach((resource) => {
    if (baselineKeys.has(getAppResourceKey(resource))) {
      kept.push(resource);
      return;
    }
    added.push(resource);
  });

  return { kept, added };
};
