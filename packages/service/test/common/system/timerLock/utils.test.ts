import { describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TimerLockRepoToken } from '@fastgpt/dal/db/repos/timerLock/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import {
  checkTimerLock,
  cleanTimerLock,
  deleteTimerLock
} from '@fastgpt/service/common/system/timerLock/utils';

const getMongoServerTime = async (): Promise<Date> => {
  const database = connectionMongo.connection.db;
  if (!database) {
    throw new Error('MongoDB is not connected');
  }
  const { localTime } = await database.command({ hello: 1 });
  if (!(localTime instanceof Date)) {
    throw new Error('MongoDB hello response does not contain localTime');
  }
  return localTime;
};

describe('timerLock utils live MongoDB & transaction integration', () => {
  it('handles 20 concurrent calls on an empty slot with 1 winner and 0 transaction errors', async () => {
    const timerId = `concurrent-slot-race-${createEntityId()}`;

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        checkTimerLock({
          timerId,
          lockMinuted: 10
        })
      )
    );

    expect(results.filter((acquired) => acquired === true)).toHaveLength(1);
    expect(results.filter((acquired) => acquired === false)).toHaveLength(19);
  });

  it('prevents stale ownerToken from releasing a taken-over lock while keeping cleanTimerLock and legacy delete working', async () => {
    const repo = injectRepo(TimerLockRepoToken);
    const timerId = `fencing-utils-${createEntityId()}`;
    const tokenA = `holder-a-${createEntityId()}`;
    const tokenB = `holder-b-${createEntityId()}`;
    const tokenC = `holder-c-${createEntityId()}`;

    expect(
      await checkTimerLock({
        timerId,
        lockMinuted: 10,
        ownerToken: tokenA
      })
    ).toBe(true);

    // 仅将锁在数据库中置为刚刚过期（距 5s TTL 仍有余裕），模拟 A 执行超过 TTL 后 B 接管
    const serverNow = await getMongoServerTime();
    const collection = connectionMongo.connection.db?.collection('system_timer_locks');
    expect(collection).toBeDefined();
    await collection?.updateOne(
      { timerId },
      { $set: { expiredTime: new Date(serverNow.getTime() - 1_000) } }
    );

    expect(
      await checkTimerLock({
        timerId,
        lockMinuted: 10,
        ownerToken: tokenB
      })
    ).toBe(true);
    expect(
      await checkTimerLock({
        timerId,
        lockMinuted: 10,
        ownerToken: tokenC
      })
    ).toBe(false);

    // A 在 finally 中用旧凭据释放，绝不能删掉 B 接管的锁
    await deleteTimerLock({ timerId, ownerToken: tokenA });
    expect((await repo.findByTimerId({ timerId }))?.ownerToken).toBe(tokenB);
    expect(
      await checkTimerLock({
        timerId,
        lockMinuted: 10,
        ownerToken: tokenC
      })
    ).toBe(false);

    // B 携带自己的凭据释放后，C 可正常获取
    await deleteTimerLock({ timerId, ownerToken: tokenB });
    expect(await repo.findByTimerId({ timerId })).toBeNull();
    expect(
      await checkTimerLock({
        timerId,
        lockMinuted: 10,
        ownerToken: tokenC
      })
    ).toBe(true);

    // 存量无 ownerToken 强制清理及 cleanTimerLock 透传真实 tx
    await runInTransaction(async (tx) => {
      const teamId = createEntityId();
      await checkTimerLock({ timerId: `inform--A--${teamId}`, lockMinuted: 5, tx });
      await checkTimerLock({ timerId: `inform--B--${teamId}`, lockMinuted: 5, tx });
      await cleanTimerLock({ teamId, tx });
      expect(await repo.findByTimerId({ timerId: `inform--A--${teamId}`, tx })).toBeNull();
      expect(await repo.findByTimerId({ timerId: `inform--B--${teamId}`, tx })).toBeNull();

      await deleteTimerLock({ timerId, tx });
      expect(await repo.findByTimerId({ timerId, tx })).toBeNull();
    });
  });

  it('supports DbSession transactions (commit, rollback, non-poisoning contention)', async () => {
    const repo = injectRepo(TimerLockRepoToken);
    const activeTimerId = `tx-bridge-active-${createEntityId()}`;
    const followUpTimerId = `tx-bridge-followup-${createEntityId()}`;

    await checkTimerLock({ timerId: activeTimerId, lockMinuted: 10 });

    let outcome: { contended: boolean; acquired: boolean } | undefined;
    await runInTransaction(async (tx) => {
      const contended = await checkTimerLock({
        timerId: activeTimerId,
        lockMinuted: 10,
        tx
      });
      const acquired = await checkTimerLock({
        timerId: followUpTimerId,
        lockMinuted: 10,
        ownerToken: 'tx-owner',
        tx
      });
      outcome = { contended, acquired };
    });

    expect(outcome).toEqual({ contended: false, acquired: true });
    expect((await repo.findByTimerId({ timerId: followUpTimerId }))?.ownerToken).toBe('tx-owner');

    // 活跃事务内异常时应完整回滚锁写入
    const rolledBackTimerId = `tx-rollback-${createEntityId()}`;
    await expect(
      runInTransaction(async (tx) => {
        expect(
          await checkTimerLock({
            timerId: rolledBackTimerId,
            lockMinuted: 10,
            tx
          })
        ).toBe(true);
        throw new Error('abort explicit tx');
      })
    ).rejects.toThrow('abort explicit tx');

    expect(await repo.findByTimerId({ timerId: rolledBackTimerId })).toBeNull();
  });
});
