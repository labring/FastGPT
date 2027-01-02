import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { PersistedDateSchema, nullishToDefault } from '../../parse';
import type { DbSession } from '../../types';

/** 系统审核插件默认来源标识；缺省/空串统一归一为此值。 */
export const DEFAULT_MODERATION_PLUGIN_SOURCE = 'system';

export const normalizeModerationPluginSource = (source?: string | null): string =>
  typeof source === 'string' && source.trim().length > 0
    ? source.trim()
    : DEFAULT_MODERATION_PLUGIN_SOURCE;

/**
 * 未指定 `source` 时（如 `updateModerationPolicy` 预检与 `enableSingle`）共用的目标选主规则：
 * 候选记录须已按 `(updateTime desc, _id desc)` 排序；优先命中当前已启用且未软删除记录，
 * 其次命中未软删除记录，最后回退到最新软删除墓碑。
 */
export const pickModerationEnableTarget = <
  T extends { enabled?: boolean | null; deleted?: boolean | null }
>(
  candidates: readonly T[]
): T | undefined =>
  candidates.find((item) => item.enabled === true && item.deleted !== true) ??
  candidates.find((item) => item.deleted !== true) ??
  candidates[0];

/**
 * 策略启用预检与 `enableSingle` 共用的窄目标读模型：
 * 仅投影选主、来源/版本兼容校验与身份绑定必需字段（不读取 `secretsVal` 与非关键审计字段），
 * 配合单行 fail-fast 校验确保任一候选的关键字段损坏时直接拒绝，不静默换行。
 */
export const SystemModerationPluginEnableTargetSchema = z.object({
  _id: EntityIdSchema,
  pluginId: z.string().min(1),
  source: z
    .string()
    .nullish()
    .transform((val) => normalizeModerationPluginSource(val)),
  version: optionalNullToUndefined(z.string()),
  enabled: nullishToDefault(z.boolean(), false),
  deleted: nullishToDefault(z.boolean(), false),
  updateTime: optionalNullToUndefined(PersistedDateSchema)
});
export type SystemModerationPluginEnableTargetDTO = z.infer<
  typeof SystemModerationPluginEnableTargetSchema
>;

/** `enableSingleIfMatchTarget` 写入时强制绑定的预检目标快照：`null` 表示预期尚无已持久化记录。 */
export const EnableSingleExpectedTargetSchema = z.union([
  z.null(),
  z.object({
    _id: EntityIdSchema,
    source: z
      .string()
      .min(1)
      .transform((val) => normalizeModerationPluginSource(val)),
    version: z.string().optional()
  })
]);
export type EnableSingleExpectedTargetInput = z.input<typeof EnableSingleExpectedTargetSchema>;

export const isSameModerationEnableTarget = (
  actual: Pick<SystemModerationPluginEnableTargetDTO, '_id' | 'source' | 'version'> | null,
  expected: Pick<SystemModerationPluginEnableTargetDTO, '_id' | 'source' | 'version'> | null
): boolean => {
  if (actual === null || expected === null) return actual === expected;
  return (
    actual._id === expected._id &&
    actual.source === expected.source &&
    actual.version === expected.version
  );
};

/** 标记事务内启用目标的身份、来源或固定版本相对预检快照已发生变化，须中止事务并重跑事务外预检。 */
export class ModerationEnableTargetChangedError extends Error {
  constructor() {
    super('Moderation enable target changed before transaction commit');
    this.name = 'ModerationEnableTargetChangedError';
  }
}

const SecretsValSchema = z.record(z.string(), z.unknown());

/**
 * SystemModerationPlugin 读路径归一化基准 Schema。
 * 兼容历史缺失/可空字段（`source` 缺省/`null`/空串归一为 `'system'`，`enabled`/`deleted` 缺省/`null` 归一为 `false`）。
 */
export const SystemModerationPluginDomainReadSchema = z.object({
  _id: EntityIdSchema,
  pluginId: z.string().min(1),
  source: z
    .string()
    .nullish()
    .transform((val) => normalizeModerationPluginSource(val)),
  version: optionalNullToUndefined(z.string()),
  enabled: nullishToDefault(z.boolean(), false),
  secretsVal: optionalNullToUndefined(SecretsValSchema),
  deleted: nullishToDefault(z.boolean(), false),
  deletedAt: optionalNullToUndefined(PersistedDateSchema),
  deletedByTmbId: optionalNullToUndefined(z.string()),
  createTime: optionalNullToUndefined(PersistedDateSchema),
  updateTime: optionalNullToUndefined(PersistedDateSchema)
});
export type SystemModerationPluginDomainDTO = z.infer<
  typeof SystemModerationPluginDomainReadSchema
>;

export const UpsertSystemModerationPluginWriteSchema = z.object({
  pluginId: z.string().min(1),
  source: z.string().optional(),
  version: z.string().optional(),
  enabled: z.boolean().optional(),
  secretsVal: SecretsValSchema.optional(),
  now: PersistedDateSchema.optional()
});
export type UpsertSystemModerationPluginWriteInput = z.input<
  typeof UpsertSystemModerationPluginWriteSchema
>;

export const EnableSingleSystemModerationPluginWriteSchema = z.object({
  pluginId: z.string().min(1),
  source: z.string().optional(),
  now: PersistedDateSchema.optional()
});
export type EnableSingleSystemModerationPluginWriteInput = z.input<
  typeof EnableSingleSystemModerationPluginWriteSchema
>;

export const EnableSingleIfMatchTargetSystemModerationPluginWriteSchema = z.object({
  pluginId: z.string().min(1),
  expectedTarget: EnableSingleExpectedTargetSchema,
  now: PersistedDateSchema.optional()
});
export type EnableSingleIfMatchTargetSystemModerationPluginWriteInput = z.input<
  typeof EnableSingleIfMatchTargetSystemModerationPluginWriteSchema
>;

export const SoftDeleteSystemModerationPluginWriteSchema = z.object({
  pluginId: z.string().min(1),
  source: z.string().optional(),
  deletedByTmbId: z.string().optional(),
  now: PersistedDateSchema.optional()
});
export type SoftDeleteSystemModerationPluginWriteInput = z.input<
  typeof SoftDeleteSystemModerationPluginWriteSchema
>;

export const RestoreSystemModerationPluginWriteSchema = z.object({
  pluginIds: z.array(z.string().min(1)),
  source: z.string().optional(),
  now: PersistedDateSchema.optional()
});
export type RestoreSystemModerationPluginWriteInput = z.input<
  typeof RestoreSystemModerationPluginWriteSchema
>;

export type SystemModerationPluginRepository = {
  /**
   * 按插件 ID 与来源读取配置；`source` 缺省或为 `'system'` 时兼容历史 `null`/空串别名，
   * 优先返回当前实际启用且未软删除的记录，无启用记录时按 `updateTime` 与 `_id` 降序取最新一条。
   */
  findByPluginAndSource: (params: {
    pluginId: string;
    source?: string;
    tx?: DbSession;
  }) => Promise<SystemModerationPluginDomainDTO | null>;

  /** 读取已持久化的本地审核插件配置完整列表（按 `updateTime` 与 `_id` 降序）。 */
  listAll: (params?: { tx?: DbSession }) => Promise<SystemModerationPluginDomainDTO[]>;

  /**
   * 按 `pluginId` 跨来源定位省略 `source` 调用 `enableSingle` 时的真实启用目标（仅投影选主与校验必需字段，
   * 任一候选关键字段损坏时直接抛 `DbRecordCorruptedError`，避免静默跳过后写入另一条记录）。
   * TODO(oceanbase): 由后续 OceanBase 适配流水线补齐实现后收紧为必需方法。
   */
  findEnableTargetByPluginId?: (params: {
    pluginId: string;
    tx?: DbSession;
  }) => Promise<SystemModerationPluginEnableTargetDTO | null>;

  /** 读取当前唯一已启用且未软删除的审核插件配置。 */
  findEnabled: (params?: { tx?: DbSession }) => Promise<SystemModerationPluginDomainDTO | null>;

  /**
   * 写入或更新审核插件配置；重新配置会自动清除历史软删除标记。
   * 当逻辑来源 `'system'` 下存在多条历史别名时，优先更新当前实际启用的记录，否则更新按 `updateTime` 与 `_id` 降序的首条记录。
   */
  upsertConfig: (params: {
    data: UpsertSystemModerationPluginWriteInput;
    tx?: DbSession;
  }) => Promise<SystemModerationPluginDomainDTO>;

  /** 按记录身份停用除指定主键外的所有已启用审核插件；仅刷新各插件原生效权威行的 `updateTime` 以保持优先级，不修改停用别名排序。 */
  disableOthers: (params: { exceptId: string; tx?: DbSession }) => Promise<number>;

  /** 停用全部已启用审核插件；仅刷新各插件原生效权威行的 `updateTime` 以保持优先级，不修改停用别名排序。 */
  disableAll: (params?: { tx?: DbSession }) => Promise<number>;

  /** 原子启用单个审核插件并停用其余插件。 */
  enableSingle: (params: {
    data: EnableSingleSystemModerationPluginWriteInput;
    tx?: DbSession;
  }) => Promise<void>;

  /**
   * 原子启用单个审核插件并停用其余插件，且强制校验待启用目标与预检快照（`_id`、`source`、`version` 或 `null`）一致；
   * 若写入前目标已变化则抛 `ModerationEnableTargetChangedError` 且不落库。
   * TODO(oceanbase): 由后续 OceanBase 适配流水线补齐实现后收紧为必需方法。
   */
  enableSingleIfMatchTarget?: (params: {
    data: EnableSingleIfMatchTargetSystemModerationPluginWriteInput;
    tx?: DbSession;
  }) => Promise<void>;

  /** 软卸载指定插件（保留凭据与版本配置），若无记录则创建已停用的墓碑记录。 */
  softDelete: (params: {
    data: SoftDeleteSystemModerationPluginWriteInput;
    tx?: DbSession;
  }) => Promise<SystemModerationPluginDomainDTO>;

  /** 仅恢复被软删除的墓碑记录，保留凭据且保持未启用状态。 */
  restoreDeleted: (params: {
    data: RestoreSystemModerationPluginWriteInput;
    tx?: DbSession;
  }) => Promise<number>;
};
