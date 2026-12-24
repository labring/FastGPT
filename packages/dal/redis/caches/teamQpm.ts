import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { StandardSubLevelEnum } from '@fastgpt/global/support/wallet/sub/constants';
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
const TeamModelPlanLevelSchema = strictEnum(StandardSubLevelEnum, {
  reason: '团队模型套餐缓存仅接受已知标准套餐等级，未知或旧格式值按 miss 回源'
});
const TeamModelPlanCachePayloadSchema = z.object({
  level: TeamModelPlanLevelSchema,
  override: NonNegativeSafeIntegerSchema.nullable()
});

export type CachedTeamModelPlan = z.infer<typeof TeamModelPlanCachePayloadSchema>;

export type TeamQpmCacheOptions = {
  redis?: RedisCacheAdapter;
};

/**
 * Team QPM 配置 Cache。
 *
 * 只拥有 Redis cache key、字符串 codec、TTL 和清理语义；套餐回源与默认值由 wallet service
 * 决定。损坏缓存按 miss 处理，避免把 NaN 当成“不限流”。
 * 团队模型缓存仅持久化团队订阅侧事实（`level` + `override`），读时结合实时模板解析，
 * 既避免全局模板变更产生滞留脏值，又兼容滚动升级前遗留的纯数字缓存（按 miss 自动回源覆盖）。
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

  async getCachedTeamModelPlan(teamId: string): Promise<CachedTeamModelPlan | null> {
    const cached = await this.redis.get(this.getTeamModelKey(teamId));
    if (cached === null) return null;

    try {
      const parsed = TeamModelPlanCachePayloadSchema.safeParse(JSON.parse(cached));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async setCachedTeamModelPlan({
    teamId,
    level,
    override
  }: {
    teamId: string;
    level: StandardSubLevelEnum;
    override: number | null;
  }) {
    const parsed = TeamModelPlanCachePayloadSchema.safeParse({ level, override });
    if (!parsed.success) {
      throw new RedisInvalidArgumentError({
        operation: 'teamModelQpm.set',
        message:
          'level must be a valid standard plan and override must be null or a non-negative safe integer'
      });
    }

    await this.redis.set({
      key: this.getTeamModelKey(teamId),
      value: JSON.stringify(parsed.data),
      ttlMs: TEAM_QPM_CACHE_TTL_MS
    });
  }

  async clearCachedTeamModelLimit(teamId: string) {
    await this.redis.delete(this.getTeamModelKey(teamId));
  }
}

export const teamQpmCache = new TeamQpmCache();
