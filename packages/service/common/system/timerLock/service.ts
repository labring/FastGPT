import { injectRepo } from '@fastgpt/dal/db/container';
import { TimerLockRepoToken } from '@fastgpt/dal/db/repos/timerLock/repo';
import {
  DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT,
  type AcquiredTimerLockDTO,
  type TimerLockRepository
} from '@fastgpt/dal/db/repos/timerLock/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';

const MINUTE_MS = 60_000;

const minutesToTtlMs = (lockMinuted: number): number => Math.round(lockMinuted * MINUTE_MS);

export type TimerLockServiceDeps = {
  timerLockRepo?: TimerLockRepository;
};

/**
 * 分布式定时锁领域服务。
 * 封装基于数据库服务端时钟的原子租约获取（含持有凭据 `ownerToken` 与过期行内联覆盖）、凭据校验释放、按团队后缀批量清理及有界过期锁回收。
 */
export class TimerLockService {
  private readonly timerLockRepo: TimerLockRepository;

  constructor(deps: TimerLockServiceDeps = {}) {
    this.timerLockRepo = deps.timerLockRepo ?? injectRepo(TimerLockRepoToken);
  }

  /**
   * 尝试获取指定 `timerId` 的互斥租约，有效期为 `lockMinuted` 分钟（由数据库服务端时钟判定过期与计算新期限）。
   * 获取成功时返回包含本次持有凭据 `ownerToken` 的租约对象；已持有未过期锁时返回 `null`。
   */
  async acquireLease({
    timerId,
    lockMinuted,
    ownerToken,
    tx
  }: {
    timerId: string;
    lockMinuted: number;
    ownerToken?: string;
    tx?: DbSession;
  }): Promise<AcquiredTimerLockDTO | null> {
    return this.timerLockRepo.tryAcquire({
      data: {
        timerId,
        ttlMs: minutesToTtlMs(lockMinuted),
        ...(ownerToken !== undefined ? { ownerToken } : {})
      },
      tx
    });
  }

  /**
   * 尝试获取指定 `timerId` 的互斥锁，有效期为 `lockMinuted` 分钟。
   * 仅当锁当前未被活跃占用（不存在或已过期）时返回 `true`；已持有未过期锁时返回 `false`。
   */
  async acquireLock({
    timerId,
    lockMinuted,
    ownerToken,
    tx
  }: {
    timerId: string;
    lockMinuted: number;
    ownerToken?: string;
    tx?: DbSession;
  }): Promise<boolean> {
    const acquired = await this.acquireLease({
      timerId,
      lockMinuted,
      ...(ownerToken !== undefined ? { ownerToken } : {}),
      tx
    });
    return acquired !== null;
  }

  /** 仅当 `timerId` 与本次持有的 `ownerToken` 同时匹配时原子释放锁，防止超时接管后误删新持有者的锁。 */
  async releaseLock({
    timerId,
    ownerToken,
    tx
  }: {
    timerId: string;
    ownerToken: string;
    tx?: DbSession;
  }): Promise<number> {
    if (timerId.length === 0 || ownerToken.length === 0) {
      return 0;
    }

    return this.timerLockRepo.releaseByOwner({ timerId, ownerToken, tx });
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

  /**
   * 主动删除指定 `timerId` 的定时锁：
   * - 传入 `ownerToken` 时按持有凭据原子核对释放（fail-closed，空字符串直接返回 `0`）；
   * - 未传 `ownerToken` 时无条件按 `timerId` 强制删锁，仅用于运维/管理场景强制解锁及兼容历史无凭据调用入口，
   *   业务侧常规释放请统一调用 `releaseLock` 或显式传入 `ownerToken`。
   */
  async deleteLock({
    timerId,
    ownerToken,
    tx
  }: {
    timerId: string;
    ownerToken?: string;
    tx?: DbSession;
  }): Promise<number> {
    if (timerId.length === 0) {
      return 0;
    }

    if (ownerToken !== undefined) {
      return this.releaseLock({ timerId, ownerToken, tx });
    }

    return this.timerLockRepo.deleteByTimerId({ timerId, tx });
  }

  /** 分批删除 `expiredTime <= before` 的过期锁（省略 `before` 时使用数据库服务端时钟，供 Phase 2 定时物理回收复用）。 */
  async deleteExpiredLocks({
    before,
    limit = DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT,
    tx
  }: {
    before?: Date;
    limit?: number;
    tx?: DbSession;
  } = {}): Promise<number> {
    return this.timerLockRepo.deleteExpiredBefore({
      ...(before !== undefined ? { before } : {}),
      limit,
      tx
    });
  }
}

export const timerLockService = new TimerLockService();
