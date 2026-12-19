import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { coreOceanBaseTtlRegistry } from '@fastgpt/dal/db/oceanbase/ttl/registry';
import { validateOceanBaseTtlPolicies } from '@fastgpt/dal/db/oceanbase/ttl/types';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { configureDalRuntime } from '../../../common/db/dalRuntime';

const setCronMock = vi.hoisted(() => vi.fn());
const stopMock = vi.hoisted(() => vi.fn());

vi.mock('../../../common/system/cron', () => ({
  setCron: setCronMock.mockImplementation(() => ({ stop: stopMock }))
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
  });
});
