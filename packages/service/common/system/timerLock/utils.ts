import type { DbSession } from '@fastgpt/dal/db/types';
import type { ClientSession } from '../../mongo';
import { bridgeClientSessionToDbSession } from '../../mongo/sessionRun';
import { timerLockService } from './service';

/**
 * 利用唯一键与内联过期覆盖语义，使得同一时间仅有一个任务持有指定 `timerId` 锁。
 * 兼容存量 `session` 调用方；新代码请直接使用 `timerLockService`。
 */
export const checkTimerLock = async ({
  timerId,
  lockMinuted,
  tx,
  session
}: {
  timerId: string;
  lockMinuted: number;
  tx?: DbSession;
  session?: ClientSession;
}): Promise<boolean> =>
  timerLockService.acquireLock({
    timerId,
    lockMinuted,
    tx: tx ?? bridgeClientSessionToDbSession(session, 'main')
  });

/** 按 `--<teamId>` 后缀批量清理指定团队的定时锁。 */
export const cleanTimerLock = async ({
  teamId,
  tx,
  session
}: {
  teamId: string;
  tx?: DbSession;
  session?: ClientSession;
}): Promise<void> => {
  await timerLockService.cleanTeamLocks({
    teamId,
    tx: tx ?? bridgeClientSessionToDbSession(session, 'main')
  });
};

/** 主动删除指定 `timerId` 的定时锁。 */
export const deleteTimerLock = async ({
  timerId,
  tx,
  session
}: {
  timerId: string;
  tx?: DbSession;
  session?: ClientSession;
}): Promise<void> => {
  await timerLockService.deleteLock({
    timerId,
    tx: tx ?? bridgeClientSessionToDbSession(session, 'main')
  });
};
