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

describe('timerLock utils live MongoDB & session bridging', () => {
  it('handles 20 concurrent ordinary ClientSessions on an empty slot with 1 winner and 0 transaction errors', async () => {
    const timerId = `ordinary-session-race-${createEntityId()}`;
    const sessions = await Promise.all(
      Array.from({ length: 20 }, () => connectionMongo.startSession())
    );

    try {
      expect(sessions.every((session) => session.inTransaction() === false)).toBe(true);

      const results = await Promise.all(
        sessions.map((session) =>
          checkTimerLock({
            timerId,
            lockMinuted: 10,
            session
          })
        )
      );

      expect(results.filter((acquired) => acquired === true)).toHaveLength(1);
      expect(results.filter((acquired) => acquired === false)).toHaveLength(19);
    } finally {
      await Promise.all(sessions.map((session) => session.endSession()));
    }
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

    // 存量无 ownerToken 强制清理及 cleanTimerLock 透传真实 session
    const session = await connectionMongo.startSession();
    try {
      const teamId = createEntityId();
      await checkTimerLock({ timerId: `inform--A--${teamId}`, lockMinuted: 5, session });
      await checkTimerLock({ timerId: `inform--B--${teamId}`, lockMinuted: 5, session });
      await cleanTimerLock({ teamId, session });
      expect(await repo.findByTimerId({ timerId: `inform--A--${teamId}` })).toBeNull();
      expect(await repo.findByTimerId({ timerId: `inform--B--${teamId}` })).toBeNull();

      await deleteTimerLock({ timerId, session });
      expect(await repo.findByTimerId({ timerId })).toBeNull();
    } finally {
      await session.endSession();
    }
  });

  it('bridges active ClientSession transactions (commit, rollback, non-poisoning contention) and prefers explicit tx over session', async () => {
    const repo = injectRepo(TimerLockRepoToken);
    const activeTimerId = `tx-bridge-active-${createEntityId()}`;
    const followUpTimerId = `tx-bridge-followup-${createEntityId()}`;

    await checkTimerLock({ timerId: activeTimerId, lockMinuted: 10 });

    const activeSession = await connectionMongo.startSession();
    try {
      let outcome: { contended: boolean; acquired: boolean } | undefined;
      await activeSession.withTransaction(async () => {
        expect(activeSession.inTransaction()).toBe(true);
        const contended = await checkTimerLock({
          timerId: activeTimerId,
          lockMinuted: 10,
          session: activeSession
        });
        const acquired = await checkTimerLock({
          timerId: followUpTimerId,
          lockMinuted: 10,
          ownerToken: 'tx-owner',
          session: activeSession
        });
        outcome = { contended, acquired };
      });

      expect(outcome).toEqual({ contended: false, acquired: true });
      expect((await repo.findByTimerId({ timerId: followUpTimerId }))?.ownerToken).toBe('tx-owner');

      // 活跃 ClientSession 事务内异常时应完整回滚锁写入
      const sessionRollbackId = `tx-session-rollback-${createEntityId()}`;
      await expect(
        activeSession.withTransaction(async () => {
          expect(
            await checkTimerLock({
              timerId: sessionRollbackId,
              lockMinuted: 10,
              session: activeSession
            })
          ).toBe(true);
          throw new Error('abort session tx');
        })
      ).rejects.toThrow('abort session tx');
      expect(await repo.findByTimerId({ timerId: sessionRollbackId })).toBeNull();
    } finally {
      await activeSession.endSession();
    }

    // 验证显式 tx 优先于 legacy session：即使传入普通 session，仍按显式 tx 执行并随 tx 回滚
    const fallbackSession = await connectionMongo.startSession();
    const rolledBackTimerId = `tx-precedence-rollback-${createEntityId()}`;
    try {
      await expect(
        runInTransaction(async (explicitTx) => {
          expect(
            await checkTimerLock({
              timerId: rolledBackTimerId,
              lockMinuted: 10,
              tx: explicitTx,
              session: fallbackSession
            })
          ).toBe(true);
          throw new Error('abort explicit tx');
        })
      ).rejects.toThrow('abort explicit tx');

      expect(await repo.findByTimerId({ timerId: rolledBackTimerId })).toBeNull();
    } finally {
      await fallbackSession.endSession();
    }
  });
});
