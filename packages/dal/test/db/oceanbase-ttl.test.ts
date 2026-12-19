import { CompiledQuery, sql, type Kysely, type QueryResult } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DEFAULT_OCEANBASE_TTL_LEASE_TTL_MS,
  OceanBaseTtlError,
  OceanBaseTtlScopeSchema,
  createOceanBaseTtlRegistry,
  validateOceanBaseTtlPolicies,
  validateOceanBaseTtlPolicy,
  type OceanBaseTtlPolicy
} from '@fastgpt/dal/db/oceanbase/ttl/types';
import {
  readOceanBaseServerUtcNow,
  runOceanBaseTtlPolicy
} from '@fastgpt/dal/db/oceanbase/ttl/executor';
import {
  createOceanBaseTtlScheduler,
  runOceanBaseTtlCleanup
} from '@fastgpt/dal/db/oceanbase/ttl/runner';
import { coreOceanBaseTtlRegistry } from '@fastgpt/dal/db/oceanbase/ttl/registry';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { RedisLeaseLostError, RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches/lease';
import { createMockOceanBaseKysely, createOceanBaseTestHarness } from '@fastgpt/dal/testing';

const LIVE_OB_URI = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
const REQUIRE_OB = process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';

const createInMemoryLeaseRunner = (opts?: {
  acquireError?: unknown;
  lostOnAssertCall?: number;
}) => {
  const keys: string[] = [];
  let assertCalls = 0;

  return {
    keys,
    leaseCache: {
      withLease: async <T>({
        key,
        fn
      }: {
        key: string;
        fn: (context: { signal: AbortSignal; assertValid: () => void }) => Promise<T>;
      }): Promise<T> => {
        keys.push(key);
        if (opts?.acquireError !== undefined) {
          throw opts.acquireError;
        }
        const abortController = new AbortController();
        return fn({
          signal: abortController.signal,
          assertValid: () => {
            assertCalls += 1;
            if (opts?.lostOnAssertCall !== undefined && assertCalls >= opts.lostOnAssertCall) {
              const err = new RedisLeaseLostError({ key, label: 'test' });
              abortController.abort(err);
              throw err;
            }
          }
        });
      }
    }
  };
};

describe('OceanBase TTL batch cleanup framework (L0 unit)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('validates OceanBaseTtlScopeSchema strictly and ships an empty core registry in WP 2.3a', () => {
    expect(OceanBaseTtlScopeSchema.parse('core')).toBe('core');
    expect(OceanBaseTtlScopeSchema.parse('pro')).toBe('pro');
    expect(OceanBaseTtlScopeSchema.safeParse('invalid').success).toBe(false);
    expect(coreOceanBaseTtlRegistry.size).toBe(0);
    expect(coreOceanBaseTtlRegistry.snapshot()).toEqual([]);
  });

  it('validates TTL policies strictly and prevents duplicate/partial registry mutations', () => {
    const validPolicy: OceanBaseTtlPolicy = {
      id: 'core.tmp_datas',
      table: 'tmp_datas',
      datasource: 'main',
      timeColumn: 'expired_time',
      retention: { mode: 'deadline', graceMs: 1_000 },
      childTables: [
        { table: 'tmp_data_items', foreignKeyColumn: 'tmp_data_id', parentColumn: '_id' }
      ],
      batchSize: 100,
      maxBatchesPerRun: 10,
      maxDurationMs: 5_000,
      batchPauseMs: 0
    };

    expect(() => validateOceanBaseTtlPolicy(validPolicy)).not.toThrow();

    const registry = createOceanBaseTtlRegistry([validPolicy]);
    expect(registry.size).toBe(1);
    expect(registry.has('core.tmp_datas')).toBe(true);
    expect(registry.list({ datasource: 'main' })).toHaveLength(1);
    expect(registry.list({ datasource: 'log' })).toHaveLength(0);

    // Duplicate registration must fail atomically without adding valid sibling.
    const sibling: OceanBaseTtlPolicy = {
      id: 'core.buffer_tts',
      table: 'buffer_tts',
      datasource: 'main',
      timeColumn: 'create_time',
      retention: { mode: 'fixed_retention', retentionMs: 86_400_000 }
    };
    expect(() => registry.registerMany([sibling, validPolicy])).toThrow(OceanBaseTtlError);
    expect(registry.has('core.buffer_tts')).toBe(false);

    const invalidCases: Array<{ label: string; policy: OceanBaseTtlPolicy }> = [
      {
        label: 'invalid policy id',
        policy: { ...validPolicy, id: 'bad id with spaces' }
      },
      {
        label: 'unsafe SQL table identifier',
        policy: { ...validPolicy, table: 'tmp_datas; DROP TABLE x' }
      },
      {
        label: 'unsafe SQL time column',
        policy: { ...validPolicy, timeColumn: 'expired_time--' }
      },
      {
        label: 'unsafe SQL id column',
        policy: { ...validPolicy, idColumn: 'id; SELECT 1' }
      },
      {
        label: 'child table equals parent table',
        policy: {
          ...validPolicy,
          childTables: [{ table: 'tmp_datas', foreignKeyColumn: 'parent_id' }]
        }
      },
      {
        label: 'duplicate child table',
        policy: {
          ...validPolicy,
          childTables: [
            { table: 'tmp_data_items', foreignKeyColumn: 'a_id' },
            { table: 'tmp_data_items', foreignKeyColumn: 'b_id' }
          ]
        }
      },
      {
        label: 'negative graceMs',
        policy: { ...validPolicy, retention: { mode: 'deadline', graceMs: -1 } }
      },
      {
        label: 'zero fixed retentionMs',
        policy: { ...validPolicy, retention: { mode: 'fixed_retention', retentionMs: 0 } }
      },
      {
        label: 'negative defaultRetentionHours',
        policy: {
          ...validPolicy,
          retention: {
            mode: 'dynamic_retention_hours',
            resolveRetentionHours: () => 24,
            defaultRetentionHours: -5
          }
        }
      },
      {
        label: 'batchSize exceeds maximum',
        policy: { ...validPolicy, batchSize: 5_001 }
      },
      {
        label: 'maxBatchesPerRun is zero',
        policy: { ...validPolicy, maxBatchesPerRun: 0 }
      },
      {
        label: 'batchPauseMs is negative',
        policy: { ...validPolicy, batchPauseMs: -10 }
      }
    ];

    for (const testCase of invalidCases) {
      expect(() => validateOceanBaseTtlPolicy(testCase.policy), testCase.label).toThrowError(
        OceanBaseTtlError
      );
    }

    expect(() => validateOceanBaseTtlPolicies([validPolicy, validPolicy])).toThrow(
      OceanBaseTtlError
    );
  });

  it('short-circuits empty registries with zero Redis lease or database calls', async () => {
    const dbCalls: string[] = [];
    const { db } = createMockOceanBaseKysely((query) => {
      dbCalls.push(query.sql);
      return { rows: [] };
    });
    const lease = createInMemoryLeaseRunner();

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const report = await runOceanBaseTtlCleanup({
      scope: 'core',
      policies: coreOceanBaseTtlRegistry,
      leaseCache: lease.leaseCache
    });

    expect(report).toEqual({
      scope: 'core',
      logMode: 'shared',
      datasources: [
        {
          datasource: 'main',
          skippedLeaseUnavailable: false,
          tables: [],
          totalDeletedRows: 0,
          totalChildDeletedRows: 0,
          durationMs: expect.any(Number)
        }
      ],
      totalDeletedRows: 0,
      totalChildDeletedRows: 0
    });
    expect(lease.keys).toEqual([]);
    expect(dbCalls).toEqual([]);
  });

  it('validates lease renewal interval and handles lease unavailable / mid-run lease loss', async () => {
    const { db } = createMockOceanBaseKysely((query) =>
      query.sql.includes('UTC_TIMESTAMP')
        ? { rows: [{ now_utc: new Date('2026-12-19T06:00:00.000Z') }] }
        : { rows: [] }
    );
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const policies: OceanBaseTtlPolicy[] = [
      {
        id: 't1',
        table: 't1',
        datasource: 'main',
        timeColumn: 'expired_time',
        retention: { mode: 'deadline' }
      },
      {
        id: 't2',
        table: 't2',
        datasource: 'main',
        timeColumn: 'expired_time',
        retention: { mode: 'deadline' }
      }
    ];

    await expect(
      runOceanBaseTtlCleanup({
        scope: 'core',
        policies,
        leaseTtlMs: DEFAULT_OCEANBASE_TTL_LEASE_TTL_MS,
        leaseRenewIntervalMs: DEFAULT_OCEANBASE_TTL_LEASE_TTL_MS / 3
      })
    ).rejects.toThrow(OceanBaseTtlError);

    const unavailableLease = createInMemoryLeaseRunner({
      acquireError: new RedisLeaseUnavailableError({ key: 'k', label: 'l' })
    });
    const skippedReport = await runOceanBaseTtlCleanup({
      scope: 'core',
      policies,
      leaseCache: unavailableLease.leaseCache
    });
    expect(skippedReport.datasources[0]?.skippedLeaseUnavailable).toBe(true);
    expect(skippedReport.datasources[0]?.tables).toEqual([]);

    const lostLease = createInMemoryLeaseRunner({ lostOnAssertCall: 2 });
    await expect(
      runOceanBaseTtlCleanup({
        scope: 'core',
        policies,
        leaseCache: lostLease.leaseCache
      })
    ).rejects.toMatchObject({
      reason: 'lease_lost'
    });

    // Mid-batch lease loss inside executor must also propagate without being swallowed by per-table catch.
    const midBatchQueries: string[] = [];
    const { db: midBatchDb } = createMockOceanBaseKysely((query) => {
      midBatchQueries.push(query.sql);
      if (query.sql.includes('UTC_TIMESTAMP')) {
        return { rows: [{ now_utc: new Date('2026-12-19T06:00:00.000Z') }] };
      }
      if (query.sql.startsWith('SELECT `_id` AS `_ttl_id`')) {
        return {
          rows: [{ _ttl_id: createEntityId(), _ttl_time: new Date('2026-12-18T00:00:00.000Z') }]
        };
      }
      return { rows: [] };
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => midBatchDb
    });
    const midBatchLostLease = createInMemoryLeaseRunner({ lostOnAssertCall: 5 });
    await expect(
      runOceanBaseTtlCleanup({
        scope: 'core',
        policies,
        leaseCache: midBatchLostLease.leaseCache
      })
    ).rejects.toMatchObject({
      reason: 'lease_lost'
    });
    expect(midBatchQueries.some((q) => q.toLowerCase().startsWith('delete from'))).toBe(false);
    expect(midBatchQueries.some((q) => q.includes('`t2`'))).toBe(false);
  });

  it('handles dynamic retention hooks, missing tables, and per-table error isolation', async () => {
    const executedSql: string[] = [];
    const { db } = createMockOceanBaseKysely((query) => {
      executedSql.push(query.sql);
      if (query.sql.includes('`missing_table`')) {
        throw Object.assign(new Error("Table 'fastgpt.missing_table' doesn't exist"), {
          code: 'ER_NO_SUCH_TABLE',
          errno: 1146
        });
      }
      if (query.sql.includes('`broken_table`')) {
        throw new Error('simulated query failure');
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const now = new Date('2026-12-19T06:00:00.000Z');
    const policies: OceanBaseTtlPolicy[] = [
      {
        id: 'disabled_null',
        table: 'disabled_null',
        datasource: 'main',
        timeColumn: 'create_time',
        retention: { mode: 'dynamic_retention_hours', resolveRetentionHours: () => null }
      },
      {
        id: 'disabled_zero',
        table: 'disabled_zero',
        datasource: 'main',
        timeColumn: 'create_time',
        retention: { mode: 'dynamic_retention_hours', resolveRetentionHours: () => 0 }
      },
      {
        id: 'invalid_dynamic',
        table: 'invalid_dynamic',
        datasource: 'main',
        timeColumn: 'create_time',
        retention: { mode: 'dynamic_retention_hours', resolveRetentionHours: () => -2 }
      },
      {
        id: 'missing_table',
        table: 'missing_table',
        datasource: 'main',
        timeColumn: 'expired_time',
        retention: { mode: 'deadline' }
      },
      {
        id: 'broken_table',
        table: 'broken_table',
        datasource: 'main',
        timeColumn: 'expired_time',
        retention: { mode: 'deadline' }
      },
      {
        id: 'healthy_dynamic',
        table: 'healthy_dynamic',
        datasource: 'main',
        timeColumn: 'create_time',
        retention: {
          mode: 'dynamic_retention_hours',
          resolveRetentionHours: () => undefined,
          defaultRetentionHours: 24
        }
      }
    ];

    const lease = createInMemoryLeaseRunner();
    const report = await runOceanBaseTtlCleanup({
      scope: 'core',
      policies,
      leaseCache: lease.leaseCache,
      now
    });

    const statuses = Object.fromEntries(
      (report.datasources[0]?.tables ?? []).map((t) => [t.id, t.status])
    );
    expect(statuses).toEqual({
      disabled_null: 'skipped_disabled',
      disabled_zero: 'skipped_disabled',
      invalid_dynamic: 'failed',
      missing_table: 'skipped_missing_table',
      broken_table: 'failed',
      healthy_dynamic: 'completed'
    });
    expect(executedSql.some((s) => s.includes('`disabled_null`'))).toBe(false);
    expect(executedSql.some((s) => s.includes('`disabled_zero`'))).toBe(false);

    const healthy = report.datasources[0]?.tables.find((t) => t.id === 'healthy_dynamic');
    expect(healthy?.cutoff?.toISOString()).toBe('2026-12-18T06:00:00.000Z');
  });

  it('routes main and log policies according to logMode (shared vs separate)', async () => {
    const mainSql: string[] = [];
    const logSql: string[] = [];
    const { db: mainDb } = createMockOceanBaseKysely((q) => {
      mainSql.push(q.sql);
      return { rows: [] };
    });
    const { db: logDb } = createMockOceanBaseKysely((q) => {
      logSql.push(q.sql);
      return { rows: [] };
    });

    const policies: OceanBaseTtlPolicy[] = [
      {
        id: 'main_tbl',
        table: 'main_tbl',
        datasource: 'main',
        timeColumn: 'expired_time',
        retention: { mode: 'deadline' }
      },
      {
        id: 'log_tbl',
        table: 'log_tbl',
        datasource: 'log',
        timeColumn: 'create_time',
        retention: { mode: 'fixed_retention', retentionMs: 3_600_000 }
      }
    ];

    // 1. Shared mode: both main and log policies run on main pool under single lock.
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => mainDb
    });
    const sharedLease = createInMemoryLeaseRunner();
    const sharedReport = await runOceanBaseTtlCleanup({
      scope: 'core',
      policies,
      leaseCache: sharedLease.leaseCache,
      now: new Date('2026-12-19T06:00:00.000Z')
    });
    expect(sharedReport.logMode).toBe('shared');
    expect(sharedLease.keys).toEqual(['ob-ttl-cleanup:core:main']);
    expect(mainSql.some((s) => s.includes('`main_tbl`'))).toBe(true);
    expect(mainSql.some((s) => s.includes('`log_tbl`'))).toBe(true);

    // 2. Separate mode: partitioned across main and log pools with distinct lease keys.
    mainSql.length = 0;
    logSql.length = 0;
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_main',
      logWriteUrl: 'mysql://root@127.0.0.1:2882/fastgpt_log',
      oceanBaseExecutorResolver: ({ datasource }) => (datasource === 'log' ? logDb : mainDb)
    });
    const separateLease = createInMemoryLeaseRunner();
    const separateReport = await runOceanBaseTtlCleanup({
      scope: 'core',
      policies,
      leaseCache: separateLease.leaseCache,
      now: new Date('2026-12-19T06:00:00.000Z')
    });
    expect(separateReport.logMode).toBe('separate');
    expect(separateLease.keys).toEqual(['ob-ttl-cleanup:core:main', 'ob-ttl-cleanup:core:log']);
    expect(mainSql.some((s) => s.includes('`main_tbl`'))).toBe(true);
    expect(mainSql.some((s) => s.includes('`log_tbl`'))).toBe(false);
    expect(logSql.some((s) => s.includes('`log_tbl`'))).toBe(true);
    expect(logSql.some((s) => s.includes('`main_tbl`'))).toBe(false);
  });

  it('prevents overlapping runs, aborts in-flight pauses on stop(), and short-circuits mongo mode in scheduler', async () => {
    const { db } = createMockOceanBaseKysely((query) =>
      query.sql.includes('UTC_TIMESTAMP')
        ? { rows: [{ now_utc: new Date('2026-12-19T06:00:00.000Z') }] }
        : { rows: [] }
    );
    configureDbRuntime({
      dialect: 'mongo',
      mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt'
    });
    const mongoScheduler = createOceanBaseTtlScheduler({
      scope: 'core',
      policies: [
        {
          id: 'p1',
          table: 'p1',
          datasource: 'main',
          timeColumn: 'expired_time',
          retention: { mode: 'deadline' }
        }
      ]
    });
    expect(await mongoScheduler.trigger()).toBeUndefined();

    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    let calls = 0;
    let releaseFirstBatch!: () => void;
    const firstBatchGate = new Promise<void>((resolve) => {
      releaseFirstBatch = resolve;
    });

    const slowLease = {
      withLease: async <T>({
        fn
      }: {
        key: string;
        fn: (context: { signal: AbortSignal; assertValid: () => void }) => Promise<T>;
      }): Promise<T> => {
        calls += 1;
        await firstBatchGate;
        const controller = new AbortController();
        return fn({ signal: controller.signal, assertValid: () => undefined });
      }
    };

    const scheduler = createOceanBaseTtlScheduler({
      scope: 'core',
      policies: [
        {
          id: 'p1',
          table: 'p1',
          datasource: 'main',
          timeColumn: 'expired_time',
          retention: { mode: 'deadline' }
        }
      ],
      leaseCache: slowLease
    });

    const first = scheduler.trigger();
    expect(scheduler.isRunning()).toBe(true);
    const second = await scheduler.trigger();
    expect(second).toBeUndefined();
    expect(calls).toBe(1);

    scheduler.stop();
    releaseFirstBatch();
    const firstReport = await first;
    // stop() 已置位中止信号，runner 在进入表循环前即退出，避免触发无谓的 UTC_TIMESTAMP(3) 或下一数据源抢锁。
    expect(firstReport?.datasources[0]?.tables).toEqual([]);
    expect(scheduler.isRunning()).toBe(false);
    expect(await scheduler.trigger()).toBeUndefined();
  });

  it('rejects non-Date server UTC_TIMESTAMP(3) payload', async () => {
    const { db } = createMockOceanBaseKysely(() => ({
      rows: [{ now_utc: '2026-12-19T06:00:00.000Z' }]
    }));
    await expect(readOceanBaseServerUtcNow(db)).rejects.toMatchObject({
      reason: 'execution_failed'
    });
  });
});

describe('OceanBase TTL batch cleanup framework (L1 live SeekDB)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('paginates tied timestamps with bounded cursor, uses server clock, handles concurrent renewal, cascades ER children, and hits indexes', async () => {
    if (REQUIRE_OB && LIVE_OB_URI.length === 0) {
      throw new Error(
        'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
      );
    }
    if (LIVE_OB_URI.length === 0) {
      return;
    }

    const ddlDeadline = `CREATE TABLE IF NOT EXISTS \`_fg_test_ttl_deadline\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`expired_time\` DATETIME(3) NULL,
  \`label\` VARCHAR(64) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_test_ttl_deadline_exp\` (\`expired_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

    const ddlParent = `CREATE TABLE IF NOT EXISTS \`_fg_test_ttl_parent\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`expired_time\` DATETIME(3) NOT NULL,
  \`name\` VARCHAR(64) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_test_ttl_parent_exp\` (\`expired_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

    const ddlChild = `CREATE TABLE IF NOT EXISTS \`_fg_test_ttl_child\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`parent_id\` VARCHAR(24) NOT NULL,
  \`payload\` VARCHAR(64) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_test_ttl_child_parent\` (\`parent_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

    const harness = await createOceanBaseTestHarness({
      uri: LIVE_OB_URI,
      tables: ['_fg_test_ttl_child', '_fg_test_ttl_parent', '_fg_test_ttl_deadline'],
      ddls: [ddlDeadline, ddlParent, ddlChild]
    });

    try {
      const obDb: Kysely<any> = harness.db;
      const baseMs = Date.now() - 3_600_000;
      const tiedExpired = new Date(baseMs);
      const olderExpired = new Date(baseMs - 60_000);
      const futureTime = new Date(Date.now() + 3_600_000);

      // 1. Bounded (time_col, _id) cursor pagination with tied timestamps + NULL + future rows.
      const expiredIds = Array.from({ length: 10 }, () => createEntityId()).sort();
      for (const [idx, id] of expiredIds.entries()) {
        await harness.insertRawRow({
          table: '_fg_test_ttl_deadline',
          row: {
            _id: id,
            expired_time: idx < 2 ? olderExpired : tiedExpired,
            label: `expired-${idx}`
          }
        });
      }
      for (let i = 0; i < 4; i += 1) {
        await harness.insertRawRow({
          table: '_fg_test_ttl_deadline',
          row: { _id: createEntityId(), expired_time: futureTime, label: `future-${i}` }
        });
      }
      for (let i = 0; i < 2; i += 1) {
        await harness.insertRawRow({
          table: '_fg_test_ttl_deadline',
          row: { _id: createEntityId(), expired_time: null, label: `permanent-${i}` }
        });
      }

      const deadlinePolicy: OceanBaseTtlPolicy = {
        id: 'test.deadline',
        table: '_fg_test_ttl_deadline',
        datasource: 'main',
        timeColumn: 'expired_time',
        retention: { mode: 'deadline' },
        batchSize: 3,
        maxBatchesPerRun: 2
      };

      const pass1 = await runOceanBaseTtlPolicy({
        db: obDb,
        policy: deadlinePolicy,
        physicalDatasource: 'main'
      });
      expect(pass1.status).toBe('capped');
      expect(pass1.reachedBatchLimit).toBe(true);
      expect(pass1.batchesExecuted).toBe(2);
      expect(pass1.deletedRows).toBe(6);

      const pass2 = await runOceanBaseTtlPolicy({
        db: obDb,
        policy: { ...deadlinePolicy, maxBatchesPerRun: 10 },
        physicalDatasource: 'main'
      });
      expect(pass2.status).toBe('completed');
      expect(pass2.reachedBatchLimit).toBe(false);
      expect(pass2.deletedRows).toBe(4);

      const remaining = await sql<{ label: string }>`
        SELECT \`label\` FROM \`_fg_test_ttl_deadline\` ORDER BY \`label\` ASC
      `.execute(obDb);
      expect(remaining.rows.map((r) => r.label)).toEqual([
        'future-0',
        'future-1',
        'future-2',
        'future-3',
        'permanent-0',
        'permanent-1'
      ]);

      // 2. Concurrent renewal race: row renewed between SELECT and DELETE must survive.
      await harness.clearAll();
      const raceKeepId = createEntityId();
      const raceDeleteId = createEntityId();
      await harness.insertRawRow({
        table: '_fg_test_ttl_deadline',
        row: { _id: raceKeepId, expired_time: olderExpired, label: 'renewed-mid-flight' }
      });
      await harness.insertRawRow({
        table: '_fg_test_ttl_deadline',
        row: { _id: raceDeleteId, expired_time: olderExpired, label: 'still-expired' }
      });

      const executor = obDb.getExecutor();
      const originalExecuteQuery = executor.executeQuery.bind(executor);
      let injectedRenewal = false;
      const raceSpy = vi.spyOn(executor, 'executeQuery').mockImplementation(async (query) => {
        if (
          !injectedRenewal &&
          query.sql.toLowerCase().startsWith('delete from `_fg_test_ttl_deadline`')
        ) {
          injectedRenewal = true;
          await originalExecuteQuery(
            CompiledQuery.raw(
              'UPDATE `_fg_test_ttl_deadline` SET `expired_time` = ? WHERE `_id` = ?',
              [futureTime, raceKeepId]
            )
          );
        }
        return originalExecuteQuery(query);
      });

      try {
        const raceReport = await runOceanBaseTtlPolicy({
          db: obDb,
          policy: { ...deadlinePolicy, batchSize: 10, maxBatchesPerRun: 5 },
          physicalDatasource: 'main'
        });
        expect(injectedRenewal).toBe(true);
        expect(raceReport.deletedRows).toBe(1);
      } finally {
        raceSpy.mockRestore();
      }

      const raceLeft = await sql<{ _id: string }>`
        SELECT \`_id\` FROM \`_fg_test_ttl_deadline\`
      `.execute(obDb);
      expect(raceLeft.rows.map((r) => r._id)).toEqual([raceKeepId]);

      // 3. ER Parent + Child atomic cascade (including renewed parent protection).
      await harness.clearAll();
      const expParentId = createEntityId();
      const renewedParentId = createEntityId();
      const liveParentId = createEntityId();
      await harness.insertRawRow({
        table: '_fg_test_ttl_parent',
        row: { _id: expParentId, expired_time: olderExpired, name: 'exp-parent' }
      });
      await harness.insertRawRow({
        table: '_fg_test_ttl_parent',
        row: { _id: renewedParentId, expired_time: olderExpired, name: 'renew-parent' }
      });
      await harness.insertRawRow({
        table: '_fg_test_ttl_parent',
        row: { _id: liveParentId, expired_time: futureTime, name: 'live-parent' }
      });
      await harness.insertRawRow({
        table: '_fg_test_ttl_child',
        row: { _id: createEntityId(), parent_id: expParentId, payload: 'c1' }
      });
      await harness.insertRawRow({
        table: '_fg_test_ttl_child',
        row: { _id: createEntityId(), parent_id: expParentId, payload: 'c2' }
      });
      await harness.insertRawRow({
        table: '_fg_test_ttl_child',
        row: { _id: createEntityId(), parent_id: renewedParentId, payload: 'c-renew' }
      });
      await harness.insertRawRow({
        table: '_fg_test_ttl_child',
        row: { _id: createEntityId(), parent_id: liveParentId, payload: 'c-live' }
      });

      const parentExecutor = obDb.getExecutor();
      const originalParentExec = parentExecutor.executeQuery.bind(parentExecutor);
      let injectedParentRenewal = false;
      const parentSpy = vi
        .spyOn(parentExecutor, 'executeQuery')
        .mockImplementation(async (query: CompiledQuery) => {
          const result = await originalParentExec(query);
          if (
            !injectedParentRenewal &&
            query.sql.startsWith('SELECT `_id` AS `_ttl_id`') &&
            query.sql.includes('`_fg_test_ttl_parent`')
          ) {
            injectedParentRenewal = true;
            // Renew after the batch SELECT returns and before the cascade DELETE transaction locks rows.
            await originalParentExec(
              CompiledQuery.raw(
                'UPDATE `_fg_test_ttl_parent` SET `expired_time` = ? WHERE `_id` = ?',
                [futureTime, renewedParentId]
              )
            );
          }
          return result;
        });

      try {
        const cascadeReport = await runOceanBaseTtlPolicy({
          db: obDb,
          policy: {
            id: 'test.parent_cascade',
            table: '_fg_test_ttl_parent',
            datasource: 'main',
            timeColumn: 'expired_time',
            retention: { mode: 'deadline' },
            childTables: [
              { table: '_fg_test_ttl_child', foreignKeyColumn: 'parent_id', parentColumn: '_id' }
            ],
            batchSize: 10,
            maxBatchesPerRun: 5
          },
          physicalDatasource: 'main'
        });
        expect(injectedParentRenewal).toBe(true);
        expect(cascadeReport.deletedRows).toBe(1);
        expect(cascadeReport.childDeletedRows).toBe(2);
      } finally {
        parentSpy.mockRestore();
      }

      const survivingParents = await sql<{ _id: string }>`
        SELECT \`_id\` FROM \`_fg_test_ttl_parent\` ORDER BY \`_id\` ASC
      `.execute(obDb);
      expect(survivingParents.rows.map((r) => r._id)).toEqual(
        [renewedParentId, liveParentId].sort()
      );
      const survivingChildren = await sql<{ parent_id: string }>`
        SELECT \`parent_id\` FROM \`_fg_test_ttl_child\` ORDER BY \`parent_id\` ASC
      `.execute(obDb);
      expect(survivingChildren.rows.map((r) => r.parent_id)).toEqual(
        [renewedParentId, liveParentId].sort()
      );

      // 4. Live EXPLAIN check on captured first-batch and continuation-batch SELECT SQL.
      await harness.clearAll();
      for (let i = 0; i < 40; i += 1) {
        await harness.insertRawRow({
          table: '_fg_test_ttl_deadline',
          row: {
            _id: createEntityId(),
            expired_time:
              i < 10 ? new Date(baseMs + i * 1_000) : new Date(futureTime.getTime() + i * 1_000),
            label: `explain-${i}`
          }
        });
      }
      await sql.raw('ANALYZE TABLE `_fg_test_ttl_deadline`').execute(obDb);

      const capturedSelects: CompiledQuery[] = [];
      const explainExecutor = obDb.getExecutor();
      const originalExplainExec = explainExecutor.executeQuery.bind(explainExecutor);
      const explainSpy = vi
        .spyOn(explainExecutor, 'executeQuery')
        .mockImplementation(async (query: CompiledQuery): Promise<QueryResult<any>> => {
          if (query.sql.startsWith('SELECT `_id` AS `_ttl_id`')) {
            capturedSelects.push(query);
          }
          return originalExplainExec(query);
        });
      try {
        const explainRun = await runOceanBaseTtlPolicy({
          db: obDb,
          policy: {
            id: 'test.explain',
            table: '_fg_test_ttl_deadline',
            datasource: 'main',
            timeColumn: 'expired_time',
            retention: { mode: 'deadline' },
            batchSize: 4,
            maxBatchesPerRun: 5
          },
          physicalDatasource: 'main'
        });
        expect(explainRun.deletedRows).toBe(10);
      } finally {
        explainSpy.mockRestore();
      }

      expect(capturedSelects.length).toBeGreaterThanOrEqual(2);
      for (const query of capturedSelects) {
        const plan = await obDb.executeQuery<Record<string, unknown>>(
          CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters])
        );
        const planText = JSON.stringify(plan.rows);
        expect(planText).toContain('fg_test_ttl_deadline_exp');
        expect(planText).not.toContain('TABLE FULL SCAN');
      }
    } finally {
      await harness.close();
    }
  }, 90_000);

  it('cleans main and log tables independently in live separate logMode', async () => {
    if (REQUIRE_OB && LIVE_OB_URI.length === 0) {
      throw new Error(
        'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
      );
    }
    if (LIVE_OB_URI.length === 0) {
      return;
    }

    const mainDdl = `CREATE TABLE IF NOT EXISTS \`_fg_test_ttl_sep_main\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`expired_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_test_ttl_sep_main_exp\` (\`expired_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

    const logDdl = `CREATE TABLE IF NOT EXISTS \`_fg_test_ttl_sep_log\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_test_ttl_sep_log_ct\` (\`create_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

    const harness = await createOceanBaseTestHarness({
      uri: LIVE_OB_URI,
      tables: ['_fg_test_ttl_sep_main', '_fg_test_ttl_sep_log'],
      ddls: [mainDdl],
      logMode: 'separate'
    });

    try {
      await sql.raw(logDdl).execute(harness.logDb);
      const oldTime = new Date(Date.now() - 48 * 3_600_000);
      const freshTime = new Date(Date.now() + 3_600_000);

      await harness.insertRawRow({
        table: '_fg_test_ttl_sep_main',
        row: { _id: createEntityId(), expired_time: oldTime },
        datasource: 'main'
      });
      await harness.insertRawRow({
        table: '_fg_test_ttl_sep_main',
        row: { _id: createEntityId(), expired_time: freshTime },
        datasource: 'main'
      });
      await harness.insertRawRow({
        table: '_fg_test_ttl_sep_log',
        row: { _id: createEntityId(), create_time: oldTime },
        datasource: 'log'
      });
      await harness.insertRawRow({
        table: '_fg_test_ttl_sep_log',
        row: { _id: createEntityId(), create_time: new Date() },
        datasource: 'log'
      });

      const lease = createInMemoryLeaseRunner();
      const report = await runOceanBaseTtlCleanup({
        scope: 'core',
        leaseCache: lease.leaseCache,
        policies: [
          {
            id: 'sep.main',
            table: '_fg_test_ttl_sep_main',
            datasource: 'main',
            timeColumn: 'expired_time',
            retention: { mode: 'deadline' }
          },
          {
            id: 'sep.log',
            table: '_fg_test_ttl_sep_log',
            datasource: 'log',
            timeColumn: 'create_time',
            retention: { mode: 'fixed_retention', retentionMs: 24 * 3_600_000 }
          }
        ]
      });

      expect(report.logMode).toBe('separate');
      expect(lease.keys).toEqual(['ob-ttl-cleanup:core:main', 'ob-ttl-cleanup:core:log']);
      expect(report.totalDeletedRows).toBe(2);
      expect(report.datasources.map((d) => [d.datasource, d.totalDeletedRows])).toEqual([
        ['main', 1],
        ['log', 1]
      ]);
    } finally {
      await harness.close();
    }
  }, 90_000);
});
