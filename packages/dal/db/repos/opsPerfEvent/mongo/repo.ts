import type { FilterQuery } from 'mongoose';
import type { OpsPerfDomain } from '@fastgpt/global/common/opsPerf/constants';
import { OpsPerfDomainWriteSchema } from '@fastgpt/global/common/opsPerf/type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildMongoNotExpiredDateExpr } from '../../../mongo/query';
import { clampQueryLimit, isQueryOffsetOutOfRange, PersistedDateSchema } from '../../../parse';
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
import { opsPerfEventMongoCollection, type OpsPerfEventMongoDoc } from './schema';

const OPS_PERF_EVENT_PROJECTION = {
  _id: 1,
  schemaVersion: 1,
  domain: 1,
  createTime: 1,
  expireAt: 1,
  reason: 1,
  status: 1,
  errorCode: 1,
  teamId: 1,
  resourceIds: 1,
  totalMs: 1,
  dims: 1,
  stages: 1,
  detail: 1
} as const;

// 按 MongoDB 服务端时钟排除已过期的标量 BSON Date；缺失或非 Date 脏值保留至读出口 parseList Warn & Skip。
const NOT_EXPIRED_OPS_PERF_EVENT_TTL_EXPR = buildMongoNotExpiredDateExpr();

/** OpsPerfEvent 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口，路由至 `log` 数据源）。 */
export class MongoOpsPerfEventRepository
  extends MongoRepositoryBase<OpsPerfEventMongoDoc, typeof OpsPerfEventDomainReadSchema>
  implements OpsPerfEventRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: opsPerfEventMongoCollection,
      readSchema: OpsPerfEventDomainReadSchema,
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
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return;
    }

    const parsedItems = items.map((item) => CreateOpsPerfEventWriteSchema.parse(item));
    const docs = parsedItems.map((item) => ({
      _id: this.oid(createEntityId()),
      schemaVersion: item.schemaVersion,
      domain: item.domain,
      createTime: item.createTime,
      expireAt: item.expireAt,
      reason: item.reason,
      status: item.status,
      ...(item.errorCode !== undefined ? { errorCode: item.errorCode } : {}),
      ...(item.teamId !== undefined ? { teamId: this.oid(item.teamId) } : {}),
      resourceIds: item.resourceIds,
      totalMs: item.totalMs,
      dims: item.dims,
      stages: item.stages,
      detail: item.detail
    }));

    const inActiveTx = this.isInActiveTransaction(txOpts);
    for (const chunk of this.chunkBatch(docs)) {
      await this.withUniqueConflict(() =>
        inActiveTx
          ? this.model.insertMany(chunk, {
              ...txOpts,
              ordered: true
            })
          : this.model.insertMany(chunk, {
              ...txOpts,
              ordered: false,
              throwOnValidationError: true
            })
      );
    }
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validDomain = OpsPerfDomainWriteSchema.parse(domain);
    const validStartTime = PersistedDateSchema.parse(startTime);
    const safePageNum = Number.isFinite(pageNum) && pageNum >= 1 ? Math.trunc(pageNum) : 1;
    const safeLimit = clampQueryLimit(pageSize, {
      defaultLimit: DEFAULT_OPS_PERF_EVENT_PAGE_LIMIT,
      maxLimit: MAX_OPS_PERF_EVENT_PAGE_LIMIT
    });
    const offset = (safePageNum - 1) * safeLimit;

    const filter: FilterQuery<OpsPerfEventMongoDoc> = {
      domain: validDomain,
      createTime: { $gte: validStartTime },
      $expr: NOT_EXPIRED_OPS_PERF_EVENT_TTL_EXPR
    };
    if (reason !== undefined) {
      filter.reason = reason;
    }
    if (searchMode !== undefined) {
      filter['dims.searchMode'] = searchMode;
    }
    if (indexScale !== undefined) {
      filter['dims.indexScale'] = indexScale;
    }
    const trimmedResourceId = resourceId?.trim();
    if (trimmedResourceId !== undefined && trimmedResourceId.length > 0) {
      filter.resourceIds = trimmedResourceId;
    }

    if (isQueryOffsetOutOfRange(offset, safeLimit)) {
      return {
        total: await this.model.countDocuments(filter, readOpts),
        list: []
      };
    }

    const { total, list } = await this.findOffsetPage({
      filter,
      projection: OPS_PERF_EVENT_PROJECTION,
      // 与 fg_ops_perf_evt_dom_ct_id / fg_ops_perf_evt_dom_rsn_ct_id / fg_ops_perf_evt_dom_res_ct_id
      // 复合索引顺序严格对齐，消除同毫秒翻页顺序漂移与阻塞内存 SORT。
      sort: { createTime: -1, _id: -1 },
      offset,
      limit: safeLimit,
      defaultLimit: DEFAULT_OPS_PERF_EVENT_PAGE_LIMIT,
      maxLimit: MAX_OPS_PERF_EVENT_PAGE_LIMIT,
      readOpts
    });

    return {
      total,
      list: list.filter(
        (row): row is Extract<OpsPerfEventDomainDTO, { domain: D }> => row.domain === domain
      )
    };
  }
}
