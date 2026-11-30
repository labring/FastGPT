import { addMinutes } from 'date-fns';
import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError, DbTransactionConflictError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT,
  type TimerLockDomainDTO,
  type TimerLockRepository
} from '@fastgpt/dal/db/repos/timerLock/repo.type';
import { TimerLockService } from '@fastgpt/service/common/system/timerLock/service';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const createMockRepo = () => {
  const findById = vi.fn<TimerLockRepository['findById']>(async () => null);
  const findByTimerId = vi.fn<TimerLockRepository['findByTimerId']>(async () => null);
  const tryAcquire = vi.fn<TimerLockRepository['tryAcquire']>(
    async ({ data }): Promise<TimerLockDomainDTO | null> => ({
      _id: data._id ?? createEntityId(),
      timerId: data.timerId,
      expiredTime: data.expiredTime
    })
  );
  const deleteByTimerId = vi.fn<TimerLockRepository['deleteByTimerId']>(async () => 1);
  const deleteByTimerIdSuffix = vi.fn<TimerLockRepository['deleteByTimerIdSuffix']>(async () => 2);
  const deleteExpiredBefore = vi.fn<TimerLockRepository['deleteExpiredBefore']>(async () => 0);

  const repo: TimerLockRepository = {
    findById,
    findByTimerId,
    tryAcquire,
    deleteByTimerId,
    deleteByTimerIdSuffix,
    deleteExpiredBefore
  };

  return {
    repo,
    findById,
    findByTimerId,
    tryAcquire,
    deleteByTimerId,
    deleteByTimerIdSuffix,
    deleteExpiredBefore
  };
};

describe('TimerLockService (DI unit tests)', () => {
  it('computes lock expiration from injected clock, forwards tx, and returns boolean acquisition status', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const fakeTx = createTestDbSession();
    const service = new TimerLockService({
      timerLockRepo: mocks.repo,
      now: () => fixedNow
    });

    expect(
      await service.acquireLock({
        timerId: 'modelStatusProbe',
        lockMinuted: 10,
        tx: fakeTx
      })
    ).toBe(true);
    expect(mocks.tryAcquire).toHaveBeenCalledWith({
      data: {
        timerId: 'modelStatusProbe',
        expiredTime: addMinutes(fixedNow, 10),
        now: fixedNow
      },
      tx: fakeTx
    });

    mocks.tryAcquire.mockResolvedValueOnce(null);
    expect(
      await service.acquireLock({
        timerId: 'modelStatusProbe',
        lockMinuted: 10
      })
    ).toBe(false);
    expect(mocks.tryAcquire).toHaveBeenLastCalledWith({
      data: {
        timerId: 'modelStatusProbe',
        expiredTime: addMinutes(fixedNow, 10),
        now: fixedNow
      },
      tx: undefined
    });
  });

  it('propagates DbConfigurationError and DbTransactionConflictError without swallowing', async () => {
    const mocks = createMockRepo();
    const service = new TimerLockService({
      timerLockRepo: mocks.repo,
      now: () => new Date('2026-11-30T12:00:00.000Z')
    });

    mocks.tryAcquire.mockRejectedValueOnce(new DbConfigurationError('TimerLockRepository missing'));
    await expect(
      service.acquireLock({ timerId: 'cron-lock', lockMinuted: 5 })
    ).rejects.toBeInstanceOf(DbConfigurationError);

    mocks.tryAcquire.mockRejectedValueOnce(
      new DbTransactionConflictError(new Error('write clash'))
    );
    await expect(
      service.acquireLock({ timerId: 'cron-lock', lockMinuted: 5 })
    ).rejects.toBeInstanceOf(DbTransactionConflictError);
  });

  it('cleans team locks using --<teamId> suffix and skips empty/blank teamId', async () => {
    const mocks = createMockRepo();
    const fakeTx = createTestDbSession();
    const service = new TimerLockService({ timerLockRepo: mocks.repo });

    expect(await service.cleanTeamLocks({ teamId: '   ', tx: fakeTx })).toBe(0);
    expect(await service.cleanTeamLocks({ teamId: '' })).toBe(0);
    expect(mocks.deleteByTimerIdSuffix).not.toHaveBeenCalled();

    const teamId = createEntityId();
    mocks.deleteByTimerIdSuffix.mockResolvedValueOnce(3);
    expect(await service.cleanTeamLocks({ teamId: ` ${teamId} `, tx: fakeTx })).toBe(3);
    expect(mocks.deleteByTimerIdSuffix).toHaveBeenCalledWith({
      suffix: `--${teamId}`,
      tx: fakeTx
    });
  });

  it('deletes lock by timerId and skips empty timerId', async () => {
    const mocks = createMockRepo();
    const fakeTx = createTestDbSession();
    const service = new TimerLockService({ timerLockRepo: mocks.repo });

    expect(await service.deleteLock({ timerId: '', tx: fakeTx })).toBe(0);
    expect(mocks.deleteByTimerId).not.toHaveBeenCalled();

    mocks.deleteByTimerId.mockResolvedValueOnce(1);
    expect(await service.deleteLock({ timerId: 'modelStatusProbe', tx: fakeTx })).toBe(1);
    expect(mocks.deleteByTimerId).toHaveBeenCalledWith({
      timerId: 'modelStatusProbe',
      tx: fakeTx
    });
  });

  it('delegates expired lock cleanup with injected clock default or explicit cutoff and limit', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const fakeTx = createTestDbSession();
    const service = new TimerLockService({
      timerLockRepo: mocks.repo,
      now: () => fixedNow
    });

    mocks.deleteExpiredBefore.mockResolvedValueOnce(7);
    expect(await service.deleteExpiredLocks({ tx: fakeTx })).toBe(7);
    expect(mocks.deleteExpiredBefore).toHaveBeenCalledWith({
      before: fixedNow,
      limit: DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT,
      tx: fakeTx
    });

    const explicitBefore = new Date('2026-11-30T08:00:00.000Z');
    mocks.deleteExpiredBefore.mockResolvedValueOnce(4);
    expect(await service.deleteExpiredLocks({ before: explicitBefore, limit: 100 })).toBe(4);
    expect(mocks.deleteExpiredBefore).toHaveBeenLastCalledWith({
      before: explicitBefore,
      limit: 100,
      tx: undefined
    });
  });
});
