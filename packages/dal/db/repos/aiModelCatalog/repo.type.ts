import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import {
  ModelDefaultIdsReadSchema,
  ModelDefaultIdsSchema,
  type ModelDefaultIds
} from '@fastgpt/global/core/ai/model/default';
import { modelIssueStatuses, teamModelImpactStatuses } from '@fastgpt/global/core/ai/model/issue';
import { nullishToDefault, omitUndefinedFields } from '../../parse';
import type { DbReadOptions, DbSession } from '../../types';

/** 模型目录作用域：团队目录在类型与运行时均必须携带合法 `teamId`，不可缺省回落至系统目录。 */
export const AIModelCatalogScopeSchema = z.discriminatedUnion('scope', [
  z.object({
    scope: z.literal(ModelScopeEnum.system)
  }),
  z.object({
    scope: z.literal(ModelScopeEnum.team),
    teamId: EntityIdStringSchema
  })
]);
export type AIModelCatalogScope = z.input<typeof AIModelCatalogScopeSchema>;

/** `ai_default_models` 完整目录状态读契约（兼容历史缺少 `catalogRevision` 或 `defaultModelIds` 的记录）。 */
export const AIModelCatalogDomainReadSchema = z.object({
  _id: EntityIdSchema,
  scope: strictEnum(ModelScopeEnum, {
    reason: '模型目录按 system/team 作用域物理分桶与唯一索引隔离，非法作用域不可静默降级'
  }),
  teamId: optionalNullToUndefined(EntityIdSchema),
  defaultModelIds: nullishToDefault(
    ModelDefaultIdsReadSchema.transform((val): ModelDefaultIds => omitUndefinedFields(val)),
    () => ({})
  ),
  catalogRevision: nullishToDefault(z.number().int().min(0), 0)
});
export type AIModelCatalogDomainDTO = z.infer<typeof AIModelCatalogDomainReadSchema>;

/** 目录修订号窄读视图（隔离 `defaultModelIds` 字段异常，专供主库线性化读屏障使用）。 */
export const AIModelCatalogRevisionReadSchema = AIModelCatalogDomainReadSchema.pick({
  _id: true,
  catalogRevision: true
});

/** 系统默认槽位窄读视图（隔离修订号字段，专供默认模型读取与写后校验使用）。 */
export const AIModelCatalogDefaultsReadSchema = AIModelCatalogDomainReadSchema.pick({
  _id: true,
  defaultModelIds: true
});

/** 系统默认槽位覆盖写入校验契约。 */
export const UpsertSystemDefaultModelIdsWriteSchema = ModelDefaultIdsSchema;
export type UpsertSystemDefaultModelIdsWriteInput = z.input<
  typeof UpsertSystemDefaultModelIdsWriteSchema
>;

const IssueScanRevisionSchema = z.number().int().positive();
export const PendingModelIssueScanSchema = z.object({
  revision: IssueScanRevisionSchema,
  /** 登记时间和原定扫描时间（毫秒）。旧登记可缺省，补建时不能用当前延迟反推变更时间。 */
  createdAt: z.number().int().positive().optional(),
  dueAt: z.number().int().positive().optional(),
  changes: z
    .array(
      z.object({
        modelId: EntityIdStringSchema,
        modelScope: strictEnum(['system', 'team'], {
          reason: '投递前验证模型归属作用域，仅允许 system 或 team'
        }),
        revision: IssueScanRevisionSchema,
        initialStatus: strictEnum(teamModelImpactStatuses, { reason: '投递前验证扫描起始状态' }),
        nextStatus: strictEnum([...modelIssueStatuses, 'active'], { reason: '投递前验证扫描终态' })
      })
    )
    .readonly()
});
export type PendingModelIssueScan = z.infer<typeof PendingModelIssueScanSchema>;

/** 单条待清理 AI Proxy 分组记录：绑定离职/删队登记当刻的不可变毫秒时间戳。 */
export const PendingChannelCleanupSchema = z.object({
  groupId: z.string().trim().min(1),
  createdAt: z.number().int().positive()
});
export type PendingChannelCleanup = z.infer<typeof PendingChannelCleanupSchema>;

/** 结案待清理 AI Proxy 分组条件：仅当库中 `createdAt <= maxCreatedAt` 时才移除，避免抹掉更新的二次离职待办。 */
export const AcknowledgeChannelCleanupSchema = z.object({
  groupId: z.string().trim().min(1),
  maxCreatedAt: z.number().int().positive()
});
export type AcknowledgeChannelCleanup = z.infer<typeof AcknowledgeChannelCleanupSchema>;

/** 待清理 AI Proxy 分组窄读视图（严格校验对象结构，隔离无关字段）。 */
export const AIModelCatalogPendingChannelCleanupsReadSchema = z.object({
  _id: EntityIdSchema,
  pendingChannelCleanups: z.array(PendingChannelCleanupSchema).optional().default([])
});

/** 存在待清理 AI Proxy 分组的目录作用域窄读视图（校验作用域并规整 `teamId` 为小写 24-hex）。 */
export const AIModelCatalogScopeReadSchema = z.discriminatedUnion('scope', [
  z.object({
    scope: z.literal(ModelScopeEnum.system)
  }),
  z.object({
    scope: z.literal(ModelScopeEnum.team),
    teamId: EntityIdSchema
  })
]);

export type AIModelCatalogRepository = {
  /** 在事务或独立写中原子递增目标作用域的目录修订号（不存在时自动初始化 `defaultModelIds: {}`）。 */
  incrementRevision: (params: { scope: AIModelCatalogScope; tx?: DbSession }) => Promise<number>;

  appendPendingIssueScan: (params: {
    scope: AIModelCatalogScope;
    batch: PendingModelIssueScan;
    tx: DbSession;
  }) => Promise<void>;
  listPendingIssueScans: (scope: AIModelCatalogScope) => Promise<PendingModelIssueScan[]>;
  acknowledgeIssueScans: (params: {
    scope: AIModelCatalogScope;
    revisions: readonly number[];
  }) => Promise<void>;
  iterateScopesWithPendingIssueScans: () => AsyncIterable<AIModelCatalogScope>;

  /** 在事务或独立写中登记待清理的 AI Proxy 分组及不可变截止时间（同 `groupId` 去重并单调保留最大 `createdAt`；过渡期可选以保持 OceanBase 零改动兼容）。 */
  appendPendingChannelCleanups?: (params: {
    scope: AIModelCatalogScope;
    entries: readonly PendingChannelCleanup[];
    tx?: DbSession;
  }) => Promise<void>;

  /** 从主节点读取指定作用域下待清理的 AI Proxy 分组记录列表。 */
  listPendingChannelCleanups?: (scope: AIModelCatalogScope) => Promise<PendingChannelCleanup[]>;

  /** 从主节点按单分组窄投影读取目标 AI Proxy 分组的待清理记录（仅返回匹配条目，不反序列化整队数组）。 */
  getPendingChannelCleanup?: (params: {
    scope: AIModelCatalogScope;
    groupId: string;
  }) => Promise<PendingChannelCleanup | null>;

  /** 按 `createdAt <= maxCreatedAt` 条件确认已清空的 AI Proxy 分组；数组为空时自动移除字段以释放部分索引（支持可选事务透传）。 */
  acknowledgeChannelCleanups?: (params: {
    scope: AIModelCatalogScope;
    entries: readonly AcknowledgeChannelCleanup[];
    tx?: DbSession;
  }) => Promise<void>;

  /** 遍历当前存在待清理 AI Proxy 分组的目录作用域（命中部分索引）。 */
  iterateScopesWithPendingChannelCleanups?: () => AsyncIterable<AIModelCatalogScope>;

  /** 从主节点线性化读取权威修订号（记录不存在或历史缺省时返回 `0`）。 */
  readRevision: (params: { scope: AIModelCatalogScope; tx?: DbSession }) => Promise<number>;

  /** 读取指定作用域的完整目录状态（默认槽位与修订号，不存在返回 `null`）。 */
  findByScope: (params: {
    scope: AIModelCatalogScope;
    tx?: DbSession;
  }) => Promise<AIModelCatalogDomainDTO | null>;

  /** 读取系统作用域的默认模型槽位配置（不存在时返回 `{}`）。 */
  findSystemDefaultModelIds: (params?: DbReadOptions) => Promise<ModelDefaultIds>;

  /** 覆盖写入系统作用域的默认模型槽位（不递增目录修订号，由上层事务统一推进）。 */
  upsertSystemDefaultModelIds: (params: {
    defaultModelIds: UpsertSystemDefaultModelIdsWriteInput;
    tx?: DbSession;
  }) => Promise<void>;
};
