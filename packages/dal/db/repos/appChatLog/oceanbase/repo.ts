import { createHash } from 'node:crypto';
import { sql, type Kysely, type RawBuilder, type SqlBool } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppLogTimespanEnum } from '@fastgpt/global/core/app/logs/constants';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { ChatSourceReadSchema } from '@fastgpt/global/core/chat/schema';
import { isDbUniqueConflictError } from '../../../errors';
import {
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  escapeOceanBaseLikePattern,
  mergeSortedPartitionWindow,
  OceanBaseRepositoryBase,
  sqlBinaryIn,
  sqlIndexedBinaryEq,
  sqlLikeWithEscape,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import { clampQueryLimit, clampQueryOffset, dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  AppChatLogAggregateUsersArgsSchema,
  AppChatLogGetChartAggregatesArgsSchema,
  EMPTY_APP_CHAT_LOG_TOTAL_STATS,
  parseAppChatLogDashboardStatsArgs
} from '../../_shared/appChatLog';
import {
  APP_CHAT_LOG_MERGE_WINDOW_MS,
  AppChatLogDailyMetricReadSchema,
  AppChatLogDashboardBucketReadSchema,
  AppChatLogReadSchema,
  AppChatLogRetentionBucketReadSchema,
  AppChatLogSourceCountBucketReadSchema,
  AppChatLogTotalStatsReadSchema,
  AppChatLogUserCountBucketReadSchema,
  AppChatLogUserStatReadSchema,
  DEFAULT_APP_CHAT_LOG_USERS_PAGE_LIMIT,
  IncrementAppChatLogBucketWriteSchema,
  IncrementAppChatLogFeedbackWriteSchema,
  MAX_APP_CHAT_LOG_USERS_PAGE_LIMIT,
  RecordAppChatLogRoundWriteSchema,
  type AggregateAppChatLogUsersParams,
  type AppChatLogChartAggregatesDTO,
  type AppChatLogDashboardBucketDTO,
  type AppChatLogDashboardGranularity,
  type AppChatLogRepository,
  type AppChatLogTotalStatsDTO,
  type AppChatLogUsersPageDTO,
  type GetAppChatLogChartAggregatesParams,
  type GetAppChatLogDashboardStatsParams,
  type IncrementAppChatLogBucketWriteInput,
  type IncrementAppChatLogFeedbackWriteInput,
  type RecordAppChatLogRoundWriteInput
} from '../repo.type';
import {
  AppChatLogActiveChatUniqueKeyName,
  AppChatLogTableName,
  type AppChatLogsDatabase
} from './table';

const MAX_ACTIVE_CHAT_SLOT_ATTEMPTS = 4;
const KNOWN_CHAT_SOURCE_VALUES = ChatSourceReadSchema.unwrap().options;
const KNOWN_CHAT_SOURCE_SET: ReadonlySet<string> = new Set(KNOWN_CHAT_SOURCE_VALUES);

const buildActiveChatKey = ({
  teamId,
  appId,
  chatId
}: {
  teamId: string;
  appId: string;
  chatId: string;
}): string =>
  createHash('sha256')
    .update(JSON.stringify([teamId, appId, chatId]))
    .digest('hex');

const buildNormalizedSourceSql = (): RawBuilder<string> => {
  const knownBytes = sql.join(
    KNOWN_CHAT_SOURCE_VALUES.map((value) => sql`${Buffer.from(value, 'utf8')}`)
  );
  // utf8mb4_bin 为 PAD SPACE，按原始字节识别已知来源，避免 'share ' 被误归为 'share' 而非 'unknown'。
  return sql<string>`CASE WHEN CAST(COALESCE(\`publish_source_type\`, \`source\`) AS BINARY) IN (${knownBytes}) THEN COALESCE(\`publish_source_type\`, \`source\`) ELSE ${sql.lit(ChatSourceEnum.unknown)} END`;
};

const resolveKnownChatSources = (sources: readonly string[]): string[] => {
  const matched = new Set<string>();
  for (const item of sources) {
    // 归一化来源只会产出 KNOWN_CHAT_SOURCE_VALUES（含 unknown），按精确值求交去重以限制绑定参数上界。
    if (KNOWN_CHAT_SOURCE_SET.has(item)) {
      matched.add(item);
    }
  }
  return Array.from(matched);
};

/**
 * 构建来源精确匹配谓词；调用方须先经 `resolveKnownChatSources` 过滤去重并在空集时短路返回。
 */
const buildSourcePredicateSql = (effectiveSources: readonly string[]): RawBuilder<boolean> => {
  const sourceExpr = buildNormalizedSourceSql();
  const sourceVals = sql.join(effectiveSources.map((item) => sql`${Buffer.from(item, 'utf8')}`));
  // 统一走 BINARY + UTF-8 Buffer 对齐 Mongo NO-PAD 精确匹配并规避反斜杠失真。
  return sql<boolean>`CAST(${sourceExpr} AS BINARY) IN (${sourceVals})`;
};

const DST_SCAN_STEP_SECONDS = 7 * 24 * 60 * 60;
const DAY_SECONDS = 24 * 60 * 60;
const MIN_DATETIME_YEAR = 1000;
const MAX_DATETIME_YEAR = 9999;
const MAX_DST_SCAN_YEARS = 50;
// OceanBase DATETIME(3) 合法范围：1000-01-01 00:00:00.000 至 9999-12-31 23:59:59.999。
const MIN_DATETIME_UTC_SEC = Date.UTC(MIN_DATETIME_YEAR, 0, 1) / 1000;
const MAX_DATETIME_UTC_SEC = Date.UTC(MAX_DATETIME_YEAR, 11, 31, 23, 59, 59) / 1000;

type OffsetTransition = {
  boundary: Date;
  offsetSeconds: number;
};

type OffsetSchedule = {
  initialOffsetSeconds: number;
  transitions: OffsetTransition[];
};

type DashboardQueryChunk = {
  lowerBound: Date;
  upperBound: Date | null;
  schedule: OffsetSchedule;
};

const buildShiftedDatetimeSql = ({
  colRef,
  offsetMilliseconds
}: {
  colRef: RawBuilder<unknown>;
  offsetMilliseconds: number;
}): RawBuilder<unknown> => {
  // SeekDB 对超过 32 位范围的 MICROSECOND 间隔会触发 1690 ER_DATA_OUT_OF_RANGE，
  // 拆分为整秒偏移与亚秒微秒余数后各自安全落在有符号 32 位整型范围内。
  const offsetSeconds = Math.trunc(offsetMilliseconds / 1000) || 0;
  const remainderMicros = (offsetMilliseconds % 1000) * 1000 || 0;

  let expr = colRef;
  if (offsetSeconds !== 0) {
    expr = sql`DATE_ADD(${expr}, INTERVAL ${offsetSeconds} SECOND)`;
  }
  if (remainderMicros !== 0) {
    expr = sql`DATE_ADD(${expr}, INTERVAL ${remainderMicros} MICROSECOND)`;
  }
  return expr;
};

const buildChartBucketTimestampSql = ({
  columnName,
  timespan,
  offsetMilliseconds
}: {
  columnName: 'create_time' | 'update_time';
  timespan: AppLogTimespanEnum;
  offsetMilliseconds: number;
}): RawBuilder<number> => {
  const safeOffsetMs = offsetMilliseconds || 0;
  const colRef = columnName === 'create_time' ? sql`\`create_time\`` : sql`\`update_time\``;
  const localDt = buildShiftedDatetimeSql({
    colRef,
    offsetMilliseconds: safeOffsetMs
  });

  let bucketStartStr: RawBuilder<string>;
  if (timespan === AppLogTimespanEnum.day) {
    bucketStartStr = sql<string>`DATE_FORMAT(${localDt}, '%Y-%m-%d 00:00:00')`;
  } else if (timespan === AppLogTimespanEnum.week) {
    bucketStartStr = sql<string>`DATE_FORMAT(DATE_SUB(${localDt}, INTERVAL WEEKDAY(${localDt}) DAY), '%Y-%m-%d 00:00:00')`;
  } else if (timespan === AppLogTimespanEnum.month) {
    bucketStartStr = sql<string>`DATE_FORMAT(${localDt}, '%Y-%m-01 00:00:00')`;
  } else {
    bucketStartStr = sql<string>`CONCAT(YEAR(${localDt}), '-', LPAD(((QUARTER(${localDt}) - 1) * 3) + 1, 2, '0'), '-01 00:00:00')`;
  }

  return sql<number>`((TIMESTAMPDIFF(SECOND, '1970-01-01 00:00:00', ${bucketStartStr}) * 1000) - ${safeOffsetMs})`;
};

const getLocalYearAt = (formatter: Intl.DateTimeFormat, utcSeconds: number): number => {
  const parts = formatter.formatToParts(new Date(utcSeconds * 1000));
  for (const part of parts) {
    if (part.type === 'year') {
      return Number(part.value);
    }
  }
  return new Date(utcSeconds * 1000).getUTCFullYear();
};

const getUtcOffsetSecondsAt = (formatter: Intl.DateTimeFormat, utcSeconds: number): number => {
  const parts = formatter.formatToParts(new Date(utcSeconds * 1000));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    if (part.type === 'year') {
      year = Number(part.value);
    } else if (part.type === 'month') {
      month = Number(part.value);
    } else if (part.type === 'day') {
      day = Number(part.value);
    } else if (part.type === 'hour') {
      hour = Number(part.value);
    } else if (part.type === 'minute') {
      minute = Number(part.value);
    } else if (part.type === 'second') {
      second = Number(part.value);
    }
  }

  const localAsUtc = new Date(0);
  localAsUtc.setUTCFullYear(year, month - 1, day);
  localAsUtc.setUTCHours(hour, minute, second, 0);
  return Math.trunc(localAsUtc.getTime() / 1000) - utcSeconds;
};

const findExactTransitionUtcSec = ({
  formatter,
  loSec,
  hiSec,
  loOffsetSeconds
}: {
  formatter: Intl.DateTimeFormat;
  loSec: number;
  hiSec: number;
  loOffsetSeconds: number;
}): number => {
  let lo = loSec;
  let hi = hiSec;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (getUtcOffsetSecondsAt(formatter, mid) === loOffsetSeconds) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return hi;
};

const findLocalYearStartUtcSec = (formatter: Intl.DateTimeFormat, targetYear: number): number => {
  const yearStartUtcSec = Date.UTC(targetYear, 0, 1) / 1000;
  let lo = Math.max(MIN_DATETIME_UTC_SEC, yearStartUtcSec - DAY_SECONDS);
  let hi = Math.min(MAX_DATETIME_UTC_SEC, yearStartUtcSec + DAY_SECONDS);
  if (getLocalYearAt(formatter, lo) >= targetYear) {
    return lo;
  }
  if (getLocalYearAt(formatter, hi) < targetYear) {
    return hi;
  }
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (getLocalYearAt(formatter, mid) >= targetYear) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return hi;
};

const buildYearInterval = (year: number): [number, number] => [
  Math.max(MIN_DATETIME_UTC_SEC, Date.UTC(year, 0, 1) / 1000 - DAY_SECONDS),
  Math.min(MAX_DATETIME_UTC_SEC, Date.UTC(year + 1, 0, 1) / 1000 + DAY_SECONDS)
];

const mergeIntervals = (intervals: ReadonlyArray<[number, number]>): Array<[number, number]> => {
  if (intervals.length === 0) {
    return [];
  }
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [[sorted[0]![0], sorted[0]![1]]];
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (start <= last[1]) {
      if (end > last[1]) {
        last[1] = end;
      }
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
};

const computeIanaOffsetScheduleForIntervals = ({
  formatter,
  intervals
}: {
  formatter: Intl.DateTimeFormat;
  intervals: ReadonlyArray<[number, number]>;
}): OffsetSchedule => {
  const firstStart = intervals[0]![0];
  const initialOffsetSeconds = getUtcOffsetSecondsAt(formatter, firstStart);
  const transitions: OffsetTransition[] = [];
  let currentOffset = initialOffsetSeconds;

  for (let i = 0; i < intervals.length; i++) {
    const [intervalStart, intervalEnd] = intervals[i]!;
    // 跳过无数据的跨世纪空白后，在下一个有数据区间起点补一条合成切换点，避免前段夏/冬令时偏移或历史标准偏移外推污染后续区间。
    if (i > 0) {
      const intervalStartOffset = getUtcOffsetSecondsAt(formatter, intervalStart);
      if (intervalStartOffset !== currentOffset) {
        transitions.push({
          boundary: new Date(intervalStart * 1000),
          offsetSeconds: intervalStartOffset
        });
        currentOffset = intervalStartOffset;
      }
    }

    if (intervalEnd <= intervalStart) {
      continue;
    }

    let prevSec = intervalStart;
    for (let curSec = intervalStart + DST_SCAN_STEP_SECONDS; ; curSec += DST_SCAN_STEP_SECONDS) {
      const probeSec = Math.min(curSec, intervalEnd);
      const probeOffset = getUtcOffsetSecondsAt(formatter, probeSec);
      if (probeOffset !== currentOffset) {
        const boundarySec = findExactTransitionUtcSec({
          formatter,
          loSec: prevSec,
          hiSec: probeSec,
          loOffsetSeconds: currentOffset
        });
        transitions.push({
          boundary: new Date(boundarySec * 1000),
          offsetSeconds: probeOffset
        });
        currentOffset = probeOffset;
      }
      if (probeSec >= intervalEnd) {
        break;
      }
      prevSec = probeSec;
    }
  }

  return { initialOffsetSeconds, transitions };
};

const buildIanaDashboardChunks = ({
  formatter,
  startTime,
  activeYears
}: {
  formatter: Intl.DateTimeFormat;
  startTime: Date;
  activeYears: readonly number[];
}): DashboardQueryChunk[] => {
  const chunks: DashboardQueryChunk[] = [];
  const startTimeMs = startTime.getTime();
  let prevSplitMs: number | null = null;
  let prevChunkMaxYear: number | null = null;

  for (let offset = 0; offset < activeYears.length; offset += MAX_DST_SCAN_YEARS) {
    const chunkYears = activeYears.slice(offset, offset + MAX_DST_SCAN_YEARS);
    const isFinalChunk = offset + MAX_DST_SCAN_YEARS >= activeYears.length;
    const chunkMinYear = chunkYears[0]!;
    const chunkMaxYear = chunkYears[chunkYears.length - 1]!;

    // 在当地 1 月 1 日 00:00:00 对应的 UTC 时刻切分分块，保证 day/month/quarter 桶零重叠、COUNT(DISTINCT) 零重复计数；
    // 最后一个分块保持开上界，避免查询期间落在 now 附近的新写入被截断。
    const splitYear = isFinalChunk ? null : chunkMaxYear + 1;
    const splitBoundarySec =
      splitYear !== null ? findLocalYearStartUtcSec(formatter, splitYear) : null;
    const upperBoundMs = splitBoundarySec !== null ? splitBoundarySec * 1000 : null;
    const lowerBoundMs = prevSplitMs !== null ? Math.max(startTimeMs, prevSplitMs) : startTimeMs;

    const prevSplitSec = prevSplitMs !== null ? Math.floor(prevSplitMs / 1000) : null;
    const currentSplitYear = prevChunkMaxYear !== null ? prevChunkMaxYear + 1 : null;

    if (upperBoundMs === null || upperBoundMs > lowerBoundMs) {
      const intervals = chunkYears.map(buildYearInterval);
      // 若相邻分块间存在空白年份，前一块末尾 UTC 年在 ±1d 内的越界行（如 +09:00 下的 12-31 晚）
      // 会按当地年份落入当前块，需补齐分界点至 splitYear-01-02 的短区间确保偏移精确覆盖。
      if (currentSplitYear !== null && prevSplitSec !== null && chunkMinYear > currentSplitYear) {
        const boundaryPadEndSec = Math.min(
          MAX_DATETIME_UTC_SEC,
          Date.UTC(currentSplitYear, 0, 1) / 1000 + DAY_SECONDS
        );
        if (boundaryPadEndSec >= prevSplitSec) {
          intervals.unshift([prevSplitSec, boundaryPadEndSec]);
        }
      }

      chunks.push({
        lowerBound: new Date(lowerBoundMs),
        upperBound: upperBoundMs !== null ? new Date(upperBoundMs) : null,
        schedule: computeIanaOffsetScheduleForIntervals({
          formatter,
          intervals: mergeIntervals(intervals)
        })
      });
    }

    prevSplitMs = upperBoundMs;
    prevChunkMaxYear = chunkMaxYear;
  }

  return chunks;
};

const shiftCreateTimeBySecondsSql = (offsetSeconds: number): RawBuilder<unknown> =>
  offsetSeconds === 0
    ? sql`\`create_time\``
    : sql`DATE_ADD(\`create_time\`, INTERVAL ${offsetSeconds} SECOND)`;

const buildDashboardLocalDatetimeSql = (schedule: OffsetSchedule): RawBuilder<unknown> => {
  if (schedule.transitions.length === 0) {
    return shiftCreateTimeBySecondsSql(schedule.initialOffsetSeconds);
  }

  let currentOffset = schedule.initialOffsetSeconds;
  const whenClauses: RawBuilder<unknown>[] = [];
  for (const transition of schedule.transitions) {
    whenClauses.push(
      sql`WHEN \`create_time\` < ${transition.boundary} THEN ${shiftCreateTimeBySecondsSql(currentOffset)}`
    );
    currentOffset = transition.offsetSeconds;
  }

  return sql`CASE ${sql.join(whenClauses, sql` `)} ELSE ${shiftCreateTimeBySecondsSql(currentOffset)} END`;
};

const buildDashboardBucketDateSql = ({
  schedule,
  granularity
}: {
  schedule: OffsetSchedule;
  granularity: AppChatLogDashboardGranularity;
}): RawBuilder<string> => {
  const localDt = buildDashboardLocalDatetimeSql(schedule);
  if (granularity === 'quarter') {
    return sql<string>`CONCAT(YEAR(${localDt}), '-', LPAD(((QUARTER(${localDt}) - 1) * 3) + 1, 2, '0'), '-01')`;
  }
  if (granularity === 'month') {
    return sql<string>`DATE_FORMAT(${localDt}, '%Y-%m-01')`;
  }
  return sql<string>`DATE_FORMAT(${localDt}, '%Y-%m-%d')`;
};

type AggregateUserPartition = { kind: 'search' } | { kind: 'userIds'; chunk: readonly string[] };

/** AppChatLog 仓储的 OceanBase 策略实现（路由至 `log` 数据源）。 */
export class OceanBaseAppChatLogRepository
  extends OceanBaseRepositoryBase<
    AppChatLogsDatabase,
    typeof AppChatLogTableName,
    typeof AppChatLogReadSchema
  >
  implements AppChatLogRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: AppChatLogTableName,
      readSchema: AppChatLogReadSchema,
      datasource: 'log',
      runtime
    });
  }

  private buildAggregateUsersPartitionQuery({
    db,
    normalizedTeamId,
    normalizedAppId,
    dateStart,
    dateEnd,
    sources,
    likeSql,
    singleChunk,
    partition
  }: {
    db: Kysely<AppChatLogsDatabase>;
    normalizedTeamId: string;
    normalizedAppId: string;
    dateStart: Date;
    dateEnd: Date;
    sources?: readonly string[];
    likeSql?: RawBuilder<SqlBool>;
    singleChunk?: readonly string[];
    partition?: AggregateUserPartition;
  }) {
    const rawSourceExpr = sql<string>`COALESCE(\`publish_source_type\`, \`source\`)`;
    let query = db
      .selectFrom(AppChatLogTableName)
      .where('team_id', '=', normalizedTeamId)
      .where('app_id', '=', normalizedAppId)
      .where('update_time', '>=', dateStart)
      .where('update_time', '<=', dateEnd)
      // utf8mb4_bin 为 PAD SPACE 语义，user_id > '' 会漏掉纯空格 ' '，改用 OCTET_LENGTH 对齐 Mongo NO-PAD。
      .where(sql<SqlBool>`OCTET_LENGTH(\`user_id\`) > 0`);

    if (sources !== undefined) {
      query = query.where(buildSourcePredicateSql(sources));
    }

    if (partition === undefined) {
      if (likeSql !== undefined && singleChunk !== undefined) {
        query = query.where((eb) => eb.or([likeSql, sqlBinaryIn('user_id', singleChunk)]));
      } else if (likeSql !== undefined) {
        query = query.where(likeSql);
      } else if (singleChunk !== undefined) {
        query = query.where(sqlBinaryIn('user_id', singleChunk));
      }
    } else if (partition.kind === 'search') {
      query = query.where(likeSql!);
    } else {
      if (likeSql !== undefined) {
        query = query.where(sql<SqlBool>`NOT (${likeSql})`);
      }
      query = query.where(sqlBinaryIn('user_id', partition.chunk));
    }

    return query
      .select(['user_id', rawSourceExpr.as('raw_source'), sql<string>`COUNT(*)`.as('cnt')])
      .groupBy([
        'user_id',
        sql`CAST(\`user_id\` AS BINARY)`,
        rawSourceExpr,
        sql`CAST(${rawSourceExpr} AS BINARY)`
      ]);
  }

  private async updateRoundMetricsById({
    executor,
    id,
    parsed,
    now
  }: {
    executor: Kysely<AppChatLogsDatabase>;
    id: string;
    parsed: ReturnType<typeof RecordAppChatLogRoundWriteSchema.parse>;
    now: Date;
  }): Promise<void> {
    await executor
      .updateTable(AppChatLogTableName)
      .set({
        chat_item_count: sql`COALESCE(\`chat_item_count\`, 0) + 1`,
        error_count: sql`COALESCE(\`error_count\`, 0) + ${parsed.errorCountDelta}`,
        total_points: sql`COALESCE(\`total_points\`, 0) + ${parsed.totalPointsDelta}`,
        total_input_tokens: sql`COALESCE(\`total_input_tokens\`, 0) + ${parsed.totalInputTokensDelta}`,
        total_output_tokens: sql`COALESCE(\`total_output_tokens\`, 0) + ${parsed.totalOutputTokensDelta}`,
        total_response_time: sql`COALESCE(\`total_response_time\`, 0) + ${parsed.totalResponseTimeDelta}`,
        update_time: now
      })
      .where('_id', '=', id)
      .execute();
  }

  async recordChatRound({
    data,
    tx
  }: { data: RecordAppChatLogRoundWriteInput } & DbWriteOptions): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = RecordAppChatLogRoundWriteSchema.parse(data);
    const now = parsed.now ?? new Date();
    const windowStart = new Date(now.getTime() - APP_CHAT_LOG_MERGE_WINDOW_MS);
    const normalizedTeamId = this.normalizeId(parsed.teamId);
    const normalizedAppId = this.normalizeId(parsed.appId);
    const activeChatKey = buildActiveChatKey({
      teamId: normalizedTeamId,
      appId: normalizedAppId,
      chatId: parsed.chatId
    });
    const publishSourceType =
      parsed.publishSource !== undefined ? parsed.publishSource.type : parsed.source;
    const publishSourceId =
      parsed.publishSource?.id !== undefined ? this.normalizeId(parsed.publishSource.id) : null;

    // 借助可空唯一槽位 active_chat_key 串行化同一会话 15 分钟滑动窗首写竞争：
    // 窗口过期时同事务置空旧槽位再插入新桶，并发首写命中唯一冲突后回查锁行即可合并增量。
    await writeTx.run(async (executor) => {
      for (let attempt = 0; attempt < MAX_ACTIVE_CHAT_SLOT_ATTEMPTS; attempt += 1) {
        const slotRows = await executor
          .selectFrom(AppChatLogTableName)
          .select(['_id', 'update_time'])
          .where('active_chat_key', '=', activeChatKey)
          .forUpdate()
          .execute();

        const slotRow = slotRows[0];
        if (slotRow !== undefined) {
          if (slotRow.update_time.getTime() >= windowStart.getTime()) {
            await this.updateRoundMetricsById({ executor, id: slotRow._id, parsed, now });
            return;
          }
          await executor
            .updateTable(AppChatLogTableName)
            .set({ active_chat_key: null })
            .where('_id', '=', slotRow._id)
            .execute();
        } else {
          // 仅回查无槽位的历史行（active_chat_key IS NULL），使用 sqlIndexedBinaryEq 命中前缀索引并规避 PAD SPACE 与反斜杠转义失真。
          const activeLegacyRows = await executor
            .selectFrom(AppChatLogTableName)
            .select('_id')
            .where('team_id', '=', normalizedTeamId)
            .where('app_id', '=', normalizedAppId)
            .where(sqlIndexedBinaryEq('chat_id', parsed.chatId))
            .where('active_chat_key', 'is', null)
            .where('update_time', '>=', windowStart)
            .orderBy('update_time', 'desc')
            .orderBy('_id', 'desc')
            .limit(1)
            .forUpdate()
            .execute();

          const activeLegacyRow = activeLegacyRows[0];
          if (activeLegacyRow !== undefined) {
            await this.updateRoundMetricsById({
              executor,
              id: activeLegacyRow._id,
              parsed,
              now
            });
            return;
          }
        }

        const existingPrior = await executor
          .selectFrom(AppChatLogTableName)
          .select('_id')
          .where('team_id', '=', normalizedTeamId)
          .where('app_id', '=', normalizedAppId)
          .where(sqlIndexedBinaryEq('user_id', parsed.userId))
          .where('create_time', '<', now)
          .limit(1)
          .executeTakeFirst();

        try {
          await this.withUniqueConflict(() =>
            executor
              .insertInto(AppChatLogTableName)
              .values({
                _id: createEntityId(),
                team_id: normalizedTeamId,
                app_id: normalizedAppId,
                chat_id: sqlOceanBaseUtf8Bin(parsed.chatId),
                user_id: sqlOceanBaseUtf8Bin(parsed.userId),
                active_chat_key: activeChatKey,
                publish_source_type: sqlOceanBaseUtf8Bin(publishSourceType),
                publish_source_id: publishSourceId,
                source: sqlOceanBaseUtf8Bin(parsed.source),
                source_name:
                  parsed.sourceName !== undefined ? sqlOceanBaseUtf8Bin(parsed.sourceName) : null,
                create_time: now,
                update_time: now,
                chat_item_count: 1,
                error_count: parsed.errorCountDelta,
                total_points: parsed.totalPointsDelta,
                total_input_tokens: parsed.totalInputTokensDelta,
                total_output_tokens: parsed.totalOutputTokensDelta,
                good_feedback_count: 0,
                bad_feedback_count: 0,
                total_response_time: parsed.totalResponseTimeDelta,
                is_first_chat: existingPrior === undefined ? 1 : 0
              })
              .execute()
          );
          return;
        } catch (error) {
          if (
            attempt + 1 < MAX_ACTIVE_CHAT_SLOT_ATTEMPTS &&
            isDbUniqueConflictError(error) &&
            this.isUniqueConflictOnKey({
              error,
              keyNames: [AppChatLogActiveChatUniqueKeyName]
            })
          ) {
            continue;
          }
          throw error;
        }
      }
    });
  }

  async incrementActiveBucketMetrics({
    data,
    tx
  }: { data: IncrementAppChatLogBucketWriteInput } & DbWriteOptions): Promise<boolean> {
    const db = this.db(tx);
    const parsed = IncrementAppChatLogBucketWriteSchema.parse(data);
    const now = parsed.now ?? new Date();
    const windowStart = new Date(now.getTime() - APP_CHAT_LOG_MERGE_WINDOW_MS);
    const normalizedTeamId = this.normalizeId(parsed.teamId);
    const normalizedAppId = this.normalizeId(parsed.appId);

    const result = await sql`
      UPDATE \`app_chat_logs\`
      SET
        \`chat_item_count\` = COALESCE(\`chat_item_count\`, 0) + 1,
        \`error_count\` = COALESCE(\`error_count\`, 0) + ${parsed.errorCountDelta},
        \`total_points\` = COALESCE(\`total_points\`, 0) + ${parsed.totalPointsDelta},
        \`total_input_tokens\` = COALESCE(\`total_input_tokens\`, 0) + ${parsed.totalInputTokensDelta},
        \`total_output_tokens\` = COALESCE(\`total_output_tokens\`, 0) + ${parsed.totalOutputTokensDelta},
        \`total_response_time\` = COALESCE(\`total_response_time\`, 0) + ${parsed.totalResponseTimeDelta},
        \`update_time\` = ${now}
      WHERE \`team_id\` = ${normalizedTeamId}
        AND \`app_id\` = ${normalizedAppId}
        AND ${sqlIndexedBinaryEq('chat_id', parsed.chatId)}
        AND \`update_time\` >= ${windowStart}
      ORDER BY \`update_time\` DESC, \`_id\` DESC
      LIMIT 1
    `.execute(db);

    return Number(result.numAffectedRows ?? 0) > 0;
  }

  async incrementLatestFeedback({
    data,
    tx
  }: { data: IncrementAppChatLogFeedbackWriteInput } & DbWriteOptions): Promise<boolean> {
    const db = this.db(tx);
    const parsed = IncrementAppChatLogFeedbackWriteSchema.parse(data);
    if (parsed.goodFeedbackDelta === 0 && parsed.badFeedbackDelta === 0) {
      return false;
    }

    const normalizedTeamId = this.normalizeId(parsed.teamId);
    const normalizedAppId = this.normalizeId(parsed.appId);

    const result = await sql`
      UPDATE \`app_chat_logs\`
      SET
        \`good_feedback_count\` = COALESCE(\`good_feedback_count\`, 0) + ${parsed.goodFeedbackDelta},
        \`bad_feedback_count\` = COALESCE(\`bad_feedback_count\`, 0) + ${parsed.badFeedbackDelta}
      WHERE \`team_id\` = ${normalizedTeamId}
        AND \`app_id\` = ${normalizedAppId}
        AND ${sqlIndexedBinaryEq('chat_id', parsed.chatId)}
      ORDER BY \`create_time\` DESC, \`_id\` DESC
      LIMIT 1
    `.execute(db);

    return Number(result.numAffectedRows ?? 0) > 0;
  }

  async deleteByApp({
    teamId,
    appId,
    tx
  }: { teamId: string; appId: string } & DbWriteOptions): Promise<number> {
    const db = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedTeamId === null || normalizedAppId === null) {
      return 0;
    }

    // 外层显式事务内保持单条 DELETE 以维持完整事务原子性；
    // 无外部事务时按 LIMIT 500 循环自动提交，避免大应用清理触发单条无界大事务锁放大或超时。
    if (tx !== undefined) {
      const result = await db
        .deleteFrom(AppChatLogTableName)
        .where('team_id', '=', normalizedTeamId)
        .where('app_id', '=', normalizedAppId)
        .executeTakeFirst();

      return Number(result.numDeletedRows ?? 0);
    }

    let deletedCount = 0;
    while (true) {
      const result = await db
        .deleteFrom(AppChatLogTableName)
        .where('team_id', '=', normalizedTeamId)
        .where('app_id', '=', normalizedAppId)
        .limit(DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)
        .executeTakeFirst();
      const batchDeleted = Number(result.numDeletedRows ?? 0);
      deletedCount += batchDeleted;
      if (batchDeleted < DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
        return deletedCount;
      }
    }
  }

  async aggregateUsers({
    teamId,
    appId,
    dateStart,
    dateEnd,
    sources,
    userIdSearch,
    matchedUserIds,
    offset,
    limit,
    tx,
    useReadReplica
  }: AggregateAppChatLogUsersParams & DbReadOptions): Promise<AppChatLogUsersPageDTO> {
    const db = this.readDb({ tx, useReadReplica });
    const parsedRange = AppChatLogAggregateUsersArgsSchema.parse({ dateStart, dateEnd });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    const effectiveSources = sources !== undefined ? resolveKnownChatSources(sources) : undefined;
    if (
      normalizedTeamId === null ||
      normalizedAppId === null ||
      parsedRange.dateStart.getTime() > parsedRange.dateEnd.getTime() ||
      effectiveSources?.length === 0
    ) {
      return { list: [], total: 0 };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_APP_CHAT_LOG_USERS_PAGE_LIMIT,
      maxLimit: MAX_APP_CHAT_LOG_USERS_PAGE_LIMIT
    });

    const trimmedSearch = userIdSearch?.trim();
    const hasSearch = trimmedSearch !== undefined && trimmedSearch.length > 0;
    const dedupedMatchedUserIds =
      matchedUserIds !== undefined ? dedupeNonEmptyStrings(matchedUserIds) : [];

    if (!hasSearch && matchedUserIds !== undefined && dedupedMatchedUserIds.length === 0) {
      return { list: [], total: 0 };
    }

    const likeSql = hasSearch
      ? sqlLikeWithEscape(
          sql`LOWER(${sql.ref('user_id')})`,
          `%${escapeOceanBaseLikePattern(trimmedSearch.toLowerCase())}%`
        )
      : undefined;
    const userIdChunks =
      dedupedMatchedUserIds.length > 0 ? this.chunkBatch(dedupedMatchedUserIds) : [];

    const buildGroupedPartition = (partition?: AggregateUserPartition) =>
      this.buildAggregateUsersPartitionQuery({
        db,
        normalizedTeamId,
        normalizedAppId,
        dateStart: parsedRange.dateStart,
        dateEnd: parsedRange.dateEnd,
        sources: effectiveSources,
        likeSql,
        singleChunk: userIdChunks[0],
        partition
      });

    if (userIdChunks.length <= 1) {
      const groupedBase = buildGroupedPartition();
      const [totalRow, rows] = await this.runReadPair({
        tx,
        runFirst: () =>
          db
            .selectFrom(groupedBase.as('grouped_users'))
            .select(sql<string>`COUNT(*)`.as('total'))
            .executeTakeFirst(),
        runSecond: () =>
          db
            .selectFrom(groupedBase.as('grouped_users'))
            .select(['user_id', 'raw_source', 'cnt'])
            .orderBy('cnt', 'desc')
            .orderBy(sql`CAST(\`user_id\` AS BINARY)`, 'asc')
            .orderBy(sql`CAST(\`raw_source\` AS BINARY)`, 'asc')
            .limit(safeLimit)
            .offset(safeOffset)
            .execute()
      });

      const mapped = rows.map((row) => ({
        userId: row.user_id,
        source: row.raw_source,
        count: Number(row.cnt)
      }));

      return {
        list: this.parseList(mapped, AppChatLogUserStatReadSchema),
        total: Number(totalRow?.total ?? 0)
      };
    }

    const partitions: AggregateUserPartition[] = [
      ...(likeSql !== undefined ? [{ kind: 'search' as const }] : []),
      ...userIdChunks.map((chunk) => ({ kind: 'userIds' as const, chunk }))
    ];

    let total = 0;
    for (const partition of partitions) {
      const totalRow = await db
        .selectFrom(buildGroupedPartition(partition).as('grouped_users'))
        .select(sql<string>`COUNT(*)`.as('total'))
        .executeTakeFirst();
      total += Number(totalRow?.total ?? 0);
    }

    if (total === 0 || safeOffset >= total) {
      return { list: [], total };
    }

    const mergedRows = await mergeSortedPartitionWindow<
      AggregateUserPartition,
      { user_id: string; raw_source: string; cnt: number }
    >({
      partitions,
      offset: safeOffset,
      limit: safeLimit,
      batchSize: Math.min(
        DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
        Math.max(safeOffset + safeLimit, 50)
      ),
      compare: (a, b) =>
        b.cnt - a.cnt ||
        compareOceanBaseUtf8(a.user_id, b.user_id) ||
        compareOceanBaseUtf8(a.raw_source, b.raw_source),
      fetchBatch: async ({ partition, fetchedCount, limit: batchLimit }) => {
        const chunkRows = await db
          .selectFrom(buildGroupedPartition(partition).as('grouped_users'))
          .select(['user_id', 'raw_source', 'cnt'])
          .orderBy('cnt', 'desc')
          .orderBy(sql`CAST(\`user_id\` AS BINARY)`, 'asc')
          .orderBy(sql`CAST(\`raw_source\` AS BINARY)`, 'asc')
          .limit(batchLimit)
          .offset(fetchedCount)
          .execute();
        return chunkRows.map((row) => ({
          user_id: row.user_id,
          raw_source: row.raw_source,
          cnt: Number(row.cnt)
        }));
      }
    });

    const mapped = mergedRows.map((row) => ({
      userId: row.user_id,
      source: row.raw_source,
      count: row.cnt
    }));

    return {
      list: this.parseList(mapped, AppChatLogUserStatReadSchema),
      total
    };
  }

  async getTotalStats({
    teamId,
    appId,
    tx,
    useReadReplica
  }: { teamId: string; appId: string } & DbReadOptions): Promise<AppChatLogTotalStatsDTO> {
    const db = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedTeamId === null || normalizedAppId === null) {
      return { ...EMPTY_APP_CHAT_LOG_TOTAL_STATS };
    }

    const [userRow, chatRow] = await this.runReadPair({
      tx,
      runFirst: () =>
        db
          .selectFrom(AppChatLogTableName)
          .select(sql<string>`COUNT(DISTINCT CAST(\`user_id\` AS BINARY))`.as('totalUsers'))
          .where('team_id', '=', normalizedTeamId)
          .where('app_id', '=', normalizedAppId)
          .where(sql<SqlBool>`OCTET_LENGTH(\`user_id\`) > 0`)
          .executeTakeFirst(),
      runSecond: () =>
        db
          .selectFrom(AppChatLogTableName)
          .select([
            sql<string>`COALESCE(SUM(COALESCE(\`chat_item_count\`, 0)), 0)`.as('totalChats'),
            sql<string>`COALESCE(SUM(COALESCE(\`total_points\`, 0)), 0)`.as('totalPoints'),
            sql<string>`COALESCE(SUM(COALESCE(\`total_input_tokens\`, 0)), 0)`.as(
              'totalInputTokens'
            ),
            sql<string>`COALESCE(SUM(COALESCE(\`total_output_tokens\`, 0)), 0)`.as(
              'totalOutputTokens'
            )
          ])
          .where('team_id', '=', normalizedTeamId)
          .where('app_id', '=', normalizedAppId)
          .executeTakeFirst()
    });

    const totalUsers = Number(userRow?.totalUsers ?? 0);
    if (chatRow === undefined) {
      return this.parseRow(
        {
          ...EMPTY_APP_CHAT_LOG_TOTAL_STATS,
          totalUsers
        },
        AppChatLogTotalStatsReadSchema
      );
    }

    return this.parseRow(
      {
        totalUsers,
        totalChats: Number(chatRow.totalChats ?? 0),
        totalPoints: Number(chatRow.totalPoints ?? 0),
        totalInputTokens: Number(chatRow.totalInputTokens ?? 0),
        totalOutputTokens: Number(chatRow.totalOutputTokens ?? 0)
      },
      AppChatLogTotalStatsReadSchema
    );
  }

  async getChartAggregates({
    teamId,
    appId,
    dateStart,
    dateEnd,
    sources,
    offsetMilliseconds,
    retentionOffsetMilliseconds,
    userTimespan,
    sourceTimespan,
    tx,
    useReadReplica
  }: GetAppChatLogChartAggregatesParams & DbReadOptions): Promise<AppChatLogChartAggregatesDTO> {
    const db = this.readDb({ tx, useReadReplica });
    const parsedArgs = AppChatLogGetChartAggregatesArgsSchema.parse({
      dateStart,
      dateEnd,
      offsetMilliseconds,
      retentionOffsetMilliseconds,
      userTimespan,
      sourceTimespan
    });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    const effectiveSources = sources !== undefined ? resolveKnownChatSources(sources) : undefined;
    if (
      normalizedTeamId === null ||
      normalizedAppId === null ||
      parsedArgs.dateStart.getTime() > parsedArgs.dateEnd.getTime() ||
      effectiveSources?.length === 0
    ) {
      return {
        dailyMetrics: [],
        userCounts: [],
        sourceCounts: [],
        retentionCounts: []
      };
    }

    const sourceCondition =
      effectiveSources !== undefined
        ? sql`AND ${buildSourcePredicateSql(effectiveSources)}`
        : sql``;

    const runDailyMetrics = () => {
      const dayBucketExpr = buildChartBucketTimestampSql({
        columnName: 'update_time',
        timespan: AppLogTimespanEnum.day,
        offsetMilliseconds: parsedArgs.offsetMilliseconds
      });
      return sql<{
        timestamp: string;
        chatCount: string;
        chatItemCount: string;
        errorCount: string;
        totalPoints: string;
        totalInputTokens: string;
        totalOutputTokens: string;
        goodFeedbackCount: string;
        badFeedbackCount: string;
        totalResponseTime: string;
      }>`
        SELECT
          \`bucket_ts\` AS \`timestamp\`,
          COUNT(*) AS \`chatCount\`,
          COALESCE(SUM(COALESCE(\`chat_item_count\`, 0)), 0) AS \`chatItemCount\`,
          COALESCE(SUM(COALESCE(\`error_count\`, 0)), 0) AS \`errorCount\`,
          COALESCE(SUM(COALESCE(\`total_points\`, 0)), 0) AS \`totalPoints\`,
          COALESCE(SUM(COALESCE(\`total_input_tokens\`, 0)), 0) AS \`totalInputTokens\`,
          COALESCE(SUM(COALESCE(\`total_output_tokens\`, 0)), 0) AS \`totalOutputTokens\`,
          COALESCE(SUM(COALESCE(\`good_feedback_count\`, 0)), 0) AS \`goodFeedbackCount\`,
          COALESCE(SUM(COALESCE(\`bad_feedback_count\`, 0)), 0) AS \`badFeedbackCount\`,
          COALESCE(SUM(COALESCE(\`total_response_time\`, 0)), 0) AS \`totalResponseTime\`
        FROM (
          SELECT
            ${dayBucketExpr} AS \`bucket_ts\`,
            \`chat_item_count\`,
            \`error_count\`,
            \`total_points\`,
            \`total_input_tokens\`,
            \`total_output_tokens\`,
            \`good_feedback_count\`,
            \`bad_feedback_count\`,
            \`total_response_time\`
          FROM \`app_chat_logs\`
          WHERE \`team_id\` = ${normalizedTeamId}
            AND \`app_id\` = ${normalizedAppId}
            AND \`update_time\` >= ${parsedArgs.dateStart}
            AND \`update_time\` <= ${parsedArgs.dateEnd}
            ${sourceCondition}
        ) \`daily_base\`
        GROUP BY \`bucket_ts\`
      `.execute(db);
    };

    const runUserCounts = () => {
      const userBucketExpr = buildChartBucketTimestampSql({
        columnName: 'update_time',
        timespan: parsedArgs.userTimespan,
        offsetMilliseconds: parsedArgs.offsetMilliseconds
      });
      return sql<{
        timestamp: string;
        userCount: string;
        newUserCount: string;
      }>`
        SELECT
          \`bucket_ts\` AS \`timestamp\`,
          COUNT(*) AS \`userCount\`,
          COALESCE(SUM(\`is_new\`), 0) AS \`newUserCount\`
        FROM (
          SELECT
            \`bucket_ts\`,
            \`user_id_bin\`,
            MAX(CASE WHEN \`is_first_chat\` = 1 THEN 1 ELSE 0 END) AS \`is_new\`
          FROM (
            SELECT
              ${userBucketExpr} AS \`bucket_ts\`,
              CAST(\`user_id\` AS BINARY) AS \`user_id_bin\`,
              \`is_first_chat\`
            FROM \`app_chat_logs\`
            WHERE \`team_id\` = ${normalizedTeamId}
              AND \`app_id\` = ${normalizedAppId}
              AND \`update_time\` >= ${parsedArgs.dateStart}
              AND \`update_time\` <= ${parsedArgs.dateEnd}
              AND OCTET_LENGTH(\`user_id\`) > 0
              ${sourceCondition}
          ) \`user_base\`
          GROUP BY \`bucket_ts\`, \`user_id_bin\`
        ) \`user_deduped\`
        GROUP BY \`bucket_ts\`
      `.execute(db);
    };

    const runSourceCounts = () => {
      const sourceBucketExpr = buildChartBucketTimestampSql({
        columnName: 'update_time',
        timespan: parsedArgs.sourceTimespan,
        offsetMilliseconds: parsedArgs.offsetMilliseconds
      });
      const normSourceExpr = buildNormalizedSourceSql();
      return sql<{
        timestamp: string;
        source: string;
        count: string;
      }>`
        SELECT
          \`bucket_ts\` AS \`timestamp\`,
          \`norm_source\` AS \`source\`,
          COUNT(*) AS \`count\`
        FROM (
          SELECT DISTINCT
            ${sourceBucketExpr} AS \`bucket_ts\`,
            ${normSourceExpr} AS \`norm_source\`,
            CAST(\`user_id\` AS BINARY) AS \`user_id_bin\`
          FROM \`app_chat_logs\`
          WHERE \`team_id\` = ${normalizedTeamId}
            AND \`app_id\` = ${normalizedAppId}
            AND \`update_time\` >= ${parsedArgs.dateStart}
            AND \`update_time\` <= ${parsedArgs.dateEnd}
            AND OCTET_LENGTH(\`user_id\`) > 0
            ${sourceCondition}
        ) \`source_deduped\`
        GROUP BY \`bucket_ts\`, \`norm_source\`
      `.execute(db);
    };

    const runRetentionCounts = () => {
      const firstDayExpr = buildChartBucketTimestampSql({
        columnName: 'create_time',
        timespan: AppLogTimespanEnum.day,
        offsetMilliseconds: parsedArgs.offsetMilliseconds
      });
      const activeDayExpr = buildChartBucketTimestampSql({
        columnName: 'update_time',
        timespan: AppLogTimespanEnum.day,
        offsetMilliseconds: parsedArgs.offsetMilliseconds
      });
      return sql<{
        timestamp: string;
        retainedCount: string;
      }>`
        SELECT
          \`first_cohort\`.\`first_day\` AS \`timestamp\`,
          COUNT(*) AS \`retainedCount\`
        FROM (
          SELECT DISTINCT
            CAST(\`user_id\` AS BINARY) AS \`user_id_bin\`,
            ${firstDayExpr} AS \`first_day\`
          FROM \`app_chat_logs\`
          WHERE \`team_id\` = ${normalizedTeamId}
            AND \`app_id\` = ${normalizedAppId}
            AND OCTET_LENGTH(\`user_id\`) > 0
            AND \`is_first_chat\` = 1
            AND \`create_time\` >= ${parsedArgs.dateStart}
            AND \`create_time\` <= ${parsedArgs.dateEnd}
            ${sourceCondition}
        ) \`first_cohort\`
        INNER JOIN (
          SELECT DISTINCT
            CAST(\`user_id\` AS BINARY) AS \`user_id_bin\`,
            ${activeDayExpr} AS \`active_day\`
          FROM \`app_chat_logs\`
          WHERE \`team_id\` = ${normalizedTeamId}
            AND \`app_id\` = ${normalizedAppId}
            AND OCTET_LENGTH(\`user_id\`) > 0
            AND \`update_time\` >= ${parsedArgs.dateStart}
            AND \`update_time\` <= ${parsedArgs.dateEnd}
            ${sourceCondition}
        ) \`active_cohort\`
          ON \`active_cohort\`.\`user_id_bin\` = \`first_cohort\`.\`user_id_bin\`
         AND \`active_cohort\`.\`active_day\` = (\`first_cohort\`.\`first_day\` + ${parsedArgs.retentionOffsetMilliseconds})
        GROUP BY \`first_cohort\`.\`first_day\`
      `.execute(db);
    };

    // 活跃事务内严禁同会话并发；无事务时嵌套 runReadPair 四路并发执行。
    const [[dailyRes, userRes], [sourceRes, retentionRes]] = await this.runReadPair({
      tx,
      runFirst: () =>
        this.runReadPair({
          tx,
          runFirst: runDailyMetrics,
          runSecond: runUserCounts
        }),
      runSecond: () =>
        this.runReadPair({
          tx,
          runFirst: runSourceCounts,
          runSecond: runRetentionCounts
        })
    });

    return {
      dailyMetrics: this.parseList(
        dailyRes.rows.map((row) => ({
          timestamp: Number(row.timestamp),
          chatCount: Number(row.chatCount),
          chatItemCount: Number(row.chatItemCount),
          errorCount: Number(row.errorCount),
          totalPoints: Number(row.totalPoints),
          totalInputTokens: Number(row.totalInputTokens),
          totalOutputTokens: Number(row.totalOutputTokens),
          goodFeedbackCount: Number(row.goodFeedbackCount),
          badFeedbackCount: Number(row.badFeedbackCount),
          totalResponseTime: Number(row.totalResponseTime)
        })),
        AppChatLogDailyMetricReadSchema
      ),
      userCounts: this.parseList(
        userRes.rows.map((row) => ({
          timestamp: Number(row.timestamp),
          userCount: Number(row.userCount),
          newUserCount: Number(row.newUserCount)
        })),
        AppChatLogUserCountBucketReadSchema
      ),
      sourceCounts: this.parseList(
        sourceRes.rows.map((row) => ({
          timestamp: Number(row.timestamp),
          source: row.source,
          count: Number(row.count)
        })),
        AppChatLogSourceCountBucketReadSchema
      ),
      retentionCounts: this.parseList(
        retentionRes.rows.map((row) => ({
          timestamp: Number(row.timestamp),
          retainedCount: Number(row.retainedCount)
        })),
        AppChatLogRetentionBucketReadSchema
      )
    };
  }

  async getDashboardChatFormStats({
    startTime,
    timezone,
    granularity,
    tx,
    useReadReplica
  }: GetAppChatLogDashboardStatsParams & DbReadOptions): Promise<AppChatLogDashboardBucketDTO[]> {
    const db = this.readDb({ tx, useReadReplica });
    const parsedArgs = parseAppChatLogDashboardStatsArgs({
      startTime,
      timezone,
      granularity
    });
    const { timezoneSpec } = parsedArgs;

    let chunks: DashboardQueryChunk[];
    if (timezoneSpec.kind === 'fixed') {
      chunks = [
        {
          lowerBound: parsedArgs.startTime,
          upperBound: null,
          schedule: {
            initialOffsetSeconds: timezoneSpec.offsetSeconds,
            transitions: []
          }
        }
      ];
    } else {
      const yearResult = await sql<{ utcYear: number | string | null }>`
        SELECT DISTINCT YEAR(\`create_time\`) AS \`utcYear\`
        FROM \`app_chat_logs\`
        WHERE \`create_time\` >= ${parsedArgs.startTime}
        ORDER BY \`utcYear\` ASC
      `.execute(db);

      const activeYearSet = new Set(
        yearResult.rows
          .map((row) =>
            row.utcYear === null || row.utcYear === undefined || row.utcYear === ''
              ? Number.NaN
              : Number(row.utcYear)
          )
          .filter(
            (year) =>
              Number.isInteger(year) && year >= MIN_DATETIME_YEAR && year <= MAX_DATETIME_YEAR
          )
      );

      if (activeYearSet.size === 0) {
        return [];
      }

      // 并入 now 与 now + 1d 所在 UTC 年份，确保两次查询之间跨越 DST 边界的新写入始终有精确偏移覆盖。
      const nowMs = Date.now();
      for (const year of [
        new Date(nowMs).getUTCFullYear(),
        new Date(nowMs + DAY_SECONDS * 1000).getUTCFullYear()
      ]) {
        if (year >= MIN_DATETIME_YEAR && year <= MAX_DATETIME_YEAR) {
          activeYearSet.add(year);
        }
      }

      const activeYears = Array.from(activeYearSet).sort((a, b) => a - b);
      chunks = buildIanaDashboardChunks({
        formatter: timezoneSpec.formatter,
        startTime: parsedArgs.startTime,
        activeYears
      });
    }

    const mapped: Array<{
      date: Date;
      totalChatItemCount: number;
      chatCount: number;
    }> = [];

    for (const chunk of chunks) {
      const bucketDateSql = buildDashboardBucketDateSql({
        schedule: chunk.schedule,
        granularity: parsedArgs.granularity
      });
      const whereClause =
        chunk.upperBound === null
          ? sql`\`create_time\` >= ${chunk.lowerBound}`
          : sql`\`create_time\` >= ${chunk.lowerBound} AND \`create_time\` < ${chunk.upperBound}`;

      const result = await sql<{
        bucketDate: string | null;
        totalChatItemCount: string;
        chatCount: string;
      }>`
        SELECT
          \`bucket_date\` AS \`bucketDate\`,
          COALESCE(SUM(COALESCE(\`chat_item_count\`, 0)), 0) AS \`totalChatItemCount\`,
          -- 转为二进制字节串去重，避免 utf8mb4_bin PAD SPACE 将 "c1" 与 "c1 " 合并为同一会话。
          COUNT(DISTINCT CAST(CONCAT(\`app_id\`, ':', \`chat_id\`) AS BINARY)) AS \`chatCount\`
        FROM (
          SELECT
            ${bucketDateSql} AS \`bucket_date\`,
            \`chat_item_count\`,
            \`app_id\`,
            \`chat_id\`
          FROM \`app_chat_logs\`
          WHERE ${whereClause}
        ) \`dashboard_base\`
        GROUP BY \`bucket_date\`
        ORDER BY \`bucket_date\` ASC
      `.execute(db);

      for (const row of result.rows) {
        if (row.bucketDate === null) {
          throw new RangeError(
            `Failed to compute dashboard bucket date for time zone: ${parsedArgs.timezone}`
          );
        }
        mapped.push({
          date: new Date(`${row.bucketDate}T00:00:00.000Z`),
          totalChatItemCount: Number(row.totalChatItemCount),
          chatCount: Number(row.chatCount)
        });
      }
    }

    return this.parseList(mapped, AppChatLogDashboardBucketReadSchema);
  }
}
