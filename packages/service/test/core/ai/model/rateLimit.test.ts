import '@test/mocks/common/redis';
import { randomUUID } from 'node:crypto';
import { asRedisLogicalKey, redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { teamQpmCache } from '@fastgpt/dal/redis/caches/teamQpm';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { isNonRetryableModelError } from '@fastgpt/global/common/error/model';
import { resolveSystemInstanceConfig } from '@fastgpt/global/common/system/config/schema';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import type {
  TeamSubscriptionDTO,
  TeamSubscriptionRepository
} from '@fastgpt/dal/db/repos/teamSubscription/repo.type';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => vi.resetModules());

const fixture = vi.hoisted(() => ({
  plans: new Map<string, TeamSubscriptionDTO[]>(),
  reads: vi.fn(),
  created: vi.fn()
}));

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
      findByTeamAndStandardLevel: async ({ teamId, level }) =>
        (fixture.plans.get(teamId) ?? []).find((plan) => plan.currentSubLevel === level) ?? null,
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

import { isModelRequestError } from '@fastgpt/service/core/ai/error';
import { assertTeamModelRuntimeLimit } from '@fastgpt/service/core/ai/model/rateLimit';
import { teamQPM } from '@fastgpt/service/support/wallet/sub/utils';

const basePlanTemplate = {
  price: 0,
  totalPoints: 100,
  maxTeamMember: 1,
  maxAppAmount: 1,
  maxDatasetAmount: 1,
  maxDatasetSize: 1,
  chatHistoryStoreDuration: 1,
  requestsPerMinute: 30
};

const ownedTeams: string[] = [];
const newTeam = () => {
  const teamId = randomUUID().replace(/-/g, '').slice(0, 24);
  ownedTeams.push(teamId);
  return teamId;
};

const makeTeamModel = (teamId: string, model = 'gpt-4o-mini') => ({
  scope: ModelScopeEnum.team,
  teamId,
  model
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
  vi.clearAllMocks();
  fixture.plans.clear();
  vi.stubGlobal('systemInstanceConfig', resolveSystemInstanceConfig({}));
});

afterEach(async () => {
  for (const teamId of ownedTeams.splice(0)) {
    await teamQPM.clearTeamQPMLimitCache(teamId);
    for (const key of [
      `rate-limit:team:model-qpm:team:${teamId}`,
      `cache:team_point_total:${teamId}`,
      `cache:team_point_surplus:${teamId}`
    ]) {
      await redisCacheAdapter.delete(asRedisLogicalKey(key));
    }
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('assertTeamModelRuntimeLimit', () => {
  it('skips system models, user OpenAI keys, and instances without commercial plans', async () => {
    const teamId = newTeam();
    global.systemInstanceConfig!.commercial.subPlans = {
      standard: {
        free: { ...basePlanTemplate, teamModelRequestsPerMinute: 0 }
      }
    };

    await expect(
      assertTeamModelRuntimeLimit({
        model: { scope: ModelScopeEnum.system, teamId, model: 'gpt-4o' }
      })
    ).resolves.toBeUndefined();
    await expect(
      assertTeamModelRuntimeLimit({
        model: makeTeamModel(teamId),
        userKey: { key: 'sk-user-key', baseUrl: '' }
      })
    ).resolves.toBeUndefined();
    expect(fixture.reads).not.toHaveBeenCalled();

    global.systemInstanceConfig!.commercial.subPlans = undefined;
    await expect(
      assertTeamModelRuntimeLimit({ model: makeTeamModel(teamId) })
    ).resolves.toBeUndefined();
    expect(await teamQpmCache.getCachedTeamModelLimit(teamId)).toBeNull();
  });

  it('rejects team models with non-retryable 403 when commercial plans leave teamModelRequestsPerMinute unset or 0', async () => {
    for (const configuredLimit of [undefined, 0]) {
      const teamId = newTeam();
      global.systemInstanceConfig!.commercial.subPlans = {
        standard: {
          free: {
            ...basePlanTemplate,
            ...(configuredLimit !== undefined
              ? { teamModelRequestsPerMinute: configuredLimit }
              : {})
          }
        }
      };

      const err = await assertTeamModelRuntimeLimit({ model: makeTeamModel(teamId) }).catch(
        (e: unknown) => e
      );
      expect(isModelRequestError(err)).toBe(true);
      expect(err).toMatchObject({
        message: ModelErrEnum.teamModelNotSupport,
        errorCode: ModelErrEnum.teamModelNotSupport,
        category: 'permissionDenied',
        retryable: false,
        upstreamStatus: 403
      });
      expect(isNonRetryableModelError(err)).toBe(true);
      expect(await teamQpmCache.getCachedTeamModelLimit(teamId)).toBe(0);
    }
  });

  it('enforces team-scoped 60s QPM with case normalization, team isolation, and window recovery', async () => {
    const teamA = newTeam();
    const teamB = newTeam();
    global.systemInstanceConfig!.commercial.subPlans = {
      standard: {
        free: { ...basePlanTemplate, teamModelRequestsPerMinute: 2 }
      }
    };

    await expect(
      assertTeamModelRuntimeLimit({ model: makeTeamModel(teamA, 'llm-a') })
    ).resolves.toBeUndefined();
    await expect(
      assertTeamModelRuntimeLimit({ model: makeTeamModel(teamA.toUpperCase(), 'embed-a') })
    ).resolves.toBeUndefined();

    const rateErr = await assertTeamModelRuntimeLimit({
      model: makeTeamModel(teamA, 'rerank-a')
    }).catch((e: unknown) => e);
    expect(isModelRequestError(rateErr)).toBe(true);
    expect(rateErr).toMatchObject({
      message: ModelErrEnum.rateLimited,
      errorCode: ModelErrEnum.rateLimited,
      category: 'rateLimited',
      retryable: true,
      upstreamStatus: 429
    });
    expect(isNonRetryableModelError(rateErr)).toBe(false);
    expect((rateErr as { retryAfterMs?: number }).retryAfterMs).toBeGreaterThanOrEqual(1000);

    // 另一团队配额完全独立。
    await expect(
      assertTeamModelRuntimeLimit({ model: makeTeamModel(teamB, 'llm-b') })
    ).resolves.toBeUndefined();

    // 窗口未过期前仍拒绝，推进 60s 后恢复放行。
    vi.setSystemTime(Date.now() + 59_000);
    await expect(
      assertTeamModelRuntimeLimit({ model: makeTeamModel(teamA) })
    ).rejects.toMatchObject({ errorCode: ModelErrEnum.rateLimited });

    vi.setSystemTime(Date.now() + 1001);
    await expect(
      assertTeamModelRuntimeLimit({ model: makeTeamModel(teamA) })
    ).resolves.toBeUndefined();
  });

  it('fails open when Redis rate-limit counter fails', async () => {
    const teamId = newTeam();
    global.systemInstanceConfig!.commercial.subPlans = {
      standard: {
        free: { ...basePlanTemplate, teamModelRequestsPerMinute: 1 }
      }
    };
    const spy = vi
      .spyOn(redisCacheAdapter, 'consumeFixedWindow')
      .mockRejectedValueOnce(new Error('Redis down'));
    try {
      await expect(
        assertTeamModelRuntimeLimit({ model: makeTeamModel(teamId) })
      ).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});
