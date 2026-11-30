import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/base';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type { ClientSession } from '@fastgpt/service/common/mongo';
import { timerLockService } from '@fastgpt/service/common/system/timerLock/service';
import {
  checkTimerLock,
  cleanTimerLock,
  deleteTimerLock
} from '@fastgpt/service/common/system/timerLock/utils';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

describe('timerLock utils compatibility wrappers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards explicit tx and preserves return shapes for checkTimerLock, cleanTimerLock, and deleteTimerLock', async () => {
    const explicitTx = createTestDbSession();
    const fallbackSession = {} as unknown as ClientSession;

    const acquireSpy = vi
      .spyOn(timerLockService, 'acquireLock')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const cleanSpy = vi.spyOn(timerLockService, 'cleanTeamLocks').mockResolvedValueOnce(2);
    const deleteSpy = vi.spyOn(timerLockService, 'deleteLock').mockResolvedValueOnce(1);

    expect(
      await checkTimerLock({
        timerId: 'modelStatusProbe',
        lockMinuted: 10,
        tx: explicitTx,
        session: fallbackSession
      })
    ).toBe(true);
    expect(
      await checkTimerLock({
        timerId: 'modelStatusProbe',
        lockMinuted: 10,
        tx: explicitTx
      })
    ).toBe(false);
    expect(acquireSpy).toHaveBeenNthCalledWith(1, {
      timerId: 'modelStatusProbe',
      lockMinuted: 10,
      tx: explicitTx
    });
    expect(acquireSpy).toHaveBeenNthCalledWith(2, {
      timerId: 'modelStatusProbe',
      lockMinuted: 10,
      tx: explicitTx
    });

    const teamId = createEntityId();
    expect(
      await cleanTimerLock({
        teamId,
        tx: explicitTx,
        session: fallbackSession
      })
    ).toBeUndefined();
    expect(cleanSpy).toHaveBeenCalledWith({
      teamId,
      tx: explicitTx
    });

    expect(
      await deleteTimerLock({
        timerId: 'modelStatusProbe',
        tx: explicitTx,
        session: fallbackSession
      })
    ).toBeUndefined();
    expect(deleteSpy).toHaveBeenCalledWith({
      timerId: 'modelStatusProbe',
      tx: explicitTx
    });
  });

  it('bridges legacy ClientSession into a main Mongo DbSession when tx is omitted', async () => {
    const fakeSession = {} as unknown as ClientSession;

    const acquireSpy = vi.spyOn(timerLockService, 'acquireLock').mockResolvedValue(true);
    const cleanSpy = vi.spyOn(timerLockService, 'cleanTeamLocks').mockResolvedValue(1);
    const deleteSpy = vi.spyOn(timerLockService, 'deleteLock').mockResolvedValue(1);

    await checkTimerLock({
      timerId: 'legacy-lock',
      lockMinuted: 5,
      session: fakeSession
    });
    const acquiredTx = acquireSpy.mock.calls[0]?.[0]?.tx;
    expect(acquiredTx?.dialect).toBe('mongo');
    expect(acquiredTx?.datasource).toBe('main');
    expect(unwrapMongoSession(acquiredTx, 'main')).toBe(fakeSession);

    const teamId = createEntityId();
    await cleanTimerLock({
      teamId,
      session: fakeSession
    });
    const cleanTx = cleanSpy.mock.calls[0]?.[0]?.tx;
    expect(cleanTx?.dialect).toBe('mongo');
    expect(cleanTx?.datasource).toBe('main');
    expect(unwrapMongoSession(cleanTx, 'main')).toBe(fakeSession);

    await deleteTimerLock({
      timerId: 'legacy-lock',
      session: fakeSession
    });
    const deleteTx = deleteSpy.mock.calls[0]?.[0]?.tx;
    expect(deleteTx?.dialect).toBe('mongo');
    expect(deleteTx?.datasource).toBe('main');
    expect(unwrapMongoSession(deleteTx, 'main')).toBe(fakeSession);

    await checkTimerLock({ timerId: 'no-tx-lock', lockMinuted: 5 });
    expect(acquireSpy.mock.calls[1]?.[0]?.tx).toBeUndefined();
    await cleanTimerLock({ teamId });
    expect(cleanSpy.mock.calls[1]?.[0]?.tx).toBeUndefined();
    await deleteTimerLock({ timerId: 'no-tx-lock' });
    expect(deleteSpy.mock.calls[1]?.[0]?.tx).toBeUndefined();
  });
});
