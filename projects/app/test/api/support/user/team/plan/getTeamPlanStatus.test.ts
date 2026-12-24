import { injectRepo } from '@fastgpt/dal/db/container';
import type { TeamMemberRepository } from '@fastgpt/dal/db/repos/teamMember/repo.type';
import { TeamSubscriptionRepoToken } from '@fastgpt/dal/db/repos/teamSubscription/repo';
import type { TeamSubscriptionRepository } from '@fastgpt/dal/db/repos/teamSubscription/repo.type';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type {
  GetTeamPlanStatusResponse,
  GetTeamPlanEntitlementsResponse
} from '@fastgpt/global/openapi/support/user/team/api';
import { insertAppDoc, insertAppDocs } from '@test/utils/appFixture';
import { StandardSubLevelEnum, SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { getFakeUsers, getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { configureAgentQuota } from '../../../../core/app/quotaTestUtils';

vi.hoisted(() => vi.resetModules());

const { teamSubRepoOverrides, teamMemberRepoOverrides } = vi.hoisted(() => ({
  teamSubRepoOverrides: {} as Partial<TeamSubscriptionRepository>,
  teamMemberRepoOverrides: {} as Partial<TeamMemberRepository>
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withSub = createDalRepoContainerMock({
    actual,
    tokenName: 'TeamSubscriptionRepository',
    overrides: teamSubRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withSub,
    tokenName: 'TeamMemberRepository',
    overrides: teamMemberRepoOverrides
  });
});

import getTeamPlanStatusHandler from '@/pages/api/support/user/team/plan/getTeamPlanStatus';

afterEach(() => {
  resetDalRepoOverrides(teamSubRepoOverrides);
  resetDalRepoOverrides(teamMemberRepoOverrides);
  vi.restoreAllMocks();
});

describe('getTeamPlanStatus', () => {
  it('reports the real Agent count above quota, includes chatAgent, and excludes tools and folders', async () => {
    configureAgentQuota();
    const { owner } = await getFakeUsers(0);
    const otherTeamUser = await getUser('other team');
    await insertAppDocs([
      ...Array.from({ length: 10 }, () => ({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'simple Agent',
        type: AppTypeEnum.simple
      })),
      ...[
        AppTypeEnum.chatAgent,
        AppTypeEnum.workflow,
        AppTypeEnum.workflowTool,
        AppTypeEnum.mcpToolSet,
        AppTypeEnum.httpToolSet,
        AppTypeEnum.folder,
        AppTypeEnum.toolFolder,
        AppTypeEnum.httpPlugin,
        AppTypeEnum.hidden
      ].map((type) => ({ teamId: owner.teamId, tmbId: owner.tmbId, name: type, type })),
      {
        teamId: otherTeamUser.teamId,
        tmbId: otherTeamUser.tmbId,
        name: 'other team Agent',
        type: AppTypeEnum.chatAgent
      }
    ]);

    const readUsage = () =>
      Call<Record<string, never>, Record<string, never>, GetTeamPlanStatusResponse>(
        getTeamPlanStatusHandler,
        { auth: owner }
      );
    const initialUsage = await readUsage();
    expect(initialUsage.code).toBe(200);
    expect(initialUsage.data?.standard?.maxAppAmount).toBe(10);
    expect(initialUsage.data?.usedAppAmount).toBe(12);

    await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'legacy extra Agent',
      type: AppTypeEnum.chatAgent
    });
    expect((await readUsage()).data?.usedAppAmount).toBe(13);
  });

  it('returns an unknown subscription with its own overrides and the missing free limits', async () => {
    configureAgentQuota();
    const { owner } = await getFakeUsers(0);
    teamSubRepoOverrides.listByTeam = vi.fn().mockResolvedValue([
      {
        _id: '507f1f77bcf86cd799439012',
        teamId: owner.teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: 'unknown',
        expiredTime: new Date('2099-01-01'),
        maxTeamMember: 0,
        maxApp: null,
        totalPoints: 1200,
        surplusPoints: 900
      }
    ]);
    const legacy = await Call(getTeamPlanStatusHandler, { auth: owner });
    expect(legacy.data).toMatchObject({
      standard: { currentSubLevel: 'free', nextSubLevel: 'free', maxTeamMember: 0 },
      totalPoints: 1200,
      usedPoints: 300
    });
    const result = await Call<
      Record<string, never>,
      { levelFormat: 'extended' },
      GetTeamPlanStatusResponse
    >(getTeamPlanStatusHandler, { auth: owner, query: { levelFormat: 'extended' } });
    expect(result.code).toBe(200);
    expect(result.data?.standard?.startTime).toBeUndefined();
    expect(result.data).toMatchObject({
      standard: {
        currentSubLevel: 'unknown',
        nextSubLevel: 'unknown',
        maxTeamMember: 0,
        maxAppAmount: 10
      },
      totalPoints: 1200,
      usedPoints: 300
    });
  });

  it('reads an explicit entitlement override without plan configuration or resource statistics', async () => {
    const { owner } = await getFakeUsers(0);
    const originalPlans = getSystemInstanceConfig().commercial.subPlans;
    await injectRepo(TeamSubscriptionRepoToken).create({
      data: {
        teamId: owner.teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.custom,
        expiredTime: new Date('2099-01-01'),
        canHideShareBrandOverride: true
      }
    });
    const count = vi.fn(() => {
      throw new Error('resource statistics unavailable');
    });
    teamMemberRepoOverrides.countByTeam = count;
    try {
      getSystemInstanceConfig().commercial.subPlans = undefined;
      const result = await Call<
        Record<string, never>,
        { scope: 'entitlements' },
        GetTeamPlanEntitlementsResponse
      >(getTeamPlanStatusHandler, { auth: owner, query: { scope: 'entitlements' } });
      expect(result.code).toBe(200);
      expect(result.data).toEqual({
        scope: 'entitlements',
        canHideShareBrand: true,
        canUseTeamModel: true
      });
      expect(count).not.toHaveBeenCalled();

      // 商业套餐仅保留 free（配额 60）而团队持有已缺失模板的 custom 订阅时，必须返回 canUseTeamModel: false。
      getSystemInstanceConfig().commercial.subPlans = {
        standard: {
          free: {
            price: 0,
            totalPoints: 100,
            maxTeamMember: 5,
            maxAppAmount: 10,
            maxDatasetAmount: 10,
            maxDatasetSize: 100,
            chatHistoryStoreDuration: 30,
            teamModelRequestsPerMinute: 60
          }
        }
      };
      const missingTemplateRes = await Call<
        Record<string, never>,
        { scope: 'entitlements' },
        GetTeamPlanEntitlementsResponse
      >(getTeamPlanStatusHandler, { auth: owner, query: { scope: 'entitlements' } });
      expect(missingTemplateRes.code).toBe(200);
      expect(missingTemplateRes.data).toEqual({
        scope: 'entitlements',
        canHideShareBrand: true,
        canUseTeamModel: false
      });
    } finally {
      getSystemInstanceConfig().commercial.subPlans = originalPlans;
    }
  });

  it('does not treat an entitlement database failure as a missing entitlement', async () => {
    const { owner } = await getFakeUsers(0);
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockRejectedValueOnce(new Error('entitlement database unavailable'));
    const result = await Call(getTeamPlanStatusHandler, {
      auth: owner,
      query: { scope: 'entitlements' }
    });
    expect(result.code).not.toBe(200);
  });

  it('rejects an unsupported scope', async () => {
    const { owner } = await getFakeUsers(0);
    const result = await Call(getTeamPlanStatusHandler, {
      auth: owner,
      query: { scope: 'unknown' }
    });
    expect(result.code).not.toBe(200);
  });

  it('requires authentication for entitlement requests', async () => {
    const result = await Call(getTeamPlanStatusHandler, { query: { scope: 'entitlements' } });
    expect(result.code).not.toBe(200);
  });
});
