import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { fallbackEnum, optionalFallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelPricingSchema, ModelScopeWriteSchema } from '@fastgpt/global/core/ai/model/schema';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbSession } from '../../types';

/** 模型作用域查询/写过滤契约：团队作用域强制携带合法 `teamId`，成员级操作额外携带 `tmbId`。 */
export const AIModelScopeFilterSchema = z.discriminatedUnion('scope', [
  z.object({
    scope: z.literal(ModelScopeEnum.system)
  }),
  z.object({
    scope: z.literal(ModelScopeEnum.team),
    teamId: EntityIdStringSchema,
    tmbId: EntityIdStringSchema.optional()
  })
]);
export type AIModelScopeFilter = z.input<typeof AIModelScopeFilterSchema>;

/** 允许在替换式配置更新中显式清空的可选顶层字段白名单。 */
export const AI_MODEL_CLEARABLE_CONFIG_FIELDS = [
  'requestUrl',
  'requestAuth',
  'testMode',
  'pricing'
] as const;
export type AIModelClearableConfigField = (typeof AI_MODEL_CLEARABLE_CONFIG_FIELDS)[number];

const AIModelClearableConfigFieldSchema = strictEnum(AI_MODEL_CLEARABLE_CONFIG_FIELDS, {
  reason: '仅允许清除明确声明的可选模型配置字段，防止误清核心归属与类型字段'
});

const AIModelTypeWriteSchema = strictEnum(ModelTypeEnum, {
  reason: '模型写入契约仅接受已知模型类型，拒绝非法类型落库'
});

/**
 * `ai_models` 完整文档读契约（宽出归一化）：
 * 保留原始 `type`、未规整历史 `pricing`（缺 type 的旧 STT/TTS、已弃用 `maxInputTokens` 阶梯）、原始 `config`（含 `null`/缺省/非法值及内部历史字段）、
 * 显式写入的 `tmbId`/`teamId: null`，以及可选顶层字段（`sortOrder`/`isActive`/`isUpcomingDeprecation`/`requestUrl`/`requestAuth`/`testMode`）的原始 `null` 与缺省区分，
 * 交由业务边界 `formatDbModelToDocumentData` 统一规整或按文档合约校验（防 `parseList` 静默丢行，也防仓储层将显式非法 `null` 静默吞成缺省）。
 */
export const AIModelDomainReadSchema = z.object({
  _id: EntityIdSchema,
  model: z.string(),
  type: z.string(),
  provider: z.string(),
  name: z.string(),
  scope: nullishToDefault(fallbackEnum(ModelScopeEnum), ModelScopeEnum.system),
  sortOrder: z.number().nullish(),
  tmbId: EntityIdSchema.nullish(),
  teamId: EntityIdSchema.nullish(),
  isActive: z.boolean().nullish(),
  isUpcomingDeprecation: z.boolean().nullish(),
  requestUrl: z.string().nullish(),
  requestAuth: z.string().nullish(),
  testMode: z.boolean().nullish(),
  pricing: z.unknown().optional(),
  config: z.unknown().optional()
});
export type AIModelDomainDTO = z.infer<typeof AIModelDomainReadSchema>;

/** 默认模型校验窄读视图（仅投影 `_id/name/model/type/isActive/config.vision`，隔离无关历史脏字段）。 */
export const AIModelDefaultCheckReadSchema = z.object({
  _id: EntityIdSchema,
  name: nullishToDefault(z.string(), ''),
  model: nullishToDefault(z.string(), ''),
  type: nullishToDefault(z.string(), ''),
  isActive: optionalNullToUndefined(z.boolean()),
  config: z
    .object({
      vision: optionalNullToUndefined(z.boolean())
    })
    .optional()
    .catch(undefined)
    .transform((value) => value ?? {})
});
export type AIModelDefaultCheckDTO = z.infer<typeof AIModelDefaultCheckReadSchema>;

/** JSON 导入对齐身份窄读视图（仅投影 `_id/model/type`）。 */
export const AIModelIdentityReadSchema = AIModelDomainReadSchema.pick({
  _id: true,
  model: true,
  type: true,
  isActive: true,
  isUpcomingDeprecation: true
});
export type AIModelIdentityDTO = z.infer<typeof AIModelIdentityReadSchema>;

/** 删除与模板去重共用的窄读视图（仅投影 `_id/name/model/provider`，不读取未消费的 `isActive`）。 */
export const AIModelSummaryReadSchema = AIModelDomainReadSchema.pick({
  _id: true,
  name: true,
  model: true,
  provider: true
});
export type AIModelSummaryDTO = z.infer<typeof AIModelSummaryReadSchema>;

/** 状态启停审计专用窄读视图（仅投影 `_id/name/model/provider/isActive`，保留窄投影空值归约契约）。 */
export const AIModelStatusSummaryReadSchema = AIModelSummaryReadSchema.extend({
  isActive: optionalNullToUndefined(z.boolean()),
  isUpcomingDeprecation: optionalNullToUndefined(z.boolean())
});
export type AIModelStatusSummaryDTO = z.infer<typeof AIModelStatusSummaryReadSchema>;

/** 扫描只读取模型状态、归属和类型，包含软删除以识别原模型类型。 */
export const AIModelIssueScanReadSchema = AIModelDomainReadSchema.pick({
  _id: true,
  type: true,
  teamId: true,
  isActive: true,
  isUpcomingDeprecation: true
}).extend({
  scope: optionalFallbackEnum(ModelScopeEnum),
  deleteTime: PersistedDateSchema.nullish()
});
export type AIModelIssueScanDTO = z.infer<typeof AIModelIssueScanReadSchema>;

export const DeletedAIModelSummaryReadSchema = AIModelDomainReadSchema.pick({
  _id: true,
  type: true,
  name: true,
  provider: true
}).extend({
  scope: strictEnum(ModelScopeEnum, { reason: '只允许返回查询已锁定的系统或团队归属' }),
  deleteTime: PersistedDateSchema
});
export type DeletedAIModelSummaryDTO = z.infer<typeof DeletedAIModelSummaryReadSchema>;

/** 管理端排序窄读视图（仅投影 `_id/sortOrder`，保留窄投影空值归约契约）。 */
export const AIModelSortOrderReadSchema = z.object({
  _id: EntityIdSchema,
  sortOrder: optionalNullToUndefined(z.number())
});
export type AIModelSortOrderDTO = z.infer<typeof AIModelSortOrderReadSchema>;

/** 跨作用域轻量回表模型标识窄读视图（仅投影 `_id/model`，供用量明细回填使用）。 */
export const AIModelIdentifierReadSchema = z.object({
  _id: EntityIdSchema,
  model: optionalNullToUndefined(z.string())
});
export type AIModelIdentifierDTO = z.infer<typeof AIModelIdentifierReadSchema>;

/** 跨作用域轻量回表模型展示名窄读视图（仅投影 `_id/name`，供下架通知模板使用）。 */
export const AIModelDisplayNameReadSchema = z.object({
  _id: EntityIdSchema,
  name: optionalNullToUndefined(z.string())
});
export type AIModelDisplayNameDTO = z.infer<typeof AIModelDisplayNameReadSchema>;

/** 模型下架计划校验窄读视图（仅投影 `_id/name/scope/isUpcomingDeprecation`，保留窄投影空值归约契约）。 */
export const AIModelDeprecationConfigReadSchema = AIModelDomainReadSchema.pick({
  _id: true,
  name: true,
  scope: true
}).extend({
  isUpcomingDeprecation: optionalNullToUndefined(z.boolean())
});
export type AIModelDeprecationConfigDTO = z.infer<typeof AIModelDeprecationConfigReadSchema>;

/** 创建单条/批量模型写契约。 */
export const CreateAIModelWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  model: z.string().min(1),
  type: AIModelTypeWriteSchema,
  provider: z.string().min(1),
  name: z.string().min(1),
  scope: ModelScopeWriteSchema.default(ModelScopeEnum.system),
  sortOrder: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  tmbId: EntityIdStringSchema.nullish(),
  teamId: EntityIdStringSchema.nullish(),
  isActive: z.boolean().optional(),
  isUpcomingDeprecation: z.boolean().optional(),
  requestUrl: z.string().optional(),
  requestAuth: z.string().optional(),
  testMode: z.boolean().optional(),
  pricing: ModelPricingSchema.optional(),
  config: z.record(z.string(), z.unknown()).default({})
});
export type CreateAIModelWriteInput = z.input<typeof CreateAIModelWriteSchema>;

/** 替换式模型配置更新补丁契约（保护 `type`/`scope`/`teamId`/`tmbId`/`sortOrder` 不被修改）。 */
export const AIModelConfigPatchSchema = z.object({
  set: z.object({
    model: z.string().min(1).optional(),
    provider: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    isActive: z.boolean().optional(),
    isUpcomingDeprecation: z.boolean().optional(),
    requestUrl: z.string().optional(),
    requestAuth: z.string().optional(),
    testMode: z.boolean().optional(),
    pricing: ModelPricingSchema.optional(),
    config: z.record(z.string(), z.unknown()).optional()
  }),
  unset: z.array(AIModelClearableConfigFieldSchema).default([])
});
export type AIModelConfigPatch = z.input<typeof AIModelConfigPatchSchema>;

/** 批量更新模型展示顺序条目契约。 */
export const UpdateAIModelSortOrderItemWriteSchema = z.object({
  modelId: EntityIdStringSchema,
  sortOrder: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
});
export type UpdateAIModelSortOrderItemWriteInput = z.input<
  typeof UpdateAIModelSortOrderItemWriteSchema
>;

/** 系统模型 JSON 批量同步操作项契约（更新已有实例或幂等插入新实例）。 */
export const BulkSyncSystemAIModelOperationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('updateExisting'),
    modelId: EntityIdStringSchema,
    patch: AIModelConfigPatchSchema
  }),
  z.object({
    kind: z.literal('upsertNew'),
    data: CreateAIModelWriteSchema
  })
]);
export type BulkSyncSystemAIModelOperation = z.input<typeof BulkSyncSystemAIModelOperationSchema>;

export type AIModelListSortBy = 'none' | 'idDesc';

const BindingActorSchema = z.object({
  userId: z.string().min(1),
  teamId: z.string().min(1),
  tmbId: z.string().min(1)
});

/** 仅保存尚未完成的增量。目标名称和删除状态始终取自同一条模型记录。 */
export const PendingChannelChangesSchema = z.object({
  id: EntityIdStringSchema,
  previousModels: z.array(z.string().min(1)).optional(),
  channelIds: z.array(z.number().int().positive()).optional(),
  bindingActors: z.record(z.string().regex(/^[1-9][0-9]*$/), BindingActorSchema).optional(),
  importChannelId: z.number().int().positive().optional(),
  unboundChannelIds: z.array(z.number().int().positive()).optional()
});
export type PendingChannelChanges = z.infer<typeof PendingChannelChangesSchema>;

export const ModelChannelChangeReadSchema = AIModelSummaryReadSchema.extend({
  scope: ModelScopeWriteSchema,
  teamId: EntityIdSchema.nullish(),
  tmbId: EntityIdSchema.nullish(),
  model: z.string().min(1),
  deleteTime: PersistedDateSchema.nullish(),
  pendingChannelChanges: PendingChannelChangesSchema
});
export type ModelChannelChange = z.infer<typeof ModelChannelChangeReadSchema>;

export type AIModelRepository = {
  listIssueScanModels: (modelIds: readonly string[]) => Promise<AIModelIssueScanDTO[]>;

  listDeletedSummaries: (params: {
    teamId: string;
    modelIds?: readonly string[];
    tx?: DbSession;
  }) => Promise<DeletedAIModelSummaryDTO[]>;

  /** 权威读取目标作用域全部完整模型文档（Fail-Fast，供目录快照加载与 JSON 导出使用）。 */
  listByScope: (params: {
    scope: AIModelScopeFilter;
    sortBy?: AIModelListSortBy;
    tx?: DbSession;
  }) => Promise<AIModelDomainDTO[]>;

  /** 窄投影读取系统模型可用性与视觉标记（供默认模型校验与审计标签解析使用）。 */
  listSystemModelsForDefaultCheck: (params?: {
    tx?: DbSession;
  }) => Promise<AIModelDefaultCheckDTO[]>;

  /** 窄投影读取系统模型 `_id/model/type` 身份列表（供 JSON 覆盖导入对齐使用）。 */
  listSystemModelIdentities: (params?: { tx?: DbSession }) => Promise<AIModelIdentityDTO[]>;

  /** 窄投影读取作用域内全部模型 `_id/sortOrder`（固定 `_id DESC` 顺序，供排序提交校验使用）。 */
  listSortOrdersInScope: (params: {
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }) => Promise<AIModelSortOrderDTO[]>;

  /** 在作用域内按模型 ID 列表窄投影读取摘要信息（仅 `_id/name/model/provider`，供删除前校验与审计使用）。 */
  listSummariesByIdsInScope: (params: {
    modelIds: readonly string[];
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }) => Promise<AIModelSummaryDTO[]>;

  /** 在作用域内按模型 ID 列表窄投影读取含启停状态的摘要信息（仅 `_id/name/model/provider/isActive`，供启停变更审计使用）。 */
  listStatusSummariesByIdsInScope: (params: {
    modelIds: readonly string[];
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }) => Promise<AIModelStatusSummaryDTO[]>;

  /** 在作用域内按上游模型名列表窄投影读取已安装摘要（仅 `_id/name/model/provider`，供模板批量安装去重与渠道绑定审计使用）。 */
  listSummariesByModelNamesInScope: (params: {
    models: readonly string[];
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }) => Promise<AIModelSummaryDTO[]>;

  /** 跨作用域按模型 ID 列表窄投影回表 `_id/model`（供用量明细回填使用）。 */
  listModelIdentifiersByIds: (
    params: { modelIds: readonly string[] } & DbReadOptions
  ) => Promise<AIModelIdentifierDTO[]>;

  /** 跨作用域按模型 ID 列表窄投影回表 `_id/name`（供下架通知模板使用）。 */
  listDisplayNamesByIds: (
    params: { modelIds: readonly string[] } & DbReadOptions
  ) => Promise<AIModelDisplayNameDTO[]>;

  /** 按模型 ID 列表窄投影读取系统模型的下架预警配置（供下架通知计划校验使用）。 */
  listSystemDeprecationConfigsByIds: (params: {
    modelIds: readonly string[];
    tx?: DbSession;
  }) => Promise<AIModelDeprecationConfigDTO[]>;

  /** 在作用域内按 ID 读取单条完整模型文档（非法 ID 返回 `null`）。 */
  findByIdInScope: (params: {
    modelId: string;
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }) => Promise<AIModelDomainDTO | null>;

  /** 检查目标作用域内是否已存在指定 `model` 标识（可选排除指定 `excludeModelId`）。 */
  existsByModelNameInScope: (params: {
    scope: AIModelScopeFilter;
    model: string;
    excludeModelId?: string;
    tx?: DbSession;
  }) => Promise<boolean>;

  /** 创建单条模型记录；唯一索引冲突映射为 `DbUniqueConflictError`。 */
  create: (params: { data: CreateAIModelWriteInput; tx?: DbSession }) => Promise<AIModelDomainDTO>;

  /** 顺序分片批量创建模型记录；唯一索引冲突映射为 `DbUniqueConflictError`。 */
  createMany: (params: {
    items: readonly CreateAIModelWriteInput[];
    tx?: DbSession;
  }) => Promise<AIModelDomainDTO[]>;

  /** 在作用域内对单条模型执行替换式配置更新（`$set` + 可选字段 `$unset`）。 */
  updateConfigInScope: (params: {
    modelId: string;
    scope: AIModelScopeFilter;
    patch: AIModelConfigPatch;
    tx?: DbSession;
  }) => Promise<{ matchedCount: number; modifiedCount: number }>;

  /** 模型变更与渠道待办一同提交。重复改名合并历史名，未完成的绑定延续到最新名称。 */
  stageChannelChanges: (params: {
    changes: readonly {
      modelId: string;
      model: string;
      previousModel?: string;
      bindingActor?: z.infer<typeof BindingActorSchema>;
    }[];
    channelIds?: number[];
    importChannelId?: number;
    tx: DbSession;
  }) => Promise<void>;

  iteratePendingChannelChanges: (modelIds?: readonly string[]) => AsyncIterable<ModelChannelChange>;
  /** 锁内确认待办仍有效，且待清理的旧名称未被同一作用域的另一模型复用。 */
  canSyncChannelChange: (change: ModelChannelChange, oldModel?: string) => Promise<boolean>;
  /** 按模型 ID 和该次待办 ID 成对确认，晚到的回执不会清除后续变更。 */
  acknowledgeChannelChanges: (params: {
    changes: readonly Pick<ModelChannelChange, '_id' | 'pendingChannelChanges'>[];
    tx?: DbSession;
  }) => Promise<void>;
  /** 将 AI Proxy 已确认的手动增删同步到未完成的渠道待办，重绑撤销之前的解绑。 */
  applyManualChannelBindings: (params: {
    channelId: number;
    /** 本次手动指定的名称，以及操作完成后渠道实际保留的全部名称。 */
    editedModels: string[];
    boundModels: string[];
    scope: ModelScopeEnum;
    tmbId: string;
    tx?: DbSession;
  }) => Promise<void>;

  /** 在作用域内批量更新指定模型 ID 集合的启停状态。 */
  updateActiveStatusByIdsInScope: (params: {
    modelIds: readonly string[];
    scope: AIModelScopeFilter;
    isActive: boolean;
    tx?: DbSession;
  }) => Promise<{ matchedCount: number; modifiedCount: number }>;

  /** 在作用域内按顺序分片批量更新模型展示 `sortOrder`。 */
  bulkUpdateSortOrdersInScope: (params: {
    scope: AIModelScopeFilter;
    items: readonly UpdateAIModelSortOrderItemWriteInput[];
    tx?: DbSession;
  }) => Promise<void>;

  /** 在系统作用域内按顺序分片执行 JSON 导入的更新/幂等新建同步。 */
  bulkSyncSystemModels: (params: {
    operations: readonly BulkSyncSystemAIModelOperation[];
    tx?: DbSession;
  }) => Promise<void>;

  /** 按模型 ID 列表软删除当前模型文档，返回实际软删除条数。 */
  softDeleteByIds: (params: { modelIds: readonly string[]; tx?: DbSession }) => Promise<number>;
};
