import type { FilterQuery } from 'mongoose';
import type z from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import {
  OpsPerfDomainValues,
  OpsPerfGranularityValues,
  type OpsPerfDomain
} from '@fastgpt/global/common/opsPerf/constants';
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

type ParsedMergeBucketItem = z.output<typeof MergeOpsPerfBucketItemWriteSchema>;

const buildBucketUpsertOp = (
  entry: ParsedMergeBucketItem
): {
  filter: FilterQuery<OpsPerfBucketMongoDoc>;
  update: Record<string, unknown>;
} => {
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
    if (st === undefined) continue;
    inc[`stages.${stageKey}.count`] = st.count;
    inc[`stages.${stageKey}.errorCount`] = st.errorCount;
    inc[`stages.${stageKey}.sumMs`] = st.sumMs;
    max[`stages.${stageKey}.maxMs`] = st.maxMs;
    for (const [histKey, count] of Object.entries(st.hist)) {
      if (count > 0) inc[`stages.${stageKey}.hist.${histKey}`] = count;
    }
  }

  for (const [metricKey, delta] of Object.entries(entry.metrics)) {
    if (delta !== undefined && delta !== 0) inc[`metrics.${metricKey}`] = delta;
  }

  return {
    filter: {
      domain: entry.domain,
      granularity: entry.granularity,
      bucketTime: entry.bucketTime,
      dimKey: entry.dimKey
    },
    update: {
      $setOnInsert: {
        schemaVersion: entry.schemaVersion,
        domain: entry.domain,
        granularity: entry.granularity,
        bucketTime: entry.bucketTime,
        expireAt: entry.expireAt,
        dimKey: entry.dimKey,
        dims: entry.dims
      },
      $inc: inc,
      $max: max
    }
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
    // 整点首条文档并发 upsert 碰撞：仅对明确归属的冲突下标重试即可转入已有文档原子 $inc / $max。
    await this.bulkUpsertChunked({
      operations: parsedItems.map(buildBucketUpsertOp),
      uniqueKeyFields: BUCKET_UNIQUE_KEY_FIELDS,
      retryMode: 'collidingOnly',
      txOpts
    });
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
    const validDomain = strictEnum(OpsPerfDomainValues, {
      reason: 'DAL 性能聚合桶查询入参强校验业务域'
    }).parse(domain);
    const validGranularity = strictEnum(OpsPerfGranularityValues, {
      reason: 'DAL 性能聚合桶查询入参强校验时间粒度'
    }).parse(granularity);
    const validStartTime = PersistedDateSchema.parse(startTime);

    const filter: FilterQuery<OpsPerfBucketMongoDoc> = {
      domain: validDomain,
      granularity: validGranularity,
      bucketTime: { $gte: validStartTime }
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
