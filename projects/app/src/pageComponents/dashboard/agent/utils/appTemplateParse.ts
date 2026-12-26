import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getAppType, getDefaultAppForm } from '@fastgpt/global/core/app/utils';
import {
  AppFormEditFormV1ReadSchema,
  type AppFormEditFormType
} from '@fastgpt/global/core/app/formEdit/type';
import { ReasoningEffortLevelReadSchema } from '@fastgpt/global/core/ai/model/schema';
import { parseAiChatQuoteRole } from '@fastgpt/global/core/workflow/template/system/aiChat/type';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type { StoreEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { WorkflowReferenceSnapshot } from '@fastgpt/global/core/workflow/type/io';
import type { AppChatConfigType, AppTemplateSchemaType } from '@fastgpt/global/core/app/type';
import { form2AppWorkflow } from '@/pageComponents/app/detail/Edit/SimpleApp/utils';
import { validateAgentImportWorkflow } from '@/pageComponents/app/detail/Edit/ChatAgent/utils';
import { filterWorkflowEdgesWithExistingNodes } from '@fastgpt/global/common/workflow/connection';
import { isLegacyVariableUpdateVersion } from '@fastgpt/global/core/workflow/migration/legacy/variableUpdate';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import { formatModels } from '@fastgpt/global/common/workflow/model/format';
import type { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

export type JsonImportModalScene = 'agent' | 'tool';

type ImportWorkflowConfig = {
  nodes: StoreNodeItemType[];
  edges: StoreEdgeItemType[];
  chatConfig?: AppChatConfigType;
  referenceSnapshots?: WorkflowReferenceSnapshot[];
};

const supportedImportAppTypes = [
  AppTypeEnum.simple,
  AppTypeEnum.chatAgent,
  AppTypeEnum.workflow,
  AppTypeEnum.workflowTool
] as const;

type SupportedImportAppType = (typeof supportedImportAppTypes)[number];
type WorkflowImportAppType = Exclude<SupportedImportAppType, AppTypeEnum.simple>;

const workflowImportEntryNodeTypes = {
  [AppTypeEnum.workflow]: FlowNodeTypeEnum.workflowStart,
  [AppTypeEnum.workflowTool]: FlowNodeTypeEnum.pluginInput
};

type ParsedImportConfig = {
  workflow: ImportWorkflowConfig;
  appType: SupportedImportAppType;
};

type ParseAppImportConfigOptions = {
  config: unknown;
  t: any;
  resolveScene?: JsonImportModalScene;
  allowedAppTypes?: readonly SupportedImportAppType[];
  expectedAppType?: SupportedImportAppType;
  migrateWorkflow?: boolean;
  models?: Parameters<typeof formatModels>[0]['models'];
  /** 传入 models 时必须同时确认目录已成功加载，避免失败后的空数组清空导入引用。 */
  modelCatalogLoaded?: boolean;
  defaultModelIds?: Partial<Record<ModelTypeEnum, string>>;
  modelReferencePolicy?: 'preserve' | 'fallback' | 'validate' | 'import';
};

const dashboardImportAppTypesByScene: Record<
  JsonImportModalScene,
  readonly SupportedImportAppType[]
> = {
  agent: [AppTypeEnum.simple, AppTypeEnum.chatAgent, AppTypeEnum.workflow],
  tool: [AppTypeEnum.workflowTool]
};

const isSupportedImportAppType = (
  type: unknown
): type is (typeof supportedImportAppTypes)[number] =>
  supportedImportAppTypes.includes(type as (typeof supportedImportAppTypes)[number]);

const importAppTypeAliasMap: Record<string, SupportedImportAppType> = {
  workflowTool: AppTypeEnum.workflowTool
};

const normalizeImportAppType = (type: unknown): SupportedImportAppType | '' => {
  if (isSupportedImportAppType(type)) return type;
  if (typeof type === 'string') return importAppTypeAliasMap[type] || '';
  return '';
};

export const isDashboardImportAppTypeAllowed = ({
  appType,
  scene
}: {
  appType: SupportedImportAppType;
  scene: JsonImportModalScene;
}) => dashboardImportAppTypesByScene[scene].includes(appType);

const omitNullishEntries = (record: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(record).filter(([, value]) => value !== null && value !== undefined)
  );

/**
 * 解析模板市场详情中的工作流：简单应用模板先核验核心结构（`aiSettings` 对象与含数组 `datasets` 的 `dataset` 对象），
 * 再用 `getDefaultAppForm()` 补齐历史/社区模板可安全缺省的默认值并将 `null` 归一化为 `undefined`，
 * 最后经 `AppFormEditFormV1ReadSchema` 校验并转换为完整工作流；校验失败直接抛错终止创建，避免写入空节点。
 */
export function resolveTemplateCreateWorkflow(params: {
  type: AppTypeEnum.simple;
  workflow: AppTemplateSchemaType['workflow'] | Record<string, unknown>;
  t: any;
}): AppTemplateSchemaType['workflow'];
export function resolveTemplateCreateWorkflow(params: {
  type: AppTypeEnum | string;
  workflow: AppTemplateSchemaType['workflow'];
  t: any;
}): AppTemplateSchemaType['workflow'];
export function resolveTemplateCreateWorkflow({
  type,
  workflow,
  t
}: {
  type: AppTypeEnum | string;
  workflow: AppTemplateSchemaType['workflow'] | Record<string, unknown>;
  t: any;
}): AppTemplateSchemaType['workflow'] {
  if (type !== AppTypeEnum.simple) {
    return workflow as AppTemplateSchemaType['workflow'];
  }

  const rawWorkflow: unknown = workflow;
  if (
    !isPlainRecord(rawWorkflow) ||
    !isPlainRecord(rawWorkflow.aiSettings) ||
    !isPlainRecord(rawWorkflow.dataset) ||
    !Array.isArray(rawWorkflow.dataset.datasets)
  ) {
    throw new Error(t('common:create_failed'));
  }

  const defaultForm = getDefaultAppForm();
  const rawChatConfig = rawWorkflow.chatConfig;
  const normalizedChatConfig =
    rawChatConfig === undefined || rawChatConfig === null
      ? defaultForm.chatConfig
      : isPlainRecord(rawChatConfig)
        ? { ...defaultForm.chatConfig, ...omitNullishEntries(rawChatConfig) }
        : rawChatConfig;

  const normalizedWorkflow = {
    aiSettings: {
      ...defaultForm.aiSettings,
      ...omitNullishEntries(rawWorkflow.aiSettings),
      // aiChatReasoningEffort 的显式 null 表示“跟随模型默认”，不能被 omitNullishEntries 抹为 undefined，交由 ReadSchema 统一处理。
      ...('aiChatReasoningEffort' in rawWorkflow.aiSettings
        ? { aiChatReasoningEffort: rawWorkflow.aiSettings.aiChatReasoningEffort }
        : {})
    },
    dataset: {
      ...defaultForm.dataset,
      ...omitNullishEntries(rawWorkflow.dataset)
    },
    selectedTools: rawWorkflow.selectedTools ?? defaultForm.selectedTools,
    selectedAgentSkills: rawWorkflow.selectedAgentSkills ?? defaultForm.selectedAgentSkills,
    chatConfig: normalizedChatConfig
  };

  const parsed = AppFormEditFormV1ReadSchema.safeParse(normalizedWorkflow);
  if (!parsed.success) {
    throw new Error(t('common:create_failed'));
  }

  return form2AppWorkflow(parsed.data, t);
}

/**
 * 归一化 simple 应用表单配置。
 *
 * 老版本导出的 simple JSON 可能缺少数组或默认字段，这里只补齐表单编辑器
 * 已有默认值；legacy 输入字段交给创建接口的 workflow migration 处理。
 */
export const normalizeSimpleImportForm = (config: Record<string, unknown>) => {
  const { type: _type, name: _name, intro: _intro, ...formConfig } = config;
  const defaultForm = getDefaultAppForm();
  const rawAiSettings = (config.aiSettings as Record<string, unknown> | undefined) || {};
  /** @deprecated 兼容旧简易应用模板的引用角色。 */
  const aiChatQuoteRole = parseAiChatQuoteRole(rawAiSettings.aiChatQuoteRole);
  const aiChatReasoningEffort = ReasoningEffortLevelReadSchema.parse(
    rawAiSettings.aiChatReasoningEffort
  );
  const {
    aiChatQuoteRole: _ignoredQuoteRole,
    aiChatReasoningEffort: _ignoredReasoningEffort,
    // 内部编辑器保留键仅允许由已持久化工作流派生，外部导入 JSON 一律剔除防止注入脏值。
    rawAiChatReasoningEffort: _ignoredRawReasoningEffort,
    rawQuoteInputs: _ignoredQuoteInputs,
    ...restAiSettings
  } = rawAiSettings;
  const form = {
    ...defaultForm,
    ...formConfig,
    aiSettings: {
      ...defaultForm.aiSettings,
      ...restAiSettings,
      ...(aiChatQuoteRole !== undefined ? { aiChatQuoteRole } : {}),
      ...(aiChatReasoningEffort !== undefined ? { aiChatReasoningEffort } : {})
    },
    dataset: {
      ...defaultForm.dataset,
      ...((config.dataset as Record<string, unknown> | undefined) || {})
    },
    selectedTools: Array.isArray(config.selectedTools) ? config.selectedTools : [],
    selectedAgentSkills: Array.isArray(config.selectedAgentSkills)
      ? config.selectedAgentSkills
      : [],
    chatConfig: {
      ...defaultForm.chatConfig,
      ...((config.chatConfig as Record<string, unknown> | undefined) || {})
    }
  };

  return form as AppFormEditFormType;
};

const assertImportConfigObject = (config: unknown, t: any): Record<string, unknown> => {
  if (!config || typeof config !== 'object') {
    throw new Error(t('app:type_not_recognized'));
  }

  return config as Record<string, unknown>;
};

export const resolveImportAppType = (
  config: Record<string, unknown>,
  scene?: JsonImportModalScene
) => {
  const metaType = config.type;

  if (metaType !== undefined) {
    const appType = normalizeImportAppType(metaType);
    if (!appType) {
      return '';
    }

    return appType;
  }

  if ('nodes' in config && !Array.isArray(config.nodes)) {
    return '';
  }

  if (Array.isArray(config.nodes)) {
    const hasPluginInputNode = config.nodes.some(
      (node) =>
        !!node &&
        typeof node === 'object' &&
        (node as { flowNodeType?: unknown }).flowNodeType === 'pluginInput'
    );
    const hasWorkflowStartNode = config.nodes.some(
      (node) =>
        !!node &&
        typeof node === 'object' &&
        (node as { flowNodeType?: unknown }).flowNodeType === 'workflowStart'
    );

    if (scene === 'tool' && hasPluginInputNode) return AppTypeEnum.workflowTool;
    if (scene === 'agent' && hasWorkflowStartNode) return AppTypeEnum.workflow;
  }

  try {
    return getAppType(config as any);
  } catch {
    return '';
  }
};

const assertImportAppTypeAllowed = ({
  appType,
  allowedAppTypes,
  expectedAppType,
  t
}: {
  appType: SupportedImportAppType;
  allowedAppTypes?: readonly SupportedImportAppType[];
  expectedAppType?: SupportedImportAppType;
  t: any;
}) => {
  if (expectedAppType && appType !== expectedAppType) {
    throw new Error(t('app:type_not_recognized'));
  }

  if (allowedAppTypes && !allowedAppTypes.includes(appType)) {
    throw new Error(t('app:type_not_recognized'));
  }
};

const parseSimpleImportWorkflow = ({
  config,
  t
}: {
  config: Record<string, unknown>;
  t: any;
}): ImportWorkflowConfig => {
  if (
    !config.aiSettings ||
    typeof config.aiSettings !== 'object' ||
    Array.isArray(config.aiSettings)
  ) {
    throw new Error(t('app:type_not_recognized'));
  }

  /** @deprecated 兼容旧简易应用模板的引用角色。 */
  const rawQuoteRole = (config.aiSettings as Record<string, unknown>).aiChatQuoteRole;
  if (rawQuoteRole !== undefined && parseAiChatQuoteRole(rawQuoteRole) === undefined) {
    throw new Error(t('app:type_not_recognized'));
  }

  const form = normalizeSimpleImportForm(config);
  const workflow = form2AppWorkflow(form, t);

  return workflow;
};

const parseWorkflowLikeImportConfig = async ({
  config,
  appType,
  migrateWorkflow,
  t
}: {
  config: Record<string, unknown>;
  appType: WorkflowImportAppType;
  migrateWorkflow: boolean;
  t: any;
}): Promise<ImportWorkflowConfig> => {
  const { nodes } = config;
  if (
    !Array.isArray(nodes) ||
    (appType !== AppTypeEnum.chatAgent &&
      !nodes.some(
        (node) => isPlainRecord(node) && node.flowNodeType === workflowImportEntryNodeTypes[appType]
      ))
  ) {
    throw new Error(t('app:type_not_recognized'));
  }

  const workflow = {
    nodes,
    edges: Array.isArray(config.edges) ? config.edges : [],
    chatConfig: config.chatConfig ?? {},
    ...(Array.isArray(config.referenceSnapshots)
      ? { referenceSnapshots: config.referenceSnapshots }
      : {})
  };

  // 仅识别导入包显式提供的源端版本，节点 version 和应用 version 都不是产品版本。
  const sourceVersion = isLegacyVariableUpdateVersion(config.sourceVersion)
    ? config.sourceVersion
    : undefined;
  if (migrateWorkflow || appType === AppTypeEnum.chatAgent || sourceVersion) {
    const migrated = migrateWorkflowToCurrent(workflow, { sourceVersion });
    if (appType === AppTypeEnum.chatAgent) validateAgentImportWorkflow(migrated, t);
    return migrated;
  }

  // 历史工作流和工具仍由创建接口迁移，保留原始字段。
  return workflow as ImportWorkflowConfig;
};

/**
 * 统一解析导入 JSON。
 *
 * 这个入口只处理通用导入流程：识别导入类型、应用调用方约束、按类型解析为
 * workflow 数据。工作台导入和详情页导入只负责传入不同约束，避免把场景规则
 * 和结构解析散落在多个入口里。
 */
export const parseAppImportConfig = async ({
  config,
  t,
  resolveScene,
  allowedAppTypes,
  expectedAppType,
  migrateWorkflow = false,
  models,
  modelCatalogLoaded,
  defaultModelIds,
  modelReferencePolicy
}: ParseAppImportConfigOptions): Promise<ParsedImportConfig> => {
  if (models !== undefined && modelCatalogLoaded !== true) {
    throw new Error(t('common:model_catalog_load_failed'));
  }

  const importConfig = assertImportConfigObject(config, t);
  const appType = resolveImportAppType(importConfig, resolveScene);

  if (!appType) {
    throw new Error(t('app:type_not_recognized'));
  }

  assertImportAppTypeAllowed({ appType, allowedAppTypes, expectedAppType, t });

  const workflow =
    appType === AppTypeEnum.simple
      ? parseSimpleImportWorkflow({ config: importConfig, t })
      : await parseWorkflowLikeImportConfig({
          config: importConfig,
          appType,
          migrateWorkflow,
          t
        });

  // 空目录无法证明导入引用无效，保留源配置，避免把暂时无法解析误判为应清空。
  if (models?.length) {
    formatModels({
      nodes: workflow.nodes,
      chatConfig: workflow.chatConfig,
      models,
      defaultModelIds,
      modelReferencePolicy: modelReferencePolicy ?? 'import'
    });
  }

  return {
    workflow,
    appType
  };
};

/**
 * 解析工作台 JSON 导入配置。
 *
 * 顶层 `type` 存在时按导出元信息校验业务结构；无 `type` 时回退
 * 现有 `getAppType` 结构识别逻辑，以兼容老版本导出 JSON。V2 文件在前端校验图并迁移，
 * 历史工作流继续由创建接口统一迁移。
 */
export const parseDashboardImportConfig = async ({
  config,
  scene,
  t,
  models,
  modelCatalogLoaded
}: {
  config: unknown;
  scene: JsonImportModalScene;
  t: any;
  models?: Array<{ modelId: string; model: string; type: ModelTypeEnum }>;
  modelCatalogLoaded?: boolean;
}): Promise<ParsedImportConfig> => {
  const result = await parseAppImportConfig({
    config,
    t,
    resolveScene: scene,
    allowedAppTypes: dashboardImportAppTypesByScene[scene],
    migrateWorkflow: false,
    models,
    modelCatalogLoaded
  });
  const { workflow, appType } = result;
  // 保留无效结构供创建接口拒绝，只清理端点 ID 合法但对应节点已不存在的边。
  if (
    (appType === AppTypeEnum.workflow || appType === AppTypeEnum.workflowTool) &&
    workflow.nodes.every((node) => typeof node?.nodeId === 'string') &&
    workflow.edges.every(
      (edge) => typeof edge?.source === 'string' && typeof edge?.target === 'string'
    )
  ) {
    workflow.edges = filterWorkflowEdgesWithExistingNodes(workflow);
  }
  return result;
};

/**
 * 解析应用详情内的 JSON 导入配置。
 *
 * 详情页导入只允许覆盖当前应用同类型的编排配置，避免普通工作流与插件工作流
 * 互相导入后缺少各自的入口节点。导出的 `name`、`intro` 等应用元信息只用于
 * 工作台新建应用，详情内导入时会忽略。
 */
export const parseWorkflowImportConfig = async ({
  config,
  appType: expectedAppType = AppTypeEnum.workflow,
  t,
  models,
  modelCatalogLoaded,
  defaultModelIds,
  modelReferencePolicy
}: {
  config: unknown;
  appType?: AppTypeEnum.workflow | AppTypeEnum.workflowTool;
  t: any;
  models?: Array<{ modelId: string; model: string; type: ModelTypeEnum }>;
  modelCatalogLoaded?: boolean;
  defaultModelIds?: Partial<Record<ModelTypeEnum, string>>;
  modelReferencePolicy?: 'preserve' | 'fallback' | 'validate' | 'import';
}): Promise<ImportWorkflowConfig> => {
  const scene: JsonImportModalScene =
    expectedAppType === AppTypeEnum.workflowTool ? 'tool' : 'agent';
  const { workflow } = await parseAppImportConfig({
    config,
    t,
    resolveScene: scene,
    expectedAppType,
    migrateWorkflow: true,
    models,
    modelCatalogLoaded,
    defaultModelIds,
    modelReferencePolicy
  });

  return workflow;
};
