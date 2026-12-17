import { describe, expect, it } from 'vitest';
import {
  OPS_PERF_HISTOGRAM_BOUNDS_MS,
  OPS_PERF_HISTOGRAM_OVERFLOW_BUCKET,
  resolveDatasetIndexScale
} from '@fastgpt/global/common/opsPerf/constants';
import {
  addHistogramValue,
  computeIntervalUnionMs,
  estimatePercentile,
  getHistogramBucketIndex,
  mergeHistograms,
  mergeIntervals,
  type OpsPerfHistogram
} from '@fastgpt/global/common/opsPerf/histogram';
import {
  OpsPerfBucketSchema,
  OpsPerfErrorCodeWriteSchema,
  OpsPerfEventSchema
} from '@fastgpt/global/common/opsPerf/type';
import { GetDataChartsQuerySchema } from '@fastgpt/global/openapi/admin/dashboard/api';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import {
  DatasetSearchPerfEventItemSchema,
  GetDatasetSearchPerfEventsQuerySchema,
  GetDatasetSearchPerfQuerySchema,
  GetDatasetSearchPerfResponseSchema
} from '@fastgpt/global/openapi/admin/ops/performance';

describe('opsPerf histogram and scale utilities', () => {
  it('maps duration values to expected logarithmic bucket indexes', () => {
    expect(getHistogramBucketIndex(-5)).toBe(0);
    expect(getHistogramBucketIndex(0)).toBe(0);
    expect(getHistogramBucketIndex(10)).toBe(0);
    expect(getHistogramBucketIndex(11)).toBe(1);
    expect(getHistogramBucketIndex(25)).toBe(1);
    expect(getHistogramBucketIndex(60000)).toBe(OPS_PERF_HISTOGRAM_BOUNDS_MS.length - 1);
    expect(getHistogramBucketIndex(60001)).toBe(OPS_PERF_HISTOGRAM_OVERFLOW_BUCKET);
    expect(getHistogramBucketIndex(Number.NaN)).toBe(0);
  });

  it('merges histograms and estimates P50 / P95 / P99 monotonically', () => {
    const histA: OpsPerfHistogram = {};
    const histB: OpsPerfHistogram = {};

    // 80 samples around 150-200ms, 15 samples around 650-1000ms, 5 samples around 2000-3000ms
    addHistogramValue({ hist: histA, durationMs: 180, count: 50 });
    addHistogramValue({ hist: histB, durationMs: 180, count: 30 });
    addHistogramValue({ hist: histA, durationMs: 850, count: 15 });
    addHistogramValue({ hist: histB, durationMs: 2500, count: 5 });

    const merged = mergeHistograms({}, histA);
    mergeHistograms(merged, histB);

    const p50 = estimatePercentile({ hist: merged, quantile: 0.5, maxMs: 2800 });
    const p95 = estimatePercentile({ hist: merged, quantile: 0.95, maxMs: 2800 });
    const p99 = estimatePercentile({ hist: merged, quantile: 0.99, maxMs: 2800 });

    expect(p50).toBeGreaterThanOrEqual(150);
    expect(p50).toBeLessThanOrEqual(200);
    expect(p95).toBeGreaterThanOrEqual(650);
    expect(p95).toBeLessThanOrEqual(1000);
    expect(p99).toBeGreaterThanOrEqual(2000);
    expect(p99).toBeLessThanOrEqual(3000);
    expect(p50).toBeLessThan(p95);
    expect(p95).toBeLessThan(p99);
  });

  it('handles empty histogram and overflow bucket safely', () => {
    expect(estimatePercentile({ hist: {}, quantile: 0.95 })).toBe(0);

    const overflowHist: OpsPerfHistogram = {};
    addHistogramValue({ hist: overflowHist, durationMs: 85000, count: 10 });
    const p50 = estimatePercentile({ hist: overflowHist, quantile: 0.5, maxMs: 90000 });
    expect(p50).toBe(75000);
  });

  it('resolves dataset index scale buckets across boundaries and invalid inputs', () => {
    expect(resolveDatasetIndexScale(undefined)).toBe('unknown');
    expect(resolveDatasetIndexScale(null)).toBe('unknown');
    expect(resolveDatasetIndexScale(-1)).toBe('unknown');
    expect(resolveDatasetIndexScale(0)).toBe('s_10k');
    expect(resolveDatasetIndexScale(9_999)).toBe('s_10k');
    expect(resolveDatasetIndexScale(10_000)).toBe('m_100k');
    expect(resolveDatasetIndexScale(99_999)).toBe('m_100k');
    expect(resolveDatasetIndexScale(100_000)).toBe('l_500k');
    expect(resolveDatasetIndexScale(499_999)).toBe('l_500k');
    expect(resolveDatasetIndexScale(500_000)).toBe('xl_2m');
    expect(resolveDatasetIndexScale(1_999_999)).toBe('xl_2m');
    expect(resolveDatasetIndexScale(2_000_000)).toBe('xxl_2m_plus');
  });

  it('validates discriminatedUnion bucket/event schemas and falls back unknown stored enums', () => {
    const now = new Date();
    const bucket = OpsPerfBucketSchema.parse({
      domain: 'dataset.search',
      granularity: '1h',
      bucketTime: now,
      expireAt: now,
      dimKey: 'searchMode=legacy',
      dims: {
        searchMode: 'legacyMode',
        indexScale: 'legacyScale',
        usingReRank: true,
        usingExtension: false,
        searchEngine: 'legacyEngine'
      },
      total: {
        count: 1,
        errorCount: 0,
        sumMs: 120,
        maxMs: 120,
        hist: { '4': 1 }
      },
      stages: {},
      metrics: {}
    });

    expect(bucket.domain).toBe('dataset.search');
    if (bucket.domain === 'dataset.search') {
      expect(bucket.dims.searchMode).toBe('unknown');
      expect(bucket.dims.indexScale).toBe('unknown');
      expect(bucket.dims.searchEngine).toBe('unknown');
    }

    const embeddingBucket = OpsPerfBucketSchema.parse({
      domain: 'dataset.embedding',
      granularity: '1h',
      bucketTime: now,
      expireAt: now,
      dimKey: 'model=text-embedding-3-small',
      dims: { model: 'text-embedding-3-small' },
      total: {
        count: 3,
        errorCount: 1,
        sumMs: 420,
        maxMs: 210,
        hist: { '4': 2, '5': 1 }
      },
      stages: {},
      metrics: { totalInputs: 6, totalTokens: 180 }
    });
    expect(embeddingBucket.domain).toBe('dataset.embedding');

    const legacyOverview = GetDatasetSearchPerfResponseSchema.parse({
      meta: {
        searchEngine: 'pg',
        fullTextEngine: 'mongo',
        bucketGranularity: 'hour'
      },
      summary: {
        totalCount: 0,
        avgMs: 0,
        p50Ms: 0,
        p95Ms: 0,
        p99Ms: 0,
        dbAvgMs: 0,
        errorCount: 0,
        errorRate: 0,
        rerankTriggerRate: 0,
        rerankAvgMs: 0,
        rerankP95Ms: 0,
        rerankFallbackRate: 0,
        queryExtTriggerRate: 0,
        queryExtAvgMs: 0,
        queryExtP95Ms: 0,
        queryExtFailRate: 0
      },
      trend: [],
      indexScaleStats: [],
      vectorSearchPerf: { count: 0, triggerRate: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 },
      fullTextSearchPerf: { count: 0, triggerRate: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 },
      stageStats: [],
      rerankByModel: [],
      queryExtensionByModel: []
    });
    expect(legacyOverview.embeddingByModel).toEqual([]);
    expect('fullTextEngine' in legacyOverview.meta).toBe(false);

    const evt = OpsPerfEventSchema.parse({
      domain: 'dataset.rerank',
      createTime: now,
      expireAt: now,
      reason: 'degraded',
      status: 'degraded',
      errorCode: 'RERANK_FALLBACK',
      resourceIds: [],
      totalMs: 420,
      dims: { model: 'bge-reranker-v2', hasSynonym: true },
      stages: {},
      detail: { candidateCount: 80, fallback: true }
    });
    expect(evt.domain).toBe('dataset.rerank');
    expect(evt.errorCode).toBe('RERANK_FALLBACK');
    expect('errorMessage' in evt).toBe(false);
    expect(OpsPerfErrorCodeWriteSchema.safeParse('RERANK_FALLBACK')).toEqual({
      success: true,
      data: 'RERANK_FALLBACK'
    });
    const invalidErrCode = OpsPerfErrorCodeWriteSchema.safeParse('RAW_UNTRUSTED_CODE');
    expect(invalidErrCode.success).toBe(false);
    if (!invalidErrCode.success) {
      expect(invalidErrCode.error.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'invalid_value', path: [] })])
      );
    }

    const unknownBucket = OpsPerfBucketSchema.parse({
      ...bucket,
      granularity: '1d'
    });
    expect(unknownBucket.granularity).toBe('unknown');

    const unknownEvt = OpsPerfEventSchema.parse({
      ...evt,
      reason: 'future_reason',
      status: 'future_status',
      errorCode: 'RAW_UNTRUSTED_CODE'
    });
    expect(unknownEvt.reason).toBe('unknown');
    expect(unknownEvt.status).toBe('unknown');
    expect(unknownEvt.errorCode).toBeUndefined();
  });

  it('enforces strict query filters and degrades unknown admin performance response enums', () => {
    const assertInvalidEnum = (
      result: {
        success: boolean;
        error?: { issues: Array<{ code: string; path: PropertyKey[] }> };
      },
      expectedPath: PropertyKey[]
    ) => {
      expect(result.success).toBe(false);
      if (!result.success && result.error) {
        expect(result.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ code: 'invalid_value', path: expectedPath })
          ])
        );
      }
    };

    // 合法基线
    expect(
      GetDatasetSearchPerfQuerySchema.safeParse({
        rangeHours: 24,
        searchMode: 'embedding',
        indexScale: 's_10k'
      }).success
    ).toBe(true);
    expect(
      GetDatasetSearchPerfEventsQuerySchema.safeParse({
        rangeHours: 24,
        reason: 'error',
        searchMode: 'mixedRecall',
        indexScale: 'm_100k'
      }).success
    ).toBe(true);
    expect(
      GetDataChartsQuerySchema.safeParse({
        startTime: '2026-01-01',
        granularity: 'month',
        sources: [UsageSourceEnum.fastgpt]
      }).success
    ).toBe(true);

    // 非法枚举精确拒绝原因与字段路径断言
    assertInvalidEnum(
      GetDatasetSearchPerfQuerySchema.safeParse({ rangeHours: 24, searchMode: 'futureMode' }),
      ['searchMode']
    );
    assertInvalidEnum(
      GetDatasetSearchPerfQuerySchema.safeParse({ rangeHours: 24, indexScale: 'futureScale' }),
      ['indexScale']
    );
    assertInvalidEnum(
      GetDatasetSearchPerfEventsQuerySchema.safeParse({ rangeHours: 24, reason: 'futureReason' }),
      ['reason']
    );
    assertInvalidEnum(
      GetDataChartsQuerySchema.safeParse({ startTime: '2026-01-01', granularity: 'year' }),
      ['granularity']
    );
    assertInvalidEnum(
      GetDataChartsQuerySchema.safeParse({
        startTime: '2026-01-01',
        sources: ['unknown_source']
      }),
      ['sources', 0]
    );

    const degradedOverview = GetDatasetSearchPerfResponseSchema.parse({
      meta: {
        searchEngine: 'future_engine',
        bucketGranularity: 'week'
      },
      summary: {
        totalCount: 1,
        avgMs: 100,
        p50Ms: 100,
        p95Ms: 100,
        p99Ms: 100,
        dbAvgMs: 50,
        errorCount: 0,
        errorRate: 0,
        rerankTriggerRate: 0,
        rerankAvgMs: 0,
        rerankP95Ms: 0,
        rerankFallbackRate: 0,
        queryExtTriggerRate: 0,
        queryExtAvgMs: 0,
        queryExtP95Ms: 0,
        queryExtFailRate: 0
      },
      trend: [],
      indexScaleStats: [
        {
          scale: 'xxxl_future',
          count: 1,
          ratio: 1,
          avgMs: 100,
          p50Ms: 100,
          p95Ms: 100,
          p99Ms: 100,
          errorRate: 0,
          pgHnswRate: null
        }
      ],
      vectorSearchPerf: { count: 0, triggerRate: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 },
      fullTextSearchPerf: { count: 0, triggerRate: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 },
      stageStats: [
        {
          key: 'futureStage',
          step: '9',
          group: 'parallel-future',
          triggerCount: 1,
          triggerRate: 1,
          avgMs: 20,
          p95Ms: 20,
          maxMs: 20,
          errorCount: 0,
          globalContributionMs: 20
        }
      ],
      rerankByModel: [],
      queryExtensionByModel: []
    });
    expect(degradedOverview.meta.searchEngine).toBe('unknown');
    expect(degradedOverview.meta.bucketGranularity).toBe('unknown');
    expect(degradedOverview.indexScaleStats[0]?.scale).toBe('unknown');
    expect(degradedOverview.stageStats[0]?.group).toBe('serial');

    const degradedEvent = DatasetSearchPerfEventItemSchema.parse({
      id: 'evt-1',
      createTime: '2026-11-23T08:30:00.000Z',
      reason: 'future_reason',
      status: 'future_status',
      errorCode: 'FUTURE_ERR',
      resourceIds: [],
      totalMs: 120,
      dims: {
        searchMode: 'future_mode',
        indexScale: 'future_scale',
        usingReRank: false,
        usingExtension: false,
        searchEngine: 'future_engine'
      },
      stages: {},
      detail: {}
    });
    expect(degradedEvent.reason).toBe('unknown');
    expect(degradedEvent.status).toBe('unknown');
    expect(degradedEvent.errorCode).toBeUndefined();
    expect(degradedEvent.dims.searchMode).toBe('unknown');
    expect(degradedEvent.dims.indexScale).toBe('unknown');
    expect(degradedEvent.dims.searchEngine).toBe('unknown');
  });

  it('computes interval union duration across parallel overlaps and non-member gaps', () => {
    // filter [0, 20], gap for embeddingApi [20, 120], parallel vector [120, 220] & fulltext [120, 220]
    expect(
      computeIntervalUnionMs([
        { start: 0, end: 20 },
        { start: 120, end: 220 },
        { start: 120, end: 220 }
      ])
    ).toBe(120);
    // partial overlap [10, 60] + [40, 110] => 100
    expect(
      computeIntervalUnionMs([
        { start: 40, end: 110 },
        { start: 10, end: 60 }
      ])
    ).toBe(100);
    expect(computeIntervalUnionMs([])).toBe(0);
    expect(
      mergeIntervals([
        { start: 40, end: 110 },
        { start: 10, end: 60 },
        { start: 200, end: 220 }
      ])
    ).toEqual([
      { start: 10, end: 110 },
      { start: 200, end: 220 }
    ]);
  });
});
