import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { NumSchema, optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  AppResourceSchema,
  AppResourcesSchema,
  AppResourceTypeSchema,
  type AppResource,
  type AppResourceType
} from '@fastgpt/global/core/app/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { FlowNodeTypeWriteSchema } from '@fastgpt/global/core/workflow/type/node';
import { StoreEdgeItemTypeSchema } from '@fastgpt/global/core/workflow/type/edge';
import {
  WorkflowReferenceSnapshotSchema,
  WorkflowReferenceSnapshotsSchema,
  type WorkflowReferenceSnapshot
} from '@fastgpt/global/core/workflow/type/io';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 应用版本分页查询默认每页条数（与通用分页契约保持一致）。 */
export const DEFAULT_APP_VERSION_PAGE_LIMIT = 20;
/** 应用版本分页查询单页最大条数上限（与 `PaginationPageSizeLimit` 保持一致）。 */
export const MAX_APP_VERSION_PAGE_LIMIT = 500;

/** 非数组普通对象守卫（仅声明 `Record<string, unknown>`，不把未校验结构伪装为业务类型）。 */
const PlainRecordSchema = z.custom<Record<string, unknown>>(isPlainRecord);

/**
 * 历史工作流读路径的原始 `resources` 契约：
 * - 数组形态（含显式空数组 `[]` 与含坏项数组）原样保留为 `unknown[]`，交由 `resolveStoredAppResources`
 *   与 `resolveBaselineFromDraft` 维持「显式空快照」「合法快照」与「非法数组」区分；
 * - 非数组脏值（如字符串/对象/`null`）归一化为 `undefined`，不提前抛 `DbRecordCorruptedError`
 *   也不在批量工作流读取中静默丢行，继续走节点与 `resourceRefs` 回退逻辑。
 */
const StoredResourcesReadSchema = z.preprocess(
  (value) => (Array.isArray(value) ? value : undefined),
  z.array(z.unknown()).optional()
);

/**
 * 在交由共享 `AppResourceSchema` 校验前执行单次读兼容归一化：
 * - 合法整组工具授权（缺省 `data`、`data: {}`、缺省 `toolNames` 或显式空数组 `toolNames: []`）原样放行；
 * - 含脏项的非空 `toolNames` 数组仅在存在至少一个非空字符串子工具名时收敛为可恢复字符串子集；
 * - 显式存在但不可恢复的子工具范围（非对象 `data`、非数组 `toolNames` 或全为脏项/空串的非空数组）不得降级为缺省 `data`，
 *   由 `AppResourceSchema` 拒绝并在外层过滤排除，避免运行时与模型替换将其扩大为整组工具授权。
 */
const normalizeReadableAppResource = (value: unknown): unknown => {
  if (!isPlainRecord(value) || value.type !== 'tool') {
    return value;
  }

  const { data } = value;
  if (data === undefined || !isPlainRecord(data)) {
    return value;
  }

  const { toolNames } = data;
  if (toolNames === undefined || !Array.isArray(toolNames) || toolNames.length === 0) {
    return value;
  }

  const validToolNames = toolNames.filter(
    (name): name is string => typeof name === 'string' && name.length > 0
  );
  if (validToolNames.length === 0) {
    // 显式非空 `toolNames` 数组全部为不可恢复脏项/空串：显式拒绝，防止 `['']` 通过 `z.string()` 后被清空成整组授权。
    return null;
  }

  return {
    ...value,
    data: {
      ...data,
      toolNames: validToolNames
    }
  };
};

const ReadableAppResourceSchema = z.preprocess(normalizeReadableAppResource, AppResourceSchema);

/** 资源快照反查与事务权威重读单一读契约：非数组归一化为 `undefined`，数组逐项经共享 `AppResourceSchema` 保留合法或可恢复 `AppResource`。 */
const ValidatedAppResourcesReadSchema = z.preprocess(
  (value) => (Array.isArray(value) ? value : undefined),
  z
    .array(ReadableAppResourceSchema.optional().catch(undefined))
    .transform((items) => items.filter((item): item is AppResource => item !== undefined))
    .optional()
);

/** 历史 `tmbId` 为物理字符串字段：兼容缺失、`null` 与空串 `''`（v4.8.6 无作者或早期脏记录），归约为 `undefined`。 */
const LegacyOptionalTmbIdReadSchema = z.preprocess(
  (value) => (value === null || value === '' ? undefined : value),
  EntityIdSchema.optional()
);

/**
 * 历史 `referenceSnapshots` 读容错契约（对齐 `ValidatedAppResourcesReadSchema`）：
 * - 缺失、`null` 与非数组脏值归一化为 `undefined`；
 * - 数组逐条复用共享 `WorkflowReferenceSnapshotSchema`，仅丢弃损坏条目并保留有效快照，
 *   避免草稿自动保存继承时把有效历史引用快照一并清空；写路径仍使用完整 `WorkflowReferenceSnapshotsSchema` 强校验。
 */
const TolerantReferenceSnapshotsReadSchema = z.preprocess(
  (value) => (Array.isArray(value) ? value : undefined),
  z
    .array(WorkflowReferenceSnapshotSchema.optional().catch(undefined))
    .transform((items) =>
      items.filter((item): item is WorkflowReferenceSnapshot => item !== undefined)
    )
    .optional()
);

/**
 * AppVersion 领域读模型契约：
 * - `tmbId` 兼容物理 String、历史 ObjectId 以及 v4.8.6 无作者版本（缺省/`null`/空串归约为 `undefined`）；
 * - `nodes` / `edges` / `chatConfig` / `resources` 保留历史原始形态（`unknown[]` / `Record<string, unknown>`），
 *   由现有迁移与资源解析函数（`normalizeAppWorkflow` / `resolveStoredAppResources`）收窄与回退；
 * - `time` / `versionName` / `referenceSnapshots` / `isPublish` / `isAutoSave` / `resourceRefs`
 *   均保留缺省 `undefined` 语义，确保版本回退提取、详情时间回显及列表映射与原行为 1:1 一致。
 */
export const AppVersionReadSchema = z.object({
  _id: EntityIdSchema,
  tmbId: LegacyOptionalTmbIdReadSchema,
  appId: EntityIdSchema,
  time: optionalNullToUndefined(PersistedDateSchema),
  nodes: nullishToDefault(z.array(z.unknown()), () => []),
  edges: nullishToDefault(z.array(z.unknown()), () => []),
  chatConfig: optionalNullToUndefined(PlainRecordSchema),
  referenceSnapshots: TolerantReferenceSnapshotsReadSchema,
  isPublish: optionalNullToUndefined(z.boolean()),
  isAutoSave: optionalNullToUndefined(z.boolean()),
  versionName: optionalNullToUndefined(z.string()),
  resources: StoredResourcesReadSchema,
  /** 历史废弃字段，仍由 `getVersionResourceSnapshot` 在 `resources` 缺失或损坏时读取。 */
  resourceRefs: optionalNullToUndefined(z.unknown())
});
export type AppVersionDTO = z.infer<typeof AppVersionReadSchema>;

/** 版本列表分页接口窄读契约（排除大字段；列表展示需关联作者成员，保留 `tmbId` 必填）。 */
export const AppVersionListItemReadSchema = AppVersionReadSchema.pick({
  _id: true,
  appId: true,
  versionName: true,
  time: true,
  isPublish: true
}).extend({
  tmbId: EntityIdSchema
});
export type AppVersionListItemDTO = z.infer<typeof AppVersionListItemReadSchema>;

/** 仅读取版本 ID 与名称的极窄读契约（供日志版本名回表与工作流工具版本列表复用）。 */
export const AppVersionNameReadSchema = AppVersionReadSchema.pick({
  _id: true,
  versionName: true
});
export type AppVersionNameDTO = z.infer<typeof AppVersionNameReadSchema>;

export const AppVersionListNameReadSchema = AppVersionReadSchema.pick({
  _id: true,
  appId: true,
  versionName: true,
  time: true
});
export type AppVersionListNameDTO = z.infer<typeof AppVersionListNameReadSchema>;

/** 仅读取版本 ID 与资源快照的窄读契约（供写回事务权威重读、模型影响统计与只读资源反查统一复用）。 */
export const AppVersionResourcesReadSchema = z.object({
  _id: EntityIdSchema,
  resources: ValidatedAppResourcesReadSchema
});
export type AppVersionResourcesDTO = z.infer<typeof AppVersionResourcesReadSchema>;

/** 仅读取版本 ID、所属应用与节点列表的窄读契约（供交互节点探测使用）。 */
export const AppVersionNodesReadSchema = AppVersionReadSchema.pick({
  _id: true,
  appId: true,
  nodes: true
});
export type AppVersionNodesDTO = z.infer<typeof AppVersionNodesReadSchema>;

/** 工作流快照窄读契约（供批量发布工作流读取、模型替换回读与自动保存写后回执复用）。 */
export const AppVersionWorkflowReadSchema = AppVersionReadSchema.pick({
  _id: true,
  appId: true,
  nodes: true,
  edges: true,
  chatConfig: true,
  referenceSnapshots: true,
  resources: true
});
export type AppVersionWorkflowDTO = z.infer<typeof AppVersionWorkflowReadSchema>;

/** 数据库无关的资源快照匹配条件（Phase 1A 映射 Mongo `$elemMatch`，Phase 1B 映射 `app_version_resources` 子表）。 */
export const AppVersionResourceMatcherSchema = z.object({
  type: AppResourceTypeSchema,
  ids: z.array(z.string())
});
export type AppVersionResourceMatcher = {
  type: AppResourceType;
  ids: readonly string[];
};

const StoredFlowNodeTypeWriteSchema = z.union([
  FlowNodeTypeWriteSchema,
  z.literal('userGuide'),
  z.literal('pluginConfig'),
  z.literal('lafModule')
]);

/** MCP/HTTP 工具集落库 JSON Schema 字段：兼容运行态对象与 `encode*ToolSetNodesForStorage` 编码后的 JSON 字符串。 */
const StoredToolJsonSchemaWriteSchema = z.union([z.string(), PlainRecordSchema]);

const StoredMcpToolItemWriteSchema = z.looseObject({
  name: z.string(),
  description: z.string().nullish(),
  inputSchema: StoredToolJsonSchemaWriteSchema.nullish()
});

const StoredHttpToolItemWriteSchema = z.looseObject({
  name: z.string(),
  description: z.string().nullish(),
  inputSchema: StoredToolJsonSchemaWriteSchema.nullish(),
  outputSchema: StoredToolJsonSchemaWriteSchema.nullish(),
  requestSchema: StoredToolJsonSchemaWriteSchema.nullish(),
  responseSchema: StoredToolJsonSchemaWriteSchema.nullish(),
  secretSchema: StoredToolJsonSchemaWriteSchema.nullish()
});

const StoredMcpToolSetConfigWriteSchema = z.union([
  z.looseObject({
    toolId: z.string().min(1),
    toolList: z.array(StoredMcpToolItemWriteSchema).optional()
  }),
  z.looseObject({
    url: z.string(),
    headerSecret: PlainRecordSchema.nullish(),
    toolList: z.array(StoredMcpToolItemWriteSchema)
  })
]);

const StoredHttpToolSetConfigWriteSchema = z.union([
  z.looseObject({
    toolId: z.string().min(1),
    toolList: z.array(StoredHttpToolItemWriteSchema).optional()
  }),
  z.looseObject({
    toolList: z.array(StoredHttpToolItemWriteSchema),
    baseUrl: z.string().nullish(),
    apiSchemaUrl: z.string().nullish(),
    apiSchemaStr: z.string().nullish(),
    customHeaders: z.union([z.string(), z.boolean()]).nullish(),
    headerSecret: PlainRecordSchema.nullish()
  })
]);

const StoredNodeToolConfigWriteSchema = z.looseObject({
  mcpToolSet: StoredMcpToolSetConfigWriteSchema.nullish(),
  httpToolSet: StoredHttpToolSetConfigWriteSchema.nullish(),
  mcpTool: PlainRecordSchema.nullish(),
  httpTool: PlainRecordSchema.nullish(),
  systemTool: PlainRecordSchema.nullish(),
  systemToolSet: PlainRecordSchema.nullish()
});

const StoredNodeInputWriteSchema = z.looseObject({
  key: z.string()
});

const StoredNodeOutputWriteSchema = z.looseObject({
  id: z.string().nullish(),
  key: z.string()
});

/**
 * 应用版本节点落库写契约（用于新建、保存与工具集原地更新等新输入写入）：
 * - 按实际落库形态强校验节点骨架（`nodeId`/`name`/`flowNodeType`/`inputs`/`outputs`/`position`/`toolConfig`），
 *   拒绝 `null`、原始值、缺骨架字段及非法节点/工具集配置；
 * - 保留 `encodeMcpToolSetNodesForStorage` / `encodeHttpToolSetNodesForStorage` 产生的字符串 JSON Schema
 *   以及工作流运行态附加字段（`z.looseObject`）。
 */
export const PersistedAppVersionNodeWriteSchema = z
  .looseObject({
    nodeId: z.string().min(1),
    name: z.string(),
    flowNodeType: StoredFlowNodeTypeWriteSchema,
    parentNodeId: z.string().nullish(),
    position: z
      .object({
        x: NumSchema,
        y: NumSchema
      })
      .nullish(),
    inputs: z.array(StoredNodeInputWriteSchema),
    outputs: z.array(StoredNodeOutputWriteSchema),
    toolConfig: StoredNodeToolConfigWriteSchema.nullish()
  })
  .superRefine((node, ctx) => {
    if (
      node.flowNodeType !== FlowNodeTypeEnum.toolSet ||
      !node.toolConfig?.mcpToolSet ||
      !node.toolConfig.httpToolSet
    ) {
      return;
    }

    ctx.addIssue({
      code: 'custom',
      path: ['toolConfig', 'httpToolSet'],
      message: '工具集节点只能配置 MCP 或 HTTP 工具集'
    });
  });
export type PersistedAppVersionNodeWriteInput = z.input<typeof PersistedAppVersionNodeWriteSchema>;

/**
 * 创建应用版本记录写契约（强校验写入成员与落库结构，保留可选字段省略语义）。
 * - 自动保存草稿必须通过 `upsertAutoSave` 写入，普通 `create` 禁止传入 `isAutoSave: true` 以统一双引擎唯一草稿约束。
 */
export const CreateAppVersionWriteSchema = z.object({
  id: EntityIdStringSchema.optional(),
  tmbId: EntityIdStringSchema,
  appId: EntityIdStringSchema,
  time: PersistedDateSchema.optional(),
  nodes: z.array(PersistedAppVersionNodeWriteSchema).optional(),
  edges: z.array(StoreEdgeItemTypeSchema).optional(),
  chatConfig: PlainRecordSchema.optional(),
  referenceSnapshots: WorkflowReferenceSnapshotsSchema.optional(),
  isPublish: z.boolean().optional(),
  isAutoSave: z.literal(false).optional(),
  versionName: z.string().optional(),
  resources: AppResourcesSchema.optional()
});
export type CreateAppVersionWriteInput = z.input<typeof CreateAppVersionWriteSchema>;

/** 编辑器自动保存 / 工作流原地转换 upsert 写契约（省略 `versionName` 时不覆盖已有名称）。 */
export const UpsertAutoSaveAppVersionWriteSchema = z.object({
  tmbId: EntityIdStringSchema,
  appId: EntityIdStringSchema,
  time: PersistedDateSchema.optional(),
  nodes: z.array(PersistedAppVersionNodeWriteSchema),
  edges: z.array(StoreEdgeItemTypeSchema),
  chatConfig: PlainRecordSchema.optional(),
  referenceSnapshots: WorkflowReferenceSnapshotsSchema.optional(),
  versionName: z.string().optional(),
  resources: AppResourcesSchema
});
export type UpsertAutoSaveAppVersionWriteInput = z.input<
  typeof UpsertAutoSaveAppVersionWriteSchema
>;

/** 更新版本名称写契约。 */
export const AppVersionNameWriteSchema = z.string();

/** 原地更新工具集节点与资源快照写契约。 */
export const UpdateAppVersionNodesAndResourcesWriteSchema = z.object({
  nodes: z.array(PersistedAppVersionNodeWriteSchema),
  resources: AppResourcesSchema
});
export type UpdateAppVersionNodesAndResourcesWriteInput = z.input<
  typeof UpdateAppVersionNodesAndResourcesWriteSchema
>;

/**
 * 基于既有发布版本派生新发布版本的写契约（供模型批量替换等存量局部改写路径使用）：
 * - 仅写入本次实际修改的 `nodes`、`chatConfig`、`resources` 及发布元数据（`tmbId` / `versionName` / `time`）；
 * - `edges` 与 `referenceSnapshots` 由仓储在同一事务内从 `sourceVersionId` 原样继承，避免新建连线校验裁切或过滤历史连线；
 * - `nodes` 仅校验数组元素为非数组普通对象，保留未触及的历史节点字段与旧形态，新建严格节点校验继续留给 `CreateAppVersionWriteSchema`。
 */
export const CreateDerivedPublishedAppVersionWriteSchema = z.object({
  sourceVersionId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  appId: EntityIdStringSchema,
  time: PersistedDateSchema.optional(),
  nodes: z.array(PlainRecordSchema),
  chatConfig: PlainRecordSchema.optional(),
  versionName: z.string().optional(),
  resources: AppResourcesSchema
});
export type CreateDerivedPublishedAppVersionWriteInput = z.input<
  typeof CreateDerivedPublishedAppVersionWriteSchema
>;

export type AppVersionRepository = {
  create: (params: { data: CreateAppVersionWriteInput } & DbWriteOptions) => Promise<AppVersionDTO>;
  createDerivedPublishedVersion: (
    params: { data: CreateDerivedPublishedAppVersionWriteInput } & DbWriteOptions
  ) => Promise<string | null>;
  upsertAutoSave: (
    params: { data: UpsertAutoSaveAppVersionWriteInput } & DbWriteOptions
  ) => Promise<AppVersionWorkflowDTO>;
  findByIdAndAppId: (
    params: { id: string; appId: string } & DbReadOptions
  ) => Promise<AppVersionDTO | null>;
  findLatestByAppId: (params: { appId: string } & DbReadOptions) => Promise<AppVersionDTO | null>;
  findLatestPublishedByAppId: (
    params: { appId: string } & DbReadOptions
  ) => Promise<AppVersionDTO | null>;
  findIdByIdAndAppId: (
    params: { id: string; appId: string } & DbReadOptions
  ) => Promise<string | null>;
  findLatestPublishedIdByAppId: (
    params: { appId: string } & DbReadOptions
  ) => Promise<string | null>;
  existsPublishedAfterId: (
    params: { appId: string; afterId: string } & DbReadOptions
  ) => Promise<boolean>;
  findPageByAppId: (
    params: {
      appId: string;
      isPublish?: boolean;
      offset?: number;
      limit?: number;
    } & DbReadOptions
  ) => Promise<{ total: number; list: AppVersionListItemDTO[] }>;
  findNamesByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<AppVersionNameDTO[]>;
  findListNamesByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<AppVersionListNameDTO[]>;
  listNonAutoSaveNamesByAppId: (
    params: { appId: string } & DbReadOptions
  ) => Promise<AppVersionNameDTO[]>;
  findNodesByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<AppVersionNodesDTO[]>;
  findWorkflowsByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<AppVersionWorkflowDTO[]>;
  findLatestPublishedWorkflowsByAppIds: (
    params: { appIds: readonly string[] } & DbReadOptions
  ) => Promise<AppVersionWorkflowDTO[]>;
  findWorkflowByIdAndAppId: (
    params: { id: string; appId: string } & DbReadOptions
  ) => Promise<AppVersionWorkflowDTO | null>;
  findResourcesByIdAndAppId: (
    params: { id: string; appId: string } & DbReadOptions
  ) => Promise<AppVersionResourcesDTO | null>;
  findModelResourcesByIds: (
    params: {
      ids: readonly string[];
      modelIds?: readonly string[];
    } & DbReadOptions
  ) => Promise<AppVersionResourcesDTO[]>;
  iterateModelResourcesByIds: (
    params: {
      ids: readonly string[];
      modelIds?: readonly string[];
    } & DbReadOptions
  ) => AsyncGenerator<AppVersionResourcesDTO>;
  findResourcesByIdsAndResourceMatchers: (
    params: {
      ids: readonly string[];
      matchers: readonly AppVersionResourceMatcher[];
    } & DbReadOptions
  ) => Promise<AppVersionResourcesDTO[]>;
  updateVersionNameByIdAndAppId: (
    params: { id: string; appId: string; versionName: string } & DbWriteOptions
  ) => Promise<boolean>;
  updateResourcesByIdAndAppId: (
    params: { id: string; appId: string; resources: AppResource[] } & DbWriteOptions
  ) => Promise<boolean>;
  updateNodesAndResourcesByIdAndAppId: (
    params: {
      id: string;
      appId: string;
      data: UpdateAppVersionNodesAndResourcesWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;
  deleteByAppId: (params: { appId: string } & DbWriteOptions) => Promise<number>;
};
