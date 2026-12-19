import z from 'zod';
import { AppLogTimespanWriteSchema } from '@fastgpt/global/core/app/logs/type';
import { PersistedDateSchema } from '../../parse';
import {
  AppChatLogDashboardGranularitySchema,
  type AppChatLogDashboardGranularity,
  type AppChatLogTotalStatsDTO,
  type GetAppChatLogDashboardStatsParams
} from '../appChatLog/repo.type';

const FIXED_OFFSET_TIMEZONE_RE = /^([+-])(\d{2})(?::?(\d{2}))?$/;
const UTC_ALIAS_TIMEZONES = new Set(['UTC', 'Etc/UTC', 'Etc/GMT']);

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

/** AppChatLog 看板统计解析后的时区规格（Mongo / OceanBase 共享校验单一事实源）。 */
export type ResolvedAppChatLogTimezone =
  | { kind: 'fixed'; offsetSeconds: number }
  | { kind: 'iana'; formatter: Intl.DateTimeFormat };

/** AppChatLog 看板统计校验后的入参。 */
export type ParsedAppChatLogDashboardStatsArgs = {
  startTime: Date;
  timezone: string;
  granularity: AppChatLogDashboardGranularity;
  timezoneSpec: ResolvedAppChatLogTimezone;
};

const AppChatLogGetDashboardStatsArgsSchema = z.object({
  startTime: PersistedDateSchema,
  // 统一将 ISO-8601 零偏移简写 `'Z'` 归一为 IANA 标准 `'UTC'`，确保 MongoDB 与 OceanBase 对外契约一致。
  timezone: z
    .string()
    .trim()
    .min(1)
    .transform((value) => (value === 'Z' ? 'UTC' : value)),
  granularity: AppChatLogDashboardGranularitySchema.default('day')
});

const parseFixedOffsetSeconds = (timezone: string): number | null => {
  const fixedMatch = timezone.match(FIXED_OFFSET_TIMEZONE_RE);
  if (fixedMatch === null) {
    return null;
  }
  const sign = fixedMatch[1] === '-' ? -1 : 1;
  const hours = Number(fixedMatch[2]);
  const minutes = fixedMatch[3] !== undefined ? Number(fixedMatch[3]) : 0;
  if (hours > 23 || minutes > 59) {
    throw new RangeError(`Unrecognized time zone offset: ${timezone}`);
  }
  return sign * (hours * 3600 + minutes * 60) || 0;
};

const resolveAppChatLogDashboardTimezone = (
  timezone: string
): { timezone: string; timezoneSpec: ResolvedAppChatLogTimezone } => {
  if (UTC_ALIAS_TIMEZONES.has(timezone)) {
    return { timezone, timezoneSpec: { kind: 'fixed', offsetSeconds: 0 } };
  }

  const fixedOffsetSeconds = parseFixedOffsetSeconds(timezone);
  if (fixedOffsetSeconds !== null) {
    return { timezone, timezoneSpec: { kind: 'fixed', offsetSeconds: fixedOffsetSeconds } };
  }

  // 在共享入口通过 Node Intl.DateTimeFormat 统一校验并归一化 IANA 时区，
  // 保证 MongoDB 与 OceanBase 消费同一标准拼写（如 'america/new_york' -> 'America/New_York'、'utc' -> 'UTC'），
  // 对非法时区名和越界偏移均抛 RangeError，并让 OceanBase 复用同一 formatter。
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const canonicalTimezone = formatter.resolvedOptions().timeZone;
  if (UTC_ALIAS_TIMEZONES.has(canonicalTimezone)) {
    return { timezone: canonicalTimezone, timezoneSpec: { kind: 'fixed', offsetSeconds: 0 } };
  }
  const canonicalFixedOffset = parseFixedOffsetSeconds(canonicalTimezone);
  if (canonicalFixedOffset !== null) {
    return {
      timezone: canonicalTimezone,
      timezoneSpec: { kind: 'fixed', offsetSeconds: canonicalFixedOffset }
    };
  }
  return { timezone: canonicalTimezone, timezoneSpec: { kind: 'iana', formatter } };
};

/**
 * 校验并归一化 AppChatLog 看板统计入参（Mongo / OceanBase 共享单一事实源）。
 * - 空白时区由 Zod 校验抛 `ZodError`；
 * - `'Z'` 归一化为 `'UTC'`；
 * - 通过 `formatter.resolvedOptions().timeZone` 归一化 IANA 大小写与别名（如 `'america/new_york'` -> `'America/New_York'`、`'utc'` -> `'UTC'`）；
 * - 越界固定偏移（如 `+25:00`、`+08:60`）与非法 IANA 名称统一抛 `RangeError`。
 */
export const parseAppChatLogDashboardStatsArgs = (
  input: GetAppChatLogDashboardStatsParams
): ParsedAppChatLogDashboardStatsArgs => {
  const parsed = AppChatLogGetDashboardStatsArgsSchema.parse(input);
  const resolved = resolveAppChatLogDashboardTimezone(parsed.timezone);
  return {
    startTime: parsed.startTime,
    granularity: parsed.granularity,
    timezone: resolved.timezone,
    timezoneSpec: resolved.timezoneSpec
  };
};

/** AppChatLog 汇总空值基线。 */
export const EMPTY_APP_CHAT_LOG_TOTAL_STATS: AppChatLogTotalStatsDTO = {
  totalUsers: 0,
  totalChats: 0,
  totalPoints: 0,
  totalInputTokens: 0,
  totalOutputTokens: 0
};
