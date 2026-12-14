import { beforeEach, describe, expect, it, vi } from 'vitest';

type LockDoc = {
  _id: string;
  ownerToken: string;
  expiredTime: unknown;
};

const lockModelMocks = vi.hoisted(() => ({
  findOneAndUpdate: vi.fn(),
  deleteOne: vi.fn()
}));

const loggerMocks = vi.hoisted(() => ({
  warning: vi.fn(),
  error: vi.fn()
}));

vi.mock('../../../src/service/mongo/models/versionLock', () => ({
  MongoMarketplaceVersionLock: lockModelMocks
}));

vi.mock('../../../src/service/logger', () => ({
  LogCategories: {
    MODULE: {
      API: 'api'
    }
  },
  getLogger: () => loggerMocks
}));

const extractPipelineSet = (pipeline: unknown): Record<string, unknown> => {
  if (!Array.isArray(pipeline) || pipeline.length === 0) return {};
  const firstStage = pipeline[0];
  if (typeof firstStage === 'object' && firstStage !== null && '$set' in firstStage) {
    const setObj: unknown = Reflect.get(firstStage, '$set');
    if (typeof setObj === 'object' && setObj !== null) {
      return setObj as Record<string, unknown>;
    }
  }
  return {};
};

const evalPipelineValue = (value: unknown, nowMs: number): unknown => {
  if (typeof value === 'object' && value !== null) {
    if ('$literal' in value) {
      return Reflect.get(value, '$literal');
    }
    if ('$add' in value) {
      const operands: unknown = Reflect.get(value, '$add');
      if (Array.isArray(operands) && operands[0] === '$$NOW' && typeof operands[1] === 'number') {
        return new Date(nowMs + operands[1]);
      }
    }
  }
  return value;
};

/** 模拟 MongoDB 唯一索引与 $$NOW 语义的内存版本锁集合。 */
const setupInMemoryLockStore = (getNowMs: () => number = () => Date.now()) => {
  const docs = new Map<string, LockDoc>();

  lockModelMocks.findOneAndUpdate.mockImplementation(
    (filter: Record<string, unknown>, pipeline: unknown, options?: { upsert?: boolean }) => ({
      lean: async () => {
        const nowMs = getNowMs();
        const lockKey = typeof filter._id === 'string' ? filter._id : '';
        const existing = docs.get(lockKey);
        const setStage = extractPipelineSet(pipeline);

        // 1) 续租路径：匹配 _id + ownerToken + 未过期
        if (typeof filter.ownerToken === 'string') {
          if (!existing || existing.ownerToken !== filter.ownerToken) return null;
          if (!(existing.expiredTime instanceof Date) || existing.expiredTime.getTime() <= nowMs) {
            return null;
          }
          const next: LockDoc = {
            ...existing,
            expiredTime: evalPipelineValue(setStage.expiredTime, nowMs)
          };
          docs.set(lockKey, next);
          return { ...next };
        }

        // 2) 抢占过期或损坏锁（无 upsert）
        if ('$expr' in filter && !options?.upsert) {
          if (!existing) return null;
          const isMalformed = !(existing.expiredTime instanceof Date);
          const isExpired =
            existing.expiredTime instanceof Date && existing.expiredTime.getTime() <= nowMs;
          if (!isMalformed && !isExpired) return null;

          const next: LockDoc = {
            _id: lockKey,
            ownerToken: String(evalPipelineValue(setStage.ownerToken, nowMs)),
            expiredTime: evalPipelineValue(setStage.expiredTime, nowMs)
          };
          docs.set(lockKey, next);
          return { ...next };
        }

        // 3) 条件 upsert 插入新锁，存在活跃锁时依托内建 _id_ 唯一索引抛出 E11000
        if (options?.upsert) {
          if (existing && existing.expiredTime !== undefined) {
            const dupErr = Object.assign(new Error('E11000 duplicate key error'), {
              code: 11000,
              codeName: 'DuplicateKey'
            });
            throw dupErr;
          }
          const next: LockDoc = {
            _id: lockKey,
            ownerToken: String(evalPipelineValue(setStage.ownerToken, nowMs)),
            expiredTime: evalPipelineValue(setStage.expiredTime, nowMs)
          };
          docs.set(lockKey, next);
          return { ...next };
        }

        return null;
      }
    })
  );

  lockModelMocks.deleteOne.mockImplementation(
    async (filter: { _id: string; ownerToken: string }) => {
      const existing = docs.get(filter._id);
      if (existing && existing.ownerToken === filter.ownerToken) {
        docs.delete(filter._id);
        return { deletedCount: 1 };
      }
      return { deletedCount: 0 };
    }
  );

  return { docs };
};

describe('withMarketplaceVersionLock', () => {
  beforeEach(() => {
    lockModelMocks.findOneAndUpdate.mockReset();
    lockModelMocks.deleteOne.mockReset();
    loggerMocks.warning.mockReset();
    loggerMocks.error.mockReset();
  });

  it('acquires a new lock, runs critical section, and releases by ownerToken', async () => {
    const { docs } = setupInMemoryLockStore();
    const { withMarketplaceVersionLock } = await import('../../../src/service/plugin/versionLock');

    let observedToken = '';
    const result = await withMarketplaceVersionLock(
      { pluginId: 'tool-a', version: '1.0.0' },
      async ({ lockKey, ownerToken, assertLeaseValid }) => {
        assertLeaseValid();
        observedToken = ownerToken;
        expect(docs.get(lockKey)?.ownerToken).toBe(ownerToken);
        return 'ok';
      }
    );

    expect(result).toBe('ok');
    expect(observedToken.length).toBeGreaterThan(0);
    expect(docs.size).toBe(0);
    expect(lockModelMocks.deleteOne).toHaveBeenCalledWith({
      _id: JSON.stringify(['tool-a', '1.0.0']),
      ownerToken: observedToken
    });
  });

  it('serializes concurrent callers through the shared Mongo lock collection', async () => {
    setupInMemoryLockStore();
    const { withMarketplaceVersionLock } = await import('../../../src/service/plugin/versionLock');

    const timeline: string[] = [];
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let allowFirstExit!: () => void;
    const firstHold = new Promise<void>((resolve) => {
      allowFirstExit = resolve;
    });

    const first = withMarketplaceVersionLock(
      { pluginId: 'tool-a', version: '1.0.0', retryBaseMs: 5, retryMaxMs: 10 },
      async () => {
        timeline.push('first:start');
        releaseFirst();
        await firstHold;
        timeline.push('first:end');
      }
    );

    await firstEntered;

    const second = withMarketplaceVersionLock(
      { pluginId: 'tool-a', version: '1.0.0', retryBaseMs: 5, retryMaxMs: 10 },
      async () => {
        timeline.push('second:start');
        timeline.push('second:end');
      }
    );

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(timeline).toEqual(['first:start']);

    allowFirstExit();
    await Promise.all([first, second]);

    expect(timeline).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
  });

  it('preempts expired and malformed locks atomically', async () => {
    const now = Date.now();
    const { docs } = setupInMemoryLockStore(() => now);
    const { getMarketplaceVersionLockKey, withMarketplaceVersionLock } =
      await import('../../../src/service/plugin/versionLock');

    const expiredKey = getMarketplaceVersionLockKey({ pluginId: 'tool-a', version: '1.0.0' });
    docs.set(expiredKey, {
      _id: expiredKey,
      ownerToken: 'dead-owner',
      expiredTime: new Date(now - 1000)
    });

    await withMarketplaceVersionLock(
      { pluginId: 'tool-a', version: '1.0.0' },
      async ({ ownerToken }) => {
        expect(docs.get(expiredKey)?.ownerToken).toBe(ownerToken);
      }
    );
    expect(docs.has(expiredKey)).toBe(false);

    const malformedKey = getMarketplaceVersionLockKey({ pluginId: 'tool-a', version: '2.0.0' });
    docs.set(malformedKey, {
      _id: malformedKey,
      ownerToken: 'corrupt-owner',
      expiredTime: 'not-a-date'
    });

    await withMarketplaceVersionLock(
      { pluginId: 'tool-a', version: '2.0.0' },
      async ({ ownerToken }) => {
        expect(docs.get(malformedKey)?.ownerToken).toBe(ownerToken);
        expect(docs.get(malformedKey)?.expiredTime).toBeInstanceOf(Date);
      }
    );
    expect(docs.has(malformedKey)).toBe(false);
  });

  it('throws MarketplaceVersionLockTimeoutError (503) when lock stays busy past waitTimeoutMs', async () => {
    const { docs } = setupInMemoryLockStore();
    const {
      MarketplaceVersionLockTimeoutError,
      getMarketplaceVersionLockKey,
      withMarketplaceVersionLock
    } = await import('../../../src/service/plugin/versionLock');

    const lockKey = getMarketplaceVersionLockKey({ pluginId: 'tool-a', version: '1.0.0' });
    docs.set(lockKey, {
      _id: lockKey,
      ownerToken: 'other-process',
      expiredTime: new Date(Date.now() + 30_000)
    });

    await expect(
      withMarketplaceVersionLock(
        {
          pluginId: 'tool-a',
          version: '1.0.0',
          waitTimeoutMs: 30,
          retryBaseMs: 5,
          retryMaxMs: 10
        },
        async () => 'never'
      )
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MarketplaceVersionLockTimeoutError && err.status === 503
    );
  });

  it('renews active leases and detects lease loss when another owner preempts the lock', async () => {
    const { docs } = setupInMemoryLockStore();
    const { MarketplaceVersionLockLostError, withMarketplaceVersionLock } =
      await import('../../../src/service/plugin/versionLock');

    await expect(
      withMarketplaceVersionLock(
        {
          pluginId: 'tool-a',
          version: '1.0.0',
          ttlMs: 80,
          renewIntervalMs: 20
        },
        async ({ lockKey, assertLeaseValid }) => {
          // 等待至少一次成功续租
          await new Promise((resolve) => setTimeout(resolve, 35));
          assertLeaseValid();

          // 模拟锁被其他进程抢占（ownerToken 变更）
          docs.set(lockKey, {
            _id: lockKey,
            ownerToken: 'preempting-owner',
            expiredTime: new Date(Date.now() + 30_000)
          });

          // 等待下一次续租发现租约丢失
          await new Promise((resolve) => setTimeout(resolve, 40));
          assertLeaseValid();
        }
      )
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MarketplaceVersionLockLostError && err.status === 503
    );

    // 释放阶段按 ownerToken 条件删除，绝不误删抢占者的锁。
    expect(docs.get(JSON.stringify(['tool-a', '1.0.0']))?.ownerToken).toBe('preempting-owner');
  });

  it('releases lock when fn throws and never masks fn error if release fails', async () => {
    setupInMemoryLockStore();
    lockModelMocks.deleteOne.mockRejectedValueOnce(new Error('mongo disconnect'));
    const { withMarketplaceVersionLock } = await import('../../../src/service/plugin/versionLock');

    await expect(
      withMarketplaceVersionLock({ pluginId: 'tool-a', version: '1.0.0' }, async () => {
        throw new Error('operation failed');
      })
    ).rejects.toThrow('operation failed');

    expect(loggerMocks.warning).toHaveBeenCalledWith(
      'Release marketplace version lock failed',
      expect.objectContaining({
        pluginId: 'tool-a',
        version: '1.0.0'
      })
    );
  });

  it('keeps default renew interval strictly below TTL / 3 and clamps oversized custom intervals', async () => {
    setupInMemoryLockStore();
    const {
      DEFAULT_VERSION_LOCK_RENEW_INTERVAL_MS,
      DEFAULT_VERSION_LOCK_TTL_MS,
      withMarketplaceVersionLock
    } = await import('../../../src/service/plugin/versionLock');

    expect(DEFAULT_VERSION_LOCK_RENEW_INTERVAL_MS).toBeLessThan(DEFAULT_VERSION_LOCK_TTL_MS / 3);

    // 传入大于 TTL / 3 的 renewIntervalMs 时，仍应被收紧到严格小于 TTL / 3 并按期续租。
    await withMarketplaceVersionLock(
      {
        pluginId: 'tool-a',
        version: '1.0.0',
        ttlMs: 90,
        renewIntervalMs: 80
      },
      async ({ assertLeaseValid }) => {
        await new Promise((resolve) => setTimeout(resolve, 110));
        assertLeaseValid();
      }
    );
  });

  it('rejects assertLeaseHeld immediately when lock was preempted on server before local timer fires', async () => {
    const { docs } = setupInMemoryLockStore();
    const { MarketplaceVersionLockLostError, withMarketplaceVersionLock } =
      await import('../../../src/service/plugin/versionLock');

    await expect(
      withMarketplaceVersionLock(
        {
          pluginId: 'tool-a',
          version: '1.0.0',
          ttlMs: 30_000,
          renewIntervalMs: 8_000
        },
        async ({ lockKey, assertLeaseHeld }) => {
          // 模拟服务端锁已被其他持有者接管，此时本地 leaseDeadline 远未到期且定时续租尚未触发。
          docs.set(lockKey, {
            _id: lockKey,
            ownerToken: 'other-owner',
            expiredTime: new Date(Date.now() + 30_000)
          });

          await assertLeaseHeld();
        }
      )
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MarketplaceVersionLockLostError && err.status === 503
    );

    expect(docs.get(JSON.stringify(['tool-a', '1.0.0']))?.ownerToken).toBe('other-owner');
  });
});
