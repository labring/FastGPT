import type { DbSession } from '@fastgpt/dal/db/types';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import {
  AppResourcesSchema,
  type AppResourcesType,
  type AppChatConfigType,
  type AppResource
} from '@fastgpt/global/core/app/type';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { UserError } from '@fastgpt/global/common/error/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { createMultiEmbeddingRerankError } from '@fastgpt/global/core/dataset/search/utils';
import { extractSystemToolResourceKeys } from '@fastgpt/global/core/app/jsonschema';
import { AgentToolInputModeEnum, AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import {
  getAgentToolSource,
  getTeamPluginSource,
  isDebugToolSource,
  isTeamPluginSource,
  resolveSystemToolDetailSource,
  splitCombineToolId
} from '@fastgpt/global/core/app/tool/utils';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { SelectedToolModelKeysResolver } from '@fastgpt/global/common/workflow/model/agentTool';
import { formatModels } from '@fastgpt/global/common/workflow/model/format';
import {
  extractStaticModelId,
  isWorkflowModelExpression
} from '@fastgpt/global/common/workflow/model/parse';
import { normalizeDatasetIdList } from '@fastgpt/global/common/workflow/input';
import {
  getSelectedInputRenderType,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import type { ModelHandle } from '../../ai/model/catalog/handle';
import { getSystemModelHandle, getTeamModelHandle } from '../../ai/model/catalog/service';
import { assertAuthModels, getAuthorizedModelIds } from '../../../support/permission/model/auth';
import {
  filterAuthorizedAppResources,
  getAppResourcesOutsideTeam,
  getUnauthorizedAppResources
} from '../../../support/permission/app/resource';
import { getTmbInfoByTmbId } from '../../../support/user/team/controller';
import { assertDebugToolSourceAccess } from '../../plugin/teamPluginPolicy';
import { SystemToolRepo } from '../tool/systemTool/systemTool.repo';
import { getAppDraftVersion, getAppLatestVersion } from '../version/controller';
import { decodeToolSetNodesFromStorage } from '../jsonSchemaStorage';
import {
  extractAppResources,
  getAppResourceKey,
  hasAppResource,
  mergeAppResources,
  splitExtractedAppResources,
  resolveStoredAppResources,
  toExtractableInput
} from './utils';

type AppDraftResourceSource = {
  appId: string;
  nodes: readonly unknown[];
  chatConfig?: unknown;
  resources?: unknown;
  resourceRefs?: unknown;
};

const isPlainObjectRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const extractModelIdValue = (value: unknown): string => extractStaticModelId(value) ?? '';

type ModelCandidateOptions = {
  candidateModelIds?: ReadonlySet<string>;
  includeNumericValues?: boolean;
};

const hasPotentialModelValue = (value: unknown, options?: ModelCandidateOptions): boolean => {
  const modelValue = extractStaticModelId(value);
  if (!modelValue) return false;
  // 常规发布/保存跳过裸数字配置（如 limit: 10），避免仅含数值参数的已下架普通工具触发详情查询；
  // 批量替换等场景传入快照基线模型 ID 时，命中基线的数字配置正常放行。
  if (typeof value === 'number') {
    return Boolean(options?.includeNumericValues || options?.candidateModelIds?.has(modelValue));
  }
  return true;
};

/**
 * 粗筛工具配置中是否可能包含手工模型或知识库绑定（排除鉴权容器 `systemInputConfig` 及非目标值），
 * 避免仅配置密钥或开关/数字参数的普通工具在发布或保存时触发不必要的插件详情查询。
 */
const hasPotentialModelConfigValue = (
  config: Record<string, unknown>,
  options?: ModelCandidateOptions
): boolean =>
  Object.entries(config).some(
    ([key, value]) =>
      key !== NodeInputKeyEnum.systemInputConfig && hasPotentialModelValue(value, options)
  );

const extractDatasetIdValues = (
  value: unknown,
  { allowSingleString = true }: { allowSingleString?: boolean } = {}
): string[] => {
  if (!allowSingleString && !Array.isArray(value) && !isPlainObjectRecord(value)) return [];
  const ids = new Set<string>();
  for (const rawId of normalizeDatasetIdList(value)) {
    if (isWorkflowModelExpression(rawId)) continue;
    ids.add(normalizeEntityId(rawId));
  }
  return Array.from(ids);
};

const hasPotentialDatasetConfigValue = (config: Record<string, unknown>): boolean =>
  Object.entries(config).some(
    ([key, value]) =>
      key !== NodeInputKeyEnum.systemInputConfig &&
      extractDatasetIdValues(value, { allowSingleString: false }).length > 0
  );

export type ToolDetailErrorPolicy = 'ignore' | 'throw';

export type UnresolvedToolResourceCandidate = {
  toolId: string;
  detailSource: string;
  version?: string;
  config: Record<string, unknown>;
  inputs: unknown;
};

export type AppResourcesExtractionResult = {
  resources: AppResourcesType;
  unresolvedToolCandidates: UnresolvedToolResourceCandidate[];
  /** 若本次提取因静态跨 Embedding 知识库节点补录了全局默认重排模型，记录其规范化 modelId 供发布权限报错细化文案。 */
  autoRerankModelId?: string;
};

const getToolCandidateIdentityKey = ({
  toolId,
  detailSource,
  version
}: Pick<UnresolvedToolResourceCandidate, 'toolId' | 'detailSource' | 'version'>) =>
  `${detailSource}:${toolId}:${version ?? ''}`;

const getSavedInputModeMap = (inputs: unknown): Map<string, AgentToolInputModeEnum> => {
  const savedModeMap = new Map<string, AgentToolInputModeEnum>();
  if (!Array.isArray(inputs)) return savedModeMap;

  for (const item of inputs) {
    if (!isPlainObjectRecord(item) || typeof item.key !== 'string') continue;
    if (
      item.mode === AgentToolInputModeEnum.manual ||
      item.mode === AgentToolInputModeEnum.agentGenerated
    ) {
      savedModeMap.set(item.key, item.mode);
    }
  }
  return savedModeMap;
};

type SelectedToolCandidateIdentity = {
  toolId: string;
  detailSource: string;
  version?: string;
};

type ToolResourceKeysLookupResult =
  | { status: 'resolved'; keys: string[]; datasetKeys: string[] }
  | { status: 'unauthorized_debug' }
  | { status: 'unavailable' };

export type SystemToolResourceKeyCache = Map<string, Promise<ToolResourceKeysLookupResult>>;

export const createSystemToolResourceKeyCache = (): SystemToolResourceKeyCache => new Map();

const extractSelectedToolIdentity = ({
  tool,
  teamId
}: {
  tool: Record<string, unknown>;
  teamId?: string;
}): SelectedToolCandidateIdentity | undefined => {
  const rawToolId =
    typeof tool.id === 'string' && tool.id.trim()
      ? tool.id.trim()
      : typeof tool.toolId === 'string' && tool.toolId.trim()
        ? tool.toolId.trim()
        : '';
  if (!rawToolId) return undefined;

  let idSource: string;
  try {
    idSource = splitCombineToolId(rawToolId).source;
  } catch {
    return undefined;
  }

  if (idSource !== AppToolSourceEnum.systemTool && idSource !== AppToolSourceEnum.commercial) {
    return undefined;
  }

  const runtimeSource = getAgentToolSource({
    source: typeof tool.source === 'string' ? tool.source : undefined,
    toolConfig: isPlainObjectRecord(tool.toolConfig)
      ? (tool.toolConfig as Parameters<typeof getAgentToolSource>[0]['toolConfig'])
      : undefined
  });
  if (
    isTeamPluginSource(runtimeSource) &&
    teamId &&
    runtimeSource !== getTeamPluginSource(teamId)
  ) {
    return undefined;
  }

  const detailSource = resolveSystemToolDetailSource({
    idSource,
    runtimeSource
  });

  const version =
    typeof tool.version === 'string' && tool.version
      ? tool.version
      : typeof tool.versionId === 'string' && tool.versionId
        ? tool.versionId
        : undefined;

  return {
    toolId: rawToolId,
    detailSource,
    version
  };
};

const extractSelectResourceKeysFromToolDetail = (
  toolDetail: Awaited<
    ReturnType<ReturnType<typeof SystemToolRepo.getInstance>['getSystemToolDetail']>
  >
): { keys: string[]; datasetKeys: string[] } => {
  if (!toolDetail) return { keys: [], datasetKeys: [] };

  const schemas = [
    toolDetail.inputSchema,
    ...(toolDetail.isToolSet ? (toolDetail.children ?? []).map((child) => child.inputSchema) : [])
  ].filter((schema): schema is NonNullable<typeof schema> => Boolean(schema));
  if (schemas.length === 0) return { keys: [], datasetKeys: [] };

  const keys = new Set<string>();
  const datasetKeys = new Set<string>();
  for (const jsonSchema of schemas) {
    const resourceKeys = extractSystemToolResourceKeys(jsonSchema);
    for (const key of resourceKeys.modelKeys) {
      keys.add(key);
    }
    for (const key of resourceKeys.datasetKeys) {
      datasetKeys.add(key);
    }
  }
  return {
    keys: Array.from(keys),
    datasetKeys: Array.from(datasetKeys)
  };
};

const lookupSystemToolSelectResourceKeys = async ({
  identity,
  tmbId,
  cache,
  onToolDetailError = 'ignore'
}: {
  identity: SelectedToolCandidateIdentity;
  tmbId?: string;
  cache: SystemToolResourceKeyCache;
  onToolDetailError?: ToolDetailErrorPolicy;
}): Promise<ToolResourceKeysLookupResult> => {
  // 校验并隔离调试工具成员归属在缓存查询前执行，避免共享缓存向非所有者泄露或跳过权限检查。
  if (isDebugToolSource(identity.detailSource)) {
    try {
      await assertDebugToolSourceAccess({
        tmbId,
        source: identity.detailSource
      });
    } catch (error) {
      if (onToolDetailError === 'throw') {
        throw error;
      }
      return { status: 'unauthorized_debug' };
    }
  }

  const cacheKey = getToolCandidateIdentityKey(identity);
  let pending = cache.get(cacheKey);
  if (!pending) {
    const systemToolRepo = SystemToolRepo.getInstance();
    // 按指定版本读取，与 Agent 运行时注册（formatSystemToolNode）保持一致，避免回退 latest 产生版本错位。
    const request = systemToolRepo
      .getSystemToolDetail({
        pluginId: identity.toolId,
        source: identity.detailSource,
        version: identity.version || undefined
      })
      .then(
        (detail): ToolResourceKeysLookupResult => ({
          status: 'resolved',
          ...extractSelectResourceKeysFromToolDetail(detail)
        })
      );
    // 仅跨记录复用成功解析的结果；临时故障不钉死在共享缓存中，避免同一批后续记录无法恢复查验。
    pending =
      onToolDetailError === 'ignore'
        ? request.catch((): ToolResourceKeysLookupResult => {
            if (cache.get(cacheKey) === pending) {
              cache.delete(cacheKey);
            }
            return { status: 'unavailable' };
          })
        : request.catch((error) => {
            if (cache.get(cacheKey) === pending) {
              cache.delete(cacheKey);
            }
            throw error;
          });
    cache.set(cacheKey, pending);
  }
  return pending;
};

export type SelectedToolModelKeysResolution = {
  getSelectedToolModelKeys: SelectedToolModelKeysResolver;
  unresolvedToolIds: string[];
  unverifiedDebugToolIds: string[];
};

const hasPotentialModelValueInInputs = (
  inputs: unknown,
  options: ModelCandidateOptions
): boolean => {
  if (!Array.isArray(inputs)) return false;
  return inputs.some((item) => {
    if (!isPlainObjectRecord(item) || typeof item.key !== 'string') return false;
    if (item.key === NodeInputKeyEnum.systemInputConfig) return false;
    return (
      hasPotentialModelValue(item.value, options) ||
      hasPotentialModelValue(item.defaultValue, options)
    );
  });
};

const collectToolIdentitiesForModelKeyResolution = ({
  nodes,
  teamId,
  ...options
}: {
  nodes: unknown[];
  teamId?: string;
} & ModelCandidateOptions): SelectedToolCandidateIdentity[] => {
  const identities: SelectedToolCandidateIdentity[] = [];

  for (const node of nodes) {
    if (!isPlainObjectRecord(node) || node.flowNodeType !== FlowNodeTypeEnum.agent) continue;

    for (const input of Array.isArray(node.inputs) ? node.inputs : []) {
      if (
        !isPlainObjectRecord(input) ||
        input.key !== NodeInputKeyEnum.selectedTools ||
        nodeInputIsReference(input as FlowNodeInputItemType)
      ) {
        continue;
      }
      if (!Array.isArray(input.value)) continue;

      for (const tool of input.value) {
        if (!isPlainObjectRecord(tool)) continue;
        const hasConfigCandidate =
          isPlainObjectRecord(tool.config) && hasPotentialModelConfigValue(tool.config, options);
        const hasInputCandidate = hasPotentialModelValueInInputs(tool.inputs, options);
        if (!hasConfigCandidate && !hasInputCandidate) continue;

        const identity = extractSelectedToolIdentity({ tool, teamId });
        if (identity) {
          identities.push(identity);
        }
      }
    }
  }

  return identities;
};

/**
 * 批量预解析工作流内 Agent `selectedTools` 的 `selectLLMModel` 键位，返回供同步遍历复用的只读解析器与未查验工具列表。
 * 始终返回解析器函数以保证服务端批量写入严格以当前工具 Schema 为准；共享 `cache` 仅复用成功结果。
 */
export const resolveSelectedToolModelKeysResolver = async ({
  nodes,
  teamId,
  tmbId,
  cache = createSystemToolResourceKeyCache(),
  onToolDetailError = 'ignore',
  ...candidateOptions
}: {
  nodes?: unknown;
  teamId?: string;
  tmbId?: string;
  cache?: SystemToolResourceKeyCache;
  onToolDetailError?: ToolDetailErrorPolicy;
} & ModelCandidateOptions): Promise<SelectedToolModelKeysResolution> => {
  const emptyResolver: SelectedToolModelKeysResolver = () => [];
  if (!Array.isArray(nodes)) {
    return {
      getSelectedToolModelKeys: emptyResolver,
      unresolvedToolIds: [],
      unverifiedDebugToolIds: []
    };
  }

  const identities = collectToolIdentitiesForModelKeyResolution({
    nodes,
    teamId,
    ...candidateOptions
  });
  if (identities.length === 0) {
    return {
      getSelectedToolModelKeys: emptyResolver,
      unresolvedToolIds: [],
      unverifiedDebugToolIds: []
    };
  }

  const resolvedKeysByIdentity = new Map<string, string[]>();
  const unresolvedToolIds = new Set<string>();
  const unverifiedDebugToolIds = new Set<string>();
  const uniqueIdentities = new Map<string, SelectedToolCandidateIdentity>();
  for (const identity of identities) {
    const key = getToolCandidateIdentityKey(identity);
    if (!uniqueIdentities.has(key)) {
      uniqueIdentities.set(key, identity);
    }
  }

  await Promise.all(
    Array.from(uniqueIdentities.entries()).map(async ([cacheKey, identity]) => {
      const result = await lookupSystemToolSelectResourceKeys({
        identity,
        tmbId,
        cache,
        onToolDetailError
      });
      if (result.status === 'unauthorized_debug') {
        unverifiedDebugToolIds.add(identity.toolId);
        return;
      }
      if (result.status === 'unavailable') {
        unresolvedToolIds.add(identity.toolId);
        return;
      }
      if (result.keys.length > 0) {
        resolvedKeysByIdentity.set(cacheKey, result.keys);
      }
    })
  );

  return {
    getSelectedToolModelKeys: (tool: Record<string, unknown>) => {
      const identity = extractSelectedToolIdentity({ tool, teamId });
      if (!identity) return [];
      return resolvedKeysByIdentity.get(getToolCandidateIdentityKey(identity)) ?? [];
    },
    unresolvedToolIds: Array.from(unresolvedToolIds),
    unverifiedDebugToolIds: Array.from(unverifiedDebugToolIds)
  };
};

const collectSelectedToolResourceCandidates = ({
  nodes = [],
  teamId
}: {
  nodes?: readonly unknown[];
  teamId?: string;
}): UnresolvedToolResourceCandidate[] => {
  const candidates: UnresolvedToolResourceCandidate[] = [];

  for (const node of nodes) {
    if (!isPlainObjectRecord(node) || node.flowNodeType !== FlowNodeTypeEnum.agent) continue;

    for (const input of Array.isArray(node.inputs) ? node.inputs : []) {
      if (
        !isPlainObjectRecord(input) ||
        input.key !== NodeInputKeyEnum.selectedTools ||
        nodeInputIsReference(input as FlowNodeInputItemType)
      ) {
        continue;
      }
      if (!Array.isArray(input.value)) continue;

      for (const tool of input.value) {
        if (!isPlainObjectRecord(tool) || !isPlainObjectRecord(tool.config)) continue;
        if (
          !hasPotentialModelConfigValue(tool.config) &&
          !hasPotentialDatasetConfigValue(tool.config)
        ) {
          continue;
        }

        const identity = extractSelectedToolIdentity({ tool, teamId });
        if (!identity) continue;

        candidates.push({
          ...identity,
          config: tool.config,
          inputs: tool.inputs
        });
      }
    }
  }

  return candidates;
};

const resolveModelHandleForToolExtraction = async ({
  teamId,
  modelHandle
}: {
  teamId?: string;
  modelHandle?: ModelHandle;
}): Promise<ModelHandle | undefined> =>
  modelHandle ??
  (teamId
    ? await getTeamModelHandle({ teamId }).catch(() => undefined)
    : typeof getSystemModelHandle === 'function'
      ? await getSystemModelHandle().catch(() => undefined)
      : undefined);

const createModelIdResolver =
  (resolveHandle?: ModelHandle) =>
  (value: string): string => {
    const normalized = normalizeEntityId(value);
    if (!resolveHandle || typeof resolveHandle.findModelData !== 'function') return normalized;
    return (
      resolveHandle.findModelData({ modelId: normalized })?.modelId ??
      resolveHandle.findModelData({ model: value }, { type: ModelTypeEnum.llm })?.modelId ??
      normalized
    );
  };

const collectManualToolResourceConfigEntries = ({
  candidate,
  resolveModelId
}: {
  candidate: UnresolvedToolResourceCandidate;
  resolveModelId: (value: string) => string;
}): {
  models: Map<string, string>;
  datasets: Map<string, string[]>;
} => {
  const savedModeMap = getSavedInputModeMap(candidate.inputs);
  const models = new Map<string, string>();
  const datasets = new Map<string, string[]>();
  for (const [key, value] of Object.entries(candidate.config)) {
    if (key === NodeInputKeyEnum.systemInputConfig) continue;
    if (savedModeMap.get(key) === AgentToolInputModeEnum.agentGenerated) continue;
    const modelValue = extractModelIdValue(value);
    if (modelValue) {
      models.set(key, resolveModelId(modelValue));
    }
    const datasetIds = extractDatasetIdValues(value);
    if (datasetIds.length > 0) {
      datasets.set(key, datasetIds);
    }
  }
  return { models, datasets };
};

/**
 * 从 Agent 节点的 `selectedTools[*].config` 中提取系统/商业工具声明的 `selectLLMModel` 与 `selectDataset` 资源引用，
 * 并显式区分「已提取资源」与「暂无法读取详情的候选工具」。
 *
 * `migrateWorkflowToCurrent()` 会将 `selectedTools[*].inputs` 归一为 `{ key, mode }` 稀疏结构并移除
 * `renderTypeList`，因此需要通过 `SystemToolRepo` 读取工具真实 schema，识别 `selectLLMModel` / `selectDataset` 输入键
 * 并仅提取未设为 `agentGenerated` 的手工配置，确保：
 * 1. 发布/调试时受 `resolveAppResourcesByPermission` 权限校验约束（防止无权限编辑者夹带未授权模型或知识库）；
 * 2. 合法资源写入 `AppVersion.resources`，让已发布应用及反向调用准确继承发布者快照授权；
 * 3. 草稿保存时若工具详情暂不可用，保留 `unresolvedToolCandidates` 供基线比对，避免覆盖丢失未改动的已授权绑定。
 *
 * 错误策略由调用方按入口语义显式选择：
 * - 创建/复制/草稿自动保存/历史基线回填使用 `'ignore'`，不因已下架普通工具或插件服务抖动阻断编辑；
 * - 正式发布（`isPublish`）与调试运行使用 `'throw'`，无法验证工具定义时阻断发布并保留原发布版本。
 */
type SelectedToolResourcesInspectionResult = AppResourcesExtractionResult & {
  selectedToolDatasetGroups: string[][];
};

const inspectSelectedToolResources = async ({
  nodes = [],
  teamId,
  tmbId,
  modelHandle,
  onToolDetailError = 'ignore',
  normalizeToolModelConfig = false,
  resourceKeyCache = createSystemToolResourceKeyCache()
}: {
  nodes?: readonly unknown[];
  teamId?: string;
  tmbId?: string;
  modelHandle?: ModelHandle;
  onToolDetailError?: ToolDetailErrorPolicy;
  /** 为 true 时将解析后的稳定 modelId 写回 `selectedTools[*].config`，保证工作流与快照一致。 */
  normalizeToolModelConfig?: boolean;
  resourceKeyCache?: SystemToolResourceKeyCache;
}): Promise<SelectedToolResourcesInspectionResult> => {
  const candidates = collectSelectedToolResourceCandidates({
    nodes,
    teamId
  });

  if (candidates.length === 0) {
    return {
      resources: [],
      unresolvedToolCandidates: [],
      selectedToolDatasetGroups: []
    };
  }

  const resolveHandle = await resolveModelHandleForToolExtraction({ teamId, modelHandle });
  const resolveModelId = createModelIdResolver(resolveHandle);
  const resources: AppResource[] = [];
  const unresolvedToolCandidates: UnresolvedToolResourceCandidate[] = [];
  const selectedToolDatasetGroups: string[][] = [];

  await Promise.all(
    candidates.map(async (candidate) => {
      const lookupResult = await lookupSystemToolSelectResourceKeys({
        identity: candidate,
        tmbId,
        cache: resourceKeyCache,
        onToolDetailError
      });
      if (lookupResult.status !== 'resolved') {
        unresolvedToolCandidates.push(candidate);
        return;
      }

      const savedModeMap = getSavedInputModeMap(candidate.inputs);

      for (const key of lookupResult.keys) {
        if (savedModeMap.get(key) === AgentToolInputModeEnum.agentGenerated) {
          continue;
        }

        // 仅提取用户在 config 中显式配置的模型，不回退插件 Schema 静态默认值，保持正常提取与草稿降级规则一致。
        if (!Object.hasOwn(candidate.config, key)) continue;
        const modelValue = extractModelIdValue(candidate.config[key]);
        if (!modelValue) continue;

        const resolvedModelId = resolveModelId(modelValue);
        if (normalizeToolModelConfig) {
          // 在写入/调试边界将工具配置里的模型名、大小写 hex 或对象值规范为同一稳定 ID，与快照保持一致。
          candidate.config[key] = resolvedModelId;
          if (Array.isArray(candidate.inputs)) {
            for (const input of candidate.inputs) {
              if (
                isPlainObjectRecord(input) &&
                input.key === key &&
                Object.hasOwn(input, 'value') &&
                extractModelIdValue(input.value) === modelValue
              ) {
                input.value = resolvedModelId;
              }
            }
          }
        }

        resources.push({ type: 'model', id: resolvedModelId });
      }

      for (const key of lookupResult.datasetKeys) {
        if (savedModeMap.get(key) === AgentToolInputModeEnum.agentGenerated) {
          continue;
        }

        // 仅提取用户在 config 中显式配置的知识库，不回退插件 Schema 静态默认值。
        if (!Object.hasOwn(candidate.config, key)) continue;
        const datasetIds = extractDatasetIdValues(candidate.config[key]);
        for (const datasetId of datasetIds) {
          resources.push({ type: 'dataset', id: datasetId });
        }
        if (datasetIds.length >= 2) {
          selectedToolDatasetGroups.push(datasetIds);
        }
      }
    })
  );

  return {
    resources: mergeAppResources(resources),
    unresolvedToolCandidates,
    selectedToolDatasetGroups
  };
};

export const extractSelectedToolResources = async ({
  nodes = [],
  teamId,
  tmbId,
  modelHandle,
  onToolDetailError = 'ignore'
}: {
  nodes?: readonly unknown[];
  teamId?: string;
  tmbId?: string;
  modelHandle?: ModelHandle;
  onToolDetailError?: ToolDetailErrorPolicy;
}): Promise<AppResourcesType> => {
  const { resources } = await inspectSelectedToolResources({
    nodes,
    teamId,
    tmbId,
    modelHandle,
    onToolDetailError
  });
  return resources;
};

/**
 * 扫描静态绑定 >=2 个知识库且未显式开启重排、非纯全文模式的知识库搜索节点与 Agent 节点，
 * 收集可能触发跨 Embedding 自动默认重排的知识库 ID 分组。
 */
const collectAutoRerankDatasetGroups = (nodes: readonly unknown[]): string[][] => {
  const groups: string[][] = [];

  for (const node of nodes) {
    if (!isPlainObjectRecord(node)) continue;
    const flowNodeType = node.flowNodeType;
    const extractableInputs = (Array.isArray(node.inputs) ? node.inputs : [])
      .map(toExtractableInput)
      .filter((input): input is FlowNodeInputItemType => Boolean(input));

    // 1. datasetSearchNode 与现代 Agent 节点（均通过 datasetSelectList + 兄弟输入项声明知识库与检索参数）
    const isDatasetSearchOrAgent =
      flowNodeType === FlowNodeTypeEnum.datasetSearchNode ||
      flowNodeType === FlowNodeTypeEnum.agent;
    if (isDatasetSearchOrAgent) {
      let datasetIds: string[] = [];
      let searchMode: unknown;
      let usingReRank: unknown;

      for (const input of extractableInputs) {
        if (nodeInputIsReference(input)) continue;
        if (input.key === NodeInputKeyEnum.datasetSelectList) {
          datasetIds = extractDatasetIdValues(input.value);
        } else if (input.key === NodeInputKeyEnum.datasetSearchMode) {
          searchMode = input.value ?? input.defaultValue;
        } else if (input.key === NodeInputKeyEnum.datasetSearchUsingReRank) {
          usingReRank = input.value ?? input.defaultValue;
        }
      }

      if (
        datasetIds.length >= 2 &&
        searchMode !== DatasetSearchModeEnum.fullTextRecall &&
        usingReRank !== true
      ) {
        groups.push(datasetIds);
      }
    }

    // 2. 兼容历史 Agent `datasetParams` 聚合配置结构
    for (const input of extractableInputs) {
      if (
        input.key !== NodeInputKeyEnum.datasetParams ||
        nodeInputIsReference(input) ||
        !isPlainObjectRecord(input.value)
      ) {
        continue;
      }
      const datasetIds = extractDatasetIdValues(input.value.datasets);
      const searchMode = input.value.searchMode;
      const usingReRank = input.value.usingReRank;
      if (
        datasetIds.length >= 2 &&
        searchMode !== DatasetSearchModeEnum.fullTextRecall &&
        usingReRank !== true
      ) {
        groups.push(datasetIds);
      }
    }

    // 3. 独立工作流插件/系统工具节点中显式绑定的 `selectDataset` 输入（含 key='datasets'，调用 /api/invoke/dataset/search 时依赖快照默认重排）
    for (const input of extractableInputs) {
      if (
        nodeInputIsReference(input) ||
        getSelectedInputRenderType(input) !== FlowNodeInputTypeEnum.selectDataset ||
        (isDatasetSearchOrAgent && input.key === NodeInputKeyEnum.datasetSelectList) ||
        input.key === NodeInputKeyEnum.datasetParams
      ) {
        continue;
      }
      const datasetIds = extractDatasetIdValues(input.value);
      if (datasetIds.length >= 2) {
        groups.push(datasetIds);
      }
    }
  }

  return groups;
};

/** 判断候选知识库组中是否存在至少一组包含 `>= 2` 种不同 Embedding 模型的活跃知识库。 */
const hasCrossEmbeddingDatasetGroup = async ({
  candidateGroups,
  teamId,
  resolveHandle
}: {
  candidateGroups: readonly string[][];
  teamId: string;
  resolveHandle: ModelHandle;
}): Promise<boolean> => {
  if (candidateGroups.length === 0) return false;
  const allDatasetIds = Array.from(new Set(candidateGroups.flat()));
  if (allDatasetIds.length < 2) return false;

  const datasetModelRefs = await injectRepo(DatasetRepoToken).listActiveIndexModelRefsByIds({
    teamId: String(teamId),
    datasetIds: allDatasetIds
  });
  if (datasetModelRefs.length < 2) {
    return false;
  }

  const datasetModelIdMap = new Map<string, string>();
  for (const dataset of datasetModelRefs) {
    const ref = {
      modelId: dataset.vectorModelId,
      model: dataset.vectorModel
    };
    const resolvedModelId =
      resolveHandle.findModelData?.(ref, { type: 'embedding' })?.modelId ??
      (dataset.vectorModelId
        ? normalizeEntityId(dataset.vectorModelId)
        : dataset.vectorModel?.trim());
    if (resolvedModelId) {
      datasetModelIdMap.set(normalizeEntityId(String(dataset._id)), resolvedModelId);
    }
  }

  return candidateGroups.some((groupIds) => {
    const distinctModels = new Set<string>();
    for (const id of groupIds) {
      const modelId = datasetModelIdMap.get(id);
      if (modelId) {
        distinctModels.add(modelId);
        if (distinctModels.size >= 2) return true;
      }
    }
    return false;
  });
};

/**
 * 为静态绑定多 Embedding 知识库且未显式开启重排的节点/工具补录全局系统默认 Rerank 到应用资源快照：
 * 1. 仅当存在静态 >=2 库非全文节点或工具配置时才批量窄投影查询 1 次知识库索引模型；
 * 2. 确认同一节点/工具配置内确有 >=2 种不同 Embedding 模型后，严格读取全局系统默认 Rerank（不回退次选模型）；
 * 3. `requireAutoRerank = true`（正式发布/调试）：未配置全局默认重排时直接抛配置错误阻断；
 * 4. 只要系统已配置全局默认重排，草稿保存与正式发布均统一提取该依赖，再交由 `resolveAppResourcesByPermission`
 *    按基线区分继承（kept）与新增（added：草稿静默过滤、发布阻断报错），避免协作者自动保存误删已继承的默认重排授权。
 */
const extractAutoRerankResources = async ({
  nodes = [],
  extraDatasetGroups = [],
  teamId,
  tmbId,
  isRoot = false,
  modelHandle,
  authorizedIds,
  requireAutoRerank = false
}: {
  nodes?: readonly unknown[];
  extraDatasetGroups?: readonly string[][];
  teamId?: string;
  tmbId?: string;
  isRoot?: boolean;
  modelHandle?: ModelHandle;
  authorizedIds?: ReadonlySet<string>;
  requireAutoRerank?: boolean;
}): Promise<{ resources: AppResourcesType; autoRerankModelId?: string }> => {
  if (!teamId || (!requireAutoRerank && !authorizedIds && !tmbId && !isRoot)) {
    return { resources: [] };
  }

  const candidateGroups = [...collectAutoRerankDatasetGroups(nodes), ...extraDatasetGroups];
  if (candidateGroups.length === 0) {
    return { resources: [] };
  }

  const resolveHandle = await resolveModelHandleForToolExtraction({ teamId, modelHandle });
  if (!resolveHandle || typeof resolveHandle.getDefaultModelData !== 'function') {
    return { resources: [] };
  }

  const hasCrossEmbeddingGroup = await hasCrossEmbeddingDatasetGroup({
    candidateGroups,
    teamId,
    resolveHandle
  });
  if (!hasCrossEmbeddingGroup) {
    return { resources: [] };
  }

  const defaultRerank = resolveHandle.getDefaultModelData('rerank', { optional: true });
  if (!defaultRerank) {
    if (requireAutoRerank) {
      throw createMultiEmbeddingRerankError('unconfigured');
    }
    return { resources: [] };
  }
  const normalizedDefaultId = normalizeEntityId(defaultRerank.modelId);
  return {
    resources: [{ type: 'model', id: normalizedDefaultId }],
    autoRerankModelId: normalizedDefaultId
  };
};

/**
 * 结合同步节点资源提取与 Agent `selectedTools` 的 `selectLLMModel` / `selectDataset` 异步 schema 提取，
 * 同时为静态跨 Embedding 知识库检索节点与插件/系统工具补录系统默认 Rerank 快照，
 * 并返回暂无法读取详情的候选工具列表，供草稿保存时保守继承未改动的已验证绑定。
 */
export const inspectAppResourcesWithToolModels = async ({
  nodes = [],
  chatConfig,
  teamId,
  tmbId,
  isRoot = false,
  modelHandle,
  authorizedIds,
  onToolDetailError = 'ignore',
  normalizeToolModelConfig = false,
  requireAutoRerank = false,
  resourceKeyCache
}: {
  nodes?: readonly unknown[];
  chatConfig?: AppChatConfigType;
  teamId?: string;
  tmbId?: string;
  isRoot?: boolean;
  modelHandle?: ModelHandle;
  authorizedIds?: ReadonlySet<string>;
  onToolDetailError?: ToolDetailErrorPolicy;
  normalizeToolModelConfig?: boolean;
  /** 为 true（正式发布/调试）时，跨 Embedding 节点缺少全局默认 Rerank 直接抛错阻断。 */
  requireAutoRerank?: boolean;
  resourceKeyCache?: SystemToolResourceKeyCache;
}): Promise<AppResourcesExtractionResult> => {
  const staticResources = extractAppResources({ nodes, chatConfig });
  const {
    resources: selectedToolResources,
    unresolvedToolCandidates,
    selectedToolDatasetGroups
  } = await inspectSelectedToolResources({
    nodes,
    teamId,
    tmbId,
    modelHandle,
    onToolDetailError,
    normalizeToolModelConfig,
    resourceKeyCache
  });
  const { resources: autoRerankResources, autoRerankModelId } = await extractAutoRerankResources({
    nodes,
    extraDatasetGroups: selectedToolDatasetGroups,
    teamId,
    tmbId,
    isRoot,
    modelHandle,
    authorizedIds,
    requireAutoRerank
  });
  const extraResources = [...selectedToolResources, ...autoRerankResources];
  return {
    resources:
      extraResources.length > 0
        ? mergeAppResources([...staticResources, ...extraResources])
        : staticResources,
    unresolvedToolCandidates,
    ...(autoRerankModelId ? { autoRerankModelId } : {})
  };
};

/** 结合同步节点资源提取与 Agent `selectedTools` 的 `selectLLMModel` 异步 schema 提取。 */
export const extractAppResourcesWithToolModels = async ({
  nodes = [],
  chatConfig,
  teamId,
  tmbId,
  isRoot = false,
  modelHandle,
  authorizedIds,
  onToolDetailError = 'ignore',
  normalizeToolModelConfig = false,
  resourceKeyCache
}: {
  nodes?: Array<StoreNodeItemType | RuntimeNodeItemType>;
  chatConfig?: AppChatConfigType;
  teamId?: string;
  tmbId?: string;
  isRoot?: boolean;
  modelHandle?: ModelHandle;
  authorizedIds?: ReadonlySet<string>;
  onToolDetailError?: ToolDetailErrorPolicy;
  normalizeToolModelConfig?: boolean;
  resourceKeyCache?: SystemToolResourceKeyCache;
}): Promise<AppResourcesType> => {
  const { resources } = await inspectAppResourcesWithToolModels({
    nodes,
    chatConfig,
    teamId,
    tmbId,
    isRoot,
    modelHandle,
    authorizedIds,
    onToolDetailError,
    normalizeToolModelConfig,
    resourceKeyCache
  });
  return resources;
};

/**
 * 在草稿保存降级场景下，仅保留可以确认与上一版草稿完全未变且已在基线中验证过的模型与知识库绑定：
 * 1. 上一版草稿中存在同一 `(toolId, detailSource, version)` 的工具；
 * 2. 同一配置键在当前节点与上一版草稿中均非 `agentGenerated`，且规范化后的资源 ID 已存在于上一版草稿对应配置键中；
 * 3. 该资源已存在于上一版草稿的已验证基线中。
 */
const resolvePreservedUnresolvedToolResources = async ({
  unresolvedToolCandidates,
  draftNodes,
  baseline,
  teamId,
  modelHandle
}: {
  unresolvedToolCandidates: UnresolvedToolResourceCandidate[];
  draftNodes: readonly unknown[];
  baseline: AppResourcesType;
  teamId?: string;
  modelHandle?: ModelHandle;
}): Promise<AppResourcesType> => {
  if (unresolvedToolCandidates.length === 0 || baseline.length === 0) return [];

  const baselineModelIds = new Set(
    baseline
      .filter((resource) => resource.type === 'model')
      .map((resource) => normalizeEntityId(resource.id.trim()))
  );
  const baselineDatasetIds = new Set(
    baseline
      .filter((resource) => resource.type === 'dataset')
      .map((resource) => normalizeEntityId(resource.id.trim()))
  );
  if (baselineModelIds.size === 0 && baselineDatasetIds.size === 0) return [];

  const draftCandidates = collectSelectedToolResourceCandidates({
    nodes: draftNodes,
    teamId
  });
  if (draftCandidates.length === 0) return [];

  const resolveHandle = await resolveModelHandleForToolExtraction({ teamId, modelHandle });
  const resolveModelId = createModelIdResolver(resolveHandle);

  const draftCandidatesByIdentity = new Map<
    string,
    Array<ReturnType<typeof collectManualToolResourceConfigEntries>>
  >();
  for (const draftCandidate of draftCandidates) {
    const identityKey = getToolCandidateIdentityKey(draftCandidate);
    const manualEntries = collectManualToolResourceConfigEntries({
      candidate: draftCandidate,
      resolveModelId
    });
    if (manualEntries.models.size === 0 && manualEntries.datasets.size === 0) continue;

    const group = draftCandidatesByIdentity.get(identityKey);
    if (group) {
      group.push(manualEntries);
    } else {
      draftCandidatesByIdentity.set(identityKey, [manualEntries]);
    }
  }

  const preserved: AppResource[] = [];
  const preservedDatasetGroups: string[][] = [];
  for (const candidate of unresolvedToolCandidates) {
    const draftGroups = draftCandidatesByIdentity.get(getToolCandidateIdentityKey(candidate));
    if (!draftGroups?.length) continue;

    const currentEntries = collectManualToolResourceConfigEntries({
      candidate,
      resolveModelId
    });
    for (const [key, modelId] of currentEntries.models) {
      const normalizedModelId = normalizeEntityId(modelId);
      if (!baselineModelIds.has(normalizedModelId)) continue;
      if (
        draftGroups.some((draftEntries) => {
          const draftModelId = draftEntries.models.get(key);
          return (
            draftModelId !== undefined && normalizeEntityId(draftModelId) === normalizedModelId
          );
        })
      ) {
        preserved.push({ type: 'model', id: normalizedModelId });
      }
    }
    for (const [key, datasetIds] of currentEntries.datasets) {
      for (const datasetId of datasetIds) {
        const normalizedDatasetId = normalizeEntityId(datasetId);
        if (!baselineDatasetIds.has(normalizedDatasetId)) continue;
        if (
          draftGroups.some((draftEntries) =>
            draftEntries.datasets
              .get(key)
              ?.some((draftId) => normalizeEntityId(draftId) === normalizedDatasetId)
          )
        ) {
          preserved.push({ type: 'dataset', id: normalizedDatasetId });
        }
      }
      // 同一工具、同一版本、同一配置键内若保留了 >=2 个未变的已授权手动知识库，记录为独立候选库组供异构自动重排判定，
      // 绝不跨配置键或跨工具实例拼组。
      for (const draftEntries of draftGroups) {
        const draftKeyIds = draftEntries.datasets.get(key);
        if (!draftKeyIds?.length) continue;
        const draftKeyIdSet = new Set(draftKeyIds.map((draftId) => normalizeEntityId(draftId)));
        const matchedInSameKey = Array.from(
          new Set(
            datasetIds
              .map((datasetId) => normalizeEntityId(datasetId))
              .filter((id) => baselineDatasetIds.has(id) && draftKeyIdSet.has(id))
          )
        );
        if (matchedInSameKey.length >= 2) {
          preservedDatasetGroups.push(matchedInSameKey);
          break;
        }
      }
    }
  }

  // 工具详情临时不可用时，仅当未变的手动库组仍为跨 Embedding 且基线已授权全局默认重排模型，才保守继承该默认重排模型。
  if (
    preservedDatasetGroups.length > 0 &&
    teamId &&
    resolveHandle &&
    typeof resolveHandle.getDefaultModelData === 'function'
  ) {
    const defaultRerank = resolveHandle.getDefaultModelData('rerank', { optional: true });
    if (defaultRerank) {
      const normalizedDefaultId = normalizeEntityId(defaultRerank.modelId);
      if (
        baselineModelIds.has(normalizedDefaultId) &&
        (await hasCrossEmbeddingDatasetGroup({
          candidateGroups: preservedDatasetGroups,
          teamId,
          resolveHandle
        }))
      ) {
        preserved.push({ type: 'model', id: normalizedDefaultId });
      }
    }
  }

  return mergeAppResources(preserved);
};

const resolveBaselineFromDraft = async ({
  appId,
  draft,
  teamId,
  tx,
  isRoot = false,
  modelHandle
}: {
  appId: string;
  draft: AppDraftResourceSource | null;
  teamId?: string;
  tx?: DbSession;
  isRoot?: boolean;
  modelHandle?: ModelHandle;
}): Promise<AppResourcesType> => {
  if (!draft) return [];
  if (Array.isArray(draft.resources)) {
    const parsed = AppResourcesSchema.safeParse(draft.resources);
    return parsed.success ? mergeAppResources(parsed.data) : [];
  }

  const decodedNodes = decodeToolSetNodesFromStorage(draft.nodes);
  const storedResources = resolveStoredAppResources({
    resources: draft.resources,
    nodes: decodedNodes,
    chatConfig: draft.chatConfig,
    resourceRefs: draft.resourceRefs
  });
  const selectedToolResources = await extractSelectedToolResources({
    nodes: decodedNodes,
    teamId,
    modelHandle,
    onToolDetailError: 'ignore'
  });
  const resources =
    selectedToolResources.length > 0
      ? mergeAppResources([...storedResources, ...selectedToolResources])
      : storedResources;
  if (resources.length === 0) return [];

  const tmbId = await injectRepo(AppRepoToken).findTmbIdById({
    id: appId,
    tx
  });
  if (!tmbId) return [];
  return filterAuthorizedAppResources({
    resources,
    tmbId,
    teamId,
    isRoot,
    modelHandle
  });
};

/**
 * 读取应用草稿授权基线。合法快照直接沿用；非法数组按空基线处理，避免提升未授权引用。
 * 历史缺字段记录先提取资源，再按应用所有者权限过滤；事务重试会重新读取版本与所有者。
 */
export const getAppDraftResourceBaseline = async ({
  appId,
  teamId,
  tx,
  draftVersion,
  isRoot = false,
  modelHandle
}: {
  appId: string;
  teamId?: string;
  tx?: DbSession;
  /** 同一事务内已读取的目标应用草稿；null 表示确认无草稿。 */
  draftVersion?: AppDraftResourceSource | null;
  isRoot?: boolean;
  modelHandle?: ModelHandle;
}): Promise<AppResourcesType> => {
  if (draftVersion && String(draftVersion.appId).toLowerCase() !== appId.toLowerCase()) {
    throw new Error('Draft version belongs to another app');
  }
  const draft: AppDraftResourceSource | null =
    draftVersion === undefined ? await getAppDraftVersion(appId, tx) : draftVersion;
  return resolveBaselineFromDraft({
    appId,
    draft,
    teamId,
    tx,
    isRoot,
    modelHandle
  });
};

/**
 * 全部资源必须属于目标团队，系统模型和系统 Skill 除外；仅新增资源重新检查成员 ACL。
 * 保存/自动保存不阻断无权限新增；发布和 Test/Debug 通过 blockOnUnauthorized 阻断。
 * 历史未迁移草稿（缺失 resources 字段）统一按所属应用的所有者 app.tmbId 过滤基线。
 */
export const resolveAppResourcesByPermission = async ({
  appId,
  extracted,
  unresolvedToolCandidates,
  autoRerankModelId,
  tmbId,
  teamId,
  isRoot = false,
  blockOnUnauthorized,
  modelHandle,
  tx,
  draftVersion
}: {
  appId: string;
  extracted: AppResource[];
  /** 提取阶段暂无法读取工具详情的 Agent 工具候选，仅用于草稿降级时保留可确认未变的已验证基线绑定。 */
  unresolvedToolCandidates?: UnresolvedToolResourceCandidate[];
  /** 若本次提取因跨 Embedding 自动补录了全局默认重排模型，传入其规范化 modelId 供无权时返回专用提示。 */
  autoRerankModelId?: string;
  tmbId: string;
  teamId?: string;
  isRoot?: boolean;
  blockOnUnauthorized: boolean;
  /** 调用方已读取的团队模型目录；不传时按需读取。 */
  modelHandle?: ModelHandle;
  tx?: DbSession;
  draftVersion?: AppDraftResourceSource | null;
}) => {
  if (draftVersion && String(draftVersion.appId).toLowerCase() !== appId.toLowerCase()) {
    throw new Error('Draft version belongs to another app');
  }
  const resolvedDraft: AppDraftResourceSource | null =
    draftVersion === undefined ? await getAppDraftVersion(appId, tx) : draftVersion;
  const baseline = await resolveBaselineFromDraft({
    appId,
    draft: resolvedDraft,
    teamId,
    tx,
    isRoot,
    modelHandle
  });
  // 工具详情暂不可用时，仅保守继承与上一版草稿完全未变且已验证的模型与知识库绑定，避免降级草稿覆盖丢失基线。
  const preservedUnresolvedResources =
    !blockOnUnauthorized && unresolvedToolCandidates?.length && resolvedDraft
      ? await resolvePreservedUnresolvedToolResources({
          unresolvedToolCandidates,
          draftNodes: decodeToolSetNodesFromStorage(resolvedDraft.nodes),
          baseline,
          teamId,
          modelHandle
        })
      : [];
  const effectiveExtracted =
    preservedUnresolvedResources.length > 0
      ? mergeAppResources([...extracted, ...preservedUnresolvedResources])
      : extracted;
  const { kept, added } = splitExtractedAppResources({ extracted: effectiveExtracted, baseline });
  // 快照只继承资源 ACL，不继承跨团队权限；旧快照也必须核对归属。
  const outOfTeam = kept.length
    ? await getAppResourcesOutsideTeam({
        resources: kept,
        teamId: teamId ?? (await getTmbInfoByTmbId({ tmbId, allowPendingLeave: true })).teamId,
        modelHandle,
        tx
      })
    : [];
  if (blockOnUnauthorized && outOfTeam[0]) throw outOfTeam[0].error;
  const deniedKeys = new Set(outOfTeam.map(({ resource }) => getAppResourceKey(resource)));
  const scopedKept = kept.filter((resource) => !deniedKeys.has(getAppResourceKey(resource)));
  if (added.length === 0) return mergeAppResources(scopedKept);

  if (blockOnUnauthorized) {
    const unauthorized = await getUnauthorizedAppResources({
      resources: added,
      tmbId,
      teamId,
      isRoot,
      modelHandle
    });
    if (unauthorized.length > 0) {
      const normalizedAutoRerankId = autoRerankModelId
        ? normalizeEntityId(autoRerankModelId)
        : undefined;
      const firstNonAutoRerank = normalizedAutoRerankId
        ? unauthorized.find(
            ({ resource }) =>
              !(
                resource.type === 'model' &&
                normalizeEntityId(resource.id) === normalizedAutoRerankId
              )
          )
        : unauthorized[0];
      if (firstNonAutoRerank) {
        throw firstNonAutoRerank.error;
      }
      const autoRerankFailure = unauthorized[0];
      const isModelAuthError =
        autoRerankFailure.error === ERROR_ENUM.unAuthModel ||
        autoRerankFailure.error === ModelErrEnum.unAuthModel ||
        (autoRerankFailure.error instanceof UserError &&
          autoRerankFailure.error.message === ModelErrEnum.unAuthModel);
      if (isModelAuthError) {
        throw createMultiEmbeddingRerankError('unauthorized');
      }
      throw autoRerankFailure.error;
    }
    return mergeAppResources([...scopedKept, ...added]);
  }

  const authorizedAdded = await filterAuthorizedAppResources({
    resources: added,
    tmbId,
    teamId,
    isRoot,
    modelHandle
  });
  return mergeAppResources([...scopedKept, ...authorizedAdded]);
};

/**
 * 校验独立辅助调用点（如问题引导、TTS 音频生成）使用的模型资源。
 * - 目标为 App：与工作流资源同一条链路，先查应用快照，再按身份决定是否允许成员鉴权兜底。
 *   1. 命中当前正式 Version 快照直接放行（正式对话、外链、API Key 共用）；
 *   2. 未命中时，只有登录成员（authType=token，唯一能进入 Test/Debug 的身份）继续走调试链路：
 *      草稿快照基线内的模型放行，相对草稿新增的模型按成员 `use` 权限阻断校验，
 *      与 chatTest/debug 中知识库等资源的 `resolveAppResourcesByPermission` 规则一致；
 *   3. 外链 / API Key 只能使用正式版本，未命中直接拒绝。
 * - 非 App（skillEdit、chatAgentHelper）：只有登录成员能进入，直接按成员 `use` 权限校验。
 * 模型类型与启用状态由调用方的 `getModelData` 校验；调用方必须传入读取模型时使用的 handle，避免重复读取目录。
 */
export const authTargetModelResource = async ({
  targetType,
  targetId,
  modelId,
  teamId,
  tmbId,
  isRoot,
  authType,
  handle,
  resources
}: {
  targetType: ChatSourceTypeEnum;
  targetId?: string;
  modelId: string;
  teamId: string;
  tmbId: string;
  isRoot: boolean;
  /** 本次请求身份类型；只有 token 允许走草稿快照与成员鉴权兜底。 */
  authType?: `${AuthUserTypeEnum}`;
  handle: ModelHandle;
  /** App 正式版本资源快照；调用方已读取版本时传入，避免重复查询。 */
  resources?: AppResourcesType;
}) => {
  if (targetType === ChatSourceTypeEnum.app && targetId) {
    const modelResource: AppResource = { type: 'model', id: modelId };
    const published = resources ?? (await getAppLatestVersion(targetId)).resources;
    if (hasAppResource({ resources: published, resource: modelResource })) return;

    if (authType !== AuthUserTypeEnum.token) {
      throw new UserError(ModelErrEnum.unAuthModel);
    }
    await resolveAppResourcesByPermission({
      appId: targetId,
      extracted: [modelResource],
      tmbId,
      teamId,
      isRoot,
      blockOnUnauthorized: true,
      modelHandle: handle
    });
    return;
  }
  await assertAuthModels({
    actor: { teamId, tmbId, isRoot },
    modelIds: [modelId],
    action: 'use',
    handle
  });
};

/**
 * 为应用调试准备资源快照：规范化模型引用后，校验相对草稿基线新增的资源。
 * 1. 规范化工作流模型引用与字段（formatModels）；
 * 2. 静态提取工作流节点与配置声明的资源快照（extractAppResources）；
 * 返回通过校验的资源列表；运行上下文由调用方在 Workflow 入口创建。
 */
export const prepareAppWorkflowResources = async ({
  appId,
  nodes,
  chatConfig,
  teamId,
  tmbId,
  isRoot = false
}: {
  appId: string;
  nodes?: Array<StoreNodeItemType | RuntimeNodeItemType>;
  chatConfig?: AppChatConfigType;
  teamId: string;
  tmbId: string;
  isRoot?: boolean;
}) => {
  const modelHandle = await getTeamModelHandle({ teamId });
  const authorizedIds = await getAuthorizedModelIds({
    actor: { teamId, tmbId, isRoot },
    handle: modelHandle
  });
  formatModels({
    nodes: nodes as StoreNodeItemType[] | undefined,
    chatConfig,
    models: modelHandle.getActiveModels(),
    defaultModelIds: modelHandle.getDefaultModelIds(authorizedIds),
    modelReferencePolicy: 'preserve'
  });
  const { resources: extractedResources, autoRerankModelId } =
    await inspectAppResourcesWithToolModels({
      nodes,
      chatConfig,
      teamId,
      tmbId,
      isRoot,
      modelHandle,
      authorizedIds,
      onToolDetailError: 'throw',
      normalizeToolModelConfig: true,
      requireAutoRerank: true
    });
  return resolveAppResourcesByPermission({
    appId,
    extracted: extractedResources,
    autoRerankModelId,
    tmbId,
    teamId,
    isRoot,
    blockOnUnauthorized: true,
    modelHandle
  });
};
