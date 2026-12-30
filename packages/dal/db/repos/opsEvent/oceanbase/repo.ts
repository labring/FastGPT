import { sql, type Kysely, type RawBuilder, type SqlBool } from 'kysely';
import type z from 'zod';
import {
  MAX_OPS_EVENT_KEYWORD_LENGTH,
  OPS_EVENT_RETENTION_DAYS
} from '@fastgpt/global/common/opsEvent/constants';
import {
  OpsEventDomainSchema,
  OpsEventLevelWriteSchema,
  type OpsEventDomain
} from '@fastgpt/global/common/opsEvent/type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { OpsQueueErrorCategoryValues } from '@fastgpt/global/common/opsQueue/constants';
import {
  OpsQueueErrorCategoryReadSchema,
  OpsQueueErrorCategoryWriteSchema,
  OpsQueueEventOperationWriteSchema
} from '@fastgpt/global/common/opsQueue/type';
import { SandboxErrorCategoryValues } from '@fastgpt/global/core/ai/sandbox/constants';
import {
  SandboxErrorCategoryReadSchema,
  SandboxErrorCategoryWriteSchema,
  SandboxEventOperationWriteSchema
} from '@fastgpt/global/core/ai/sandbox/type';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import {
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  mergeSortedPartitionWindow,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlBinaryEq,
  sqlBinaryIn,
  sqlCaseInsensitiveContains,
  sqlIndexedBinaryEq,
  sqlOceanBaseJsonLiteral,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import {
  clampQueryLimit,
  clampQueryOffset,
  dedupeNonEmptyStrings,
  isQueryOffsetOutOfRange,
  omitUndefinedFields,
  PersistedDateSchema
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateOpsEventWriteSchema,
  DEFAULT_OPS_EVENT_PAGE_SIZE,
  DEFAULT_OPS_EVENT_RECENT_LIMIT,
  MAX_OPS_EVENT_RECENT_LIMIT,
  OpsEventReadSchema,
  type CreateOpsEventWriteInput,
  type FindOpsEventsPageInput,
  type ListRecentOpsEventsByResourceInput,
  type OpsEventByDomainDTO,
  type OpsEventCategoryCountDTO,
  type OpsEventDomainCategoryMap,
  type OpsEventDomainOperationMap,
  type OpsEventDTO,
  type OpsEventRepository,
  type QueueOpsEventDetailWriteSchema,
  type SandboxOpsEventDetailWriteSchema
} from '../repo.type';
import { OpsEventTableName, type OpsEventsDatabase } from './table';

const OPS_EVENT_RETENTION_MS = OPS_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

const KNOWN_SPECIFIC_SANDBOX_ERROR_CATEGORIES = SandboxErrorCategoryValues.filter(
  (category) => category !== 'unknown'
);

const KNOWN_SPECIFIC_QUEUE_ERROR_CATEGORIES = OpsQueueErrorCategoryValues.filter(
  (category) => category !== 'unknown'
);

const opsEventNotExpiredSql = (): RawBuilder<SqlBool> =>
  sql<SqlBool>`\`expire_at\` > UTC_TIMESTAMP(3)`;

type SelectedOpsEventRow = {
  _id: string;
  schema_version: number;
  domain: string;
  created_at: Date;
  expire_at: Date;
  level: string;
  operation: string;
  category: string;
  resource_type: string | null;
  resource_id: string | null;
  source_type: string | null;
  source_id: string | null;
  team_id: string | null;
  user_id: string | null;
  message: string;
  trace_id: string | null;
  detail: unknown;
};

const toReadCandidate = (row: SelectedOpsEventRow) => ({
  _id: row._id,
  schemaVersion: row.schema_version,
  domain: row.domain,
  createdAt: row.created_at,
  expireAt: row.expire_at,
  level: row.level,
  operation: row.operation,
  category: row.category,
  ...(row.resource_type !== null ? { resourceType: row.resource_type } : {}),
  ...(row.resource_id !== null ? { resourceId: row.resource_id } : {}),
  ...(row.source_type !== null ? { sourceType: row.source_type } : {}),
  ...(row.source_id !== null ? { sourceId: row.source_id } : {}),
  ...(row.team_id !== null ? { teamId: row.team_id } : {}),
  ...(row.user_id !== null ? { userId: row.user_id } : {}),
  message: row.message,
  ...(row.trace_id !== null ? { traceId: row.trace_id } : {}),
  detail: parseOceanBaseJsonColumn(row.detail)
});

type OpsEventDomainQueryCodec<D extends OpsEventDomain> = {
  parseOperationFilter: (operation: OpsEventDomainOperationMap[D]) => string;
  parseCategoryFilter: (category: OpsEventDomainCategoryMap[D]) => {
    kind: 'eq' | 'not_in';
    values: string[];
  };
  parseCategoryGroupRow: (
    rawCategory: string,
    rawCount: number
  ) => {
    category: OpsEventDomainCategoryMap[D];
    count: number;
  };
};

const OPS_EVENT_DOMAIN_QUERY_CODECS: {
  [K in OpsEventDomain]: OpsEventDomainQueryCodec<K>;
} = {
  sandbox: {
    parseOperationFilter: (operation) => SandboxEventOperationWriteSchema.parse(operation),
    parseCategoryFilter: (category) => {
      const validCategory = SandboxErrorCategoryWriteSchema.parse(category);
      if (validCategory === 'unknown') {
        return { kind: 'not_in', values: [...KNOWN_SPECIFIC_SANDBOX_ERROR_CATEGORIES] };
      }
      return { kind: 'eq', values: [validCategory] };
    },
    parseCategoryGroupRow: (rawCategory, rawCount) => ({
      category: SandboxErrorCategoryReadSchema.parse(rawCategory),
      count: rawCount
    })
  },
  queue: {
    parseOperationFilter: (operation) => OpsQueueEventOperationWriteSchema.parse(operation),
    parseCategoryFilter: (category) => {
      const validCategory = OpsQueueErrorCategoryWriteSchema.parse(category);
      if (validCategory === 'unknown') {
        return { kind: 'not_in', values: [...KNOWN_SPECIFIC_QUEUE_ERROR_CATEGORIES] };
      }
      return { kind: 'eq', values: [validCategory] };
    },
    parseCategoryGroupRow: (rawCategory, rawCount) => ({
      category: OpsQueueErrorCategoryReadSchema.parse(rawCategory),
      count: rawCount
    })
  }
};

const normalizeWriteSandboxDetail = (
  detail: z.output<typeof SandboxOpsEventDetailWriteSchema>
): Record<string, unknown> => {
  const stages =
    detail.stages !== undefined && Object.keys(detail.stages).length > 0
      ? detail.stages
      : undefined;
  return omitUndefinedFields({
    phase: detail.phase,
    previousStatus: detail.previousStatus,
    upstreamStatus: detail.upstreamStatus,
    upstreamCode: detail.upstreamCode,
    instanceId: detail.instanceId,
    claimName: detail.claimName,
    durationMs: detail.durationMs,
    stages
  });
};

const normalizeWriteQueueDetail = (
  detail: z.output<typeof QueueOpsEventDetailWriteSchema>
): Record<string, unknown> =>
  omitUndefinedFields({
    jobId: detail.jobId,
    jobName: detail.jobName,
    attemptsMade: detail.attemptsMade,
    maxAttempts: detail.maxAttempts,
    removeOnFail: detail.removeOnFail,
    durationMs: detail.durationMs,
    errorCode: detail.errorCode,
    targetSummary: detail.targetSummary
  });

const sortCategoryCounts = <D extends OpsEventDomain>(
  counts: ReadonlyMap<OpsEventDomainCategoryMap[D], number>
): OpsEventCategoryCountDTO<D>[] =>
  Array.from(counts.entries())
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));

type OpsEventPartition = { kind: 'keyword' } | { kind: 'userIds'; chunk: readonly string[] };

/** 通用运维异常事件仓储的 OceanBase 策略实现（路由至 `log` 数据源）。 */
export class OceanBaseOpsEventRepository
  extends OceanBaseRepositoryBase<
    OpsEventsDatabase,
    typeof OpsEventTableName,
    typeof OpsEventReadSchema
  >
  implements OpsEventRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: OpsEventTableName,
      readSchema: OpsEventReadSchema,
      datasource: 'log',
      runtime
    });
  }

  private buildPageBaseQuery({
    db,
    validDomain,
    validSince,
    validLevel,
    validOperation,
    trimmedTeamId,
    trimmedResourceId,
    keywordMatchSql,
    singleChunk,
    categoryFilter,
    withCategoryFilter,
    partition,
    lastItem
  }: {
    db: Kysely<OpsEventsDatabase>;
    validDomain: OpsEventDomain;
    validSince: Date;
    validLevel?: string;
    validOperation?: string;
    trimmedTeamId?: string;
    trimmedResourceId?: string;
    keywordMatchSql?: RawBuilder<SqlBool>;
    singleChunk?: readonly string[];
    categoryFilter?: { kind: 'eq' | 'not_in'; values: string[] };
    withCategoryFilter: boolean;
    partition?: OpsEventPartition;
    lastItem?: { _id: string; created_at: Date };
  }) {
    let query = db
      .selectFrom(OpsEventTableName)
      .where('domain', '=', validDomain)
      .where('created_at', '>=', validSince)
      .where(opsEventNotExpiredSql());

    if (validLevel !== undefined) {
      query = query.where('level', '=', validLevel);
    }
    if (validOperation !== undefined) {
      query = query.where('operation', '=', validOperation);
    }
    if (trimmedTeamId !== undefined && trimmedTeamId.length > 0) {
      query = query.where(sqlBinaryEq('team_id', trimmedTeamId));
    }
    if (trimmedResourceId !== undefined && trimmedResourceId.length > 0) {
      query = query.where(sqlIndexedBinaryEq('resource_id', trimmedResourceId));
    }

    if (partition === undefined) {
      if (keywordMatchSql !== undefined && singleChunk !== undefined) {
        query = query.where((eb) => eb.or([keywordMatchSql, sqlBinaryIn('user_id', singleChunk)]));
      } else if (keywordMatchSql !== undefined) {
        query = query.where(keywordMatchSql);
      } else if (singleChunk !== undefined) {
        query = query.where(sqlBinaryIn('user_id', singleChunk));
      }
    } else if (partition.kind === 'keyword') {
      query = query.where(keywordMatchSql!);
    } else {
      if (keywordMatchSql !== undefined) {
        query = query.where(sql<SqlBool>`NOT (${keywordMatchSql})`);
      }
      query = query.where(sqlBinaryIn('user_id', partition.chunk));
    }

    if (withCategoryFilter && categoryFilter !== undefined) {
      if (categoryFilter.kind === 'not_in') {
        query = query.where('category', 'not in', categoryFilter.values);
      } else {
        query = query.where('category', '=', categoryFilter.values[0]!);
      }
    }

    if (lastItem !== undefined) {
      query = query.where((eb) =>
        eb.or([
          eb('created_at', '<', lastItem.created_at),
          eb.and([eb('created_at', '=', lastItem.created_at), eb('_id', '<', lastItem._id)])
        ])
      );
    }

    return query;
  }

  async create({
    data,
    tx
  }: { data: CreateOpsEventWriteInput } & DbWriteOptions): Promise<OpsEventDTO> {
    const db = this.db(tx);
    const parsed = CreateOpsEventWriteSchema.parse(data);
    const _id = createEntityId();
    const createdAt = parsed.createdAt ?? new Date();
    const expireAt = parsed.expireAt ?? new Date(createdAt.getTime() + OPS_EVENT_RETENTION_MS);
    const detail =
      parsed.domain === 'sandbox'
        ? normalizeWriteSandboxDetail(parsed.detail)
        : normalizeWriteQueueDetail(parsed.detail);
    const detailJson = JSON.stringify(detail);

    await this.withUniqueConflict(() =>
      db
        .insertInto(OpsEventTableName)
        .values({
          _id,
          schema_version: 1,
          domain: parsed.domain,
          created_at: createdAt,
          expire_at: expireAt,
          level: parsed.level,
          operation: parsed.operation,
          category: parsed.category,
          resource_type:
            parsed.resourceType !== undefined ? sqlOceanBaseUtf8Bin(parsed.resourceType) : null,
          resource_id:
            parsed.resourceId !== undefined ? sqlOceanBaseUtf8Bin(parsed.resourceId) : null,
          source_type:
            parsed.sourceType !== undefined ? sqlOceanBaseUtf8Bin(parsed.sourceType) : null,
          source_id: parsed.sourceId !== undefined ? sqlOceanBaseUtf8Bin(parsed.sourceId) : null,
          team_id: parsed.teamId !== undefined ? sqlOceanBaseUtf8Bin(parsed.teamId) : null,
          user_id: parsed.userId !== undefined ? sqlOceanBaseUtf8Bin(parsed.userId) : null,
          message: sqlOceanBaseUtf8Bin(parsed.message),
          trace_id: parsed.traceId !== undefined ? sqlOceanBaseUtf8Bin(parsed.traceId) : null,
          detail: sqlOceanBaseJsonLiteral(detailJson)
        })
        .execute()
    );

    return this.parseRow({
      _id,
      schemaVersion: 1,
      domain: parsed.domain,
      createdAt,
      expireAt,
      level: parsed.level,
      operation: parsed.operation,
      category: parsed.category,
      message: parsed.message,
      ...(parsed.resourceType !== undefined ? { resourceType: parsed.resourceType } : {}),
      ...(parsed.resourceId !== undefined ? { resourceId: parsed.resourceId } : {}),
      ...(parsed.sourceType !== undefined ? { sourceType: parsed.sourceType } : {}),
      ...(parsed.sourceId !== undefined ? { sourceId: parsed.sourceId } : {}),
      ...(parsed.teamId !== undefined ? { teamId: parsed.teamId } : {}),
      ...(parsed.userId !== undefined ? { userId: parsed.userId } : {}),
      ...(parsed.traceId !== undefined ? { traceId: parsed.traceId } : {}),
      detail: parseOceanBaseJsonColumn(detailJson)
    });
  }

  async countRecent({
    domain,
    since,
    tx,
    useReadReplica
  }: { domain: OpsEventDomain; since: Date } & DbReadOptions): Promise<number> {
    const db = this.readDb({ tx, useReadReplica: useReadReplica ?? true });
    const validDomain = OpsEventDomainSchema.parse(domain);
    const validSince = PersistedDateSchema.parse(since);

    const row = await db
      .selectFrom(OpsEventTableName)
      .select(sql<string>`COUNT(*)`.as('total'))
      .where('domain', '=', validDomain)
      .where('created_at', '>=', validSince)
      .where(opsEventNotExpiredSql())
      .executeTakeFirst();

    return Number(row?.total ?? 0);
  }

  async findPage<D extends OpsEventDomain = OpsEventDomain>({
    domain,
    since,
    level,
    operation,
    category,
    teamId,
    resourceId,
    keyword,
    matchedUserIds,
    offset,
    pageSize,
    tx,
    useReadReplica
  }: FindOpsEventsPageInput<D> & DbReadOptions): Promise<{
    total: number;
    list: OpsEventByDomainDTO<D>[];
    summaryByCategory: OpsEventCategoryCountDTO<D>[];
  }> {
    const db = this.readDb({ tx, useReadReplica: useReadReplica ?? true });
    const validDomain = OpsEventDomainSchema.parse(domain);
    const validSince = PersistedDateSchema.parse(since);
    const codec: OpsEventDomainQueryCodec<D> = OPS_EVENT_DOMAIN_QUERY_CODECS[domain];

    const validLevel = level !== undefined ? OpsEventLevelWriteSchema.parse(level) : undefined;
    const validOperation =
      operation !== undefined ? codec.parseOperationFilter(operation) : undefined;
    const trimmedTeamId = teamId?.trim();
    const trimmedResourceId = resourceId?.trim();
    const trimmedKeyword = keyword?.trim().slice(0, MAX_OPS_EVENT_KEYWORD_LENGTH);
    const normalizedMatchedUserIds = matchedUserIds ? dedupeNonEmptyStrings(matchedUserIds) : [];
    const categoryFilter = category !== undefined ? codec.parseCategoryFilter(category) : undefined;

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(pageSize, {
      defaultLimit: DEFAULT_OPS_EVENT_PAGE_SIZE,
      maxLimit: PaginationPageSizeLimit
    });

    const hasKeyword = trimmedKeyword !== undefined && trimmedKeyword.length > 0;
    // 显式 IS NOT NULL 守卫可空列，防止 SQL 三值逻辑下 NOT(keywordMatchSql) 对 NULL 列评估为 UNKNOWN 漏行。
    const keywordMatchSql = hasKeyword
      ? sql<SqlBool>`(
          (\`resource_id\` IS NOT NULL AND ${sqlCaseInsensitiveContains('resource_id', trimmedKeyword)})
          OR (\`source_id\` IS NOT NULL AND ${sqlCaseInsensitiveContains('source_id', trimmedKeyword)})
          OR ${sqlCaseInsensitiveContains('message', trimmedKeyword)}
        )`
      : undefined;
    const userIdChunks =
      normalizedMatchedUserIds.length > 0 ? this.chunkBatch(normalizedMatchedUserIds) : [];

    const buildBase = (
      withCategoryFilter: boolean,
      partition?: OpsEventPartition,
      lastItem?: { _id: string; created_at: Date }
    ) =>
      this.buildPageBaseQuery({
        db,
        validDomain,
        validSince,
        validLevel,
        validOperation,
        trimmedTeamId,
        trimmedResourceId,
        keywordMatchSql,
        singleChunk: userIdChunks[0],
        categoryFilter,
        withCategoryFilter,
        partition,
        lastItem
      });

    const rowColumns = [
      '_id',
      'schema_version',
      'domain',
      'created_at',
      'expire_at',
      'level',
      'operation',
      'category',
      'resource_type',
      'resource_id',
      'source_type',
      'source_id',
      'team_id',
      'user_id',
      'message',
      'trace_id',
      'detail'
    ] as const;

    if (userIdChunks.length <= 1) {
      const isOffsetOutOfRange = isQueryOffsetOutOfRange(safeOffset, safeLimit);
      const [[totalRow, rows], categoryRows] = await this.runReadPair({
        tx,
        runFirst: () =>
          this.runReadPair({
            tx,
            runFirst: () =>
              buildBase(true)
                .select(sql<string>`COUNT(*)`.as('total'))
                .executeTakeFirst(),
            runSecond: () =>
              isOffsetOutOfRange
                ? Promise.resolve([])
                : buildBase(true)
                    .select(rowColumns)
                    .orderBy('created_at', 'desc')
                    .orderBy('_id', 'desc')
                    .limit(safeLimit)
                    .offset(safeOffset)
                    .execute()
          }),
        runSecond: () =>
          buildBase(false)
            .select(['category', sql<string>`COUNT(*)`.as('count')])
            .groupBy('category')
            .execute()
      });

      const categoryCountMap = new Map<OpsEventDomainCategoryMap[D], number>();
      for (const rawRow of categoryRows) {
        const parsedCategory = codec.parseCategoryGroupRow(rawRow.category, Number(rawRow.count));
        categoryCountMap.set(
          parsedCategory.category,
          (categoryCountMap.get(parsedCategory.category) ?? 0) + parsedCategory.count
        );
      }

      return {
        total: Number(totalRow?.total ?? 0),
        list: this.parseList(rows.map(toReadCandidate)).filter(
          (row): row is OpsEventByDomainDTO<D> => row.domain === domain
        ),
        summaryByCategory: sortCategoryCounts<D>(categoryCountMap)
      };
    }

    const partitions: OpsEventPartition[] = [
      ...(keywordMatchSql !== undefined ? [{ kind: 'keyword' as const }] : []),
      ...userIdChunks.map((chunk) => ({ kind: 'userIds' as const, chunk }))
    ];

    let total = 0;
    for (const partition of partitions) {
      const totalRow = await buildBase(true, partition)
        .select(sql<string>`COUNT(*)`.as('total'))
        .executeTakeFirst();
      total += Number(totalRow?.total ?? 0);
    }

    const categoryCountMap = new Map<OpsEventDomainCategoryMap[D], number>();
    for (const partition of partitions) {
      const categoryRows = await buildBase(false, partition)
        .select(['category', sql<string>`COUNT(*)`.as('count')])
        .groupBy('category')
        .execute();
      for (const rawRow of categoryRows) {
        const parsedCategory = codec.parseCategoryGroupRow(rawRow.category, Number(rawRow.count));
        categoryCountMap.set(
          parsedCategory.category,
          (categoryCountMap.get(parsedCategory.category) ?? 0) + parsedCategory.count
        );
      }
    }

    if (total === 0 || safeOffset >= total) {
      return {
        total,
        list: [],
        summaryByCategory: sortCategoryCounts<D>(categoryCountMap)
      };
    }

    const keyRows = await mergeSortedPartitionWindow<
      OpsEventPartition,
      { _id: string; created_at: Date }
    >({
      partitions,
      offset: safeOffset,
      limit: safeLimit,
      batchSize: Math.min(
        DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
        Math.max(safeOffset + safeLimit, 50)
      ),
      compare: (a, b) =>
        b.created_at.getTime() - a.created_at.getTime() || compareOceanBaseUtf8(b._id, a._id),
      fetchBatch: ({ partition, lastItem, limit: batchLimit }) =>
        buildBase(true, partition, lastItem)
          .select(['_id', 'created_at'])
          .orderBy('created_at', 'desc')
          .orderBy('_id', 'desc')
          .limit(batchLimit)
          .execute()
    });

    const winningIds = keyRows.map((row) => row._id);
    const byId = new Map<string, SelectedOpsEventRow>();
    for (const idChunk of this.chunkBatch(winningIds)) {
      const rows = await db
        .selectFrom(OpsEventTableName)
        .select(rowColumns)
        .where('_id', 'in', [...idChunk])
        .where(opsEventNotExpiredSql())
        .execute();
      for (const row of rows) {
        byId.set(row._id, row);
      }
    }
    const orderedRows: SelectedOpsEventRow[] = [];
    for (const id of winningIds) {
      const row = byId.get(id);
      if (row !== undefined) {
        orderedRows.push(row);
      }
    }

    return {
      total,
      list: this.parseList(orderedRows.map(toReadCandidate)).filter(
        (row): row is OpsEventByDomainDTO<D> => row.domain === domain
      ),
      summaryByCategory: sortCategoryCounts<D>(categoryCountMap)
    };
  }

  async listRecentByResource<D extends OpsEventDomain = OpsEventDomain>({
    domain,
    resourceId,
    limit,
    tx,
    useReadReplica
  }: ListRecentOpsEventsByResourceInput<D> & DbReadOptions): Promise<OpsEventByDomainDTO<D>[]> {
    const db = this.readDb({ tx, useReadReplica: useReadReplica ?? true });
    const validDomain = OpsEventDomainSchema.parse(domain);
    const trimmedResourceId = resourceId.trim();
    if (trimmedResourceId.length === 0) {
      return [];
    }
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_OPS_EVENT_RECENT_LIMIT,
      maxLimit: MAX_OPS_EVENT_RECENT_LIMIT
    });

    const rows = await db
      .selectFrom(OpsEventTableName)
      .select([
        '_id',
        'schema_version',
        'domain',
        'created_at',
        'expire_at',
        'level',
        'operation',
        'category',
        'resource_type',
        'resource_id',
        'source_type',
        'source_id',
        'team_id',
        'user_id',
        'message',
        'trace_id',
        'detail'
      ])
      .where('domain', '=', validDomain)
      .where(sqlIndexedBinaryEq('resource_id', trimmedResourceId))
      .where(opsEventNotExpiredSql())
      .orderBy('created_at', 'desc')
      .orderBy('_id', 'desc')
      .limit(safeLimit)
      .execute();

    return this.parseList(rows.map(toReadCandidate)).filter(
      (row): row is OpsEventByDomainDTO<D> => row.domain === domain
    );
  }
}
