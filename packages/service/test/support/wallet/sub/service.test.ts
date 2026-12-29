import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamSubscriptionRepoToken } from '@fastgpt/dal/db/repos/teamSubscription/repo';
import type { TeamSubscriptionRepository } from '@fastgpt/dal/db/repos/teamSubscription/repo.type';
import { FileUploadLimitsSchema, getFileUploadLimits } from '@fastgpt/global/common/file/limit';
import { GetTeamPlanStatusResponseSchema } from '@fastgpt/global/openapi/support/user/team/api';
import { StandardSubLevelEnum, SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { resetDalRepoOverrides } from '../../../utils/dalRepoMock';

vi.hoisted(() => vi.resetModules());

const teamSubRepoOverrides = vi.hoisted(() => ({}) as Partial<TeamSubscriptionRepository>);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('../../../utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'TeamSubscriptionRepository',
    overrides: teamSubRepoOverrides
  });
});

import {
  findActiveTeamStandardPlans,
  getTeamCanHideShareBrand,
  getTeamFileUploadLimits,
  getTeamPlanEntitlements,
  hasPaidTeamSubscription
} from '@fastgpt/service/support/wallet/sub/service';
import { getTeamPlanStatus, teamQPM } from '@fastgpt/service/support/wallet/sub/utils';
import { checkTeamModelPlanPermission } from '@fastgpt/service/support/permission/teamLimit';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';

beforeEach(() => {
  global.systemInstanceConfig = createDefaultInstanceConfig();
});

const teamId = '507f1f77bcf86cd799439011';
const planConfig = {
  price: 99,
  totalPoints: 2000,
  maxTeamMember: 10,
  maxAppAmount: 50,
  maxDatasetAmount: 20,
  maxDatasetSize: 100,
  chatHistoryStoreDuration: 30
};

beforeEach(() => {
  getTestInstanceConfig().commercial.subPlans = {
    standard: {
      basic: { ...planConfig, canHideShareBrand: true },
      advanced: { ...planConfig, canHideShareBrand: true },
      custom: { ...planConfig },
      free: { ...planConfig }
    }
  };
});

afterEach(() => {
  resetDalRepoOverrides(teamSubRepoOverrides);
  vi.restoreAllMocks();
});

describe('findActiveTeamStandardPlans', () => {
  it('reads only the owning team active standard subscriptions from the primary', async () => {
    const repo = injectRepo(TeamSubscriptionRepoToken);
    const active = await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: new Date('2099-01-01')
      }
    });
    await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.advanced,
        expiredTime: new Date('2000-01-01')
      }
    });
    await repo.create({
      data: {
        teamId: '507f1f77bcf86cd799439012',
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: new Date('2099-01-01')
      }
    });
    await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.extraPoints,
        expiredTime: new Date('2099-01-01')
      }
    });

    const listCalls: Array<Parameters<TeamSubscriptionRepository['listByTeam']>[0]> = [];
    const realListByTeam = repo.listByTeam.bind(repo);
    teamSubRepoOverrides.listByTeam = async (params) => {
      listCalls.push(params);
      return realListByTeam(params);
    };

    const result = await findActiveTeamStandardPlans(teamId);

    expect(result.map((plan) => plan._id)).toEqual([active._id]);
    expect(listCalls).toEqual([
      {
        teamId,
        type: SubTypeEnum.standard,
        activeAfter: expect.any(Date),
        useReadReplica: false
      }
    ]);
  });

  it('returns an empty array when the team has no active standard subscription', async () => {
    expect(await findActiveTeamStandardPlans(teamId)).toEqual([]);
  });
});

describe('hasPaidTeamSubscription', () => {
  it('returns false when a team has no subscription records or only a free standard plan', async () => {
    const repo = injectRepo(TeamSubscriptionRepoToken);
    const emptyTeamId = '507f1f77bcf86cd799439021';
    const freeTeamId = '507f1f77bcf86cd799439022';
    await repo.create({
      data: {
        teamId: freeTeamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.free,
        expiredTime: new Date('2099-01-01')
      }
    });

    const paidCalls: Array<Parameters<TeamSubscriptionRepository['hasPaidSubscription']>[0]> = [];
    const realHasPaid = repo.hasPaidSubscription.bind(repo);
    teamSubRepoOverrides.hasPaidSubscription = async (params) => {
      paidCalls.push(params);
      return realHasPaid(params);
    };

    expect(await hasPaidTeamSubscription(emptyTeamId)).toBe(false);
    expect(await hasPaidTeamSubscription(freeTeamId)).toBe(false);
    expect(paidCalls).toEqual([
      { teamId: emptyTeamId, useReadReplica: false },
      { teamId: freeTeamId, useReadReplica: false }
    ]);
  });

  it('returns true for any non-free standard plan or extra resource pack regardless of expiry', async () => {
    const repo = injectRepo(TeamSubscriptionRepoToken);
    const paidTeamId = '507f1f77bcf86cd799439023';
    const extraTeamId = '507f1f77bcf86cd799439024';
    await repo.create({
      data: {
        teamId: paidTeamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: new Date('2000-01-01')
      }
    });
    await repo.create({
      data: {
        teamId: extraTeamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.free,
        expiredTime: new Date('2099-01-01')
      }
    });
    await repo.create({
      data: {
        teamId: extraTeamId,
        type: SubTypeEnum.extraPoints,
        expiredTime: new Date('2000-01-01')
      }
    });

    expect(await hasPaidTeamSubscription(paidTeamId)).toBe(true);
    expect(await hasPaidTeamSubscription(extraTeamId)).toBe(true);
  });
});

describe('getTeamCanHideShareBrand', () => {
  it('uses live configuration instead of a stored entitlement snapshot', async () => {
    const repo = injectRepo(TeamSubscriptionRepoToken);
    const plan = await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: new Date('2099-01-01')
      }
    });
    await connectionMongo.connection
      .collection('team_subscriptions')
      .updateOne({ _id: new Types.ObjectId(plan._id) }, { $set: { canHideShareBrand: false } });

    expect(await getTeamCanHideShareBrand(teamId)).toBe(true);
    getTestInstanceConfig().commercial.subPlans!.standard!.basic!.canHideShareBrand = false;
    expect(await getTeamCanHideShareBrand(teamId)).toBe(false);
  });

  it('reads explicit overrides and resumes following live configuration when cleared', async () => {
    const repo = injectRepo(TeamSubscriptionRepoToken);
    const plan = await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: new Date('2099-01-01'),
        canHideShareBrandOverride: false
      }
    });
    expect(await getTeamCanHideShareBrand(teamId)).toBe(false);

    await repo.updateById({ id: plan._id, data: { canHideShareBrandOverride: true } });
    getTestInstanceConfig().commercial.subPlans!.standard!.basic!.canHideShareBrand = false;
    expect(await getTeamCanHideShareBrand(teamId)).toBe(true);

    await repo.updateById({ id: plan._id, data: { canHideShareBrandOverride: null } });
    expect(await getTeamCanHideShareBrand(teamId)).toBe(false);
    getTestInstanceConfig().commercial.subPlans!.standard!.basic!.canHideShareBrand = true;
    expect(await getTeamCanHideShareBrand(teamId)).toBe(true);
  });

  it.each([StandardSubLevelEnum.custom, StandardSubLevelEnum.free])(
    'does not inherit branding permission from other levels for %s',
    async (currentSubLevel) => {
      await injectRepo(TeamSubscriptionRepoToken).create({
        data: {
          teamId,
          type: SubTypeEnum.standard,
          currentSubLevel,
          expiredTime: new Date('2099-01-01')
        }
      });
      expect(await getTeamCanHideShareBrand(teamId)).toBe(false);
    }
  );

  it('uses the highest active plan and ignores expired higher plans', async () => {
    const repo = injectRepo(TeamSubscriptionRepoToken);
    await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: new Date('2099-01-01')
      }
    });
    const advanced = await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.advanced,
        expiredTime: new Date('2099-01-01')
      }
    });
    getTestInstanceConfig().commercial.subPlans!.standard!.advanced!.canHideShareBrand = false;
    expect(await getTeamCanHideShareBrand(teamId)).toBe(false);

    await repo.updateById({
      id: advanced._id,
      data: { expiredTime: new Date('2000-01-01') }
    });
    expect(await getTeamCanHideShareBrand(teamId)).toBe(true);
  });

  it('denies hiding without a subscription or current plan configuration', async () => {
    expect(await getTeamCanHideShareBrand(teamId)).toBe(false);
    await injectRepo(TeamSubscriptionRepoToken).create({
      data: {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: new Date('2099-01-01')
      }
    });
    delete getTestInstanceConfig().commercial.subPlans!.standard;
    expect(await getTeamCanHideShareBrand(teamId)).toBe(false);
    getTestInstanceConfig().commercial.subPlans = undefined;
    expect(await getTeamCanHideShareBrand(teamId)).toBe(false);
  });

  it('propagates database errors to the caller', async () => {
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockRejectedValueOnce(new Error('primary unavailable'));
    await expect(getTeamCanHideShareBrand(teamId)).rejects.toThrow('primary unavailable');
  });
});

describe('getTeamFileUploadLimits', () => {
  it('resolves team overrides, standard plan limits, and system fallback without writing', async () => {
    const repo = injectRepo(TeamSubscriptionRepoToken);
    getTestInstanceConfig().resource.uploadFileMaxSize = 200;
    getTestInstanceConfig().resource.uploadFileMaxAmount = 20;
    getTestInstanceConfig().commercial.subPlans!.standard!.free!.maxUploadFileSize = 15;
    getTestInstanceConfig().commercial.subPlans!.standard!.free!.maxUploadFileCount = 3;
    getTestInstanceConfig().commercial.subPlans!.standard!.basic!.maxUploadFileSize = 50;
    getTestInstanceConfig().commercial.subPlans!.standard!.basic!.maxUploadFileCount = 10;

    // 无订阅记录时回退免费套餐，且不触发订阅初始化写入
    expect(await getTeamFileUploadLimits(teamId)).toEqual({
      maxUploadFileSize: 15,
      maxUploadFileCount: 3
    });
    expect(await repo.listByTeam({ teamId })).toHaveLength(0);

    // 存在标准套餐与团队覆盖值时，团队覆盖优先于套餐配置
    const plan = await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: new Date('2099-01-01'),
        maxUploadFileSize: 30
      }
    });
    expect(await getTeamFileUploadLimits(teamId)).toEqual({
      maxUploadFileSize: 30,
      maxUploadFileCount: 10
    });

    // 绕过新写入校验模拟迁移前的存量数据，分享页与登录态必须使用相同的四舍五入结果。
    await connectionMongo.connection
      .collection('team_subscriptions')
      .updateOne(
        { _id: new Types.ObjectId(plan._id) },
        { $set: { maxUploadFileSize: 1.5, maxUploadFileCount: 2.5 } }
      );
    const normalizedLimits = await getTeamFileUploadLimits(teamId);
    expect(normalizedLimits).toEqual({
      maxUploadFileSize: 2,
      maxUploadFileCount: 3
    });
    expect(FileUploadLimitsSchema.parse(normalizedLimits)).toEqual(normalizedLimits);

    const planStatusWithLegacyDecimals = await getTeamPlanStatus({ teamId });
    expect(planStatusWithLegacyDecimals.standard).toMatchObject({
      maxUploadFileSize: 2,
      maxUploadFileCount: 3
    });
    expect(
      GetTeamPlanStatusResponseSchema.parse({
        ...planStatusWithLegacyDecimals,
        usedMember: 1,
        usedAppAmount: 0,
        usedDatasetSize: 0,
        usedDatasetIndexSize: 0,
        usedRegistrationCount: 0
      })
    ).toMatchObject({
      standard: {
        maxUploadFileSize: 2,
        maxUploadFileCount: 3
      }
    });

    // 已有订阅对应的套餐等级配置被移除时，与 getTeamPlanStatus 统一回退系统资源上限，避免登录页与预签名分叉
    await repo.updateById({
      id: plan._id,
      data: { maxUploadFileSize: 30, maxUploadFileCount: 8 }
    });
    delete getTestInstanceConfig().commercial.subPlans!.standard!.basic;
    const planStatusWhenConfigRemoved = await getTeamPlanStatus({ teamId });
    expect(planStatusWhenConfigRemoved.standard).toBeUndefined();
    expect(await getTeamFileUploadLimits(teamId)).toEqual(
      getFileUploadLimits({
        teamPlan: planStatusWhenConfigRemoved.standard,
        systemLimit: getTestInstanceConfig().resource
      })
    );
    expect(await getTeamFileUploadLimits(teamId)).toEqual({
      maxUploadFileSize: 200,
      maxUploadFileCount: 20
    });

    // 开源/无套餐配置时回退系统资源上限
    await repo.deleteByTeam({ teamId });
    getTestInstanceConfig().commercial.subPlans = undefined;
    expect(await getTeamFileUploadLimits(teamId)).toEqual({
      maxUploadFileSize: 200,
      maxUploadFileCount: 20
    });
  });

  it('includes active extraPoints subscriptions with legacy BSON null startTime in team balance', async () => {
    const repo = injectRepo(TeamSubscriptionRepoToken);
    const future = new Date('2099-01-01T00:00:00.000Z');

    await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.free,
        startTime: new Date('2026-01-01T00:00:00.000Z'),
        expiredTime: future,
        totalPoints: 10,
        surplusPoints: 10
      }
    });
    // 模拟旧管理端传 startTime: "" 经 Mongoose 落库为 BSON null 的有效积分包
    await connectionMongo.connection.collection('team_subscriptions').insertOne({
      teamId: new Types.ObjectId(teamId),
      type: SubTypeEnum.extraPoints,
      startTime: null,
      expiredTime: future,
      totalPoints: 100,
      surplusPoints: 100
    });

    const status = await getTeamPlanStatus({ teamId });
    expect(status.totalPoints).toBe(110);
    expect(status.usedPoints).toBe(0);
    expect(
      GetTeamPlanStatusResponseSchema.parse({
        ...status,
        usedMember: 1,
        usedAppAmount: 0,
        usedDatasetSize: 0,
        usedDatasetIndexSize: 0,
        usedRegistrationCount: 0
      })
    ).toMatchObject({
      totalPoints: 110,
      usedPoints: 0
    });
  });
});

describe('getTeamPlanEntitlements', () => {
  it('resolves canUseTeamModel across disabled plans, missing level templates, overrides, and DB errors', async () => {
    const repo = injectRepo(TeamSubscriptionRepoToken);
    const future = new Date('2099-01-01T00:00:00.000Z');

    // 1. 商业套餐未开启时允许团队模型（且不强制依赖套餐模板）
    getTestInstanceConfig().commercial.subPlans = undefined;
    expect(await getTeamPlanEntitlements(teamId)).toEqual({
      canHideShareBrand: false,
      canUseTeamModel: true
    });

    // 2. 商业套餐开启且仅保留 free（配额 60），团队仍持有已移除模板的 basic 订阅时必须禁止团队模型
    getTestInstanceConfig().commercial.subPlans = {
      standard: {
        free: { ...planConfig, teamModelRequestsPerMinute: 60 }
      }
    };
    const basicPlan = await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: future
      }
    });
    expect(await getTeamPlanEntitlements(teamId)).toEqual({
      canHideShareBrand: false,
      canUseTeamModel: false
    });

    // 3. 恢复 basic 模板（配额 120）后允许；团队显式覆盖 0 后立即禁止
    getTestInstanceConfig().commercial.subPlans!.standard!.basic = {
      ...planConfig,
      canHideShareBrand: true,
      teamModelRequestsPerMinute: 120
    };
    expect(await getTeamPlanEntitlements(teamId)).toEqual({
      canHideShareBrand: true,
      canUseTeamModel: true
    });

    await repo.updateById({
      id: basicPlan._id,
      data: { teamModelRequestsPerMinute: 0 }
    });
    expect(await getTeamPlanEntitlements(teamId)).toEqual({
      canHideShareBrand: true,
      canUseTeamModel: false
    });

    // 4. 数据库读取失败时原样抛错
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockRejectedValueOnce(new Error('primary unavailable'));
    await expect(getTeamPlanEntitlements(teamId)).rejects.toThrow('primary unavailable');
  });

  it.each([
    {
      name: 'template 60 with team override 0 stays denied before and after expired free renewal',
      templateLimit: 60,
      overrideLimit: 0,
      expectedCanUse: false,
      expectedQpm: 0
    },
    {
      name: 'template 0 with team override 120 stays allowed before and after expired free renewal',
      templateLimit: 0,
      overrideLimit: 120,
      expectedCanUse: true,
      expectedQpm: 120
    }
  ])('$name', async ({ templateLimit, overrideLimit, expectedCanUse, expectedQpm }) => {
    const repo = injectRepo(TeamSubscriptionRepoToken);
    await repo.deleteByTeam({ teamId });
    await teamQPM.clearTeamQPMLimitCache(teamId);

    getTestInstanceConfig().commercial.subPlans = {
      standard: {
        free: { ...planConfig, teamModelRequestsPerMinute: templateLimit }
      }
    };

    // 写入已过期的免费订阅并携带团队覆盖；续期补丁会保留该覆盖，故续期前后三端必须完全一致。
    await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.free,
        startTime: new Date('2025-01-01T00:00:00.000Z'),
        expiredTime: new Date('2025-02-01T00:00:00.000Z'),
        teamModelRequestsPerMinute: overrideLimit
      }
    });

    // 1. 续期前权益接口
    expect((await getTeamPlanEntitlements(teamId)).canUseTeamModel).toBe(expectedCanUse);

    // 2. 管理校验（内部会触发免费套餐续期）
    if (expectedCanUse) {
      await expect(checkTeamModelPlanPermission(teamId)).resolves.toBeUndefined();
    } else {
      await expect(checkTeamModelPlanPermission(teamId)).rejects.toBe(
        ModelErrEnum.teamModelNotSupport
      );
    }

    // 3. 推理配额读取与续期后权益接口保持一致
    expect(await teamQPM.getTeamModelQPMLimit(teamId)).toBe(expectedQpm);
    expect((await getTeamPlanEntitlements(teamId)).canUseTeamModel).toBe(expectedCanUse);
  });
});
