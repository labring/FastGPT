import { afterEach, describe, expect, it, vi } from 'vitest';
import * as indexSync from '@fastgpt/dal/db/mongo/indexSync';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationFailureInput } from '@fastgpt/global/migration/schema';
import { connectionLogMongo, connectionMongo } from '@fastgpt/service/common/mongo';
import {
  createMongoIndexCleanupMigration,
  type DeprecatedMongoIndexMigrationEntry
} from '@/migration/mongoIndexCleanup';
import type { SystemMigrationContext } from '@/migration/registry';

const createMigrationContext = (abortController = new AbortController()) => {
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
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  };
  return { context, abortController, reportFailedRecords, reportProgress, fail };
};

const uniqueColName = (prefix: string) =>
  `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;

describe('migration/mongoIndexCleanup (createMongoIndexCleanupMigration)', () => {
  const createdMainCols: string[] = [];
  const createdLogCols: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const name of createdMainCols.splice(0)) {
      await connectionMongo.connection.db?.dropCollection(name).catch(() => undefined);
    }
    for (const name of createdLogCols.splice(0)) {
      await connectionLogMongo.connection.db?.dropCollection(name).catch(() => undefined);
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

  it('polls until requiredIndexes become ready mid-wait, drops exact match, preserves mismatch, and routes datasource=log to logClient', async () => {
    const mainColName = uniqueColName('mig_cleanup_poll_main');
    const logColName = uniqueColName('mig_cleanup_poll_log');
    createdMainCols.push(mainColName);
    createdLogCols.push(logColName);

    const mainCol = connectionMongo.connection.db!.collection(mainColName);
    const logCol = connectionLogMongo.connection.db!.collection(logColName);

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

    // 模拟轮询期间替代索引在第 2 次检查后建完就绪
    const realHasMatching = indexSync.hasMatchingMongoIndex;
    let checkCount = 0;
    vi.spyOn(indexSync, 'hasMatchingMongoIndex').mockImplementation(async (params) => {
      checkCount += 1;
      if (checkCount === 2) {
        await mainCol.createIndex({ oldField: 1, tenantId: 1 }, { name: 'fg_new_composite' });
      }
      return realHasMatching(params);
    });

    const run = createMongoIndexCleanupMigration({
      entries,
      isCleanupEnabled: () => true,
      pollIntervalMs: 15,
      prerequisiteWaitTimeoutMs: 5_000
    });
    const { context, reportProgress } = createMigrationContext();

    const result = await run(context);

    expect(result).toEqual({
      totalCount: 3,
      droppedCount: 2,
      missingCount: 0,
      skippedCount: 1
    });
    expect(checkCount).toBeGreaterThanOrEqual(2);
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
  });

  it('keeps legacy index and fails with replacementNotReady when requiredIndexes wait times out', async () => {
    const colName = uniqueColName('mig_cleanup_timeout');
    createdMainCols.push(colName);
    const col = connectionMongo.connection.db!.collection(colName);
    await col.createIndex({ oldField: 1 }, { name: 'old_timeout_idx' });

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
      pollIntervalMs: 15,
      prerequisiteWaitTimeoutMs: 40
    });
    const { context, fail } = createMigrationContext();

    await expect(run(context)).rejects.toThrow(/failed to clean up/i);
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

  it('aborts promptly via AbortSignal during prerequisite wait without dropping legacy index', async () => {
    const colName = uniqueColName('mig_cleanup_abort');
    createdMainCols.push(colName);
    const col = connectionMongo.connection.db!.collection(colName);
    await col.createIndex({ oldField: 1 }, { name: 'old_abort_idx' });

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
    const { context } = createMigrationContext(abortController);

    setTimeout(() => abortController.abort(new Error('lease lost')), 25);

    await expect(run(context)).rejects.toThrow('lease lost');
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
