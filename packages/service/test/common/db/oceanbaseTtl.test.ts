import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import nodeCron from 'node-cron';
import { coreOceanBaseTtlRegistry } from '@fastgpt/dal/db/oceanbase/ttl/registry';
import { validateOceanBaseTtlPolicies } from '@fastgpt/dal/db/oceanbase/ttl/types';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { createProcessMock } from '@test/utils/processMock';
import { configureDalRuntime, registerDalRuntimeShutdown } from '../../../common/db/dalRuntime';

const setCronMock = vi.hoisted(() => vi.fn());
const stopMock = vi.hoisted(() => vi.fn());
const destroyMock = vi.hoisted(() => vi.fn());

vi.mock('../../../common/system/cron', () => ({
  setCron: setCronMock.mockImplementation(() => ({ stop: stopMock, destroy: destroyMock }))
}));

import {
  DEFAULT_OCEANBASE_TTL_CRON,
  registerOceanBaseTtlCron,
  runCoreOceanBaseTtlCleanup,
  startCoreOceanBaseTtlCron
} from '../../../common/db/oceanbaseTtl';
import { getLLMRequestRecordExpiredTime } from '../../../core/ai/record/controller';

describe('@fastgpt/service/common/db/oceanbaseTtl', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    setCronMock.mockImplementation(() => ({ stop: stopMock, destroy: destroyMock }));
    stopMock.mockImplementation(() => undefined);
    destroyMock.mockImplementation(() => undefined);
    await closeDbRuntime();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  it('short-circuits without touching DB or Redis when runtime is unconfigured or mongo', async () => {
    const withLease = vi.fn();
    expect(await runCoreOceanBaseTtlCleanup({ leaseCache: { withLease } })).toBeUndefined();

    configureDbRuntime({
      dialect: 'mongo',
      mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt'
    });
    expect(await runCoreOceanBaseTtlCleanup({ leaseCache: { withLease } })).toBeUndefined();
    expect(withLease).not.toHaveBeenCalled();
  });

  it('runs core OceanBase TTL cleanup under scope "core" when DbRuntime is oceanbase', async () => {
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

    const acquiredKeys: string[] = [];
    const report = await runCoreOceanBaseTtlCleanup({
      policies: [
        {
          id: 'core.sample_ttl',
          table: 'sample_ttl',
          datasource: 'main',
          timeColumn: 'expired_time',
          retention: { mode: 'deadline' }
        }
      ],
      leaseCache: {
        withLease: async ({ key, fn }) => {
          acquiredKeys.push(key);
          return fn({ signal: new AbortController().signal, assertValid: () => undefined });
        }
      }
    });

    const corePolicies = coreOceanBaseTtlRegistry.snapshot();
    expect(() => validateOceanBaseTtlPolicies(corePolicies)).not.toThrow();
    expect(coreOceanBaseTtlRegistry.list({ datasource: 'main' })).toHaveLength(11);
    expect(coreOceanBaseTtlRegistry.list({ datasource: 'log' })).toHaveLength(4);
    for (const policy of corePolicies) {
      expect(policy.id.startsWith('core.')).toBe(true);
    }
    expect(acquiredKeys).toEqual(['ob-ttl-cleanup:core:main']);
    expect(report).toMatchObject({
      scope: 'core',
      logMode: 'shared',
      totalDeletedRows: 0,
      totalChildDeletedRows: 0
    });
    expect(report?.datasources[0]?.tables).toHaveLength(1);
    expect(report?.datasources[0]?.tables[0]).toMatchObject({
      id: 'core.sample_ttl',
      status: 'completed'
    });
    expect(report?.datasources[0]?.tables[0]?.errorMessage).toBeUndefined();
  });

  it('uses per-row expired_time from dynamic retentionHours without double-subtracting retention on llm_request_records', async () => {
    const serverNow = new Date('2026-12-25T10:00:00.000Z');
    const writeBase = new Date('2026-12-25T08:00:00.000Z');
    const shortExpired = getLLMRequestRecordExpiredTime(writeBase, 1); // 09:00 UTC -> expired
    const longActive = getLLMRequestRecordExpiredTime(writeBase, 48); // 2026-12-27 08:00 UTC -> active
    const legacyNullExpired = null;

    expect(shortExpired.getTime()).toBe(new Date('2026-12-25T09:00:00.000Z').getTime());
    expect(longActive.getTime()).toBe(new Date('2026-12-27T08:00:00.000Z').getTime());

    const rows: Array<{ _id: string; expired_time: Date | null }> = [
      { _id: '670000000000000000000001', expired_time: shortExpired },
      { _id: '670000000000000000000002', expired_time: longActive },
      { _id: '670000000000000000000003', expired_time: legacyNullExpired }
    ];

    const capturedCutoffs: Date[] = [];
    const { db } = createMockOceanBaseKysely((query) => {
      if (query.sql.includes('UTC_TIMESTAMP')) {
        return { rows: [{ now_utc: serverNow }] };
      }
      if (query.sql.startsWith('SELECT') && query.sql.includes('`llm_request_records`')) {
        const cutoff = query.parameters[0];
        if (cutoff instanceof Date) {
          capturedCutoffs.push(cutoff);
          return {
            rows: rows
              .filter(
                (r) => r.expired_time !== null && r.expired_time.getTime() <= cutoff.getTime()
              )
              .map((r) => ({ _ttl_id: r._id, _ttl_time: r.expired_time }))
          };
        }
        return { rows: [] };
      }
      if (query.sql.startsWith('delete from `llm_request_records`')) {
        const idParams = query.parameters.slice(0, -1).map(String);
        const cutoff = query.parameters[query.parameters.length - 1] as Date;
        let deleted = 0;
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const r = rows[i]!;
          if (
            idParams.includes(r._id) &&
            r.expired_time !== null &&
            r.expired_time.getTime() <= cutoff.getTime()
          ) {
            rows.splice(i, 1);
            deleted += 1;
          }
        }
        return { rows: [], numAffectedRows: BigInt(deleted) };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_main',
      logWriteUrl: 'mysql://root@127.0.0.1:2882/fastgpt_log',
      oceanBaseExecutorResolver: () => db
    });

    const llmPolicy = coreOceanBaseTtlRegistry.get('core.llm_request_records')!;
    const report = await runCoreOceanBaseTtlCleanup({
      policies: [llmPolicy],
      leaseCache: {
        withLease: async ({ fn }) =>
          fn({ signal: new AbortController().signal, assertValid: () => undefined })
      }
    });

    // Cutoff must equal serverNow (deadline mode), NOT serverNow - retentionHours.
    expect(capturedCutoffs).toEqual([serverNow]);
    expect(report?.totalDeletedRows).toBe(1);
    expect(rows.map((r) => r._id)).toEqual([
      '670000000000000000000002',
      '670000000000000000000003'
    ]);
  });

  it('registers cron schedule with default expression and stops cleanly', async () => {
    const handle = startCoreOceanBaseTtlCron();
    expect(setCronMock).toHaveBeenCalledOnce();
    expect(setCronMock).toHaveBeenCalledWith({
      time: DEFAULT_OCEANBASE_TTL_CRON,
      cb: expect.any(Function)
    });

    expect(await handle.trigger()).toBeUndefined();
    handle.stop();
    expect(destroyMock).toHaveBeenCalledOnce();
    expect(stopMock).not.toHaveBeenCalled();
  });

  it('isolates sync throw and async rejection from task.destroy() without blocking stop or shutdown', async () => {
    const syncWaitForIdle = vi.fn().mockResolvedValue(undefined);
    const syncScheduler = {
      trigger: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn(),
      waitForIdle: syncWaitForIdle,
      isRunning: () => false
    };
    destroyMock.mockImplementationOnce(() => {
      throw new Error('sync destroy boom');
    });
    const syncHandle = registerOceanBaseTtlCron({ scheduler: syncScheduler });
    expect(() => syncHandle.stop()).not.toThrow();
    expect(syncScheduler.stop).toHaveBeenCalledOnce();

    const asyncWaitForIdle = vi.fn().mockResolvedValue(undefined);
    const asyncScheduler = {
      trigger: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn(),
      waitForIdle: asyncWaitForIdle,
      isRunning: () => false
    };
    const processMock = createProcessMock();
    destroyMock.mockImplementationOnce(() => Promise.reject(new Error('async destroy boom')));
    const asyncHandle = registerOceanBaseTtlCron({ scheduler: asyncScheduler });
    try {
      registerDalRuntimeShutdown({
        processRef: processMock.processRef,
        signals: ['SIGTERM'],
        closeBullMQRuntime: async () => undefined,
        closeResources: []
      });
      processMock.emit('SIGTERM');
      await expect(processMock.exited).resolves.toBe(0);
      expect(asyncScheduler.stop).toHaveBeenCalledOnce();
      expect(asyncWaitForIdle).toHaveBeenCalledOnce();
    } finally {
      asyncHandle.stop();
    }
  });

  it('destroys stopped and shutdown TTL cron tasks so their task IDs are removed from node-cron getTasks()', async () => {
    const createdTasks: Array<ReturnType<typeof nodeCron.schedule>> = [];
    setCronMock.mockImplementation(({ time, cb }: { time: string; cb: () => void }) => {
      const task = nodeCron.schedule(time, cb);
      createdTasks.push(task);
      return task;
    });

    const handles: Array<ReturnType<typeof startCoreOceanBaseTtlCron>> = [];
    try {
      for (let i = 0; i < 3; i += 1) {
        const handle = startCoreOceanBaseTtlCron();
        handles.push(handle);
        const taskId = handle.task.id;
        expect(nodeCron.getTasks().has(taskId)).toBe(true);
        handle.stop();
        expect(nodeCron.getTasks().has(taskId)).toBe(false);
      }

      // Shutdown hook must also destroy the active task and remove its task ID from node-cron.
      const processMock = createProcessMock();

      const activeHandle = startCoreOceanBaseTtlCron();
      handles.push(activeHandle);
      const activeTaskId = activeHandle.task.id;
      expect(nodeCron.getTasks().has(activeTaskId)).toBe(true);

      registerDalRuntimeShutdown({
        processRef: processMock.processRef,
        signals: ['SIGTERM'],
        closeBullMQRuntime: async () => undefined,
        closeResources: []
      });
      processMock.emit('SIGTERM');
      await expect(processMock.exited).resolves.toBe(0);
      expect(nodeCron.getTasks().has(activeTaskId)).toBe(false);
    } finally {
      setCronMock.mockImplementation(() => ({ stop: stopMock, destroy: destroyMock }));
      for (const handle of handles) {
        handle.stop();
      }
      for (const task of createdTasks) {
        await Promise.resolve(task.destroy()).catch(() => undefined);
      }
    }
  });

  it('rejects triggers while draining and runs task.destroy + scheduler settlement before DB/Redis close on SIGTERM', async () => {
    const events: string[] = [];
    const processMock = createProcessMock();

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

    const leaseEntered = Promise.withResolvers<void>();
    const releaseLease = Promise.withResolvers<void>();
    let leaseCalls = 0;
    const leaseCache = {
      withLease: async <T>({
        fn
      }: {
        key: string;
        label?: string;
        ttlMs?: number;
        renewIntervalMs?: number;
        fn: (ctx: { signal: AbortSignal; assertValid: () => void }) => Promise<T>;
      }): Promise<T> => {
        leaseCalls += 1;
        leaseEntered.resolve();
        await releaseLease.promise;
        return fn({ signal: new AbortController().signal, assertValid: () => undefined });
      }
    };

    destroyMock.mockImplementation(() => {
      events.push('task_destroy');
    });
    const handle = startCoreOceanBaseTtlCron({
      policies: [
        {
          id: 'core.shutdown_tbl',
          table: 'shutdown_tbl',
          datasource: 'main',
          timeColumn: 'expired_time',
          retention: { mode: 'deadline' }
        }
      ],
      leaseCache
    });
    let handle2: ReturnType<typeof startCoreOceanBaseTtlCron> | undefined;

    try {
      registerDalRuntimeShutdown({
        processRef: processMock.processRef,
        signals: ['SIGTERM'],
        closeBullMQRuntime: async () => undefined,
        closeResources: [
          async () => {
            events.push('db_redis_close');
          }
        ]
      });

      const runPromise = handle.trigger();
      await leaseEntered.promise;

      processMock.emit('SIGTERM');

      // Draining rejects new triggers immediately.
      expect(await handle.trigger()).toBeUndefined();
      expect(leaseCalls).toBe(1);
      expect(events).toEqual(['task_destroy']);

      // Release in-flight lease so Stage A finishes before Stage B closes DB/Redis.
      releaseLease.resolve();
      await runPromise;
      await expect(processMock.exited).resolves.toBe(0);
      expect(events).toEqual(['task_destroy', 'db_redis_close']);

      // Manual handle.stop() unregisters hook cleanly so a later SIGTERM does not call task_destroy again.
      handle.stop();
      events.length = 0;
      const secondProcessMock = createProcessMock();
      handle2 = startCoreOceanBaseTtlCron();
      handle2.stop();
      events.length = 0;
      registerDalRuntimeShutdown({
        processRef: secondProcessMock.processRef,
        signals: ['SIGTERM'],
        closeBullMQRuntime: async () => undefined,
        closeResources: [
          async () => {
            events.push('db_redis_close_2');
          }
        ]
      });
      secondProcessMock.emit('SIGTERM');
      await expect(secondProcessMock.exited).resolves.toBe(0);
      expect(events).toEqual(['db_redis_close_2']);
    } finally {
      releaseLease.resolve();
      handle2?.stop();
      handle.stop();
    }
  });
});
