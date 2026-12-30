import '@test/mocks/common/redis';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveSystemInstanceConfig } from '@fastgpt/global/common/system/config/schema';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { asRedisLogicalKey, redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { teamQpmCache } from '@fastgpt/dal/redis/caches/teamQpm';

import type {
  TeamSubscriptionDTO,
  TeamSubscriptionRepository
} from '@fastgpt/dal/db/repos/teamSubscription/repo.type';

// 全局 setup 会预加载钱包模块；保持真实消费者，同时让其依赖重新绑定到本文件的内存仓储。
vi.hoisted(() => vi.resetModules());

const fixture = vi.hoisted(() => ({
  plans: new Map<string, TeamSubscriptionDTO[]>(),
  created: vi.fn(),
  reads: vi.fn()
}));
// Cache 默认在构造时捕获 Date.now；显式使用其时钟注入口对齐后续 fake Date，不替换计数/决策。
vi.mock('@fastgpt/dal/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/redis/caches')>();
  return { ...actual, rateLimitCache: new actual.RateLimitCache({ now: () => Date.now() }) };
});
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [
    { createDalRepoContainerMock },
    { TeamSubscriptionStandardLevelSchema, TeamSubscriptionTypeSchema },
    { optionalFallbackEnum },
    { SubModeEnum },
    { createEntityId: genEntityId },
    actual
  ] = await Promise.all([
    import('../../../utils/dalRepoMock'),
    import('@fastgpt/dal/db/repos/teamSubscription/repo.type'),
    import('@fastgpt/global/common/zod/enum'),
    import('@fastgpt/global/support/wallet/sub/constants'),
    import('@fastgpt/global/common/string/entityId'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const optionalSubModeSchema = optionalFallbackEnum(SubModeEnum);
  return createDalRepoContainerMock<Partial<TeamSubscriptionRepository>>({
    actual,
    tokenName: 'TeamSubscriptionRepository',
    overrides: {
      listByTeam: async ({ teamId }) => {
        fixture.reads(teamId);
        return fixture.plans.get(teamId) ?? [];
      },
      findByTeamAndStandardLevel: async () => null,
      create: async ({ data }) => {
        const currentMode = optionalSubModeSchema.parse(data.currentMode);
        const nextMode = optionalSubModeSchema.parse(data.nextMode);
        const currentSubLevel = TeamSubscriptionStandardLevelSchema.optional().parse(
          data.currentSubLevel
        );
        const nextSubLevel = TeamSubscriptionStandardLevelSchema.optional().parse(
          data.nextSubLevel
        );
        const created: TeamSubscriptionDTO = {
          _id: data._id ?? genEntityId(),
          teamId: data.teamId,
          type: TeamSubscriptionTypeSchema.parse(data.type),
          startTime: data.startTime ?? new Date(),
          expiredTime: data.expiredTime,
          ...(currentMode !== undefined ? { currentMode } : {}),
          ...(nextMode !== undefined ? { nextMode } : {}),
          ...(currentSubLevel !== undefined ? { currentSubLevel } : {}),
          ...(nextSubLevel !== undefined ? { nextSubLevel } : {}),
          ...(data.totalPoints !== undefined ? { totalPoints: data.totalPoints } : {}),
          ...(data.surplusPoints !== undefined ? { surplusPoints: data.surplusPoints } : {})
        };
        fixture.plans.set(data.teamId, [...(fixture.plans.get(data.teamId) ?? []), created]);
        fixture.created(data.teamId);
        return created;
      }
    }
  });
});
vi.mock('@fastgpt/service/common/response', () => ({ jsonRes: vi.fn() }));

import { getWorkflowFileLimits } from '@fastgpt/service/core/workflow/utils/fileLimits';
import { getTeamFileSizeLimitBytes } from '@fastgpt/service/support/permission/fileLimit';
import { getTeamPlanStatus, teamQPM } from '@fastgpt/service/support/wallet/sub/utils';
import {
  assertTeamFrequencyLimit,
  LimitTypeEnum
} from '@fastgpt/service/common/api/frequencyLimit';

const ownedTeams: string[] = [];
const newTeam = () => {
  const teamId = `qpm-owned-${randomUUID()}`;
  ownedTeams.push(teamId);
  return teamId;
};
const consume = (teamId: string) => assertTeamFrequencyLimit({ teamId, type: LimitTypeEnum.chat });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
  vi.clearAllMocks();
  fixture.plans.clear();
  vi.stubGlobal('systemInstanceConfig', resolveSystemInstanceConfig({}));
});
afterEach(async () => {
  // 只删本文件 nonce team 的内存键，不清理共享测试 Redis 的其他业务数据。
  for (const teamId of ownedTeams.splice(0)) {
    await teamQPM.clearTeamQPMLimitCache(teamId);
    for (const key of [
      `rate-limit:team:chat-qpm:team:${teamId}`,
      `cache:team_point_total:${teamId}`,
      `cache:team_point_surplus:${teamId}`
    ])
      await redisCacheAdapter.delete(asRedisLogicalKey(key));
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('chat maxQpm runtime fallback and actual limiter consumption', () => {
  it('reads A/B fallback on cache misses without effective plans and enforces N/N+1 in one 60-second window', async () => {
    const snapshot = global.systemInstanceConfig!;
    snapshot.commercial.subPlans = undefined;
    const uncached = newTeam();
    for (const limit of [2, 3]) {
      snapshot.performance.chat.maxQpm = limit;
      expect(await teamQpmCache.getCachedLimit(uncached)).toBeNull();
      expect(await teamQPM.getTeamQPMLimit(uncached)).toBe(limit);
      expect(await teamQpmCache.getCachedLimit(uncached)).toBeNull();
      const teamId = newTeam();
      for (let count = 1; count <= limit; count++)
        expect(await consume(teamId)).toMatchObject({ limit, remaining: limit - count });
      await expect(consume(teamId)).rejects.toMatchObject({ message: ERROR_ENUM.tooManyRequest });
      const beforeReset = Date.now();
      vi.setSystemTime(beforeReset + 1000);
      await expect(consume(teamId)).rejects.toMatchObject({ message: ERROR_ENUM.tooManyRequest });
      vi.setSystemTime(beforeReset + 60_001);
      expect(await consume(teamId)).toMatchObject({
        limit,
        remaining: limit - 1,
        resetAt: Date.now() + 60_000
      });
    }
    expect(fixture.reads).not.toHaveBeenCalled();
    expect(fixture.created).not.toHaveBeenCalled();
  });

  it('skips subscription access for chat and files until a full plan is requested', async () => {
    const snapshot = global.systemInstanceConfig!;
    snapshot.commercial.subPlans = {};
    snapshot.performance.chat.maxQpm = 10;
    snapshot.resource.uploadFileMaxAmount = 6;
    snapshot.resource.uploadFileMaxSize = 37;
    const teamId = newTeam();

    for (let i = 1; i <= 10; i++) {
      expect(await consume(teamId)).toMatchObject({ limit: 10, remaining: 10 - i });
      expect(await getWorkflowFileLimits({ teamId })).toEqual({
        maxFileAmount: 6,
        maxBytesPerFile: 37 * 1024 ** 2
      });
    }
    expect(await getTeamFileSizeLimitBytes({ teamId })).toBe(37 * 1024 ** 2);
    expect(fixture.reads).not.toHaveBeenCalled();
    expect(fixture.created).not.toHaveBeenCalled();

    await getTeamPlanStatus({ teamId });
    expect(fixture.created).toHaveBeenCalledExactlyOnceWith(teamId);
  });

  it('prefers an effective plan and retains its cached quota until explicit invalidation', async () => {
    const snapshot = global.systemInstanceConfig!;
    snapshot.performance.chat.maxQpm = 1;
    snapshot.commercial.subPlans = {
      standard: {
        free: {
          price: 0,
          totalPoints: 100,
          maxTeamMember: 1,
          maxAppAmount: 1,
          maxDatasetAmount: 1,
          maxDatasetSize: 1,
          chatHistoryStoreDuration: 1,
          requestsPerMinute: 4
        }
      }
    };
    const teamId = newTeam();
    expect(await teamQPM.getTeamQPMLimit(teamId)).toBe(4);
    const reads = fixture.reads.mock.calls.length;
    const plansConfig = snapshot.commercial.subPlans;
    snapshot.commercial.subPlans = undefined;
    expect(await teamQPM.getTeamQPMLimit(teamId)).toBe(4);
    snapshot.commercial.subPlans = plansConfig;
    snapshot.commercial.subPlans.standard!.free!.requestsPerMinute = 9;
    expect(await teamQPM.getTeamQPMLimit(teamId)).toBe(4);
    expect(fixture.reads).toHaveBeenCalledTimes(reads);
    await teamQPM.clearTeamQPMLimitCache(teamId);
    expect(await teamQPM.getTeamQPMLimit(teamId)).toBe(9);

    // 团队显式覆盖为 0 时跟随实时系统上限，不能回退到套餐模板。
    const plans = fixture.plans.get(teamId) ?? [];
    fixture.plans.set(
      teamId,
      plans.map((plan) => ({ ...plan, requestsPerMinute: 0 }))
    );
    await teamQPM.clearTeamQPMLimitCache(teamId);
    for (const limit of [2, 0]) {
      snapshot.performance.chat.maxQpm = limit;
      expect(await teamQPM.getTeamQPMLimit(teamId)).toBe(limit);
      expect(await teamQpmCache.getCachedLimit(teamId)).toBeNull();
    }
  });

  it('treats zero fallback as unlimited without incrementing a rate-limit counter', async () => {
    global.systemInstanceConfig!.performance.chat.maxQpm = 0;
    global.systemInstanceConfig!.commercial.subPlans = undefined;
    const teamId = newTeam();
    expect(await consume(teamId)).toEqual({});
    expect(
      await redisCacheAdapter.get(asRedisLogicalKey(`rate-limit:team:chat-qpm:team:${teamId}`))
    ).toBeNull();
  });

  it('resolves team model QPM dynamically against live template switches without scanning team caches', async () => {
    const snapshot = global.systemInstanceConfig!;
    const teamId = newTeam();
    const basePlan = {
      price: 0,
      totalPoints: 100,
      maxTeamMember: 1,
      maxAppAmount: 1,
      maxDatasetAmount: 1,
      maxDatasetSize: 1,
      chatHistoryStoreDuration: 1
    };

    snapshot.commercial.subPlans = undefined;
    expect(await teamQPM.getTeamModelQPMLimit(teamId)).toBeUndefined();
    expect(await teamQpmCache.getCachedTeamModelPlan(teamId)).toBeNull();

    // 预热缓存（模板为 2）：Redis 仅缓存团队订阅侧 { level: 'free', override: null }。
    snapshot.commercial.subPlans = {
      standard: {
        free: { ...basePlan, teamModelRequestsPerMinute: 2 }
      }
    };
    expect(await teamQPM.getTeamModelQPMLimit(teamId)).toBe(2);
    expect(await teamQpmCache.getCachedTeamModelPlan(teamId)).toEqual({
      level: 'free',
      override: null
    });
    const readsAfterWarmup = fixture.reads.mock.calls.length;

    // 模板由 2 改为 0 后无需清缓存，推理侧立即读到 0 且不回源数据库。
    snapshot.commercial.subPlans.standard!.free!.teamModelRequestsPerMinute = 0;
    expect(await teamQPM.getTeamModelQPMLimit(teamId)).toBe(0);
    expect(fixture.reads).toHaveBeenCalledTimes(readsAfterWarmup);

    // 模板反向由 0 改为 120 后同样立即生效且不回源数据库。
    snapshot.commercial.subPlans.standard!.free!.teamModelRequestsPerMinute = 120;
    expect(await teamQPM.getTeamModelQPMLimit(teamId)).toBe(120);
    expect(fixture.reads).toHaveBeenCalledTimes(readsAfterWarmup);

    // 模板移除当前等级后立即降级为 0（与 getTeamPlanStatus 保持一致）。
    delete snapshot.commercial.subPlans.standard!.free;
    expect(await teamQPM.getTeamModelQPMLimit(teamId)).toBe(0);
    expect(fixture.reads).toHaveBeenCalledTimes(readsAfterWarmup);

    // 恢复模板并写入旧版纯数字缓存值，必须按 miss 回源并覆盖为新结构。
    snapshot.commercial.subPlans.standard!.free = { ...basePlan, teamModelRequestsPerMinute: 15 };
    await redisCacheAdapter.set({
      key: asRedisLogicalKey(`cache:team_model_qpm_limit:${teamId}`),
      value: '99',
      ttlMs: 60_000
    });
    expect(await teamQPM.getTeamModelQPMLimit(teamId)).toBe(15);
    expect(fixture.reads.mock.calls.length).toBeGreaterThan(readsAfterWarmup);
    expect(await teamQpmCache.getCachedTeamModelPlan(teamId)).toEqual({
      level: 'free',
      override: null
    });

    // 团队覆盖 0 优先于正数模板；单团队清缓存后立即读到新的团队覆盖。
    const currentPlans = fixture.plans.get(teamId) ?? [];
    fixture.plans.set(
      teamId,
      currentPlans.map((plan) => ({ ...plan, teamModelRequestsPerMinute: 0 }))
    );
    await teamQPM.clearTeamQPMLimitCache(teamId);
    expect(await teamQPM.getTeamModelQPMLimit(teamId)).toBe(0);
    expect(await teamQpmCache.getCachedTeamModelPlan(teamId)).toEqual({
      level: 'free',
      override: 0
    });
  });
});
