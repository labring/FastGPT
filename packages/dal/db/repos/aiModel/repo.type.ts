import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { optionalFallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import {
  ModelPricingSchema,
  ModelScopeReadSchema,
  ModelScopeWriteSchema,
  ModelTypeWriteSchema
} from '@fastgpt/global/core/ai/model/schema';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../types';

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

/**
 * `ai_models` 完整文档读契约（宽出归一化）：
 * 保留原始 `type`、未规整历史 `pricing`（缺 type 的旧 STT/TTS、已弃用 `maxInputTokens` 阶梯）、原始 `config`（含 `null`/缺省/非法值及内部历史字段）、
 * 显式写入的 `tmbId`/`teamId: null`，以及可选顶层字段（含启停状态、预警标记和下架日期）的原始 `null` 与缺省区分，
 * 交由业务边界 `formatDbModelToDocumentData` 统一规整或按文档合约校验（防 `parseList` 静默丢行，也防仓储层将显式非法 `null` 静默吞成缺省）。
 */
export const AIModelDomainReadSchema = z.object({
  _id: EntityIdSchema,
  model: z.string(),
  type: z.string(),
  provider: z.string(),
  name: z.string(),
  scope: nullishToDefault(ModelScopeReadSchema, ModelScopeEnum.system),
  sortOrder: z.number().nullish(),
  tmbId: EntityIdSchema.nullish(),
  teamId: EntityIdSchema.nullish(),
  isActive: z.boolean().nullish(),
  isUpcomingDeprecation: z.boolean().nullish(),
  /** @ob-pending [model.plannedDeprecationAt] 补齐下架日期列、排期索引、完整读写、导入和软删除清理 */
  plannedDeprecationAt: PersistedDateSchema.nullish(),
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

/** JSON 覆盖导入时按本地身份区分已排期的模型与无日期的历史预警。 */
export const AIModelIdentityReadSchema = AIModelDomainReadSchema.pick({
  _id: true,
  model: true,
  type: true,
  isActive: true,
  /** @ob-pending [listSystemModelIdentities.plannedDeprecationAt] 覆盖导入时读取原排期 */
  plannedDeprecationAt: true,
  isUpcomingDeprecation: true
});
export type AIModelIdentityDTO = z.infer<typeof AIModelIdentityReadSchema>;

/** 模板去重等只需模型元数据的窄读视图，不读取启用与下架状态。 */
export const AIModelSummaryReadSchema = AIModelDomainReadSchema.pick({
  _id: true,
  name: true,
  model: true,
  provider: true
});
export type AIModelSummaryDTO = z.infer<typeof AIModelSummaryReadSchema>;

/** 启停、删除时读取审计字段及变更前的下架状态。 */
export const AIModelStatusSummaryReadSchema = AIModelSummaryReadSchema.extend({
  isActive: optionalNullToUndefined(z.boolean()),
  /** @ob-pending [listStatusSummariesByIdsInScope.plannedDeprecationAt] 启停时读取原排期 */
  plannedDeprecationAt: AIModelDomainReadSchema.shape.plannedDeprecationAt,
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

/** 跨作用域轻量回表模型展示名窄读视图（仅投影 `_id/name`）。 */
export const AIModelDisplayNameReadSchema = z.object({
  _id: EntityIdSchema,
  name: optionalNullToUndefined(z.string())
});
export type AIModelDisplayNameDTO = z.infer<typeof AIModelDisplayNameReadSchema>;

/** 通知投递时按计划中的模型 ID 复核最新启停、预警与下架时间。 */
export const AIModelDeprecationConfigReadSchema = AIModelDomainReadSchema.pick({
  _id: true,
  name: true,
  /** @ob-pending [listSystemDeprecationConfigsByIds.schedule] 补齐下架日期和启用状态投影 */
  plannedDeprecationAt: true,
  scope: true
}).extend({
  isActive: optionalNullToUndefined(z.boolean()),
  isUpcomingDeprecation: optionalNullToUndefined(z.boolean())
});
export type AIModelDeprecationConfigDTO = z.infer<typeof AIModelDeprecationConfigReadSchema>;

/** 仅有原生下架时间的启用系统模型参与每日状态同步和通知。 */
export const ScheduledSystemModelReadSchema = AIModelDeprecationConfigReadSchema.pick({
  _id: true,
  name: true,
  isUpcomingDeprecation: true
}).extend({ plannedDeprecationAt: PersistedDateSchema });
export type ScheduledSystemModelDTO = z.infer<typeof ScheduledSystemModelReadSchema>;

/** 每日扫描仅修改预警、启停开关，保留下架日期。 */
export const ScheduledModelDeprecationWriteSchema = z.object({
  modelId: EntityIdStringSchema,
  plannedDeprecationAt: PersistedDateSchema,
  action: strictEnum(['warn', 'clearWarning', 'disable'], {
    reason: '模型下架直接修改模型可用状态，拒绝未知动作'
  })
});
export const ModelDeprecationPreviousStatusReadSchema = AIModelDomainReadSchema.pick({
  _id: true,
  isActive: true,
  isUpcomingDeprecation: true
});

/** 创建单条/批量模型写契约。 */
export const CreateAIModelWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  model: z.string().min(1),
  type: ModelTypeWriteSchema,
  provider: z.string().min(1),
  name: z.string().min(1),
  scope: ModelScopeWriteSchema.default(ModelScopeEnum.system),
  sortOrder: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  tmbId: EntityIdStringSchema.nullish(),
  teamId: EntityIdStringSchema.nullish(),
  isActive: z.boolean().optional(),
  isUpcomingDeprecation: z.boolean().optional(),
  plannedDeprecationAt: PersistedDateSchema.nullish(),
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
    plannedDeprecationAt: CreateAIModelWriteSchema.shape.plannedDeprecationAt,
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

  /** 窄投影读取未删除系统模型的身份与下架状态（供 JSON 覆盖导入对齐使用）。 */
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

  /** 在作用域内读取未删除模型的审计字段与下架状态，跳过非法 ID。 */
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

  /** 按模型 ID 列表读取未删除系统模型的启停、预警和下架日期，跳过非法 ID。 */
  listSystemDeprecationConfigsByIds: (params: {
    modelIds: readonly string[];
    tx?: DbSession;
  }) => Promise<AIModelDeprecationConfigDTO[]>;

  /** 后台调度在事务外从主库遍历 (after, through] 内已排期、启用且未删除的系统模型，不承诺顺序。 */
  iterateScheduledSystemModels?: (range: {
    after?: Date;
    through?: Date;
  }) => AsyncIterable<ScheduledSystemModelDTO>;

  /** 在状态事务中按日期匹配启用、未删除的系统模型，返回变更前的状态。非法输入抛错，过时或已处理返回 null。 */
  applyScheduledDeprecation?: (
    params: {
      data: z.input<typeof ScheduledModelDeprecationWriteSchema>;
    } & DbWriteOptions
  ) => Promise<z.infer<typeof ModelDeprecationPreviousStatusReadSchema> | null>;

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
