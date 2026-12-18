import { createHash } from 'node:crypto';
import { sql, type Kysely, type RawBuilder, type SqlBool } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppLogTimespanEnum } from '@fastgpt/global/core/app/logs/constants';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { ChatSourceReadSchema } from '@fastgpt/global/core/chat/schema';
import { isDbUniqueConflictError } from '../../../errors';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase
} from '../../../oceanbase/base';
import {
  compareUtf8Bin,
  mergeSortedPartitionWindow,
  runInOceanBaseWriteTx
} from '../../../oceanbase/helpers';
import { clampQueryLimit, clampQueryOffset, dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  AppChatLogAggregateUsersArgsSchema,
  AppChatLogGetChartAggregatesArgsSchema,
  AppChatLogGetDashboardStatsArgsSchema,
  EMPTY_APP_CHAT_LOG_TOTAL_STATS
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

const escapeSqlLikePattern = (keyword: string): string => keyword.replace(/[\\%_]/g, '\\$&');

const buildNormalizedSourceSql = (): RawBuilder<string> => {
  const knownLiterals = sql.join(KNOWN_CHAT_SOURCE_VALUES.map((value) => sql.lit(value)));
  return sql<string>`CASE WHEN COALESCE(\`publish_source_type\`, \`source\`) IN (${knownLiterals}) THEN COALESCE(\`publish_source_type\`, \`source\`) ELSE ${sql.lit(ChatSourceEnum.unknown)} END`;
};

const buildSourcePredicateSql = (sources: readonly string[]): RawBuilder<boolean> => {
  const sourceExpr = buildNormalizedSourceSql();
  const sourceVals = sql.join(sources.map((item) => sql`${item}`));
  return sql<boolean>`(${sourceExpr}) IN (${sourceVals})`;
};

const FIXED_OFFSET_TIMEZONE_RE = /^([+-])(\d{2})(?::?(\d{2}))?$/;
const UTC_ALIAS_TIMEZONES = new Set(['UTC', 'Etc/UTC', 'Etc/GMT', 'Z']);
const DST_SCAN_STEP_SECONDS = 12 * 60 * 60;

type ResolvedTimezoneSpec =
  | { kind: 'fixed'; offsetSeconds: number }
  | { kind: 'iana'; formatter: Intl.DateTimeFormat };

type OffsetTransition = {
  boundary: Date;
  offsetSeconds: number;
};

type OffsetSchedule = {
  initialOffsetSeconds: number;
  transitions: OffsetTransition[];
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

const resolveTimezoneSpec = (timezone: string): ResolvedTimezoneSpec => {
  if (UTC_ALIAS_TIMEZONES.has(timezone)) {
    return { kind: 'fixed', offsetSeconds: 0 };
  }

  const fixedMatch = timezone.match(FIXED_OFFSET_TIMEZONE_RE);
  if (fixedMatch !== null) {
    const sign = fixedMatch[1] === '-' ? -1 : 1;
    const hours = Number(fixedMatch[2]);
    const minutes = fixedMatch[3] !== undefined ? Number(fixedMatch[3]) : 0;
    if (hours > 23 || minutes > 59) {
      throw new RangeError(`Unrecognized time zone offset: ${timezone}`);
    }
    const offsetSeconds = sign * (hours * 3600 + minutes * 60) || 0;
    return { kind: 'fixed', offsetSeconds };
  }

  // 通过 Node Intl.DateTimeFormat 校验 IANA 时区并复用同一 formatter 计算偏移分段，
  // 消除对 SeekDB 默认为空的 mysql.time_zone_name 表（CONVERT_TZ 返回 NULL）的运行时依赖。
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
  return { kind: 'iana', formatter };
};

const toValidDateOrNull = (value: unknown): Date | null => {
  if (value === null || value === undefined) {
    return null;
  }
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  return date !== null && !Number.isNaN(date.getTime()) ? date : null;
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

const computeIanaOffsetSchedule = ({
  formatter,
  minTime,
  maxTime
}: {
  formatter: Intl.DateTimeFormat;
  minTime: Date;
  maxTime: Date;
}): OffsetSchedule => {
  const startSec = Math.floor(minTime.getTime() / 1000);
  const endSec = Math.floor(maxTime.getTime() / 1000);
  const initialOffsetSeconds = getUtcOffsetSecondsAt(formatter, startSec);
  const transitions: OffsetTransition[] = [];

  if (endSec <= startSec) {
    return { initialOffsetSeconds, transitions };
  }

  let prevSec = startSec;
  let prevOffset = initialOffsetSeconds;
  for (let curSec = startSec + DST_SCAN_STEP_SECONDS; ; curSec += DST_SCAN_STEP_SECONDS) {
    const probeSec = Math.min(curSec, endSec);
    const probeOffset = getUtcOffsetSecondsAt(formatter, probeSec);
    if (probeOffset !== prevOffset) {
      const boundarySec = findExactTransitionUtcSec({
        formatter,
        loSec: prevSec,
        hiSec: probeSec,
        loOffsetSeconds: prevOffset
      });
      transitions.push({
        boundary: new Date(boundarySec * 1000),
        offsetSeconds: probeOffset
      });
      prevOffset = probeOffset;
    }
    if (probeSec >= endSec) {
      break;
    }
    prevSec = probeSec;
  }

  return { initialOffsetSeconds, transitions };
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
      .where('user_id', '>', '');

    if (sources !== undefined) {
      query = query.where(buildSourcePredicateSql(sources));
    }

    if (partition === undefined) {
      if (likeSql !== undefined && singleChunk !== undefined) {
        query = query.where((eb) => eb.or([likeSql, eb('user_id', 'in', [...singleChunk])]));
      } else if (likeSql !== undefined) {
        query = query.where(likeSql);
      } else if (singleChunk !== undefined) {
        query = query.where('user_id', 'in', [...singleChunk]);
      }
    } else if (partition.kind === 'search') {
      query = query.where(likeSql!);
    } else {
      if (likeSql !== undefined) {
        query = query.where(sql<SqlBool>`NOT (${likeSql})`);
      }
      query = query.where('user_id', 'in', [...partition.chunk]);
    }

    return query
      .select(['user_id', rawSourceExpr.as('raw_source'), sql<string>`COUNT(*)`.as('cnt')])
      .groupBy(['user_id', rawSourceExpr]);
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
    const initialDb = this.db(tx);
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
    await runInOceanBaseWriteTx({
      tx,
      initialDb,
      runtime: this.runtime,
      datasource: this.datasource,
      tableName: this.tableName,
      fn: async (executor) => {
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
            const activeLegacyRows = await executor
              .selectFrom(AppChatLogTableName)
              .select('_id')
              .where('team_id', '=', normalizedTeamId)
              .where('app_id', '=', normalizedAppId)
              .where('chat_id', '=', parsed.chatId)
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
            .where('user_id', '=', parsed.userId)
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
                  chat_id: parsed.chatId,
                  user_id: parsed.userId,
                  active_chat_key: activeChatKey,
                  publish_source_type: publishSourceType,
                  publish_source_id: publishSourceId,
                  source: parsed.source,
                  source_name: parsed.sourceName ?? null,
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
        AND \`chat_id\` = ${parsed.chatId}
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
        AND \`chat_id\` = ${parsed.chatId}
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

    const result = await db
      .deleteFrom(AppChatLogTableName)
      .where('team_id', '=', normalizedTeamId)
      .where('app_id', '=', normalizedAppId)
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0);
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
    if (
      normalizedTeamId === null ||
      normalizedAppId === null ||
      parsedRange.dateStart.getTime() > parsedRange.dateEnd.getTime() ||
      sources?.length === 0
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
      ? (() => {
          const likePattern = `%${escapeSqlLikePattern(trimmedSearch)}%`;
          return sql<SqlBool>`LOWER(\`user_id\`) LIKE LOWER(${likePattern}) ESCAPE '\\\\'`;
        })()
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
        sources,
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
            .orderBy('user_id', 'asc')
            .orderBy('raw_source', 'asc')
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
        compareUtf8Bin(a.user_id, b.user_id) ||
        compareUtf8Bin(a.raw_source, b.raw_source),
      fetchBatch: async ({ partition, fetchedCount, limit: batchLimit }) => {
        const chunkRows = await db
          .selectFrom(buildGroupedPartition(partition).as('grouped_users'))
          .select(['user_id', 'raw_source', 'cnt'])
          .orderBy('cnt', 'desc')
          .orderBy('user_id', 'asc')
          .orderBy('raw_source', 'asc')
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
          .select(sql<string>`COUNT(DISTINCT \`user_id\`)`.as('totalUsers'))
          .where('team_id', '=', normalizedTeamId)
          .where('app_id', '=', normalizedAppId)
          .where('user_id', '>', '')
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
    if (
      normalizedTeamId === null ||
      normalizedAppId === null ||
      parsedArgs.dateStart.getTime() > parsedArgs.dateEnd.getTime() ||
      sources?.length === 0
    ) {
      return {
        dailyMetrics: [],
        userCounts: [],
        sourceCounts: [],
        retentionCounts: []
      };
    }

    const sourceCondition =
      sources !== undefined ? sql`AND ${buildSourcePredicateSql(sources)}` : sql``;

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
            \`user_id\`,
            MAX(CASE WHEN \`is_first_chat\` = 1 THEN 1 ELSE 0 END) AS \`is_new\`
          FROM (
            SELECT
              ${userBucketExpr} AS \`bucket_ts\`,
              \`user_id\`,
              \`is_first_chat\`
            FROM \`app_chat_logs\`
            WHERE \`team_id\` = ${normalizedTeamId}
              AND \`app_id\` = ${normalizedAppId}
              AND \`update_time\` >= ${parsedArgs.dateStart}
              AND \`update_time\` <= ${parsedArgs.dateEnd}
              AND \`user_id\` > ''
              ${sourceCondition}
          ) \`user_base\`
          GROUP BY \`bucket_ts\`, \`user_id\`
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
            \`user_id\`
          FROM \`app_chat_logs\`
          WHERE \`team_id\` = ${normalizedTeamId}
            AND \`app_id\` = ${normalizedAppId}
            AND \`update_time\` >= ${parsedArgs.dateStart}
            AND \`update_time\` <= ${parsedArgs.dateEnd}
            AND \`user_id\` > ''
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
            \`user_id\`,
            ${firstDayExpr} AS \`first_day\`
          FROM \`app_chat_logs\`
          WHERE \`team_id\` = ${normalizedTeamId}
            AND \`app_id\` = ${normalizedAppId}
            AND \`user_id\` > ''
            AND \`is_first_chat\` = 1
            AND \`create_time\` >= ${parsedArgs.dateStart}
            AND \`create_time\` <= ${parsedArgs.dateEnd}
            ${sourceCondition}
        ) \`first_cohort\`
        INNER JOIN (
          SELECT DISTINCT
            \`user_id\`,
            ${activeDayExpr} AS \`active_day\`
          FROM \`app_chat_logs\`
          WHERE \`team_id\` = ${normalizedTeamId}
            AND \`app_id\` = ${normalizedAppId}
            AND \`user_id\` > ''
            AND \`update_time\` >= ${parsedArgs.dateStart}
            AND \`update_time\` <= ${parsedArgs.dateEnd}
            ${sourceCondition}
        ) \`active_cohort\`
          ON \`active_cohort\`.\`user_id\` = \`first_cohort\`.\`user_id\`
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
    const parsedArgs = AppChatLogGetDashboardStatsArgsSchema.parse({
      startTime,
      timezone,
      granularity
    });
    const timezoneSpec = resolveTimezoneSpec(parsedArgs.timezone);

    let schedule: OffsetSchedule;
    if (timezoneSpec.kind === 'fixed') {
      schedule = {
        initialOffsetSeconds: timezoneSpec.offsetSeconds,
        transitions: []
      };
    } else {
      const boundsRow = await db
        .selectFrom(AppChatLogTableName)
        .select([
          sql<unknown>`MIN(\`create_time\`)`.as('minCreateTime'),
          sql<unknown>`MAX(\`create_time\`)`.as('maxCreateTime')
        ])
        .where('create_time', '>=', parsedArgs.startTime)
        .executeTakeFirst();

      const minTime = toValidDateOrNull(boundsRow?.minCreateTime);
      const maxTime = toValidDateOrNull(boundsRow?.maxCreateTime);
      if (minTime === null || maxTime === null) {
        return [];
      }

      schedule = computeIanaOffsetSchedule({
        formatter: timezoneSpec.formatter,
        minTime,
        maxTime
      });
    }

    const bucketDateSql = buildDashboardBucketDateSql({
      schedule,
      granularity: parsedArgs.granularity
    });

    const result = await sql<{
      bucketDate: string | null;
      totalChatItemCount: string;
      chatCount: string;
    }>`
      SELECT
        \`bucket_date\` AS \`bucketDate\`,
        COALESCE(SUM(COALESCE(\`chat_item_count\`, 0)), 0) AS \`totalChatItemCount\`,
        COUNT(DISTINCT CONCAT(\`app_id\`, ':', \`chat_id\`)) AS \`chatCount\`
      FROM (
        SELECT
          ${bucketDateSql} AS \`bucket_date\`,
          \`chat_item_count\`,
          \`app_id\`,
          \`chat_id\`
        FROM \`app_chat_logs\`
        WHERE \`create_time\` >= ${parsedArgs.startTime}
      ) \`dashboard_base\`
      GROUP BY \`bucket_date\`
      ORDER BY \`bucket_date\` ASC
    `.execute(db);

    const mapped = result.rows.map((row) => {
      if (row.bucketDate === null) {
        throw new RangeError(
          `Failed to compute dashboard bucket date for time zone: ${parsedArgs.timezone}`
        );
      }
      return {
        date: new Date(`${row.bucketDate}T00:00:00.000Z`),
        totalChatItemCount: Number(row.totalChatItemCount),
        chatCount: Number(row.chatCount)
      };
    });

    return this.parseList(mapped, AppChatLogDashboardBucketReadSchema);
  }
}
