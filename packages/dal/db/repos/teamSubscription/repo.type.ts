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
import { omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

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
  reason: '标准套餐等级直接参与权益权重排序、计费扣减与唯一约束，不可静默降级'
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
 * - 允许历史小数值（如 `totalPoints: 1000.25`、`surplusPoints: 750.125`、`maxUploadFileSize: 1.5`）；
 * - 显式拒绝 `NaN`、字符串、布尔等非数值脏数据，并将 `-0` 规整为 `0`。
 */
const PersistedSubscriptionNumberSchema = z
  .custom<number>((val) => typeof val === 'number' && !Number.isNaN(val), {
    message: 'Expected non-NaN number'
  })
  .transform((val) => (val === 0 ? 0 : val));

/** 旧套餐可存十进制字符串天数。仅在保留期读边界恢复，空串、布尔和非整数不能被强转为 0。 */
const RetentionValueReadSchema = z.preprocess(
  (value) =>
    typeof value === 'string' && /^\d+$/.test(value.trim()) && Number.isSafeInteger(Number(value))
      ? Number(value)
      : value,
  PersistedSubscriptionNumberSchema
);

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
  currentSubLevel: optionalNullToUndefined(TeamSubscriptionStandardLevelSchema),
  nextSubLevel: optionalFallbackEnum(StandardSubLevelEnum),

  // 13 个数值配额覆盖字段需保留显式清空（BSON null）与原本缺失（undefined）的区分，
  // 保证管理端直查/聚合与团队套餐列表序列化结果 1:1 一致。
  maxTeamMember: PersistedSubscriptionNumberSchema.nullish(),
  maxApp: PersistedSubscriptionNumberSchema.nullish(),
  maxDataset: PersistedSubscriptionNumberSchema.nullish(),

  requestsPerMinute: PersistedSubscriptionNumberSchema.nullish(),
  chatHistoryStoreDuration: RetentionValueReadSchema.nullish(),
  maxDatasetSize: PersistedSubscriptionNumberSchema.nullish(),
  websiteSyncPerDataset: PersistedSubscriptionNumberSchema.nullish(),
  appRegistrationCount: PersistedSubscriptionNumberSchema.nullish(),
  auditLogStoreDuration: RetentionValueReadSchema.nullish(),
  ticketResponseTime: PersistedSubscriptionNumberSchema.nullish(),
  customDomain: PersistedSubscriptionNumberSchema.nullish(),

  maxUploadFileSize: PersistedSubscriptionNumberSchema.nullish(),
  maxUploadFileCount: PersistedSubscriptionNumberSchema.nullish(),

  canHideShareBrandOverride: optionalNullToUndefined(z.boolean()),
  enableSandbox: optionalNullToUndefined(z.boolean()),

  // 积分字段保留 BSON null 与真正缺失（undefined）的区分，使续期（addStandardSub）与清理
  // （clearFreeSubOverPoints）1:1 复现旧 Mongoose 口径（null 按 0 运算，undefined 触发失败回滚）。
  totalPoints: PersistedSubscriptionNumberSchema.nullish(),
  surplusPoints: PersistedSubscriptionNumberSchema.nullish(),

  currentExtraDatasetSize: optionalNullToUndefined(PersistedSubscriptionNumberSchema)
});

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

const CleanupDurationSchema = RetentionValueReadSchema.pipe(z.int().nonnegative()).nullish();

/** 记录级保留期优先。只有缺省时才依赖套餐等级，无法判定的行必须显式交给清理任务隔离。 */
export const TeamSubscriptionRetentionReadSchema = TeamSubscriptionBaseReadSchema.pick({
  _id: true,
  teamId: true
})
  .extend({
    currentSubLevel: z.unknown(),
    duration: z.unknown()
  })
  .transform(({ _id, teamId, currentSubLevel, duration }) => {
    const level = TeamSubscriptionBaseReadSchema.shape.currentSubLevel.safeParse(currentSubLevel);
    const days = CleanupDurationSchema.safeParse(duration);
    const invalidRetention =
      !days.success || ((days.data === undefined || days.data === null) && !level.success);
    return {
      _id,
      teamId,
      ...omitUndefinedFields({
        currentSubLevel: level.data,
        duration: days.data ?? undefined,
        invalidRetention: invalidRetention || undefined
      })
    };
  });
export type TeamSubscriptionRetentionDTO = z.infer<typeof TeamSubscriptionRetentionReadSchema>;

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
  chatHistoryStoreDuration: FiniteWriteNumberSchema.nullable().optional(),
  maxDatasetSize: FiniteWriteNumberSchema.nullable().optional(),
  websiteSyncPerDataset: FiniteWriteNumberSchema.nullable().optional(),
  appRegistrationCount: FiniteWriteNumberSchema.nullable().optional(),
  auditLogStoreDuration: FiniteWriteNumberSchema.nullable().optional(),
  ticketResponseTime: FiniteWriteNumberSchema.nullable().optional(),
  customDomain: FiniteWriteNumberSchema.nullable().optional(),

  maxUploadFileSize: FiniteWriteNumberSchema.nullable().optional(),
  maxUploadFileCount: FiniteWriteNumberSchema.nullable().optional(),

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

  hasExtraPlan: (params: { teamId: string } & DbReadOptions) => Promise<boolean>;

  findAdminPage: (
    params: {
      teamId?: string;
      offset?: number;
      limit?: number;
    } & DbReadOptions
  ) => Promise<{ total: number; list: TeamSubscriptionDTO[] }>;

  listExpiredForTrack: (
    params: {
      before: Date;
      standardLevels: readonly TeamSubscriptionStandardLevel[];
    } & DbReadOptions
  ) => Promise<TeamSubscriptionExpiredTrackDTO[]>;

  listExpiredNonFreeStandardPlans: (
    params: {
      before: Date;
    } & DbReadOptions
  ) => Promise<TeamSubscriptionDTO[]>;

  listStartedStandardRetentionByTeams: (
    params: {
      teamIds: readonly string[];
      startedAtOrBefore: Date;
      durationField: TeamSubscriptionRetentionField;
    } & DbReadOptions
  ) => Promise<TeamSubscriptionRetentionDTO[]>;

  listExpiringSoon: (
    params: {
      startTime: Date;
      endTime: Date;
    } & DbReadOptions
  ) => Promise<TeamSubscriptionExpireSoonDTO[]>;

  listFreePlansExpiringBetween: (
    params: {
      minExpiredTime: Date;
      maxExpiredTime: Date;
    } & DbReadOptions
  ) => Promise<TeamSubscriptionFreeExpireDTO[]>;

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

  updateFirstStandardPlanByTeam: (
    params: {
      teamId: string;
      data: UpdateTeamSubscriptionWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /**
   * 原子扣减/增加最早到期且有可用余额（`surplusPoints >= 0`）的套餐积分（`standard` 或 `extraPoints`）。
   * 命中并完成更新返回 `true`，无满足条件套餐返回 `false`。
   */
  incrementEarliestAvailablePoints: (
    params: {
      teamId: string;
      delta: number;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按团队与标准套餐等级原子累加/扣减剩余积分（用于无可用余额时回退扣减免费版）。 */
  incrementStandardPlanPoints: (
    params: {
      teamId: string;
      level: TeamSubscriptionStandardLevel;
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

  deleteExpiredStandardByLevels: (
    params: {
      levels: readonly TeamSubscriptionStandardLevel[];
      before: Date;
    } & DbWriteOptions
  ) => Promise<number>;
};
