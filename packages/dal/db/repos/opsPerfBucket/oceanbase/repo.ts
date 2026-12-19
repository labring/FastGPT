import { sql, type Kysely, type SqlBool } from 'kysely';
import type z from 'zod';
import type { OpsPerfDomain } from '@fastgpt/global/common/opsPerf/constants';
import {
  OpsPerfDomainWriteSchema,
  OpsPerfGranularityWriteSchema
} from '@fastgpt/global/common/opsPerf/type';
import { mergeHistograms } from '@fastgpt/global/common/opsPerf/histogram';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { isDbUniqueConflictError } from '../../../errors';
import { OceanBaseRepositoryBase, parseOceanBaseJsonColumn } from '../../../oceanbase/base';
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
import {
  OpsPerfBucketTableName,
  OpsPerfBucketUniqueKeyName,
  type OpsPerfBucketsDatabase
} from './table';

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

const MAX_BUCKET_MERGE_ATTEMPTS = 3;
const SAFE_OBJ_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const readFiniteNum = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;

const collectSafeHist = (
  rawHist: unknown,
  { positiveOnly = false }: { positiveOnly?: boolean } = {}
): Record<string, number> | undefined => {
  if (!isPlainRecord(rawHist)) {
    return undefined;
  }
  const copied: Record<string, number> = {};
  for (const [key, val] of Object.entries(rawHist)) {
    if (
      !SAFE_OBJ_KEYS.has(key) &&
      typeof val === 'number' &&
      Number.isFinite(val) &&
      (!positiveOnly || val > 0)
    ) {
      copied[key] = val;
    }
  }
  return copied;
};

const mergeHistIncrements = (
  existingRawHist: unknown,
  deltaHist: Record<string, number> | undefined,
  alwaysInclude: boolean
): Record<string, number> | undefined => {
  const existingHist = collectSafeHist(existingRawHist);
  const safeDelta =
    deltaHist !== undefined ? collectSafeHist(deltaHist, { positiveOnly: true }) : undefined;
  const hasPositiveDelta = safeDelta !== undefined && Object.keys(safeDelta).length > 0;
  if (!alwaysInclude && existingHist === undefined && !hasPositiveDelta) {
    return undefined;
  }
  const merged: Record<string, number> = existingHist ? { ...existingHist } : {};
  return mergeHistograms(merged, safeDelta);
};

const mergeTotalStats = (
  existingRaw: unknown,
  delta: TotalStatsAccumulator
): TotalStatsAccumulator => {
  const existing = isPlainRecord(existingRaw) ? existingRaw : {};
  return {
    count: readFiniteNum(existing.count) + delta.count,
    errorCount: readFiniteNum(existing.errorCount) + delta.errorCount,
    sumMs: readFiniteNum(existing.sumMs) + delta.sumMs,
    maxMs: Math.max(readFiniteNum(existing.maxMs), delta.maxMs),
    hist: mergeHistIncrements(existing.hist, delta.hist, true)!
  };
};

const mergeStageStats = (
  existingRaw: unknown,
  delta: StageStatsAccumulator
): StageStatsAccumulator => {
  const existing = isPlainRecord(existingRaw) ? existingRaw : {};
  const mergedHist = mergeHistIncrements(existing.hist, delta.hist, false);
  return {
    count: readFiniteNum(existing.count) + delta.count,
    errorCount: readFiniteNum(existing.errorCount) + delta.errorCount,
    sumMs: readFiniteNum(existing.sumMs) + delta.sumMs,
    maxMs: Math.max(readFiniteNum(existing.maxMs), delta.maxMs),
    ...(mergedHist !== undefined ? { hist: mergedHist } : {})
  };
};

const mergeStages = (
  existingRaw: unknown,
  deltaStages: Partial<Record<string, StageStatsAccumulator>>
): Record<string, StageStatsAccumulator> => {
  const existing = isPlainRecord(existingRaw) ? existingRaw : {};
  const result: Record<string, StageStatsAccumulator> = {};

  for (const [key, stageVal] of Object.entries(existing)) {
    if (!SAFE_OBJ_KEYS.has(key) && isPlainRecord(stageVal)) {
      const existingHist = collectSafeHist(stageVal.hist);
      result[key] = {
        count: readFiniteNum(stageVal.count),
        errorCount: readFiniteNum(stageVal.errorCount),
        sumMs: readFiniteNum(stageVal.sumMs),
        maxMs: readFiniteNum(stageVal.maxMs),
        ...(existingHist !== undefined ? { hist: existingHist } : {})
      };
    }
  }

  for (const [stageKey, deltaStage] of Object.entries(deltaStages)) {
    if (deltaStage === undefined || SAFE_OBJ_KEYS.has(stageKey)) {
      continue;
    }
    result[stageKey] = mergeStageStats(result[stageKey] ?? existing[stageKey], deltaStage);
  }

  return result;
};

const mergeMetrics = (
  existingRaw: unknown,
  deltaMetrics: ParsedMergeBucketItem['metrics']
): Record<string, number> => {
  const existing = isPlainRecord(existingRaw) ? existingRaw : {};
  const result: Record<string, number> = {};

  for (const [key, val] of Object.entries(existing)) {
    if (!SAFE_OBJ_KEYS.has(key) && typeof val === 'number' && Number.isFinite(val)) {
      result[key] = val;
    }
  }
  for (const [key, delta] of Object.entries(deltaMetrics)) {
    if (!SAFE_OBJ_KEYS.has(key) && delta !== undefined && delta !== 0) {
      result[key] = (result[key] ?? 0) + delta;
    }
  }

  return result;
};

type AggregatedBucketEntry = {
  sortKey: string;
  firstItem: ParsedMergeBucketItem;
  total: TotalStatsAccumulator;
  stages: Record<string, StageStatsAccumulator>;
  metrics: Record<string, number>;
};

const aggregateBucketItems = (items: readonly ParsedMergeBucketItem[]): AggregatedBucketEntry[] => {
  const byKey = new Map<string, AggregatedBucketEntry>();

  for (const item of items) {
    const sortKey = `${item.domain}\0${item.granularity}\0${item.bucketTime.getTime()}\0${item.dimKey}`;
    const existing = byKey.get(sortKey);
    if (existing === undefined) {
      byKey.set(sortKey, {
        sortKey,
        firstItem: item,
        total: mergeTotalStats(undefined, item.total),
        stages: mergeStages(undefined, item.stages),
        metrics: mergeMetrics(undefined, item.metrics)
      });
    } else {
      existing.total = mergeTotalStats(existing.total, item.total);
      existing.stages = mergeStages(existing.stages, item.stages);
      existing.metrics = mergeMetrics(existing.metrics, item.metrics);
    }
  }

  return Array.from(byKey.values()).sort((a, b) =>
    a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0
  );
};

const extractNullableStringProp = (dims: object, key: string): string | null => {
  const value = Reflect.get(dims, key);
  return typeof value === 'string' && value.length > 0 ? value : null;
};

/** OpsPerfBucket 仓储的 OceanBase 策略实现（路由至 `log` 数据源）。 */
export class OceanBaseOpsPerfBucketRepository
  extends OceanBaseRepositoryBase<
    OpsPerfBucketsDatabase,
    typeof OpsPerfBucketTableName,
    typeof OpsPerfBucketDomainReadSchema
  >
  implements OpsPerfBucketRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: OpsPerfBucketTableName,
      readSchema: OpsPerfBucketDomainReadSchema,
      datasource: 'log',
      runtime
    });
  }

  private async lockAndMergeExistingBucket(
    executor: Kysely<OpsPerfBucketsDatabase>,
    entry: AggregatedBucketEntry
  ): Promise<boolean> {
    const { firstItem } = entry;
    const lockedRows = await executor
      .selectFrom(OpsPerfBucketTableName)
      .select(['_id', 'total', 'stages', 'metrics'])
      .where('domain', '=', firstItem.domain)
      .where('granularity', '=', firstItem.granularity)
      .where('bucket_time', '=', firstItem.bucketTime)
      .where('dim_key', '=', firstItem.dimKey)
      .where(sql<SqlBool>`\`expire_at\` > UTC_TIMESTAMP(3)`)
      .forUpdate()
      .execute();

    const existing = lockedRows[0];
    if (existing === undefined) {
      return false;
    }

    const nextTotal = mergeTotalStats(parseOceanBaseJsonColumn(existing.total), entry.total);
    const nextStages = mergeStages(parseOceanBaseJsonColumn(existing.stages), entry.stages);
    const nextMetrics = mergeMetrics(parseOceanBaseJsonColumn(existing.metrics), entry.metrics);

    await executor
      .updateTable(OpsPerfBucketTableName)
      .set({
        total: JSON.stringify(nextTotal),
        stages: JSON.stringify(nextStages),
        metrics: JSON.stringify(nextMetrics)
      })
      .where('_id', '=', existing._id)
      .execute();

    return true;
  }

  private async deleteExpiredBucketByKey(
    executor: Kysely<OpsPerfBucketsDatabase>,
    firstItem: ParsedMergeBucketItem
  ): Promise<void> {
    await executor
      .deleteFrom(OpsPerfBucketTableName)
      .where('domain', '=', firstItem.domain)
      .where('granularity', '=', firstItem.granularity)
      .where('bucket_time', '=', firstItem.bucketTime)
      .where('dim_key', '=', firstItem.dimKey)
      .where(sql<SqlBool>`\`expire_at\` <= UTC_TIMESTAMP(3)`)
      .execute();
  }

  async mergeBucketIncrements({
    items,
    tx
  }: {
    items: readonly MergeOpsPerfBucketItemWriteInput[];
    tx?: DbSession;
  }): Promise<void> {
    const initialDb = this.db(tx);
    if (items.length === 0) {
      return;
    }

    const parsedItems = items.map((item) => MergeOpsPerfBucketItemWriteSchema.parse(item));
    const entries = aggregateBucketItems(parsedItems);

    // 按唯一键字典序加锁并在行锁内合并 JSON，杜绝交叉锁死锁并在首次创建并发竞争时回退更新。
    await this.runWithTx({
      tx,
      executor: initialDb,
      fn: async (executor) => {
        for (const entry of entries) {
          const { firstItem } = entry;
          for (let attempt = 0; attempt < MAX_BUCKET_MERGE_ATTEMPTS; attempt += 1) {
            if (await this.lockAndMergeExistingBucket(executor, entry)) {
              break;
            }

            // 若同业务键仍存在已过期但尚未物理清理的旧桶，先在同事务内按精确键+过期条件删除，再插入新桶。
            // 并发碰撞行若在唯一冲突与重试锁读之间瞬间过期，会在下一轮重新走到此处清理并重建。
            await this.deleteExpiredBucketByKey(executor, firstItem);

            try {
              await this.withUniqueConflict(() =>
                executor
                  .insertInto(OpsPerfBucketTableName)
                  .values({
                    _id: createEntityId(),
                    schema_version: firstItem.schemaVersion,
                    domain: firstItem.domain,
                    granularity: firstItem.granularity,
                    bucket_time: firstItem.bucketTime,
                    expire_at: firstItem.expireAt,
                    dim_key: firstItem.dimKey,
                    dim_search_mode: extractNullableStringProp(firstItem.dims, 'searchMode'),
                    dim_index_scale: extractNullableStringProp(firstItem.dims, 'indexScale'),
                    dims: JSON.stringify(firstItem.dims),
                    total: JSON.stringify(entry.total),
                    stages: JSON.stringify(entry.stages),
                    metrics: JSON.stringify(entry.metrics)
                  })
                  .execute()
              );
              break;
            } catch (error) {
              if (
                attempt + 1 < MAX_BUCKET_MERGE_ATTEMPTS &&
                isDbUniqueConflictError(error) &&
                this.isUniqueConflictOnKey({ error, keyNames: [OpsPerfBucketUniqueKeyName] })
              ) {
                continue;
              }
              throw error;
            }
          }
        }
      }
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
    const db = this.readDb({ tx, useReadReplica });
    const validDomain = OpsPerfDomainWriteSchema.parse(domain);
    const validGranularity = OpsPerfGranularityWriteSchema.parse(granularity);
    const validStartTime = PersistedDateSchema.parse(startTime);

    let query = db
      .selectFrom(OpsPerfBucketTableName)
      .select([
        '_id',
        'schema_version',
        'domain',
        'granularity',
        'bucket_time',
        'expire_at',
        'dim_key',
        'dims',
        'total',
        'stages',
        'metrics'
      ])
      .where('domain', '=', validDomain)
      .where('granularity', '=', validGranularity)
      .where('bucket_time', '>=', validStartTime)
      .where(sql<SqlBool>`\`expire_at\` > UTC_TIMESTAMP(3)`);

    if (searchMode !== undefined) {
      query = query.where('dim_search_mode', '=', searchMode);
    }
    if (indexScale !== undefined) {
      query = query.where('dim_index_scale', '=', indexScale);
    }

    const rows = await query.orderBy('bucket_time', 'desc').execute();

    const mapped = rows.map((row) => ({
      _id: row._id,
      schemaVersion: row.schema_version,
      domain: row.domain,
      granularity: row.granularity,
      bucketTime: row.bucket_time,
      expireAt: row.expire_at,
      dimKey: row.dim_key,
      dims: parseOceanBaseJsonColumn(row.dims),
      total: parseOceanBaseJsonColumn(row.total),
      stages: parseOceanBaseJsonColumn(row.stages),
      metrics: parseOceanBaseJsonColumn(row.metrics)
    }));

    return this.parseList(mapped).filter(
      (row): row is Extract<OpsPerfBucketDomainDTO, { domain: D }> => row.domain === domain
    );
  }
}
