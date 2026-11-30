import { injectRepo } from '@fastgpt/dal/db/container';
import { CountLimitRepoToken } from '@fastgpt/dal/db/repos/countLimit/repo';
import {
  COUNT_LIMIT_TTL_MS,
  DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT,
  type CountLimitRepository
} from '@fastgpt/dal/db/repos/countLimit/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { CountLimitConfig } from './const';
import type { CountLimitTypeEnum } from './type';

export type CountLimitServiceDeps = {
  countLimitRepo?: CountLimitRepository;
  ttlMs?: number;
};

export type CountLimitIncrementResult = {
  maxCount: number;
  nowCount: number;
  remain: number;
};

/**
 * 系统计数限制领域服务。
 * 封装基于数据库服务端时钟的仓储原子递增（含 30 天内联滑动窗口重置）、按团队批量清理及有界过期清理。
 */
export class CountLimitService {
  private readonly countLimitRepo: CountLimitRepository;
  private readonly ttlMs: number;

  constructor(deps: CountLimitServiceDeps = {}) {
    this.countLimitRepo = deps.countLimitRepo ?? injectRepo(CountLimitRepoToken);
    this.ttlMs = deps.ttlMs ?? COUNT_LIMIT_TTL_MS;
  }

  /**
   * 尝试递增指定 `(type, key)` 的窗口计数：
   * - 未超过配置上限且未过期时原子累加 `update` 并返回最新余量；
   * - 超过 30 天滑动窗口（按数据库服务端时钟 `createTime <= dbNow - ttlMs`）时原地重置计数并重新起算窗口；
   * - 已达上限时返回 `null`。
   */
  async tryIncrement({
    type,
    key,
    update,
    tx
  }: {
    type: CountLimitTypeEnum;
    key: string;
    update: number;
    tx?: DbSession;
  }): Promise<CountLimitIncrementResult | null> {
    const maxCount = CountLimitConfig[type].maxCount;
    const updated = await this.countLimitRepo.tryIncrement({
      data: {
        type,
        key,
        delta: update,
        maxCount,
        ttlMs: this.ttlMs
      },
      tx
    });
    if (updated === null) {
      return null;
    }

    return {
      maxCount,
      nowCount: updated.count,
      remain: maxCount - updated.count
    };
  }

  /** 按原始 `teamId` 清理对应实体关联的全部计数限制记录（兼容清理历史纯空白 key，空串安全跳过返回 `0`）。 */
  async cleanTeamLimits({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<number> {
    if (teamId.length === 0) {
      return 0;
    }

    return this.countLimitRepo.deleteByKey({
      key: teamId,
      tx
    });
  }

  /** 分批删除超过保留窗口的过期计数记录（省略 `before` 时使用数据库服务端时钟）。 */
  async deleteExpiredLimits({
    before,
    limit = DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT,
    tx
  }: {
    before?: Date;
    limit?: number;
    tx?: DbSession;
  } = {}): Promise<number> {
    return this.countLimitRepo.deleteExpiredBefore({
      before,
      ...(before === undefined ? { ttlMs: this.ttlMs } : {}),
      limit,
      tx
    });
  }
}

export const countLimitService = new CountLimitService();
