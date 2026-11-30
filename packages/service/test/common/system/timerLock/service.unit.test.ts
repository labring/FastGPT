import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError, DbTransactionConflictError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT,
  type AcquiredTimerLockDTO,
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
    async ({ data }): Promise<AcquiredTimerLockDTO | null> => ({
      _id: data._id ?? createEntityId(),
      timerId: data.timerId,
      expiredTime: new Date(Date.now() + data.ttlMs),
      ownerToken: data.ownerToken ?? 'generated-owner-token'
    })
  );
  const releaseByOwner = vi.fn<TimerLockRepository['releaseByOwner']>(async () => 1);
  const deleteByTimerId = vi.fn<TimerLockRepository['deleteByTimerId']>(async () => 1);
  const deleteByTimerIdSuffix = vi.fn<TimerLockRepository['deleteByTimerIdSuffix']>(async () => 2);
  const deleteExpiredBefore = vi.fn<TimerLockRepository['deleteExpiredBefore']>(async () => 0);

  const repo: TimerLockRepository = {
    findById,
    findByTimerId,
    tryAcquire,
    releaseByOwner,
    deleteByTimerId,
    deleteByTimerIdSuffix,
    deleteExpiredBefore
  };

  return {
    repo,
    findById,
    findByTimerId,
    tryAcquire,
    releaseByOwner,
    deleteByTimerId,
    deleteByTimerIdSuffix,
    deleteExpiredBefore
  };
};

describe('TimerLockService (DI unit tests)', () => {
  it('forwards ttlMs, optional ownerToken, and tx to repository for acquireLease and acquireLock', async () => {
    const mocks = createMockRepo();
    const fakeTx = createTestDbSession();
    const service = new TimerLockService({
      timerLockRepo: mocks.repo
    });

    const lease = await service.acquireLease({
      timerId: 'modelStatusProbe',
      lockMinuted: 10,
      ownerToken: 'probe-token-1',
      tx: fakeTx
    });
    expect(lease).toMatchObject({
      timerId: 'modelStatusProbe',
      ownerToken: 'probe-token-1'
    });
    expect(mocks.tryAcquire).toHaveBeenNthCalledWith(1, {
      data: {
        timerId: 'modelStatusProbe',
        ttlMs: 600_000,
        ownerToken: 'probe-token-1'
      },
      tx: fakeTx
    });

    expect(
      await service.acquireLock({
        timerId: 'cron-lock',
        lockMinuted: 5
      })
    ).toBe(true);
    expect(mocks.tryAcquire).toHaveBeenNthCalledWith(2, {
      data: {
        timerId: 'cron-lock',
        ttlMs: 300_000
      },
      tx: undefined
    });

    mocks.tryAcquire.mockResolvedValueOnce(null);
    expect(
      await service.acquireLock({
        timerId: 'modelStatusProbe',
        lockMinuted: 10
      })
    ).toBe(false);
  });

  it('propagates DbConfigurationError and DbTransactionConflictError without swallowing', async () => {
    const mocks = createMockRepo();
    const service = new TimerLockService({
      timerLockRepo: mocks.repo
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

  it('releases locks by ownerToken safely and enforces fail-closed deleteLock semantics', async () => {
    const mocks = createMockRepo();
    const fakeTx = createTestDbSession();
    const service = new TimerLockService({ timerLockRepo: mocks.repo });

    expect(await service.releaseLock({ timerId: '', ownerToken: 'tok-1', tx: fakeTx })).toBe(0);
    expect(await service.releaseLock({ timerId: 'lock-1', ownerToken: '', tx: fakeTx })).toBe(0);
    expect(mocks.releaseByOwner).not.toHaveBeenCalled();

    mocks.releaseByOwner.mockResolvedValueOnce(1);
    expect(await service.releaseLock({ timerId: 'lock-1', ownerToken: 'tok-1', tx: fakeTx })).toBe(
      1
    );
    expect(mocks.releaseByOwner).toHaveBeenCalledWith({
      timerId: 'lock-1',
      ownerToken: 'tok-1',
      tx: fakeTx
    });

    // 显式传入空 ownerToken 时不得回退到无条件 deleteByTimerId（fail-closed）
    expect(await service.deleteLock({ timerId: 'lock-1', ownerToken: '', tx: fakeTx })).toBe(0);
    expect(mocks.deleteByTimerId).not.toHaveBeenCalled();

    mocks.releaseByOwner.mockResolvedValueOnce(1);
    expect(await service.deleteLock({ timerId: 'lock-1', ownerToken: 'tok-2', tx: fakeTx })).toBe(
      1
    );
    expect(mocks.releaseByOwner).toHaveBeenLastCalledWith({
      timerId: 'lock-1',
      ownerToken: 'tok-2',
      tx: fakeTx
    });
    expect(mocks.deleteByTimerId).not.toHaveBeenCalled();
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

  it('deletes lock unconditionally when ownerToken is omitted and skips empty timerId', async () => {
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

  it('delegates expired lock cleanup to repository server clock or explicit cutoff and limit', async () => {
    const mocks = createMockRepo();
    const fakeTx = createTestDbSession();
    const service = new TimerLockService({
      timerLockRepo: mocks.repo
    });

    mocks.deleteExpiredBefore.mockResolvedValueOnce(7);
    expect(await service.deleteExpiredLocks({ tx: fakeTx })).toBe(7);
    expect(mocks.deleteExpiredBefore).toHaveBeenCalledWith({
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
