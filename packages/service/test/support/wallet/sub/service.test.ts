import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileUploadLimitsSchema, getFileUploadLimits } from '@fastgpt/global/common/file/limit';
import { GetTeamPlanStatusResponseSchema } from '@fastgpt/global/openapi/support/user/team/api';
import { StandardSubLevelEnum, SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import {
  getTeamCanHideShareBrand,
  getTeamFileUploadLimits
} from '@fastgpt/service/support/wallet/sub/service';
import { getTeamPlanStatus } from '@fastgpt/service/support/wallet/sub/utils';
import { MongoTeamSub } from '@fastgpt/service/support/wallet/sub/schema';
import { Types } from '@fastgpt/service/common/mongo';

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
afterEach(() => vi.restoreAllMocks());

describe('getTeamCanHideShareBrand', () => {
  it('uses live configuration instead of a stored entitlement snapshot', async () => {
    const plan = await MongoTeamSub.create({
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.basic,
      expiredTime: new Date('2099-01-01')
    });
    await MongoTeamSub.collection.updateOne(
      { _id: new Types.ObjectId(plan._id) },
      { $set: { canHideShareBrand: false } }
    );

    expect(await getTeamCanHideShareBrand(teamId)).toBe(true);
    getTestInstanceConfig().commercial.subPlans!.standard!.basic!.canHideShareBrand = false;
    expect(await getTeamCanHideShareBrand(teamId)).toBe(false);
  });

  it('reads explicit overrides and resumes following live configuration when cleared', async () => {
    const plan = await MongoTeamSub.create({
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.basic,
      expiredTime: new Date('2099-01-01'),
      canHideShareBrandOverride: false
    });
    expect(await getTeamCanHideShareBrand(teamId)).toBe(false);

    await MongoTeamSub.updateOne({ _id: plan._id }, { $set: { canHideShareBrandOverride: true } });
    getTestInstanceConfig().commercial.subPlans!.standard!.basic!.canHideShareBrand = false;
    expect(await getTeamCanHideShareBrand(teamId)).toBe(true);

    await MongoTeamSub.updateOne({ _id: plan._id }, { $unset: { canHideShareBrandOverride: 1 } });
    expect(await getTeamCanHideShareBrand(teamId)).toBe(false);
    getTestInstanceConfig().commercial.subPlans!.standard!.basic!.canHideShareBrand = true;
    expect(await getTeamCanHideShareBrand(teamId)).toBe(true);
  });

  it.each([StandardSubLevelEnum.custom, StandardSubLevelEnum.free])(
    'does not inherit branding permission from other levels for %s',
    async (currentSubLevel) => {
      await MongoTeamSub.create({
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel,
        expiredTime: new Date('2099-01-01')
      });
      expect(await getTeamCanHideShareBrand(teamId)).toBe(false);
    }
  );

  it('uses the highest active plan and ignores expired higher plans', async () => {
    await MongoTeamSub.create([
      {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: new Date('2099-01-01')
      },
      {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.advanced,
        expiredTime: new Date('2099-01-01')
      }
    ]);
    getTestInstanceConfig().commercial.subPlans!.standard!.advanced!.canHideShareBrand = false;
    expect(await getTeamCanHideShareBrand(teamId)).toBe(false);

    await MongoTeamSub.updateOne(
      { teamId, currentSubLevel: StandardSubLevelEnum.advanced },
      { $set: { expiredTime: new Date('2000-01-01') } }
    );
    expect(await getTeamCanHideShareBrand(teamId)).toBe(true);
  });

  it('denies hiding without a subscription or current plan configuration', async () => {
    expect(await getTeamCanHideShareBrand(teamId)).toBe(false);
    await MongoTeamSub.create({
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.basic,
      expiredTime: new Date('2099-01-01')
    });
    delete getTestInstanceConfig().commercial.subPlans!.standard;
    expect(await getTeamCanHideShareBrand(teamId)).toBe(false);
    getTestInstanceConfig().commercial.subPlans = undefined;
    expect(await getTeamCanHideShareBrand(teamId)).toBe(false);
  });

  it('propagates database errors to the caller', async () => {
    vi.spyOn(MongoTeamSub, 'find').mockImplementationOnce(() => {
      throw new Error('primary unavailable');
    });
    await expect(getTeamCanHideShareBrand(teamId)).rejects.toThrow('primary unavailable');
  });
});

describe('getTeamFileUploadLimits', () => {
  it('resolves team overrides, standard plan limits, and system fallback without writing', async () => {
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
    expect(await MongoTeamSub.countDocuments({ teamId })).toBe(0);

    // 存在标准套餐与团队覆盖值时，团队覆盖优先于套餐配置
    await MongoTeamSub.create({
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.basic,
      expiredTime: new Date('2099-01-01'),
      maxUploadFileSize: 30
    });
    expect(await getTeamFileUploadLimits(teamId)).toEqual({
      maxUploadFileSize: 30,
      maxUploadFileCount: 10
    });

    // 存量小数大小/数量覆盖值统一向下取整，分享页与登录套餐状态接口响应契约一致且均可通过校验
    await MongoTeamSub.updateOne(
      { teamId },
      { $set: { maxUploadFileSize: 1.5, maxUploadFileCount: 2.5 } }
    );
    const normalizedLimits = await getTeamFileUploadLimits(teamId);
    expect(normalizedLimits).toEqual({
      maxUploadFileSize: 1,
      maxUploadFileCount: 2
    });
    expect(FileUploadLimitsSchema.parse(normalizedLimits)).toEqual(normalizedLimits);

    const planStatusWithLegacyDecimals = await getTeamPlanStatus({ teamId });
    expect(planStatusWithLegacyDecimals.standard).toMatchObject({
      maxUploadFileSize: 1,
      maxUploadFileCount: 2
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
        maxUploadFileSize: 1,
        maxUploadFileCount: 2
      }
    });

    // 已有订阅对应的套餐等级配置被移除时，与 getTeamPlanStatus 统一回退系统资源上限，避免登录页与预签名分叉
    await MongoTeamSub.updateOne(
      { teamId },
      { $set: { maxUploadFileSize: 30, maxUploadFileCount: 8 } }
    );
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
    await MongoTeamSub.deleteMany({ teamId });
    getTestInstanceConfig().commercial.subPlans = undefined;
    expect(await getTeamFileUploadLimits(teamId)).toEqual({
      maxUploadFileSize: 200,
      maxUploadFileCount: 20
    });
  });
});
