import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import nodeCron from 'node-cron';
import { coreOceanBaseTtlRegistry } from '@fastgpt/dal/db/oceanbase/ttl/registry';
import { validateOceanBaseTtlPolicies } from '@fastgpt/dal/db/oceanbase/ttl/types';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { configureDalRuntime, registerDalRuntimeShutdown } from '../../../common/db/dalRuntime';

const setCronMock = vi.hoisted(() => vi.fn());
const stopMock = vi.hoisted(() => vi.fn());
const destroyMock = vi.hoisted(() => vi.fn());

vi.mock('../../../common/system/cron', () => ({
  setCron: setCronMock.mockImplementation(() => ({ stop: stopMock, destroy: destroyMock }))
}));

import {
  DEFAULT_OCEANBASE_TTL_CRON,
  runCoreOceanBaseTtlCleanup,
  startCoreOceanBaseTtlCron
} from '../../../common/db/oceanbaseTtl';

describe('@fastgpt/service/common/db/oceanbaseTtl', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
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

  it('registers cron schedule with default expression and stops cleanly', async () => {
    const handle = startCoreOceanBaseTtlCron();
    expect(setCronMock).toHaveBeenCalledOnce();
    expect(setCronMock).toHaveBeenCalledWith({
      time: DEFAULT_OCEANBASE_TTL_CRON,
      cb: expect.any(Function)
    });

    expect(await handle.trigger()).toBeUndefined();
    handle.stop();
    expect(stopMock).toHaveBeenCalledOnce();
    expect(destroyMock).toHaveBeenCalledOnce();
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
      const exitDeferred = Promise.withResolvers<number | undefined>();
      const listeners = new Map<NodeJS.Signals, Set<(signal: NodeJS.Signals) => void>>();
      const processRef = {
        on: (signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void) => {
          const set = listeners.get(signal) ?? new Set();
          set.add(listener);
          listeners.set(signal, set);
        },
        removeListener: (signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void) => {
          listeners.get(signal)?.delete(listener);
        },
        listeners: (signal: NodeJS.Signals) => [...(listeners.get(signal) ?? [])],
        exit: (code?: number) => {
          exitDeferred.resolve(code);
        }
      };

      const activeHandle = startCoreOceanBaseTtlCron();
      handles.push(activeHandle);
      const activeTaskId = activeHandle.task.id;
      expect(nodeCron.getTasks().has(activeTaskId)).toBe(true);

      registerDalRuntimeShutdown({
        processRef,
        signals: ['SIGTERM'],
        closeBullMQRuntime: async () => undefined,
        closeResources: []
      });
      for (const listener of [...(listeners.get('SIGTERM') ?? [])]) {
        listener('SIGTERM');
      }
      await expect(exitDeferred.promise).resolves.toBe(0);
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

  it('rejects triggers while draining and runs task.stop + scheduler settlement before DB/Redis close on SIGTERM', async () => {
    const events: string[] = [];
    const exitDeferred = Promise.withResolvers<number | undefined>();
    const listeners = new Map<NodeJS.Signals, Set<(signal: NodeJS.Signals) => void>>();
    const processRef = {
      on: (signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void) => {
        const set = listeners.get(signal) ?? new Set();
        set.add(listener);
        listeners.set(signal, set);
      },
      removeListener: (signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void) => {
        listeners.get(signal)?.delete(listener);
      },
      listeners: (signal: NodeJS.Signals) => [...(listeners.get(signal) ?? [])],
      exit: (code?: number) => {
        exitDeferred.resolve(code);
      }
    };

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

    stopMock.mockImplementation(() => {
      events.push('task_stop');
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
        processRef,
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

      for (const listener of [...(listeners.get('SIGTERM') ?? [])]) {
        listener('SIGTERM');
      }

      // Draining rejects new triggers immediately.
      expect(await handle.trigger()).toBeUndefined();
      expect(leaseCalls).toBe(1);
      expect(events).toEqual(['task_stop']);

      // Release in-flight lease so Stage A finishes before Stage B closes DB/Redis.
      releaseLease.resolve();
      await runPromise;
      await expect(exitDeferred.promise).resolves.toBe(0);
      expect(events).toEqual(['task_stop', 'db_redis_close']);

      // Manual handle.stop() unregisters hook cleanly so a later SIGTERM does not call task_stop again.
      handle.stop();
      events.length = 0;
      const secondExit = Promise.withResolvers<number | undefined>();
      const secondListeners = new Map<NodeJS.Signals, Set<(signal: NodeJS.Signals) => void>>();
      const secondProcessRef = {
        on: (signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void) => {
          const set = secondListeners.get(signal) ?? new Set();
          set.add(listener);
          secondListeners.set(signal, set);
        },
        removeListener: (signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void) => {
          secondListeners.get(signal)?.delete(listener);
        },
        listeners: (signal: NodeJS.Signals) => [...(secondListeners.get(signal) ?? [])],
        exit: (code?: number) => {
          secondExit.resolve(code);
        }
      };
      handle2 = startCoreOceanBaseTtlCron();
      handle2.stop();
      events.length = 0;
      registerDalRuntimeShutdown({
        processRef: secondProcessRef,
        signals: ['SIGTERM'],
        closeBullMQRuntime: async () => undefined,
        closeResources: [
          async () => {
            events.push('db_redis_close_2');
          }
        ]
      });
      for (const listener of [...(secondListeners.get('SIGTERM') ?? [])]) {
        listener('SIGTERM');
      }
      await expect(secondExit.promise).resolves.toBe(0);
      expect(events).toEqual(['db_redis_close_2']);
    } finally {
      releaseLease.resolve();
      handle2?.stop();
      handle.stop();
    }
  });
});
