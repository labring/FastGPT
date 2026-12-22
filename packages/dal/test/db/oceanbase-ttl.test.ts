import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CompiledQuery, sql, type Kysely, type QueryResult } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { defineRepoToken } from '@fastgpt/dal/db/container';
import {
  buildSafeDbErrorLogFields,
  DbConfigurationError,
  DbError,
  DbTransactionOutcomeUnknownError,
  isDbTransactionOutcomeUnknownError,
  isDbTransientConflictError
} from '@fastgpt/dal/db/errors';
import { OpenApiTagRepoToken } from '@fastgpt/dal/db/repos/openApiTag/repo';
import { runInTransaction, unwrapNativeDbSession } from '@fastgpt/dal/db/transaction';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import {
  DEFAULT_OCEANBASE_TTL_LEASE_TTL_MS,
  OceanBaseTtlError,
  OceanBaseTtlScopeSchema,
  createOceanBaseTtlRegistry,
  resolveOceanBaseTtlExecutionLimits,
  validateOceanBaseTtlPolicies,
  validateOceanBaseTtlPolicy,
  type OceanBaseTtlPolicy
} from '@fastgpt/dal/db/oceanbase/ttl/types';
import {
  readOceanBaseServerUtcNow,
  runOceanBaseTtlPolicy,
  type OceanBaseTtlBatchProgress
} from '@fastgpt/dal/db/oceanbase/ttl/executor';
import {
  createOceanBaseTtlScheduler,
  runOceanBaseTtlCleanup
} from '@fastgpt/dal/db/oceanbase/ttl/runner';
import { coreOceanBaseTtlRegistry } from '@fastgpt/dal/db/oceanbase/ttl/registry';
import {
  closeDbRuntime,
  configureDbRuntime,
  DbRuntime,
  getDbRuntime
} from '@fastgpt/dal/db/runtime';
import { createOceanBaseRuntimeDeps } from '@fastgpt/dal/db/oceanbase/runtime';
import type { DbLogger } from '@fastgpt/dal/db/types';
import { RedisLeaseLostError, RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches/lease';
import {
  buildWorkerIsolatedDatabaseName,
  createMockOceanBaseKysely,
  createOceanBaseTestHarness
} from '@fastgpt/dal/testing';

const LIVE_OB_URI = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
const REQUIRE_OB = process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';

const createMockOceanBaseTtlRuntime = ({
  baseDb,
  transactionRunner
}: {
  baseDb: Kysely<any>;
  transactionRunner?: ConstructorParameters<typeof DbRuntime>[0]['transactionRunner'];
}): DbRuntime =>
  new DbRuntime({
    dialect: 'oceanbase',
    mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
    oceanBaseExecutorResolver: ({ nativeTx }) => (nativeTx !== undefined ? nativeTx : baseDb),
    ...(transactionRunner !== undefined ? { transactionRunner } : {})
  });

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

const assertTransactionOutcomeUnknown = ({
  caught,
  expectedCause,
  label
}: {
  caught: unknown;
  expectedCause: unknown;
  label?: string;
}): void => {
  expect(caught, label).toBeInstanceOf(DbTransactionOutcomeUnknownError);
  if (caught instanceof DbTransactionOutcomeUnknownError) {
    expect(caught.cause, label).toBe(expectedCause);
  }
};

describe('OceanBase TTL batch cleanup framework (L0 unit)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('validates OceanBaseTtlScopeSchema strictly and verifies core registry entries and ownership', () => {
    expect(OceanBaseTtlScopeSchema.parse('core')).toBe('core');
    expect(OceanBaseTtlScopeSchema.parse('pro')).toBe('pro');
    expect(OceanBaseTtlScopeSchema.safeParse('invalid').success).toBe(false);
    const corePolicies = coreOceanBaseTtlRegistry.snapshot();
    expect(() => validateOceanBaseTtlPolicies(corePolicies)).not.toThrow();
    for (const policy of corePolicies) {
      expect(policy.id.startsWith('core.')).toBe(true);
    }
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
      policies: createOceanBaseTtlRegistry([]),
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

  it('normalizes valid UTC timestamp strings from UTC_TIMESTAMP(3) and rejects invalid payloads', async () => {
    for (const [raw, expectedIso] of [
      ['2026-12-19 06:00:00.456', '2026-12-19T06:00:00.456Z'],
      ['2026-12-19T06:00:00.000Z', '2026-12-19T06:00:00.000Z'],
      ['2026-12-19 06:00:00', '2026-12-19T06:00:00.000Z'],
      [new Date('2026-12-19T06:00:00.789Z'), '2026-12-19T06:00:00.789Z']
    ] as const) {
      const { db } = createMockOceanBaseKysely(() => ({
        rows: [{ now_utc: raw }]
      }));
      expect((await readOceanBaseServerUtcNow(db)).toISOString(), String(raw)).toBe(expectedIso);
    }

    for (const invalid of [
      'not-a-date',
      1766124000000,
      null,
      new Date('invalid'),
      '2026-02-30 00:00:00.000',
      '2026-02-29 00:00:00.000'
    ]) {
      const { db } = createMockOceanBaseKysely(() => ({
        rows: [{ now_utc: invalid }]
      }));
      await expect(readOceanBaseServerUtcNow(db), String(invalid)).rejects.toMatchObject({
        reason: 'execution_failed'
      });
    }
  });

  it('merges and validates runtime TTL limits via resolveOceanBaseTtlExecutionLimits', () => {
    const basePolicy: OceanBaseTtlPolicy = {
      id: 'core.limit_test',
      table: 'limit_test',
      datasource: 'main',
      timeColumn: 'expired_time',
      retention: { mode: 'deadline' }
    };

    expect(
      resolveOceanBaseTtlExecutionLimits({
        policy: { ...basePolicy, batchSize: 10 },
        defaults: { batchSize: 20, maxBatchesPerRun: 3, maxDurationMs: 500, batchPauseMs: 5 }
      })
    ).toEqual({
      batchSize: 10,
      maxBatchesPerRun: 3,
      maxDurationMs: 500,
      batchPauseMs: 5
    });

    for (const invalidDefaults of [
      { batchSize: 5_001 },
      { batchSize: 0 },
      { maxBatchesPerRun: 0 },
      { maxDurationMs: 0 },
      { batchPauseMs: -1 }
    ]) {
      expect(() =>
        resolveOceanBaseTtlExecutionLimits({
          policy: basePolicy,
          defaults: invalidDefaults
        })
      ).toThrowError(
        expect.objectContaining({
          name: 'OceanBaseTtlError',
          reason: 'invalid_policy'
        })
      );
    }
  });

  it('sanitizes database error log fields and scheduler default error logging', async () => {
    const secretId = createEntityId();
    const rawSql = `DELETE FROM \`child\` WHERE \`parent_id\` IN ('${secretId}')`;
    const cyclicDriverErr: Error & {
      code: string;
      errno: number;
      sqlState: string;
      sql: string;
      sqlMessage: string;
      cause?: unknown;
    } = Object.assign(new Error(`Table missing for ${secretId}`), {
      code: 'ER_NO_SUCH_TABLE',
      errno: 1146,
      sqlState: '42S02',
      sql: rawSql,
      sqlMessage: `Table 'fastgpt.child' doesn't exist (${secretId})`
    });
    cyclicDriverErr.cause = cyclicDriverErr;

    const driverFields = buildSafeDbErrorLogFields(cyclicDriverErr);
    expect(driverFields).toEqual({
      errorName: 'Error',
      errorCode: 'ER_NO_SUCH_TABLE',
      dbErrno: 1146,
      dbCode: 'ER_NO_SUCH_TABLE',
      sqlState: '42S02',
      errorSummary: 'Error ER_NO_SUCH_TABLE errno=1146 sqlState=42S02'
    });
    expect(JSON.stringify(driverFields)).not.toContain(secretId);
    expect(JSON.stringify(driverFields)).not.toContain('DELETE FROM');

    const wrapped = new OceanBaseTtlError({
      reason: 'execution_failed',
      policyId: 'core.sample',
      table: 'sample',
      datasource: 'main',
      message: 'Failed to read OceanBase server UTC_TIMESTAMP(3)',
      cause: cyclicDriverErr
    });
    const wrappedFields = buildSafeDbErrorLogFields(wrapped);
    expect(wrappedFields).toEqual({
      errorName: 'OceanBaseTtlError',
      errorCode: 'DB_OPERATION_FAILED',
      dbErrno: 1146,
      dbCode: 'ER_NO_SUCH_TABLE',
      sqlState: '42S02',
      errorSummary: 'Failed to read OceanBase server UTC_TIMESTAMP(3)'
    });
    expect(JSON.stringify(wrappedFields)).not.toContain(secretId);

    const primitiveFields = buildSafeDbErrorLogFields(`secret-token-${secretId}`);
    expect(primitiveFields).toEqual({
      errorName: 'string',
      errorSummary: 'Non-error value thrown'
    });
    expect(JSON.stringify(primitiveFields)).not.toContain(secretId);

    const errorLogs: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const runtime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      logger: {
        info: () => undefined,
        warn: () => undefined,
        error: (msg, meta) => {
          errorLogs.push({ msg, meta });
        }
      }
    });
    try {
      const scheduler = createOceanBaseTtlScheduler({
        scope: 'core',
        runtime,
        policies: [
          {
            id: 'core.scheduler_err',
            table: 'scheduler_err',
            datasource: 'main',
            timeColumn: 'expired_time',
            retention: { mode: 'deadline' }
          }
        ],
        leaseCache: {
          withLease: async () => {
            throw cyclicDriverErr;
          }
        }
      });
      expect(await scheduler.trigger()).toBeUndefined();
      expect(errorLogs).toHaveLength(1);
      expect(errorLogs[0]?.msg).toBe('Scheduled OceanBase TTL cleanup run failed');
      expect(JSON.stringify(errorLogs[0]?.meta)).not.toContain(secretId);
      expect(JSON.stringify(errorLogs[0]?.meta)).not.toContain('DELETE FROM');
    } finally {
      await runtime.close();
    }
  });

  it('routes cascade deletes through DAL runInTransaction, retries conflicts, and penetrates unknown commit outcomes without replay', async () => {
    const parentId = createEntityId();
    const expiredTime = new Date('2026-12-18T00:00:00.000Z');
    const now = new Date('2026-12-19T06:00:00.000Z');
    const cascadePolicies: OceanBaseTtlPolicy[] = [
      {
        id: 'core.cascade_tx',
        table: 'cascade_parent',
        datasource: 'main',
        timeColumn: 'expired_time',
        retention: { mode: 'deadline' },
        childTables: [{ table: 'cascade_child', foreignKeyColumn: 'parent_id' }],
        batchSize: 10
      },
      {
        id: 'core.after_unknown',
        table: 'after_unknown',
        datasource: 'main',
        timeColumn: 'expired_time',
        retention: { mode: 'deadline' }
      }
    ];

    const createCascadeRuntime = ({
      txBehavior
    }: {
      txBehavior: (attempt: number, execute: (tx: Kysely<any>) => Promise<any>) => Promise<any>;
    }) => {
      const seenSql: string[] = [];
      const seenTxDatasources: string[] = [];
      let txAttempts = 0;
      const { db: baseDb } = createMockOceanBaseKysely((q) => {
        seenSql.push(q.sql);
        if (q.sql.includes('`_ttl_id`') && q.sql.includes('`cascade_parent`')) {
          return { rows: [{ _ttl_id: parentId, _ttl_time: expiredTime }] };
        }
        return { rows: [] };
      });
      const { db: txDb } = createMockOceanBaseKysely((q) => {
        seenSql.push(`TX:${q.sql}`);
        if (q.sql.toLowerCase().includes('for update')) {
          return { rows: [{ _id: parentId }] };
        }
        return { rows: [], numAffectedRows: 1n };
      });

      const runtime = createMockOceanBaseTtlRuntime({
        baseDb,
        transactionRunner: async ({ datasource, execute }) => {
          txAttempts += 1;
          seenTxDatasources.push(datasource);
          return txBehavior(txAttempts, execute);
        }
      });

      return {
        runtime,
        txDb,
        seenSql,
        seenTxDatasources,
        getTxAttempts: () => txAttempts
      };
    };

    // 1. Deterministic rollback conflict (1213 deadlock) is retried by DAL runInTransaction.
    const retryCase = createCascadeRuntime({
      txBehavior: async (attempt, execute) => {
        const result = await execute(retryCase.txDb);
        if (attempt === 1) {
          throw Object.assign(new Error('Deadlock found'), {
            errno: 1213,
            code: 'ER_LOCK_DEADLOCK'
          });
        }
        return result;
      }
    });
    try {
      const lease = createInMemoryLeaseRunner();
      const report = await runOceanBaseTtlCleanup({
        scope: 'core',
        policies: [cascadePolicies[0]],
        runtime: retryCase.runtime,
        leaseCache: lease.leaseCache,
        now
      });
      expect(retryCase.getTxAttempts()).toBe(2);
      expect(retryCase.seenTxDatasources).toEqual(['main', 'main']);
      expect(report.datasources[0]?.tables[0]).toMatchObject({
        status: 'completed',
        deletedRows: 1,
        childDeletedRows: 1,
        batchesExecuted: 1
      });
    } finally {
      await retryCase.runtime.close();
    }

    // 2. OceanBase 6225 and COMMIT ECONNRESET must NOT be retried and must penetrate single-table catch with original cause.
    const raw6225 = Object.assign(new Error('Transaction result is unknown'), {
      errno: 6225,
      sql: `DELETE FROM cascade_parent WHERE _id = '${parentId}'`
    });
    const rawEconnreset = Object.assign(new Error('read ECONNRESET'), {
      code: 'ECONNRESET',
      sql: `COMMIT /* ${parentId} */`
    });

    for (const testCase of [
      { label: 'raw 6225', thrown: raw6225, expectedCause: raw6225 },
      {
        label: 'COMMIT ECONNRESET wrapped as DbTransactionOutcomeUnknownError',
        thrown: new DbTransactionOutcomeUnknownError(rawEconnreset),
        expectedCause: rawEconnreset
      }
    ]) {
      const logs: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
      const unknownCase = createCascadeRuntime({
        txBehavior: async (_attempt, execute) => {
          await execute(unknownCase.txDb);
          throw testCase.thrown;
        }
      });
      try {
        const lease = createInMemoryLeaseRunner();
        let caught: unknown;
        try {
          await runOceanBaseTtlCleanup({
            scope: 'core',
            policies: cascadePolicies,
            runtime: unknownCase.runtime,
            leaseCache: lease.leaseCache,
            now,
            logger: {
              info: () => undefined,
              warn: (msg, meta) => {
                logs.push({ msg, meta });
              },
              error: (msg, meta) => {
                logs.push({ msg, meta });
              }
            }
          });
        } catch (error) {
          caught = error;
        }

        expect(unknownCase.getTxAttempts(), testCase.label).toBe(1);
        assertTransactionOutcomeUnknown({
          caught,
          expectedCause: testCase.expectedCause,
          label: testCase.label
        });
        expect(
          unknownCase.seenSql.some((q) => q.includes('`after_unknown`')),
          testCase.label
        ).toBe(false);
        expect(JSON.stringify(logs), testCase.label).not.toContain(parentId);
      } finally {
        await unknownCase.runtime.close();
      }
    }

    // 3. Explicit options.runtime in runInTransaction rejects dialect mismatch and closed runtime.
    const explicitTxRuntime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      transactionRunner: async ({ execute }) => execute({ explicit: true })
    });
    try {
      const value = await runInTransaction(
        async (tx) => {
          expect(tx.dialect).toBe('oceanbase');
          expect(unwrapNativeDbSession(tx, { dialect: 'oceanbase' })).toEqual({ explicit: true });
          return 'explicit-ok';
        },
        { dialect: 'oceanbase', runtime: explicitTxRuntime }
      );
      expect(value).toBe('explicit-ok');
      await expect(
        runInTransaction(async () => 'mismatch', {
          dialect: 'mongo',
          runtime: explicitTxRuntime
        })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      await explicitTxRuntime.close();
    }
    await expect(
      runInTransaction(async () => 'closed', {
        dialect: 'oceanbase',
        runtime: explicitTxRuntime
      })
    ).rejects.toThrow(DbConfigurationError);
  });

  it('validates repos against explicit runtime without reading global DbRuntime and rejects closed/wrong-dialect TTL runtimes', async () => {
    const mongoOnlyToken = defineRepoToken<{ kind: () => string }>('LocalMongoOnlyRepo', {
      mongo: () => ({ kind: () => 'mongo' })
    });
    const explicitObRuntime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      transactionRunner: async ({ execute }) => execute({ explicitOb: true })
    });
    const mongoRuntime = new DbRuntime({
      dialect: 'mongo',
      mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt'
    });

    try {
      // 1. Global runtime unconfigured -> explicit OB runtime + dual-engine token succeeds.
      await closeDbRuntime();
      const unconfiguredResult = await runInTransaction(
        async (tx) => {
          expect(tx.dialect).toBe('oceanbase');
          return 'unconfigured-ok';
        },
        { runtime: explicitObRuntime, repos: [OpenApiTagRepoToken] }
      );
      expect(unconfiguredResult).toBe('unconfigured-ok');

      // 2. Global runtime configured as Mongo -> explicit OB runtime + dual-engine token still succeeds.
      configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt'
      });
      const globalMongoResult = await runInTransaction(
        async (tx) => {
          expect(tx.dialect).toBe('oceanbase');
          return 'global-mongo-ignored-ok';
        },
        { runtime: explicitObRuntime, repos: [OpenApiTagRepoToken] }
      );
      expect(globalMongoResult).toBe('global-mongo-ignored-ok');

      // 3. Explicit OB runtime + Mongo-only token fails with DbConfigurationError naming the token.
      await expect(
        runInTransaction(async () => 'should-fail', {
          runtime: explicitObRuntime,
          repos: [mongoOnlyToken]
        })
      ).rejects.toThrowError(
        new DbConfigurationError(
          'Explicit oceanbase runtime does not support repository token(s): LocalMongoOnlyRepo'
        )
      );

      // 4. Explicit OB runtime + conflicting explicit dialect fails even when repos are provided.
      await expect(
        runInTransaction(async () => 'should-fail', {
          runtime: explicitObRuntime,
          dialect: 'mongo',
          repos: [OpenApiTagRepoToken]
        })
      ).rejects.toThrow(DbConfigurationError);

      // 5. runOceanBaseTtlPolicy rejects wrong-dialect and closed runtimes before scanning.
      const dummyPolicy: OceanBaseTtlPolicy = {
        id: 'core.runtime_guard',
        table: 'runtime_guard',
        datasource: 'main',
        timeColumn: 'expired_time',
        retention: { mode: 'deadline' }
      };
      await expect(
        runOceanBaseTtlPolicy({
          runtime: mongoRuntime,
          policy: dummyPolicy,
          physicalDatasource: 'main'
        })
      ).rejects.toThrow(DbConfigurationError);

      await explicitObRuntime.close();
      await expect(
        runOceanBaseTtlPolicy({
          runtime: explicitObRuntime,
          policy: dummyPolicy,
          physicalDatasource: 'main'
        })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      await explicitObRuntime.close();
      await mongoRuntime.close();
    }
  });

  it('aborts in-flight single-table and cascade operations on signal abort, slow retention hook, and clamps batchPauseMs', async () => {
    const expiredTime = new Date('2026-12-18T00:00:00.000Z');
    const now = new Date('2026-12-19T06:00:00.000Z');
    const id1 = createEntityId();

    // (a) Single-table: abort while SELECT is in flight -> 0 DELETE, status: 'capped'.
    const singleController = new AbortController();
    const singleSql: string[] = [];
    const { db: singleDb } = createMockOceanBaseKysely((q) => {
      singleSql.push(q.sql);
      if (q.sql.includes('`_ttl_id`')) {
        singleController.abort();
        return { rows: [{ _ttl_id: id1, _ttl_time: expiredTime }] };
      }
      return { rows: [], numAffectedRows: 1n };
    });
    const singleRuntime = createMockOceanBaseTtlRuntime({ baseDb: singleDb });
    try {
      const singleReport = await runOceanBaseTtlPolicy({
        runtime: singleRuntime,
        policy: {
          id: 'core.single_abort',
          table: 'single_abort',
          datasource: 'main',
          timeColumn: 'expired_time',
          retention: { mode: 'deadline' }
        },
        physicalDatasource: 'main',
        now,
        signal: singleController.signal
      });
      expect(singleReport.status).toBe('capped');
      expect(singleReport.reachedBatchLimit).toBe(true);
      expect(singleReport.deletedRows).toBe(0);
      expect(singleReport.batchesExecuted).toBe(0);
      expect(singleSql.some((q) => q.toLowerCase().startsWith('delete from'))).toBe(false);
    } finally {
      await singleRuntime.close();
    }

    // (b) Cascade: abort while SELECT ... FOR UPDATE is in flight -> 0 child/parent DELETE, full rollback, 0 retries.
    const cascadeController = new AbortController();
    const cascadeSql: string[] = [];
    let txAttempts = 0;
    let rolledBack = false;
    const { db: cascadeBaseDb } = createMockOceanBaseKysely((q) => {
      cascadeSql.push(q.sql);
      if (q.sql.includes('`_ttl_id`')) {
        return { rows: [{ _ttl_id: id1, _ttl_time: expiredTime }] };
      }
      return { rows: [] };
    });
    const { db: cascadeTxDb } = createMockOceanBaseKysely((q) => {
      cascadeSql.push(q.sql);
      if (q.sql.toLowerCase().includes('for update')) {
        cascadeController.abort();
        return { rows: [{ _id: id1 }] };
      }
      return { rows: [], numAffectedRows: 1n };
    });
    const cascadeRuntime = createMockOceanBaseTtlRuntime({
      baseDb: cascadeBaseDb,
      transactionRunner: async ({ execute }) => {
        txAttempts += 1;
        try {
          return await execute(cascadeTxDb);
        } catch (error) {
          rolledBack = true;
          throw error;
        }
      }
    });
    try {
      const cascadeReport = await runOceanBaseTtlPolicy({
        runtime: cascadeRuntime,
        policy: {
          id: 'core.cascade_abort',
          table: 'cascade_abort_parent',
          datasource: 'main',
          timeColumn: 'expired_time',
          retention: { mode: 'deadline' },
          childTables: [{ table: 'cascade_abort_child', foreignKeyColumn: 'parent_id' }]
        },
        physicalDatasource: 'main',
        now,
        signal: cascadeController.signal
      });
      expect(cascadeReport.status).toBe('capped');
      expect(cascadeReport.reachedBatchLimit).toBe(true);
      expect(cascadeReport.deletedRows).toBe(0);
      expect(cascadeReport.childDeletedRows).toBe(0);
      expect(cascadeReport.batchesExecuted).toBe(0);
      expect(txAttempts).toBe(1);
      expect(rolledBack).toBe(true);
      expect(cascadeSql.some((q) => q.toLowerCase().startsWith('delete from'))).toBe(false);
    } finally {
      await cascadeRuntime.close();
    }

    // (c) maxDurationMs: 10 with 50ms resolveRetentionHours() -> 0 UTC_TIMESTAMP, 0 SELECT, 0 DELETE, status: 'capped'.
    // (d) batchPauseMs clamped to remaining maxDurationMs using fake timers to eliminate scheduling flakiness.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);
      const slowHookSql: string[] = [];
      const { db: slowHookDb } = createMockOceanBaseKysely((q) => {
        slowHookSql.push(q.sql);
        return { rows: [] };
      });
      const slowHookRuntime = createMockOceanBaseTtlRuntime({ baseDb: slowHookDb });
      try {
        const slowHookPromise = runOceanBaseTtlPolicy({
          runtime: slowHookRuntime,
          policy: {
            id: 'core.slow_hook',
            table: 'slow_hook',
            datasource: 'main',
            timeColumn: 'create_time',
            maxDurationMs: 10,
            retention: {
              mode: 'dynamic_retention_hours',
              resolveRetentionHours: async () => {
                await new Promise((resolve) => setTimeout(resolve, 50));
                return 24;
              }
            }
          },
          physicalDatasource: 'main'
        });
        await vi.advanceTimersByTimeAsync(50);
        const slowHookReport = await slowHookPromise;
        expect(slowHookReport.status).toBe('capped');
        expect(slowHookReport.reachedBatchLimit).toBe(true);
        expect(slowHookReport.cutoff).toBeNull();
        expect(slowHookReport.batchesExecuted).toBe(0);
        expect(slowHookSql).toEqual([]);
      } finally {
        await slowHookRuntime.close();
      }

      vi.setSystemTime(now);
      let selectCount = 0;
      const { db: pauseDb } = createMockOceanBaseKysely((q) => {
        if (q.sql.includes('`_ttl_id`')) {
          selectCount += 1;
          return { rows: [{ _ttl_id: id1, _ttl_time: expiredTime }] };
        }
        return { rows: [], numAffectedRows: 1n };
      });
      const pauseRuntime = createMockOceanBaseTtlRuntime({ baseDb: pauseDb });
      try {
        let pauseSettled = false;
        const pausePromise = runOceanBaseTtlPolicy({
          runtime: pauseRuntime,
          policy: {
            id: 'core.pause_clamp',
            table: 'pause_clamp',
            datasource: 'main',
            timeColumn: 'expired_time',
            batchSize: 1,
            maxBatchesPerRun: 5,
            maxDurationMs: 40,
            batchPauseMs: 5_000,
            retention: { mode: 'deadline' }
          },
          physicalDatasource: 'main',
          now
        }).then((report) => {
          pauseSettled = true;
          return report;
        });

        // 剩余预算（40ms）<= batchPauseMs（5000ms）时直接收尾，避免无意义空等占用 Redis 租约。
        await vi.advanceTimersByTimeAsync(0);
        const pauseReport = await pausePromise;
        expect(pauseSettled).toBe(true);
        expect(pauseReport.status).toBe('capped');
        expect(pauseReport.reachedBatchLimit).toBe(true);
        expect(pauseReport.batchesExecuted).toBe(1);
        expect(selectCount).toBe(1);
      } finally {
        await pauseRuntime.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves confirmed batch progress on later-batch failure for both single-table and cascade cleanup, excluding unknown commits', async () => {
    const t1 = new Date('2026-12-18T00:00:00.000Z');
    const now = new Date('2026-12-19T06:00:00.000Z');
    const id1 = createEntityId();
    const secretInFail = createEntityId();

    // 1. Single-table: batch 1 commits (1 row), batch 2 scan fails.
    let singleScanCalls = 0;
    const { db: singleDb } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('`_ttl_id`')) {
        singleScanCalls += 1;
        if (singleScanCalls === 1) {
          return { rows: [{ _ttl_id: id1, _ttl_time: t1 }] };
        }
        throw Object.assign(new Error(`scan failed ${secretInFail}`), {
          errno: 2013,
          code: 'PROTOCOL_CONNECTION_LOST',
          sql: `SELECT * FROM single_tbl WHERE id = '${secretInFail}'`
        });
      }
      return { rows: [], numAffectedRows: 1n };
    });
    const singleRuntime = createMockOceanBaseTtlRuntime({ baseDb: singleDb });
    try {
      const lease = createInMemoryLeaseRunner();
      const report = await runOceanBaseTtlCleanup({
        scope: 'core',
        runtime: singleRuntime,
        leaseCache: lease.leaseCache,
        now,
        policies: [
          {
            id: 'core.single_partial',
            table: 'single_tbl',
            datasource: 'main',
            timeColumn: 'expired_time',
            batchSize: 1,
            maxBatchesPerRun: 5,
            retention: { mode: 'deadline' }
          }
        ]
      });
      const tableReport = report.datasources[0]?.tables[0];
      expect(tableReport).toMatchObject({
        status: 'failed',
        scannedRows: 1,
        deletedRows: 1,
        childDeletedRows: 0,
        batchesExecuted: 1
      });
      expect(tableReport?.cutoff?.toISOString()).toBe(now.toISOString());
      expect(tableReport?.errorMessage).toContain('PROTOCOL_CONNECTION_LOST');
      expect(tableReport?.errorMessage).not.toContain(secretInFail);
      expect(report.totalDeletedRows).toBe(1);
      expect(report.totalChildDeletedRows).toBe(0);
    } finally {
      await singleRuntime.close();
    }

    // 2. Cascade: batch 1 commits (1 parent, 3 children), batch 2 scan fails.
    let cascadeScanCalls = 0;
    const { db: cascadeBaseDb } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('`_ttl_id`')) {
        cascadeScanCalls += 1;
        if (cascadeScanCalls === 1) {
          return { rows: [{ _ttl_id: id1, _ttl_time: t1 }] };
        }
        throw new Error(`second scan failed ${secretInFail}`);
      }
      return { rows: [] };
    });
    const { db: cascadeTxDb } = createMockOceanBaseKysely((q) => {
      if (q.sql.toLowerCase().includes('for update')) {
        return { rows: [{ _id: id1 }] };
      }
      if (q.sql.includes('`cascade_child`')) {
        return { rows: [], numAffectedRows: 3n };
      }
      return { rows: [], numAffectedRows: 1n };
    });
    const cascadeRuntime = createMockOceanBaseTtlRuntime({
      baseDb: cascadeBaseDb,
      transactionRunner: async ({ execute }) => execute(cascadeTxDb)
    });
    try {
      const lease = createInMemoryLeaseRunner();
      const report = await runOceanBaseTtlCleanup({
        scope: 'core',
        runtime: cascadeRuntime,
        leaseCache: lease.leaseCache,
        now,
        policies: [
          {
            id: 'core.cascade_partial',
            table: 'cascade_parent',
            datasource: 'main',
            timeColumn: 'expired_time',
            childTables: [{ table: 'cascade_child', foreignKeyColumn: 'parent_id' }],
            batchSize: 1,
            maxBatchesPerRun: 5,
            retention: { mode: 'deadline' }
          }
        ]
      });
      const tableReport = report.datasources[0]?.tables[0];
      expect(tableReport).toMatchObject({
        status: 'failed',
        scannedRows: 1,
        deletedRows: 1,
        childDeletedRows: 3,
        batchesExecuted: 1
      });
      expect(tableReport?.cutoff?.toISOString()).toBe(now.toISOString());
      expect(tableReport?.errorMessage).not.toContain(secretInFail);
      expect(report.totalDeletedRows).toBe(1);
      expect(report.totalChildDeletedRows).toBe(3);
    } finally {
      await cascadeRuntime.close();
    }

    // 3. Unknown-commit batch 2 MUST NOT be counted in onBatchCommitted.
    let unknownScanCalls = 0;
    let unknownTxCalls = 0;
    const progressSnapshots: OceanBaseTtlBatchProgress[] = [];
    const { db: unknownBaseDb } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('`_ttl_id`')) {
        unknownScanCalls += 1;
        return { rows: [{ _ttl_id: createEntityId(), _ttl_time: t1 }] };
      }
      return { rows: [] };
    });
    const { db: unknownTxDb } = createMockOceanBaseKysely((q) => {
      if (q.sql.toLowerCase().includes('for update')) {
        return { rows: [{ _id: id1 }] };
      }
      return { rows: [], numAffectedRows: 1n };
    });
    const unknownRuntime = createMockOceanBaseTtlRuntime({
      baseDb: unknownBaseDb,
      transactionRunner: async ({ execute }) => {
        unknownTxCalls += 1;
        const res = await execute(unknownTxDb);
        if (unknownTxCalls === 2) {
          throw Object.assign(new Error('OB_TRANS_UNKNOWN'), { errno: 6225 });
        }
        return res;
      }
    });
    try {
      await expect(
        runOceanBaseTtlPolicy({
          runtime: unknownRuntime,
          policy: {
            id: 'core.unknown_batch2',
            table: 'cascade_parent',
            datasource: 'main',
            timeColumn: 'expired_time',
            childTables: [{ table: 'cascade_child', foreignKeyColumn: 'parent_id' }],
            batchSize: 1,
            maxBatchesPerRun: 5,
            retention: { mode: 'deadline' }
          },
          physicalDatasource: 'main',
          now,
          onBatchCommitted: (progress) => {
            progressSnapshots.push(progress);
          }
        })
      ).rejects.toBeInstanceOf(DbTransactionOutcomeUnknownError);

      expect(unknownScanCalls).toBe(2);
      expect(unknownTxCalls).toBe(2);
      expect(progressSnapshots).toEqual([
        {
          cutoff: now,
          scannedRows: 1,
          deletedRows: 1,
          childDeletedRows: 1,
          batchesExecuted: 1
        }
      ]);
    } finally {
      await unknownRuntime.close();
    }
  });

  it('isolates read-only SELECT errno 4012 as DB_TIMEOUT while aborting on write-path commit ambiguity', async () => {
    const now = new Date('2026-12-19T06:00:00.000Z');
    const expiredTime = new Date('2026-12-18T00:00:00.000Z');
    const id1 = createEntityId();

    // 1. Direct readOceanBaseServerUtcNow errno 4012 -> DbError(DB_TIMEOUT), NOT outcome-unknown.
    const { db: clockTimeoutDb } = createMockOceanBaseKysely(() => {
      throw Object.assign(new Error('Timeout'), { errno: 4012, sqlState: 'HY000' });
    });
    let clockError: unknown;
    try {
      await readOceanBaseServerUtcNow(clockTimeoutDb);
    } catch (error) {
      clockError = error;
    }
    expect(clockError).toBeInstanceOf(DbError);
    expect(clockError).not.toBeInstanceOf(DbTransactionOutcomeUnknownError);
    expect((clockError as DbError).code).toBe('DB_TIMEOUT');
    expect(isDbTransactionOutcomeUnknownError(clockError)).toBe(false);
    expect(isDbTransientConflictError(clockError)).toBe(false);
    expect(buildSafeDbErrorLogFields(clockError)).toMatchObject({
      errorCode: 'DB_TIMEOUT',
      dbErrno: 4012,
      sqlState: 'HY000'
    });

    // 1b. Raw 6225 (even nested under 4012) must NEVER be downgraded to DB_TIMEOUT.
    for (const rawAmbiguous of [
      Object.assign(new Error('OB_TRANS_UNKNOWN'), { errno: 6225 }),
      Object.assign(new Error('Timeout'), {
        errno: 4012,
        cause: Object.assign(new Error('OB_TRANS_UNKNOWN'), { errno: 6225 })
      })
    ]) {
      const { db: ambiguousClockDb } = createMockOceanBaseKysely(() => {
        throw rawAmbiguous;
      });
      await expect(readOceanBaseServerUtcNow(ambiguousClockDb)).rejects.toBe(rawAmbiguous);
    }

    // 2. Table 1 selectExpiredBatch throws raw { errno: 4012 } -> Table 1 failed, Table 2 completes normally.
    const errorLogs: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    const { db: readTimeoutDb } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('`tbl_timeout`')) {
        throw Object.assign(new Error('OB query timeout'), {
          errno: 4012,
          sql: `SELECT _id FROM tbl_timeout WHERE _id = '${id1}'`
        });
      }
      return { rows: [] };
    });
    const readTimeoutRuntime = createMockOceanBaseTtlRuntime({ baseDb: readTimeoutDb });
    try {
      const lease = createInMemoryLeaseRunner();
      const report = await runOceanBaseTtlCleanup({
        scope: 'core',
        runtime: readTimeoutRuntime,
        leaseCache: lease.leaseCache,
        now,
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: (msg, meta) => {
            errorLogs.push({ msg, meta });
          }
        },
        policies: [
          {
            id: 'core.tbl_timeout',
            table: 'tbl_timeout',
            datasource: 'main',
            timeColumn: 'expired_time',
            retention: { mode: 'deadline' }
          },
          {
            id: 'core.tbl_ok',
            table: 'tbl_ok',
            datasource: 'main',
            timeColumn: 'expired_time',
            retention: { mode: 'deadline' }
          }
        ]
      });

      expect(report.datasources[0]?.tables).toHaveLength(2);
      expect(report.datasources[0]?.tables[0]).toMatchObject({
        id: 'core.tbl_timeout',
        status: 'failed'
      });
      expect(report.datasources[0]?.tables[1]).toMatchObject({
        id: 'core.tbl_ok',
        status: 'completed'
      });
      expect(errorLogs[0]?.meta).toMatchObject({
        policyId: 'core.tbl_timeout',
        errorCode: 'DB_TIMEOUT',
        dbErrno: 4012
      });
      expect(JSON.stringify(errorLogs)).not.toContain(id1);
    } finally {
      await readTimeoutRuntime.close();
    }

    // 3. Parent-only single-statement DELETE throwing raw { errno: 4012 } IS commit-ambiguous and aborts the sweep.
    const seenTables: string[] = [];
    const { db: writeUnknownDb } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('`tbl_after`')) {
        seenTables.push('tbl_after');
      }
      if (q.sql.includes('`_ttl_id`')) {
        return { rows: [{ _ttl_id: id1, _ttl_time: expiredTime }] };
      }
      if (q.sql.toLowerCase().startsWith('delete')) {
        throw Object.assign(new Error('Commit timeout'), { errno: 4012 });
      }
      return { rows: [] };
    });
    const writeUnknownRuntime = createMockOceanBaseTtlRuntime({ baseDb: writeUnknownDb });
    try {
      const lease = createInMemoryLeaseRunner();
      await expect(
        runOceanBaseTtlCleanup({
          scope: 'core',
          runtime: writeUnknownRuntime,
          leaseCache: lease.leaseCache,
          now,
          policies: [
            {
              id: 'core.tbl_write_unknown',
              table: 'tbl_write_unknown',
              datasource: 'main',
              timeColumn: 'expired_time',
              retention: { mode: 'deadline' }
            },
            {
              id: 'core.tbl_after',
              table: 'tbl_after',
              datasource: 'main',
              timeColumn: 'expired_time',
              retention: { mode: 'deadline' }
            }
          ]
        })
      ).rejects.toBeInstanceOf(DbTransactionOutcomeUnknownError);
      expect(seenTables).toEqual([]);
    } finally {
      await writeUnknownRuntime.close();
    }
  });

  it('classifies single-table autocommit DELETE reply-loss disconnects as outcome-unknown while preserving pre-commit cascade rollback isolation', async () => {
    const t1 = new Date('2026-12-18T00:00:00.000Z');
    const t2 = new Date('2026-12-18T00:01:00.000Z');
    const now = new Date('2026-12-19T06:00:00.000Z');
    const id1 = createEntityId();
    const id2 = createEntityId();

    const disconnectCases = [
      {
        label: 'ECONNRESET',
        error: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
      },
      {
        label: 'PROTOCOL_CONNECTION_LOST',
        error: Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' })
      },
      {
        label: 'ETIMEDOUT',
        error: Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })
      }
    ];

    // 1. Single-table autocommit DELETE reply-loss on batch 2:
    //    must throw DbTransactionOutcomeUnknownError preserving cause, execute DELETE once,
    //    skip subsequent tables, and preserve only batch 1 confirmed progress.
    for (const testCase of disconnectCases) {
      let scanCalls = 0;
      let deleteCalls = 0;
      const seenAfterTable: string[] = [];
      const { db } = createMockOceanBaseKysely((q) => {
        if (q.sql.includes('`tbl_after_loss`')) {
          seenAfterTable.push(q.sql);
          return { rows: [] };
        }
        if (q.sql.includes('`_ttl_id`')) {
          scanCalls += 1;
          return {
            rows: [
              scanCalls === 1 ? { _ttl_id: id1, _ttl_time: t1 } : { _ttl_id: id2, _ttl_time: t2 }
            ]
          };
        }
        if (q.sql.toLowerCase().startsWith('delete')) {
          deleteCalls += 1;
          if (deleteCalls === 2) {
            throw testCase.error;
          }
          return { rows: [], numAffectedRows: 1n };
        }
        return { rows: [] };
      });
      const runtime = createMockOceanBaseTtlRuntime({ baseDb: db });
      try {
        const lease = createInMemoryLeaseRunner();
        let caught: unknown;
        try {
          await runOceanBaseTtlCleanup({
            scope: 'core',
            runtime,
            leaseCache: lease.leaseCache,
            now,
            policies: [
              {
                id: 'core.tbl_loss',
                table: 'tbl_loss',
                datasource: 'main',
                timeColumn: 'expired_time',
                batchSize: 1,
                maxBatchesPerRun: 5,
                retention: { mode: 'deadline' }
              },
              {
                id: 'core.tbl_after_loss',
                table: 'tbl_after_loss',
                datasource: 'main',
                timeColumn: 'expired_time',
                retention: { mode: 'deadline' }
              }
            ]
          });
        } catch (error) {
          caught = error;
        }
        assertTransactionOutcomeUnknown({
          caught,
          expectedCause: testCase.error,
          label: testCase.label
        });
        expect(deleteCalls, testCase.label).toBe(2);
        expect(seenAfterTable, testCase.label).toEqual([]);

        // Verify direct policy call does not emit batch-2 progress.
        scanCalls = 0;
        deleteCalls = 0;
        const progressSnapshots: OceanBaseTtlBatchProgress[] = [];
        await expect(
          runOceanBaseTtlPolicy({
            runtime,
            physicalDatasource: 'main',
            now,
            policy: {
              id: 'core.tbl_loss_progress',
              table: 'tbl_loss',
              datasource: 'main',
              timeColumn: 'expired_time',
              batchSize: 1,
              maxBatchesPerRun: 5,
              retention: { mode: 'deadline' }
            },
            onBatchCommitted: (progress) => {
              progressSnapshots.push(progress);
            }
          }),
          testCase.label
        ).rejects.toBeInstanceOf(DbTransactionOutcomeUnknownError);
        expect(deleteCalls, testCase.label).toBe(2);
        expect(progressSnapshots, testCase.label).toEqual([
          {
            cutoff: now,
            scannedRows: 1,
            deletedRows: 1,
            childDeletedRows: 0,
            batchesExecuted: 1
          }
        ]);
      } finally {
        await runtime.close();
      }
    }

    // 2. Cascade pre-commit disconnect (raw ECONNRESET before COMMIT) rolls back deterministically
    //    and remains isolated per-table so subsequent tables still run.
    const preCommitError = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    let cascadeTxAttempts = 0;
    const { db: cascadeBaseDb } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('`_ttl_id`') && q.sql.includes('`cascade_pre_commit`')) {
        return { rows: [{ _ttl_id: id1, _ttl_time: t1 }] };
      }
      return { rows: [] };
    });
    const { db: cascadeTxDb } = createMockOceanBaseKysely((q) => {
      if (q.sql.toLowerCase().includes('for update')) {
        return { rows: [{ _id: id1 }] };
      }
      if (q.sql.toLowerCase().startsWith('delete')) {
        throw preCommitError;
      }
      return { rows: [] };
    });
    const cascadeRuntime = createMockOceanBaseTtlRuntime({
      baseDb: cascadeBaseDb,
      transactionRunner: async ({ execute }) => {
        cascadeTxAttempts += 1;
        return execute(cascadeTxDb);
      }
    });
    try {
      const lease = createInMemoryLeaseRunner();
      const report = await runOceanBaseTtlCleanup({
        scope: 'core',
        runtime: cascadeRuntime,
        leaseCache: lease.leaseCache,
        now,
        policies: [
          {
            id: 'core.cascade_pre_commit',
            table: 'cascade_pre_commit',
            datasource: 'main',
            timeColumn: 'expired_time',
            childTables: [{ table: 'cascade_pre_commit_child', foreignKeyColumn: 'parent_id' }],
            retention: { mode: 'deadline' }
          },
          {
            id: 'core.after_cascade_pre_commit',
            table: 'after_cascade_pre_commit',
            datasource: 'main',
            timeColumn: 'expired_time',
            retention: { mode: 'deadline' }
          }
        ]
      });
      expect(cascadeTxAttempts).toBe(1);
      expect(report.datasources[0]?.tables.map((t) => [t.id, t.status])).toEqual([
        ['core.cascade_pre_commit', 'failed'],
        ['core.after_cascade_pre_commit', 'completed']
      ]);
      expect(report.totalDeletedRows).toBe(0);
    } finally {
      await cascadeRuntime.close();
    }
  });

  it('rejects out-of-range cutoff years and sub-millisecond dynamic retentionHours', async () => {
    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const runtime = createMockOceanBaseTtlRuntime({ baseDb: db });
    try {
      await expect(
        runOceanBaseTtlPolicy({
          runtime,
          physicalDatasource: 'main',
          now: new Date('0999-12-31T23:59:59.000Z'),
          policy: {
            id: 'core.year_low',
            table: 'tbl_year',
            datasource: 'main',
            timeColumn: 'expired_time',
            retention: { mode: 'deadline' }
          }
        })
      ).rejects.toMatchObject({ reason: 'invalid_policy' });

      await expect(
        runOceanBaseTtlPolicy({
          runtime,
          physicalDatasource: 'main',
          now: new Date('+010000-01-01T00:00:00.000Z'),
          policy: {
            id: 'core.year_high',
            table: 'tbl_year',
            datasource: 'main',
            timeColumn: 'expired_time',
            retention: { mode: 'deadline' }
          }
        })
      ).rejects.toMatchObject({ reason: 'invalid_policy' });

      // Subtracting a huge retentionMs pushes UTC year below 1000.
      await expect(
        runOceanBaseTtlPolicy({
          runtime,
          physicalDatasource: 'main',
          now: new Date('1000-01-01T00:00:00.000Z'),
          policy: {
            id: 'core.year_underflow',
            table: 'tbl_year',
            datasource: 'main',
            timeColumn: 'create_time',
            retention: { mode: 'fixed_retention', retentionMs: 1_000 }
          }
        })
      ).rejects.toMatchObject({ reason: 'invalid_policy' });

      await expect(
        runOceanBaseTtlPolicy({
          runtime,
          physicalDatasource: 'main',
          now: new Date('2026-12-19T06:00:00.000Z'),
          policy: {
            id: 'core.tiny_hours',
            table: 'tbl_year',
            datasource: 'main',
            timeColumn: 'create_time',
            retention: {
              mode: 'dynamic_retention_hours',
              resolveRetentionHours: () => 1e-12
            }
          }
        })
      ).rejects.toMatchObject({ reason: 'invalid_policy' });
    } finally {
      await runtime.close();
    }
  });

  it('silently short-circuits scheduler trigger on closing runtime or shouldSkip and waits for idle', async () => {
    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const loggerError = vi.fn();
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const closingRuntime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: loggerError
      },
      closeHandler: async () => {
        await closeGate;
      }
    });

    const withLease = vi.fn();
    let skipping = true;
    const scheduler = createOceanBaseTtlScheduler({
      scope: 'core',
      runtime: closingRuntime,
      policies: [
        {
          id: 'core.closing_tbl',
          table: 'closing_tbl',
          datasource: 'main',
          timeColumn: 'expired_time',
          retention: { mode: 'deadline' }
        }
      ],
      leaseCache: { withLease },
      shouldSkip: () => skipping
    });

    // 1. shouldSkip === true -> silent undefined.
    expect(await scheduler.trigger()).toBeUndefined();
    expect(withLease).not.toHaveBeenCalled();
    expect(loggerError).not.toHaveBeenCalled();

    // 2. runtime.getState() === 'closing' -> silent undefined with zero error logs.
    skipping = false;
    const closePromise = closingRuntime.close();
    expect(closingRuntime.getState()).toBe('closing');
    expect(await scheduler.trigger()).toBeUndefined();
    expect(withLease).not.toHaveBeenCalled();
    expect(loggerError).not.toHaveBeenCalled();

    releaseClose();
    await closePromise;
    await scheduler.waitForIdle();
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
        runtime: getDbRuntime('oceanbase'),
        policy: deadlinePolicy,
        physicalDatasource: 'main'
      });
      expect(pass1.status).toBe('capped');
      expect(pass1.reachedBatchLimit).toBe(true);
      expect(pass1.batchesExecuted).toBe(2);
      expect(pass1.deletedRows).toBe(6);

      const pass2 = await runOceanBaseTtlPolicy({
        runtime: getDbRuntime('oceanbase'),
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
          runtime: getDbRuntime('oceanbase'),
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
          runtime: getDbRuntime('oceanbase'),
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
          runtime: getDbRuntime('oceanbase'),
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

  it('rolls back cascade delete on missing second child table (1146) without leaking error.sql or bound IDs into OTel logs', async () => {
    if (REQUIRE_OB && LIVE_OB_URI.length === 0) {
      throw new Error(
        'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
      );
    }
    if (LIVE_OB_URI.length === 0) {
      return;
    }

    // Load the real OTel sink and LogTape from sdk/otel without adding workspace deps to @fastgpt/dal.
    const sdkOtelRoot = path.resolve(import.meta.dirname, '../../../../sdk/otel');
    const sdkRequire = createRequire(path.join(sdkOtelRoot, 'package.json'));
    const logtapePath = sdkRequire.resolve('@logtape/logtape').replace(/\.cjs$/, '.js');
    const otelEntryPath = path.join(sdkOtelRoot, 'dist/logger-entry.mjs');
    const logtapeMod = (await import(pathToFileURL(logtapePath).href)) as {
      configure: (config: Record<string, unknown>) => Promise<void>;
      dispose: () => Promise<void>;
      getLogger: (category: string[]) => {
        debug: (message: string, properties?: Record<string, unknown>) => void;
        info: (message: string, properties?: Record<string, unknown>) => void;
        warn: (message: string, properties?: Record<string, unknown>) => void;
        error: (message: string, properties?: Record<string, unknown>) => void;
      };
    };
    const otelMod = (await import(pathToFileURL(otelEntryPath).href)) as {
      getOpenTelemetrySink: (options: {
        loggerProvider: {
          getLogger: () => { emit: (record: unknown) => void };
        };
      }) => unknown;
    };

    const otelRecords: unknown[] = [];
    const otelSink = otelMod.getOpenTelemetrySink({
      loggerProvider: {
        getLogger: () => ({
          emit: (record: unknown) => {
            otelRecords.push(record);
          }
        })
      }
    });
    await logtapeMod.configure({
      sinks: { otel: otelSink },
      loggers: [{ category: [], lowestLevel: 'trace', sinks: ['otel'] }]
    });
    const otelLogtapeLogger = logtapeMod.getLogger(['fastgpt', 'dal', 'ttl-test']);
    const dbLogger: DbLogger = {
      debug: (msg, meta) => otelLogtapeLogger.debug(msg, meta),
      info: (msg, meta) => otelLogtapeLogger.info(msg, meta),
      warn: (msg, meta) => otelLogtapeLogger.warn(msg, meta),
      error: (msg, meta) => otelLogtapeLogger.error(msg, meta)
    };

    const { createPool } = await import('mysql2');
    const dbName = buildWorkerIsolatedDatabaseName('fg_ob_ttl_log');
    const adminPool = createPool({ uri: LIVE_OB_URI, connectionLimit: 2 }).promise();
    const parsedUri = new URL(LIVE_OB_URI);
    parsedUri.pathname = `/${dbName}`;
    const dbUrl = parsedUri.toString();
    let runtime: DbRuntime | undefined;

    try {
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );
      const deps = createOceanBaseRuntimeDeps({ mainWriteUrl: dbUrl });
      runtime = configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: dbUrl,
        logger: dbLogger,
        ...deps
      });

      const obDb = deps.oceanBaseExecutorResolver({ datasource: 'main' }) as Kysely<any>;
      await sql
        .raw(
          `CREATE TABLE IF NOT EXISTS \`_fg_test_ttl_log_parent\` (
        \`_id\` VARCHAR(24) NOT NULL,
        \`expired_time\` DATETIME(3) NOT NULL,
        PRIMARY KEY (\`_id\`),
        KEY \`fg_test_ttl_log_parent_exp\` (\`expired_time\`, \`_id\`)
      ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
        )
        .execute(obDb);
      await sql
        .raw(
          `CREATE TABLE IF NOT EXISTS \`_fg_test_ttl_log_child_ok\` (
        \`_id\` VARCHAR(24) NOT NULL,
        \`parent_id\` VARCHAR(24) NOT NULL,
        PRIMARY KEY (\`_id\`),
        KEY \`fg_test_ttl_log_child_ok_pid\` (\`parent_id\`)
      ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
        )
        .execute(obDb);

      const secretParentId = createEntityId();
      const childId = createEntityId();
      await obDb
        .insertInto('_fg_test_ttl_log_parent')
        .values({ _id: secretParentId, expired_time: new Date(Date.now() - 3_600_000) })
        .execute();
      await obDb
        .insertInto('_fg_test_ttl_log_child_ok')
        .values({ _id: childId, parent_id: secretParentId })
        .execute();

      const lease = createInMemoryLeaseRunner();
      const report = await runOceanBaseTtlCleanup({
        scope: 'core',
        runtime,
        logger: dbLogger,
        leaseCache: lease.leaseCache,
        policies: [
          {
            id: 'core.ttl_otel_redaction',
            table: '_fg_test_ttl_log_parent',
            datasource: 'main',
            timeColumn: 'expired_time',
            retention: { mode: 'deadline' },
            childTables: [
              { table: '_fg_test_ttl_log_child_ok', foreignKeyColumn: 'parent_id' },
              { table: '_fg_test_ttl_log_child_missing', foreignKeyColumn: 'parent_id' }
            ]
          }
        ]
      });

      const tableReport = report.datasources[0]?.tables[0];
      expect(tableReport).toMatchObject({
        status: 'failed',
        scannedRows: 0,
        deletedRows: 0,
        childDeletedRows: 0,
        batchesExecuted: 0
      });
      expect(tableReport?.errorMessage).toContain('ER_NO_SUCH_TABLE');
      expect(tableReport?.errorMessage).not.toContain(secretParentId);
      expect(tableReport?.errorMessage).not.toContain('DELETE FROM');

      // Both parent and first child must survive due to atomic rollback.
      const remainingParents = await obDb
        .selectFrom('_fg_test_ttl_log_parent')
        .select('_id')
        .execute();
      const remainingChildren = await obDb
        .selectFrom('_fg_test_ttl_log_child_ok')
        .select('_id')
        .execute();
      expect(remainingParents).toEqual([{ _id: secretParentId }]);
      expect(remainingChildren).toEqual([{ _id: childId }]);

      const serializedOtel = JSON.stringify(otelRecords);
      expect(otelRecords.length).toBeGreaterThanOrEqual(1);
      expect(serializedOtel).toContain('ER_NO_SUCH_TABLE');
      expect(serializedOtel).toContain('1146');
      expect(serializedOtel).not.toContain(secretParentId);
      expect(serializedOtel).not.toContain('DELETE FROM');
    } finally {
      await closeDbRuntime();
      await adminPool.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => undefined);
      await adminPool.end().catch(() => undefined);
      await logtapeMod.dispose();
    }
  }, 90_000);

  it('isolates cascade deletes across independent SeekDB runtime and global runtime with identical IDs', async () => {
    if (REQUIRE_OB && LIVE_OB_URI.length === 0) {
      throw new Error(
        'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
      );
    }
    if (LIVE_OB_URI.length === 0) {
      return;
    }

    const { createPool } = await import('mysql2');
    const dbNameA = buildWorkerIsolatedDatabaseName('fg_ob_ttl_iso_a');
    const dbNameB = buildWorkerIsolatedDatabaseName('fg_ob_ttl_iso_b');
    const adminPool = createPool({ uri: LIVE_OB_URI, connectionLimit: 2 }).promise();
    const buildDbUrl = (dbName: string): string => {
      const parsedUri = new URL(LIVE_OB_URI);
      parsedUri.pathname = `/${dbName}`;
      return parsedUri.toString();
    };

    const parentDdl = `CREATE TABLE IF NOT EXISTS \`_fg_test_ttl_iso_parent\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`expired_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_test_ttl_iso_parent_exp\` (\`expired_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
    const childDdl = `CREATE TABLE IF NOT EXISTS \`_fg_test_ttl_iso_child\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`parent_id\` VARCHAR(24) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_test_ttl_iso_child_pid\` (\`parent_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

    let runtimeA: DbRuntime | undefined;
    try {
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbNameA}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbNameB}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );

      const urlA = buildDbUrl(dbNameA);
      const urlB = buildDbUrl(dbNameB);
      runtimeA = new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: urlA,
        ...createOceanBaseRuntimeDeps({ mainWriteUrl: urlA })
      });
      const runtimeB = configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: urlB,
        ...createOceanBaseRuntimeDeps({ mainWriteUrl: urlB })
      });

      const dbA = getOceanBaseExecutor({ datasource: 'main', runtime: runtimeA });
      const dbB = getOceanBaseExecutor({ datasource: 'main', runtime: runtimeB });
      const sharedParentId = createEntityId();
      const sharedChildId = createEntityId();
      const expiredTime = new Date('2026-12-18T00:00:00.000Z');
      const now = new Date('2026-12-19T06:00:00.000Z');

      for (const targetDb of [dbA, dbB]) {
        await sql.raw(parentDdl).execute(targetDb);
        await sql.raw(childDdl).execute(targetDb);
        await targetDb
          .insertInto('_fg_test_ttl_iso_parent')
          .values({ _id: sharedParentId, expired_time: expiredTime })
          .execute();
        await targetDb
          .insertInto('_fg_test_ttl_iso_child')
          .values({ _id: sharedChildId, parent_id: sharedParentId })
          .execute();
      }

      const isoPolicy: OceanBaseTtlPolicy = {
        id: 'test.dual_db_isolation',
        table: '_fg_test_ttl_iso_parent',
        datasource: 'main',
        timeColumn: 'expired_time',
        retention: { mode: 'deadline' },
        childTables: [{ table: '_fg_test_ttl_iso_child', foreignKeyColumn: 'parent_id' }]
      };

      // 1. Explicit standalone runtimeA must delete only dbA and leave global dbB untouched.
      const reportA = await runOceanBaseTtlPolicy({
        runtime: runtimeA,
        policy: isoPolicy,
        physicalDatasource: 'main',
        now
      });
      expect(reportA).toMatchObject({ status: 'completed', deletedRows: 1, childDeletedRows: 1 });
      expect(await dbA.selectFrom('_fg_test_ttl_iso_parent').select('_id').execute()).toEqual([]);
      expect(await dbA.selectFrom('_fg_test_ttl_iso_child').select('_id').execute()).toEqual([]);
      expect(await dbB.selectFrom('_fg_test_ttl_iso_parent').select('_id').execute()).toEqual([
        { _id: sharedParentId }
      ]);
      expect(await dbB.selectFrom('_fg_test_ttl_iso_child').select('_id').execute()).toEqual([
        { _id: sharedChildId }
      ]);

      // 2. Omitting runtime targets global runtimeB and cleans dbB cleanly.
      const reportB = await runOceanBaseTtlPolicy({
        policy: isoPolicy,
        physicalDatasource: 'main',
        now
      });
      expect(reportB).toMatchObject({ status: 'completed', deletedRows: 1, childDeletedRows: 1 });
      expect(await dbB.selectFrom('_fg_test_ttl_iso_parent').select('_id').execute()).toEqual([]);
      expect(await dbB.selectFrom('_fg_test_ttl_iso_child').select('_id').execute()).toEqual([]);
    } finally {
      await runtimeA?.close().catch(() => undefined);
      await closeDbRuntime().catch(() => undefined);
      await adminPool.query(`DROP DATABASE IF EXISTS \`${dbNameA}\``).catch(() => undefined);
      await adminPool.query(`DROP DATABASE IF EXISTS \`${dbNameB}\``).catch(() => undefined);
      await adminPool.end().catch(() => undefined);
    }
  }, 90_000);

  it('produces identical cross-batch millisecond cleanup results on default and dateStrings=true SeekDB connections', async () => {
    if (REQUIRE_OB && LIVE_OB_URI.length === 0) {
      throw new Error(
        'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
      );
    }
    if (LIVE_OB_URI.length === 0) {
      return;
    }

    const { createPool } = await import('mysql2');
    const dbName = buildWorkerIsolatedDatabaseName('fg_ob_ttl_datestr');
    const adminPool = createPool({ uri: LIVE_OB_URI, connectionLimit: 2 }).promise();
    const buildDbUrl = (dateStrings: boolean): string => {
      const parsedUri = new URL(LIVE_OB_URI);
      parsedUri.pathname = `/${dbName}`;
      if (dateStrings) {
        parsedUri.searchParams.set('dateStrings', 'true');
      } else {
        parsedUri.searchParams.delete('dateStrings');
      }
      return parsedUri.toString();
    };

    const ddl = `CREATE TABLE IF NOT EXISTS \`_fg_test_ttl_datestr\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`expired_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_test_ttl_datestr_exp\` (\`expired_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

    const policy: OceanBaseTtlPolicy = {
      id: 'test.datestrings_parity',
      table: '_fg_test_ttl_datestr',
      datasource: 'main',
      timeColumn: 'expired_time',
      retention: { mode: 'deadline' },
      batchSize: 3,
      maxBatchesPerRun: 10
    };

    let defaultRuntime: DbRuntime | undefined;
    let dateStringsRuntime: DbRuntime | undefined;

    try {
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );

      const defaultUrl = buildDbUrl(false);
      const dateStringsUrl = buildDbUrl(true);
      defaultRuntime = new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: defaultUrl,
        ...createOceanBaseRuntimeDeps({ mainWriteUrl: defaultUrl })
      });
      dateStringsRuntime = new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: dateStringsUrl,
        ...createOceanBaseRuntimeDeps({ mainWriteUrl: dateStringsUrl })
      });

      const defaultDb = getOceanBaseExecutor({ datasource: 'main', runtime: defaultRuntime });
      const dateStringsDb = getOceanBaseExecutor({
        datasource: 'main',
        runtime: dateStringsRuntime
      });
      await sql.raw(ddl).execute(defaultDb);

      // Confirm driver behavior differs: Date on default pool, string on dateStrings=true pool.
      const defaultRawClock = (
        await sql<{ now_utc: unknown }>`SELECT UTC_TIMESTAMP(3) AS now_utc`.execute(defaultDb)
      ).rows[0]?.now_utc;
      const dateStringsRawClock = (
        await sql<{ now_utc: unknown }>`SELECT UTC_TIMESTAMP(3) AS now_utc`.execute(dateStringsDb)
      ).rows[0]?.now_utc;
      expect(defaultRawClock).toBeInstanceOf(Date);
      expect(typeof dateStringsRawClock).toBe('string');

      const runScenario = async ({
        targetRuntime,
        cutoff,
        omitNow,
        freshIds
      }: {
        targetRuntime: DbRuntime;
        cutoff: Date;
        omitNow: boolean;
        freshIds: readonly string[];
      }): Promise<{
        status: string;
        deletedRows: number;
        batchesExecuted: number;
        remainingIds: string[];
      }> => {
        const writeDb = getOceanBaseExecutor({ datasource: 'main', runtime: defaultRuntime });
        await writeDb.deleteFrom('_fg_test_ttl_datestr').execute();

        const cutoffMs = cutoff.getTime();
        const expiredBefore = new Date(cutoffMs - (omitNow ? 60_000 : 1));
        const expiredAt = new Date(cutoffMs - (omitNow ? 30_000 : 0));
        const freshAfter = new Date(cutoffMs + (omitNow ? 60_000 : 1));

        const rowsToInsert = [
          { _id: createEntityId(), expired_time: expiredBefore },
          { _id: createEntityId(), expired_time: expiredBefore },
          { _id: createEntityId(), expired_time: expiredAt },
          { _id: createEntityId(), expired_time: expiredAt },
          { _id: createEntityId(), expired_time: expiredAt },
          { _id: createEntityId(), expired_time: expiredAt },
          { _id: createEntityId(), expired_time: expiredAt },
          ...freshIds.map((id) => ({ _id: id, expired_time: freshAfter }))
        ];
        await writeDb.insertInto('_fg_test_ttl_datestr').values(rowsToInsert).execute();

        const report = await runOceanBaseTtlPolicy({
          runtime: targetRuntime,
          policy,
          physicalDatasource: 'main',
          ...(omitNow ? {} : { now: cutoff })
        });
        const remaining = await writeDb
          .selectFrom('_fg_test_ttl_datestr')
          .select('_id')
          .orderBy('_id', 'asc')
          .execute();
        const remainingIds = remaining.map((row) => String(row._id));
        expect(remainingIds).toEqual(freshIds);

        return {
          status: report.status,
          deletedRows: report.deletedRows,
          batchesExecuted: report.batchesExecuted,
          remainingIds
        };
      };

      const fixedCutoff = new Date('2026-12-19T06:00:00.456Z');
      const explicitFreshIds = [createEntityId(), createEntityId(), createEntityId()].sort();
      const explicitDefault = await runScenario({
        targetRuntime: defaultRuntime,
        cutoff: fixedCutoff,
        omitNow: false,
        freshIds: explicitFreshIds
      });
      const explicitDateStrings = await runScenario({
        targetRuntime: dateStringsRuntime,
        cutoff: fixedCutoff,
        omitNow: false,
        freshIds: explicitFreshIds
      });
      expect(explicitDefault).toEqual({
        status: 'completed',
        deletedRows: 7,
        batchesExecuted: 3,
        remainingIds: explicitFreshIds
      });
      expect(explicitDateStrings).toEqual(explicitDefault);

      const serverClockBase = await readOceanBaseServerUtcNow(defaultDb);
      const serverFreshIds = [createEntityId(), createEntityId(), createEntityId()].sort();
      const serverDefault = await runScenario({
        targetRuntime: defaultRuntime,
        cutoff: serverClockBase,
        omitNow: true,
        freshIds: serverFreshIds
      });
      const serverDateStrings = await runScenario({
        targetRuntime: dateStringsRuntime,
        cutoff: serverClockBase,
        omitNow: true,
        freshIds: serverFreshIds
      });
      expect(serverDefault).toEqual({
        status: 'completed',
        deletedRows: 7,
        batchesExecuted: 3,
        remainingIds: serverFreshIds
      });
      expect(serverDateStrings).toEqual(serverDefault);
    } finally {
      await defaultRuntime?.close().catch(() => undefined);
      await dateStringsRuntime?.close().catch(() => undefined);
      await adminPool.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => undefined);
      await adminPool.end().catch(() => undefined);
    }
  }, 90_000);

  it('aborts with DbTransactionOutcomeUnknownError on live SeekDB single-table autocommit DELETE reply-loss without replay or scanning subsequent tables', async () => {
    if (REQUIRE_OB && LIVE_OB_URI.length === 0) {
      throw new Error(
        'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
      );
    }
    if (LIVE_OB_URI.length === 0) {
      return;
    }

    const ddlA = `CREATE TABLE IF NOT EXISTS \`_fg_test_ttl_loss_a\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`expired_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_test_ttl_loss_a_exp\` (\`expired_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
    const ddlB = `CREATE TABLE IF NOT EXISTS \`_fg_test_ttl_loss_b\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`expired_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_test_ttl_loss_b_exp\` (\`expired_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

    const harness = await createOceanBaseTestHarness({
      uri: LIVE_OB_URI,
      tables: ['_fg_test_ttl_loss_a', '_fg_test_ttl_loss_b'],
      ddls: [ddlA, ddlB]
    });

    try {
      const obDb: Kysely<any> = harness.db;
      const expired = new Date(Date.now() - 3_600_000);
      const disconnectErrors = [
        Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
        Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' }),
        Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })
      ];

      for (const injectedError of disconnectErrors) {
        await harness.clearAll();
        const idA = createEntityId();
        const idB = createEntityId();
        await harness.insertRawRow({
          table: '_fg_test_ttl_loss_a',
          row: { _id: idA, expired_time: expired }
        });
        await harness.insertRawRow({
          table: '_fg_test_ttl_loss_b',
          row: { _id: idB, expired_time: expired }
        });

        const executor = obDb.getExecutor();
        const originalExec = executor.executeQuery.bind(executor);
        let deleteCountA = 0;
        let tableBAccessCount = 0;
        const spy = vi.spyOn(executor, 'executeQuery').mockImplementation(async (query) => {
          if (query.sql.includes('`_fg_test_ttl_loss_b`')) {
            tableBAccessCount += 1;
          }
          const result = await originalExec(query);
          if (query.sql.toLowerCase().startsWith('delete from `_fg_test_ttl_loss_a`')) {
            deleteCountA += 1;
            // Real DELETE already committed on SeekDB; simulate lost reply before caller observes result.
            throw injectedError;
          }
          return result;
        });

        let caught: unknown;
        try {
          const lease = createInMemoryLeaseRunner();
          await runOceanBaseTtlCleanup({
            scope: 'core',
            runtime: getDbRuntime('oceanbase'),
            leaseCache: lease.leaseCache,
            policies: [
              {
                id: 'test.loss_a',
                table: '_fg_test_ttl_loss_a',
                datasource: 'main',
                timeColumn: 'expired_time',
                retention: { mode: 'deadline' }
              },
              {
                id: 'test.loss_b',
                table: '_fg_test_ttl_loss_b',
                datasource: 'main',
                timeColumn: 'expired_time',
                retention: { mode: 'deadline' }
              }
            ]
          });
        } catch (error) {
          caught = error;
        } finally {
          spy.mockRestore();
        }

        assertTransactionOutcomeUnknown({
          caught,
          expectedCause: injectedError,
          label: injectedError.code
        });
        expect(deleteCountA, injectedError.code).toBe(1);
        expect(tableBAccessCount, injectedError.code).toBe(0);

        const remainingA = await obDb.selectFrom('_fg_test_ttl_loss_a').select('_id').execute();
        const remainingB = await obDb.selectFrom('_fg_test_ttl_loss_b').select('_id').execute();
        expect(remainingA, injectedError.code).toEqual([]);
        expect(remainingB, injectedError.code).toEqual([{ _id: idB }]);
      }
    } finally {
      await harness.close();
    }
  }, 90_000);

  it('bounds child table deletes per batchSize transaction, probes secondary child tables at exact budget, and resumes after interruption', async () => {
    const now = new Date('2026-12-21T10:00:00.000Z');
    const expiredAt = new Date('2026-11-01T00:00:00.000Z');
    const parentId = createEntityId();

    // 1. Mock single parent with 1,001 children (batchSize=500): commits 500, 500, 1 and deletes parent only on batch 3.
    let childRemaining = 1_001;
    let parentAlive = true;
    let txCommitted = 0;
    const txSnapshots: Array<{ childDeleted: number; parentDeleted: number }> = [];
    const { db: baseDb } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('`_ttl_id`')) {
        return { rows: parentAlive ? [{ _ttl_id: parentId, _ttl_time: expiredAt }] : [] };
      }
      return { rows: [] };
    });
    const { db: txDb } = createMockOceanBaseKysely((q) => {
      const lower = q.sql.toLowerCase();
      if (lower.includes('for update')) {
        return { rows: parentAlive ? [{ _id: parentId }] : [] };
      }
      if (lower.startsWith('delete from `child_items`')) {
        const limit = Number(q.parameters[q.parameters.length - 1]);
        const deleted = Math.min(limit, childRemaining);
        childRemaining -= deleted;
        txSnapshots[txSnapshots.length - 1]!.childDeleted += deleted;
        return { rows: [], numAffectedRows: BigInt(deleted) };
      }
      if (lower.includes('`_ttl_exists`') && q.sql.includes('`child_items`')) {
        return { rows: childRemaining > 0 ? [{ _ttl_exists: 1 }] : [] };
      }
      if (lower.startsWith('delete from `parent_items`')) {
        const deleted = parentAlive ? 1 : 0;
        parentAlive = false;
        txSnapshots[txSnapshots.length - 1]!.parentDeleted += deleted;
        return { rows: [], numAffectedRows: BigInt(deleted) };
      }
      return { rows: [] };
    });
    const mockRuntime = createMockOceanBaseTtlRuntime({
      baseDb,
      transactionRunner: async ({ execute }) => {
        txSnapshots.push({ childDeleted: 0, parentDeleted: 0 });
        const result = await execute(txDb);
        txCommitted += 1;
        return result;
      }
    });
    try {
      const policy: OceanBaseTtlPolicy = {
        id: 'core.bounded_child_test',
        table: 'parent_items',
        datasource: 'main',
        timeColumn: 'expired_time',
        retention: { mode: 'deadline' },
        childTables: [{ table: 'child_items', foreignKeyColumn: 'parent_id' }],
        batchSize: 500
      };

      const capped = await runOceanBaseTtlPolicy({
        runtime: mockRuntime,
        policy: { ...policy, maxBatchesPerRun: 1 },
        physicalDatasource: 'main',
        now
      });
      expect(capped).toMatchObject({
        status: 'capped',
        reachedBatchLimit: true,
        scannedRows: 1,
        deletedRows: 0,
        childDeletedRows: 500,
        batchesExecuted: 1
      });
      expect(parentAlive).toBe(true);
      expect(childRemaining).toBe(501);

      const resumed = await runOceanBaseTtlPolicy({
        runtime: mockRuntime,
        policy: { ...policy, maxBatchesPerRun: 5 },
        physicalDatasource: 'main',
        now
      });
      expect(resumed).toMatchObject({
        status: 'completed',
        reachedBatchLimit: false,
        scannedRows: 1,
        deletedRows: 1,
        childDeletedRows: 501,
        batchesExecuted: 2
      });
      expect(parentAlive).toBe(false);
      expect(childRemaining).toBe(0);
      expect(txCommitted).toBe(3);
      expect(txSnapshots).toEqual([
        { childDeleted: 500, parentDeleted: 0 },
        { childDeleted: 500, parentDeleted: 0 },
        { childDeleted: 1, parentDeleted: 1 }
      ]);
    } finally {
      await mockRuntime.close();
    }

    // 2. Multi-child exact budget: child_a consumes full batchSize=2 and empties, child_b still has 1 row -> must defer parent delete.
    let childARemaining = 2;
    let childBRemaining = 1;
    let multiParentAlive = true;
    const multiTxSnapshots: Array<{ childDeleted: number; parentDeleted: number }> = [];
    const { db: multiBaseDb } = createMockOceanBaseKysely((q) =>
      q.sql.includes('`_ttl_id`')
        ? { rows: multiParentAlive ? [{ _ttl_id: parentId, _ttl_time: expiredAt }] : [] }
        : { rows: [] }
    );
    const { db: multiTxDb } = createMockOceanBaseKysely((q) => {
      const lower = q.sql.toLowerCase();
      if (lower.includes('for update')) {
        return { rows: multiParentAlive ? [{ _id: parentId }] : [] };
      }
      if (lower.startsWith('delete from `child_a`')) {
        const limit = Number(q.parameters[q.parameters.length - 1]);
        const deleted = Math.min(limit, childARemaining);
        childARemaining -= deleted;
        multiTxSnapshots[multiTxSnapshots.length - 1]!.childDeleted += deleted;
        return { rows: [], numAffectedRows: BigInt(deleted) };
      }
      if (lower.includes('`_ttl_exists`') && q.sql.includes('`child_a`')) {
        return { rows: childARemaining > 0 ? [{ _ttl_exists: 1 }] : [] };
      }
      if (lower.startsWith('delete from `child_b`')) {
        const limit = Number(q.parameters[q.parameters.length - 1]);
        const deleted = Math.min(limit, childBRemaining);
        childBRemaining -= deleted;
        multiTxSnapshots[multiTxSnapshots.length - 1]!.childDeleted += deleted;
        return { rows: [], numAffectedRows: BigInt(deleted) };
      }
      if (lower.includes('`_ttl_exists`') && q.sql.includes('`child_b`')) {
        return { rows: childBRemaining > 0 ? [{ _ttl_exists: 1 }] : [] };
      }
      if (lower.startsWith('delete from `multi_parent`')) {
        const deleted = multiParentAlive ? 1 : 0;
        multiParentAlive = false;
        multiTxSnapshots[multiTxSnapshots.length - 1]!.parentDeleted += deleted;
        return { rows: [], numAffectedRows: BigInt(deleted) };
      }
      return { rows: [] };
    });
    const multiRuntime = createMockOceanBaseTtlRuntime({
      baseDb: multiBaseDb,
      transactionRunner: async ({ execute }) => {
        multiTxSnapshots.push({ childDeleted: 0, parentDeleted: 0 });
        return execute(multiTxDb);
      }
    });
    try {
      const report = await runOceanBaseTtlPolicy({
        runtime: multiRuntime,
        policy: {
          id: 'core.multi_child_budget',
          table: 'multi_parent',
          datasource: 'main',
          timeColumn: 'expired_time',
          retention: { mode: 'deadline' },
          childTables: [
            { table: 'child_a', foreignKeyColumn: 'parent_id' },
            { table: 'child_b', foreignKeyColumn: 'parent_id' }
          ],
          batchSize: 2,
          maxBatchesPerRun: 5
        },
        physicalDatasource: 'main',
        now
      });
      expect(report).toMatchObject({
        status: 'completed',
        scannedRows: 1,
        deletedRows: 1,
        childDeletedRows: 3,
        batchesExecuted: 2
      });
      expect(multiTxSnapshots).toEqual([
        { childDeleted: 2, parentDeleted: 0 },
        { childDeleted: 1, parentDeleted: 1 }
      ]);
      expect(multiParentAlive).toBe(false);
    } finally {
      await multiRuntime.close();
    }

    // 3. Live SeekDB verification: 1,001 children deleted in 500 -> 500 -> 1 batches with interrupt/resume and sibling isolation.
    if (REQUIRE_OB && LIVE_OB_URI.length === 0) {
      throw new Error(
        'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
      );
    }
    if (LIVE_OB_URI.length === 0) {
      return;
    }

    const parentDdl = `CREATE TABLE IF NOT EXISTS \`_fg_test_ttl_big_parent\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`expired_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_test_ttl_big_parent_exp\` (\`expired_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
    const childDdl = `CREATE TABLE IF NOT EXISTS \`_fg_test_ttl_big_child\` (
  \`parent_id\` VARCHAR(24) NOT NULL,
  \`sort_order\` INT NOT NULL,
  PRIMARY KEY (\`parent_id\`, \`sort_order\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

    const harness = await createOceanBaseTestHarness({
      uri: LIVE_OB_URI,
      tables: ['_fg_test_ttl_big_parent', '_fg_test_ttl_big_child'],
      ddls: [parentDdl, childDdl]
    });
    try {
      const obDb = harness.db;
      const expiredParentId = createEntityId();
      const liveSiblingId = createEntityId();
      const liveFuture = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      await harness.insertRawRow({
        table: '_fg_test_ttl_big_parent',
        row: { _id: expiredParentId, expired_time: new Date(Date.now() - 3_600_000) }
      });
      await harness.insertRawRow({
        table: '_fg_test_ttl_big_parent',
        row: { _id: liveSiblingId, expired_time: liveFuture }
      });
      const childRows = Array.from({ length: 1_001 }, (_, idx) => ({
        parent_id: expiredParentId,
        sort_order: idx
      }));
      await obDb.insertInto('_fg_test_ttl_big_child').values(childRows.slice(0, 500)).execute();
      await obDb.insertInto('_fg_test_ttl_big_child').values(childRows.slice(500, 1_000)).execute();
      await obDb.insertInto('_fg_test_ttl_big_child').values(childRows.slice(1_000)).execute();
      await harness.insertRawRow({
        table: '_fg_test_ttl_big_child',
        row: { parent_id: liveSiblingId, sort_order: 0 }
      });

      const livePolicy: OceanBaseTtlPolicy = {
        id: 'core.live_big_child',
        table: '_fg_test_ttl_big_parent',
        datasource: 'main',
        timeColumn: 'expired_time',
        retention: { mode: 'deadline' },
        childTables: [{ table: '_fg_test_ttl_big_child', foreignKeyColumn: 'parent_id' }],
        batchSize: 500
      };

      const pass1 = await runOceanBaseTtlPolicy({
        runtime: getDbRuntime('oceanbase'),
        policy: { ...livePolicy, maxBatchesPerRun: 1 },
        physicalDatasource: 'main'
      });
      expect(pass1).toMatchObject({
        status: 'capped',
        reachedBatchLimit: true,
        scannedRows: 1,
        deletedRows: 0,
        childDeletedRows: 500,
        batchesExecuted: 1
      });
      const midChildren = await obDb
        .selectFrom('_fg_test_ttl_big_child')
        .select((eb) => eb.fn.countAll<string>().as('cnt'))
        .where('parent_id', '=', expiredParentId)
        .executeTakeFirstOrThrow();
      expect(Number(midChildren.cnt)).toBe(501);
      expect(
        await obDb
          .selectFrom('_fg_test_ttl_big_parent')
          .select('_id')
          .where('_id', '=', expiredParentId)
          .execute()
      ).toEqual([{ _id: expiredParentId }]);

      const pass2 = await runOceanBaseTtlPolicy({
        runtime: getDbRuntime('oceanbase'),
        policy: { ...livePolicy, maxBatchesPerRun: 5 },
        physicalDatasource: 'main'
      });
      expect(pass2).toMatchObject({
        status: 'completed',
        reachedBatchLimit: false,
        scannedRows: 1,
        deletedRows: 1,
        childDeletedRows: 501,
        batchesExecuted: 2
      });
      expect(
        await obDb
          .selectFrom('_fg_test_ttl_big_parent')
          .select('_id')
          .orderBy('_id', 'asc')
          .execute()
      ).toEqual([{ _id: liveSiblingId }]);
      expect(
        await obDb
          .selectFrom('_fg_test_ttl_big_child')
          .select(['parent_id', 'sort_order'])
          .execute()
      ).toEqual([{ parent_id: liveSiblingId, sort_order: 0 }]);
    } finally {
      await harness.close();
    }
  }, 90_000);

  it('rolls back without progress callback when aborted or lease is lost during remaining-children probe', async () => {
    const now = new Date('2026-12-21T10:00:00.000Z');
    const expiredAt = new Date('2026-11-01T00:00:00.000Z');
    const parentId = createEntityId();
    const activeParentId = createEntityId();

    const createStagedRunner = (opts: {
      initialChildren: Record<string, number>;
      childTables: readonly string[];
      batchSize: number;
      onProbe?: (params: { childTable: string; probeCount: number }) => void;
    }) => {
      const committedChildren: Record<string, number> = { ...opts.initialChildren };
      const activeSiblingChildren: Record<string, number> = Object.fromEntries(
        opts.childTables.map((table) => [table, 3])
      );
      let committedParentAlive = true;
      let committedActiveParentAlive = true;
      let stagedChildren: Record<string, number> | undefined;
      let stagedActiveChildren: Record<string, number> | undefined;
      let stagedParentAlive: boolean | undefined;
      let stagedActiveParentAlive: boolean | undefined;
      let commitCount = 0;
      let rollbackCount = 0;
      let probeCount = 0;
      const progressEvents: OceanBaseTtlBatchProgress[] = [];

      const { db: baseDb } = createMockOceanBaseKysely((q) => {
        if (q.sql.includes('`_ttl_id`')) {
          return {
            rows: committedParentAlive ? [{ _ttl_id: parentId, _ttl_time: expiredAt }] : []
          };
        }
        return { rows: [] };
      });
      const { db: txDb } = createMockOceanBaseKysely((q) => {
        const lower = q.sql.toLowerCase();
        if (lower.includes('for update')) {
          const targetsExpired = q.parameters.includes(parentId) && stagedParentAlive;
          const targetsActive = q.parameters.includes(activeParentId) && stagedActiveParentAlive;
          return {
            rows: [
              ...(targetsExpired ? [{ _id: parentId }] : []),
              ...(targetsActive ? [{ _id: activeParentId }] : [])
            ]
          };
        }
        for (const table of opts.childTables) {
          if (lower.startsWith(`delete from \`${table}\``)) {
            const limit = Number(q.parameters[q.parameters.length - 1]);
            const targetActive = q.parameters.includes(activeParentId);
            const targetExpired = q.parameters.includes(parentId);
            let deleted = 0;
            if (targetExpired && stagedChildren !== undefined) {
              const take = Math.min(limit - deleted, stagedChildren[table] ?? 0);
              stagedChildren[table] = (stagedChildren[table] ?? 0) - take;
              deleted += take;
            }
            if (targetActive && stagedActiveChildren !== undefined) {
              const take = Math.min(limit - deleted, stagedActiveChildren[table] ?? 0);
              stagedActiveChildren[table] = (stagedActiveChildren[table] ?? 0) - take;
              deleted += take;
            }
            return { rows: [], numAffectedRows: BigInt(deleted) };
          }
          if (lower.includes('`_ttl_exists`') && q.sql.includes(`\`${table}\``)) {
            probeCount += 1;
            opts.onProbe?.({ childTable: table, probeCount });
            const hasExpired =
              q.parameters.includes(parentId) && (stagedChildren?.[table] ?? 0) > 0;
            const hasActive =
              q.parameters.includes(activeParentId) && (stagedActiveChildren?.[table] ?? 0) > 0;
            return { rows: hasExpired || hasActive ? [{ _ttl_exists: 1 }] : [] };
          }
        }
        if (lower.startsWith('delete from `parent_items`')) {
          let deleted = 0;
          if (q.parameters.includes(parentId) && stagedParentAlive) {
            stagedParentAlive = false;
            deleted += 1;
          }
          if (q.parameters.includes(activeParentId) && stagedActiveParentAlive) {
            stagedActiveParentAlive = false;
            deleted += 1;
          }
          return { rows: [], numAffectedRows: BigInt(deleted) };
        }
        return { rows: [] };
      });

      const runtime = createMockOceanBaseTtlRuntime({
        baseDb,
        transactionRunner: async ({ execute }) => {
          stagedChildren = { ...committedChildren };
          stagedActiveChildren = { ...activeSiblingChildren };
          stagedParentAlive = committedParentAlive;
          stagedActiveParentAlive = committedActiveParentAlive;
          try {
            const result = await execute(txDb);
            Object.assign(committedChildren, stagedChildren);
            Object.assign(activeSiblingChildren, stagedActiveChildren);
            committedParentAlive = stagedParentAlive;
            committedActiveParentAlive = stagedActiveParentAlive;
            commitCount += 1;
            return result;
          } catch (error) {
            rollbackCount += 1;
            throw error;
          } finally {
            stagedChildren = undefined;
            stagedActiveChildren = undefined;
            stagedParentAlive = undefined;
            stagedActiveParentAlive = undefined;
          }
        }
      });

      const policy: OceanBaseTtlPolicy = {
        id: 'core.probe_abort_test',
        table: 'parent_items',
        datasource: 'main',
        timeColumn: 'expired_time',
        retention: { mode: 'deadline' },
        childTables: opts.childTables.map((table) => ({ table, foreignKeyColumn: 'parent_id' })),
        batchSize: opts.batchSize,
        maxBatchesPerRun: 5
      };

      return {
        runtime,
        policy,
        progressEvents,
        snapshot: () => ({
          committedChildren: { ...committedChildren },
          activeSiblingChildren: { ...activeSiblingChildren },
          committedParentAlive,
          activeParentAlive: committedActiveParentAlive,
          commitCount,
          rollbackCount,
          probeCount
        })
      };
    };

    // (a) Abort during SELECT 1 remaining-children probe on batch 2 (1,001 children, batchSize=500):
    // batch 1 stays committed (500 deleted), batch 2 rolls back with zero second progress callback.
    const abortController = new AbortController();
    const abortCase = createStagedRunner({
      initialChildren: { child_items: 1_001 },
      childTables: ['child_items'],
      batchSize: 500,
      onProbe: ({ probeCount }) => {
        if (probeCount === 2) {
          abortController.abort();
        }
      }
    });
    try {
      const report = await runOceanBaseTtlPolicy({
        runtime: abortCase.runtime,
        policy: abortCase.policy,
        physicalDatasource: 'main',
        now,
        signal: abortController.signal,
        onBatchCommitted: (progress) => abortCase.progressEvents.push(progress)
      });
      expect(report).toMatchObject({
        status: 'capped',
        reachedBatchLimit: true,
        scannedRows: 1,
        deletedRows: 0,
        childDeletedRows: 500,
        batchesExecuted: 1
      });
      expect(abortCase.progressEvents).toEqual([
        {
          cutoff: now,
          scannedRows: 1,
          deletedRows: 0,
          childDeletedRows: 500,
          batchesExecuted: 1
        }
      ]);
      expect(abortCase.snapshot()).toEqual({
        committedChildren: { child_items: 501 },
        activeSiblingChildren: { child_items: 3 },
        committedParentAlive: true,
        activeParentAlive: true,
        commitCount: 1,
        rollbackCount: 1,
        probeCount: 2
      });
    } finally {
      await abortCase.runtime.close();
    }

    // (b) Lease loss during SELECT 1 remaining-children probe on batch 2:
    // throws RedisLeaseLostError, rolls back batch 2, preserves batch 1 and active sibling rows.
    const leaseKey = 'ob-ttl-cleanup:core:main';
    let leaseLost = false;
    const leaseCase = createStagedRunner({
      initialChildren: { child_items: 1_001 },
      childTables: ['child_items'],
      batchSize: 500,
      onProbe: ({ probeCount }) => {
        if (probeCount === 2) {
          leaseLost = true;
        }
      }
    });
    try {
      await expect(
        runOceanBaseTtlPolicy({
          runtime: leaseCase.runtime,
          policy: leaseCase.policy,
          physicalDatasource: 'main',
          now,
          lease: {
            signal: new AbortController().signal,
            assertValid: () => {
              if (leaseLost) {
                throw new RedisLeaseLostError({ key: leaseKey, label: 'test' });
              }
            }
          },
          onBatchCommitted: (progress) => leaseCase.progressEvents.push(progress)
        })
      ).rejects.toBeInstanceOf(RedisLeaseLostError);
      expect(leaseCase.progressEvents).toEqual([
        {
          cutoff: now,
          scannedRows: 1,
          deletedRows: 0,
          childDeletedRows: 500,
          batchesExecuted: 1
        }
      ]);
      expect(leaseCase.snapshot()).toEqual({
        committedChildren: { child_items: 501 },
        activeSiblingChildren: { child_items: 3 },
        committedParentAlive: true,
        activeParentAlive: true,
        commitCount: 1,
        rollbackCount: 1,
        probeCount: 2
      });
    } finally {
      await leaseCase.runtime.close();
    }

    // (c) Abort during secondary child SELECT 1 probe when remainingChildBudget <= 0:
    // rolls back child_a deletes and preserves parent, child_b, and active sibling rows.
    const secondaryController = new AbortController();
    const secondaryCase = createStagedRunner({
      initialChildren: { child_a: 2, child_b: 1 },
      childTables: ['child_a', 'child_b'],
      batchSize: 2,
      onProbe: ({ childTable }) => {
        if (childTable === 'child_b') {
          secondaryController.abort();
        }
      }
    });
    try {
      const report = await runOceanBaseTtlPolicy({
        runtime: secondaryCase.runtime,
        policy: secondaryCase.policy,
        physicalDatasource: 'main',
        now,
        signal: secondaryController.signal,
        onBatchCommitted: (progress) => secondaryCase.progressEvents.push(progress)
      });
      expect(report).toMatchObject({
        status: 'capped',
        reachedBatchLimit: true,
        scannedRows: 0,
        deletedRows: 0,
        childDeletedRows: 0,
        batchesExecuted: 0
      });
      expect(secondaryCase.progressEvents).toEqual([]);
      expect(secondaryCase.snapshot()).toEqual({
        committedChildren: { child_a: 2, child_b: 1 },
        activeSiblingChildren: { child_a: 3, child_b: 3 },
        committedParentAlive: true,
        activeParentAlive: true,
        commitCount: 0,
        rollbackCount: 1,
        probeCount: 2
      });
    } finally {
      await secondaryCase.runtime.close();
    }
  });
});
