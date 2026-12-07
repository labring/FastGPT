import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxArchiveRunCache } from '@fastgpt/dal/redis/caches/sandboxArchiveRun';

const redis = { get: vi.fn(), set: vi.fn() };
const logger = { warn: vi.fn() };

beforeEach(() => {
  redis.get.mockReset().mockResolvedValue(null);
  redis.set.mockReset().mockResolvedValue(undefined);
  logger.warn.mockReset();
});

describe('SandboxArchiveRunCache', () => {
  it('saves with namespaced key + TTL, reads valid runs, and treats missing/corrupt/invalid payloads as null', async () => {
    const store = new Map<string, string>();
    redis.set.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      store.set(key, value);
    });
    redis.get.mockImplementation(async (key: string) => store.get(key) ?? null);

    const cache = new SandboxArchiveRunCache({ redis: redis as any, logger });
    const run = {
      runId: 'run-cache-1',
      matchedCount: 3,
      succeeded: 2,
      skipped: 0,
      failed: 1,
      reason: 'pack failed',
      finished: true
    };

    await cache.save({ run, ttlMs: 60_000 });
    expect(redis.set).toHaveBeenCalledWith({
      key: 'agent-sandbox:archive-run:run-cache-1',
      value: JSON.stringify(run),
      ttlMs: 60_000
    });

    await expect(cache.get('run-cache-1')).resolves.toEqual(run);
    await expect(cache.get('unknown-run')).resolves.toBeNull();
    expect(logger.warn).not.toHaveBeenCalled();

    store.set('agent-sandbox:archive-run:run-cache-1', '{not-json');
    await expect(cache.get('run-cache-1')).resolves.toBeNull();
    store.set(
      'agent-sandbox:archive-run:run-cache-1',
      JSON.stringify({ runId: 'run-cache-1', matchedCount: -5 })
    );
    await expect(cache.get('run-cache-1')).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
