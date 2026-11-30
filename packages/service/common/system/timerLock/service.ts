import { addMinutes } from 'date-fns';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TimerLockRepoToken } from '@fastgpt/dal/db/repos/timerLock/repo';
import {
  DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT,
  type TimerLockRepository
} from '@fastgpt/dal/db/repos/timerLock/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';

export type TimerLockServiceDeps = {
  timerLockRepo?: TimerLockRepository;
  now?: () => Date;
};

/**
 * 分布式定时锁领域服务。
 * 封装基于仓储原子抢占的锁获取（含过期行内联覆盖）、按团队后缀批量清理及有界过期锁回收。
 */
export class TimerLockService {
  private readonly timerLockRepo: TimerLockRepository;
  private readonly now: () => Date;

  constructor(deps: TimerLockServiceDeps = {}) {
    this.timerLockRepo = deps.timerLockRepo ?? injectRepo(TimerLockRepoToken);
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * 尝试获取指定 `timerId` 的互斥锁，有效期为 `lockMinuted` 分钟。
   * 仅当锁当前未被活跃占用（不存在或已过期）时返回 `true`；已持有未过期锁时返回 `false`。
   */
  async acquireLock({
    timerId,
    lockMinuted,
    tx
  }: {
    timerId: string;
    lockMinuted: number;
    tx?: DbSession;
  }): Promise<boolean> {
    const now = this.now();
    const expiredTime = addMinutes(now, lockMinuted);
    const acquired = await this.timerLockRepo.tryAcquire({
      data: {
        timerId,
        expiredTime,
        now
      },
      tx
    });
    return acquired !== null;
  }

  /** 按 `--<teamId>` 后缀清理指定团队关联的通知/告警定时锁。 */
  async cleanTeamLocks({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<number> {
    const normalizedTeamId = teamId.trim();
    if (normalizedTeamId.length === 0) {
      return 0;
    }

    return this.timerLockRepo.deleteByTimerIdSuffix({
      suffix: `--${normalizedTeamId}`,
      tx
    });
  }

  /** 主动释放指定 `timerId` 持有的定时锁。 */
  async deleteLock({ timerId, tx }: { timerId: string; tx?: DbSession }): Promise<number> {
    if (timerId.length === 0) {
      return 0;
    }

    return this.timerLockRepo.deleteByTimerId({ timerId, tx });
  }

  /** 分批删除 `expiredTime <= before` 的过期锁（供 Phase 2 定时物理回收复用）。 */
  async deleteExpiredLocks({
    before,
    limit = DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT,
    tx
  }: {
    before?: Date;
    limit?: number;
    tx?: DbSession;
  } = {}): Promise<number> {
    const cutoff = before ?? this.now();
    return this.timerLockRepo.deleteExpiredBefore({
      before: cutoff,
      limit,
      tx
    });
  }
}

export const timerLockService = new TimerLockService();
