import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { optionalFallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import {
  StandardSubLevelEnum,
  SubModeEnum,
  SubTypeEnum
} from '@fastgpt/global/support/wallet/sub/constants';
import { StandardSubLevelReadSchema } from '@fastgpt/global/support/wallet/sub/type';
import { omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../types';

/** 管理端套餐分页列表默认每页条数。 */
export const DEFAULT_TEAM_SUBSCRIPTION_PAGE_LIMIT = 20;
/** 管理端套餐分页列表单页条数上限（对齐 OpenAPI `PaginationPageSizeLimit`）。 */
export const MAX_TEAM_SUBSCRIPTION_PAGE_LIMIT = PaginationPageSizeLimit;

export type TeamSubscriptionType = `${SubTypeEnum}`;
export const TeamSubscriptionTypeSchema = strictEnum(SubTypeEnum, {
  reason: '团队订阅类型决定权益与扣费路由，不可静默降级为未知类型'
});
const TeamSubscriptionTypeWriteSchema = strictEnum(
  Object.values(SubTypeEnum) as [TeamSubscriptionType, ...TeamSubscriptionType[]],
  {
    reason: '团队订阅写路径类型入参强校验，同时兼容枚举成员与字符串字面量联合类型'
  }
);

export type TeamSubscriptionMode = `${SubModeEnum}`;
export const TeamSubscriptionModeSchema = strictEnum(
  Object.values(SubModeEnum) as [TeamSubscriptionMode, ...TeamSubscriptionMode[]],
  {
    reason: '团队订阅写路径计费周期入参强校验，拒绝非法周期值'
  }
);

export type TeamSubscriptionStandardLevel = `${StandardSubLevelEnum}`;
export const TeamSubscriptionStandardLevelSchema = strictEnum(StandardSubLevelEnum, {
  reason: '按等级精确查询、删除和更新时必须拒绝未知等级'
});
const TeamSubscriptionStandardLevelWriteSchema = strictEnum(
  Object.values(StandardSubLevelEnum) as [
    TeamSubscriptionStandardLevel,
    ...TeamSubscriptionStandardLevel[]
  ],
  {
    reason: '团队订阅写路径标准套餐等级入参强校验，同时兼容枚举成员与字符串字面量联合类型'
  }
);

export const TeamSubscriptionRetentionFieldSchema = strictEnum(
  ['auditLogStoreDuration', 'chatHistoryStoreDuration'] as const,
  {
    reason: '保留期清理任务仅支持读取审计日志或对话历史保留天数窄投影字段'
  }
);
export type TeamSubscriptionRetentionField = z.infer<typeof TeamSubscriptionRetentionFieldSchema>;

export const TeamSubscriptionSortDirectionSchema = strictEnum(['asc', 'desc'] as const, {
  reason: '订阅列表排序方向入参强校验'
});
export type TeamSubscriptionSortDirection = z.infer<typeof TeamSubscriptionSortDirectionSchema>;

export const TeamSubscriptionReadPreferenceSchema = strictEnum(
  ['primary', 'primaryPreferred', 'secondary', 'secondaryPreferred', 'nearest'] as const,
  {
    reason: '团队订阅读节点偏好入参强校验，1:1 保留既有标准套餐查询选项'
  }
);
export type TeamSubscriptionReadPreference = z.infer<typeof TeamSubscriptionReadPreferenceSchema>;

/**
 * 持久化订阅数值读契约：
 * - 允许历史无限值（`Infinity` / `-Infinity`，由业务层 `normalizeUnlimitedValue` 归约为 `null`）；
 * - 允许历史小数值（如 `totalPoints: 1000.25`、`surplusPoints: 750.125`）；
 * - 显式拒绝 `NaN`、字符串、布尔等非数值脏数据，并将 `-0` 规整为 `0`。
 */
const PersistedSubscriptionNumberSchema = z
  .custom<number>((val) => typeof val === 'number' && !Number.isNaN(val), {
    message: 'Expected non-NaN number'
  })
  .transform((val) => (val === 0 ? 0 : val));

/** 旧套餐的配额允许十进制整数字符串。仅在读侧转换，不将空串或布尔值强转为 0，账务字段仍严格校验。 */
const QuotaValueReadSchema = z.preprocess(
  (value) =>
    typeof value === 'string' && /^\d+$/.test(value.trim()) && Number.isSafeInteger(Number(value))
      ? Number(value)
      : value,
  PersistedSubscriptionNumberSchema
);

const UploadLimitSchema = z.int().nonnegative().nullish();

/** 写路径数值契约：拒绝 `NaN` 与非有限数值（`Infinity`），允许小数（兼容历史积分余额与管理后台输入）。 */
const FiniteWriteNumberSchema = z.number().finite();

const TeamSubscriptionBaseReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  type: TeamSubscriptionTypeSchema,
  // 历史管理接口传空串 startTime 时旧 Mongoose castDate 会落库 BSON null，且 Mongo Schema 未设 required；
  // 旧管理更新接口（updateOne 默认不触发 required 校验）传空串 expiredTime 也会落库 BSON null；
  // 两者均保留 null 与缺失（undefined）的区分，避免 listByTeam 汇总积分包时跳过记录或 findById 修正日期时 500。
  startTime: PersistedDateSchema.nullish(),
  expiredTime: PersistedDateSchema.nullish(),

  currentMode: optionalFallbackEnum(SubModeEnum),
  nextMode: optionalFallbackEnum(SubModeEnum),
  currentSubLevel: optionalNullToUndefined(StandardSubLevelReadSchema),
  nextSubLevel: optionalNullToUndefined(StandardSubLevelReadSchema),

  // 13 个数值配额覆盖字段需保留显式清空（BSON null）与原本缺失（undefined）的区分，
  // 保证管理端直查/聚合与团队套餐列表序列化结果 1:1 一致。
  maxTeamMember: QuotaValueReadSchema.nullish(),
  maxApp: QuotaValueReadSchema.nullish(),
  maxDataset: QuotaValueReadSchema.nullish(),

  requestsPerMinute: QuotaValueReadSchema.nullish(),
  teamModelRequestsPerMinute: QuotaValueReadSchema.nullish(),
  chatHistoryStoreDuration: QuotaValueReadSchema.nullish(),
  maxDatasetSize: QuotaValueReadSchema.nullish(),
  websiteSyncPerDataset: QuotaValueReadSchema.nullish(),
  appRegistrationCount: QuotaValueReadSchema.nullish(),
  auditLogStoreDuration: QuotaValueReadSchema.nullish(),
  ticketResponseTime: QuotaValueReadSchema.nullish(),
  customDomain: QuotaValueReadSchema.nullish(),

  maxUploadFileSize: UploadLimitSchema,
  maxUploadFileCount: UploadLimitSchema,

  canHideShareBrandOverride: optionalNullToUndefined(z.boolean()),
  enableSandbox: optionalNullToUndefined(z.boolean()),

  // 积分字段保留 BSON null 与真正缺失（undefined）的区分，使续期（addStandardSub）与清理
  // （clearFreeSubOverPoints）1:1 复现旧 Mongoose 口径（null 按 0 运算，undefined 触发失败回滚）。
  totalPoints: PersistedSubscriptionNumberSchema.nullish(),
  surplusPoints: PersistedSubscriptionNumberSchema.nullish(),

  currentExtraDatasetSize: optionalNullToUndefined(PersistedSubscriptionNumberSchema)
});

/** 团队订阅持久化数值字段清单（供 Mongo Decimal128/Long 读归一化及跨集合搜索视图复用）。 */
export const TEAM_SUBSCRIPTION_NUMERIC_FIELDS = [
  'maxTeamMember',
  'maxApp',
  'maxDataset',
  'requestsPerMinute',
  'teamModelRequestsPerMinute',
  'chatHistoryStoreDuration',
  'maxDatasetSize',
  'websiteSyncPerDataset',
  'appRegistrationCount',
  'auditLogStoreDuration',
  'ticketResponseTime',
  'customDomain',
  'maxUploadFileSize',
  'maxUploadFileCount',
  'totalPoints',
  'surplusPoints',
  'currentExtraDatasetSize'
] as const;

/** 团队订阅完整领域读模型契约（剔除 `undefined` 可选属性、保留显式 `null` 以与 `.lean()` 形态 1:1 对齐）。 */
export const TeamSubscriptionReadSchema = TeamSubscriptionBaseReadSchema.transform(
  ({ _id, teamId, type, ...optionalFields }) => ({
    _id,
    teamId,
    type,
    ...omitUndefinedFields(optionalFields)
  })
);
export type TeamSubscriptionDTO = z.infer<typeof TeamSubscriptionReadSchema>;

export const TeamPointCandidateReadSchema = TeamSubscriptionBaseReadSchema.pick({
  _id: true,
  teamId: true,
  type: true,
  currentSubLevel: true,
  startTime: true,
  expiredTime: true,
  surplusPoints: true
});

/** 过期套餐清理埋点窄投影读契约（仅包含埋点消费的 7 个基础字段；查询条件限定 `expiredTime <= before`，故必为有效日期）。 */
export const TeamSubscriptionExpiredTrackReadSchema = TeamSubscriptionBaseReadSchema.pick({
  _id: true,
  teamId: true,
  type: true,
  startTime: true,
  totalPoints: true,
  surplusPoints: true
})
  .extend({
    expiredTime: PersistedDateSchema
  })
  .transform(({ _id, teamId, type, expiredTime, ...optionalFields }) => ({
    _id,
    teamId,
    type,
    expiredTime,
    ...omitUndefinedFields(optionalFields)
  }));
export type TeamSubscriptionExpiredTrackDTO = z.infer<
  typeof TeamSubscriptionExpiredTrackReadSchema
>;

/** 到期提醒扫描窄投影读契约（仅包含提醒文案所需的 8 个字段；查询条件限定日期范围，故 `expiredTime` 必为有效日期）。 */
export const TeamSubscriptionExpireSoonReadSchema = TeamSubscriptionBaseReadSchema.pick({
  _id: true,
  teamId: true,
  type: true,
  currentSubLevel: true,
  currentExtraDatasetSize: true,
  totalPoints: true,
  surplusPoints: true
})
  .extend({
    expiredTime: PersistedDateSchema
  })
  .transform(({ _id, teamId, type, expiredTime, ...optionalFields }) => ({
    _id,
    teamId,
    type,
    expiredTime,
    ...omitUndefinedFields(optionalFields)
  }));
export type TeamSubscriptionExpireSoonDTO = z.infer<typeof TeamSubscriptionExpireSoonReadSchema>;

/** 免费账号清理扫描窄投影读契约（仅包含 `_id`、`teamId`、`expiredTime`；查询条件限定日期范围，故 `expiredTime` 必为有效日期）。 */
export const TeamSubscriptionFreeExpireReadSchema = TeamSubscriptionBaseReadSchema.pick({
  _id: true,
  teamId: true
}).extend({
  expiredTime: PersistedDateSchema
});
export type TeamSubscriptionFreeExpireDTO = z.infer<typeof TeamSubscriptionFreeExpireReadSchema>;

const CleanupDurationSchema = QuotaValueReadSchema.pipe(z.int().nonnegative()).nullish();

/** 当前套餐选择只读等级和日期，其他配额损坏不能阻塞记账。 */
export const TeamSubscriptionCandidateReadSchema = TeamSubscriptionBaseReadSchema.pick({
  _id: true,
  teamId: true,
  type: true,
  currentSubLevel: true,
  startTime: true,
  expiredTime: true
});

/** 清理遇到损坏的日期或天数时必须保留团队标识，不能丢行后按免费版删除，也不能中断整批。 */
export const TeamSubscriptionRetentionReadSchema = TeamSubscriptionCandidateReadSchema.extend({
  duration: CleanupDurationSchema.transform((value) => value ?? undefined)
}).or(
  TeamSubscriptionCandidateReadSchema.pick({ _id: true, teamId: true, type: true }).transform(
    (identity) => ({ ...identity, invalidRetention: true })
  )
);
export type TeamSubscriptionCandidateDTO = z.infer<typeof TeamSubscriptionCandidateReadSchema> & {
  duration?: number;
  invalidRetention?: boolean;
};

/**
 * 团队订阅可写共享字段单一事实源（创建与局部更新共用）：
 * - `startTime` 支持 `null`（兼容管理接口空串经旧 Mongoose `castDate` 持久化为 `null`）与 `undefined`（创建走默认当前时间，更新跳过）；
 * - `expiredTime` 在共享字段中允许 `null` / `undefined`（对齐旧管理后台 `updateOne` 空串写回 `null`），创建契约单独收紧为必填 `Date`；
 * - 13 个数值配额覆盖字段支持 `null` 显式清空与 `undefined` 跳过；
 * - 后续调整配额覆盖字段仅需在此处（及读模型）同步，避免创建与更新契约漂移。
 */
const TeamSubscriptionMutableFieldsWriteSchema = z.object({
  startTime: PersistedDateSchema.nullable().optional(),
  expiredTime: PersistedDateSchema.nullable().optional(),

  currentMode: TeamSubscriptionModeSchema.optional(),
  nextMode: TeamSubscriptionModeSchema.optional(),
  currentSubLevel: TeamSubscriptionStandardLevelWriteSchema.optional(),
  nextSubLevel: TeamSubscriptionStandardLevelWriteSchema.optional(),

  maxTeamMember: FiniteWriteNumberSchema.nullable().optional(),
  maxApp: FiniteWriteNumberSchema.nullable().optional(),
  maxDataset: FiniteWriteNumberSchema.nullable().optional(),

  requestsPerMinute: FiniteWriteNumberSchema.nullable().optional(),
  teamModelRequestsPerMinute: z.int().nonnegative().nullable().optional(),
  chatHistoryStoreDuration: FiniteWriteNumberSchema.nullable().optional(),
  maxDatasetSize: FiniteWriteNumberSchema.nullable().optional(),
  websiteSyncPerDataset: FiniteWriteNumberSchema.nullable().optional(),
  appRegistrationCount: FiniteWriteNumberSchema.nullable().optional(),
  auditLogStoreDuration: FiniteWriteNumberSchema.nullable().optional(),
  ticketResponseTime: FiniteWriteNumberSchema.nullable().optional(),
  customDomain: FiniteWriteNumberSchema.nullable().optional(),

  maxUploadFileSize: UploadLimitSchema,
  maxUploadFileCount: UploadLimitSchema,

  totalPoints: FiniteWriteNumberSchema.optional(),
  surplusPoints: FiniteWriteNumberSchema.optional(),

  currentExtraDatasetSize: FiniteWriteNumberSchema.optional()
});

/** 新建团队订阅写契约（从共享可写字段派生，补齐不可变标识字段、必填 `expiredTime` 与非空布尔覆盖）。 */
export const CreateTeamSubscriptionWriteSchema = TeamSubscriptionMutableFieldsWriteSchema.extend({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  type: TeamSubscriptionTypeWriteSchema,
  expiredTime: PersistedDateSchema,
  canHideShareBrandOverride: z.boolean().optional(),
  enableSandbox: z.boolean().optional()
});
export type CreateTeamSubscriptionWriteInput = z.input<typeof CreateTeamSubscriptionWriteSchema>;

/**
 * 局部更新团队订阅写契约（从共享可写字段派生）：
 * - `undefined` 表示不修改对应字段；
 * - `startTime` / `expiredTime` 传入 `null` 显式写回 `null`（与既有管理后台 `updateOne` 空串经 Mongoose `castDate` 落库行为 1:1 一致）；
 * - 13 个数值配额覆盖字段传入 `null` 显式写回 `null`（与既有管理后台清空覆盖行为 1:1 一致）；
 * - `canHideShareBrandOverride` / `enableSandbox` 传入 `null` 显式移除该字段（MongoDB `$unset`）。
 */
export const UpdateTeamSubscriptionWriteSchema = TeamSubscriptionMutableFieldsWriteSchema.extend({
  canHideShareBrandOverride: z.boolean().nullable().optional(),
  enableSandbox: z.boolean().nullable().optional()
});
export type UpdateTeamSubscriptionWriteInput = z.input<typeof UpdateTeamSubscriptionWriteSchema>;

// 以十进制文本传递扣款额。仅末笔可超扣，须同时匹配分摊时读到的正余量。
export type TeamPointDeduction = { id: string; amount: string; overdraftFrom?: string };

export type TeamSubscriptionRepository = {
  findById: (params: { id: string } & DbReadOptions) => Promise<TeamSubscriptionDTO | null>;

  findByTeamAndStandardLevel: (
    params: {
      teamId: string;
      level: TeamSubscriptionStandardLevel;
      excludeId?: string;
    } & DbReadOptions
  ) => Promise<TeamSubscriptionDTO | null>;

  /** 权益计算与套餐重排使用完整集合，解析失败时不得返回部分记录。 */
  listByTeam: (
    params: {
      teamId: string;
      type?: TeamSubscriptionType;
      activeAfter?: Date;
      sortByExpiredTime?: TeamSubscriptionSortDirection;
      /** 兼容既有 `getTeamStandPlan` 的显式读节点偏好；未传时遵循 `DbReadOptions`，携带 `tx` 时忽略。 */
      readPreference?: TeamSubscriptionReadPreference;
    } & DbReadOptions
  ) => Promise<TeamSubscriptionDTO[]>;

  hasPaidSubscription: (params: { teamId: string } & DbReadOptions) => Promise<boolean>;

  findAdminPage: (
    params: {
      teamId?: string;
      offset?: number;
      limit?: number;
    } & DbReadOptions
  ) => Promise<{ total: number; list: TeamSubscriptionDTO[] }>;

  /** @ob-pending [expiredScan.esrIndex] 补齐 (type, current_sub_level, expired_time, _id) 复合索引并核验过期标准套餐扫描不扫历史过期免费套餐 */
  listExpiredForTrack: (
    params: {
      before: Date;
      standardLevels: readonly TeamSubscriptionStandardLevel[];
    } & DbReadOptions
  ) => Promise<TeamSubscriptionExpiredTrackDTO[]>;

  /** @ob-pending [expiredScan.esrIndex] 补齐 (type, current_sub_level, expired_time, _id) 复合索引并核验非免费过期标准套餐扫描 */
  listExpiredNonFreeStandardPlans: (
    params: {
      before: Date;
    } & DbReadOptions
  ) => Promise<TeamSubscriptionDTO[]>;

  /** 返回标准套餐的窄投影，保留空日期，由权益层判断是否生效。 */
  listStandardPlanCandidates: (
    params: {
      teamIds: readonly string[];
      durationField?: TeamSubscriptionRetentionField;
    } & DbReadOptions
  ) => Promise<TeamSubscriptionCandidateDTO[]>;

  listExpiringSoon: (
    params: {
      startTime: Date;
      endTime: Date;
    } & DbReadOptions
  ) => Promise<TeamSubscriptionExpireSoonDTO[]>;

  /** @ob-pending [expiredScan.esrIndex] 补齐 (type, current_sub_level, expired_time, _id) 复合索引并核验免费套餐到期区间扫描 */
  listFreePlansExpiringBetween: (
    params: {
      minExpiredTime: Date;
      maxExpiredTime: Date;
    } & DbReadOptions
  ) => Promise<TeamSubscriptionFreeExpireDTO[]>;

  /** 按团队游标读取未过期订阅，返回单个付费订阅或多个订阅的团队。 */
  listReminderTeams?: (
    params: { activeAfter: Date; afterTeamId?: string; limit: number } & DbReadOptions
  ) => Promise<{ items: { teamId: string; notifyDataset: boolean }[]; nextCursor?: string }>;

  listTeamIdsWithMultipleActivePlans: (
    params: {
      activeAfter: Date;
    } & DbReadOptions
  ) => Promise<string[]>;

  create: (
    params: { data: CreateTeamSubscriptionWriteInput } & DbWriteOptions
  ) => Promise<TeamSubscriptionDTO>;

  updateById: (
    params: {
      id: string;
      data: UpdateTeamSubscriptionWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /**
   * 仅当记录仍为免费标准套餐且 `expiredTime` 等于 `expectedExpiredTime` 时原子更新。
   * - 新周期全额发放 `grantPoints`，已耗尽的套餐不重复抵扣超额消费。
   * - `id` 非法、无有效更新字段或已被并发重置/变更时返回 `false`；
   * - 条件命中时返回 `true`（同值写入语义与 `updateById` 一致）；
   * - 过渡期暂设为可选（待独立 OceanBase 适配 PR 接入后收紧为必填）。
   */
  resetExpiredFreePlanById?: (
    params: {
      id: string;
      expectedExpiredTime: Date;
      grantPoints: number;
      data: UpdateTeamSubscriptionWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;

  updateFirstStandardPlanByTeam: (
    params: {
      teamId: string;
      data: UpdateTeamSubscriptionWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 仅结算使用。null 表示无订阅，空列表表示没有可扣来源。末行可能是下一批积分包，不能越过它提前扣主套餐。 */
  listPointCandidates?: (params: { teamId: string; now: Date; tx: DbSession }) => Promise<{
    plans: (TeamSubscriptionDTO & { exactPoints?: string })[];
    nextSourceId?: string;
  } | null>;

  /** 在同一事务中扣减指定来源。任一来源失配必须中止整笔结算。 */
  deductPointSources?: (params: {
    teamId: string;
    deductions: readonly TeamPointDeduction[];
    tx: DbSession;
  }) => Promise<void>;

  /**
   * 原子扣减/增加最早到期且有可用余额（`surplusPoints >= 0`）的指定标准套餐或额外积分包。
   * 命中并完成更新返回 `true`，无满足条件套餐返回 `false`。
   */
  incrementEarliestAvailablePoints: (
    params: {
      teamId: string;
      /** 空集合只允许命中额外积分包。 */
      standardPlanIds: readonly string[];
      delta: number;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按团队与标准订阅 ID 原子记账，不能按等级猜测未知套餐的实际存储值。 */
  incrementStandardPlanPoints: (
    params: {
      teamId: string;
      id: string;
      delta: number;
    } & DbWriteOptions
  ) => Promise<boolean>;

  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;

  deleteByTeamAndStandardLevel: (
    params: {
      teamId: string;
      level: TeamSubscriptionStandardLevel;
    } & DbWriteOptions
  ) => Promise<number>;

  deleteExpiredByTypes: (
    params: {
      types: readonly TeamSubscriptionType[];
      before: Date;
    } & DbWriteOptions
  ) => Promise<number>;

  /** @ob-pending [expiredScan.esrIndex] 补齐 (type, current_sub_level, expired_time, _id) 复合索引并核验按等级删除过期标准套餐执行计划 */
  deleteExpiredStandardByLevels: (
    params: {
      levels: readonly TeamSubscriptionStandardLevel[];
      before: Date;
    } & DbWriteOptions
  ) => Promise<number>;
};
