import type { FilterQuery } from 'mongoose';
import type z from 'zod';
import type { OpsPerfDomain } from '@fastgpt/global/common/opsPerf/constants';
import {
  OpsPerfDomainWriteSchema,
  OpsPerfGranularityWriteSchema
} from '@fastgpt/global/common/opsPerf/type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbTransactionConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  MergeOpsPerfBucketItemWriteSchema,
  OpsPerfBucketDomainReadSchema,
  type FindOpsPerfBucketsSinceParams,
  type MergeOpsPerfBucketItemWriteInput,
  type OpsPerfBucketDomainDTO,
  type OpsPerfBucketRepository
} from '../repo.type';
import { opsPerfBucketMongoCollection, type OpsPerfBucketMongoDoc } from './schema';

const OPS_PERF_BUCKET_PROJECTION = {
  _id: 1,
  schemaVersion: 1,
  domain: 1,
  granularity: 1,
  bucketTime: 1,
  expireAt: 1,
  dimKey: 1,
  dims: 1,
  total: 1,
  stages: 1,
  metrics: 1
} as const;

const BUCKET_UNIQUE_KEY_FIELDS = ['domain', 'granularity', 'bucketTime', 'dimKey'] as const;
const MAX_BUCKET_MERGE_ATTEMPTS = 3;
const SAFE_OBJ_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// 用 $expr 内的 $type 严格限定标量 BSON Date，避免缺失、null、字符串或数组脏值被误删或误改。
const EXPIRED_OPS_PERF_BUCKET_TTL_EXPR = {
  $and: [{ $eq: [{ $type: '$expireAt' }, 'date'] }, { $lte: ['$expireAt', '$$NOW'] }]
} as const;

// 读路径排除已过期的标量 BSON Date；非 Date 脏值保留至读出口 parseList Warn & Skip。
const NOT_EXPIRED_OPS_PERF_BUCKET_TTL_EXPR = {
  $not: EXPIRED_OPS_PERF_BUCKET_TTL_EXPR
} as const;

// 写路径仅向未过期的标量 BSON Date 活跃桶执行原子 $inc / $max，避免篡改损坏的 expireAt 文档。
const ACTIVE_OPS_PERF_BUCKET_TTL_EXPR = {
  $and: [{ $eq: [{ $type: '$expireAt' }, 'date'] }, { $gt: ['$expireAt', '$$NOW'] }]
} as const;

type ParsedMergeBucketItem = z.output<typeof MergeOpsPerfBucketItemWriteSchema>;

type TotalStatsAccumulator = {
  count: number;
  errorCount: number;
  sumMs: number;
  maxMs: number;
  hist: Record<string, number>;
};

type StageStatsAccumulator = {
  count: number;
  errorCount: number;
  sumMs: number;
  maxMs: number;
  hist?: Record<string, number>;
};

type AggregatedMongoBucketEntry = {
  sortKey: string;
  firstItem: ParsedMergeBucketItem;
  total: TotalStatsAccumulator;
  stages: Record<string, StageStatsAccumulator>;
  metrics: Record<string, number>;
};

const addPositiveHistEntries = (
  target: Record<string, number>,
  source: Record<string, number>
): boolean => {
  let added = false;
  for (const [histKey, count] of Object.entries(source)) {
    if (!SAFE_OBJ_KEYS.has(histKey) && count > 0) {
      target[histKey] = (target[histKey] ?? 0) + count;
      added = true;
    }
  }
  return added;
};

const aggregateMongoBucketItems = (
  items: readonly ParsedMergeBucketItem[]
): AggregatedMongoBucketEntry[] => {
  const byKey = new Map<string, AggregatedMongoBucketEntry>();

  for (const item of items) {
    const sortKey = `${item.domain}\0${item.granularity}\0${item.bucketTime.getTime()}\0${item.dimKey}`;
    let entry = byKey.get(sortKey);
    if (entry === undefined) {
      entry = {
        sortKey,
        firstItem: item,
        total: { count: 0, errorCount: 0, sumMs: 0, maxMs: 0, hist: {} },
        stages: {},
        metrics: {}
      };
      byKey.set(sortKey, entry);
    }

    entry.total.count += item.total.count;
    entry.total.errorCount += item.total.errorCount;
    entry.total.sumMs += item.total.sumMs;
    entry.total.maxMs = Math.max(entry.total.maxMs, item.total.maxMs);
    addPositiveHistEntries(entry.total.hist, item.total.hist);

    for (const [stageKey, st] of Object.entries(item.stages)) {
      if (st === undefined || SAFE_OBJ_KEYS.has(stageKey)) continue;
      let accStage = entry.stages[stageKey];
      if (accStage === undefined) {
        accStage = { count: 0, errorCount: 0, sumMs: 0, maxMs: 0 };
        entry.stages[stageKey] = accStage;
      }
      accStage.count += st.count;
      accStage.errorCount += st.errorCount;
      accStage.sumMs += st.sumMs;
      accStage.maxMs = Math.max(accStage.maxMs, st.maxMs);
      const nextHist = accStage.hist ?? {};
      if (addPositiveHistEntries(nextHist, st.hist)) {
        accStage.hist = nextHist;
      }
    }

    for (const [metricKey, delta] of Object.entries(item.metrics)) {
      if (!SAFE_OBJ_KEYS.has(metricKey) && delta !== undefined && delta !== 0) {
        entry.metrics[metricKey] = (entry.metrics[metricKey] ?? 0) + delta;
      }
    }
  }

  return Array.from(byKey.values()).sort((a, b) =>
    a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0
  );
};

const buildBucketKeyFilter = (item: ParsedMergeBucketItem): FilterQuery<OpsPerfBucketMongoDoc> => ({
  domain: item.domain,
  granularity: item.granularity,
  bucketTime: item.bucketTime,
  dimKey: item.dimKey
});

const buildBucketActiveUpdate = (entry: AggregatedMongoBucketEntry): Record<string, unknown> => {
  const inc: Record<string, number> = {
    'total.count': entry.total.count,
    'total.errorCount': entry.total.errorCount,
    'total.sumMs': entry.total.sumMs
  };
  const max: Record<string, number> = {
    'total.maxMs': entry.total.maxMs
  };

  for (const [histKey, count] of Object.entries(entry.total.hist)) {
    if (count > 0) inc[`total.hist.${histKey}`] = count;
  }

  for (const [stageKey, st] of Object.entries(entry.stages)) {
    inc[`stages.${stageKey}.count`] = st.count;
    inc[`stages.${stageKey}.errorCount`] = st.errorCount;
    inc[`stages.${stageKey}.sumMs`] = st.sumMs;
    max[`stages.${stageKey}.maxMs`] = st.maxMs;
    if (st.hist !== undefined) {
      for (const [histKey, count] of Object.entries(st.hist)) {
        if (count > 0) inc[`stages.${stageKey}.hist.${histKey}`] = count;
      }
    }
  }

  for (const [metricKey, delta] of Object.entries(entry.metrics)) {
    if (delta !== 0) inc[`metrics.${metricKey}`] = delta;
  }

  return {
    $inc: inc,
    $max: max
  };
};

/** OpsPerfBucket 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口，路由至 `log` 数据源）。 */
export class MongoOpsPerfBucketRepository
  extends MongoRepositoryBase<OpsPerfBucketMongoDoc, typeof OpsPerfBucketDomainReadSchema>
  implements OpsPerfBucketRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: opsPerfBucketMongoCollection,
      readSchema: OpsPerfBucketDomainReadSchema,
      runtime
    });
  }

  async mergeBucketIncrements({
    items,
    tx
  }: {
    items: readonly MergeOpsPerfBucketItemWriteInput[];
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return;
    }

    const parsedItems = items.map((item) => MergeOpsPerfBucketItemWriteSchema.parse(item));
    const entries = aggregateMongoBucketItems(parsedItems);

    const deleteExpiredByKey = (keyFilter: FilterQuery<OpsPerfBucketMongoDoc>) =>
      this.model.deleteOne({ ...keyFilter, $expr: EXPIRED_OPS_PERF_BUCKET_TTL_EXPR }, txOpts);

    const updateActiveByKey = (
      keyFilter: FilterQuery<OpsPerfBucketMongoDoc>,
      entry: AggregatedMongoBucketEntry
    ) =>
      this.model.updateOne(
        { ...keyFilter, $expr: ACTIVE_OPS_PERF_BUCKET_TTL_EXPR },
        buildBucketActiveUpdate(entry),
        { ...txOpts, upsert: false }
      );

    // 使用原生 collection.insertOne 避免 Mongoose 默认 minimize 剔除 stages/metrics/hist 空对象，与历史 upsert 及 OceanBase 保持一致。
    const insertNewBucket = (entry: AggregatedMongoBucketEntry) =>
      this.withUniqueConflict(() =>
        this.model.collection.insertOne(
          {
            _id: this.oid(createEntityId()),
            schemaVersion: entry.firstItem.schemaVersion,
            domain: entry.firstItem.domain,
            granularity: entry.firstItem.granularity,
            bucketTime: entry.firstItem.bucketTime,
            expireAt: entry.firstItem.expireAt,
            dimKey: entry.firstItem.dimKey,
            dims: entry.firstItem.dims,
            total: entry.total,
            stages: entry.stages,
            metrics: entry.metrics
          },
          { ...txOpts, ignoreUndefined: true }
        )
      );

    // 活跃事务内触发 E11000 会被服务端立即中止，因此先按精确键+过期条件删除过期桶再条件更新或重建；
    // 若事务随后回滚，被删除的过期桶会由事务原子恢复。
    if (this.isInActiveTransaction(txOpts)) {
      for (const entry of entries) {
        const keyFilter = buildBucketKeyFilter(entry.firstItem);
        await deleteExpiredByKey(keyFilter);
        const updateResult = await updateActiveByKey(keyFilter, entry);
        if ((updateResult.matchedCount ?? 0) === 0) {
          try {
            await insertNewBucket(entry);
          } catch (error) {
            if (
              this.isUniqueConflictOnFields({
                error,
                fields: BUCKET_UNIQUE_KEY_FIELDS,
                strict: true
              })
            ) {
              throw new DbTransactionConflictError(
                error,
                'Concurrent opsPerfBucket merge unique conflict inside transaction'
              );
            }
            throw error;
          }
        }
      }
      return;
    }

    // 非事务路径优先单次条件更新活跃桶；未命中时清理过期旧桶并尝试重建，并发冲突后重试即可并入新桶。
    for (const entry of entries) {
      const keyFilter = buildBucketKeyFilter(entry.firstItem);
      for (let attempt = 0; attempt < MAX_BUCKET_MERGE_ATTEMPTS; attempt += 1) {
        const updateResult = await updateActiveByKey(keyFilter, entry);
        if ((updateResult.matchedCount ?? 0) > 0) {
          break;
        }

        await deleteExpiredByKey(keyFilter);

        try {
          await insertNewBucket(entry);
          break;
        } catch (error) {
          if (
            attempt + 1 < MAX_BUCKET_MERGE_ATTEMPTS &&
            this.isUniqueConflictOnFields({
              error,
              fields: BUCKET_UNIQUE_KEY_FIELDS,
              strict: true
            })
          ) {
            continue;
          }
          throw error;
        }
      }
    }
  }

  async findByDomainSince<D extends OpsPerfDomain = OpsPerfDomain>({
    domain,
    granularity = '1h',
    startTime,
    searchMode,
    indexScale,
    tx,
    useReadReplica
  }: FindOpsPerfBucketsSinceParams<D>): Promise<Extract<OpsPerfBucketDomainDTO, { domain: D }>[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validDomain = OpsPerfDomainWriteSchema.parse(domain);
    const validGranularity = OpsPerfGranularityWriteSchema.parse(granularity);
    const validStartTime = PersistedDateSchema.parse(startTime);

    const filter: FilterQuery<OpsPerfBucketMongoDoc> = {
      domain: validDomain,
      granularity: validGranularity,
      bucketTime: { $gte: validStartTime },
      $expr: NOT_EXPIRED_OPS_PERF_BUCKET_TTL_EXPR
    };
    if (searchMode !== undefined) {
      filter['dims.searchMode'] = searchMode;
    }
    if (indexScale !== undefined) {
      filter['dims.indexScale'] = indexScale;
    }

    const docs = await this.model
      .find(filter, OPS_PERF_BUCKET_PROJECTION, {
        ...readOpts,
        sort: { bucketTime: -1 }
      })
      .lean();

    return this.parseList(docs).filter(
      (row): row is Extract<OpsPerfBucketDomainDTO, { domain: D }> => row.domain === domain
    );
  }
}
