import z from 'zod';
import { AppLogTimespanWriteSchema } from '@fastgpt/global/core/app/logs/type';
import { PersistedDateSchema } from '../../parse';
import {
  AppChatLogDashboardGranularitySchema,
  type AppChatLogTotalStatsDTO
} from '../appChatLog/repo.type';

/** AppChatLog 聚合用户入参校验 Schema（Mongo / OceanBase 共享单一事实源）。 */
export const AppChatLogAggregateUsersArgsSchema = z.object({
  dateStart: PersistedDateSchema,
  dateEnd: PersistedDateSchema
});

/** AppChatLog 图表聚合入参校验 Schema（Mongo / OceanBase 共享单一事实源）。 */
export const AppChatLogGetChartAggregatesArgsSchema = z.object({
  dateStart: PersistedDateSchema,
  dateEnd: PersistedDateSchema,
  offsetMilliseconds: z.number().int(),
  retentionOffsetMilliseconds: z.number().int(),
  userTimespan: AppLogTimespanWriteSchema,
  sourceTimespan: AppLogTimespanWriteSchema
});

/** AppChatLog 看板统计入参校验 Schema（Mongo / OceanBase 共享单一事实源）。 */
export const AppChatLogGetDashboardStatsArgsSchema = z.object({
  startTime: PersistedDateSchema,
  // 统一将 ISO-8601 零偏移简写 `'Z'` 归一为 IANA 标准 `'UTC'`，确保 MongoDB 与 OceanBase 对外契约一致。
  timezone: z
    .string()
    .trim()
    .min(1)
    .transform((value) => (value === 'Z' ? 'UTC' : value)),
  granularity: AppChatLogDashboardGranularitySchema.default('day')
});

/** AppChatLog 汇总空值基线。 */
export const EMPTY_APP_CHAT_LOG_TOTAL_STATS: AppChatLogTotalStatsDTO = {
  totalUsers: 0,
  totalChats: 0,
  totalPoints: 0,
  totalInputTokens: 0,
  totalOutputTokens: 0
};
