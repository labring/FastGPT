import { sql, type SqlBool } from 'kysely';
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
import { SandboxErrorCategoryValues } from '@fastgpt/global/core/ai/sandbox/constants';
import {
  SandboxErrorCategoryReadSchema,
  SandboxErrorCategoryWriteSchema,
  SandboxEventOperationWriteSchema
} from '@fastgpt/global/core/ai/sandbox/type';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { parseOceanBaseJsonColumn } from '../../../oceanbase/helpers';
import {
  clampQueryLimit,
  clampQueryOffset,
  dedupeNonEmptyStrings,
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
  type SandboxOpsEventDetailWriteSchema
} from '../repo.type';
import { OpsEventTableName, type OpsEventsDatabase } from './table';

const OPS_EVENT_RETENTION_MS = OPS_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

const KNOWN_SPECIFIC_SANDBOX_ERROR_CATEGORIES = SandboxErrorCategoryValues.filter(
  (category) => category !== 'unknown'
);

const escapeSqlLikePattern = (keyword: string): string => keyword.replace(/[\\%_]/g, '\\$&');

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

const sortCategoryCounts = <D extends OpsEventDomain>(
  counts: ReadonlyMap<OpsEventDomainCategoryMap[D], number>
): OpsEventCategoryCountDTO<D>[] =>
  Array.from(counts.entries())
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));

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

  async create({
    data,
    tx
  }: { data: CreateOpsEventWriteInput } & DbWriteOptions): Promise<OpsEventDTO> {
    const db = this.db(tx);
    const parsed = CreateOpsEventWriteSchema.parse(data);
    const _id = createEntityId();
    const createdAt = parsed.createdAt ?? new Date();
    const expireAt = parsed.expireAt ?? new Date(createdAt.getTime() + OPS_EVENT_RETENTION_MS);
    const detail = normalizeWriteSandboxDetail(parsed.detail);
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
          resource_type: parsed.resourceType ?? null,
          resource_id: parsed.resourceId ?? null,
          source_type: parsed.sourceType ?? null,
          source_id: parsed.sourceId ?? null,
          team_id: parsed.teamId ?? null,
          user_id: parsed.userId ?? null,
          message: parsed.message,
          trace_id: parsed.traceId ?? null,
          detail: detailJson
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
      .where(sql<SqlBool>`\`expire_at\` > UTC_TIMESTAMP(3)`)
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

    const buildBase = (withCategoryFilter: boolean) => {
      let query = db
        .selectFrom(OpsEventTableName)
        .where('domain', '=', validDomain)
        .where('created_at', '>=', validSince)
        .where(sql<SqlBool>`\`expire_at\` > UTC_TIMESTAMP(3)`);

      if (validLevel !== undefined) {
        query = query.where('level', '=', validLevel);
      }
      if (validOperation !== undefined) {
        query = query.where('operation', '=', validOperation);
      }
      if (trimmedTeamId !== undefined && trimmedTeamId.length > 0) {
        query = query.where('team_id', '=', trimmedTeamId);
      }
      if (trimmedResourceId !== undefined && trimmedResourceId.length > 0) {
        query = query.where('resource_id', '=', trimmedResourceId);
      }

      if (
        (trimmedKeyword !== undefined && trimmedKeyword.length > 0) ||
        normalizedMatchedUserIds.length > 0
      ) {
        query = query.where((eb) => {
          const branches = [];
          if (trimmedKeyword !== undefined && trimmedKeyword.length > 0) {
            const likePattern = `%${escapeSqlLikePattern(trimmedKeyword)}%`;
            branches.push(
              sql<boolean>`LOWER(\`resource_id\`) LIKE LOWER(${likePattern}) ESCAPE '\\\\'`,
              sql<boolean>`LOWER(\`source_id\`) LIKE LOWER(${likePattern}) ESCAPE '\\\\'`,
              sql<boolean>`LOWER(\`message\`) LIKE LOWER(${likePattern}) ESCAPE '\\\\'`
            );
          }
          if (normalizedMatchedUserIds.length > 0) {
            for (const chunk of this.chunkBatch(normalizedMatchedUserIds)) {
              branches.push(eb('user_id', 'in', [...chunk]));
            }
          }
          return eb.or(branches);
        });
      }

      if (withCategoryFilter && categoryFilter !== undefined) {
        if (categoryFilter.kind === 'not_in') {
          query = query.where('category', 'not in', categoryFilter.values);
        } else {
          query = query.where('category', '=', categoryFilter.values[0]!);
        }
      }

      return query;
    };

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
            buildBase(true)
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
      .where('resource_id', '=', trimmedResourceId)
      .where(sql<SqlBool>`\`expire_at\` > UTC_TIMESTAMP(3)`)
      .orderBy('created_at', 'desc')
      .orderBy('_id', 'desc')
      .limit(safeLimit)
      .execute();

    return this.parseList(rows.map(toReadCandidate)).filter(
      (row): row is OpsEventByDomainDTO<D> => row.domain === domain
    );
  }
}
