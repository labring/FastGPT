import type { AnyBulkWriteOperation, FilterQuery } from 'mongoose';
import type { OpsPerfDomain } from '@fastgpt/global/common/opsPerf/constants';
import {
  OpsPerfDomainWriteSchema,
  OpsPerfGranularityWriteSchema
} from '@fastgpt/global/common/opsPerf/type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import {
  collectMongoErrorChain,
  getMongoBulkWriteErrors,
  getMongoWriteErrorCode,
  hasNodeMongooseValidationError,
  hasNodeWriteConcernError,
  isNonNullObject
} from '../../../mongo/errors';
import {
  buildMongoActiveDateExpr,
  buildMongoExpiredDateExpr,
  buildMongoNotExpiredDateExpr,
  DEFAULT_MONGO_INSERT_CHUNK_SIZE
} from '../../../mongo/query';
import { PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  aggregateOpsPerfBucketItems,
  type AggregatedOpsPerfBucketEntry,
  type ParsedMergeBucketItem
} from '../../_shared/opsPerfBucket';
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

// 用 $expr 内的 $type 严格限定标量 BSON Date，避免缺失、null、字符串或数组脏值被误删或误改。
const EXPIRED_OPS_PERF_BUCKET_TTL_EXPR = buildMongoExpiredDateExpr();

// 读路径排除已过期的标量 BSON Date；非 Date 脏值保留至读出口 parseList Warn & Skip。
const NOT_EXPIRED_OPS_PERF_BUCKET_TTL_EXPR = buildMongoNotExpiredDateExpr();

// 写路径仅向未过期的标量 BSON Date 活跃桶执行原子 $inc / $max，避免篡改损坏的 expireAt 文档。
const ACTIVE_OPS_PERF_BUCKET_TTL_EXPR = buildMongoActiveDateExpr();

const buildBucketKeyFilter = (item: ParsedMergeBucketItem): FilterQuery<OpsPerfBucketMongoDoc> => ({
  domain: item.domain,
  granularity: item.granularity,
  bucketTime: item.bucketTime,
  dimKey: item.dimKey
});

const buildBucketActiveUpdate = (
  entry: AggregatedOpsPerfBucketEntry
): { $inc: Record<string, number>; $max: Record<string, number> } => {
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

const buildBucketActiveUpsertOp = ({
  entry,
  serverNow
}: {
  entry: AggregatedOpsPerfBucketEntry;
  serverNow: Date;
}): AnyBulkWriteOperation<Record<string, unknown>> => {
  const updateOps = buildBucketActiveUpdate(entry);
  const hasTotalHist = Object.keys(entry.total.hist).length > 0;
  const hasStages = Object.keys(entry.stages).length > 0;
  const hasMetrics = Object.keys(entry.metrics).length > 0;

  // 仅在子路径未出现在 $inc 中时通过 $setOnInsert 补空对象，避免触发 Mongo code 40 路径冲突，同时与 OceanBase 空对象形态保持一致。
  const update: Record<string, unknown> = {
    $setOnInsert: {
      schemaVersion: entry.firstItem.schemaVersion,
      domain: entry.firstItem.domain,
      granularity: entry.firstItem.granularity,
      bucketTime: entry.firstItem.bucketTime,
      expireAt: entry.firstItem.expireAt,
      dimKey: entry.firstItem.dimKey,
      dims: entry.firstItem.dims,
      ...(hasTotalHist ? {} : { 'total.hist': {} }),
      ...(hasStages ? {} : { stages: {} }),
      ...(hasMetrics ? {} : { metrics: {} })
    },
    $inc: updateOps.$inc,
    $max: updateOps.$max
  };

  return {
    updateOne: {
      // MongoDB upsert 谓词禁止使用 $expr（code 224），改用服务端时钟 serverNow 配非数组标量 date 过滤；
      // 未命中（过期/缺失/损坏）触发 E11000 后，重试阶段再以 $expr + $$NOW 精确清理过期桶，绝不误删或篡改损坏桶。
      filter: {
        ...buildBucketKeyFilter(entry.firstItem),
        $and: [
          { expireAt: { $type: 'date', $gt: serverNow } },
          { expireAt: { $not: { $type: 'array' } } }
        ]
      },
      update,
      upsert: true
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

  private mapBulkEntryError(entry: unknown, fallbackError: unknown): unknown {
    if (getMongoWriteErrorCode(entry) === 11000) {
      return new DbUniqueConflictError({
        table: this.tableName,
        cause: entry
      });
    }
    if (entry instanceof Error) {
      return entry;
    }
    if (isNonNullObject(entry)) {
      const nestedErr = 'err' in entry && isNonNullObject(entry.err) ? entry.err : undefined;
      const errmsg =
        'errmsg' in entry && typeof entry.errmsg === 'string'
          ? entry.errmsg
          : nestedErr !== undefined && 'errmsg' in nestedErr && typeof nestedErr.errmsg === 'string'
            ? nestedErr.errmsg
            : undefined;
      const code = getMongoWriteErrorCode(entry);
      if (errmsg !== undefined || code !== undefined) {
        return Object.assign(
          new Error(errmsg ?? `MongoDB bulkWrite entry failed with code ${String(code)}`, {
            cause: fallbackError
          }),
          code !== undefined ? { code } : {}
        );
      }
    }
    return fallbackError;
  }

  private partitionBulkWriteErrors({
    error,
    pendingLength
  }: {
    error: unknown;
    pendingLength: number;
  }):
    | { kind: 'rethrow' }
    | {
        kind: 'partitioned';
        retriableIndices: number[];
        firstFatalError: unknown;
      } {
    const chain = collectMongoErrorChain(error);
    if (chain.length === 0) {
      return { kind: 'rethrow' };
    }

    let sawWriteErrors = false;
    const retriableSet = new Set<number>();
    const fatalSet = new Set<number>();
    let firstFatalError: unknown;

    for (const node of chain) {
      // 写关注失败、Mongoose 预校验混入或缺少合法逐项索引时结果不明确，直接上抛避免重放已生效的 $inc。
      if (hasNodeWriteConcernError(node) || hasNodeMongooseValidationError(node)) {
        return { kind: 'rethrow' };
      }
      const writeErrors = getMongoBulkWriteErrors(node);
      if (writeErrors === undefined) {
        continue;
      }
      sawWriteErrors = true;
      for (const entry of writeErrors) {
        if (
          !isNonNullObject(entry) ||
          !('index' in entry) ||
          typeof entry.index !== 'number' ||
          !Number.isInteger(entry.index) ||
          entry.index < 0 ||
          entry.index >= pendingLength
        ) {
          return { kind: 'rethrow' };
        }
        const isTargetUniqueConflict =
          getMongoWriteErrorCode(entry) === 11000 &&
          this.isUniqueConflictOnFields({
            error: isDbUniqueConflictError(entry)
              ? entry
              : new DbUniqueConflictError({ table: this.tableName, cause: entry }),
            fields: BUCKET_UNIQUE_KEY_FIELDS,
            strict: true
          });
        if (isTargetUniqueConflict) {
          retriableSet.add(entry.index);
        } else {
          fatalSet.add(entry.index);
          firstFatalError ??= this.mapBulkEntryError(entry, error);
        }
      }
    }

    if (!sawWriteErrors) {
      return { kind: 'rethrow' };
    }

    return {
      kind: 'partitioned',
      retriableIndices: Array.from(retriableSet)
        .filter((idx) => !fatalSet.has(idx))
        .sort((a, b) => a - b),
      firstFatalError
    };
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
    const entries = aggregateOpsPerfBucketItems(parsedItems);

    // 活跃事务内触发 E11000 会被服务端立即中止，因此先按精确键+过期条件删除过期桶再条件更新或重建；
    // 若事务随后回滚，被删除的过期桶会由事务原子恢复。
    if (this.isInActiveTransaction(txOpts)) {
      const deleteExpiredByKey = (keyFilter: FilterQuery<OpsPerfBucketMongoDoc>) =>
        this.model.deleteOne({ ...keyFilter, $expr: EXPIRED_OPS_PERF_BUCKET_TTL_EXPR }, txOpts);

      const updateActiveByKey = (
        keyFilter: FilterQuery<OpsPerfBucketMongoDoc>,
        entry: AggregatedOpsPerfBucketEntry
      ) =>
        this.model.updateOne(
          { ...keyFilter, $expr: ACTIVE_OPS_PERF_BUCKET_TTL_EXPR },
          buildBucketActiveUpdate(entry),
          { ...txOpts, upsert: false }
        );

      // 使用原生 collection.insertOne 避免 Mongoose 默认 minimize 剔除 stages/metrics/hist 空对象，与历史 upsert 及 OceanBase 保持一致。
      const insertNewBucket = (entry: AggregatedOpsPerfBucketEntry) =>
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

    // 非事务路径先获取 MongoDB 服务端时钟，再按 500 条分片执行无序 bulkWrite upsert：
    // - 已成功的键不在 writeErrors 中，绝不重放；
    // - 仅对命中业务唯一键的冲突子集执行一次无序过期清理（$expr + $$NOW）并刷新服务端时钟后重试，保留活跃并发桶与损坏非标量 Date 桶不动；
    // - 单键失败隔离到 firstBatchError，保证同批其余键与后续分片仍正常落库。
    let serverNow = await this.getServerTime();
    let firstBatchError: unknown;
    for (const chunk of this.chunkBatch(entries, DEFAULT_MONGO_INSERT_CHUNK_SIZE)) {
      let pending = [...chunk];
      for (let attempt = 0; attempt < MAX_BUCKET_MERGE_ATTEMPTS; attempt += 1) {
        try {
          await this.model.bulkWrite<Record<string, unknown>>(
            pending.map((entry) => buildBucketActiveUpsertOp({ entry, serverNow })),
            { ...txOpts, ordered: false }
          );
          break;
        } catch (error) {
          const partitioned = this.partitionBulkWriteErrors({
            error,
            pendingLength: pending.length
          });
          if (partitioned.kind === 'rethrow') {
            throw error;
          }

          if (partitioned.firstFatalError !== undefined) {
            firstBatchError ??= partitioned.firstFatalError;
          }
          if (partitioned.retriableIndices.length === 0) {
            break;
          }
          if (attempt + 1 >= MAX_BUCKET_MERGE_ATTEMPTS) {
            firstBatchError ??= new DbUniqueConflictError({
              table: this.tableName,
              cause: error
            });
            break;
          }

          pending = partitioned.retriableIndices.map((idx) => pending[idx]!);
          const deleteOps: AnyBulkWriteOperation<Record<string, unknown>>[] = pending.map(
            (entry) => ({
              deleteOne: {
                filter: {
                  ...buildBucketKeyFilter(entry.firstItem),
                  $expr: EXPIRED_OPS_PERF_BUCKET_TTL_EXPR
                }
              }
            })
          );
          await this.model.bulkWrite<Record<string, unknown>>(deleteOps, {
            ...txOpts,
            ordered: false
          });
          serverNow = await this.getServerTime();
        }
      }
    }

    if (firstBatchError !== undefined) {
      throw firstBatchError;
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
