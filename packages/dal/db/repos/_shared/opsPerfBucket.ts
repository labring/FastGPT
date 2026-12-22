import type z from 'zod';
import { mergeHistograms } from '@fastgpt/global/common/opsPerf/histogram';
import type { MergeOpsPerfBucketItemWriteSchema } from '../opsPerfBucket/repo.type';

const SAFE_OBJ_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type ParsedMergeBucketItem = z.output<typeof MergeOpsPerfBucketItemWriteSchema>;

export type TotalStatsAccumulator = {
  count: number;
  errorCount: number;
  sumMs: number;
  maxMs: number;
  hist: Record<string, number>;
};

export type StageStatsAccumulator = {
  count: number;
  errorCount: number;
  sumMs: number;
  maxMs: number;
  hist?: Record<string, number>;
};

export type AggregatedOpsPerfBucketEntry = {
  sortKey: string;
  firstItem: ParsedMergeBucketItem;
  total: TotalStatsAccumulator;
  stages: Record<string, StageStatsAccumulator>;
  metrics: Record<string, number>;
};

const pickSafePositiveHist = (
  source: Record<string, number>
): Record<string, number> | undefined => {
  let safeHist: Record<string, number> | undefined;
  for (const [histKey, count] of Object.entries(source)) {
    if (!SAFE_OBJ_KEYS.has(histKey) && Number.isFinite(count) && count > 0) {
      safeHist ??= {};
      safeHist[histKey] = count;
    }
  }
  return safeHist;
};

/**
 * 按唯一键 `(domain, granularity, bucketTime, dimKey)` 预聚合同批次桶增量，
 * 过滤原型污染键与非正直方图计数，并按 `sortKey` 确定性升序输出供 MongoDB / OceanBase 共用。
 */
export const aggregateOpsPerfBucketItems = (
  items: readonly ParsedMergeBucketItem[]
): AggregatedOpsPerfBucketEntry[] => {
  const byKey = new Map<string, AggregatedOpsPerfBucketEntry>();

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
    const safeTotalHist = pickSafePositiveHist(item.total.hist);
    if (safeTotalHist !== undefined) {
      mergeHistograms(entry.total.hist, safeTotalHist);
    }

    for (const [stageKey, st] of Object.entries(item.stages)) {
      if (st === undefined || SAFE_OBJ_KEYS.has(stageKey)) {
        continue;
      }
      let accStage = entry.stages[stageKey];
      if (accStage === undefined) {
        accStage = { count: 0, errorCount: 0, sumMs: 0, maxMs: 0 };
        entry.stages[stageKey] = accStage;
      }
      accStage.count += st.count;
      accStage.errorCount += st.errorCount;
      accStage.sumMs += st.sumMs;
      accStage.maxMs = Math.max(accStage.maxMs, st.maxMs);
      const safeStageHist = pickSafePositiveHist(st.hist);
      if (safeStageHist !== undefined) {
        accStage.hist = mergeHistograms(accStage.hist ?? {}, safeStageHist);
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
