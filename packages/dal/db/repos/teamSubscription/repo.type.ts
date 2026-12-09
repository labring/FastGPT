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
import { PersistedDateSchema } from '../../parse';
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

/** 写路径数值契约：拒绝 `NaN` 与非有限数值（`Infinity`），允许小数（兼容历史积分余额与管理后台输入）。 */
const FiniteWriteNumberSchema = z.number().finite();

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

const TeamSubscriptionBaseReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  type: TeamSubscriptionTypeSchema,
  startTime: PersistedDateSchema,
  expiredTime: PersistedDateSchema,

  currentMode: optionalFallbackEnum(SubModeEnum),
  nextMode: optionalFallbackEnum(SubModeEnum),
  currentSubLevel: optionalNullToUndefined(TeamSubscriptionStandardLevelSchema),
  nextSubLevel: optionalFallbackEnum(StandardSubLevelEnum),

  maxTeamMember: optionalNullToUndefined(PersistedSubscriptionNumberSchema),
  maxApp: optionalNullToUndefined(PersistedSubscriptionNumberSchema),
  maxDataset: optionalNullToUndefined(PersistedSubscriptionNumberSchema),

  requestsPerMinute: optionalNullToUndefined(PersistedSubscriptionNumberSchema),
  chatHistoryStoreDuration: optionalNullToUndefined(PersistedSubscriptionNumberSchema),
  maxDatasetSize: optionalNullToUndefined(PersistedSubscriptionNumberSchema),
  websiteSyncPerDataset: optionalNullToUndefined(PersistedSubscriptionNumberSchema),
  appRegistrationCount: optionalNullToUndefined(PersistedSubscriptionNumberSchema),
  auditLogStoreDuration: optionalNullToUndefined(PersistedSubscriptionNumberSchema),
  ticketResponseTime: optionalNullToUndefined(PersistedSubscriptionNumberSchema),
  customDomain: optionalNullToUndefined(PersistedSubscriptionNumberSchema),

  maxUploadFileSize: optionalNullToUndefined(PersistedSubscriptionNumberSchema),
  maxUploadFileCount: optionalNullToUndefined(PersistedSubscriptionNumberSchema),

  canHideShareBrandOverride: optionalNullToUndefined(z.boolean()),
  enableSandbox: optionalNullToUndefined(z.boolean()),

  totalPoints: optionalNullToUndefined(PersistedSubscriptionNumberSchema),
  surplusPoints: optionalNullToUndefined(PersistedSubscriptionNumberSchema),

  currentExtraDatasetSize: optionalNullToUndefined(PersistedSubscriptionNumberSchema)
});

/** 团队订阅完整领域读模型契约（剔除 `undefined` 可选属性以与 `.lean()` 形态 1:1 对齐）。 */
export const TeamSubscriptionReadSchema = TeamSubscriptionBaseReadSchema.transform((doc) => ({
  _id: doc._id,
  teamId: doc.teamId,
  type: doc.type,
  startTime: doc.startTime,
  expiredTime: doc.expiredTime,
  ...omitUndefinedFields({
    currentMode: doc.currentMode,
    nextMode: doc.nextMode,
    currentSubLevel: doc.currentSubLevel,
    nextSubLevel: doc.nextSubLevel,
    maxTeamMember: doc.maxTeamMember,
    maxApp: doc.maxApp,
    maxDataset: doc.maxDataset,
    requestsPerMinute: doc.requestsPerMinute,
    chatHistoryStoreDuration: doc.chatHistoryStoreDuration,
    maxDatasetSize: doc.maxDatasetSize,
    websiteSyncPerDataset: doc.websiteSyncPerDataset,
    appRegistrationCount: doc.appRegistrationCount,
    auditLogStoreDuration: doc.auditLogStoreDuration,
    ticketResponseTime: doc.ticketResponseTime,
    customDomain: doc.customDomain,
    maxUploadFileSize: doc.maxUploadFileSize,
    maxUploadFileCount: doc.maxUploadFileCount,
    canHideShareBrandOverride: doc.canHideShareBrandOverride,
    enableSandbox: doc.enableSandbox,
    totalPoints: doc.totalPoints,
    surplusPoints: doc.surplusPoints,
    currentExtraDatasetSize: doc.currentExtraDatasetSize
  })
}));
export type TeamSubscriptionDTO = z.infer<typeof TeamSubscriptionReadSchema>;

/** 过期套餐清理埋点窄投影读契约（仅包含埋点消费的 7 个基础字段）。 */
export const TeamSubscriptionExpiredTrackReadSchema = TeamSubscriptionBaseReadSchema.pick({
  _id: true,
  teamId: true,
  type: true,
  startTime: true,
  expiredTime: true,
  totalPoints: true,
  surplusPoints: true
}).transform((doc) => ({
  _id: doc._id,
  teamId: doc.teamId,
  type: doc.type,
  startTime: doc.startTime,
  expiredTime: doc.expiredTime,
  ...omitUndefinedFields({
    totalPoints: doc.totalPoints,
    surplusPoints: doc.surplusPoints
  })
}));
export type TeamSubscriptionExpiredTrackDTO = z.infer<
  typeof TeamSubscriptionExpiredTrackReadSchema
>;

/** 到期提醒扫描窄投影读契约（仅包含提醒文案所需的 8 个字段）。 */
export const TeamSubscriptionExpireSoonReadSchema = TeamSubscriptionBaseReadSchema.pick({
  _id: true,
  teamId: true,
  type: true,
  currentSubLevel: true,
  currentExtraDatasetSize: true,
  totalPoints: true,
  surplusPoints: true,
  expiredTime: true
}).transform((doc) => ({
  _id: doc._id,
  teamId: doc.teamId,
  type: doc.type,
  expiredTime: doc.expiredTime,
  ...omitUndefinedFields({
    currentSubLevel: doc.currentSubLevel,
    currentExtraDatasetSize: doc.currentExtraDatasetSize,
    totalPoints: doc.totalPoints,
    surplusPoints: doc.surplusPoints
  })
}));
export type TeamSubscriptionExpireSoonDTO = z.infer<typeof TeamSubscriptionExpireSoonReadSchema>;

/** 免费账号清理扫描窄投影读契约（仅包含 `_id`、`teamId`、`expiredTime`）。 */
export const TeamSubscriptionFreeExpireReadSchema = TeamSubscriptionBaseReadSchema.pick({
  _id: true,
  teamId: true,
  expiredTime: true
});
export type TeamSubscriptionFreeExpireDTO = z.infer<typeof TeamSubscriptionFreeExpireReadSchema>;

/** 审计日志/对话历史保留期清理窄投影读契约（仅拉取团队 ID、当前等级与目标保留天数）。 */
export const TeamSubscriptionRetentionReadSchema = z
  .object({
    _id: EntityIdSchema,
    teamId: EntityIdSchema,
    currentSubLevel: TeamSubscriptionStandardLevelSchema,
    duration: optionalNullToUndefined(PersistedSubscriptionNumberSchema)
  })
  .transform((doc) => ({
    _id: doc._id,
    teamId: doc.teamId,
    currentSubLevel: doc.currentSubLevel,
    ...omitUndefinedFields({
      duration: doc.duration
    })
  }));
export type TeamSubscriptionRetentionDTO = z.infer<typeof TeamSubscriptionRetentionReadSchema>;

/** 新建团队订阅写契约（字段集合 1:1 对齐 `team_subscriptions` 物理结构）。 */
export const CreateTeamSubscriptionWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  type: TeamSubscriptionTypeWriteSchema,
  startTime: PersistedDateSchema.optional(),
  expiredTime: PersistedDateSchema,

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

  canHideShareBrandOverride: z.boolean().optional(),
  enableSandbox: z.boolean().optional(),

  totalPoints: FiniteWriteNumberSchema.optional(),
  surplusPoints: FiniteWriteNumberSchema.optional(),

  currentExtraDatasetSize: FiniteWriteNumberSchema.optional()
});
export type CreateTeamSubscriptionWriteInput = z.input<typeof CreateTeamSubscriptionWriteSchema>;

/**
 * 局部更新团队订阅写契约：
 * - `undefined` 表示不修改对应字段；
 * - 13 个数值配额覆盖字段传入 `null` 显式写回 `null`（与既有管理后台清空覆盖行为 1:1 一致）；
 * - `canHideShareBrandOverride` / `enableSandbox` 传入 `null` 显式移除该字段（MongoDB `$unset`）。
 */
export const UpdateTeamSubscriptionWriteSchema = z.object({
  startTime: PersistedDateSchema.optional(),
  expiredTime: PersistedDateSchema.optional(),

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

  canHideShareBrandOverride: z.boolean().nullable().optional(),
  enableSandbox: z.boolean().nullable().optional(),

  totalPoints: FiniteWriteNumberSchema.optional(),
  surplusPoints: FiniteWriteNumberSchema.optional(),

  currentExtraDatasetSize: FiniteWriteNumberSchema.optional()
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

  listByTeam: (
    params: {
      teamId: string;
      type?: TeamSubscriptionType;
      activeAfter?: Date;
      sortByExpiredTime?: TeamSubscriptionSortDirection;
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
