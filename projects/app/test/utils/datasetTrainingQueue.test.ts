import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  asRedisLogicalKey,
  closeRedisRuntime,
  getConfiguredRedisRuntime,
  RedisRuntime,
  toPhysicalRedisKey
} from '@fastgpt/dal/redis/runtime';
import { SystemCacheKeyEnum } from '@fastgpt/service/common/cache/type';
import { getCachedSystemModelHandle } from '@fastgpt/service/core/ai/model/catalog/cache';
import { restoreMockRedisRuntime } from '@test/mocks/common/redis';
import { publishModelTestHandle } from '@test/modelCache';
import setupModels from '@test/setupModels';
import { openTrainingQueue } from './datasetTrainingQueue';

const catalogVersionKey = toPhysicalRedisKey(
  asRedisLogicalKey(`VERSION_KEY:${SystemCacheKeyEnum.aiModelCatalog}`)
);

afterEach(async () => {
  vi.restoreAllMocks();
  await closeRedisRuntime();
  restoreMockRedisRuntime();
  await setupModels();
});

describe('openTrainingQueue', () => {
  it('restores the mock Redis runtime and rethrows when syncing catalog version fails', async () => {
    const mockCommandClient = getConfiguredRedisRuntime()!.getCommandConnection();
    vi.spyOn(mockCommandClient, 'set').mockRejectedValueOnce(new Error('READONLY target redis'));
    const originalGetCommandConnection = RedisRuntime.prototype.getCommandConnection;
    let intercepted = false;

    vi.spyOn(RedisRuntime.prototype, 'getCommandConnection').mockImplementation(function (
      this: RedisRuntime
    ) {
      if (!intercepted && this.endpoint.port === 16379) {
        intercepted = true;
        return mockCommandClient;
      }
      return originalGetCommandConnection.call(this);
    });

    await expect(openTrainingQueue('redis://127.0.0.1:16379')).rejects.toThrow(
      'READONLY target redis'
    );

    expect(intercepted).toBe(true);
    const activeRuntime = getConfiguredRedisRuntime();
    expect(activeRuntime).toBeDefined();
    expect(activeRuntime?.getState()).toBe('open');
    expect(activeRuntime?.endpoint).toMatchObject({
      host: 'localhost',
      port: 6379
    });
    expect(await activeRuntime?.getCommandConnection().get(catalogVersionKey)).toBe('test-catalog');
  });

  it('restores the mock Redis runtime and rethrows when target redisUrl is invalid', async () => {
    await expect(openTrainingQueue('http://127.0.0.1:16379')).rejects.toThrow(
      'REDIS_URL protocol must be redis or rediss'
    );

    const activeRuntime = getConfiguredRedisRuntime();
    expect(activeRuntime).toBeDefined();
    expect(activeRuntime?.getState()).toBe('open');
    expect(activeRuntime?.endpoint).toMatchObject({
      host: 'localhost',
      port: 6379
    });
    expect(await activeRuntime?.getCommandConnection().get(catalogVersionKey)).toBe('test-catalog');
  });
});

describe('setupModels Redis version sync', () => {
  it('writes the catalog version to configured Redis once and awaits persistence', async () => {
    const commandClient = getConfiguredRedisRuntime()!.getCommandConnection();
    const setSpy = vi.spyOn(commandClient, 'set');
    setSpy.mockClear();

    await setupModels();

    const catalogSetCalls = setSpy.mock.calls.filter(([key]) => key === catalogVersionKey);
    expect(catalogSetCalls).toHaveLength(1);
    expect(catalogSetCalls[0]?.[1]).toBe('test-catalog');
    expect(getCachedSystemModelHandle()?.version).toBe('test-catalog');
    expect(await commandClient.get(catalogVersionKey)).toBe('test-catalog');
  });

  it('propagates Redis write failures without publishing a mismatched in-memory catalog', async () => {
    publishModelTestHandle(undefined);
    const commandClient = getConfiguredRedisRuntime()!.getCommandConnection();
    vi.spyOn(commandClient, 'set').mockRejectedValueOnce(new Error('OOM command not allowed'));

    await expect(setupModels()).rejects.toThrow('OOM command not allowed');
    expect(getCachedSystemModelHandle()).toBeUndefined();
  });

  it('publishes the in-memory catalog without failing when no Redis runtime is configured', async () => {
    await closeRedisRuntime();
    publishModelTestHandle(undefined);

    await expect(setupModels()).resolves.toBeUndefined();

    expect(getConfiguredRedisRuntime()).toBeUndefined();
    expect(getCachedSystemModelHandle()?.version).toBe('test-catalog');
  });
});
