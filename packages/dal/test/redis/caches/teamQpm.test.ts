import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StandardSubLevelEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { TeamQpmCache } from '@fastgpt/dal/redis/caches';

describe('TeamQpmCache', () => {
  const redis = {
    delete: vi.fn(),
    get: vi.fn(),
    set: vi.fn()
  } as any;
  const cache = new TeamQpmCache({ redis });

  beforeEach(() => {
    vi.clearAllMocks();
    redis.get.mockResolvedValue(null);
    redis.set.mockResolvedValue(undefined);
    redis.delete.mockResolvedValue(false);
  });

  it('reads a valid cached integer and preserves the logical key', async () => {
    redis.get.mockResolvedValue('120');

    await expect(cache.getCachedLimit('team-1')).resolves.toBe(120);
    expect(redis.get).toHaveBeenCalledWith('cache:team_qpm_limit:team-1');
  });

  it.each([null, '', '0', '-1', '1.5', 'not-a-number', String(Number.MAX_SAFE_INTEGER + 1)])(
    'treats malformed cached value %s as a miss',
    async (value) => {
      redis.get.mockResolvedValue(value);

      await expect(cache.getCachedLimit('team-1')).resolves.toBeNull();
    }
  );

  it('writes a positive limit with the historical one-hour TTL', async () => {
    await expect(cache.setCachedLimit({ teamId: 'team-1', limit: 120 })).resolves.toBeUndefined();
    expect(redis.set).toHaveBeenCalledWith({
      key: 'cache:team_qpm_limit:team-1',
      value: '120',
      ttlMs: 3_600_000
    });
  });

  it.each([0, -1, 1.5, '120'])('rejects invalid limits before writing %s', async (limit) => {
    await expect(
      cache.setCachedLimit({ teamId: 'team-1', limit: limit as any })
    ).rejects.toMatchObject({
      code: 'REDIS_INVALID_ARGUMENT',
      operation: 'teamQpm.set'
    });
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('deletes the historical cache key', async () => {
    await expect(cache.clearCachedLimit('team-1')).resolves.toBeUndefined();
    expect(redis.delete).toHaveBeenCalledWith('cache:team_qpm_limit:team-1');
  });

  it('propagates Redis cache failures', async () => {
    const error = new Error('redis down');
    redis.get.mockRejectedValue(error);

    await expect(cache.getCachedLimit('team-1')).rejects.toBe(error);
  });

  it('caches team model plan level and override (null/0/positive) under cache:team_model_qpm_limit:<teamId>', async () => {
    redis.get
      .mockResolvedValueOnce(JSON.stringify({ level: StandardSubLevelEnum.free, override: null }))
      .mockResolvedValueOnce(JSON.stringify({ level: StandardSubLevelEnum.basic, override: 0 }))
      .mockResolvedValueOnce(JSON.stringify({ level: StandardSubLevelEnum.basic, override: 90 }));

    await expect(cache.getCachedTeamModelPlan('team-1')).resolves.toEqual({
      level: StandardSubLevelEnum.free,
      override: null
    });
    await expect(cache.getCachedTeamModelPlan('team-1')).resolves.toEqual({
      level: StandardSubLevelEnum.basic,
      override: 0
    });
    await expect(cache.getCachedTeamModelPlan('team-1')).resolves.toEqual({
      level: StandardSubLevelEnum.basic,
      override: 90
    });
    expect(redis.get).toHaveBeenCalledWith('cache:team_model_qpm_limit:team-1');

    await expect(
      cache.setCachedTeamModelPlan({
        teamId: 'team-1',
        level: StandardSubLevelEnum.basic,
        override: 0
      })
    ).resolves.toBeUndefined();
    expect(redis.set).toHaveBeenCalledWith({
      key: 'cache:team_model_qpm_limit:team-1',
      value: JSON.stringify({ level: StandardSubLevelEnum.basic, override: 0 }),
      ttlMs: 3_600_000
    });

    await expect(cache.clearCachedTeamModelLimit('team-1')).resolves.toBeUndefined();
    expect(redis.delete).toHaveBeenCalledWith('cache:team_model_qpm_limit:team-1');
  });

  it.each([
    null,
    '',
    '0',
    '90',
    'not-json',
    '{}',
    JSON.stringify({ level: 'unknown', override: null }),
    JSON.stringify({ level: StandardSubLevelEnum.free, override: -1 }),
    JSON.stringify({ level: StandardSubLevelEnum.free, override: 1.5 }),
    JSON.stringify({
      level: StandardSubLevelEnum.free,
      override: Number.MAX_SAFE_INTEGER + 1
    })
  ])('treats legacy numeric or malformed cached team model value %s as a miss', async (value) => {
    redis.get.mockResolvedValue(value);

    await expect(cache.getCachedTeamModelPlan('team-1')).resolves.toBeNull();
  });

  it.each([
    { level: 'unknown', override: null },
    { level: StandardSubLevelEnum.basic, override: -1 },
    { level: StandardSubLevelEnum.basic, override: 1.5 },
    { level: StandardSubLevelEnum.basic, override: '60' }
  ])('rejects invalid team model plan cache payload %j before writing', async (payload) => {
    await expect(
      cache.setCachedTeamModelPlan({
        teamId: 'team-1',
        level: payload.level as any,
        override: payload.override as any
      })
    ).rejects.toMatchObject({
      code: 'REDIS_INVALID_ARGUMENT',
      operation: 'teamModelQpm.set'
    });
    expect(redis.set).not.toHaveBeenCalled();
  });
});
