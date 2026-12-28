import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  LeaseCache,
  RedisLeaseUnavailableError,
  type RedisLeaseContext
} from '@fastgpt/dal/redis/caches';
import { withTeamLock, withUserLock } from '@fastgpt/service/support/user/lock';

const createLeaseContext = (): RedisLeaseContext => ({
  signal: new AbortController().signal,
  assertValid: () => undefined
});

describe('user and team locks', () => {
  let withLease: MockInstance<LeaseCache['withLease']>;

  beforeEach(() => {
    vi.restoreAllMocks();
    withLease = vi.spyOn(LeaseCache.prototype, 'withLease');
    withLease.mockImplementation(async ({ fn }) => fn(createLeaseContext()));
  });

  it('holds a team-scoped lease around the callback, forwards RedisLeaseContext, and returns its result', async () => {
    const context = createLeaseContext();
    withLease.mockImplementationOnce(async ({ fn }) => fn(context));
    const callback = vi.fn().mockResolvedValue('done');

    await expect(withTeamLock('team-1', callback)).resolves.toBe('done');

    expect(withLease).toHaveBeenCalledWith({
      key: 'team:team-1',
      label: 'team-operation',
      ttlMs: 600000,
      fn: expect.any(Function)
    });
    expect(callback).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledWith(context);
  });

  it('waits by default when bare userId contends with a concurrent holder such as session refresh', async () => {
    const contention = new RedisLeaseUnavailableError({
      key: 'user:user-1',
      label: 'user-operation'
    });
    withLease.mockRejectedValueOnce(contention);

    const callback = vi.fn().mockResolvedValue('switched');
    await expect(withUserLock('user-1', callback)).resolves.toBe('switched');
    expect(withLease).toHaveBeenCalledTimes(2);
    expect(callback).toHaveBeenCalledOnce();
  });

  it('fails fast when waitTimeoutMs is 0 and never retries callback or non-lease errors', async () => {
    const contention = new RedisLeaseUnavailableError({
      key: 'user:user-1',
      label: 'user-operation'
    });
    withLease.mockRejectedValueOnce(contention);
    await expect(withUserLock({ userId: 'user-1', waitTimeoutMs: 0 }, vi.fn())).rejects.toBe(
      contention
    );
    expect(withLease).toHaveBeenCalledTimes(1);

    withLease.mockClear();
    await expect(
      withUserLock('user-1', async () => {
        throw contention;
      })
    ).rejects.toBe(contention);
    expect(withLease).toHaveBeenCalledTimes(1);

    withLease.mockClear();
    const infraError = new Error('redis down');
    withLease.mockRejectedValueOnce(infraError);
    await expect(withUserLock('user-1', vi.fn())).rejects.toBe(infraError);
    expect(withLease).toHaveBeenCalledTimes(1);
  });

  it('normalizes uppercase 24-hex entity IDs while preserving non-hex case-sensitive keys', async () => {
    const rawHexId = '65f0000000000000000000ab';
    await withUserLock(rawHexId.toUpperCase(), async () => 'ok');
    expect(withLease).toHaveBeenCalledWith(
      expect.objectContaining({
        key: `user:${rawHexId}`
      })
    );

    withLease.mockClear();
    await withTeamLock(rawHexId.toUpperCase(), async () => 'ok');
    expect(withLease).toHaveBeenCalledWith(
      expect.objectContaining({
        key: `team:${rawHexId}`
      })
    );

    withLease.mockClear();
    await withUserLock('ext:github:CaseSensitive', async () => 'ok');
    expect(withLease).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'user:ext:github:CaseSensitive'
      })
    );
  });
});
