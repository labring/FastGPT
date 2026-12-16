import { afterEach, describe, expect, inject, it, vi } from 'vitest';
import * as indexSync from '@fastgpt/dal/db/mongo/indexSync';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationFailureInput } from '@fastgpt/global/migration/schema';
import mongoose, { connectionMongo } from '@fastgpt/service/common/mongo';
import { connectMongo } from '@fastgpt/service/common/mongo/init';
import {
  createMongoIndexCleanupMigration,
  type DeprecatedMongoIndexMigrationEntry
} from '@/migration/mongoIndexCleanup';
import type { SystemMigrationContext } from '@/migration/registry';

const createMigrationContext = ({
  abortController = new AbortController(),
  onWaitEntered
}: {
  abortController?: AbortController;
  onWaitEntered?: () => void;
} = {}) => {
  const reportFailedRecords = vi.fn(async () => undefined);
  const reportProgress = vi.fn(async () => undefined);
  const fail = vi.fn(async ({ message }: SystemMigrationFailureInput): Promise<never> => {
    throw new Error(message);
  });
  const context: SystemMigrationContext = {
    migrationId: 'test_cleanup_mongo_indexes',
    runId: 'run-test-1',
    signal: abortController.signal,
    getCheckpoint: async () => undefined,
    saveCheckpoint: async () => undefined,
    getFailedRecords: async () => [],
    reportFailedRecords,
    reportProgress,
    assertActive: async () => undefined,
    fail,
    logger: {
      info: vi.fn((message: string) => {
        if (message.includes('Waiting for required replacement MongoDB indexes')) {
          onWaitEntered?.();
        }
      }),
      warn: vi.fn(),
      error: vi.fn()
    }
  };
  return { context, abortController, reportFailedRecords, reportProgress, fail };
};

const uniqueColName = (prefix: string) =>
  `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;

const connectIsolatedLogClient = async () => {
  const baseUrl = new URL(inject('MONGODB_URI'));
  const baseDbName = baseUrl.pathname.replace(/^\//, '') || 'fastgpt';
  baseUrl.pathname = `/${baseDbName}_log_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
  const logClient = new mongoose.Mongoose();
  await connectMongo({ db: logClient, url: baseUrl.toString() });
  return logClient;
};

const createDeferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

describe('migration/mongoIndexCleanup (createMongoIndexCleanupMigration)', () => {
  const createdMainCols: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const name of createdMainCols.splice(0)) {
      await connectionMongo.connection.db?.dropCollection(name).catch(() => undefined);
    }
  });

  it('defers exact match and preserves mismatched custom indexes when MONGO_DEPRECATE_INDEX is disabled', async () => {
    const colName = uniqueColName('mig_cleanup_disabled');
    createdMainCols.push(colName);
    const col = connectionMongo.connection.db!.collection(colName);
    await col.createIndex({ legacyKey: 1 }, { name: 'legacy_idx' });
    // 同名不同定义（模拟客户 DBA 自建索引）
    await col.createIndex({ customerField: 1 }, { name: 'custom_idx', sparse: true });

    const entries: DeprecatedMongoIndexMigrationEntry[] = [
      {
        collectionName: colName,
        datasource: 'main',
        indexName: 'legacy_idx',
        key: { legacyKey: 1 },
        options: {},
        reason: 'deprecated'
      },
      {
        collectionName: colName,
        datasource: 'main',
        indexName: 'custom_idx',
        key: { legacyKey: 1 },
        options: {},
        reason: 'deprecated'
      },
      {
        collectionName: colName,
        datasource: 'main',
        indexName: 'already_gone_idx',
        key: { absentKey: 1 },
        options: {},
        reason: 'deprecated'
      }
    ];

    const run = createMongoIndexCleanupMigration({
      entries,
      isCleanupEnabled: () => false
    });
    const { context, fail } = createMigrationContext();

    await expect(run(context)).rejects.toThrow(/deferred/i);
    expect(fail).toHaveBeenCalledWith(
      expect.objectContaining({
        failedRecords: [
          expect.objectContaining({
            stageKey: 'cleanup',
            data: { collection: colName, indexName: 'legacy_idx', datasource: 'main' }
          })
        ]
      })
    );
    expect(context.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('definition mismatch'),
      expect.objectContaining({ indexName: 'custom_idx' })
    );

    const names = (await col.listIndexes().toArray()).map((idx) => idx.name);
    expect(names).toEqual(expect.arrayContaining(['legacy_idx', 'custom_idx']));
  });

  it('polls until requiredIndexes become ready mid-wait, drops exact match, preserves mismatch, and routes datasource=log to isolated logClient', async () => {
    const mainColName = uniqueColName('mig_cleanup_poll_main');
    const logColName = uniqueColName('mig_cleanup_poll_log');
    createdMainCols.push(mainColName);

    const logClient = await connectIsolatedLogClient();
    try {
      expect(logClient.connection.db!.databaseName).not.toBe(
        connectionMongo.connection.db!.databaseName
      );
      const mainCol = connectionMongo.connection.db!.collection(mainColName);
      const logCol = logClient.connection.db!.collection(logColName);

      await mainCol.createIndex({ oldField: 1 }, { name: 'old_main_idx' });
      await mainCol.createIndex({ customField: 1 }, { name: 'mismatch_idx', unique: true });
      await logCol.createIndex({ oldLogField: 1 }, { name: 'old_log_idx' });

      const entries: DeprecatedMongoIndexMigrationEntry[] = [
        {
          collectionName: mainColName,
          datasource: 'main',
          indexName: 'old_main_idx',
          key: { oldField: 1 },
          options: {},
          requiredIndexes: [{ key: { oldField: 1, tenantId: 1 }, options: {} }],
          reason: 'replaced by composite'
        },
        {
          collectionName: mainColName,
          datasource: 'main',
          indexName: 'mismatch_idx',
          key: { oldField: 1 },
          options: {},
          reason: 'should skip mismatch'
        },
        {
          collectionName: logColName,
          datasource: 'log',
          indexName: 'old_log_idx',
          key: { oldLogField: 1 },
          options: {},
          reason: 'deprecated log index'
        }
      ];

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      let replacementReady = false;
      const realHasMatching = indexSync.hasMatchingMongoIndex;
      const hasMatchingSpy = vi
        .spyOn(indexSync, 'hasMatchingMongoIndex')
        .mockImplementation(async (params) => {
          if (!replacementReady) {
            return false;
          }
          return realHasMatching(params);
        });

      const waitEntered = createDeferred();
      const run = createMongoIndexCleanupMigration({
        entries,
        mainClient: connectionMongo,
        logClient,
        isCleanupEnabled: () => true,
        pollIntervalMs: 1_000,
        prerequisiteWaitTimeoutMs: 5_000
      });
      const { context, reportProgress } = createMigrationContext({
        onWaitEntered: waitEntered.resolve
      });

      let settled = false;
      const runPromise = run(context).finally(() => {
        settled = true;
      });

      await waitEntered.promise;
      expect(hasMatchingSpy).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);

      // 推进到首个轮询间隔前 1ms，尚未再次探测且不能提前结束
      await vi.advanceTimersByTimeAsync(999);
      expect(hasMatchingSpy).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);

      // 真实创建替代索引并放开探测后，推进剩余 1ms 触发下一轮轮询完成清理
      await mainCol.createIndex({ oldField: 1, tenantId: 1 }, { name: 'fg_new_composite' });
      replacementReady = true;
      await vi.advanceTimersByTimeAsync(1);

      const result = await runPromise;
      vi.useRealTimers();

      expect(result).toEqual({
        totalCount: 3,
        droppedCount: 2,
        missingCount: 0,
        skippedCount: 1
      });
      expect(hasMatchingSpy).toHaveBeenCalledTimes(2);
      expect(reportProgress).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'cleanup', status: SystemMigrationStatusEnum.succeeded })
      );
      expect(reportProgress).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'validation', status: SystemMigrationStatusEnum.succeeded })
      );

      const mainNames = (await mainCol.listIndexes().toArray()).map((idx) => idx.name);
      expect(mainNames).not.toContain('old_main_idx');
      expect(mainNames).toEqual(expect.arrayContaining(['fg_new_composite', 'mismatch_idx']));
      const logNames = (await logCol.listIndexes().toArray()).map((idx) => idx.name);
      expect(logNames).not.toContain('old_log_idx');
    } finally {
      vi.useRealTimers();
      await logClient.connection.db?.dropDatabase().catch(() => undefined);
      await logClient.disconnect();
    }
  });

  it('keeps legacy index and fails with replacementNotReady only after prerequisiteWaitTimeoutMs elapses', async () => {
    const colName = uniqueColName('mig_cleanup_timeout');
    createdMainCols.push(colName);
    const col = connectionMongo.connection.db!.collection(colName);
    await col.createIndex({ oldField: 1 }, { name: 'old_timeout_idx' });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const pollSignals = [createDeferred(), createDeferred(), createDeferred()];
    let pollCount = 0;
    const hasMatchingSpy = vi
      .spyOn(indexSync, 'hasMatchingMongoIndex')
      .mockImplementation(async () => {
        pollSignals[pollCount]?.resolve();
        pollCount += 1;
        return false;
      });
    const waitEntered = createDeferred();

    const run = createMongoIndexCleanupMigration({
      entries: [
        {
          collectionName: colName,
          datasource: 'main',
          indexName: 'old_timeout_idx',
          key: { oldField: 1 },
          options: {},
          requiredIndexes: [{ key: { neverBuilt: 1 }, options: {} }],
          reason: 'requires replacement'
        }
      ],
      isCleanupEnabled: () => true,
      pollIntervalMs: 1_000,
      prerequisiteWaitTimeoutMs: 2_500
    });
    const { context, fail } = createMigrationContext({ onWaitEntered: waitEntered.resolve });

    let settled = false;
    const runPromise = run(context);
    const settledProbe = runPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    await waitEntered.promise;
    expect(hasMatchingSpy).toHaveBeenCalledTimes(1);

    // 截止前 1ms（两轮完整轮询 + 499ms）必须继续等待，不能提前超时失败
    await vi.advanceTimersByTimeAsync(1_000);
    await pollSignals[1].promise;
    // 等待当前轮次结束并重新注册下一段 waitAbortable 定时器
    await vi.advanceTimersByTimeAsync(0);
    expect(hasMatchingSpy).toHaveBeenCalledTimes(2);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    await pollSignals[2].promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(hasMatchingSpy).toHaveBeenCalledTimes(3);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(499);
    expect(settled).toBe(false);
    expect(fail).not.toHaveBeenCalled();

    // 到达 2500ms 截止时刻后立即超时失败并保留旧索引
    await vi.advanceTimersByTimeAsync(1);
    await settledProbe;
    await expect(runPromise).rejects.toThrow(/failed to clean up/i);
    vi.useRealTimers();

    expect(fail).toHaveBeenCalledWith(
      expect.objectContaining({
        failedRecords: [
          expect.objectContaining({
            stageKey: 'cleanup',
            data: { collection: colName, indexName: 'old_timeout_idx', datasource: 'main' },
            reason: { message: expect.stringContaining('not ready yet') }
          })
        ]
      })
    );

    const names = (await col.listIndexes().toArray()).map((idx) => idx.name);
    expect(names).toContain('old_timeout_idx');
  });

  it('aborts immediately via AbortSignal while waiting without waiting for next poll tick', async () => {
    const colName = uniqueColName('mig_cleanup_abort');
    createdMainCols.push(colName);
    const col = connectionMongo.connection.db!.collection(colName);
    await col.createIndex({ oldField: 1 }, { name: 'old_abort_idx' });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const hasMatchingSpy = vi.spyOn(indexSync, 'hasMatchingMongoIndex').mockResolvedValue(false);
    const waitEntered = createDeferred();
    const abortController = new AbortController();

    const run = createMongoIndexCleanupMigration({
      entries: [
        {
          collectionName: colName,
          datasource: 'main',
          indexName: 'old_abort_idx',
          key: { oldField: 1 },
          options: {},
          requiredIndexes: [{ key: { stillBuilding: 1 }, options: {} }],
          reason: 'abort mid-wait'
        }
      ],
      isCleanupEnabled: () => true,
      pollIntervalMs: 5_000,
      prerequisiteWaitTimeoutMs: 30_000
    });
    const { context } = createMigrationContext({
      abortController,
      onWaitEntered: waitEntered.resolve
    });

    const runPromise = run(context);
    const rejection = expect(runPromise).rejects.toThrow('lease lost');

    await waitEntered.promise;
    await vi.advanceTimersByTimeAsync(100);
    expect(hasMatchingSpy).toHaveBeenCalledTimes(1);

    // 不推进到下一轮 5000ms 轮询，取消信号必须立即唤醒并拒绝
    abortController.abort(new Error('lease lost'));
    await rejection;
    expect(hasMatchingSpy).toHaveBeenCalledTimes(1);
    vi.useRealTimers();

    const names = (await col.listIndexes().toArray()).map((idx) => idx.name);
    expect(names).toContain('old_abort_idx');
  });

  it('fails validation stage when index still exists after cleanup phase', async () => {
    const colName = uniqueColName('mig_cleanup_val_fail');
    createdMainCols.push(colName);

    // 模拟清理阶段报告 dropped，但阶段 2 复核时旧索引仍存在（如并发重建或未真删）
    vi.spyOn(indexSync, 'dropManagedMongoIndexIfExists')
      .mockResolvedValueOnce({
        collection: colName,
        indexName: 'ghost_idx',
        status: 'dropped',
        reason: 'dry-run match'
      })
      .mockResolvedValueOnce({
        collection: colName,
        indexName: 'ghost_idx',
        status: 'dropped',
        reason: 'dropped'
      })
      .mockResolvedValueOnce({
        collection: colName,
        indexName: 'ghost_idx',
        status: 'dropped',
        reason: 'still exists on validation'
      });

    const run = createMongoIndexCleanupMigration({
      entries: [
        {
          collectionName: colName,
          datasource: 'main',
          indexName: 'ghost_idx',
          key: { oldField: 1 },
          options: {},
          reason: 'validation check'
        }
      ],
      isCleanupEnabled: () => true
    });
    const { context, fail } = createMigrationContext();

    await expect(run(context)).rejects.toThrow(/validation failed/i);
    expect(fail).toHaveBeenCalledWith(
      expect.objectContaining({
        failedRecords: [
          expect.objectContaining({
            stageKey: 'validation',
            data: { collection: colName, indexName: 'ghost_idx', datasource: 'main' },
            reason: { message: expect.stringContaining('still exists') }
          })
        ]
      })
    );
  });
});
