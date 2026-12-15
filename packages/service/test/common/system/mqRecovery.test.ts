import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LeaseCache,
  RedisLeaseUnavailableError,
  successMarkerCache
} from '@fastgpt/dal/redis/caches';
import { recoverJobs, startMqRecovery } from '@fastgpt/service/common/system/mqRecovery';

const delayMs = 10 * 60 * 1000;
const recover = vi.fn<() => Promise<number>>();

describe('MQ recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    recover.mockReset().mockResolvedValue(0);
    vi.spyOn(LeaseCache.prototype, 'withLease').mockImplementation(({ fn }) =>
      fn({ assertValid: vi.fn(), signal: new AbortController().signal })
    );
    vi.spyOn(successMarkerCache, 'has').mockResolvedValue(false);
    vi.spyOn(successMarkerCache, 'mark').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('isolates an individual publish failure and closes the scan immediately after lease loss', async () => {
    const closed = vi.fn();
    async function* scan() {
      try {
        yield 'failed';
        yield 'ready';
        yield 'lost';
      } finally {
        closed();
      }
    }
    let valid = true;
    const enqueue = vi.fn(async (id: string) => {
      if (id === 'failed') throw new Error('unavailable');
      valid = false;
    });
    await expect(
      recoverJobs({
        rows: scan(),
        enqueue,
        assertValid: () => {
          if (!valid) throw new Error('lease lost');
        }
      })
    ).rejects.toThrow('lease lost');
    expect(enqueue.mock.calls).toEqual([['failed'], ['ready']]);
    expect(closed).toHaveBeenCalledOnce();
  });

  it('waits ten minutes from completion even when a round takes longer', async () => {
    recover.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(1), delayMs * 2))
    );
    startMqRecovery({ scope: 'admin', tasks: { recover } });
    await vi.advanceTimersByTimeAsync(delayMs * 2 - 1);
    expect(recover).toHaveBeenCalledOnce();
    expect(successMarkerCache.mark).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(delayMs);
    expect(successMarkerCache.mark).toHaveBeenCalledWith({
      params: { scope: 'mq-recovery', segments: ['admin'] },
      ttlMs: delayMs
    });
    expect(recover).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(recover).toHaveBeenCalledTimes(2);
  });

  it('skips a held lease or shared cooldown and resumes after a task failure', async () => {
    vi.mocked(LeaseCache.prototype.withLease).mockRejectedValueOnce(
      new RedisLeaseUnavailableError({ key: 'mq-recovery:admin', label: 'admin-mq-recovery' })
    );
    vi.mocked(successMarkerCache.has).mockResolvedValueOnce(true);
    recover.mockRejectedValueOnce(new Error('unavailable'));
    const nextTask = vi.fn(async () => {});
    startMqRecovery({ scope: 'admin', tasks: { recover, nextTask } });
    await vi.advanceTimersByTimeAsync(delayMs);
    expect(recover).not.toHaveBeenCalled();
    expect(successMarkerCache.mark).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(delayMs * 2);
    expect(recover).toHaveBeenCalledTimes(2);
    expect(nextTask).toHaveBeenCalledTimes(2);
  });

  it('keeps the app lease and cooldown independent of admin', async () => {
    const admin = vi.fn(async () => {});
    vi.mocked(successMarkerCache.has).mockImplementation(
      async ({ segments }) => segments[0] === 'admin'
    );
    startMqRecovery({ scope: 'admin', tasks: { admin } });
    startMqRecovery({ scope: 'app', tasks: { recover } });
    await vi.advanceTimersByTimeAsync(0);
    expect(
      vi.mocked(LeaseCache.prototype.withLease).mock.calls.map(([options]) => options.key)
    ).toEqual(['mq-recovery:admin', 'mq-recovery:app']);
    expect(admin).not.toHaveBeenCalled();
    expect(recover).toHaveBeenCalledOnce();
    expect(successMarkerCache.mark).toHaveBeenCalledExactlyOnceWith({
      params: { scope: 'mq-recovery', segments: ['app'] },
      ttlMs: delayMs
    });
  });
});
