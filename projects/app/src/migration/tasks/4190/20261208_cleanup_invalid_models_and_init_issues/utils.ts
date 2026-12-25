import { extractStaticModelId } from '@fastgpt/global/common/workflow/model/parse';
import { walkWorkflowModelReferences } from '@fastgpt/global/common/workflow/model/walk';
import { type ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import {
  getStaticModelReference,
  type createReferenceModelLookup
} from '@fastgpt/service/core/ai/model/issue';
import {
  inspectAppResourcesWithToolModels,
  resolveSelectedToolModelKeysResolver,
  type SystemToolResourceKeyCache
} from '@fastgpt/service/core/app/resource/service';
import {
  getAppResourceModelIds,
  getLegacySkillIds,
  mergeAppResources
} from '@fastgpt/service/core/app/resource/utils';
import { normalizeAppWorkflow } from '@fastgpt/service/core/app/version/controller';
import { cloneDeep, isEqual } from 'lodash-es';
import { modelMigrationError as errorMessage } from './errors';

export type CatalogModel = {
  modelId: string;
  scope: ModelScopeEnum;
  type: ModelTypeEnum;
  isActive?: boolean;
  isUpcomingDeprecation?: boolean;
  config: { vision?: boolean; audio?: boolean; video?: boolean; voices?: { value?: string }[] };
};

export type MigrationLookup = ReturnType<typeof createReferenceModelLookup<CatalogModel>>;

export type MigrationDefaults = {
  llm: string;
  tts: string;
  ttsVoice: string;
  rerank: string;
  datasetTextLLM: string;
  datasetImageLLM?: string;
};

export type VersionModelSource = Pick<
  AppVersionSchemaType,
  'nodes' | 'edges' | 'chatConfig' | 'referenceSnapshots' | 'resources'
> & { resourceRefs?: unknown };

/** 此类错误可按版本或知识库定位，详情不保存工作流或工具的原始配置。 */
export class MigrationRecordError extends Error {}

export class MissingDefaultModelError extends MigrationRecordError {
  constructor(slot: keyof Omit<MigrationDefaults, 'ttsVoice'>) {
    super(errorMessage('missingDefaultModel', slot));
  }
}

export const getDatasetSlotModelId = (value: unknown) =>
  typeof value === 'string' ? value.trim() || undefined : extractStaticModelId(value);

export const isUsableVlm = (model?: CatalogModel) =>
  model?.type === ModelTypeEnum.llm && model.config.vision === true;

export const isUsableAudio = (model?: CatalogModel) =>
  model?.type === ModelTypeEnum.llm && model.config.audio === true;

export const isUsableVideo = (model?: CatalogModel) =>
  model?.type === ModelTypeEnum.llm && model.config.video === true;

/** 已停用模型仍是有效引用，由 modelIssues 标出。这里只替换缺失、删除和槽位类型不匹配的引用。 */
export const rewriteVersionModelReferences = async ({
  version,
  appType,
  teamId,
  lookup,
  defaults,
  toolModelKeyCache
}: {
  version: VersionModelSource;
  appType?: AppTypeEnum;
  teamId?: string;
  lookup: MigrationLookup;
  defaults: MigrationDefaults;
  toolModelKeyCache: SystemToolResourceKeyCache;
}): Promise<Partial<Pick<VersionModelSource, 'nodes' | 'chatConfig' | 'resources'>>> => {
  const normalize = (source: VersionModelSource) => {
    try {
      return normalizeAppWorkflow(source, appType);
    } catch {
      throw new MigrationRecordError(errorMessage('workflowNormalizationFailed'));
    }
  };
  const normalized = normalize(version);
  const nodes = cloneDeep(version.nodes);
  const chatConfig = cloneDeep(version.chatConfig);
  const { getSelectedToolModelKeys, unresolvedToolIds, unverifiedDebugToolIds } =
    await resolveSelectedToolModelKeysResolver({
      nodes,
      teamId,
      cache: toolModelKeyCache,
      includeNumericValues: true
    });
  if (unresolvedToolIds.length) {
    throw new MigrationRecordError(errorMessage('unresolvedToolModelSlots'));
  }

  const replaceInputValue = (input: FlowNodeInputItemType, modelId: string) => {
    if (
      (input.value === undefined || input.value === null) &&
      input.defaultValue !== undefined &&
      input.defaultValue !== null
    ) {
      input.defaultValue = modelId;
    } else {
      input.value = modelId;
    }
  };

  walkWorkflowModelReferences({
    nodes,
    chatConfig,
    referenceNodes: normalized.nodes,
    getSelectedToolModelKeys,
    includeCustomSelectors: true,
    onReference: ({ source, reference, type, input, config, slot, agentTool }) => {
      const staticReference = getStaticModelReference(reference);
      if (!staticReference || lookup.find(staticReference)?.type === type) return;
      if (type === ModelTypeEnum.stt || type === ModelTypeEnum.embedding) return;
      const target = defaults[type];

      if (source === 'systemInput' && input) input.value = target;
      if (source === 'customSelector' && input) replaceInputValue(input, target);
      if ((source === 'chatConfig' || source === 'legacyConfig') && config) {
        config.modelId = target;
        if (type === ModelTypeEnum.tts) config.voice = defaults.ttsVoice;
      }
      if (source === 'datasetConfig' && config && slot) config[slot.modelIdKey] = target;
      if (source === 'agentToolConfig' && agentTool) {
        const { inputKey, input: toolInput, valueSource } = agentTool;
        if (config && (valueSource === 'config' || Object.hasOwn(config, inputKey))) {
          config[inputKey] = target;
        }
        if (toolInput && valueSource === 'input') replaceInputValue(toolInput, target);
        if (
          toolInput &&
          valueSource === 'config' &&
          toolInput.value !== undefined &&
          toolInput.value !== null
        ) {
          toolInput.value = target;
        }
      }
    }
  });

  const nodesChanged = !isEqual(nodes, version.nodes);
  const chatChanged = !isEqual(chatConfig, version.chatConfig);
  const staleResources = getAppResourceModelIds(version.resources).some(
    (modelId) => !lookup.byId.has(modelId)
  );
  if (!nodesChanged && !chatChanged && !staleResources && version.resources) return {};
  // 未发生模型变更且资源快照完整的版本直接跳过；仅当版本确实需要重算且存在未校验调试工具时再报错阻断。
  if (unverifiedDebugToolIds.length) {
    throw new MigrationRecordError(errorMessage('unresolvedToolModelSlots'));
  }

  // 持久化只改模型字段。提取使用规范化副本，以识别旧版工具 inputs 与系统配置节点中的模型。
  const snapshot =
    nodesChanged || chatChanged ? normalize({ ...version, nodes, chatConfig }) : normalized;
  const { resources: extracted, unresolvedToolCandidates } =
    await inspectAppResourcesWithToolModels({
      nodes: snapshot.nodes,
      chatConfig: snapshot.chatConfig,
      teamId,
      onToolDetailError: 'ignore',
      resourceKeyCache: toolModelKeyCache
    });
  if (
    unresolvedToolCandidates.length > 0 &&
    (!version.resources ||
      unresolvedToolCandidates.some((candidate) =>
        Object.entries(candidate.config).some(
          ([key, value]) =>
            key !== NodeInputKeyEnum.systemInputConfig && Boolean(extractStaticModelId(value))
        )
      ))
  ) {
    throw new MigrationRecordError(errorMessage('unresolvedToolModelSlots'));
  }
  if (getAppResourceModelIds(extracted).some((modelId) => !lookup.byId.has(modelId))) {
    throw new MigrationRecordError(errorMessage('missingWorkflowResourceModel'));
  }
  // 已落库的非模型授权沿用原快照。模型清理不应扩大既有发布版本的非模型授权。
  const resources = version.resources
    ? mergeAppResources([
        ...version.resources.filter(({ type }) => type !== 'model'),
        ...extracted.filter(({ type }) => type === 'model')
      ])
    : mergeAppResources([
        ...extracted,
        ...getLegacySkillIds(version.resourceRefs).map((id) => ({ type: 'skill' as const, id }))
      ]);

  return {
    ...(nodesChanged ? { nodes } : {}),
    ...(chatChanged ? { chatConfig } : {}),
    ...((version.resources || resources.length > 0) && !isEqual(resources, version.resources)
      ? { resources }
      : {})
  };
};
