import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { setTestProLicense } from '../../utils/instanceConfig';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  mockVectorInsert,
  mockVectorDelete,
  mockVectorRefreshCreateTime,
  mockVectorEmbRecall,
  mockVectorFullTextRecall,
  mockVectorInit,
  mockGetVectorDataByTime,
  mockGetVectorCount,
  resetVectorMocks
} from '@test/mocks/common/vector';
import { mockGetVectors } from '@test/mocks/core/ai/embedding';
import * as vectorConstants from '@fastgpt/service/common/vectorDB/constants';
import {
  RedisLeaseAcquireError,
  RedisLeaseLostError,
  RedisLeaseWaitTimeoutError
} from '@fastgpt/dal/redis/caches/lease';
import {
  getOpsPerfBufferSnapshotForTest,
  resetOpsPerfBufferForTest
} from '@fastgpt/service/common/opsPerf/collector';
import { withPerfContext } from '@fastgpt/service/common/opsPerf/context';
import { trackDatasetSearchStage } from '@fastgpt/service/common/opsPerf/datasetSearch';

const { withConcurrency, mockFullTextPrepare, mockGetFullTextAdapter } = vi.hoisted(() => {
  const mockFullTextPrepare = vi.fn().mockResolvedValue(undefined);
  return {
    withConcurrency: vi.fn(),
    mockFullTextPrepare,
    mockGetFullTextAdapter: vi.fn(() => ({
      prepare: mockFullTextPrepare
    }))
  };
});
vi.mock('@fastgpt/service/common/vectorDB/fullText/controller', () => ({
  getFullTextAdapter: mockGetFullTextAdapter
}));
vi.mock('@fastgpt/dal/redis/caches/lease', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/redis/caches/lease')>();
  return {
    ...actual,
    LeaseCache: class {
      withConcurrency = withConcurrency;
    }
  };
});

// Import controller functions after mocks are set up
import {
  initVectorStore,
  recallFromVectorStore,
  recallFullTextFromVectorStore,
  getVectorDataByTime,
  getVectorCountByTeamId,
  getVectorCount,
  insertDatasetDataVector,
  deleteDatasetDataVector,
  refreshDatasetDataVectorCreateTime
} from '@fastgpt/service/common/vectorDB/controller';

// Mock redis cache functions
const mockRedisStringGet = vi.fn();
const mockRedisStringSet = vi.fn();
const mockRedisStringDelete = vi.fn();
const mockLoggerWarn = vi.fn();

vi.mock('@fastgpt/dal/redis/caches/vectorCount', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/redis/caches/vectorCount')>();

  return {
    ...actual,
    VectorCountCache: class MockVectorCountCache extends actual.VectorCountCache {
      constructor({ logger }: ConstructorParameters<typeof actual.VectorCountCache>[0]) {
        super({
          logger,
          redis: {
            set: (...args: any[]) => mockRedisStringSet(...args),
            get: (...args: any[]) => mockRedisStringGet(...args),
            delete: (...args: any[]) => mockRedisStringDelete(...args)
          }
        });
      }
    }
  };
});

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();

  return {
    ...actual,
    getLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: (...args: any[]) => mockLoggerWarn(...args),
      error: vi.fn()
    })
  };
});

describe('VectorDB Controller', () => {
  beforeEach(() => {
    resetVectorMocks();
    global.systemInstanceConfig = createDefaultInstanceConfig();
    setTestProLicense(false);
    withConcurrency.mockReset().mockImplementation(({ fn }) => fn());
    mockVectorInsert.mockReset().mockResolvedValue({ insertIds: ['id_1', 'id_2', 'id_3'] });
    mockVectorDelete.mockReset().mockResolvedValue(undefined);
    mockVectorFullTextRecall.mockReset().mockResolvedValue({ results: [] });
    mockGetVectorCount.mockReset().mockResolvedValue(50);
    mockVectorRefreshCreateTime.mockReset().mockResolvedValue(undefined);
    mockFullTextPrepare.mockReset().mockResolvedValue(undefined);
    mockGetFullTextAdapter.mockReset().mockImplementation(() => ({
      prepare: mockFullTextPrepare
    }));
    mockRedisStringGet.mockReset();
    mockRedisStringSet.mockReset();
    mockRedisStringDelete.mockReset();
    mockRedisStringSet.mockResolvedValue(undefined);
    mockRedisStringDelete.mockResolvedValue(false);
    mockLoggerWarn.mockReset();
    mockGetVectors.mockClear();
  });

  afterEach(async () => {
    await initVectorStore();
    vi.useRealTimers();
  });

  describe('refreshDatasetDataVectorCreateTime', () => {
    it('skips empty lists and deduplicates IDs before bounded batches', async () => {
      await refreshDatasetDataVectorCreateTime({ teamId: 'team', idList: [] });
      expect(mockVectorRefreshCreateTime).not.toHaveBeenCalled();
      const ids = Array.from({ length: 101 }, (_, i) => String(i));
      await refreshDatasetDataVectorCreateTime({ teamId: 'team', idList: [...ids, ids[0]] });
      expect(mockVectorRefreshCreateTime.mock.calls).toEqual([
        [{ teamId: 'team', idList: ids.slice(0, 100) }],
        [{ teamId: 'team', idList: ids.slice(100) }]
      ]);
    });

    it('retries a failed batch and rejects when retries are exhausted', async () => {
      mockVectorRefreshCreateTime.mockRejectedValueOnce(new Error('temporary'));
      await refreshDatasetDataVectorCreateTime({ teamId: 'team', idList: ['1'] });
      expect(mockVectorRefreshCreateTime).toHaveBeenCalledTimes(2);
      mockVectorRefreshCreateTime.mockRejectedValue(new Error('offline'));
      await expect(
        refreshDatasetDataVectorCreateTime({ teamId: 'team', idList: ['2'] })
      ).rejects.toThrow('offline');
    });
  });

  describe('initVectorStore', () => {
    it.each(['pg', 'opengauss', 'oceanbase', 'seekdb', 'mongo'] as const)(
      'initializes %s vector controller and starts non-blocking background full-text index build',
      async (provider) => {
        vi.resetModules();
        vi.doMock('@fastgpt/service/common/vectorDB/constants', () => ({
          ...vectorConstants,
          getVectorType: () => provider
        }));
        vi.doMock('@fastgpt/service/common/vectorDB/opengauss', () => ({
          OpenGaussVectorCtrl: class {
            init = mockVectorInit;
          }
        }));
        let resolvePrepare!: () => void;
        mockFullTextPrepare.mockReturnValueOnce(
          new Promise<void>((resolve) => {
            resolvePrepare = resolve;
          })
        );
        try {
          const { initVectorStore: init } =
            await import('@fastgpt/service/common/vectorDB/controller');
          await init();
          expect(mockVectorInit).toHaveBeenCalledOnce();
          expect(mockGetFullTextAdapter).toHaveBeenCalledExactlyOnceWith(provider);
          expect(mockFullTextPrepare).toHaveBeenCalledOnce();
          expect(mockLoggerWarn).not.toHaveBeenCalled();
          resolvePrepare();
          await Promise.resolve();
        } finally {
          vi.doUnmock('@fastgpt/service/common/vectorDB/constants');
          vi.doUnmock('@fastgpt/service/common/vectorDB/opengauss');
        }
      }
    );

    it('skips background full-text adapter build for milvus', async () => {
      vi.resetModules();
      vi.doMock('@fastgpt/service/common/vectorDB/constants', () => ({
        ...vectorConstants,
        getVectorType: () => 'milvus'
      }));
      try {
        const { initVectorStore: init } =
          await import('@fastgpt/service/common/vectorDB/controller');
        await init();
        expect(mockVectorInit).toHaveBeenCalledOnce();
        expect(mockGetFullTextAdapter).not.toHaveBeenCalled();
      } finally {
        vi.doUnmock('@fastgpt/service/common/vectorDB/constants');
      }
    });

    it('logs background full-text index build errors without failing startup', async () => {
      const error = new Error('extension unavailable');
      mockFullTextPrepare.mockRejectedValueOnce(error);
      await expect(initVectorStore()).resolves.toBeUndefined();
      await vi.waitFor(() =>
        expect(mockLoggerWarn).toHaveBeenCalledWith('Full-text background index build failed', {
          provider: 'pg',
          error
        })
      );
    });

    it('skips background full-text index build when base vector init fails or returns false', async () => {
      mockVectorInit.mockResolvedValueOnce(false);
      await expect(initVectorStore()).resolves.toBeUndefined();
      expect(mockGetFullTextAdapter).not.toHaveBeenCalled();
      expect(mockFullTextPrepare).not.toHaveBeenCalled();

      mockVectorInit.mockRejectedValueOnce(new Error('base init failed'));
      await expect(initVectorStore()).rejects.toThrow('base init failed');
      expect(mockGetFullTextAdapter).not.toHaveBeenCalled();
      expect(mockFullTextPrepare).not.toHaveBeenCalled();
    });
  });

  describe('recallFullTextFromVectorStore', () => {
    const props = {
      teamId: 'team',
      datasetIds: ['dataset'],
      query: 'search term',
      limit: 10,
      forbidCollectionIdList: []
    };

    it('retries transient failures uniformly at controller layer and propagates terminal errors', async () => {
      const hits = { results: [{ id: '1', collectionId: 'col_1', score: 1.5 }] };
      mockVectorFullTextRecall
        .mockRejectedValueOnce(new Error('transient'))
        .mockResolvedValueOnce(hits);

      await expect(recallFullTextFromVectorStore(props)).resolves.toEqual(hits);
      expect(mockVectorFullTextRecall).toHaveBeenCalledTimes(2);
      expect(mockVectorFullTextRecall).toHaveBeenLastCalledWith(props);

      mockVectorFullTextRecall.mockReset().mockRejectedValue(new Error('offline'));
      await expect(recallFullTextFromVectorStore(props)).rejects.toThrow('offline');
      expect(mockVectorFullTextRecall).toHaveBeenCalledTimes(4);
    });
  });

  describe('recallFromVectorStore', () => {
    const props = {
      teamId: 'team',
      datasetIds: ['dataset'],
      vector: [0.1],
      limit: 100,
      hnswEfSearch: 200,
      forbidCollectionIdList: []
    };

    it.each(['mongo', 'pg', 'milvus', 'oceanbase', 'seekdb', 'opengauss'])(
      'applies the same shared limit to the %s provider',
      async (provider) => {
        vi.resetModules();
        vi.doMock('@fastgpt/service/common/vectorDB/constants', () => ({
          ...vectorConstants,
          getVectorType: () => provider
        }));
        vi.doMock('@fastgpt/service/common/vectorDB/opengauss', () => ({
          OpenGaussVectorCtrl: class {
            embRecall = mockVectorEmbRecall;
          }
        }));
        setTestProLicense(true);
        getTestInstanceConfig().vector.vectorRecallConcurrency = 8;
        try {
          const { recallFromVectorStore: recall } =
            await import('@fastgpt/service/common/vectorDB/controller');
          await recall(props);
          expect(withConcurrency).toHaveBeenCalledOnce();
          const options = withConcurrency.mock.calls[0][0];
          expect(options).toMatchObject({
            key: 'vector:recall',
            label: 'vector-recall',
            ttlMs: 30_000,
            renewIntervalMs: 10_000
          });
          expect(options.concurrency()).toBe(8);
          expect(mockVectorEmbRecall).toHaveBeenCalledWith(props);
        } finally {
          vi.doUnmock('@fastgpt/service/common/vectorDB/constants');
          vi.doUnmock('@fastgpt/service/common/vectorDB/opengauss');
        }
      }
    );

    it.each([false, true])(
      'uses configured recall concurrency with Pro license=%s',
      async (isPlus) => {
        setTestProLicense(isPlus);
        getTestInstanceConfig().vector.vectorRecallConcurrency = 8;
        await recallFromVectorStore(props);
        expect(withConcurrency.mock.calls[0][0].concurrency()).toBe(8);
        expect(mockVectorEmbRecall).toHaveBeenCalledOnce();
      }
    );

    it.each([
      { isPlus: false, concurrency: 0 },
      { isPlus: true, concurrency: 0 },
      { isPlus: true, concurrency: undefined }
    ])(
      'bypasses coordination for edition/default configuration %j',
      async ({ isPlus, concurrency }) => {
        setTestProLicense(isPlus);
        getTestInstanceConfig().vector.vectorRecallConcurrency = concurrency ?? 0;
        await recallFromVectorStore(props);
        expect(withConcurrency).toHaveBeenCalledOnce();
        expect(withConcurrency.mock.calls[0][0].concurrency()).toBe(0);
        expect(mockVectorEmbRecall).toHaveBeenCalledOnce();
      }
    );

    it('exposes the latest Admin limit to queued work', async () => {
      setTestProLicense(true);
      getTestInstanceConfig().vector.vectorRecallConcurrency = 4;
      withConcurrency.mockImplementation(async ({ concurrency, fn }) => {
        expect(concurrency()).toBe(4);
        getTestInstanceConfig().vector.vectorRecallConcurrency = 1;
        expect(concurrency()).toBe(1);
        return fn();
      });
      await recallFromVectorStore(props);
      expect(mockVectorEmbRecall).toHaveBeenCalledOnce();
    });

    it.each([
      new RedisLeaseWaitTimeoutError({ key: 'recall', label: 'recall' }),
      new RedisLeaseLostError({ key: 'recall', label: 'recall' }),
      new RedisLeaseAcquireError({ key: 'recall', label: 'recall', cause: new Error('Redis down') })
    ])('does not start or retry recall when coordination fails: $name', async (error) => {
      setTestProLicense(true);
      getTestInstanceConfig().vector.vectorRecallConcurrency = 8;
      withConcurrency.mockRejectedValueOnce(error);
      await expect(recallFromVectorStore(props)).rejects.toBe(error);
      expect(withConcurrency).toHaveBeenCalledOnce();
      expect(mockVectorEmbRecall).not.toHaveBeenCalled();
    });

    it('attributes wait timeout, acquire failure, and mid-execution lease loss to distinct opsPerf stages and error codes', async () => {
      const baseDims = {
        searchMode: 'embedding' as const,
        indexScale: 's_10k' as const,
        usingReRank: false,
        usingExtension: false,
        searchEngine: 'pg' as const
      };

      // 1. Wait timeout before entering provider -> vectorLeaseWait failed + VECTOR_LEASE_TIMEOUT
      resetOpsPerfBufferForTest();
      const timeoutErr = new RedisLeaseWaitTimeoutError({ key: 'vector:recall', label: 'recall' });
      withConcurrency.mockRejectedValueOnce(timeoutErr);
      await expect(
        withPerfContext({ domain: 'dataset.search', force: true, dims: baseDims }, () =>
          recallFromVectorStore(props)
        )
      ).rejects.toBe(timeoutErr);
      let ev = getOpsPerfBufferSnapshotForTest().events[0];
      expect(ev?.errorCode).toBe('VECTOR_LEASE_TIMEOUT');
      expect(ev?.stages.vectorLeaseWait?.callCount).toBe(1);
      expect(ev?.stages.vectorLeaseWait?.errorCount).toBe(1);
      expect(ev?.stages.vectorRecall).toBeUndefined();

      // 2. Acquire failure before entering provider -> vectorLeaseWait failed + VECTOR_LEASE_ACQUIRE_ERROR
      resetOpsPerfBufferForTest();
      const acquireErr = new RedisLeaseAcquireError({
        key: 'vector:recall',
        label: 'recall',
        cause: new Error('ECONNREFUSED')
      });
      withConcurrency.mockRejectedValueOnce(acquireErr);
      await expect(
        withPerfContext({ domain: 'dataset.search', force: true, dims: baseDims }, () =>
          recallFromVectorStore(props)
        )
      ).rejects.toBe(acquireErr);
      ev = getOpsPerfBufferSnapshotForTest().events[0];
      expect(ev?.errorCode).toBe('VECTOR_LEASE_ACQUIRE_ERROR');
      expect(ev?.stages.vectorLeaseWait?.callCount).toBe(1);
      expect(ev?.stages.vectorLeaseWait?.errorCount).toBe(1);
      expect(ev?.stages.vectorRecall).toBeUndefined();

      // 3. Renewal lost during/after provider execution -> vectorLeaseWait stays clean (1 call, wait only),
      //    vectorRecall fails, and errorCode is VECTOR_LEASE_LOST (not VECTOR_LEASE_TIMEOUT)
      resetOpsPerfBufferForTest();
      const lostErr = new RedisLeaseLostError({ key: 'vector:recall', label: 'recall' });
      withConcurrency.mockImplementationOnce(async ({ fn }) => {
        const result = await fn({
          signal: new AbortController().signal,
          assertValid: () => {
            throw lostErr;
          }
        });
        return result;
      });
      mockVectorEmbRecall.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { results: [] };
      });
      await expect(
        withPerfContext({ domain: 'dataset.search', force: true, dims: baseDims }, () =>
          recallFromVectorStore(props)
        )
      ).rejects.toBe(lostErr);
      ev = getOpsPerfBufferSnapshotForTest().events[0];
      expect(ev?.errorCode).toBe('VECTOR_LEASE_LOST');
      expect(ev?.stages.vectorLeaseWait?.callCount).toBe(1);
      expect(ev?.stages.vectorLeaseWait?.errorCount).toBeUndefined();
      expect(ev?.stages.vectorLeaseWait?.ms).toBeLessThan(20);
      expect(ev?.stages.vectorRecall?.callCount).toBe(1);
      expect(ev?.stages.vectorRecall?.errorCount).toBe(1);
      expect(ev?.stages.vectorRecall?.ms).toBeGreaterThanOrEqual(20);
    });

    it('lets the actually thrown parallel branch determine final errorCode when fullText and vector lease both fail', async () => {
      const baseDims = {
        searchMode: 'mixedRecall' as const,
        indexScale: 's_10k' as const,
        usingReRank: false,
        usingExtension: false,
        searchEngine: 'pg' as const
      };

      // Case A: vector lease acquire fails BEFORE withPerfContext settles, while fullTextRecall's error is what
      // actually rejects Promise.all -> BOTH stages record errorCount=1 and FULLTEXT_RECALL_ERROR wins
      resetOpsPerfBufferForTest();
      const acquireErrA = new RedisLeaseAcquireError({
        key: 'vector:recall',
        label: 'recall',
        cause: new Error('Redis down')
      });
      const fullTextErrA = new Error('Mongo fulltext failure');
      withConcurrency.mockRejectedValueOnce(acquireErrA);
      await expect(
        withPerfContext({ domain: 'dataset.search', force: true, dims: baseDims }, async () => {
          const vectorBranch = recallFromVectorStore(props);
          void vectorBranch.catch(() => {});
          const fullTextBranch = trackDatasetSearchStage('fullTextRecall', async () => {
            // Let vectorBranch enter its lease catch first, then reject with fullTextErrA as the Promise.all winner
            await Promise.resolve();
            throw fullTextErrA;
          });
          await Promise.all([fullTextBranch, vectorBranch.catch(() => {})]);
        })
      ).rejects.toBe(fullTextErrA);
      let ev = getOpsPerfBufferSnapshotForTest().events[0];
      expect(ev?.errorCode).toBe('FULLTEXT_RECALL_ERROR');
      expect(ev?.stages.vectorLeaseWait?.errorCount).toBe(1);
      expect(ev?.stages.fullTextRecall?.errorCount).toBe(1);

      // Case B: lease acquire fails before fullTextRecall in the same turn -> VECTOR_LEASE_ACQUIRE_ERROR wins,
      // even when both reject synchronously in Promise.all
      resetOpsPerfBufferForTest();
      const acquireErrB = new RedisLeaseAcquireError({
        key: 'vector:recall',
        label: 'recall',
        cause: new Error('Redis down')
      });
      const fullTextErrB = new Error('Mongo fulltext failure');
      withConcurrency.mockRejectedValueOnce(acquireErrB);
      await expect(
        withPerfContext({ domain: 'dataset.search', force: true, dims: baseDims }, async () => {
          const vectorBranch = recallFromVectorStore(props);
          const fullTextBranch = trackDatasetSearchStage('fullTextRecall', async () => {
            await vectorBranch.catch(() => {});
            throw fullTextErrB;
          });
          void fullTextBranch.catch(() => {});
          await Promise.all([vectorBranch, fullTextBranch]);
        })
      ).rejects.toBe(acquireErrB);
      ev = getOpsPerfBufferSnapshotForTest().events[0];
      expect(ev?.errorCode).toBe('VECTOR_LEASE_ACQUIRE_ERROR');
      expect(ev?.stages.vectorLeaseWait?.errorCount).toBe(1);
    });

    it('reacquires shared capacity for every database retry', async () => {
      vi.useFakeTimers();
      setTestProLicense(true);
      getTestInstanceConfig().vector.vectorRecallConcurrency = 8;
      mockVectorEmbRecall.mockRejectedValueOnce(new Error('temporary database failure'));
      const result = recallFromVectorStore(props);
      await vi.advanceTimersByTimeAsync(500);
      await expect(result).resolves.toHaveProperty('results');
      expect(withConcurrency).toHaveBeenCalledTimes(2);
      expect(mockVectorEmbRecall).toHaveBeenCalledTimes(2);
    });

    it.each([
      new RedisLeaseWaitTimeoutError({ key: 'recall', label: 'recall' }),
      new RedisLeaseLostError({ key: 'recall', label: 'recall' }),
      new RedisLeaseAcquireError({ key: 'recall', label: 'recall', cause: new Error('Redis down') })
    ])('does not retry lease coordination errors: $name', async (error) => {
      mockVectorEmbRecall.mockRejectedValueOnce(error);

      await expect(
        recallFromVectorStore({
          teamId: 'team',
          datasetIds: ['dataset'],
          vector: [0.1],
          limit: 100,
          hnswEfSearch: 200,
          forbidCollectionIdList: []
        })
      ).rejects.toBe(error);
      expect(mockVectorEmbRecall).toHaveBeenCalledOnce();
    });

    it('continues retrying transient vector database errors', async () => {
      mockVectorEmbRecall.mockRejectedValueOnce(new Error('temporary database failure'));

      await expect(
        recallFromVectorStore({
          teamId: 'team',
          datasetIds: ['dataset'],
          vector: [0.1],
          limit: 100,
          hnswEfSearch: 200,
          forbidCollectionIdList: []
        })
      ).resolves.toHaveProperty('results');
      expect(mockVectorEmbRecall).toHaveBeenCalledTimes(2);
    });

    it('should call Vector.embRecall with correct props', async () => {
      const props = {
        teamId: 'team_123',
        datasetIds: ['dataset_1', 'dataset_2'],
        vector: [0.1, 0.2, 0.3],
        limit: 10,
        hnswEfSearch: 200,
        forbidCollectionIdList: ['col_forbidden']
      };

      const result = await recallFromVectorStore(props);

      expect(mockVectorEmbRecall).toHaveBeenCalledWith(props);
      expect(result).toEqual({
        results: [
          { id: '1', collectionId: 'col_1', score: 0.95 },
          { id: '2', collectionId: 'col_2', score: 0.85 }
        ]
      });
    });

    it('should handle filterCollectionIdList', async () => {
      const props = {
        teamId: 'team_123',
        datasetIds: ['dataset_1'],
        vector: [0.1, 0.2],
        limit: 5,
        hnswEfSearch: 200,
        forbidCollectionIdList: [],
        filterCollectionIdList: ['col_1', 'col_2']
      };

      await recallFromVectorStore(props);

      expect(mockVectorEmbRecall).toHaveBeenCalledWith(props);
    });
  });

  describe('getVectorDataByTime', () => {
    it('should call Vector.getVectorDataByTime with correct date range', async () => {
      const start = new Date('2024-01-01');
      const end = new Date('2024-01-31');

      const result = await getVectorDataByTime(start, end);

      expect(mockGetVectorDataByTime).toHaveBeenCalledWith(start, end);
      expect(result).toEqual([
        { id: '1', teamId: 'team_1', datasetId: 'dataset_1' },
        { id: '2', teamId: 'team_1', datasetId: 'dataset_2' }
      ]);
    });
  });

  describe('getVectorCountByTeamId', () => {
    it('should return cached count if available', async () => {
      mockRedisStringGet.mockResolvedValue('150');

      const result = await getVectorCountByTeamId('team_123');

      expect(result).toBe(150);
      expect(mockGetVectorCount).not.toHaveBeenCalled();
    });

    it('should fetch from Vector and cache if no cache exists', async () => {
      mockRedisStringGet.mockResolvedValue(null);
      mockGetVectorCount.mockResolvedValue(200);

      const result = await getVectorCountByTeamId('team_456');

      expect(result).toBe(200);
      expect(mockGetVectorCount).toHaveBeenCalledWith({ teamId: 'team_456' });
    });

    it('should handle undefined cache value', async () => {
      mockRedisStringGet.mockResolvedValue(undefined);
      mockGetVectorCount.mockResolvedValue(50);

      const result = await getVectorCountByTeamId('team_789');

      expect(result).toBe(50);
      expect(mockGetVectorCount).toHaveBeenCalledWith({ teamId: 'team_789' });
    });

    it('should fallback to Vector count when cache read fails', async () => {
      mockRedisStringGet.mockRejectedValueOnce(new Error('redis down'));
      mockGetVectorCount.mockResolvedValue(200);

      const result = await getVectorCountByTeamId('team_456');

      expect(result).toBe(200);
      expect(mockGetVectorCount).toHaveBeenCalledWith({ teamId: 'team_456' });
      expect(mockLoggerWarn).toHaveBeenCalledWith('Failed to get team vector count cache', {
        teamId: 'team_456',
        error: expect.any(Error)
      });
    });

    it('should fallback to Vector count when cache read times out', async () => {
      vi.useFakeTimers();
      mockRedisStringGet.mockReturnValueOnce(new Promise(() => {}));
      mockGetVectorCount.mockResolvedValue(120);

      const resultPromise = getVectorCountByTeamId('team_timeout');

      await vi.advanceTimersByTimeAsync(3000);

      await expect(resultPromise).resolves.toBe(120);
      expect(mockGetVectorCount).toHaveBeenCalledWith({ teamId: 'team_timeout' });
      expect(mockLoggerWarn).toHaveBeenCalledWith('Failed to get team vector count cache', {
        teamId: 'team_timeout',
        error: expect.any(Error)
      });
    });

    it('should not block count result when cache write times out', async () => {
      vi.useFakeTimers();
      mockRedisStringGet.mockResolvedValue(null);
      mockGetVectorCount.mockResolvedValue(300);
      mockRedisStringSet.mockReturnValueOnce(new Promise(() => {}));

      const result = await getVectorCountByTeamId('team_set_timeout');

      expect(result).toBe(300);
      expect(mockGetVectorCount).toHaveBeenCalledWith({ teamId: 'team_set_timeout' });
      expect(mockRedisStringSet).toHaveBeenCalledWith({
        key: 'cache:team_vector_count:team_set_timeout',
        value: '300',
        ttlMs: 1_800_000
      });

      await vi.advanceTimersByTimeAsync(3000);

      expect(mockLoggerWarn).toHaveBeenCalledWith('Failed to set team vector count cache', {
        teamId: 'team_set_timeout',
        error: expect.any(Error)
      });
    });
  });

  describe('getVectorCount', () => {
    it('keeps startup count notifications available to independently loaded route modules', async () => {
      const onDatasetCounted = vi.fn(async () => {});
      await initVectorStore({ onDatasetCounted });

      // Next 的 instrumentation 和 API bundle 分别加载模块，但必须使用同一进程级回调。
      vi.resetModules();
      const routeController = await import('@fastgpt/service/common/vectorDB/controller');
      await expect(
        routeController.getVectorCount({ teamId: 'team', datasetId: 'dataset' })
      ).resolves.toBe(50);
      await vi.waitFor(() =>
        expect(onDatasetCounted).toHaveBeenCalledExactlyOnceWith({
          teamId: 'team',
          datasetId: 'dataset',
          rows: 50
        })
      );
    });

    it('notifies fresh dataset counts once, excluding cache hits, team and collection totals', async () => {
      const onDatasetCounted = vi.fn(async () => {});
      await initVectorStore({ onDatasetCounted });
      await getVectorCount({ teamId: 'team', datasetId: 'dataset' });
      await vi.waitFor(() =>
        expect(onDatasetCounted).toHaveBeenCalledExactlyOnceWith({
          teamId: 'team',
          datasetId: 'dataset',
          rows: 50
        })
      );
      mockRedisStringGet.mockResolvedValue('50');
      await getVectorCount({ teamId: 'team', datasetId: 'dataset' });
      await getVectorCountByTeamId('team');
      await getVectorCount({ teamId: 'team', datasetId: 'dataset', collectionId: 'file' });
      expect(onDatasetCounted).toHaveBeenCalledOnce();
    });

    it('allows migration scans to refresh a cache hit without sending unfenced notifications', async () => {
      const onDatasetCounted = vi.fn(async () => {});
      await initVectorStore({ onDatasetCounted });
      mockRedisStringGet.mockResolvedValue('10');
      await expect(
        getVectorCount(
          { teamId: 'team', datasetId: 'dataset' },
          {
            refresh: true,
            notifyDatasetCounted: false
          }
        )
      ).resolves.toBe(50);
      expect(mockGetVectorCount).toHaveBeenCalledOnce();
      expect(onDatasetCounted).not.toHaveBeenCalled();
    });

    it('coalesces concurrent cache misses into one database count and recovers after failure', async () => {
      let resolveCount!: (count: number) => void;
      mockGetVectorCount.mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            resolveCount = resolve;
          })
      );
      const scope = { teamId: 'team', datasetId: 'dataset' };
      const results = Array.from({ length: 20 }, () => getVectorCount(scope));
      await vi.waitFor(() => expect(mockGetVectorCount).toHaveBeenCalledOnce());
      resolveCount(40);
      expect(await Promise.all(results)).toEqual(Array(20).fill(40));
      mockGetVectorCount.mockRejectedValueOnce(new Error('database down'));
      await expect(getVectorCount(scope)).rejects.toThrow('database down');
      await expect(getVectorCount(scope)).resolves.toBe(50);
    });

    it('keeps successful counts when the queue hook rejects or times out', async () => {
      const onDatasetCounted = vi.fn(async () => {
        throw new Error('MQ unavailable');
      });
      await initVectorStore({ onDatasetCounted });
      await expect(getVectorCount({ teamId: 'team', datasetId: 'dataset' })).resolves.toBe(50);
      await vi.waitFor(() =>
        expect(mockLoggerWarn).toHaveBeenCalledWith(
          'Dataset vector count notification failed',
          expect.objectContaining({ datasetId: 'dataset' })
        )
      );
      vi.useFakeTimers();
      onDatasetCounted.mockImplementation(() => new Promise(() => {}));
      mockLoggerWarn.mockClear();
      await expect(getVectorCount({ teamId: 'team', datasetId: 'dataset' })).resolves.toBe(50);
      await vi.advanceTimersByTimeAsync(3000);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        'Dataset vector count notification failed',
        expect.anything()
      );
    });

    it.each(['77', '0'])(
      'returns a cached dataset count (%s) without querying vectors',
      async (cached) => {
        mockRedisStringGet.mockResolvedValue(cached);
        await expect(getVectorCount({ teamId: 'team_1', datasetId: 'dataset_1' })).resolves.toBe(
          Number(cached)
        );
        expect(mockRedisStringGet).toHaveBeenCalledWith(
          'cache:dataset_vector_count:team_1:dataset_1'
        );
        expect(mockGetVectorCount).not.toHaveBeenCalled();
      }
    );

    it('fills only the requested dataset cache after a miss and propagates count failures', async () => {
      mockRedisStringGet.mockResolvedValue(null);
      mockGetVectorCount.mockResolvedValueOnce(12);
      const scope = { teamId: 'team_1', datasetId: 'dataset_1' };
      await expect(getVectorCount(scope)).resolves.toBe(12);
      expect(mockGetVectorCount).toHaveBeenCalledExactlyOnceWith(scope);
      expect(mockRedisStringSet).toHaveBeenCalledWith({
        key: 'cache:dataset_vector_count:team_1:dataset_1',
        value: '12',
        ttlMs: 1_800_000
      });
      mockRedisStringSet.mockClear();
      mockGetVectorCount.mockRejectedValueOnce(new Error('database unavailable'));
      await expect(getVectorCount(scope)).rejects.toThrow('database unavailable');
      expect(mockRedisStringSet).not.toHaveBeenCalled();
    });

    it.each([
      {},
      { datasetId: 'dataset_1' },
      { teamId: 'team_1', datasetId: 'dataset_1', collectionId: 'collection_1' }
    ])('queries narrower or unscoped counts directly (%j)', async (props) => {
      await expect(getVectorCount(props)).resolves.toBe(50);
      expect(mockGetVectorCount).toHaveBeenCalledWith(props);
      expect(mockRedisStringGet).not.toHaveBeenCalled();
      expect(mockRedisStringSet).not.toHaveBeenCalled();
    });

    it('shares the original team cache when no dataset filter is supplied', async () => {
      mockRedisStringGet.mockResolvedValue('66');
      await expect(getVectorCount({ teamId: 'team_1' })).resolves.toBe(66);
      expect(mockRedisStringGet).toHaveBeenCalledWith('cache:team_vector_count:team_1');
      expect(mockGetVectorCount).not.toHaveBeenCalled();
    });
  });

  describe('insertDatasetDataVector', () => {
    const mockModel = {
      model: 'text-embedding-ada-002',
      name: 'text-embedding-ada-002',
      pricing: { unitPrice: 0 },
      maxToken: 8192,
      weight: 100,
      defaultToken: 512,
      dbConfig: {},
      queryExtensionModel: ''
    };

    it('should generate embeddings and insert vectors', async () => {
      const mockVectors = [
        [0.1, 0.2],
        [0.3, 0.4]
      ];
      mockGetVectors.mockResolvedValue({
        tokens: 100,
        vectors: mockVectors
      });
      mockVectorInsert.mockResolvedValue({
        insertIds: ['id_1', 'id_2']
      });

      const result = await insertDatasetDataVector({
        teamId: 'team_123',
        datasetId: 'dataset_456',
        collectionId: 'col_789',
        inputs: ['hello world', 'test text'],
        model: mockModel as any
      });

      expect(mockGetVectors).toHaveBeenCalledWith({
        model: mockModel,
        inputs: [
          {
            type: 'text',
            input: 'hello world'
          },
          {
            type: 'text',
            input: 'test text'
          }
        ],
        type: 'db'
      });
      expect(mockVectorInsert).toHaveBeenCalledWith({
        teamId: 'team_123',
        datasetId: 'dataset_456',
        collectionId: 'col_789',
        vectors: mockVectors
      });
      expect(result).toEqual({
        tokens: 100,
        insertIds: ['id_1', 'id_2']
      });
    });

    it('should pass explicit image inputs to embedding generation', async () => {
      const mockVectors = [[0.1, 0.2]];
      mockGetVectors.mockResolvedValue({
        tokens: 1,
        vectors: mockVectors
      });
      mockVectorInsert.mockResolvedValue({
        insertIds: ['image_id']
      });

      const result = await insertDatasetDataVector({
        teamId: 'team_123',
        datasetId: 'dataset_456',
        collectionId: 'col_789',
        inputs: [
          {
            type: 'image',
            input: 'data:image/png;base64,image'
          }
        ],
        model: mockModel as any
      });

      expect(mockGetVectors).toHaveBeenCalledWith({
        model: mockModel,
        inputs: [
          {
            type: 'image',
            input: 'data:image/png;base64,image'
          }
        ],
        type: 'db'
      });
      expect(mockVectorInsert).toHaveBeenCalledWith({
        teamId: 'team_123',
        datasetId: 'dataset_456',
        collectionId: 'col_789',
        vectors: mockVectors
      });
      expect(result).toEqual({
        tokens: 1,
        insertIds: ['image_id']
      });
    });

    it('should invalidate team vector cache after insert', async () => {
      mockGetVectors.mockResolvedValue({
        tokens: 50,
        vectors: [[0.1]]
      });
      mockVectorInsert.mockResolvedValue({
        insertIds: ['id_1']
      });

      await insertDatasetDataVector({
        teamId: 'team_abc',
        datasetId: 'dataset_def',
        collectionId: 'col_ghi',
        inputs: ['single input'],
        model: mockModel as any
      });

      expect(mockRedisStringDelete).toHaveBeenCalledWith('cache:team_vector_count:team_abc');
      expect(mockRedisStringDelete).toHaveBeenCalledWith(
        'cache:dataset_vector_count:team_abc:dataset_def'
      );
    });

    it('should return insert result when team vector cache invalidation fails', async () => {
      mockGetVectors.mockResolvedValue({
        tokens: 50,
        vectors: [[0.1]]
      });
      mockVectorInsert.mockResolvedValue({
        insertIds: ['id_1']
      });
      mockRedisStringDelete.mockRejectedValueOnce(new Error('redis down'));

      const result = await insertDatasetDataVector({
        teamId: 'team_abc',
        datasetId: 'dataset_def',
        collectionId: 'col_ghi',
        inputs: ['single input'],
        model: mockModel as any
      });

      expect(result).toEqual({
        tokens: 50,
        insertIds: ['id_1']
      });
      expect(mockRedisStringDelete).toHaveBeenCalledWith('cache:team_vector_count:team_abc');
      expect(mockLoggerWarn).toHaveBeenCalledWith('Failed to invalidate team vector count cache', {
        teamId: 'team_abc',
        error: expect.any(Error)
      });
    });

    it('should return insert result when team vector cache invalidation times out', async () => {
      vi.useFakeTimers();
      mockGetVectors.mockResolvedValue({
        tokens: 50,
        vectors: [[0.1]]
      });
      mockVectorInsert.mockResolvedValue({
        insertIds: ['id_1']
      });
      mockRedisStringDelete.mockReturnValueOnce(new Promise(() => {}));

      const resultPromise = insertDatasetDataVector({
        teamId: 'team_abc',
        datasetId: 'dataset_def',
        collectionId: 'col_ghi',
        inputs: ['single input'],
        model: mockModel as any
      });

      await vi.advanceTimersByTimeAsync(3000);

      await expect(resultPromise).resolves.toEqual({
        tokens: 50,
        insertIds: ['id_1']
      });
      expect(mockRedisStringDelete).toHaveBeenCalledWith('cache:team_vector_count:team_abc');
      expect(mockLoggerWarn).toHaveBeenCalledWith('Failed to invalidate team vector count cache', {
        teamId: 'team_abc',
        error: expect.any(Error)
      });
    });

    it('should handle empty inputs', async () => {
      const result = await insertDatasetDataVector({
        teamId: 'team_123',
        datasetId: 'dataset_456',
        collectionId: 'col_789',
        inputs: [],
        model: mockModel as any
      });

      expect(result).toEqual({
        tokens: 0,
        insertIds: []
      });
      expect(mockGetVectors).not.toHaveBeenCalled();
      expect(mockVectorInsert).not.toHaveBeenCalled();
      expect(mockRedisStringDelete).not.toHaveBeenCalled();
    });

    /**
     * 被测函数名: insertDatasetDataVector
     * 被测函数等级: 3-High
     * 单测函数功能描述: 确认 texts 通过 ...props 透传到 Vector.insert
     * 单测函数测试思路(正常场景):
     * 1、(全文文本透传) mock Vector.insert;调用 insertDatasetDataVector({inputs, texts, ...})
     *    期望: Vector.insert 收到 texts(TC-9.1)
     */
    it('TC-9.1 forwards texts to Vector.insert', async () => {
      const mockVectors = [[0.1, 0.2]];
      mockGetVectors.mockResolvedValue({
        tokens: 10,
        vectors: mockVectors
      });
      mockVectorInsert.mockResolvedValue({
        insertIds: ['id_1']
      });

      const result = await insertDatasetDataVector({
        teamId: 'team_123',
        datasetId: 'dataset_456',
        collectionId: 'col_789',
        inputs: ['hello'],
        texts: ['hello'],
        model: mockModel as any
      });

      expect(mockVectorInsert).toHaveBeenCalledWith({
        teamId: 'team_123',
        datasetId: 'dataset_456',
        collectionId: 'col_789',
        vectors: mockVectors,
        texts: ['hello']
      });
      expect(result).toEqual({
        tokens: 10,
        insertIds: ['id_1']
      });
    });
  });

  describe('deleteDatasetDataVector', () => {
    it('invalidates the team and each affected dataset once after a batch deletion', async () => {
      await deleteDatasetDataVector({ teamId: 'team_1', datasetIds: ['a', 'b', 'a'] });
      expect(mockRedisStringDelete.mock.calls.map(([key]) => key).sort()).toEqual([
        'cache:dataset_vector_count:team_1:a',
        'cache:dataset_vector_count:team_1:b',
        'cache:team_vector_count:team_1'
      ]);
    });

    it.each(['insert', 'delete'])('keeps cached counts if a vector %s fails', async (operation) => {
      vi.useFakeTimers();
      const error = new Error('database unavailable');
      mockVectorInsert.mockRejectedValue(error);
      mockVectorDelete.mockRejectedValue(error);
      mockGetVectors.mockResolvedValue({ vectors: [[0.1]], tokens: 1 });
      const pending =
        operation === 'insert'
          ? insertDatasetDataVector({
              teamId: 't',
              datasetId: 'a',
              collectionId: 'c',
              model: {} as any,
              inputs: ['text']
            })
          : deleteDatasetDataVector({ teamId: 't', datasetId: 'a', id: '1' });
      const rejected = expect(pending).rejects.toThrow(error);
      await vi.advanceTimersByTimeAsync(2000);
      await rejected;
      expect(mockRedisStringDelete).not.toHaveBeenCalled();
    });

    it('should delete by single id', async () => {
      const props = {
        teamId: 'team_123',
        id: 'vector_id_1'
      };

      await deleteDatasetDataVector({ datasetId: 'dataset_456', ...props });

      expect(mockVectorDelete).toHaveBeenCalledWith(props);
    });

    it('should delete by datasetIds', async () => {
      const props = {
        teamId: 'team_123',
        datasetIds: ['dataset_1', 'dataset_2']
      };

      await deleteDatasetDataVector(props);

      expect(mockVectorDelete).toHaveBeenCalledWith(props);
    });

    it('should delete by datasetIds and collectionIds', async () => {
      const props = {
        teamId: 'team_123',
        datasetIds: ['dataset_1'],
        collectionIds: ['col_1', 'col_2']
      };

      await deleteDatasetDataVector(props);

      expect(mockVectorDelete).toHaveBeenCalledWith(props);
    });

    it('should delete by idList', async () => {
      const props = {
        teamId: 'team_123',
        idList: ['id_1', 'id_2', 'id_3']
      };

      await deleteDatasetDataVector({ datasetId: 'dataset_456', ...props });

      expect(mockVectorDelete).toHaveBeenCalledWith(props);
    });

    it('should call delete and return result', async () => {
      mockVectorDelete.mockResolvedValue({ deletedCount: 5 });

      const props = {
        teamId: 'team_cache_test',
        id: 'some_id'
      };

      const result = await deleteDatasetDataVector({ datasetId: 'dataset_456', ...props });

      expect(mockVectorDelete).toHaveBeenCalledWith(props);
      expect(result).toEqual({ deletedCount: 5 });
      expect(mockRedisStringDelete).toHaveBeenCalledWith('cache:team_vector_count:team_cache_test');
    });

    it('should return delete result when team vector cache invalidation fails', async () => {
      mockVectorDelete.mockResolvedValue({ deletedCount: 5 });
      mockRedisStringDelete.mockRejectedValueOnce(new Error('redis down'));

      const props = {
        teamId: 'team_cache_test',
        id: 'some_id'
      };

      const result = await deleteDatasetDataVector({ datasetId: 'dataset_456', ...props });

      expect(mockVectorDelete).toHaveBeenCalledWith(props);
      expect(result).toEqual({ deletedCount: 5 });
      expect(mockRedisStringDelete).toHaveBeenCalledWith('cache:team_vector_count:team_cache_test');
      expect(mockLoggerWarn).toHaveBeenCalledWith('Failed to invalidate team vector count cache', {
        teamId: 'team_cache_test',
        error: expect.any(Error)
      });
    });

    it('should return delete result when team vector cache invalidation times out', async () => {
      vi.useFakeTimers();
      mockVectorDelete.mockResolvedValue({ deletedCount: 5 });
      mockRedisStringDelete.mockReturnValueOnce(new Promise(() => {}));

      const props = {
        teamId: 'team_cache_test',
        id: 'some_id'
      };

      const resultPromise = deleteDatasetDataVector({ datasetId: 'dataset_456', ...props });

      await vi.advanceTimersByTimeAsync(3000);

      await expect(resultPromise).resolves.toEqual({ deletedCount: 5 });
      expect(mockVectorDelete).toHaveBeenCalledWith(props);
      expect(mockRedisStringDelete).toHaveBeenCalledWith('cache:team_vector_count:team_cache_test');
      expect(mockLoggerWarn).toHaveBeenCalledWith('Failed to invalidate team vector count cache', {
        teamId: 'team_cache_test',
        error: expect.any(Error)
      });
    });
  });
});
