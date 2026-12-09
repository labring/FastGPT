import Redis from 'ioredis';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RedisCacheAdapter, RedisInvalidResponseError } from '@fastgpt/dal/redis/adapter';
import { SessionTokenCache } from '@fastgpt/dal/redis/session/account/sessionToken';
import type { SessionTokenData } from '@fastgpt/dal/redis/session/account/schema';

const redisUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithRedis = redisUrl ? describe : describe.skip;

describeWithRedis('dual-token Session real Redis integration', () => {
  const userId = `session-test-${randomUUID()}`;
  const ids: string[] = [];
  let client: Redis;
  let cache: SessionTokenCache;

  const nextSessionId = () => {
    const id = `${userId}:${randomBytes(24).toString('base64url')}`;
    ids.push(id);
    return id;
  };

  const makeSessionData = (
    now: number,
    overrides: Partial<SessionTokenData> = {}
  ): SessionTokenData => ({
    userId,
    teamId: 'team-1',
    tmbId: 'tmb-1',
    isRoot: false,
    createdAt: now,
    accessHash: 'a'.repeat(64),
    accessExpiresAt: now + 900_000,
    refreshHash: 'b'.repeat(64),
    refreshExpiresAt: now + 86_400_000,
    absoluteExpiresAt: now + 2_592_000_000,
    generation: 1,
    contextVersion: 1,
    ...overrides
  });

  beforeAll(async () => {
    client = new Redis(redisUrl!, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false
    });
    await client.connect();
    cache = new SessionTokenCache({
      redis: new RedisCacheAdapter({ getCommandClient: () => client })
    });
  });

  afterAll(async () => {
    if (!client) return;
    // 只删除本轮明确创建的会话和其幂等结果，不清空远端测试 DB。
    for (const id of ids) await cache.delete(id);
    await client.quit();
  });

  it('creates one stable device session and refuses an overwrite of the same ID', async () => {
    const sessionId = nextSessionId();
    const now = Date.now();
    const data = makeSessionData(now, { refreshExpiresAt: now + 604_800_000 });

    await expect(cache.create({ sessionId, data })).resolves.toBe(true);
    await expect(
      cache.create({ sessionId, data: { ...data, teamId: 'wrong-team' } })
    ).resolves.toBe(false);
    await expect(cache.get(sessionId)).resolves.toEqual(data);
    await expect(cache.listByUser(userId)).resolves.toEqual([{ sessionId, data }]);
    expect(await client.pttl(`fastgpt:session-token:{${sessionId}}`)).toBeGreaterThan(600_000_000);
  });

  it('gives concurrent instances one successor and replays the identical result after response loss', async () => {
    const sessionId = nextSessionId();
    const now = Date.now();
    const data = makeSessionData(now, {
      createdAt: now - 800_000,
      accessExpiresAt: now + 30_000
    });
    await cache.create({ sessionId, data });
    const otherCache = new SessionTokenCache({
      redis: new RedisCacheAdapter({ getCommandClient: () => client })
    });
    const results = await Promise.all(
      Array.from({ length: 32 }, (_, i) =>
        (i % 2 ? cache : otherCache).rotate({
          sessionId,
          refreshHash: data.refreshHash,
          now,
          preRefreshMs: 60_000,
          replayTtlMs: 60_000,
          next: {
            ...data,
            generation: 2,
            accessHash: i.toString(16).padStart(64, '0'),
            refreshHash: (i + 32).toString(16).padStart(64, '0'),
            accessExpiresAt: now + 900_000,
            refreshExpiresAt: now + 604_800_000
          },
          envelope: `encrypted-result-${i}`
        })
      )
    );
    expect(results.filter((r) => r.status === 'rotated')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'replayed')).toHaveLength(31);
    expect(new Set(results.map((r) => r.envelope)).size).toBe(1);
    expect(new Set(results.map((r) => r.data?.generation))).toEqual(new Set([2]));
    const current = (await cache.get(sessionId))!;
    expect(current.createdAt).toBe(data.createdAt);
    expect(current.previousAccessHash).toBe(data.accessHash);
    expect(current.previousAccessExpiresAt).toBe(data.accessExpiresAt);
    await expect(
      cache.listByUser(userId).then((r) => r.filter((s) => s.sessionId === sessionId))
    ).resolves.toHaveLength(1);
    const retry = await cache.rotate({
      sessionId,
      refreshHash: data.refreshHash,
      now: now + 1,
      preRefreshMs: 60_000,
      replayTtlMs: 60_000,
      next: { ...current, generation: 3 },
      envelope: 'must-not-win'
    });
    expect(retry.status).toBe('replayed');
    expect(retry.envelope).toBe(results[0].envelope);
  });

  it('does not renew a fresh AT, ignores forged RTs, and revokes only confirmed old-RT replay', async () => {
    const sessionId = nextSessionId();
    const now = Date.now();
    const data = makeSessionData(now);
    await cache.create({ sessionId, data });
    const options = {
      sessionId,
      now,
      preRefreshMs: 60_000,
      replayTtlMs: 60_000,
      next: { ...data, generation: 2, accessHash: 'c'.repeat(64), refreshHash: 'd'.repeat(64) },
      envelope: 'encrypted-pair'
    };
    await expect(cache.rotate({ ...options, refreshHash: 'e'.repeat(64) })).resolves.toMatchObject({
      status: 'invalid'
    });
    await expect(cache.get(sessionId)).resolves.toEqual(data);
    await expect(
      cache.rotate({ ...options, refreshHash: data.refreshHash, accessHash: data.accessHash })
    ).resolves.toMatchObject({ status: 'fresh', data });
    await expect(cache.get(sessionId)).resolves.toEqual(data);
    await expect(
      cache.rotate({ ...options, refreshHash: data.refreshHash })
    ).resolves.toMatchObject({ status: 'rotated' });
    const replayKey = `fastgpt:session-token-replay:{${sessionId}}`;
    expect(await client.pttl(replayKey)).toBeGreaterThan(0);
    expect(await client.pttl(replayKey)).toBeLessThanOrEqual(60_000);
    // 精确结束本轮幂等窗口，避免通过固定等待掩盖时序问题。
    await client.del(replayKey);
    await expect(
      cache.rotate({ ...options, refreshHash: data.refreshHash })
    ).resolves.toMatchObject({ status: 'reuse' });
    await expect(cache.get(sessionId)).resolves.toBeUndefined();
    await expect(
      cache.rotate({ ...options, refreshHash: options.next.refreshHash })
    ).resolves.toMatchObject({ status: 'revoked' });
  });

  it('never recreates a revoked session and rejects the exact expiry boundary', async () => {
    for (const reason of ['revoked', 'expired'] as const) {
      const sessionId = nextSessionId();
      const now = Date.now();
      const data = makeSessionData(now, { absoluteExpiresAt: now + 86_400_000 });
      await cache.create({ sessionId, data });
      if (reason === 'revoked') await cache.delete(sessionId);
      const result = await cache.rotate({
        sessionId,
        refreshHash: data.refreshHash,
        now: reason === 'expired' ? data.refreshExpiresAt : now,
        preRefreshMs: 60_000,
        replayTtlMs: 60_000,
        next: { ...data, generation: 2 },
        envelope: 'not-written'
      });
      expect(result.status).toBe(reason);
      await expect(cache.get(sessionId)).resolves.toBeUndefined();
    }
  });

  it('lists all scanned session IDs and isolates corrupt records while keeping get() fail-closed', async () => {
    const isolatedUser = `corrupt-test-${randomUUID()}`;
    const validA = `${isolatedUser}:${randomBytes(12).toString('base64url')}`;
    const validB = `${isolatedUser}:${randomBytes(12).toString('base64url')}`;
    const corruptHash = `${isolatedUser}:${randomBytes(12).toString('base64url')}`;
    const wrongType = `${isolatedUser}:${randomBytes(12).toString('base64url')}`;
    ids.push(validA, validB, corruptHash, wrongType);

    const now = Date.now();
    await cache.create({ sessionId: validA, data: makeSessionData(now, { userId: isolatedUser }) });
    await cache.create({
      sessionId: validB,
      data: makeSessionData(now + 1000, { userId: isolatedUser })
    });
    await client.hset(`fastgpt:session-token:{${corruptHash}}`, 'data', '{corrupt-json');
    await client.pexpire(`fastgpt:session-token:{${corruptHash}}`, 60_000);
    await client.set(`fastgpt:session-token:{${wrongType}}`, 'wrong-type', 'PX', 60_000);

    // 单条认证读取对坏 JSON 与错类型键均严格 fail-closed。
    await expect(cache.get(corruptHash)).rejects.toBeInstanceOf(RedisInvalidResponseError);
    await expect(cache.get(wrongType)).rejects.toBeInstanceOf(RedisInvalidResponseError);
    // 仅扫 ID 不反序列化，覆盖全部正常与损坏记录以保障全设备撤销。
    const scannedIds = await cache.listSessionIdsByUser(isolatedUser);
    expect(new Set(scannedIds)).toEqual(new Set([validA, validB, corruptHash, wrongType]));
    // 枚举详情时隔离单条脏记录，不阻断其余正常设备读取。
    const listed = await cache.listByUser(isolatedUser);
    expect(new Set(listed.map((item) => item.sessionId))).toEqual(new Set([validA, validB]));

    await Promise.all(scannedIds.map((id) => cache.delete(id)));
    await expect(cache.listSessionIdsByUser(isolatedUser)).resolves.toEqual([]);
  });
});
