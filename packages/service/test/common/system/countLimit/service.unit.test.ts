import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError, DbTransactionConflictError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  COUNT_LIMIT_TTL_MS,
  DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT,
  type CountLimitDomainDTO,
  type CountLimitRepository
} from '@fastgpt/dal/db/repos/countLimit/repo.type';
import { CountLimitConfig } from '@fastgpt/service/common/system/countLimit/const';
import { CountLimitService } from '@fastgpt/service/common/system/countLimit/service';
import { CountLimitTypeEnum } from '@fastgpt/service/common/system/countLimit/type';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const createMockRepo = () => {
  const findById = vi.fn<CountLimitRepository['findById']>(async () => null);
  const findByTypeAndKey = vi.fn<CountLimitRepository['findByTypeAndKey']>(async () => null);
  const findByKey = vi.fn<CountLimitRepository['findByKey']>(async () => []);
  const tryIncrement = vi.fn<CountLimitRepository['tryIncrement']>(
    async ({ data }): Promise<CountLimitDomainDTO | null> => ({
      _id: data._id ?? createEntityId(),
      type: data.type,
      key: data.key,
      count: data.delta,
      createTime: data.now ?? new Date()
    })
  );
  const deleteByKey = vi.fn<CountLimitRepository['deleteByKey']>(async () => 0);
  const deleteExpiredBefore = vi.fn<CountLimitRepository['deleteExpiredBefore']>(async () => 0);

  const repo: CountLimitRepository = {
    findById,
    findByTypeAndKey,
    findByKey,
    tryIncrement,
    deleteByKey,
    deleteExpiredBefore
  };

  return {
    repo,
    findById,
    findByTypeAndKey,
    findByKey,
    tryIncrement,
    deleteByKey,
    deleteExpiredBefore
  };
};

describe('CountLimitService (DI unit tests)', () => {
  it('computes 30d inline window cutoff and maxCount on tryIncrement, forwards tx, and returns remain', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const fakeTx = createTestDbSession();
    const service = new CountLimitService({
      countLimitRepo: mocks.repo,
      now: () => fixedNow
    });

    const limitType = CountLimitTypeEnum.enum['notice:30PercentPoints'];
    const expectedMax = CountLimitConfig[limitType].maxCount;
    mocks.tryIncrement.mockResolvedValueOnce({
      _id: createEntityId(),
      type: limitType,
      key: 'team-1',
      count: 2,
      createTime: fixedNow
    });

    expect(
      await service.tryIncrement({
        type: limitType,
        key: 'team-1',
        update: 1,
        tx: fakeTx
      })
    ).toEqual({
      maxCount: expectedMax,
      nowCount: 2,
      remain: expectedMax - 2
    });
    expect(mocks.tryIncrement).toHaveBeenCalledWith({
      data: {
        type: limitType,
        key: 'team-1',
        delta: 1,
        maxCount: expectedMax,
        now: fixedNow,
        expiredBefore: new Date(fixedNow.getTime() - COUNT_LIMIT_TTL_MS)
      },
      tx: fakeTx
    });

    mocks.tryIncrement.mockResolvedValueOnce(null);
    expect(
      await service.tryIncrement({
        type: limitType,
        key: 'team-1',
        update: 1
      })
    ).toBeNull();
    expect(mocks.tryIncrement).toHaveBeenLastCalledWith({
      data: {
        type: limitType,
        key: 'team-1',
        delta: 1,
        maxCount: expectedMax,
        now: fixedNow,
        expiredBefore: new Date(fixedNow.getTime() - COUNT_LIMIT_TTL_MS)
      },
      tx: undefined
    });
  });

  it('supports custom ttlMs and propagates DbConfigurationError / DbTransactionConflictError', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const customTtlMs = 120_000;
    const service = new CountLimitService({
      countLimitRepo: mocks.repo,
      now: () => fixedNow,
      ttlMs: customTtlMs
    });

    const limitType = CountLimitTypeEnum.enum['notice:10PercentPoints'];
    await service.tryIncrement({
      type: limitType,
      key: 'team-custom',
      update: 2
    });
    expect(mocks.tryIncrement).toHaveBeenCalledWith({
      data: {
        type: limitType,
        key: 'team-custom',
        delta: 2,
        maxCount: CountLimitConfig[limitType].maxCount,
        now: fixedNow,
        expiredBefore: new Date(fixedNow.getTime() - customTtlMs)
      },
      tx: undefined
    });

    mocks.tryIncrement.mockRejectedValueOnce(
      new DbConfigurationError('CountLimitRepository missing')
    );
    await expect(
      service.tryIncrement({ type: limitType, key: 'team-custom', update: 1 })
    ).rejects.toBeInstanceOf(DbConfigurationError);

    mocks.tryIncrement.mockRejectedValueOnce(
      new DbTransactionConflictError(new Error('write clash'))
    );
    await expect(
      service.tryIncrement({ type: limitType, key: 'team-custom', update: 1 })
    ).rejects.toBeInstanceOf(DbTransactionConflictError);
  });

  it('cleans team limits by trimmed teamId and skips empty/blank teamId', async () => {
    const mocks = createMockRepo();
    const fakeTx = createTestDbSession();
    const service = new CountLimitService({ countLimitRepo: mocks.repo });

    expect(await service.cleanTeamLimits({ teamId: '', tx: fakeTx })).toBe(0);
    expect(await service.cleanTeamLimits({ teamId: '   ', tx: fakeTx })).toBe(0);
    expect(mocks.deleteByKey).not.toHaveBeenCalled();

    const teamId = createEntityId();
    mocks.deleteByKey.mockResolvedValueOnce(4);
    expect(await service.cleanTeamLimits({ teamId: ` ${teamId} `, tx: fakeTx })).toBe(4);
    expect(mocks.deleteByKey).toHaveBeenCalledWith({
      key: teamId,
      tx: fakeTx
    });
  });

  it('delegates expired limit cleanup with injected clock default or explicit cutoff and limit', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const customTtlMs = 60_000;
    const fakeTx = createTestDbSession();
    const service = new CountLimitService({
      countLimitRepo: mocks.repo,
      now: () => fixedNow,
      ttlMs: customTtlMs
    });

    mocks.deleteExpiredBefore.mockResolvedValueOnce(9);
    expect(await service.deleteExpiredLimits({ tx: fakeTx })).toBe(9);
    expect(mocks.deleteExpiredBefore).toHaveBeenCalledWith({
      before: new Date(fixedNow.getTime() - customTtlMs),
      limit: DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT,
      tx: fakeTx
    });

    const explicitBefore = new Date('2026-10-01T00:00:00.000Z');
    mocks.deleteExpiredBefore.mockResolvedValueOnce(3);
    expect(await service.deleteExpiredLimits({ before: explicitBefore, limit: 150 })).toBe(3);
    expect(mocks.deleteExpiredBefore).toHaveBeenLastCalledWith({
      before: explicitBefore,
      limit: 150,
      tx: undefined
    });
  });
});
