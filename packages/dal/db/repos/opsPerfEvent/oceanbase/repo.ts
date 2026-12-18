import { sql, type InsertObject, type SqlBool } from 'kysely';
import type { OpsPerfDomain } from '@fastgpt/global/common/opsPerf/constants';
import { OpsPerfDomainWriteSchema } from '@fastgpt/global/common/opsPerf/type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { parseOceanBaseJsonColumn, runInOceanBaseWriteTx } from '../../../oceanbase/helpers';
import { clampQueryLimit, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateOpsPerfEventWriteSchema,
  DEFAULT_OPS_PERF_EVENT_PAGE_LIMIT,
  MAX_OPS_PERF_EVENT_PAGE_LIMIT,
  OpsPerfEventDomainReadSchema,
  type CreateOpsPerfEventWriteInput,
  type FindOpsPerfEventsPageParams,
  type OpsPerfEventDomainDTO,
  type OpsPerfEventRepository
} from '../repo.type';
import {
  OpsPerfEventResourceTableName,
  OpsPerfEventTableName,
  type OpsPerfEventsDatabase
} from './table';

const extractNullableStringProp = (dims: object, key: string): string | null => {
  const value = Reflect.get(dims, key);
  return typeof value === 'string' && value.length > 0 ? value : null;
};

/** OpsPerfEvent 仓储的 OceanBase 策略实现（主子双表，路由至 `log` 数据源）。 */
export class OceanBaseOpsPerfEventRepository
  extends OceanBaseRepositoryBase<
    OpsPerfEventsDatabase,
    typeof OpsPerfEventTableName,
    typeof OpsPerfEventDomainReadSchema
  >
  implements OpsPerfEventRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: OpsPerfEventTableName,
      readSchema: OpsPerfEventDomainReadSchema,
      datasource: 'log',
      runtime
    });
  }

  async insertManyUnordered({
    items,
    tx
  }: {
    items: readonly CreateOpsPerfEventWriteInput[];
    tx?: DbSession;
  }): Promise<void> {
    const initialDb = this.db(tx);
    if (items.length === 0) {
      return;
    }

    const parsedItems = items.map((item) => CreateOpsPerfEventWriteSchema.parse(item));
    const eventRows: InsertObject<OpsPerfEventsDatabase, typeof OpsPerfEventTableName>[] = [];
    const resourceRows: InsertObject<
      OpsPerfEventsDatabase,
      typeof OpsPerfEventResourceTableName
    >[] = [];

    for (const item of parsedItems) {
      const eventId = createEntityId();
      eventRows.push({
        _id: eventId,
        schema_version: item.schemaVersion,
        domain: item.domain,
        create_time: item.createTime,
        expire_at: item.expireAt,
        reason: item.reason,
        status: item.status,
        error_code: item.errorCode ?? null,
        team_id: item.teamId !== undefined ? this.normalizeId(item.teamId) : null,
        resource_ids: JSON.stringify(item.resourceIds),
        total_ms: item.totalMs,
        dim_search_mode: extractNullableStringProp(item.dims, 'searchMode'),
        dim_index_scale: extractNullableStringProp(item.dims, 'indexScale'),
        dims: JSON.stringify(item.dims),
        stages: JSON.stringify(item.stages),
        detail: JSON.stringify(item.detail)
      });

      const seenResources = new Set<string>();
      for (const resId of item.resourceIds) {
        if (!seenResources.has(resId)) {
          seenResources.add(resId);
          resourceRows.push({
            _id: createEntityId(),
            event_id: eventId,
            domain: item.domain,
            create_time: item.createTime,
            expire_at: item.expireAt,
            resource_id: resId
          });
        }
      }
    }

    // 主表与 resourceIds ER 子表同事务原子落库，避免半写产生孤儿索引行或漏检样本。
    await runInOceanBaseWriteTx({
      tx,
      initialDb,
      runtime: this.runtime,
      datasource: this.datasource,
      tableName: this.tableName,
      fn: async (executor) => {
        for (const chunk of this.chunkBatch(eventRows)) {
          await this.withUniqueConflict(() =>
            executor
              .insertInto(OpsPerfEventTableName)
              .values([...chunk])
              .execute()
          );
        }
        if (resourceRows.length > 0) {
          for (const chunk of this.chunkBatch(resourceRows)) {
            await this.withUniqueConflict(() =>
              executor
                .insertInto(OpsPerfEventResourceTableName)
                .values([...chunk])
                .execute()
            );
          }
        }
      }
    });
  }

  async findPage<D extends OpsPerfDomain = OpsPerfDomain>({
    domain,
    startTime,
    reason,
    searchMode,
    indexScale,
    resourceId,
    pageNum = 1,
    pageSize = DEFAULT_OPS_PERF_EVENT_PAGE_LIMIT,
    tx,
    useReadReplica
  }: FindOpsPerfEventsPageParams<D>): Promise<{
    total: number;
    list: Extract<OpsPerfEventDomainDTO, { domain: D }>[];
  }> {
    const db = this.readDb({ tx, useReadReplica });
    const validDomain = OpsPerfDomainWriteSchema.parse(domain);
    const validStartTime = PersistedDateSchema.parse(startTime);
    const safePageNum = Number.isFinite(pageNum) && pageNum >= 1 ? Math.trunc(pageNum) : 1;
    const safeLimit = clampQueryLimit(pageSize, {
      defaultLimit: DEFAULT_OPS_PERF_EVENT_PAGE_LIMIT,
      maxLimit: MAX_OPS_PERF_EVENT_PAGE_LIMIT
    });
    const offset = (safePageNum - 1) * safeLimit;
    const trimmedResourceId = resourceId?.trim();
    const hasResourceFilter = trimmedResourceId !== undefined && trimmedResourceId.length > 0;

    const buildBase = () => {
      let query = db
        .selectFrom(OpsPerfEventTableName)
        .where('domain', '=', validDomain)
        .where('create_time', '>=', validStartTime)
        .where(sql<SqlBool>`\`ops_perf_events\`.\`expire_at\` > UTC_TIMESTAMP(3)`);

      if (reason !== undefined) {
        query = query.where('reason', '=', reason);
      }
      if (searchMode !== undefined) {
        query = query.where('dim_search_mode', '=', searchMode);
      }
      if (indexScale !== undefined) {
        query = query.where('dim_index_scale', '=', indexScale);
      }
      if (hasResourceFilter) {
        query = query.where((eb) =>
          eb.exists(
            eb
              .selectFrom(OpsPerfEventResourceTableName)
              .select('ops_perf_event_resources._id')
              .whereRef('ops_perf_event_resources.event_id', '=', 'ops_perf_events._id')
              .where('ops_perf_event_resources.domain', '=', validDomain)
              .where('ops_perf_event_resources.resource_id', '=', trimmedResourceId)
              .where(sql<SqlBool>`\`ops_perf_event_resources\`.\`expire_at\` > UTC_TIMESTAMP(3)`)
          )
        );
      }
      return query;
    };

    const [totalRow, rows] = await this.runReadPair({
      tx,
      runFirst: () =>
        buildBase()
          .select(sql<string>`COUNT(*)`.as('total'))
          .executeTakeFirst(),
      runSecond: () =>
        buildBase()
          .select([
            '_id',
            'schema_version',
            'domain',
            'create_time',
            'expire_at',
            'reason',
            'status',
            'error_code',
            'team_id',
            'resource_ids',
            'total_ms',
            'dims',
            'stages',
            'detail'
          ])
          .orderBy('create_time', 'desc')
          .orderBy('_id', 'desc')
          .limit(safeLimit)
          .offset(offset)
          .execute()
    });

    const mapped = rows.map((row) => ({
      _id: row._id,
      schemaVersion: row.schema_version,
      domain: row.domain,
      createTime: row.create_time,
      expireAt: row.expire_at,
      reason: row.reason,
      status: row.status,
      ...(row.error_code !== null ? { errorCode: row.error_code } : {}),
      ...(row.team_id !== null ? { teamId: row.team_id } : {}),
      resourceIds: parseOceanBaseJsonColumn(row.resource_ids),
      totalMs: row.total_ms,
      dims: parseOceanBaseJsonColumn(row.dims),
      stages: parseOceanBaseJsonColumn(row.stages),
      detail: parseOceanBaseJsonColumn(row.detail)
    }));

    return {
      total: Number(totalRow?.total ?? 0),
      list: this.parseList(mapped).filter(
        (row): row is Extract<OpsPerfEventDomainDTO, { domain: D }> => row.domain === domain
      )
    };
  }
}
