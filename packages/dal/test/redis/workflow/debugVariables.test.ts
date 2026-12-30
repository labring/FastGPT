import { beforeEach, describe, expect, it } from 'vitest';
import {
  WorkflowDebugVariablesCache,
  WORKFLOW_DEBUG_VARIABLES_TTL_SECONDS,
  type WorkflowDebugVariablesRedisClient
} from '@fastgpt/dal/redis/workflow/debugVariables';
import { RedisInvalidResponseError } from '@fastgpt/dal/redis/runtime/errors';

const createInMemoryRedis = () => {
  const store = new Map<string, string>();
  const ttls = new Map<string, number | undefined>();
  const client: WorkflowDebugVariablesRedisClient = {
    get: async (key) => store.get(String(key)) ?? null,
    set: async ({ key, value, ttlMs }) => {
      store.set(String(key), value);
      ttls.set(String(key), ttlMs);
    },
    delete: async (key) => store.delete(String(key))
  };
  return { store, ttls, client };
};

describe('WorkflowDebugVariablesCache', () => {
  let memory: ReturnType<typeof createInMemoryRedis>;
  let cache: WorkflowDebugVariablesCache;

  beforeEach(() => {
    memory = createInMemoryRedis();
    cache = new WorkflowDebugVariablesCache({ redis: memory.client });
  });

  it('round-trips encrypted variables, deletes cleanly, and returns null on miss', async () => {
    const scope = { tmbId: 'tmb-1', appId: 'app-1', sessionId: 'usage-1' };
    expect(await cache.get(scope)).toBeNull();

    await cache.save({
      ...scope,
      variables: { apiKey: { secret: 'iv:enc:tag' } }
    });
    expect(await cache.get(scope)).toEqual({ apiKey: { secret: 'iv:enc:tag' } });
    expect([...memory.ttls.values()][0]).toBe(WORKFLOW_DEBUG_VARIABLES_TTL_SECONDS * 1000);

    expect(await cache.delete(scope)).toBe(true);
    expect(await cache.get(scope)).toBeNull();
  });

  it('isolates cached variables across tmbId, appId, and sessionId', async () => {
    const base = { tmbId: 'tmb-1', appId: 'app-1', sessionId: 'usage-1' };
    await cache.save({ ...base, variables: { pwd: { secret: 'secret-1' } } });

    expect(await cache.get({ ...base, tmbId: 'tmb-2' })).toBeNull();
    expect(await cache.get({ ...base, appId: 'app-2' })).toBeNull();
    expect(await cache.get({ ...base, sessionId: 'usage-2' })).toBeNull();
    expect(await cache.get(base)).toEqual({ pwd: { secret: 'secret-1' } });
  });

  it('fails closed with RedisInvalidResponseError on corrupt JSON or invalid schema', async () => {
    const scope = { tmbId: 'tmb-1', appId: 'app-1', sessionId: 'usage-bad' };
    await cache.save({ ...scope, variables: { pwd: { secret: 'ok' } } });
    const [key] = [...memory.store.keys()];

    memory.store.set(key, '{not-json');
    await expect(cache.get(scope)).rejects.toBeInstanceOf(RedisInvalidResponseError);

    memory.store.set(key, JSON.stringify({ pwd: { value: 'plain-not-allowed' } }));
    await expect(cache.get(scope)).rejects.toBeInstanceOf(RedisInvalidResponseError);

    memory.store.set(key, JSON.stringify({ pwd: { secret: '' } }));
    await expect(cache.get(scope)).rejects.toBeInstanceOf(RedisInvalidResponseError);
  });
});
