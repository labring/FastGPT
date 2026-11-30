import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StreamResumeCache } from '@fastgpt/dal/redis/lease/chat/streamResume';
import { asRedisLogicalKey } from '@fastgpt/dal/redis/adapter';
import type { RedisCacheLogger } from '@fastgpt/dal/redis/types';

const params = {
  teamId: 'team-1',
  sourceType: 'app',
  sourceId: 'app-1',
  chatId: 'chat-1'
};

const createRedis = () => {
  const strings = new Map<string, string>();
  const streams = new Map<string, string[]>();
  const ttls = new Map<string, number>();
  let seq = 0;

  const evalScript = vi.fn(
    async ({
      script,
      keys,
      args = []
    }: {
      script: string;
      keys: readonly string[];
      args?: readonly (string | number)[];
    }) => {
      if (script.includes('redis.call("DEL", KEYS[1], KEYS[2])')) {
        strings.delete(keys[0]);
        streams.delete(keys[1]);
        ttls.delete(keys[1]);
        strings.set(keys[2], String(args[0]));
        ttls.set(keys[2], Number(args[1]) / 1000);
        return 1;
      }

      if (script.includes('redis.call("XADD", KEYS[2]')) {
        const active = strings.get(keys[0]);
        if (!active || !active.includes(String(args[0]))) return 0;
        expect(typeof args[6]).toBe('string');
        expect(String(args[6]).length).toBeGreaterThan(0);
        const list = streams.get(keys[1]) ?? [];
        list.push(String(args[1]));
        streams.set(keys[1], list);
        if (String(args[2]) === '1') {
          ttls.set(keys[1], Number(args[4]));
          strings.set(keys[0], String(args[3]));
          ttls.set(keys[0], Number(args[5]) / 1000);
        }
        return `${Date.now()}-${++seq}`;
      }

      if (script.includes('redis.call("EXPIRE", KEYS[2], ARGV[3])')) {
        const active = strings.get(keys[0]);
        if (!active || !active.includes(String(args[0]))) return 0;
        ttls.set(keys[1], Number(args[2]));
        strings.set(keys[0], String(args[1]));
        ttls.set(keys[0], Number(args[3]) / 1000);
        return 1;
      }

      if (script.includes('redis.call("EXPIRE", KEYS[1], ARGV[2])')) {
        const active = strings.get(keys[0]);
        if (!active || !active.includes(String(args[0]))) return 0;
        ttls.set(keys[1], Number(args[1]));
        ttls.set(keys[0], Number(args[1]));
        return 1;
      }

      throw new Error(`Unexpected evalScript: ${script}`);
    }
  );

  return {
    strings,
    streams,
    ttls,
    appendStreamEntry: vi.fn().mockResolvedValue('1-0'),
    createBlockingStreamReader: vi.fn(),
    delete: vi.fn().mockResolvedValue(false),
    evalScript,
    expireStream: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    getMemoryInfo: vi.fn().mockResolvedValue({}),
    rangeStream: vi.fn().mockResolvedValue([]),
    set: vi.fn().mockResolvedValue(undefined)
  } as any;
};

const logger: RedisCacheLogger<'error'> = {
  error: vi.fn()
};

describe('StreamResumeCache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const createCache = () =>
    new StreamResumeCache({
      redis: createRedis(),
      logger,
      streamTtlSeconds: 300,
      postCompleteTtlSeconds: 30,
      ttlTouchIntervalMs: 1_000
    });

  it('keeps the historical logical key contract', () => {
    const cache = createCache();

    expect(cache.getKeys(params)).toEqual({
      keyOfStream: asRedisLogicalKey('stream:resume:data:team-1:app:app-1:chat-1'),
      keyOfUnavailable: asRedisLogicalKey('stream:resume:unavailable:team-1:app:app-1:chat-1'),
      keyOfActive: asRedisLogicalKey('stream:resume:active:team-1:app:app-1:chat-1')
    });
  });

  it('parses valid state and treats malformed state as a miss', async () => {
    const redis = createRedis();
    const cache = new StreamResumeCache({
      redis,
      logger,
      streamTtlSeconds: 300,
      postCompleteTtlSeconds: 30,
      ttlTouchIntervalMs: 1_000
    });

    redis.get.mockResolvedValueOnce('{"reason":"memoryPressure"}');
    await expect(cache.getUnavailable(params)).resolves.toEqual({
      reason: 'memoryPressure'
    });

    redis.get.mockResolvedValueOnce('{"updatedAt":0}');
    await expect(cache.getActive(params)).resolves.toBeUndefined();
    redis.get.mockResolvedValueOnce('{bad');
    await expect(cache.getUnavailable(params)).resolves.toBeUndefined();
    redis.get.mockResolvedValueOnce('{bad');
    await expect(cache.getActive(params)).resolves.toBeUndefined();

    await cache.setUnavailable(params, { reason: 'memoryPressure' });
    expect(redis.set).toHaveBeenCalledWith({
      key: asRedisLogicalKey('stream:resume:unavailable:team-1:app:app-1:chat-1'),
      value: JSON.stringify({ reason: 'memoryPressure' }),
      ttlMs: 300_000
    });
  });

  it('exposes typed Redis memory info without exposing a client', async () => {
    const redis = createRedis();
    redis.getMemoryInfo.mockResolvedValue({ usedMemory: 42, maxMemory: 100 });
    const cache = new StreamResumeCache({
      redis,
      logger,
      streamTtlSeconds: 300,
      postCompleteTtlSeconds: 30,
      ttlTouchIntervalMs: 1_000
    });

    await expect(cache.getMemoryInfo()).resolves.toEqual({ usedMemory: 42, maxMemory: 100 });
    expect(redis.getMemoryInfo).toHaveBeenCalledTimes(1);
  });

  it('clears old state before sequentially appending raw chunks and throttles touches', async () => {
    vi.useFakeTimers();
    try {
      const redis = createRedis();
      const cache = new StreamResumeCache({
        redis,
        logger,
        streamTtlSeconds: 300,
        postCompleteTtlSeconds: 30,
        ttlTouchIntervalMs: 1_000
      });
      const mirror = cache.createMirror(params);

      await mirror.enqueueRaw('first');
      await mirror.enqueueRaw('second');
      await mirror.flush();

      const streamKey = asRedisLogicalKey('stream:resume:data:team-1:app:app-1:chat-1');
      expect(redis.streams.get(streamKey)).toEqual(['first', 'second']);
      const appendCalls = redis.evalScript.mock.calls.filter(([call]: any) =>
        call.script.includes('redis.call("XADD", KEYS[2]')
      );
      expect(appendCalls).toHaveLength(2);
      expect(appendCalls[0][0].args[2]).toBe('1');
      expect(appendCalls[1][0].args[2]).toBe('0');

      vi.advanceTimersByTime(1_000);
      await mirror.enqueueRaw('third');
      await mirror.flush();
      expect(redis.streams.get(streamKey)).toEqual(['first', 'second', 'third']);
      const appendCallsAfterTick = redis.evalScript.mock.calls.filter(([call]: any) =>
        call.script.includes('redis.call("XADD", KEYS[2]')
      );
      expect(appendCallsAfterTick).toHaveLength(3);
      expect(appendCallsAfterTick[2][0].args[2]).toBe('1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shrinks stream and active state TTL after completion', async () => {
    const redis = createRedis();
    const cache = new StreamResumeCache({
      redis,
      logger,
      streamTtlSeconds: 300,
      postCompleteTtlSeconds: 30,
      ttlTouchIntervalMs: 1_000
    });
    const mirror = cache.createMirror(params);
    await mirror.enqueueRaw('chunk');
    await mirror.flush();

    await mirror.shrinkTTLAfterComplete();

    expect(redis.ttls.get(asRedisLogicalKey('stream:resume:data:team-1:app:app-1:chat-1'))).toBe(
      30
    );
    expect(redis.ttls.get(asRedisLogicalKey('stream:resume:active:team-1:app:app-1:chat-1'))).toBe(
      30
    );
  });

  it('prevents a delayed previous mirror from appending DONE or shrinking TTL into a replacement mirror', async () => {
    const redis = createRedis();
    const origEval = redis.evalScript.getMockImplementation();
    const delayedADone = Promise.withResolvers<void>();
    const aDoneStarted = Promise.withResolvers<void>();
    redis.evalScript.mockImplementation(async (input: any) => {
      if (
        input.script.includes('redis.call("XADD", KEYS[2]') &&
        input.args[1] === 'data: [DONE]\n\n'
      ) {
        aDoneStarted.resolve();
        await delayedADone.promise;
      }
      return origEval(input);
    });

    const cache = new StreamResumeCache({
      redis,
      logger,
      streamTtlSeconds: 300,
      postCompleteTtlSeconds: 30,
      ttlTouchIntervalMs: 1_000
    });
    const mirrorA = cache.createMirror(params);
    await mirrorA.ready;

    const pendingADone = mirrorA.enqueueRaw('data: [DONE]\n\n');
    await aDoneStarted.promise;

    const mirrorB = cache.createMirror(params);
    await mirrorB.ready;
    await mirrorB.enqueueRaw('data: B-first\n\n');
    await mirrorB.flush();

    delayedADone.resolve();
    await pendingADone;
    await mirrorA.shrinkTTLAfterComplete();

    const streamKey = asRedisLogicalKey('stream:resume:data:team-1:app:app-1:chat-1');
    const activeKey = asRedisLogicalKey('stream:resume:active:team-1:app:app-1:chat-1');
    expect(redis.streams.get(streamKey)).toEqual(['data: B-first\n\n']);
    expect(redis.ttls.get(streamKey)).toBe(300);
    expect(redis.ttls.get(activeKey)).toBe(300);
  });

  it('logs a failed mirror cleanup, marks ready false, and skips subsequent writes without rejecting', async () => {
    const redis = createRedis();
    const clearError = new Error('cleanup failed');
    redis.evalScript.mockRejectedValueOnce(clearError);
    const cache = new StreamResumeCache({
      redis,
      logger,
      streamTtlSeconds: 300,
      postCompleteTtlSeconds: 30,
      ttlTouchIntervalMs: 1_000
    });
    const mirror = cache.createMirror(params, { ownerToken: 'round-2-token' });

    expect(await mirror.ready).toBe(false);
    await mirror.enqueueRaw('after-cleanup');
    await mirror.flush();
    await mirror.shrinkTTLAfterComplete();

    expect(redis.evalScript).toHaveBeenCalledTimes(1);
    expect(redis.streams.size).toBe(0);
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to clear stream resume redis keys before mirror',
      expect.objectContaining({ params, error: clearError })
    );
  });

  it('logs failed mirror writes and allows later writes to continue', async () => {
    const redis = createRedis();
    const origEval = redis.evalScript.getMockImplementation();
    const writeError = new Error('mirror write failed');
    redis.evalScript.mockImplementationOnce(origEval).mockRejectedValueOnce(writeError);
    const cache = new StreamResumeCache({
      redis,
      logger,
      streamTtlSeconds: 300,
      postCompleteTtlSeconds: 30,
      ttlTouchIntervalMs: 1_000
    });
    const mirror = cache.createMirror(params);

    await mirror.enqueueRaw('failed');
    await mirror.enqueueRaw('recovered');
    await mirror.flush();

    expect(
      redis.streams.get(asRedisLogicalKey('stream:resume:data:team-1:app:app-1:chat-1'))
    ).toEqual(['recovered']);
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to mirror stream response to redis',
      expect.objectContaining({ params, error: writeError })
    );
  });

  it('logs TTL shrink failures without rejecting completion', async () => {
    const redis = createRedis();
    const origEval = redis.evalScript.getMockImplementation();
    const ttlError = new Error('ttl update failed');
    redis.evalScript.mockImplementationOnce(origEval).mockRejectedValueOnce(ttlError);
    const cache = new StreamResumeCache({
      redis,
      logger,
      streamTtlSeconds: 300,
      postCompleteTtlSeconds: 30,
      ttlTouchIntervalMs: 1_000
    });
    const mirror = cache.createMirror(params);
    await mirror.ready;

    await expect(mirror.shrinkTTLAfterComplete()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to shrink stream resume redis ttl',
      expect.objectContaining({ params, error: ttlError })
    );
  });

  it('delegates history range and blocking reader without exposing a Redis client', async () => {
    const redis = createRedis();
    const reader = {
      read: vi.fn().mockResolvedValue([{ id: '2-0', fields: { raw: 'data' } }]),
      close: vi.fn().mockResolvedValue(undefined)
    };
    redis.createBlockingStreamReader.mockReturnValue(reader);
    redis.rangeStream.mockResolvedValue([{ id: '1-0', fields: { raw: 'history' } }]);
    const cache = new StreamResumeCache({
      redis,
      logger,
      streamTtlSeconds: 300,
      postCompleteTtlSeconds: 30,
      ttlTouchIntervalMs: 1_000
    });

    await expect(cache.range({ params, start: '-', end: '+', count: 50 })).resolves.toEqual([
      { id: '1-0', fields: { raw: 'history' } }
    ]);
    await expect(
      cache.withBlockingReader({
        params,
        blockMs: 30_000,
        count: 1,
        callback: (blockingReader) => blockingReader.read('$')
      })
    ).resolves.toEqual([{ id: '2-0', fields: { raw: 'data' } }]);

    await expect(
      cache.withBlockingReader({
        params,
        blockMs: 30_000,
        callback: () => {
          throw new Error('reader failed');
        }
      })
    ).rejects.toThrow('reader failed');

    expect(redis.rangeStream).toHaveBeenCalledWith({
      key: asRedisLogicalKey('stream:resume:data:team-1:app:app-1:chat-1'),
      start: '-',
      end: '+',
      count: 50
    });
    expect(redis.createBlockingStreamReader).toHaveBeenCalledWith({
      key: asRedisLogicalKey('stream:resume:data:team-1:app:app-1:chat-1'),
      blockMs: 30_000,
      count: 1
    });
    expect(reader.close).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['streamTtlSeconds', 0],
    ['postCompleteTtlSeconds', -1],
    ['ttlTouchIntervalMs', 1.5]
  ])('rejects invalid %s configuration', (field, value) => {
    expect(
      () =>
        new StreamResumeCache({
          logger,
          streamTtlSeconds: field === 'streamTtlSeconds' ? value : 300,
          postCompleteTtlSeconds: field === 'postCompleteTtlSeconds' ? value : 30,
          ttlTouchIntervalMs: field === 'ttlTouchIntervalMs' ? value : 1_000
        })
    ).toThrow(`streamResume.${field} must be a positive safe integer`);
  });
});
