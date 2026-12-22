import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OpsPerfBucketRepoToken } from '@fastgpt/dal/db/repos/opsPerfBucket/repo';
import type { OpsPerfBucketRepository } from '@fastgpt/dal/db/repos/opsPerfBucket/repo.type';
import { OpsPerfEventRepoToken } from '@fastgpt/dal/db/repos/opsPerfEvent/repo';
import type { OpsPerfEventRepository } from '@fastgpt/dal/db/repos/opsPerfEvent/repo.type';
import {
  enqueueOpsPerfRecord,
  flushOpsPerfBuffer,
  getOpsPerfBufferSnapshotForTest,
  opsPerfTimerProcess,
  resetOpsPerfBufferForTest
} from '@fastgpt/service/common/opsPerf/collector';
import {
  patchPerfContext,
  recordPerfPoint,
  recordPerfStageSpan,
  trackPerfStage,
  withPerfContext
} from '@fastgpt/service/common/opsPerf/context';
import {
  recordDatasetPgRoutePerf,
  recordDatasetSearchFilterPerf,
  recordDatasetVectorRoutePerf,
  trackDatasetEmbeddingPerf
} from '@fastgpt/service/common/opsPerf/datasetSearch';
import * as systemConstants from '@fastgpt/service/common/system/constants';
import { resetDalRepoOverrides } from '../../utils/dalRepoMock';

const { bucketOverrides, eventOverrides } = vi.hoisted(() => {
  const nextBucketOverrides: Partial<OpsPerfBucketRepository> = {};
  const nextEventOverrides: Partial<OpsPerfEventRepository> = {};
  return {
    bucketOverrides: nextBucketOverrides,
    eventOverrides: nextEventOverrides
  };
});

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const { createDalRepoContainerMock } = await import('../../utils/dalRepoMock');
  const withBucket = createDalRepoContainerMock({
    actual,
    tokenName: 'OpsPerfBucketRepository',
    overrides: bucketOverrides
  });
  return createDalRepoContainerMock({
    actual: withBucket,
    tokenName: 'OpsPerfEventRepository',
    overrides: eventOverrides
  });
});

describe('opsPerf context and collector', () => {
  beforeEach(() => {
    resetOpsPerfBufferForTest();
  });

  afterEach(() => {
    resetDalRepoOverrides(bucketOverrides);
    resetDalRepoOverrides(eventOverrides);
    vi.restoreAllMocks();
    resetOpsPerfBufferForTest();
  });

  it('isolates nested domains and merges concurrent stage spans by wall-clock interval', async () => {
    await withPerfContext(
      {
        domain: 'dataset.search',
        force: true,
        teamId: '507f1f77bcf86cd799439011',
        resourceIds: ['507f1f77bcf86cd799439012'],
        dims: {
          searchMode: 'mixedRecall',
          indexScale: 'm_100k',
          usingReRank: true,
          usingExtension: false,
          searchEngine: 'pg'
        }
      },
      async () => {
        // 3 concurrent calls to vectorRecall (~25ms each) should merge to ~25ms wall-clock, not 75ms
        await Promise.all(
          [1, 2, 3].map(() =>
            trackPerfStage({ domain: 'dataset.search', stage: 'vectorRecall' }, async () => {
              await new Promise((resolve) => setTimeout(resolve, 25));
            })
          )
        );

        // Nested companion domain should not overwrite outer dataset.search context
        recordPerfPoint({
          domain: 'dataset.rerank',
          force: true,
          totalMs: 180,
          status: 'ok',
          dims: { model: 'bge-reranker-v2', hasSynonym: false },
          metrics: { totalCandidates: 60 }
        });

        patchPerfContext({
          domain: 'dataset.search',
          status: 'degraded',
          errorCode: 'RERANK_FALLBACK',
          metrics: { rerankFallbackCount: 1 },
          detail: { pgUsesHnsw: true, totalIndexCount: 45000 }
        });
      }
    );

    const snapshot = getOpsPerfBufferSnapshotForTest();
    expect(snapshot.buckets).toHaveLength(2);

    const searchBucket = snapshot.buckets.find((b) => b.domain === 'dataset.search');
    const rerankBucket = snapshot.buckets.find((b) => b.domain === 'dataset.rerank');
    expect(searchBucket).toBeDefined();
    expect(rerankBucket).toBeDefined();
    expect(searchBucket?.stages.vectorRecall?.count).toBe(1);
    expect(searchBucket?.stages.vectorRecall?.sumMs).toBeLessThan(200);
    expect(searchBucket?.metrics.rerankFallbackCount).toBe(1);

    // Degraded dataset.search must be retained as single-point event; companion rerank defaults to bucket-only
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.events[0]?.domain).toBe('dataset.search');
    expect(snapshot.events[0]?.reason).toBe('degraded');
    expect(snapshot.events[0]?.stages.vectorRecall?.callCount).toBe(3);
  });

  it('retains error/degraded events 100% and samples normal events according to randomValue', () => {
    const baseDims = {
      searchMode: 'embedding' as const,
      indexScale: 's_10k' as const,
      usingReRank: false,
      usingExtension: false,
      searchEngine: 'pg' as const
    };

    // Normal request not sampled (random >= 0.02)
    enqueueOpsPerfRecord({
      domain: 'dataset.search',
      force: true,
      totalMs: 180,
      status: 'ok',
      dims: baseDims,
      randomValue: 0.5
    });
    // Normal request sampled (random < 0.02)
    enqueueOpsPerfRecord({
      domain: 'dataset.search',
      force: true,
      totalMs: 210,
      status: 'ok',
      dims: baseDims,
      randomValue: 0.01
    });
    // High-latency ok request is NOT treated as slow; only sampled by randomValue
    enqueueOpsPerfRecord({
      domain: 'dataset.search',
      force: true,
      totalMs: 2400,
      status: 'ok',
      dims: baseDims,
      randomValue: 0.99
    });
    // Degraded request is 100% retained even when random >= 0.02
    enqueueOpsPerfRecord({
      domain: 'dataset.search',
      force: true,
      totalMs: 1850,
      status: 'degraded',
      errorCode: 'RERANK_FALLBACK',
      dims: baseDims,
      randomValue: 0.99
    });

    const snapshot = getOpsPerfBufferSnapshotForTest();
    expect(snapshot.buckets).toHaveLength(1);
    expect(snapshot.buckets[0]?.total.count).toBe(4);
    expect(snapshot.events.map((e) => e.reason)).toEqual(['sample', 'degraded']);
  });

  it('flushes buckets and events to MongoLog and merges composite pipelines by wall-clock interval', async () => {
    const bucketTime = new Date();
    const dims = {
      searchMode: 'mixedRecall' as const,
      indexScale: 'l_500k' as const,
      usingReRank: true,
      usingExtension: true,
      searchEngine: 'pg' as const
    };

    enqueueOpsPerfRecord({
      domain: 'dataset.search',
      force: true,
      createTime: bucketTime,
      totalMs: 420,
      status: 'ok',
      dims,
      stages: {
        // filter [0, 10], overlapping vectorLeaseWait [30, 60] & vectorRecall [32, 140], parallel fullText [30, 70]
        filter: { offsetMs: 0, ms: 10 },
        vectorRoute: { offsetMs: 10, ms: 20 },
        vectorLeaseWait: { offsetMs: 30, ms: 30 },
        vectorRecall: { offsetMs: 32, ms: 108 },
        vectorHydrate: { offsetMs: 140, ms: 15 },
        fullTextRecall: { offsetMs: 30, ms: 30 },
        fullTextHydrate: { offsetMs: 60, ms: 10 }
      },
      metrics: { pgHnswCount: 1 },
      randomValue: 0.005
    });
    const firstFlush = await flushOpsPerfBuffer();
    expect(firstFlush).toEqual({ bucketsFlushed: 1, eventsFlushed: 1 });

    enqueueOpsPerfRecord({
      domain: 'dataset.search',
      force: true,
      createTime: bucketTime,
      totalMs: 2300,
      status: 'degraded',
      errorCode: 'RERANK_FALLBACK',
      dims,
      stages: { vectorRecall: { offsetMs: 60, ms: 850 } },
      metrics: { pgExactCount: 1 },
      randomValue: 0.99
    });
    const secondFlush = await flushOpsPerfBuffer();
    expect(secondFlush).toEqual({ bucketsFlushed: 1, eventsFlushed: 1 });

    const startTime = new Date(bucketTime.getTime() - 3600_000);
    const buckets = await injectRepo(OpsPerfBucketRepoToken).findByDomainSince({
      domain: 'dataset.search',
      granularity: '1h',
      startTime
    });
    expect(buckets).toHaveLength(1);
    expect(buckets[0]?.total.count).toBe(2);
    expect(buckets[0]?.total.maxMs).toBe(2300);
    expect(buckets[0]?.stages?.vectorPipeline?.count).toBe(2);
    expect(buckets[0]?.stages?.vectorPipeline?.sumMs).toBe(995);
    expect(buckets[0]?.stages?.fullTextPipeline?.count).toBe(1);
    expect(buckets[0]?.stages?.fullTextPipeline?.sumMs).toBe(40);
    // Record 1 DB union [0, 155] = 155ms (not 10+145+40=195ms), Record 2 DB union [60, 910] = 850ms
    expect(buckets[0]?.stages?.dbPipeline?.count).toBe(2);
    expect(buckets[0]?.stages?.dbPipeline?.sumMs).toBe(1005);

    const { list: events } = await injectRepo(OpsPerfEventRepoToken).findPage({
      domain: 'dataset.search',
      startTime,
      pageNum: 1,
      pageSize: 10
    });
    expect(events).toHaveLength(2);
  });

  it('strips raw upstream error text and maps failed stage to whitelist errorCode', async () => {
    const secretQuery = 'SECRET_USER_QUERY_12345';
    await expect(
      withPerfContext(
        {
          domain: 'dataset.search',
          force: true,
          dims: {
            searchMode: 'embedding',
            indexScale: 's_10k',
            usingReRank: false,
            usingExtension: false,
            searchEngine: 'pg'
          }
        },
        async () => {
          await trackPerfStage({ domain: 'dataset.search', stage: 'embeddingApi' }, async () => {
            throw new Error(`upstream provider rejected prompt: ${secretQuery}`);
          });
        }
      )
    ).rejects.toThrow(secretQuery);

    const snapshot = getOpsPerfBufferSnapshotForTest();
    expect(snapshot.events).toHaveLength(1);
    const ev = snapshot.events[0]!;
    expect(ev.status).toBe('error');
    expect(ev.errorCode).toBe('EMBEDDING_ERROR');
    expect(JSON.stringify(ev)).not.toContain(secretQuery);
  });

  it('records silent fallback stage errors via trackPerfStage markError control', async () => {
    await withPerfContext(
      {
        domain: 'dataset.search',
        force: true,
        dims: {
          searchMode: 'embedding',
          indexScale: 's_10k',
          usingReRank: false,
          usingExtension: true,
          searchEngine: 'pg'
        }
      },
      async () => {
        await trackPerfStage(
          { domain: 'dataset.search', stage: 'queryExtension' },
          async ({ markError }) => {
            markError();
            patchPerfContext({
              domain: 'dataset.search',
              status: 'degraded',
              errorCode: 'QUERY_EXTENSION_FALLBACK'
            });
          }
        );
      }
    );

    const snapshot = getOpsPerfBufferSnapshotForTest();
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.events[0]?.reason).toBe('degraded');
    expect(snapshot.events[0]?.errorCode).toBe('QUERY_EXTENSION_FALLBACK');
    expect(snapshot.events[0]?.stages.queryExtension?.errorCount).toBe(1);
  });

  it('preserves raw stage spans so retry backoff gaps are excluded from stage, vectorPipeline, and dbPipeline durations', async () => {
    await withPerfContext(
      {
        domain: 'dataset.search',
        force: true,
        dims: {
          searchMode: 'embedding',
          indexScale: 'm_100k',
          usingReRank: false,
          usingExtension: false,
          searchEngine: 'pg'
        }
      },
      async () => {
        const base = performance.now();
        // Two 10ms vectorRecall calls separated by a 500ms retry sleep gap
        recordPerfStageSpan({
          domain: 'dataset.search',
          stage: 'vectorRecall',
          startedAtPerf: base,
          endedAtPerf: base + 10,
          failed: true
        });
        recordPerfStageSpan({
          domain: 'dataset.search',
          stage: 'vectorRecall',
          startedAtPerf: base + 510,
          endedAtPerf: base + 520,
          failed: false
        });
      }
    );

    const snapshot = getOpsPerfBufferSnapshotForTest();
    expect(snapshot.buckets).toHaveLength(1);
    const bucket = snapshot.buckets[0]!;
    expect(bucket.stages.vectorRecall?.sumMs).toBeCloseTo(20, 0);
    expect(bucket.stages.vectorPipeline?.sumMs).toBeCloseTo(20, 0);
    expect(bucket.stages.dbPipeline?.sumMs).toBeCloseTo(20, 0);
  });

  it('escalates errorCode when an earlier degraded stage is followed by a terminal error', async () => {
    await expect(
      withPerfContext(
        {
          domain: 'dataset.search',
          force: true,
          dims: {
            searchMode: 'embedding',
            indexScale: 's_10k',
            usingReRank: false,
            usingExtension: true,
            searchEngine: 'pg'
          }
        },
        async () => {
          await trackPerfStage(
            { domain: 'dataset.search', stage: 'queryExtension' },
            async ({ markError }) => {
              markError();
              patchPerfContext({
                domain: 'dataset.search',
                status: 'degraded',
                errorCode: 'QUERY_EXTENSION_FALLBACK'
              });
            }
          );
          await trackPerfStage({ domain: 'dataset.search', stage: 'embeddingApi' }, async () => {
            throw new Error('embedding down');
          });
        }
      )
    ).rejects.toThrow('embedding down');

    const snapshot = getOpsPerfBufferSnapshotForTest();
    expect(snapshot.events).toHaveLength(1);
    const ev = snapshot.events[0]!;
    expect(ev.status).toBe('error');
    expect(ev.errorCode).toBe('EMBEDDING_ERROR');
    expect(ev.stages.queryExtension?.errorCount).toBe(1);
    expect(ev.stages.embeddingApi?.errorCount).toBe(1);
  });

  it('does not misattribute an uncaught non-stage error to an earlier silent fallback or recovered retry', async () => {
    await expect(
      withPerfContext(
        {
          domain: 'dataset.search',
          force: true,
          dims: {
            searchMode: 'embedding',
            indexScale: 's_10k',
            usingReRank: false,
            usingExtension: true,
            searchEngine: 'pg'
          }
        },
        async () => {
          // 1. Silent fallback in queryExtension
          await trackPerfStage(
            { domain: 'dataset.search', stage: 'queryExtension' },
            async ({ markError }) => {
              markError();
              patchPerfContext({
                domain: 'dataset.search',
                status: 'degraded',
                errorCode: 'QUERY_EXTENSION_FALLBACK'
              });
            }
          );
          // 2. Retried failure in vectorRecall that was caught & recovered
          try {
            await trackPerfStage({ domain: 'dataset.search', stage: 'vectorRecall' }, async () => {
              throw new Error('transient vector hiccup');
            });
          } catch {
            // recovered by retry
          }
          // 3. Unrelated uncaught error outside any tracked stage
          throw new Error('unexpected orchestrator bug');
        }
      )
    ).rejects.toThrow('unexpected orchestrator bug');

    const snapshot = getOpsPerfBufferSnapshotForTest();
    expect(snapshot.events).toHaveLength(1);
    const ev = snapshot.events[0]!;
    expect(ev.status).toBe('error');
    expect(ev.errorCode).toBe('SEARCH_ERROR');
  });

  it('preserves exact originating stage when parallel branches both throw in the same turn and keeps innermost stage on nesting', async () => {
    await expect(
      withPerfContext(
        {
          domain: 'dataset.search',
          force: true,
          dims: {
            searchMode: 'mixedRecall',
            indexScale: 'm_100k',
            usingReRank: false,
            usingExtension: false,
            searchEngine: 'pg'
          }
        },
        async () => {
          // Both branches reject on the same microtask turn before Promise.all resumes in withPerfContext;
          // outer 'filter' wrapper additionally verifies innermost stage wins on nested throw.
          const vectorBranch = trackPerfStage({ domain: 'dataset.search', stage: 'filter' }, () =>
            trackPerfStage({ domain: 'dataset.search', stage: 'vectorHydrate' }, async () => {
              throw new Error('vector hydrate mongo failure');
            })
          );
          const fullTextBranch = trackPerfStage(
            { domain: 'dataset.search', stage: 'fullTextHydrate' },
            async () => {
              // Align microtask depth with nested vectorBranch so fullTextBranch rejects right after vectorBranch in the same turn
              await Promise.resolve();
              throw new Error('fulltext hydrate mongo failure');
            }
          );
          void fullTextBranch.catch(() => {});
          await Promise.all([vectorBranch, fullTextBranch]);
        }
      )
    ).rejects.toThrow('vector hydrate mongo failure');

    const snapshot = getOpsPerfBufferSnapshotForTest();
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.events[0]?.status).toBe('error');
    expect(snapshot.events[0]?.errorCode).toBe('VECTOR_RECALL_ERROR');
  });

  it('tracks droppedEventCount in hourly bucket metrics when burst error events exceed buffer capacity', () => {
    const dims = {
      searchMode: 'embedding' as const,
      indexScale: 's_10k' as const,
      usingReRank: false,
      usingExtension: false,
      searchEngine: 'pg' as const
    };

    for (let i = 0; i < 501; i++) {
      enqueueOpsPerfRecord({
        domain: 'dataset.search',
        force: true,
        totalMs: 100,
        status: 'error',
        errorCode: 'EMBEDDING_ERROR',
        dims
      });
    }

    const snapshot = getOpsPerfBufferSnapshotForTest();
    expect(snapshot.buckets).toHaveLength(1);
    expect(snapshot.buckets[0]?.total.errorCount).toBe(501);
    expect(
      snapshot.buckets[0]?.domain === 'dataset.search'
        ? snapshot.buckets[0].metrics.droppedEventCount
        : undefined
    ).toBe(1);
    expect(snapshot.events).toHaveLength(500);
  });

  it('retains high-watermark wakeup during slow Mongo flush and drains the next full batch immediately', async () => {
    resetOpsPerfBufferForTest({ autoFlushOnHighWatermark: true });

    const dims = {
      searchMode: 'embedding' as const,
      indexScale: 's_10k' as const,
      usingReRank: false,
      usingExtension: false,
      searchEngine: 'pg' as const
    };

    let releaseFirstInsert!: () => void;
    const firstInsertGate = new Promise<void>((resolve) => {
      releaseFirstInsert = resolve;
    });
    const insertedBatchSizes: number[] = [];

    bucketOverrides.mergeBucketIncrements = vi.fn<OpsPerfBucketRepository['mergeBucketIncrements']>(
      async () => undefined
    );
    const insertSpy = vi.fn<OpsPerfEventRepository['insertManyUnordered']>(async ({ items }) => {
      insertedBatchSizes.push(items.length);
      if (insertedBatchSizes.length === 1) {
        await firstInsertGate;
      }
    });
    eventOverrides.insertManyUnordered = insertSpy;

    // 1. Batch 1 fills to 500 -> triggers high-watermark flush, paused on slow Mongo insertMany
    for (let i = 0; i < 500; i++) {
      enqueueOpsPerfRecord({
        domain: 'dataset.search',
        force: true,
        totalMs: 100,
        status: 'error',
        errorCode: 'EMBEDDING_ERROR',
        dims
      });
    }
    await vi.waitFor(() => {
      expect(insertSpy).toHaveBeenCalledTimes(1);
    });

    // 2. While Batch 1 is still writing to Mongo, Batch 2 fills to 500 -> sets flushRequested without launching a 2nd writer
    for (let i = 0; i < 500; i++) {
      enqueueOpsPerfRecord({
        domain: 'dataset.search',
        force: true,
        totalMs: 100,
        status: 'error',
        errorCode: 'EMBEDDING_ERROR',
        dims
      });
    }
    expect(insertSpy).toHaveBeenCalledTimes(1);
    expect(getOpsPerfBufferSnapshotForTest().events).toHaveLength(500);

    // 3. Release Batch 1 -> single-writer loop must immediately drain Batch 2 without waiting for the 10s timer
    releaseFirstInsert();
    await vi.waitFor(() => {
      expect(insertSpy).toHaveBeenCalledTimes(2);
    });
    expect(insertedBatchSizes).toEqual([500, 500]);

    // 4. Subsequent 20 errors arrive into freshly emptied buffer with zero drops
    for (let i = 0; i < 20; i++) {
      enqueueOpsPerfRecord({
        domain: 'dataset.search',
        force: true,
        totalMs: 100,
        status: 'error',
        errorCode: 'EMBEDDING_ERROR',
        dims
      });
    }
    const snapshot = getOpsPerfBufferSnapshotForTest();
    expect(snapshot.events).toHaveLength(20);
    expect(
      snapshot.buckets[0]?.domain === 'dataset.search'
        ? snapshot.buckets[0].metrics.droppedEventCount
        : undefined
    ).toBeUndefined();
  });

  it('tracks dataset.embedding metrics only inside active dataset.search context and skips non-search calls', async () => {
    const proSpy = vi.spyOn(systemConstants, 'isProVersion').mockReturnValue(true);

    // 1. 无活跃 dataset.search 上下文（如文档入库、模型探活）时，即使在商业版也不应误记入 dataset.embedding
    await trackDatasetEmbeddingPerf(
      {
        model: { model: 'text-embedding-3-small' },
        inputCount: 4
      },
      async () => ({ tokens: 60, vectors: [[0.1]] })
    );
    expect(getOpsPerfBufferSnapshotForTest().buckets).toHaveLength(0);

    // 2. 在活跃 dataset.search 上下文内（同时覆盖问题优化与向量召回两路调用），记录成功与失败
    await withPerfContext(
      {
        domain: 'dataset.search',
        teamId: '507f1f77bcf86cd799439011',
        dims: {
          searchMode: 'embedding',
          indexScale: 's_10k',
          usingReRank: false,
          usingExtension: true,
          searchEngine: 'pg'
        },
        recordEvent: false
      },
      async () => {
        const okRes = await trackDatasetEmbeddingPerf(
          {
            model: { model: 'text-embedding-3-small' },
            inputCount: 3
          },
          async () => ({ tokens: 45, vectors: [[0.1]] })
        );
        expect(okRes.tokens).toBe(45);

        await expect(
          trackDatasetEmbeddingPerf(
            {
              model: { model: 'text-embedding-3-small' },
              inputCount: 2
            },
            async () => {
              throw new Error('embedding timeout');
            }
          )
        ).rejects.toThrow('embedding timeout');
      }
    );

    const snapshot = getOpsPerfBufferSnapshotForTest();
    const embeddingBucket = snapshot.buckets.find((b) => b.domain === 'dataset.embedding');
    expect(embeddingBucket).toBeDefined();
    expect(embeddingBucket?.dims).toEqual({ model: 'text-embedding-3-small' });
    expect(embeddingBucket?.total.count).toBe(2);
    expect(embeddingBucket?.total.errorCount).toBe(1);
    expect(embeddingBucket?.metrics).toEqual({ totalInputs: 5, totalTokens: 45 });
    expect(snapshot.events).toHaveLength(0);

    // 3. 社区版无上下文时跳过
    resetOpsPerfBufferForTest();
    proSpy.mockReturnValue(false);
    await withPerfContext(
      () => ({
        domain: 'dataset.search',
        teamId: '507f1f77bcf86cd799439011',
        dims: {
          searchMode: 'embedding',
          indexScale: 's_10k',
          usingReRank: false,
          usingExtension: false,
          searchEngine: 'pg'
        }
      }),
      async () => {
        await trackDatasetEmbeddingPerf(
          {
            model: { model: 'text-embedding-3-small' },
            inputCount: 1
          },
          async () => ({ tokens: 10 })
        );
      }
    );
    expect(getOpsPerfBufferSnapshotForTest().buckets).toHaveLength(0);
  });

  it('skips lazy options factory and timer registration in community edition', async () => {
    vi.spyOn(systemConstants, 'isProVersion').mockReturnValue(false);
    const optionsFactory = vi.fn(() => ({
      domain: 'dataset.search' as const,
      dims: {
        searchMode: 'embedding' as const,
        indexScale: 's_10k' as const,
        usingReRank: false,
        usingExtension: false,
        searchEngine: 'pg' as const
      }
    }));

    const out = await withPerfContext(optionsFactory, async () => 'ok');
    expect(out).toBe('ok');
    expect(optionsFactory).not.toHaveBeenCalled();

    await opsPerfTimerProcess();
    expect(getOpsPerfBufferSnapshotForTest().timerStarted).toBe(false);
  });

  it('does not consume sample quota or evict valid buffered events when incoming payload fails validation', () => {
    const dims = {
      searchMode: 'embedding' as const,
      indexScale: 's_10k' as const,
      usingReRank: false,
      usingExtension: false,
      searchEngine: 'pg' as const
    };

    // 1. 同一刷盘窗口内先送入 200 条会触发写契约校验失败的普通采样记录，不应占用普通样本名额
    for (let i = 0; i < 200; i++) {
      enqueueOpsPerfRecord({
        domain: 'dataset.search',
        force: true,
        totalMs: 40,
        status: 'ok',
        randomValue: 0,
        dims,
        detail: { resultCount: -1 }
      });
    }
    expect(getOpsPerfBufferSnapshotForTest().events).toHaveLength(0);

    enqueueOpsPerfRecord({
      domain: 'dataset.search',
      force: true,
      totalMs: 42,
      status: 'ok',
      randomValue: 0,
      dims,
      detail: { resultCount: 3 }
    });
    expect(getOpsPerfBufferSnapshotForTest().events).toHaveLength(1);
    expect(getOpsPerfBufferSnapshotForTest().events[0]?.detail).toEqual({ resultCount: 3 });

    // 2. 满队列（1 条正常样本 + 499 条异常事件）时送入校验失败的异常事件，不得淘汰既有正常样本
    resetOpsPerfBufferForTest({ autoFlushOnHighWatermark: false });
    enqueueOpsPerfRecord({
      domain: 'dataset.search',
      force: true,
      totalMs: 30,
      status: 'ok',
      randomValue: 0,
      dims,
      detail: { resultCount: 5 }
    });
    for (let i = 0; i < 499; i++) {
      enqueueOpsPerfRecord({
        domain: 'dataset.search',
        force: true,
        totalMs: 100,
        status: 'error',
        errorCode: 'EMBEDDING_ERROR',
        dims
      });
    }
    expect(getOpsPerfBufferSnapshotForTest().events).toHaveLength(500);

    enqueueOpsPerfRecord({
      domain: 'dataset.search',
      force: true,
      totalMs: 120,
      status: 'error',
      errorCode: 'EMBEDDING_ERROR',
      dims,
      detail: { resultCount: -1 }
    });
    const afterRejectedSnapshot = getOpsPerfBufferSnapshotForTest();
    expect(afterRejectedSnapshot.events).toHaveLength(500);
    expect(afterRejectedSnapshot.events[0]?.reason).toBe('sample');
    expect(afterRejectedSnapshot.events[0]?.detail).toEqual({ resultCount: 5 });
    expect(
      afterRejectedSnapshot.buckets[0]?.domain === 'dataset.search'
        ? afterRejectedSnapshot.buckets[0].metrics.droppedEventCount
        : undefined
    ).toBeUndefined();

    // 3. 随后送入 1 条合法异常事件时，正常淘汰原有普通样本；若全为异常样本再收到非法输入仍不计入丢弃缺口
    enqueueOpsPerfRecord({
      domain: 'dataset.search',
      force: true,
      totalMs: 130,
      status: 'error',
      errorCode: 'EMBEDDING_ERROR',
      dims,
      detail: { resultCount: 0 }
    });
    const afterAcceptedError = getOpsPerfBufferSnapshotForTest();
    expect(afterAcceptedError.events).toHaveLength(500);
    expect(afterAcceptedError.events.every((item) => item.reason === 'error')).toBe(true);

    enqueueOpsPerfRecord({
      domain: 'dataset.search',
      force: true,
      totalMs: 140,
      status: 'error',
      errorCode: 'EMBEDDING_ERROR',
      dims,
      detail: { resultCount: -1 }
    });
    const afterInvalidErrorBucket = getOpsPerfBufferSnapshotForTest().buckets[0];
    expect(
      afterInvalidErrorBucket?.domain === 'dataset.search'
        ? afterInvalidErrorBucket.metrics.droppedEventCount
        : undefined
    ).toBeUndefined();
  });

  it('aggregates multi-group embeddingModel, filter counts, vector route index scale, and PG route without last-writer overwrite', async () => {
    vi.spyOn(systemConstants, 'isProVersion').mockReturnValue(true);
    vi.spyOn(Math, 'random').mockReturnValue(0);

    await withPerfContext(
      {
        domain: 'dataset.search',
        force: true,
        teamId: '507f1f77bcf86cd799439011',
        dims: {
          searchMode: 'embedding',
          indexScale: 'unknown',
          usingReRank: false,
          usingExtension: false,
          searchEngine: 'pg'
        },
        detail: {
          embeddingModel: 'bge-m3,text-embedding-3'
        }
      },
      async () => {
        await Promise.all([
          trackDatasetEmbeddingPerf({ model: { model: 'bge-m3' }, inputCount: 2 }, async () => ({
            tokens: 20
          })),
          trackDatasetEmbeddingPerf(
            { model: { model: 'text-embedding-3' }, inputCount: 2 },
            async () => ({ tokens: 30 })
          )
        ]);

        recordDatasetSearchFilterPerf({
          hasMetadataFilter: true,
          hasPermissionFilter: false,
          filterCollectionCount: 3,
          forbidCollectionCount: 1
        });
        recordDatasetSearchFilterPerf({
          hasMetadataFilter: false,
          hasPermissionFilter: true,
          filterCollectionCount: 5,
          forbidCollectionCount: 2
        });

        recordDatasetVectorRoutePerf({
          datasetVectorData: [{ rows: 4_000 }],
          hnswEfSearch: 200
        });
        recordDatasetVectorRoutePerf({
          datasetVectorData: [{ rows: 8_000 }],
          hnswEfSearch: 250
        });

        recordDatasetPgRoutePerf({ usesHnsw: true, maxScanTuples: 5_000 });
        recordDatasetPgRoutePerf({ usesHnsw: false, maxScanTuples: 1_000 });
      }
    );

    const snapshot = getOpsPerfBufferSnapshotForTest();
    const searchEvent = snapshot.events.find((item) => item.domain === 'dataset.search');
    expect(searchEvent).toBeDefined();
    expect(searchEvent?.detail).toMatchObject({
      embeddingModel: 'bge-m3,text-embedding-3',
      hasMetadataFilter: true,
      hasPermissionFilter: true,
      filterCollectionCount: 8,
      forbidCollectionCount: 3,
      totalIndexCount: 12_000,
      maxDatasetIndexCount: 8_000,
      hnswEfSearch: 250,
      pgUsesHnsw: true,
      pgMaxRows: 5_000
    });
    expect(searchEvent?.dims.indexScale).toBe('m_100k');
  });
});
