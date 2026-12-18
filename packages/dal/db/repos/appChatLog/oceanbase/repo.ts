import { sql, type Kysely, type RawBuilder } from 'kysely';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppLogTimespanEnum } from '@fastgpt/global/core/app/logs/constants';
import { AppLogTimespanWriteSchema } from '@fastgpt/global/core/app/logs/type';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { ChatSourceReadSchema } from '@fastgpt/global/core/chat/schema';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import {
  clampQueryLimit,
  clampQueryOffset,
  dedupeNonEmptyStrings,
  PersistedDateSchema
} from '../../../parse';
import { getConfiguredDbRuntime, type DbRuntime } from '../../../runtime';
import { runInTransaction } from '../../../transaction';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  APP_CHAT_LOG_MERGE_WINDOW_MS,
  AppChatLogDailyMetricReadSchema,
  AppChatLogDashboardBucketReadSchema,
  AppChatLogDashboardGranularitySchema,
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
import { AppChatLogTableName, type AppChatLogsDatabase } from './table';

const KNOWN_CHAT_SOURCE_VALUES = ChatSourceReadSchema.unwrap().options;

const AggregateUsersArgsSchema = z.object({
  dateStart: PersistedDateSchema,
  dateEnd: PersistedDateSchema
});

const GetChartAggregatesArgsSchema = z.object({
  dateStart: PersistedDateSchema,
  dateEnd: PersistedDateSchema,
  offsetMilliseconds: z.number().int(),
  retentionOffsetMilliseconds: z.number().int(),
  userTimespan: AppLogTimespanWriteSchema,
  sourceTimespan: AppLogTimespanWriteSchema
});

const GetDashboardStatsArgsSchema = z.object({
  startTime: PersistedDateSchema,
  timezone: z.string().trim().min(1),
  granularity: AppChatLogDashboardGranularitySchema.default('day')
});

const EMPTY_TOTAL_STATS: AppChatLogTotalStatsDTO = {
  totalUsers: 0,
  totalChats: 0,
  totalPoints: 0,
  totalInputTokens: 0,
  totalOutputTokens: 0
};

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

const buildChartBucketTimestampSql = ({
  columnName,
  timespan,
  offsetMilliseconds
}: {
  columnName: 'create_time' | 'update_time';
  timespan: AppLogTimespanEnum;
  offsetMilliseconds: number;
}): RawBuilder<number> => {
  const offsetMicros = offsetMilliseconds * 1000;
  const colRef = columnName === 'create_time' ? sql`\`create_time\`` : sql`\`update_time\``;
  const localDt = sql`DATE_ADD(${colRef}, INTERVAL ${offsetMicros} MICROSECOND)`;

  let bucketStartStr: RawBuilder<string>;
  if (timespan === AppLogTimespanEnum.day) {
    bucketStartStr = sql<string>`DATE_FORMAT(${localDt}, '%Y-%m-%d 00:00:00.000')`;
  } else if (timespan === AppLogTimespanEnum.week) {
    bucketStartStr = sql<string>`DATE_FORMAT(DATE_SUB(${localDt}, INTERVAL WEEKDAY(${localDt}) DAY), '%Y-%m-%d 00:00:00.000')`;
  } else if (timespan === AppLogTimespanEnum.month) {
    bucketStartStr = sql<string>`DATE_FORMAT(${localDt}, '%Y-%m-01 00:00:00.000')`;
  } else {
    bucketStartStr = sql<string>`CONCAT(YEAR(${localDt}), '-', LPAD(((QUARTER(${localDt}) - 1) * 3) + 1, 2, '0'), '-01 00:00:00.000')`;
  }

  return sql<number>`((TIMESTAMPDIFF(MICROSECOND, '1970-01-01 00:00:00.000', ${bucketStartStr}) DIV 1000) - ${offsetMilliseconds})`;
};

const validateTimezone = (timezone: string): string => {
  // 通过 Node Intl.DateTimeFormat 校验 IANA 时区或固定偏移，非法时区立即 fail-fast 对齐 Mongo $dateToString。
  new Intl.DateTimeFormat(undefined, { timeZone: timezone });
  return timezone;
};

const buildDashboardBucketDateSql = ({
  timezone,
  granularity
}: {
  timezone: string;
  granularity: AppChatLogDashboardGranularity;
}): RawBuilder<string> => {
  const localDt = sql`CONVERT_TZ(\`create_time\`, '+00:00', ${timezone})`;
  if (granularity === 'quarter') {
    return sql<string>`CONCAT(YEAR(${localDt}), '-', LPAD(((QUARTER(${localDt}) - 1) * 3) + 1, 2, '0'), '-01')`;
  }
  if (granularity === 'month') {
    return sql<string>`DATE_FORMAT(${localDt}, '%Y-%m-01')`;
  }
  return sql<string>`DATE_FORMAT(${localDt}, '%Y-%m-%d')`;
};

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

  private async runInWriteTx<T>(
    tx: DbSession | undefined,
    db: Kysely<AppChatLogsDatabase>,
    fn: (executor: Kysely<AppChatLogsDatabase>) => Promise<T>
  ): Promise<T> {
    if (tx !== undefined) {
      return fn(db);
    }
    if (getConfiguredDbRuntime('oceanbase') === this.runtime) {
      return runInTransaction((activeTx) => fn(this.db(activeTx)), {
        dialect: 'oceanbase',
        datasource: 'log'
      });
    }
    return db.transaction().execute((trx) => fn(trx));
  }

  async recordChatRound({
    data,
    tx
  }: { data: RecordAppChatLogRoundWriteInput } & DbWriteOptions): Promise<void> {
    const db = this.db(tx);
    const parsed = RecordAppChatLogRoundWriteSchema.parse(data);
    const now = parsed.now ?? new Date();
    const windowStart = new Date(now.getTime() - APP_CHAT_LOG_MERGE_WINDOW_MS);
    const normalizedTeamId = this.normalizeId(parsed.teamId);
    const normalizedAppId = this.normalizeId(parsed.appId);

    // 无唯一约束的 15 分钟滑动窗先加行锁定位并更新，未命中再核查首聊并插入，避免并发漏写或重插。
    await this.runInWriteTx(tx, db, async (executor) => {
      const activeRows = await executor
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

      const activeRow = activeRows[0];
      if (activeRow !== undefined) {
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
          .where('_id', '=', activeRow._id)
          .execute();
        return;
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

      const publishSourceType =
        parsed.publishSource !== undefined ? parsed.publishSource.type : parsed.source;
      const publishSourceId =
        parsed.publishSource?.id !== undefined ? this.normalizeId(parsed.publishSource.id) : null;

      await this.withUniqueConflict(() =>
        executor
          .insertInto(AppChatLogTableName)
          .values({
            _id: createEntityId(),
            team_id: normalizedTeamId,
            app_id: normalizedAppId,
            chat_id: parsed.chatId,
            user_id: parsed.userId,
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
    const parsedRange = AggregateUsersArgsSchema.parse({ dateStart, dateEnd });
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
    const dedupedMatchedUserIds =
      matchedUserIds !== undefined ? dedupeNonEmptyStrings(matchedUserIds) : [];

    if (
      (trimmedSearch === undefined || trimmedSearch.length === 0) &&
      matchedUserIds !== undefined &&
      dedupedMatchedUserIds.length === 0
    ) {
      return { list: [], total: 0 };
    }

    const buildFilteredQuery = () => {
      let query = db
        .selectFrom(AppChatLogTableName)
        .where('team_id', '=', normalizedTeamId)
        .where('app_id', '=', normalizedAppId)
        .where('update_time', '>=', parsedRange.dateStart)
        .where('update_time', '<=', parsedRange.dateEnd)
        .where('user_id', '>', '');

      if (sources !== undefined) {
        query = query.where(buildSourcePredicateSql(sources));
      }

      if (trimmedSearch !== undefined && trimmedSearch.length > 0) {
        const likePattern = `%${escapeSqlLikePattern(trimmedSearch)}%`;
        const likeSql = sql<boolean>`LOWER(\`user_id\`) LIKE LOWER(${likePattern}) ESCAPE '\\\\'`;
        if (dedupedMatchedUserIds.length > 0) {
          const userIdChunks = this.chunkBatch(dedupedMatchedUserIds);
          query = query.where((eb) =>
            eb.or([likeSql, ...userIdChunks.map((chunk) => eb('user_id', 'in', [...chunk]))])
          );
        } else {
          query = query.where(likeSql);
        }
      } else if (matchedUserIds !== undefined) {
        const userIdChunks = this.chunkBatch(dedupedMatchedUserIds);
        query = query.where((eb) =>
          eb.or(userIdChunks.map((chunk) => eb('user_id', 'in', [...chunk])))
        );
      }

      return query;
    };

    const rawSourceExpr = sql<string>`COALESCE(\`publish_source_type\`, \`source\`)`;
    const groupedBase = buildFilteredQuery()
      .select(['user_id', rawSourceExpr.as('raw_source'), sql<string>`COUNT(*)`.as('cnt')])
      .groupBy(['user_id', rawSourceExpr]);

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
      return { ...EMPTY_TOTAL_STATS };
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
          ...EMPTY_TOTAL_STATS,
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
    const parsedArgs = GetChartAggregatesArgsSchema.parse({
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
    const parsedArgs = GetDashboardStatsArgsSchema.parse({
      startTime,
      timezone,
      granularity
    });
    const validTimezone = validateTimezone(parsedArgs.timezone);
    const bucketDateSql = buildDashboardBucketDateSql({
      timezone: validTimezone,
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
          `Unrecognized time zone name for OceanBase CONVERT_TZ: ${validTimezone}`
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
