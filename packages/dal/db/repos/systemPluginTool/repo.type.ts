import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { SystemPluginToolCustomConfigSchema } from '@fastgpt/global/core/plugin/tool/type';
import {
  PluginStatusEnum,
  PluginStatusSchema,
  type PluginStatusType
} from '@fastgpt/global/core/plugin/type';
import { UserTagsSchema, type UserTagsType } from '@fastgpt/global/support/user/type';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/**
 * 系统插件工具持久化状态 TINYINT 编码映射（MongoDB BSON Number 与 OceanBase TINYINT 共用单一事实源）。
 * - 1: Normal
 * - 2: SoonOffline
 * - 3: Offline
 * - 4: Hidden
 */
export const SYSTEM_PLUGIN_TOOL_STATUS_CODE = {
  [PluginStatusEnum.Normal]: 1,
  [PluginStatusEnum.SoonOffline]: 2,
  [PluginStatusEnum.Offline]: 3,
  [PluginStatusEnum.Hidden]: 4
} as const satisfies Record<PluginStatusType, number>;

export type SystemPluginToolStatusCode = (typeof SYSTEM_PLUGIN_TOOL_STATUS_CODE)[PluginStatusType];

const STATUS_CODE_TO_ENUM: Readonly<Record<number, PluginStatusType>> = {
  [SYSTEM_PLUGIN_TOOL_STATUS_CODE.Normal]: PluginStatusEnum.Normal,
  [SYSTEM_PLUGIN_TOOL_STATUS_CODE.SoonOffline]: PluginStatusEnum.SoonOffline,
  [SYSTEM_PLUGIN_TOOL_STATUS_CODE.Offline]: PluginStatusEnum.Offline,
  [SYSTEM_PLUGIN_TOOL_STATUS_CODE.Hidden]: PluginStatusEnum.Hidden
};

/** 将业务态 `PluginStatusType` 编码为持久化 TINYINT 状态码。 */
export const encodeSystemPluginToolStatus = (
  status: PluginStatusType
): SystemPluginToolStatusCode => SYSTEM_PLUGIN_TOOL_STATUS_CODE[status];

// 与旧 Mongoose Number cast 及 MongoDB `$convert(double)` 对齐的十进制有限数值字符串格式，
// 显式拒绝空串、非十进制字面量（如 `0x10`）与非有限字面量（`NaN`/`Infinity`）。
const LEGACY_DECIMAL_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * 读边界兼容历史 BSON 数值表示（仅限读取归一化，写入契约维持严格数字类型）：
 * - 有限 `number` 直接保留；
 * - 常规十进制数值字符串（允许首尾空白，如 `"3"`、`"3.5"`、`"-5"`）按旧 Mongoose Number cast 语义解析为有限数；
 * - 空串、非十进制、非有限数及非数值脏值统一返回 `undefined`。
 */
const parseLegacyPersistedFiniteNumber = (raw: unknown): number | undefined => {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return undefined;
    }
    return raw === 0 ? 0 : raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!LEGACY_DECIMAL_NUMBER_RE.test(trimmed)) {
      return undefined;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      return undefined;
    }
    return parsed === 0 ? 0 : parsed;
  }
  return undefined;
};

const normalizePersistedCost = (raw: unknown): number => parseLegacyPersistedFiniteNumber(raw) ?? 0;

/**
 * 读边界兼容旧 Mongoose `Schema.Types.Boolean` 明确识别的真值集合（`true`/`'true'`/`1`/`'1'`/`'yes'`），
 * 其余（含 `false`/`'false'`/`0`/`'0'`/`'no'` 及缺失/`null`/无法识别的脏值）归约为 `false`。
 */
const normalizePersistedBoolean = (raw: unknown): boolean =>
  raw === true || raw === 'true' || raw === 1 || raw === '1' || raw === 'yes';

/**
 * 将持久化 TINYINT 状态码解码为业务态 `PluginStatusType`。
 * 兼容旧 Mongoose Number cast + getter 语义（支持数字及十进制数值字符串 `1/2/3/4`，如 `"3"`），
 * 与服务端 `restoreOfflineByPluginPrefixes` 恢复查询严格对称；缺失/`null`/未知值统一归约为 `'Normal'`。
 */
export const decodeSystemPluginToolStatus = (raw: unknown): PluginStatusType => {
  const code = parseLegacyPersistedFiniteNumber(raw);
  if (code !== undefined) {
    return STATUS_CODE_TO_ENUM[code] ?? PluginStatusEnum.Normal;
  }
  return PluginStatusEnum.Normal;
};

const normalizePersistedUserTags = (raw: unknown): UserTagsType[] | undefined => {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const valid: UserTagsType[] = [];
  for (const item of raw) {
    const parsed = UserTagsSchema.safeParse(item);
    if (parsed.success) {
      valid.push(parsed.data);
    }
  }
  return valid;
};

/**
 * 保留 `secretsVal` 三态语义：
 * - `null` 表示管理员显式禁用系统密钥（阻断回退到废弃字段 `inputListVal`）；
 * - `undefined` 表示未配置（允许回退读取 `inputListVal`）；
 * - 普通对象表示已保存的系统密钥映射。
 */
const normalizePersistedSecretsVal = (raw: unknown): Record<string, unknown> | null | undefined => {
  if (raw === null) {
    return null;
  }
  if (isPlainRecord(raw)) {
    return raw;
  }
  return undefined;
};

const normalizePersistedOptionalRecord = (raw: unknown): Record<string, unknown> | undefined =>
  isPlainRecord(raw) ? raw : undefined;

export const SystemPluginToolCustomConfigReadSchema = SystemPluginToolCustomConfigSchema.extend({
  tags: z.array(z.string()).optional()
});
export type SystemPluginToolCustomConfigDTO = z.infer<
  typeof SystemPluginToolCustomConfigReadSchema
>;

const normalizePersistedCustomConfig = (
  raw: unknown
): SystemPluginToolCustomConfigDTO | undefined => {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const cleaned: SystemPluginToolCustomConfigDTO = {};
  if (typeof raw.name === 'string') cleaned.name = raw.name;
  if (typeof raw.avatar === 'string') cleaned.avatar = raw.avatar;
  if (typeof raw.intro === 'string') cleaned.intro = raw.intro;
  if (typeof raw.version === 'string') cleaned.version = raw.version;
  if (Array.isArray(raw.tags)) {
    cleaned.tags = raw.tags.filter((item): item is string => typeof item === 'string');
  }
  if (typeof raw.associatedPluginId === 'string') {
    cleaned.associatedPluginId = raw.associatedPluginId;
  }
  if (typeof raw.userGuide === 'string') cleaned.userGuide = raw.userGuide;
  if (typeof raw.author === 'string') cleaned.author = raw.author;
  return cleaned;
};

/**
 * SystemPluginTool 领域读模型契约（权威系统配置读边界）：
 * - 核心标识 `_id`、`pluginId` 严格校验；
 * - 非核心展示/定价/标签/自定义配置字段对历史缺省、`null` 与未知枚举值宽容归约，
 *   防止单条历史脏字段触发 `parseList` 静默丢弃有效系统工具配置。
 */
export const SystemPluginToolReadSchema = z.object({
  _id: EntityIdSchema,
  pluginId: z.string().min(1),
  status: z.preprocess(decodeSystemPluginToolStatus, PluginStatusSchema),
  originCost: z.preprocess(normalizePersistedCost, z.number().finite()),
  currentCost: z.preprocess(normalizePersistedCost, z.number().finite()),
  hasTokenFee: z.preprocess(normalizePersistedBoolean, z.boolean()),
  systemKeyCost: z.preprocess(normalizePersistedCost, z.number().finite()),
  pluginOrder: z.preprocess(parseLegacyPersistedFiniteNumber, z.number().finite().optional()),
  promoteTags: z.preprocess(normalizePersistedUserTags, z.array(UserTagsSchema).optional()),
  hideTags: z.preprocess(normalizePersistedUserTags, z.array(UserTagsSchema).optional()),
  secretsVal: z.preprocess(
    normalizePersistedSecretsVal,
    z.record(z.string(), z.unknown()).nullable().optional()
  ),
  inputListVal: z.preprocess(
    normalizePersistedOptionalRecord,
    z.record(z.string(), z.unknown()).optional()
  ),
  customConfig: z.preprocess(
    normalizePersistedCustomConfig,
    SystemPluginToolCustomConfigReadSchema.optional()
  )
});
export type SystemPluginToolDTO = z.infer<typeof SystemPluginToolReadSchema>;

/** 写入侧自定义配置契约（派生自 `@fastgpt/global` 共享 `SystemPluginToolCustomConfigSchema`）。 */
export const SystemPluginToolCustomConfigWriteSchema = SystemPluginToolCustomConfigSchema.extend({
  tags: z
    .array(z.string())
    .nullish()
    .transform((val) => (val === null ? undefined : val))
});
export type SystemPluginToolCustomConfigWriteInput = z.input<
  typeof SystemPluginToolCustomConfigWriteSchema
>;

/** 创建系统工具 / 工作流工具记录写契约。 */
export const CreateSystemPluginToolWriteSchema = z.object({
  pluginId: z.string().min(1),
  status: PluginStatusSchema.default(PluginStatusEnum.Normal),
  originCost: z.number().finite().default(0),
  currentCost: z.number().finite().default(0),
  hasTokenFee: z.boolean().default(false),
  systemKeyCost: z.number().finite().default(0),
  pluginOrder: z.number().finite().optional(),
  promoteTags: z.array(UserTagsSchema).nullable().optional(),
  hideTags: z.array(UserTagsSchema).nullable().optional(),
  secretsVal: z.record(z.string(), z.unknown()).nullable().optional(),
  customConfig: SystemPluginToolCustomConfigWriteSchema.optional()
});
export type CreateSystemPluginToolWriteInput = z.input<typeof CreateSystemPluginToolWriteSchema>;

/**
 * 局部更新或 upsert 系统工具配置写契约：
 * - `undefined` 表示本字段不修改；
 * - `promoteTags` / `hideTags` / `secretsVal` 传入 `null` 表示显式清空（其中 `secretsVal: null` 显式禁用系统密钥）；
 * - `customConfig` 为局部合并语义：仅更新本次显式传入的非 `undefined` 子字段，保留既有文档中未编辑的原始配置键，
 *   并在历史 `customConfig` 缺失、`null` 或非对象时安全初始化。不修改任何配置子字段时应直接省略 `customConfig`。
 */
export const UpsertSystemPluginToolWriteSchema = z.object({
  status: PluginStatusSchema.optional(),
  originCost: z.number().finite().optional(),
  currentCost: z.number().finite().optional(),
  hasTokenFee: z.boolean().optional(),
  systemKeyCost: z.number().finite().optional(),
  pluginOrder: z.number().finite().optional(),
  promoteTags: z.array(UserTagsSchema).nullable().optional(),
  hideTags: z.array(UserTagsSchema).nullable().optional(),
  secretsVal: z.record(z.string(), z.unknown()).nullable().optional(),
  customConfig: SystemPluginToolCustomConfigWriteSchema.optional()
});
export type UpsertSystemPluginToolWriteInput = z.input<typeof UpsertSystemPluginToolWriteSchema>;

/** 按父工具前缀批量同步已有子工具密钥/状态的写契约。 */
export const UpdateSystemPluginToolChildrenWriteSchema = z.object({
  status: PluginStatusSchema.optional(),
  secretsVal: z.record(z.string(), z.unknown()).nullable().optional()
});
export type UpdateSystemPluginToolChildrenWriteInput = z.input<
  typeof UpdateSystemPluginToolChildrenWriteSchema
>;

/** 批量幂等更新系统工具排序写契约。 */
export const UpsertSystemPluginToolOrdersWriteSchema = z.object({
  plugins: z.array(
    z.object({
      pluginId: z.string().min(1),
      pluginOrder: z.number().finite()
    })
  )
});
export type UpsertSystemPluginToolOrdersWriteInput = z.input<
  typeof UpsertSystemPluginToolOrdersWriteSchema
>;

export type SystemPluginToolRepository = {
  /** 按 `pluginId` 精确读取单个系统工具配置，不存在返回 `null`。 */
  findByPluginId: (
    params: { pluginId: string } & DbReadOptions
  ) => Promise<SystemPluginToolDTO | null>;

  /** 按 `pluginId` 列表分片批量读取系统工具配置。 */
  findByPluginIds: (
    params: { pluginIds: readonly string[] } & DbReadOptions
  ) => Promise<SystemPluginToolDTO[]>;

  /** 沿 `_id` 游标全量读取系统工具配置快照（不设 500 条截断上限）。 */
  listAll: (params?: DbReadOptions) => Promise<SystemPluginToolDTO[]>;

  /**
   * 读取当前最小有效 `pluginOrder`（空表返回 `null`；仅含缺失/`null` 排序记录时返回 `0`，
   * 混合存在时取 `Math.min(minNumeric, 0)`，确保新建置顶工具排序严格靠前）。
   */
  findMinPluginOrder: (params?: DbReadOptions) => Promise<number | null>;

  /** 创建系统工具 / 关联工作流工具配置记录。 */
  create: (
    params: { data: CreateSystemPluginToolWriteInput } & DbWriteOptions
  ) => Promise<SystemPluginToolDTO>;

  /** 按 `pluginId` 局部更新既有系统工具配置（非 upsert，返回匹配与修改条数）。 */
  updateByPluginId: (
    params: { pluginId: string; data: UpsertSystemPluginToolWriteInput } & DbWriteOptions
  ) => Promise<{ matchedCount: number; modifiedCount: number }>;

  /** 按 `pluginId` 局部更新或新建系统工具配置（不回读完整 DTO）。 */
  upsertByPluginId: (
    params: { pluginId: string; data: UpsertSystemPluginToolWriteInput } & DbWriteOptions
  ) => Promise<void>;

  /**
   * 按父工具 `parentPluginId` 前缀（匹配 `${parentPluginId}/...`）批量同步已有子工具的密钥或状态。
   * DB 无关前缀语义：MongoDB 使用转义锚定前缀索引扫描，OceanBase 使用 `LIKE CONCAT(?, '/%')`。
   */
  updateChildrenByParentPrefix: (
    params: {
      parentPluginId: string;
      data: UpdateSystemPluginToolChildrenWriteInput;
    } & DbWriteOptions
  ) => Promise<number>;

  /** 批量幂等更新系统工具的 `pluginOrder`（不存在时按默认配置插入）。 */
  upsertPluginOrders: (
    params: { data: UpsertSystemPluginToolOrdersWriteInput } & DbWriteOptions
  ) => Promise<void>;

  /** 从全部系统工具的 `customConfig.tags` 数组中移除指定标签 ID（安全跳过非数组历史脏行）。 */
  removeTagFromAll: (params: { tagId: string } & DbWriteOptions) => Promise<number>;

  /** 按工作流应用 ID 列表批量解除系统工具的 `associatedPluginId` 关联（保留工具其余配置）。 */
  clearAssociatedPluginIds: (
    params: { associatedPluginIds: readonly string[] } & DbWriteOptions
  ) => Promise<number>;

  /** 统计 `customConfig.associatedPluginId` 命中指定工作流应用 ID 列表的系统工具数量（用于同步删前限额校验）。 */
  countByAssociatedPluginIds: (
    params: { associatedPluginIds: readonly string[] } & DbReadOptions
  ) => Promise<number>;

  /**
   * 将处于 `Offline` 状态且 `pluginId` 精确匹配任一前缀或属于其子工具（`${prefix}/...`）的记录恢复为 `Normal`。
   * DB 无关前缀语义：MongoDB 使用等值 + 转义锚定前缀索引扫描，OceanBase 使用 `IN` + `LIKE CONCAT(?, '/%')`。
   */
  restoreOfflineByPluginPrefixes: (
    params: { pluginPrefixes: readonly string[] } & DbWriteOptions
  ) => Promise<number>;
};
