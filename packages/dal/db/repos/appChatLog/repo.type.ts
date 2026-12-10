import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import type { AppLogTimespanEnum } from '@fastgpt/global/core/app/logs/constants';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { ChatIdSchema, ChatSourceSchema } from '@fastgpt/global/core/chat/schema';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 同一会话统计桶合并的默认滑动时间窗口（15 分钟）。 */
export const APP_CHAT_LOG_MERGE_WINDOW_MS = 15 * 60 * 1000;
/** 应用日志使用者分页查询默认条数。 */
export const DEFAULT_APP_CHAT_LOG_USERS_PAGE_LIMIT = 20;
/** 应用日志使用者分页查询单页条数上限（对齐 OpenAPI `PaginationPageSizeLimit`）。 */
export const MAX_APP_CHAT_LOG_USERS_PAGE_LIMIT = 500;

export const AppChatLogDashboardGranularityValues = ['day', 'month', 'quarter'] as const;
export type AppChatLogDashboardGranularity = (typeof AppChatLogDashboardGranularityValues)[number];
export const AppChatLogDashboardGranularitySchema = strictEnum(
  AppChatLogDashboardGranularityValues,
  { reason: 'DAL 对话趋势看板聚合粒度入参强校验' }
);

/** 统计桶发布渠道读契约：兼容缺失/null 的渠道记录 ID 与历史未知来源值。 */
export const AppChatLogPublishSourceReadSchema = z
  .object({
    type: ChatSourceSchema,
    id: optionalNullToUndefined(EntityIdSchema)
  })
  .transform(({ id, ...rest }) => ({
    ...rest,
    ...(id !== undefined ? { id } : {})
  }));
export type AppChatLogPublishSourceDTO = z.infer<typeof AppChatLogPublishSourceReadSchema>;

/** 统计桶完整领域读契约（兼容历史缺失数值列、`totalInputTokens`/`totalOutputTokens` 与旧渠道名称）。 */
export const AppChatLogReadSchema = z
  .object({
    _id: EntityIdSchema,
    teamId: EntityIdSchema,
    appId: EntityIdSchema,
    chatId: ChatIdSchema,
    userId: z.string(),
    publishSource: optionalNullToUndefined(AppChatLogPublishSourceReadSchema),
    source: ChatSourceSchema,
    sourceName: optionalNullToUndefined(z.string()),
    createTime: PersistedDateSchema,
    updateTime: PersistedDateSchema,
    chatItemCount: nullishToDefault(z.number().finite(), 0),
    errorCount: nullishToDefault(z.number().finite(), 0),
    totalPoints: nullishToDefault(z.number().finite(), 0),
    totalInputTokens: nullishToDefault(z.number().finite(), 0),
    totalOutputTokens: nullishToDefault(z.number().finite(), 0),
    goodFeedbackCount: nullishToDefault(z.number().finite(), 0),
    badFeedbackCount: nullishToDefault(z.number().finite(), 0),
    totalResponseTime: nullishToDefault(z.number().finite(), 0),
    isFirstChat: nullishToDefault(z.boolean(), false)
  })
  .transform(({ publishSource, sourceName, ...rest }) => ({
    ...rest,
    ...(publishSource !== undefined ? { publishSource } : {}),
    ...(sourceName !== undefined ? { sourceName } : {})
  }));
export type AppChatLogDTO = z.infer<typeof AppChatLogReadSchema>;

/** 统计桶发布渠道写契约。 */
export const AppChatLogPublishSourceWriteSchema = z
  .object({
    type: strictEnum(ChatSourceEnum, { reason: 'DAL 统计桶发布渠道写契约严进校验' }),
    id: EntityIdStringSchema.optional()
  })
  .transform(({ id, ...rest }) => ({
    ...rest,
    ...(id !== undefined ? { id } : {})
  }));

const BucketMetricsDeltaFields = {
  now: PersistedDateSchema.optional(),
  errorCountDelta: z.number().finite().min(0).default(0),
  totalPointsDelta: z.number().finite().default(0),
  totalInputTokensDelta: z.number().finite().min(0).default(0),
  totalOutputTokensDelta: z.number().finite().min(0).default(0),
  totalResponseTimeDelta: z.number().finite().min(0).default(0)
};

/** 写入或合并当前 15 分钟对话统计桶的严进写契约（供常规轮次保存复用）。 */
export const RecordAppChatLogRoundWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  appId: EntityIdStringSchema,
  chatId: ChatIdSchema.min(1),
  userId: z.string().min(1),
  source: strictEnum(ChatSourceEnum, { reason: 'DAL 统计桶写入契约严进校验对话来源' }),
  publishSource: AppChatLogPublishSourceWriteSchema.optional(),
  sourceName: z.string().optional(),
  ...BucketMetricsDeltaFields
});
export type RecordAppChatLogRoundWriteInput = z.input<typeof RecordAppChatLogRoundWriteSchema>;

/** 仅累加当前活跃 15 分钟统计桶指标的严进写契约（供交互续跑非新建桶场景复用）。 */
export const IncrementAppChatLogBucketWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  appId: EntityIdStringSchema,
  chatId: ChatIdSchema.min(1),
  ...BucketMetricsDeltaFields
});
export type IncrementAppChatLogBucketWriteInput = z.input<
  typeof IncrementAppChatLogBucketWriteSchema
>;

/** 递增最新统计桶用户反馈计数的严进写契约。 */
export const IncrementAppChatLogFeedbackWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  appId: EntityIdStringSchema,
  chatId: ChatIdSchema.min(1),
  goodFeedbackDelta: z.number().int(),
  badFeedbackDelta: z.number().int()
});
export type IncrementAppChatLogFeedbackWriteInput = z.input<
  typeof IncrementAppChatLogFeedbackWriteSchema
>;

/**
 * 保留原有分组计数口径下的原始字符串来源（用于识别 `share` 外链访客）；
 * 历史畸形记录的 `publishSource.type` / `source` 若为非字符串（如数组、对象、数字、null/缺失），
 * 在读取边界统一归为 `ChatSourceEnum.unknown`，避免分页后被 `parseList` 跳过造成列表与总数不一致。
 */
const PersistedUserStatSourceReadSchema = z
  .unknown()
  .optional()
  .transform((value): string => (typeof value === 'string' ? value : ChatSourceEnum.unknown));

/** 按使用者与渠道聚合统计结果项读契约（保留历史原始来源字符串用于判断是否为外链访客）。 */
export const AppChatLogUserStatReadSchema = z.object({
  userId: z.string(),
  source: PersistedUserStatSourceReadSchema,
  count: z.number().int().nonnegative()
});
export type AppChatLogUserStatDTO = z.infer<typeof AppChatLogUserStatReadSchema>;

export type AppChatLogUsersPageDTO = {
  list: AppChatLogUserStatDTO[];
  total: number;
};

/** 应用日志累计总览统计读契约。 */
export const AppChatLogTotalStatsReadSchema = z.object({
  totalUsers: z.number().int().nonnegative(),
  totalChats: nullishToDefault(z.number().finite(), 0),
  totalPoints: nullishToDefault(z.number().finite(), 0),
  totalInputTokens: nullishToDefault(z.number().finite(), 0),
  totalOutputTokens: nullishToDefault(z.number().finite(), 0)
});
export type AppChatLogTotalStatsDTO = z.infer<typeof AppChatLogTotalStatsReadSchema>;

/** 按固定偏移自然日汇总的可加图表指标行读契约。 */
export const AppChatLogDailyMetricReadSchema = z.object({
  timestamp: z.number().int(),
  chatCount: z.number().int().nonnegative(),
  chatItemCount: nullishToDefault(z.number().finite(), 0),
  errorCount: nullishToDefault(z.number().finite(), 0),
  totalPoints: nullishToDefault(z.number().finite(), 0),
  totalInputTokens: nullishToDefault(z.number().finite(), 0),
  totalOutputTokens: nullishToDefault(z.number().finite(), 0),
  goodFeedbackCount: nullishToDefault(z.number().finite(), 0),
  badFeedbackCount: nullishToDefault(z.number().finite(), 0),
  totalResponseTime: nullishToDefault(z.number().finite(), 0)
});
export type AppChatLogDailyMetricDTO = z.infer<typeof AppChatLogDailyMetricReadSchema>;

/** 周期内活跃与新增去重用户数聚合行读契约。 */
export const AppChatLogUserCountBucketReadSchema = z.object({
  timestamp: z.number().int(),
  userCount: z.number().int().nonnegative(),
  newUserCount: z.number().int().nonnegative()
});
export type AppChatLogUserCountBucketDTO = z.infer<typeof AppChatLogUserCountBucketReadSchema>;

/** 周期内分渠道去重用户数聚合行读契约。 */
export const AppChatLogSourceCountBucketReadSchema = z.object({
  timestamp: z.number().int(),
  source: ChatSourceSchema,
  count: z.number().int().nonnegative()
});
export type AppChatLogSourceCountBucketDTO = z.infer<typeof AppChatLogSourceCountBucketReadSchema>;

/** 按首次对话自然日汇总的 N 日留存用户数聚合行读契约。 */
export const AppChatLogRetentionBucketReadSchema = z.object({
  timestamp: z.number().int(),
  retainedCount: z.number().int().nonnegative()
});
export type AppChatLogRetentionBucketDTO = z.infer<typeof AppChatLogRetentionBucketReadSchema>;

export type AppChatLogChartAggregatesDTO = {
  dailyMetrics: AppChatLogDailyMetricDTO[];
  userCounts: AppChatLogUserCountBucketDTO[];
  sourceCounts: AppChatLogSourceCountBucketDTO[];
  retentionCounts: AppChatLogRetentionBucketDTO[];
};

/** 管理后台全局对话趋势看板周期桶读契约。 */
export const AppChatLogDashboardBucketReadSchema = z.object({
  date: PersistedDateSchema,
  totalChatItemCount: nullishToDefault(z.number().finite(), 0),
  chatCount: z.number().int().nonnegative()
});
export type AppChatLogDashboardBucketDTO = z.infer<typeof AppChatLogDashboardBucketReadSchema>;

export type AggregateAppChatLogUsersParams = {
  teamId: string;
  appId: string;
  dateStart: Date;
  dateEnd: Date;
  sources?: readonly string[];
  userIdSearch?: string;
  matchedUserIds?: readonly string[];
  offset?: number;
  limit?: number;
};

export type GetAppChatLogChartAggregatesParams = {
  teamId: string;
  appId: string;
  dateStart: Date;
  dateEnd: Date;
  sources?: readonly string[];
  offsetMilliseconds: number;
  retentionOffsetMilliseconds: number;
  userTimespan: AppLogTimespanEnum;
  sourceTimespan: AppLogTimespanEnum;
};

export type GetAppChatLogDashboardStatsParams = {
  startTime: Date;
  timezone: string;
  granularity?: AppChatLogDashboardGranularity;
};

/** AppChatLog 领域仓储契约（DB 无关，路由至 `log` 数据源，不共享 `main` 事务）。 */
export type AppChatLogRepository = {
  /** 在 15 分钟滑动窗口内合并写入对话统计桶；若无活跃桶则先核查历史首聊并新建桶。 */
  recordChatRound: (
    params: { data: RecordAppChatLogRoundWriteInput } & DbWriteOptions
  ) => Promise<void>;

  /** 仅当存在 15 分钟窗口内活跃统计桶时累加指标与更新时间（不新建桶）。 */
  incrementActiveBucketMetrics: (
    params: { data: IncrementAppChatLogBucketWriteInput } & DbWriteOptions
  ) => Promise<boolean>;

  /** 递增指定会话最近一个统计桶的好/差评计数。 */
  incrementLatestFeedback: (
    params: { data: IncrementAppChatLogFeedbackWriteInput } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按团队与应用删除全部应用对话统计日志（用于应用物理删除清理）。 */
  deleteByApp: (params: { teamId: string; appId: string } & DbWriteOptions) => Promise<number>;

  /** 按时间范围、来源与使用者过滤条件聚合分页统计对话用户列表。 */
  aggregateUsers: (
    params: AggregateAppChatLogUsersParams & DbReadOptions
  ) => Promise<AppChatLogUsersPageDTO>;

  /** 读取指定应用历史累计去重用户数、消息数、积分与 Token 总量。 */
  getTotalStats: (
    params: { teamId: string; appId: string } & DbReadOptions
  ) => Promise<AppChatLogTotalStatsDTO>;

  /** 聚合应用统计图表所需的日级基础指标、用户数、来源分布与留存数据。 */
  getChartAggregates: (
    params: GetAppChatLogChartAggregatesParams & DbReadOptions
  ) => Promise<AppChatLogChartAggregatesDTO>;

  /** 按日/月/季聚合全平台管理后台对话与消息趋势（按 `(appId, chatId)` 去重）。 */
  getDashboardChatFormStats: (
    params: GetAppChatLogDashboardStatsParams & DbReadOptions
  ) => Promise<AppChatLogDashboardBucketDTO[]>;
};
