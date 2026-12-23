import {
  sql,
  type InsertObject,
  type Kysely,
  type RawBuilder,
  type SelectQueryBuilder,
  type SqlBool
} from 'kysely';
import z from 'zod';
import {
  createEntityId,
  EntityIdStringSchema,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { DbError } from '../../../errors';
import {
  chunkOceanBaseByParamBudget,
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlBitmaskHasAny,
  sqlBitmaskHasNone,
  sqlCaseInsensitiveContains,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import { clampQueryLimit, clampQueryOffset, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  BulkIncrementUsagePointsWriteSchema,
  ClaimTrainingUsageWriteSchema,
  CreateUsageWriteSchema,
  DEFAULT_USAGE_EXPORT_BATCH_LIMIT,
  DEFAULT_USAGE_PAGE_LIMIT,
  IncrementUsagePointsWriteSchema,
  MAX_USAGE_EXPORT_BATCH_LIMIT,
  MAX_USAGE_PAGE_LIMIT,
  UsageDashboardGranularitySchema,
  UsageDomainReadSchema,
  UsageExportRowReadSchema,
  UsageOwnerReadSchema,
  UsagePointsBucketReadSchema,
  UsageSourceSchema,
  UsageTimezoneSchema,
  type BulkIncrementUsagePointsWriteInput,
  type ClaimTrainingUsageWriteInput,
  type CreateUsageWriteInput,
  type IncrementUsagePointsWriteInput,
  type UsageDashboardGranularity,
  type UsageDomainDTO,
  type UsageExportRowDTO,
  type UsagePointsBucketDTO,
  type UsageRepository,
  type UsageScopeKeyDTO,
  type UsageSource,
  type UsageTeamQueryFilter
} from '../repo.type';
import { UsageTableName, type UsageDatabase, type UsageOceanBaseRow } from './table';

const AggregateTeamDashboardArgsSchema = z.object({
  timezone: UsageTimezoneSchema.default('UTC'),
  granularity: UsageDashboardGranularitySchema.default('day')
});

const AggregateAdminCostArgsSchema = z.object({
  startTime: PersistedDateSchema,
  sources: z.array(UsageSourceSchema).optional(),
  timezone: UsageTimezoneSchema.default('UTC'),
  granularity: UsageDashboardGranularitySchema.default('day')
});

type ResolvedTeamSqlFilter = {
  teamId: string;
  tmbIds?: string[];
  sources?: UsageSource[];
  dateStart: Date;
  dateEnd: Date;
  appNameKeyword?: string;
};

type ParsedTimezoneMode =
  | { kind: 'fixed'; offsetMinutes: number }
  | { kind: 'iana'; timezone: string };

/** 领域视图显式投影列（排除未消费的 `created_at`、`training_collection_id`、`version`、`explicit_null_mask`）。 */
const USAGE_DOMAIN_SELECT_COLUMNS = [
  '_id',
  'team_id',
  'tmb_id',
  'source',
  'app_name',
  'total_points',
  'time',
  'app_id',
  'skill_id',
  'dataset_id',
  'list_json'
] as const;

type UsageDomainSelectedRow = Pick<UsageOceanBaseRow, (typeof USAGE_DOMAIN_SELECT_COLUMNS)[number]>;

/** 按单条语句参数预算拆分 `tmbIds`，确保每次 SQL 绑定参数严格受控（避免 OR×IN 突破 B1 上限）。 */
const splitTeamFilterByTmbBudget = (
  filter: ResolvedTeamSqlFilter,
  extraBoundParams: number
): ResolvedTeamSqlFilter[] => {
  if (filter.tmbIds === undefined || filter.tmbIds.length <= 1) {
    return [filter];
  }
  const overheadParams =
    4 + // team_id, time>=, time<=, 可选 cursor
    (filter.sources?.length ?? 0) +
    (filter.appNameKeyword !== undefined ? 1 : 0) +
    extraBoundParams +
    4;
  const maxTmbIdsPerQuery = Math.min(
    DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
    Math.max(1, DEFAULT_OCEANBASE_MAX_BIND_PARAMS - overheadParams)
  );
  const chunks = chunkOceanBaseByParamBudget({
    items: filter.tmbIds,
    estimateParams: () => 1,
    maxParams: maxTmbIdsPerQuery
  });
  return chunks.map((tmbIds) => ({ ...filter, tmbIds }));
};

/** 与 Mongo `usage/mongo/schema.ts` 的 `USAGE_TTL_SECONDS` 保持 360 天等价。 */
const USAGE_TTL_SECONDS = 360 * 24 * 60 * 60;

/** 区分历史缺字段（bit=0）与显式 `null`（bit=1），对齐 Mongo `$exists` 与 `$inc` TypeMismatch 语义。 */
const USAGE_NULL_MASK_BITS = {
  source: 1 << 0,
  appName: 1 << 1,
  datasetId: 1 << 2,
  trainingCollectionId: 1 << 3,
  totalPoints: 1 << 4
} as const;

const notExpiredUsagePredicate = (): RawBuilder<SqlBool> =>
  sql<SqlBool>`${sql.ref('time')} > DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ${sql.raw(String(USAGE_TTL_SECONDS))} SECOND)`;

const parseTimezoneMode = (timezone: string): ParsedTimezoneMode => {
  if (timezone === 'UTC' || timezone === 'GMT') {
    return { kind: 'fixed', offsetMinutes: 0 };
  }
  const match = timezone.match(/^([+-])(\d{2}):(\d{2})$/);
  if (match !== null) {
    const sign = match[1] === '-' ? -1 : 1;
    const hours = Number(match[2]);
    const minutes = Number(match[3]);
    return { kind: 'fixed', offsetMinutes: sign * (hours * 60 + minutes) };
  }
  return { kind: 'iana', timezone };
};

const buildBucketSqlExpr = ({
  tzMode,
  granularity
}: {
  tzMode: ParsedTimezoneMode;
  granularity: UsageDashboardGranularity;
}): RawBuilder<string | null> => {
  const timeRef = sql.ref('time');
  const localTimeExpr =
    tzMode.kind === 'fixed'
      ? tzMode.offsetMinutes === 0
        ? timeRef
        : sql`TIMESTAMPADD(MINUTE, ${tzMode.offsetMinutes}, ${timeRef})`
      : sql`CONVERT_TZ(${timeRef}, '+00:00', ${tzMode.timezone})`;

  if (granularity === 'quarter') {
    return sql<
      string | null
    >`CONCAT(YEAR(${localTimeExpr}), '-', LPAD((QUARTER(${localTimeExpr}) - 1) * 3 + 1, 2, '0'), '-01')`;
  }
  if (granularity === 'month') {
    return sql<string | null>`DATE_FORMAT(${localTimeExpr}, '%Y-%m-01')`;
  }
  return sql<string | null>`DATE_FORMAT(${localTimeExpr}, '%Y-%m-%d')`;
};

const formatQuarterBucketInTimezone = (utcDate: Date, timezone: string): string => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(utcDate);

  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = Number(parts.find((p) => p.type === 'month')?.value ?? '1');
  const quarterMonth = String(Math.floor((month - 1) / 3) * 3 + 1).padStart(2, '0');
  return `${year}-${quarterMonth}-01`;
};

const formatBucketInTimezone = ({
  utcDate,
  timezone,
  granularity
}: {
  utcDate: Date;
  timezone: string;
  granularity: UsageDashboardGranularity;
}): string => {
  if (granularity === 'quarter') {
    return formatQuarterBucketInTimezone(utcDate, timezone);
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(utcDate);

  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  if (granularity === 'month') {
    return `${year}-${month}-01`;
  }
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
};

/** Usage 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseUsageRepository
  extends OceanBaseRepositoryBase<
    UsageDatabase,
    typeof UsageTableName,
    typeof UsageDomainReadSchema
  >
  implements UsageRepository
{
  constructor({ runtime }: { runtime?: DbRuntime } = {}) {
    super({
      tableName: UsageTableName,
      readSchema: UsageDomainReadSchema,
      runtime
    });
  }

  private mapDomainRow(row: UsageDomainSelectedRow) {
    return {
      _id: row._id,
      teamId: row.team_id,
      tmbId: row.tmb_id,
      source: row.source,
      appName: row.app_name,
      totalPoints: row.total_points === null ? null : Number(row.total_points),
      time: row.time,
      appId: row.app_id,
      skillId: row.skill_id,
      datasetId: row.dataset_id,
      list: parseOceanBaseJsonColumn(row.list_json)
    };
  }

  private buildTeamFilter({
    teamId,
    scope,
    dateStart,
    dateEnd,
    sources,
    projectName
  }: UsageTeamQueryFilter): ResolvedTeamSqlFilter | null {
    const validDateStart = PersistedDateSchema.parse(dateStart);
    const validDateEnd = PersistedDateSchema.parse(dateEnd);
    const parsedSources =
      sources !== undefined ? z.array(UsageSourceSchema).parse(sources) : undefined;

    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || validDateStart.getTime() > validDateEnd.getTime()) {
      return null;
    }

    let tmbIds: string[] | undefined;
    if (scope.kind === 'none') {
      return null;
    }
    if (scope.kind === 'self') {
      const normalizedTmbId = this.tryNormalizeId(scope.tmbId);
      if (normalizedTmbId === null) {
        return null;
      }
      tmbIds = [normalizedTmbId];
    } else if (scope.kind === 'members') {
      const memberIds = toUniqueEntityIds(scope.ids);
      if (memberIds.length === 0) {
        return null;
      }
      tmbIds = memberIds;
    }

    let uniqueSources: UsageSource[] | undefined;
    if (parsedSources !== undefined) {
      uniqueSources = Array.from(new Set(parsedSources));
      if (uniqueSources.length === 0) {
        return null;
      }
    }

    const appNameKeyword =
      projectName !== undefined && projectName.length > 0 ? projectName : undefined;

    return {
      teamId: normalizedTeamId,
      ...(tmbIds !== undefined ? { tmbIds } : {}),
      ...(uniqueSources !== undefined ? { sources: uniqueSources } : {}),
      dateStart: validDateStart,
      dateEnd: validDateEnd,
      ...(appNameKeyword !== undefined ? { appNameKeyword } : {})
    };
  }

  private applyTeamWhere<O>(
    query: SelectQueryBuilder<UsageDatabase, typeof UsageTableName, O>,
    filter: ResolvedTeamSqlFilter,
    cursor?: string
  ): SelectQueryBuilder<UsageDatabase, typeof UsageTableName, O> {
    let q = query
      .where('team_id', '=', filter.teamId)
      .where('time', '>=', filter.dateStart)
      .where('time', '<=', filter.dateEnd)
      .where(notExpiredUsagePredicate());

    if (cursor !== undefined) {
      q = q.where('_id', '<', cursor);
    }

    if (filter.tmbIds !== undefined) {
      q =
        filter.tmbIds.length === 1
          ? q.where('tmb_id', '=', filter.tmbIds[0]!)
          : q.where('tmb_id', 'in', filter.tmbIds);
    }

    if (filter.sources !== undefined) {
      q =
        filter.sources.length === 1
          ? q.where('source', '=', filter.sources[0]!)
          : q.where('source', 'in', filter.sources);
    } else {
      // 对齐 Mongo `source: { $exists: true }`：允许显式 null，排除历史缺键行。
      q = q.where((eb) =>
        eb.or([
          eb('source', 'is not', null),
          sqlBitmaskHasAny('explicit_null_mask', USAGE_NULL_MASK_BITS.source)
        ])
      );
    }

    if (filter.appNameKeyword !== undefined) {
      q = q.where(sqlCaseInsensitiveContains('app_name', filter.appNameKeyword));
    } else {
      // 对齐 Mongo `appName: { $exists: true }`：允许显式 null，排除历史缺键行。
      q = q.where((eb) =>
        eb.or([
          eb('app_name', 'is not', null),
          sqlBitmaskHasAny('explicit_null_mask', USAGE_NULL_MASK_BITS.appName)
        ])
      );
    }

    return q;
  }

  private async executeSingleIncrementPoints(
    executor: Kysely<UsageDatabase>,
    parsed: z.output<typeof BulkIncrementUsagePointsWriteSchema>
  ): Promise<number> {
    let query = executor
      .updateTable(UsageTableName)
      .set({
        total_points: sql`COALESCE(${sql.ref('total_points')}, 0) + ${parsed.totalPointsDelta}`,
        ...(parsed.bumpVersion ? { version: sql`${sql.ref('version')} + 1` } : {}),
        ...(parsed.occurredAt !== undefined
          ? { time: sql`GREATEST(${sql.ref('time')}, ${parsed.occurredAt})` }
          : parsed.touchTime
            ? { time: sql`UTC_TIMESTAMP(3)` }
            : {})
      })
      .where('_id', '=', parsed.usageId)
      .where(notExpiredUsagePredicate())
      // 对齐 Mongo 原生 `$inc`：缺字段按 0 累加，显式 null 拒绝修改并抛 TypeMismatch（code 14）。
      .where((eb) =>
        eb.not(
          eb.and([
            eb('total_points', 'is', null),
            sqlBitmaskHasAny('explicit_null_mask', USAGE_NULL_MASK_BITS.totalPoints)
          ])
        )
      );

    if (parsed.teamId !== undefined) {
      query = query.where('team_id', '=', parsed.teamId);
    }

    const res = await query.executeTakeFirst();
    if (Number(res?.numUpdatedRows ?? 0n) > 0) {
      return 1;
    }

    let nullCheck = executor
      .selectFrom(UsageTableName)
      .select('_id')
      .where('_id', '=', parsed.usageId)
      .where(notExpiredUsagePredicate())
      .where('total_points', 'is', null)
      .where(sqlBitmaskHasAny('explicit_null_mask', USAGE_NULL_MASK_BITS.totalPoints));
    if (parsed.teamId !== undefined) {
      nullCheck = nullCheck.where('team_id', '=', parsed.teamId);
    }
    if ((await nullCheck.limit(1).executeTakeFirst()) !== undefined) {
      throw new DbError({
        code: 'DB_OPERATION_FAILED',
        message: `Cannot apply increment to explicit null totalPoints in "${this.tableName}" (id=${parsed.usageId})`,
        cause: { code: 14 }
      });
    }
    return 0;
  }

  private async aggregatePointsByBucket({
    executor,
    applyWhere,
    timezone,
    granularity
  }: {
    executor: Kysely<UsageDatabase>;
    applyWhere: <O>(
      query: SelectQueryBuilder<UsageDatabase, typeof UsageTableName, O>
    ) => SelectQueryBuilder<UsageDatabase, typeof UsageTableName, O>;
    timezone: string;
    granularity: UsageDashboardGranularity;
  }): Promise<UsagePointsBucketDTO[]> {
    const tzMode = parseTimezoneMode(timezone);
    const bucketExpr = buildBucketSqlExpr({ tzMode, granularity });

    const baseQuery = applyWhere(executor.selectFrom(UsageTableName));
    const rows = await baseQuery
      .select([
        bucketExpr.as('bucket_key'),
        sql<string | number>`COALESCE(SUM(${sql.ref('total_points')}), 0)`.as('total_points')
      ])
      .groupBy('bucket_key')
      .orderBy('bucket_key', 'asc')
      .execute();

    // 若目标 OceanBase 实例未装载 IANA 时区名表，CONVERT_TZ 返回 NULL；降级为 SQL 15 分钟切片并在应用侧按 Intl 重分桶。
    if (tzMode.kind === 'iana' && rows.some((row) => row.bucket_key === null)) {
      const hourHourExpr = sql<string>`DATE_FORMAT(${sql.ref('time')}, '%Y-%m-%d %H')`;
      const quarterSlotExpr = sql<number>`FLOOR(MINUTE(${sql.ref('time')}) / 15)`;
      const fallbackQuery = applyWhere(executor.selectFrom(UsageTableName));
      const sliceRows = await fallbackQuery
        .select([
          hourHourExpr.as('utc_hour'),
          quarterSlotExpr.as('quarter_slot'),
          sql<string | number>`COALESCE(SUM(${sql.ref('total_points')}), 0)`.as('total_points')
        ])
        .groupBy(['utc_hour', 'quarter_slot'])
        .orderBy('utc_hour', 'asc')
        .orderBy('quarter_slot', 'asc')
        .execute();

      const bucketTotals = new Map<string, number>();
      for (const slice of sliceRows) {
        const minute = String(Number(slice.quarter_slot) * 15).padStart(2, '0');
        const utcDate = new Date(`${slice.utc_hour.replace(' ', 'T')}:${minute}:00.000Z`);
        const bucketKey = formatBucketInTimezone({
          utcDate,
          timezone: tzMode.timezone,
          granularity
        });
        bucketTotals.set(
          bucketKey,
          (bucketTotals.get(bucketKey) ?? 0) + Number(slice.total_points)
        );
      }

      const sortedEntries = Array.from(bucketTotals.entries()).sort(([a], [b]) =>
        compareOceanBaseUtf8(a, b)
      );
      return this.parseList(
        sortedEntries.map(([bucketKey, totalPoints]) => ({
          date: new Date(`${bucketKey}T00:00:00.000Z`),
          totalPoints
        })),
        UsagePointsBucketReadSchema
      );
    }

    return this.parseList(
      rows
        .filter((row): row is { bucket_key: string; total_points: string | number } =>
          Boolean(row.bucket_key)
        )
        .map((row) => ({
          date: new Date(`${row.bucket_key}T00:00:00.000Z`),
          totalPoints: Number(row.total_points)
        })),
      UsagePointsBucketReadSchema
    );
  }

  async create({
    data,
    tx
  }: { data: CreateUsageWriteInput } & DbWriteOptions): Promise<UsageDomainDTO> {
    const executor = this.db(tx);
    const parsed = CreateUsageWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const docTime = parsed.time ?? new Date();

    const insertRow: InsertObject<UsageDatabase, typeof UsageTableName> = {
      _id: id,
      team_id: parsed.teamId,
      tmb_id: parsed.tmbId,
      source: parsed.source,
      app_name: sqlOceanBaseUtf8Bin(parsed.appName),
      total_points: parsed.totalPoints,
      time: docTime,
      created_at: docTime,
      app_id: parsed.appId ?? null,
      skill_id: parsed.skillId ?? null,
      dataset_id: parsed.datasetId ?? null,
      training_collection_id: parsed.trainingCollectionId ?? null,
      list_json: null,
      version: 0,
      explicit_null_mask: 0
    };

    await this.withUniqueConflict(() =>
      executor.insertInto(UsageTableName).values(insertRow).executeTakeFirst()
    );

    return this.parseRow({
      _id: id,
      teamId: parsed.teamId,
      tmbId: parsed.tmbId,
      source: parsed.source,
      appName: parsed.appName,
      totalPoints: parsed.totalPoints,
      time: docTime,
      appId: parsed.appId,
      skillId: parsed.skillId,
      datasetId: parsed.datasetId
    });
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateUsageWriteInput[] } & DbWriteOptions): Promise<string[]> {
    let ids: string[] = [];
    // 由 insertChunked 首行绑定唯一执行器后再惰性校验构行，确保外方言 tx 优先拒绝且仅解析会话一次。
    await this.insertChunked({
      tx,
      rows: () => {
        if (items.length === 0) {
          return [];
        }
        const now = new Date();
        const builtRows: InsertObject<UsageDatabase, typeof UsageTableName>[] = items.map(
          (item) => {
            const parsed = CreateUsageWriteSchema.parse(item);
            const id = parsed._id ?? createEntityId();
            const docTime = parsed.time ?? now;

            return {
              _id: id,
              team_id: parsed.teamId,
              tmb_id: parsed.tmbId,
              source: parsed.source,
              app_name: sqlOceanBaseUtf8Bin(parsed.appName),
              total_points: parsed.totalPoints,
              time: docTime,
              created_at: docTime,
              app_id: parsed.appId ?? null,
              skill_id: parsed.skillId ?? null,
              dataset_id: parsed.datasetId ?? null,
              training_collection_id: parsed.trainingCollectionId ?? null,
              list_json: null,
              version: 0,
              explicit_null_mask: 0
            };
          }
        );
        ids = builtRows.map((row) => String(row._id));
        return builtRows;
      }
    });
    return ids;
  }

  async claimTrainingBill({
    teamId,
    usageId,
    datasetId,
    trainingCollectionId,
    tx
  }: ClaimTrainingUsageWriteInput & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = ClaimTrainingUsageWriteSchema.parse({
      teamId,
      usageId,
      datasetId,
      trainingCollectionId
    });

    const result = await executor
      .updateTable(UsageTableName)
      .set({
        training_collection_id: parsed.trainingCollectionId,
        time: sql<Date>`UTC_TIMESTAMP(3)`
      })
      .where('_id', '=', parsed.usageId)
      .where('team_id', '=', parsed.teamId)
      .where('source', '=', UsageSourceEnum.training)
      .where('total_points', '=', 0)
      .where(notExpiredUsagePredicate())
      // 对齐 Mongo `{ trainingCollectionId: { $exists: false } }`：拒绝显式 null。
      .where('training_collection_id', 'is', null)
      .where(sqlBitmaskHasNone('explicit_null_mask', USAGE_NULL_MASK_BITS.trainingCollectionId))
      // 对齐 Mongo `{ $or: [{ datasetId }, { datasetId: { $exists: false } }] }`：拒绝显式 null。
      .where((eb) =>
        eb.or([
          eb('dataset_id', '=', parsed.datasetId),
          eb.and([
            eb('dataset_id', 'is', null),
            sqlBitmaskHasNone('explicit_null_mask', USAGE_NULL_MASK_BITS.datasetId)
          ])
        ])
      )
      .executeTakeFirst();

    return Number(result?.numUpdatedRows ?? 0n) > 0;
  }

  async incrementPoints({
    teamId,
    usageId,
    totalPointsDelta,
    bumpVersion,
    touchTime,
    tx
  }: IncrementUsagePointsWriteInput & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    // 对齐 Mongo 单条 incrementPoints 基线：不消费 occurredAt；仅 bulkIncrementPoints 应用 occurredAt。
    const parsed = IncrementUsagePointsWriteSchema.parse({
      teamId,
      usageId,
      totalPointsDelta,
      bumpVersion,
      touchTime
    });

    return (await this.executeSingleIncrementPoints(executor, parsed)) > 0;
  }

  async bulkIncrementPoints({
    items,
    tx
  }: { items: readonly BulkIncrementUsagePointsWriteInput[] } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    if (items.length === 0) {
      return 0;
    }

    const parsedItems = items.map((item) => BulkIncrementUsagePointsWriteSchema.parse(item));

    let matchedCount = 0;
    for (const parsed of parsedItems) {
      matchedCount += await this.executeSingleIncrementPoints(executor, parsed);
    }
    return matchedCount;
  }

  async listOwnersByIds({
    usageIds,
    tx,
    useReadReplica
  }: { usageIds: readonly string[] } & DbReadOptions): Promise<UsageScopeKeyDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueUsageIds = toUniqueEntityIds(usageIds);
    if (uniqueUsageIds.length === 0) {
      return [];
    }

    const allRows: Array<{ _id: string; team_id: string }> = [];
    for (const chunk of this.chunkBatch(uniqueUsageIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(UsageTableName)
        .select(['_id', 'team_id'])
        .where('_id', 'in', chunk)
        .where(notExpiredUsagePredicate())
        .execute();
      allRows.push(...rows);
    }

    const parsedOwners = this.parseList(
      allRows.map((row) => ({ _id: row._id, teamId: row.team_id })),
      UsageOwnerReadSchema
    );
    return parsedOwners.map((row) => ({
      teamId: row.teamId,
      usageId: row._id
    }));
  }

  async findTeamPage({
    teamId,
    scope,
    dateStart,
    dateEnd,
    sources,
    projectName,
    offset,
    limit,
    tx,
    useReadReplica
  }: UsageTeamQueryFilter & {
    offset?: number;
    limit?: number;
  } & DbReadOptions): Promise<{ total: number; list: UsageDomainDTO[] }> {
    const executor = this.readDb({ tx, useReadReplica });
    const filter = this.buildTeamFilter({
      teamId,
      scope,
      dateStart,
      dateEnd,
      sources,
      projectName
    });
    if (filter === null) {
      return { total: 0, list: [] };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_USAGE_PAGE_LIMIT,
      maxLimit: MAX_USAGE_PAGE_LIMIT
    });

    const filterChunks = splitTeamFilterByTmbBudget(filter, 2);
    const fetchMergedPageRows = async (): Promise<UsageDomainSelectedRow[]> => {
      if (filterChunks.length === 1) {
        return this.applyTeamWhere(executor.selectFrom(UsageTableName), filterChunks[0]!)
          .select(USAGE_DOMAIN_SELECT_COLUMNS)
          .orderBy('_id', 'desc')
          .limit(safeLimit)
          .offset(safeOffset)
          .execute();
      }

      // 分片彼此不相交（tmbIds 已去重）；按 _id DESC 做有界 k 路游标归并，保持全局分页顺序且控制单语句参数量与内存。
      const batchSize = safeOffset === 0 ? safeLimit : Math.min(Math.max(safeLimit, 50), 500);
      const states = filterChunks.map((chunkFilter) => ({
        filter: chunkFilter,
        cursor: undefined as string | undefined,
        buffer: [] as UsageDomainSelectedRow[],
        index: 0,
        exhausted: false
      }));
      const refill = async (state: (typeof states)[number]): Promise<void> => {
        if (state.exhausted || state.index < state.buffer.length) {
          return;
        }
        const batch = await this.applyTeamWhere(
          executor.selectFrom(UsageTableName),
          state.filter,
          state.cursor
        )
          .select(USAGE_DOMAIN_SELECT_COLUMNS)
          .orderBy('_id', 'desc')
          .limit(batchSize)
          .execute();
        state.buffer = batch;
        state.index = 0;
        if (batch.length < batchSize) {
          state.exhausted = true;
        } else {
          state.cursor = batch[batch.length - 1]!._id;
        }
      };

      for (const state of states) {
        await refill(state);
      }

      let skipped = 0;
      const pageRows: UsageDomainSelectedRow[] = [];
      while (pageRows.length < safeLimit) {
        let bestState: (typeof states)[number] | undefined;
        let bestRow: UsageDomainSelectedRow | undefined;
        for (const state of states) {
          const candidate = state.buffer[state.index];
          if (candidate === undefined) {
            continue;
          }
          if (bestRow === undefined || compareOceanBaseUtf8(candidate._id, bestRow._id) > 0) {
            bestState = state;
            bestRow = candidate;
          }
        }
        if (bestState === undefined || bestRow === undefined) {
          break;
        }
        bestState.index += 1;
        if (skipped < safeOffset) {
          skipped += 1;
        } else {
          pageRows.push(bestRow);
        }
        if (bestState.index >= bestState.buffer.length && !bestState.exhausted) {
          await refill(bestState);
        }
      }
      return pageRows;
    };

    const [totalCount, rows] = await this.runReadPair({
      tx,
      runFirst: async () => {
        if (filterChunks.length === 1) {
          const countRow = await this.applyTeamWhere(
            executor.selectFrom(UsageTableName),
            filterChunks[0]!
          )
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .executeTakeFirstOrThrow();
          return Number(countRow.count);
        }
        let sum = 0;
        for (const chunkFilter of filterChunks) {
          const countRow = await this.applyTeamWhere(
            executor.selectFrom(UsageTableName),
            chunkFilter
          )
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .executeTakeFirstOrThrow();
          sum += Number(countRow.count);
        }
        return sum;
      },
      runSecond: fetchMergedPageRows
    });

    return {
      total: totalCount,
      list: this.parseList(rows.map((row) => this.mapDomainRow(row)))
    };
  }

  async findTeamExportPage({
    teamId,
    scope,
    dateStart,
    dateEnd,
    sources,
    projectName,
    cursor,
    limit,
    tx,
    useReadReplica
  }: UsageTeamQueryFilter & {
    cursor?: string;
    limit?: number;
  } & DbReadOptions): Promise<{ items: UsageExportRowDTO[]; nextCursor?: string }> {
    const executor = this.readDb({ tx, useReadReplica });
    const validCursor = cursor !== undefined ? EntityIdStringSchema.parse(cursor) : undefined;
    const filter = this.buildTeamFilter({
      teamId,
      scope,
      dateStart,
      dateEnd,
      sources,
      projectName
    });
    if (filter === null) {
      return { items: [] };
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_USAGE_EXPORT_BATCH_LIMIT,
      maxLimit: MAX_USAGE_EXPORT_BATCH_LIMIT
    });

    const filterChunks = splitTeamFilterByTmbBudget(filter, 1);
    const fetchChunk = (chunkFilter: ResolvedTeamSqlFilter) =>
      this.applyTeamWhere(executor.selectFrom(UsageTableName), chunkFilter, validCursor)
        .select(['_id', 'tmb_id', 'source', 'app_name', 'time', 'total_points'])
        .orderBy('_id', 'desc')
        .limit(safeLimit + 1)
        .execute();

    let rawRows: Awaited<ReturnType<typeof fetchChunk>>;
    if (filterChunks.length === 1) {
      rawRows = await fetchChunk(filterChunks[0]!);
    } else {
      const merged: Awaited<ReturnType<typeof fetchChunk>> = [];
      for (const chunkFilter of filterChunks) {
        merged.push(...(await fetchChunk(chunkFilter)));
      }
      merged.sort((a, b) => compareOceanBaseUtf8(b._id, a._id));
      rawRows = merged.slice(0, safeLimit + 1);
    }

    const hasMore = rawRows.length > safeLimit;
    const pageRows = hasMore ? rawRows.slice(0, safeLimit) : rawRows;
    const lastRow = hasMore ? pageRows[pageRows.length - 1] : undefined;

    const items = this.parseList(
      pageRows.map((row) => ({
        _id: row._id,
        tmbId: row.tmb_id,
        source: row.source,
        appName: row.app_name,
        time: row.time,
        totalPoints: row.total_points === null ? null : Number(row.total_points)
      })),
      UsageExportRowReadSchema
    );

    return {
      items,
      ...(lastRow !== undefined ? { nextCursor: lastRow._id } : {})
    };
  }

  async aggregateTeamDashboardPoints({
    teamId,
    scope,
    dateStart,
    dateEnd,
    sources,
    projectName,
    timezone,
    granularity,
    tx,
    useReadReplica
  }: UsageTeamQueryFilter & {
    timezone?: string;
    granularity?: UsageDashboardGranularity;
  } & DbReadOptions): Promise<UsagePointsBucketDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const parsedArgs = AggregateTeamDashboardArgsSchema.parse({ timezone, granularity });
    const filter = this.buildTeamFilter({
      teamId,
      scope,
      dateStart,
      dateEnd,
      sources,
      projectName
    });
    if (filter === null) {
      return [];
    }

    const filterChunks = splitTeamFilterByTmbBudget(filter, 4);
    if (filterChunks.length === 1) {
      return this.aggregatePointsByBucket({
        executor,
        applyWhere: (query) => this.applyTeamWhere(query, filterChunks[0]!),
        timezone: parsedArgs.timezone,
        granularity: parsedArgs.granularity
      });
    }

    // tmbIds 已去重且分片互不相交，按桶累加总积分即可精确还原全局趋势。
    const mergedBuckets = new Map<number, { date: Date; totalPoints: number }>();
    for (const chunkFilter of filterChunks) {
      const chunkBuckets = await this.aggregatePointsByBucket({
        executor,
        applyWhere: (query) => this.applyTeamWhere(query, chunkFilter),
        timezone: parsedArgs.timezone,
        granularity: parsedArgs.granularity
      });
      for (const bucket of chunkBuckets) {
        const key = bucket.date.getTime();
        const existing = mergedBuckets.get(key);
        if (existing !== undefined) {
          existing.totalPoints += bucket.totalPoints;
        } else {
          mergedBuckets.set(key, { date: bucket.date, totalPoints: bucket.totalPoints });
        }
      }
    }
    return this.parseList(
      Array.from(mergedBuckets.values()).sort((a, b) => a.date.getTime() - b.date.getTime()),
      UsagePointsBucketReadSchema
    );
  }

  async aggregateAdminCostPoints({
    startTime,
    sources,
    timezone,
    granularity,
    tx,
    useReadReplica
  }: {
    startTime: Date;
    sources?: readonly UsageSource[];
    timezone?: string;
    granularity?: UsageDashboardGranularity;
  } & DbReadOptions): Promise<UsagePointsBucketDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const parsedArgs = AggregateAdminCostArgsSchema.parse({
      startTime,
      sources,
      timezone,
      granularity
    });

    let uniqueSources: UsageSource[] | undefined;
    if (parsedArgs.sources !== undefined) {
      uniqueSources = Array.from(new Set(parsedArgs.sources));
      if (uniqueSources.length === 0) {
        return [];
      }
    }

    return this.aggregatePointsByBucket({
      executor,
      applyWhere: (query) => {
        let q = query.where('time', '>=', parsedArgs.startTime).where(notExpiredUsagePredicate());
        if (uniqueSources !== undefined) {
          q =
            uniqueSources.length === 1
              ? q.where('source', '=', uniqueSources[0]!)
              : q.where('source', 'in', uniqueSources);
        }
        return q;
      },
      timezone: parsedArgs.timezone,
      granularity: parsedArgs.granularity
    });
  }
}
