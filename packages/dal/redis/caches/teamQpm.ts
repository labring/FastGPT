import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import {
  asRedisLogicalKey,
  redisCacheAdapter,
  RedisInvalidArgumentError,
  type RedisCacheAdapter
} from '../adapter';
import { NonNegativeSafeIntegerSchema, PositiveSafeIntegerSchema } from '../runtime/schema';
import { z } from 'zod';

const TEAM_QPM_CACHE_TTL_MS = 60 * 60 * 1000;
const TEAM_QPM_KEY_PREFIX = 'cache:team_qpm_limit:';
const TEAM_MODEL_QPM_KEY_PREFIX = 'cache:team_model_qpm_limit:';
const TeamQpmCacheValueSchema = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(PositiveSafeIntegerSchema);
const TeamModelQpmCacheValueSchema = z
  .string()
  .regex(/^(0|[1-9]\d*)$/)
  .transform(Number)
  .pipe(NonNegativeSafeIntegerSchema);

export type TeamQpmCacheOptions = {
  redis?: RedisCacheAdapter;
};

/**
 * Team QPM 配置 Cache。
 *
 * 只拥有 Redis cache key、字符串 codec、TTL 和清理语义；套餐回源与默认值由 wallet service
 * 决定。损坏缓存按 miss 处理，避免把 NaN 当成“不限流”。
 * 团队模型 QPM 允许缓存 `0`（表示当前套餐不支持使用团队模型），与缓存未命中（`null`）区分。
 */
export class TeamQpmCache {
  private readonly redis: RedisCacheAdapter;

  constructor({ redis = redisCacheAdapter }: TeamQpmCacheOptions = {}) {
    this.redis = redis;
  }

  private getKey = (teamId: string) =>
    asRedisLogicalKey(`${TEAM_QPM_KEY_PREFIX}${normalizeEntityId(String(teamId))}`);

  private getTeamModelKey = (teamId: string) =>
    asRedisLogicalKey(`${TEAM_MODEL_QPM_KEY_PREFIX}${normalizeEntityId(String(teamId))}`);

  async getCachedLimit(teamId: string): Promise<number | null> {
    const cached = await this.redis.get(this.getKey(teamId));
    if (cached === null) return null;

    const parsed = TeamQpmCacheValueSchema.safeParse(cached);
    return parsed.success ? parsed.data : null;
  }

  async setCachedLimit({ teamId, limit }: { teamId: string; limit: number }) {
    const parsedLimit = PositiveSafeIntegerSchema.safeParse(limit);
    if (!parsedLimit.success) {
      throw new RedisInvalidArgumentError({
        operation: 'teamQpm.set',
        message: 'limit must be a positive safe integer'
      });
    }

    await this.redis.set({
      key: this.getKey(teamId),
      value: String(parsedLimit.data),
      ttlMs: TEAM_QPM_CACHE_TTL_MS
    });
  }

  async clearCachedLimit(teamId: string) {
    await this.redis.delete(this.getKey(teamId));
  }

  async getCachedTeamModelLimit(teamId: string): Promise<number | null> {
    const cached = await this.redis.get(this.getTeamModelKey(teamId));
    if (cached === null) return null;

    const parsed = TeamModelQpmCacheValueSchema.safeParse(cached);
    return parsed.success ? parsed.data : null;
  }

  async setCachedTeamModelLimit({ teamId, limit }: { teamId: string; limit: number }) {
    const parsedLimit = NonNegativeSafeIntegerSchema.safeParse(limit);
    if (!parsedLimit.success) {
      throw new RedisInvalidArgumentError({
        operation: 'teamModelQpm.set',
        message: 'limit must be a non-negative safe integer'
      });
    }

    await this.redis.set({
      key: this.getTeamModelKey(teamId),
      value: String(parsedLimit.data),
      ttlMs: TEAM_QPM_CACHE_TTL_MS
    });
  }

  async clearCachedTeamModelLimit(teamId: string) {
    await this.redis.delete(this.getTeamModelKey(teamId));
  }
}

export const teamQpmCache = new TeamQpmCache();
