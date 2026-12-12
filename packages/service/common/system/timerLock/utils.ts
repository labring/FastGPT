import type { DbSession } from '@fastgpt/dal/db/types';
import { timerLockService } from './service';

/**
 * 利用唯一键与内联过期覆盖语义，使得同一时间仅有一个任务持有指定 `timerId` 锁。
 * 需要持有凭据租约语义的新代码请直接使用 `timerLockService.acquireLease`。
 */
export const checkTimerLock = async ({
  timerId,
  lockMinuted,
  ownerToken,
  tx
}: {
  timerId: string;
  lockMinuted: number;
  ownerToken?: string;
  tx?: DbSession;
}): Promise<boolean> =>
  timerLockService.acquireLock({
    timerId,
    lockMinuted,
    ...(ownerToken !== undefined ? { ownerToken } : {}),
    tx
  });

/** 按 `--<teamId>` 后缀批量清理指定团队的定时锁。 */
export const cleanTimerLock = async ({
  teamId,
  tx
}: {
  teamId: string;
  tx?: DbSession;
}): Promise<void> => {
  await timerLockService.cleanTeamLocks({
    teamId,
    tx
  });
};

/** 主动删除指定 `timerId` 的定时锁（传入 `ownerToken` 时按持有凭据原子核对）。 */
export const deleteTimerLock = async ({
  timerId,
  ownerToken,
  tx
}: {
  timerId: string;
  ownerToken?: string;
  tx?: DbSession;
}): Promise<void> => {
  await timerLockService.deleteLock({
    timerId,
    ...(ownerToken !== undefined ? { ownerToken } : {}),
    tx
  });
};
