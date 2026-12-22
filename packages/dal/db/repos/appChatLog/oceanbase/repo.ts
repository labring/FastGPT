import { createHash } from 'node:crypto';
import { sql, type Kysely, type RawBuilder, type SqlBool } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppLogTimespanEnum } from '@fastgpt/global/core/app/logs/constants';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { ChatSourceReadSchema } from '@fastgpt/global/core/chat/schema';
import { isDbUniqueConflictError } from '../../../errors';
import {
  buildOceanBaseTimezoneChunks,
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  mergeSortedPartitionWindow,
  OceanBaseRepositoryBase,
  sqlBinaryIn,
  sqlCaseInsensitiveContains,
  sqlIndexedBinaryEq,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import {
  clampQueryLimit,
  clampQueryOffset,
  dedupeNonEmptyStrings,
  isQueryOffsetOutOfRange
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbTimezoneSpec } from '../../../timezone';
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

const buildDashboardBucketDateSql = ({
  localDt,
  granularity
}: {
  localDt: RawBuilder<unknown>;
  granularity: AppChatLogDashboardGranularity;
}): RawBuilder<string> => {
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
    searchMatchSql,
    singleChunk,
    partition
  }: {
    db: Kysely<AppChatLogsDatabase>;
    normalizedTeamId: string;
    normalizedAppId: string;
    dateStart: Date;
    dateEnd: Date;
    sources?: readonly string[];
    searchMatchSql?: RawBuilder<SqlBool>;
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
      if (searchMatchSql !== undefined && singleChunk !== undefined) {
        query = query.where((eb) => eb.or([searchMatchSql, sqlBinaryIn('user_id', singleChunk)]));
      } else if (searchMatchSql !== undefined) {
        query = query.where(searchMatchSql);
      } else if (singleChunk !== undefined) {
        query = query.where(sqlBinaryIn('user_id', singleChunk));
      }
    } else if (partition.kind === 'search') {
      query = query.where(searchMatchSql!);
    } else {
      if (searchMatchSql !== undefined) {
        query = query.where(sql<SqlBool>`NOT (${searchMatchSql})`);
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

    const searchMatchSql = hasSearch
      ? sqlCaseInsensitiveContains('user_id', trimmedSearch)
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
        searchMatchSql,
        singleChunk: userIdChunks[0],
        partition
      });

    if (userIdChunks.length <= 1) {
      const groupedBase = buildGroupedPartition();
      const isOffsetOutOfRange = isQueryOffsetOutOfRange(safeOffset, safeLimit);
      const [totalRow, rows] = await this.runReadPair({
        tx,
        runFirst: () =>
          db
            .selectFrom(groupedBase.as('grouped_users'))
            .select(sql<string>`COUNT(*)`.as('total'))
            .executeTakeFirst(),
        runSecond: () =>
          isOffsetOutOfRange
            ? Promise.resolve([])
            : db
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
      ...(searchMatchSql !== undefined ? [{ kind: 'search' as const }] : []),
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
    const timezoneSpec: DbTimezoneSpec =
      parsedArgs.timezoneSpec.kind === 'fixed'
        ? {
            kind: 'fixed',
            canonicalTimezone: parsedArgs.timezone,
            offsetSeconds: parsedArgs.timezoneSpec.offsetSeconds
          }
        : {
            kind: 'iana',
            canonicalTimezone: parsedArgs.timezone,
            formatter: parsedArgs.timezoneSpec.formatter
          };

    let activeYears: number[] = [];
    let serverNow: Date | undefined;
    if (timezoneSpec.kind === 'iana') {
      const yearResult = await sql<{ utcYear: number | string | null }>`
        SELECT DISTINCT YEAR(\`create_time\`) AS \`utcYear\`
        FROM \`app_chat_logs\`
        WHERE \`create_time\` >= ${parsedArgs.startTime}
        ORDER BY \`utcYear\` ASC
      `.execute(db);

      activeYears = yearResult.rows
        .map((row) =>
          row.utcYear === null || row.utcYear === undefined || row.utcYear === ''
            ? Number.NaN
            : Number(row.utcYear)
        )
        .filter((year) => Number.isInteger(year));

      if (activeYears.length === 0) {
        return [];
      }

      // 使用数据库服务端时钟覆盖 now ± 1d 的 DST 边界窗口（由 buildOceanBaseTimezoneChunks 合并与裁剪）。
      serverNow = await this.getServerTime(tx);
    }

    const mapped: Array<{
      date: Date;
      totalChatItemCount: number;
      chatCount: number;
    }> = [];

    for (const chunk of buildOceanBaseTimezoneChunks({
      timezoneSpec,
      startTime: parsedArgs.startTime,
      activeYears,
      now: serverNow
    })) {
      const bucketDateSql = buildDashboardBucketDateSql({
        localDt: chunk.buildLocalDatetimeSql('create_time'),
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
