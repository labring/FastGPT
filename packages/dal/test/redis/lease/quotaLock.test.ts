import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LeaseCache, type RedisLeaseContext } from '@fastgpt/dal/redis/caches/lease';
import {
  getQuotaLockKey,
  QUOTA_LOCK_RETRY_INTERVAL_MS,
  QUOTA_LOCK_TTL_MS,
  QUOTA_LOCK_WAIT_TIMEOUT_MS,
  QuotaLock
} from '@fastgpt/dal/redis/lease/quotaLock';

describe('getQuotaLockKey', () => {
  it('builds isolated logical keys for team and instance scopes', () => {
    expect(getQuotaLockKey({ scope: 'team', teamId: 'team-1', resource: 'app' })).toBe(
      'quota:team:team-1:app'
    );
    expect(getQuotaLockKey({ scope: 'instance', resource: 'dataset' })).toBe(
      'quota:instance:dataset'
    );
    expect(getQuotaLockKey({ scope: 'team', teamId: 'team:*', resource: 'appFolder' })).toBe(
      'quota:team:team%3A%2A:appFolder'
    );
  });
});

describe('QuotaLock.withLock', () => {
  const leaseCache = new LeaseCache();
  const withConcurrencySpy = vi.spyOn(leaseCache, 'withConcurrency');
  const lock = new QuotaLock({ leaseCache });

  beforeEach(() => {
    withConcurrencySpy.mockReset();
  });

  it('delegates to LeaseCache.withConcurrency with concurrency=1 and default timings', async () => {
    const context: RedisLeaseContext = {
      signal: new AbortController().signal,
      assertValid: vi.fn()
    };
    withConcurrencySpy.mockImplementationOnce(async ({ fn }) => fn(context));

    const result = await lock.withLock(
      { scope: 'team', teamId: 'team-1', resource: 'app' },
      (ctx) => {
        ctx.assertValid();
        return Promise.resolve('created');
      }
    );

    expect(result).toBe('created');
    expect(context.assertValid).toHaveBeenCalledTimes(1);
    expect(withConcurrencySpy).toHaveBeenCalledWith({
      key: 'quota:team:team-1:app',
      label: 'quota:team:app',
      concurrency: 1,
      ttlMs: QUOTA_LOCK_TTL_MS,
      waitTimeoutMs: QUOTA_LOCK_WAIT_TIMEOUT_MS,
      retryIntervalMs: QUOTA_LOCK_RETRY_INTERVAL_MS,
      fn: expect.any(Function)
    });
  });

  it('uses instance scope key when acquiring an instance-wide quota lock', async () => {
    withConcurrencySpy.mockImplementationOnce(async ({ fn }) =>
      fn({ signal: new AbortController().signal, assertValid: () => undefined })
    );

    await lock.withLock({ scope: 'instance', resource: 'dataset' }, () => Promise.resolve());

    expect(withConcurrencySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'quota:instance:dataset',
        label: 'quota:instance:dataset',
        concurrency: 1
      })
    );
  });
});
