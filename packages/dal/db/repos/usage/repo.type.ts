import z from 'zod';
import {
  EntityIdSchema,
  EntityIdStringSchema,
  normalizeEntityId
} from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { optionalFallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { UsageItemTypeEnum, UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { getUsedCacheTokens } from '@fastgpt/global/support/wallet/usage/tools';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 团队用量明细列表默认每页条数。 */
export const DEFAULT_USAGE_PAGE_LIMIT = 20;
/** 团队用量明细列表单页条数上限（对齐 OpenAPI `PaginationPageSizeLimit`）。 */
export const MAX_USAGE_PAGE_LIMIT = PaginationPageSizeLimit;
/** 团队用量 CSV 导出单批 Keyset 读取默认条数。 */
export const DEFAULT_USAGE_EXPORT_BATCH_LIMIT = 1000;
/** 团队用量 CSV 导出单批 Keyset 读取上限。 */
export const MAX_USAGE_EXPORT_BATCH_LIMIT = 1000;

export type UsageSource = `${UsageSourceEnum}`;
export const UsageSourceSchema = strictEnum(
  Object.values(UsageSourceEnum) as [UsageSource, ...UsageSource[]],
  {
    reason:
      '用量账单写入与查询过滤强校验，并保持 UsageDomainDTO 与既有用量来源枚举契约 1:1 等价（历史未知来源已在导出窄视图 UsageExportRowReadSchema 独立放宽）'
  }
);
export const UsageDashboardGranularitySchema = strictEnum(['day', 'month', 'quarter'], {
  reason: '用量看板时间桶聚合粒度入参强校验，拒绝非法聚合周期'
});
export type UsageDashboardGranularity = z.infer<typeof UsageDashboardGranularitySchema>;

const FIXED_UTC_OFFSET_REGEX = /^(?:[+-](?:0\d|1[0-1]):[0-5]\d|\+(?:1[2-3]:[0-5]\d|14:00)|-12:00)$/;
const IANA_TIMEZONE_FORMAT_REGEX = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+$/;

const isValidUsageTimezone = (value: string): boolean => {
  if (value === 'UTC' || value === 'GMT') {
    return true;
  }
  if (FIXED_UTC_OFFSET_REGEX.test(value)) {
    return true;
  }
  if (!IANA_TIMEZONE_FORMAT_REGEX.test(value) || value === 'Etc/Unknown') {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

/**
 * 时区桶聚合参数校验：支持标准 IANA 时区名（如 `UTC`、`Asia/Shanghai`、`America/New_York`）
 * 与有效固定偏移（`-12:00` ~ `+14:00`），拒绝空串、非法时区及表达式注入字符。
 */
export const UsageTimezoneSchema = z
  .string()
  .trim()
  .min(1)
  .refine(isValidUsageTimezone, { message: 'Invalid IANA timezone or UTC offset' });

// 兼容历史字符串形态数值字段的十进制有限数字串正则，
// 拒绝空串、非十进制字面量（`0x10`/`0b10`/`0o10`）及非有限字面量（`NaN`/`Infinity`）。
const LEGACY_DECIMAL_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * 历史数值读归约 Schema：兼容有限数字与历史十进制数字串（允许首尾空白，如 `' 12.5 '`），
 * 拒绝空串、非十进制/非数字串、`NaN`/`Infinity` 与布尔值，并将 `-0` 规整为 `0`。
 */
const FiniteNumericReadSchema = z.preprocess((val) => {
  if (typeof val === 'number') {
    return val === 0 ? 0 : val;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!LEGACY_DECIMAL_NUMBER_RE.test(trimmed)) {
      return val;
    }
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      return parsed === 0 ? 0 : parsed;
    }
  }
  return val;
}, z.number().finite());

const OptionalUsageItemTypeReadSchema = z
  .number()
  .int()
  .nullish()
  .pipe(optionalFallbackEnum(UsageItemTypeEnum));

/**
 * 兼容历史 `usages.list[].modelId` 三类形态：
 * BSON ObjectId 对象、大小写 24-hex 字符串及历史非 ObjectId 模型名。
 */
const OptionalUsageModelIdReadSchema = z.preprocess((val) => {
  if (val === null || val === undefined) {
    return undefined;
  }
  if (typeof val === 'string') {
    return normalizeEntityId(val);
  }
  if (typeof val === 'object' && 'toHexString' in val && typeof val.toHexString === 'function') {
    return normalizeEntityId(String(val.toHexString()));
  }
  return val;
}, z.string().optional());

const OptionalUsedCacheTokensReadSchema = FiniteNumericReadSchema.nullish().transform((val) =>
  val === null || val === undefined ? undefined : getUsedCacheTokens(val)
);

type DefinedFields<T extends Record<string, unknown>> = {
  [K in keyof T]?: Exclude<T[K], undefined>;
};

const omitUndefinedFields = <T extends Record<string, unknown>>(obj: T): DefinedFields<T> => {
  const result: DefinedFields<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      Reflect.set(result, key, value);
    }
  }
  return result;
};

/** 历史内嵌 `usages.list[]` 单条只读兼容契约（新写统一落 `usage_items`）。 */
const LegacyUsageListItemReadSchema = z
  .object({
    moduleName: nullishToDefault(z.string(), ''),
    amount: nullishToDefault(FiniteNumericReadSchema, 0),
    itemType: OptionalUsageItemTypeReadSchema,
    modelId: OptionalUsageModelIdReadSchema,
    model: optionalNullToUndefined(z.string()),
    inputTokens: optionalNullToUndefined(FiniteNumericReadSchema),
    outputTokens: optionalNullToUndefined(FiniteNumericReadSchema),
    totalTokens: optionalNullToUndefined(FiniteNumericReadSchema),
    cacheReadTokens: OptionalUsedCacheTokensReadSchema,
    cacheCreationTokens: OptionalUsedCacheTokensReadSchema,
    charsLength: optionalNullToUndefined(FiniteNumericReadSchema),
    duration: optionalNullToUndefined(FiniteNumericReadSchema),
    pages: optionalNullToUndefined(FiniteNumericReadSchema),
    count: optionalNullToUndefined(FiniteNumericReadSchema),
    tokens: optionalNullToUndefined(FiniteNumericReadSchema)
  })
  .transform((item) => ({
    moduleName: item.moduleName,
    amount: item.amount,
    ...omitUndefinedFields({
      itemType: item.itemType,
      modelId: item.modelId,
      model: item.model,
      inputTokens: item.inputTokens,
      outputTokens: item.outputTokens,
      totalTokens: item.totalTokens,
      cacheReadTokens: item.cacheReadTokens,
      cacheCreationTokens: item.cacheCreationTokens,
      charsLength: item.charsLength,
      duration: item.duration,
      pages: item.pages,
      count: item.count,
      tokens: item.tokens
    })
  }));
export type LegacyUsageListItemDTO = z.infer<typeof LegacyUsageListItemReadSchema>;

/** 历史内嵌 `usages.list` 只读数组归约：隔离坏元素，空数组/缺失归约为 `undefined`。 */
const OptionalLegacyUsageListReadSchema = z
  .array(z.unknown())
  .nullish()
  .transform((items): LegacyUsageListItemDTO[] | undefined => {
    if (!items || items.length === 0) {
      return undefined;
    }
    const parsedItems: LegacyUsageListItemDTO[] = [];
    for (const rawItem of items) {
      const parsed = LegacyUsageListItemReadSchema.safeParse(rawItem);
      if (parsed.success) {
        parsedItems.push(parsed.data);
      }
    }
    return parsedItems.length > 0 ? parsedItems : undefined;
  });

const UsageDomainBaseReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  source: UsageSourceSchema,
  appName: nullishToDefault(z.string(), ''),
  totalPoints: nullishToDefault(FiniteNumericReadSchema, 0),
  time: PersistedDateSchema,
  appId: optionalNullToUndefined(EntityIdSchema),
  skillId: optionalNullToUndefined(EntityIdSchema),
  datasetId: optionalNullToUndefined(EntityIdSchema),
  list: OptionalLegacyUsageListReadSchema
});

export const UsageDomainReadSchema = UsageDomainBaseReadSchema.transform((doc) => ({
  _id: doc._id,
  teamId: doc.teamId,
  tmbId: doc.tmbId,
  source: doc.source,
  appName: doc.appName,
  totalPoints: doc.totalPoints,
  time: doc.time,
  ...omitUndefinedFields({
    appId: doc.appId,
    skillId: doc.skillId,
    datasetId: doc.datasetId,
    list: doc.list
  })
}));
export type UsageDomainDTO = z.infer<typeof UsageDomainReadSchema>;

/**
 * 导出窄视图 `tmbId` 只读容错归约：
 * 与基线 Mongoose 游标 + `getTeamMemberMap`（忽略无效 ObjectId）+ `?? 'unknown'` 保持一致：
 * 合法 24-hex / BSON ObjectId 归一化为小写 `EntityId` 供批量回填成员名；
 * `null`、缺失或无法解析为 `EntityId` 的历史脏值归约为 `undefined`，
 * 避免因单个坏成员 ID 在 `parseList` 丢弃已通过权限和查询筛选的整条历史账单，使导出器按基线将成员名填为 `'unknown'`。
 */
const ExportTmbIdReadSchema = z.unknown().transform((val): string | undefined => {
  if (Array.isArray(val)) {
    return undefined;
  }
  const parsed = EntityIdSchema.safeParse(val);
  return parsed.success ? parsed.data : undefined;
});

/**
 * 导出窄视图 `totalPoints` 只读容错归约：
 * 与基线 Mongoose 游标水合 + `String(doc.totalPoints ?? '')` 保持一致：
 * 合法有限数值（含十进制数字串与 `Decimal128` 规整结果）保留数值；
 * `null`、缺失或无法转为有限数字的历史脏值（如非数字串、空串、`NaN`、非标对象）归约为 `undefined`，
 * 避免因单个坏积分字段在 `parseList` 丢弃整条历史账单，使导出器按基线将积分单元格留空。
 */
const ExportTotalPointsReadSchema = z.unknown().transform((val): number | undefined => {
  const parsed = FiniteNumericReadSchema.safeParse(val);
  return parsed.success ? parsed.data : undefined;
});

/** CSV/XLSX 导出窄视图契约（严格投影基础字段，不拉取历史内嵌 `list` 数组；保留历史 `source: null`/未知来源、无法解析的 `tmbId` 与非数字 `totalPoints` 的基线输出）。 */
export const UsageExportRowReadSchema = UsageDomainBaseReadSchema.pick({
  _id: true,
  appName: true,
  time: true
}).extend({
  tmbId: ExportTmbIdReadSchema,
  source: nullishToDefault(z.string(), ''),
  totalPoints: ExportTotalPointsReadSchema
});
export type UsageExportRowDTO = z.infer<typeof UsageExportRowReadSchema>;

/** 批量合并写入前的账单归属窄视图契约，隔离无关历史字段。 */
export const UsageOwnerReadSchema = UsageDomainBaseReadSchema.pick({
  _id: true,
  teamId: true
});

export type UsageScopeKeyDTO = {
  teamId: string;
  usageId: string;
};

/** 看板按时区周期桶聚合的积分结果行契约（原生 `$sum` 仅汇总 BSON 数值）。 */
export const UsagePointsBucketReadSchema = z.object({
  date: PersistedDateSchema,
  totalPoints: nullishToDefault(z.number().finite(), 0)
});
export type UsagePointsBucketDTO = z.infer<typeof UsagePointsBucketReadSchema>;

/** 用量账单严格写契约（新写不接受已弃用的内嵌 `list`，明细统一写入 `usage_items`）。 */
export const CreateUsageWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  source: UsageSourceSchema,
  appName: z.string().default(''),
  totalPoints: z.number().finite(),
  time: PersistedDateSchema.optional(),
  appId: EntityIdStringSchema.optional(),
  skillId: EntityIdStringSchema.optional(),
  datasetId: EntityIdStringSchema.optional(),
  trainingCollectionId: EntityIdStringSchema.optional()
});
export type CreateUsageWriteInput = z.input<typeof CreateUsageWriteSchema>;

/** 账单积分累加与版本锁推进写契约（单条更新强制携带 `teamId` 租户边界）。 */
export const IncrementUsagePointsWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  usageId: EntityIdStringSchema,
  totalPointsDelta: z.number().finite(),
  /** 为 `true` 时同步递增账单版本号（即使 `totalPointsDelta === 0` 也持有文档写锁以串行化训练明细补齐）。 */
  bumpVersion: z.boolean().optional().default(false),
  /** 是否刷新账单更新时间 `time`（默认 `true`；仅补齐预建训练明细时传 `false` 保持原时间戳）。 */
  touchTime: z.boolean().optional().default(true)
});
export type IncrementUsagePointsWriteInput = z.input<typeof IncrementUsagePointsWriteSchema>;

/**
 * 批量账单积分累加写契约：
 * - 传入 `teamId` 时按 `(teamId, _id)` 匹配（对齐 `persistConcatBillBatch` 基线）；
 * - 省略 `teamId` 时按 `_id` 匹配（对齐 `pushUsageItemsTimer` 基线，避免在结构迁移中单边改变父账单匹配口径）。
 */
export const BulkIncrementUsagePointsWriteSchema = IncrementUsagePointsWriteSchema.extend({
  teamId: EntityIdStringSchema.optional()
});
export type BulkIncrementUsagePointsWriteInput = z.input<
  typeof BulkIncrementUsagePointsWriteSchema
>;

/** 文档训练账单原子认领写契约（单次认领跨关账保留，防止旧账单重复绑定新轮次）。 */
export const ClaimTrainingUsageWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  usageId: EntityIdStringSchema,
  datasetId: EntityIdStringSchema,
  trainingCollectionId: EntityIdStringSchema
});
export type ClaimTrainingUsageWriteInput = z.input<typeof ClaimTrainingUsageWriteSchema>;

/** 用量查询成员范围（与权限解析器解耦，DB 无关）。 */
export type UsageQueryScope =
  | { kind: 'self'; tmbId: string }
  | { kind: 'all' }
  | { kind: 'members'; ids: readonly string[] }
  | { kind: 'none' };

/** 团队用量列表、导出与趋势看板共用的 DB 无关筛选参数。 */
export type UsageTeamQueryFilter = {
  teamId: string;
  scope: UsageQueryScope;
  dateStart: Date;
  dateEnd: Date;
  /** `undefined` 表示全部来源；空数组 `[]` 表示空集合（短路返回空结果）。 */
  sources?: readonly UsageSource[];
  projectName?: string;
};

export type UsageRepository = {
  create: (params: { data: CreateUsageWriteInput } & DbWriteOptions) => Promise<UsageDomainDTO>;

  createMany: (
    params: { items: readonly CreateUsageWriteInput[] } & DbWriteOptions
  ) => Promise<string[]>;

  claimTrainingBill: (params: ClaimTrainingUsageWriteInput & DbWriteOptions) => Promise<boolean>;

  incrementPoints: (params: IncrementUsagePointsWriteInput & DbWriteOptions) => Promise<boolean>;

  /**
   * 批量累加父账单积分与版本号，返回所有更新操作实际命中的父账单数 `matchedCount`。
   * 每条输入传入 `teamId` 时按 `(teamId, _id)` 匹配，省略时按 `_id` 匹配以保持既有异步队列基线行为。
   */
  bulkIncrementPoints: (
    params: { items: readonly BulkIncrementUsagePointsWriteInput[] } & DbWriteOptions
  ) => Promise<number>;

  /**
   * 按 `usageIds` 批量查询存量父账单及其实际归属团队，供异步批处理精确区分
   * 归属匹配、跨团队错配（父账单存在但属于其他团队）与父账单缺失/已过期三类场景。
   */
  listOwnersByIds: (
    params: { usageIds: readonly string[] } & DbReadOptions
  ) => Promise<UsageScopeKeyDTO[]>;

  findTeamPage: (
    params: UsageTeamQueryFilter & {
      offset?: number;
      limit?: number;
    } & DbReadOptions
  ) => Promise<{ total: number; list: UsageDomainDTO[] }>;

  findTeamExportPage: (
    params: UsageTeamQueryFilter & {
      cursor?: string;
      limit?: number;
    } & DbReadOptions
  ) => Promise<{ items: UsageExportRowDTO[]; nextCursor?: string }>;

  aggregateTeamDashboardPoints: (
    params: UsageTeamQueryFilter & {
      timezone?: string;
      granularity?: UsageDashboardGranularity;
    } & DbReadOptions
  ) => Promise<UsagePointsBucketDTO[]>;

  aggregateAdminCostPoints: (
    params: {
      startTime: Date;
      sources?: readonly UsageSource[];
      timezone?: string;
      granularity?: UsageDashboardGranularity;
    } & DbReadOptions
  ) => Promise<UsagePointsBucketDTO[]>;
};
