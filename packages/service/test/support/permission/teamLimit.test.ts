import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TeamSubscriptionRepoToken } from '@fastgpt/dal/db/repos/teamSubscription/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import type { DatasetRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';
import type { TeamRepository } from '@fastgpt/dal/db/repos/team/repo.type';
import type { TeamMemberRepository } from '@fastgpt/dal/db/repos/teamMember/repo.type';
import type { UserRepository } from '@fastgpt/dal/db/repos/user/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { SystemErrEnum } from '@fastgpt/global/common/error/code/system';
import { AppTypeEnum, AppTypeList } from '@fastgpt/global/core/app/constants';
import { effectiveTeamMemberStatuses } from '@fastgpt/global/support/user/team/constant';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  StandardSubLevelEnum,
  SubModeEnum,
  SubTypeEnum
} from '@fastgpt/global/support/wallet/sub/constants';
import type {
  TeamPlanStandardType,
  TeamPlanStatusType,
  TeamStandardSubPlanItemType
} from '@fastgpt/global/support/wallet/sub/type';

const {
  appRepoOverrides,
  datasetRepoOverrides,
  teamMemberRepoOverrides,
  teamRepoOverrides,
  userRepoOverrides
} = vi.hoisted(() => ({
  appRepoOverrides: {} as Partial<AppRepository>,
  datasetRepoOverrides: {} as Partial<DatasetRepository>,
  teamMemberRepoOverrides: {} as Partial<TeamMemberRepository>,
  teamRepoOverrides: {} as Partial<TeamRepository>,
  userRepoOverrides: {} as Partial<UserRepository>
}));

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  const withApp = createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: appRepoOverrides
  });
  const withDataset = createDalRepoContainerMock({
    actual: withApp,
    tokenName: 'DatasetRepository',
    overrides: datasetRepoOverrides
  });
  const withTeamMember = createDalRepoContainerMock({
    actual: withDataset,
    tokenName: 'TeamMemberRepository',
    overrides: teamMemberRepoOverrides
  });
  const withTeam = createDalRepoContainerMock({
    actual: withTeamMember,
    tokenName: 'TeamRepository',
    overrides: teamRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withTeam,
    tokenName: 'UserRepository',
    overrides: userRepoOverrides
  });
});

// Reset cached `team/controller` preloaded by `test/setup.ts` so it sees the mocked container.
vi.resetModules();

const [
  { createDefaultInstanceConfig, getTestInstanceConfig, setTestLicenseActive },
  {
    checkTeamAIPoints,
    checkTeamMemberLimit,
    checkTeamAppTypeLimit,
    checkTeamDatasetFolderLimit,
    checkDatasetIndexLimit,
    checkTeamDatasetLimit,
    checkTeamDatasetSyncPermission,
    checkTeamModelPlanPermission,
    checkTeamSandboxPermission,
    getAppQuotaResource,
    withTeamResourceQuotaLock
  },
  { quotaLock },
  walletUtils,
  vectorController
] = await Promise.all([
  import('@test/utils/instanceConfigSnapshot'),
  import('@fastgpt/service/support/permission/teamLimit'),
  import('@fastgpt/dal/redis/lease/quotaLock'),
  import('@fastgpt/service/support/wallet/sub/utils'),
  import('@fastgpt/service/common/vectorDB/controller')
]);

beforeEach(() => {
  global.systemInstanceConfig = createDefaultInstanceConfig();
});

afterEach(() => {
  resetDalRepoOverrides(appRepoOverrides);
  resetDalRepoOverrides(datasetRepoOverrides);
  resetDalRepoOverrides(teamMemberRepoOverrides);
  resetDalRepoOverrides(teamRepoOverrides);
  resetDalRepoOverrides(userRepoOverrides);
});

// Valid ObjectId for testing
const mockTeamId = '507f1f77bcf86cd799439011';

describe('checkTeamAIPoints', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().commercial.subPlans = undefined;
  });

  it('当 实例套餐配置.standard 不存在时直接返回', async () => {
    const result = await checkTeamAIPoints(mockTeamId);
    expect(result).toBeUndefined();
  });

  it('当积分充足时返回积分信息', async () => {
    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: {
          totalPoints: 2000
        }
      }
    };

    vi.spyOn(walletUtils.teamPoint, 'getTeamPoints').mockResolvedValue({
      totalPoints: 2000,
      surplusPoints: 1500,
      usedPoints: 500
    });

    const result = await checkTeamAIPoints(mockTeamId);

    expect(result).toEqual({
      totalPoints: 2000,
      usedPoints: 500
    });
  });

  it('积分总量很大时仍按未舍入的微小正余量放行', async () => {
    getTestInstanceConfig().commercial.subPlans = { standard: {} } as any;
    vi.spyOn(walletUtils.teamPoint, 'getTeamPoints').mockResolvedValue({
      totalPoints: 1e9,
      usedPoints: 1e9,
      surplusPoints: 0.00000001
    });
    await expect(checkTeamAIPoints(mockTeamId)).resolves.toBeDefined();
  });

  it('积分额度为 null 时不限制', async () => {
    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: {
          totalPoints: 2000
        }
      }
    };

    vi.spyOn(walletUtils.teamPoint, 'getTeamPoints').mockResolvedValue({
      totalPoints: null,
      surplusPoints: null,
      usedPoints: null
    });

    await expect(checkTeamAIPoints(mockTeamId)).resolves.toEqual({
      totalPoints: null,
      usedPoints: null
    });
  });

  it('当积分不足时抛出错误', async () => {
    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: {
          totalPoints: 2000
        }
      }
    };

    vi.spyOn(walletUtils.teamPoint, 'getTeamPoints').mockResolvedValue({
      totalPoints: 2000,
      surplusPoints: 0,
      usedPoints: 2000
    });

    await expect(checkTeamAIPoints(mockTeamId)).rejects.toBe(TeamErrEnum.aiPointsNotEnough);
  });

  it('当已用积分等于总积分时抛出错误', async () => {
    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: {
          totalPoints: 1000
        }
      }
    };

    vi.spyOn(walletUtils.teamPoint, 'getTeamPoints').mockResolvedValue({
      totalPoints: 1000,
      surplusPoints: 0,
      usedPoints: 1000
    });

    await expect(checkTeamAIPoints(mockTeamId)).rejects.toBe(TeamErrEnum.aiPointsNotEnough);
  });

  it('当已用积分超过总积分时抛出错误', async () => {
    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: {
          totalPoints: 1000
        }
      }
    };

    vi.spyOn(walletUtils.teamPoint, 'getTeamPoints').mockResolvedValue({
      totalPoints: 1000,
      surplusPoints: -100,
      usedPoints: 1100
    });

    await expect(checkTeamAIPoints(mockTeamId)).rejects.toBe(TeamErrEnum.aiPointsNotEnough);
  });
});

describe('checkTeamMemberLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('当团队成员数量未超限时正常通过', async () => {
    teamMemberRepoOverrides.countByTeam = vi.fn().mockResolvedValue(5);

    const mockStandard = {
      standard: {
        maxTeamMember: 10
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamMemberLimit(mockTeamId, 3)).resolves.toBeUndefined();
  });

  it('当新增成员后超过限制时抛出错误', async () => {
    teamMemberRepoOverrides.countByTeam = vi.fn().mockResolvedValue(8);

    const mockStandard = {
      standard: {
        maxTeamMember: 10
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamMemberLimit(mockTeamId, 3)).rejects.toBe(TeamErrEnum.teamOverSize);
  });

  it('当新增成员后刚好达到限制时正常通过', async () => {
    teamMemberRepoOverrides.countByTeam = vi.fn().mockResolvedValue(8);

    const mockStandard = {
      standard: {
        maxTeamMember: 10
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamMemberLimit(mockTeamId, 2)).resolves.toBeUndefined();
  });

  it('当 maxTeamMember 未设置时不限制', async () => {
    teamMemberRepoOverrides.countByTeam = vi.fn().mockResolvedValue(100);

    const mockStandard = {
      standard: {}
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamMemberLimit(mockTeamId, 50)).resolves.toBeUndefined();
  });

  it('查询时仅统计有效在册状态成员（排除已离开与待确认离开）', async () => {
    const countSpy = vi.fn().mockResolvedValue(5);
    teamMemberRepoOverrides.countByTeam = countSpy;

    const mockStandard = {
      standard: {
        maxTeamMember: 10
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await checkTeamMemberLimit(mockTeamId, 2);

    expect(countSpy).toHaveBeenCalledWith({
      teamId: mockTeamId,
      statuses: [...effectiveTeamMemberStatuses]
    });
  });

  it('传入 tx 时串行执行配额检查并透传 tx 至套餐与有效成员计数查询', async () => {
    const events: string[] = [];
    const ownerId = '507f1f77bcf86cd799439012';
    const rootUserId = '507f1f77bcf86cd799439013';
    const planDeferred =
      Promise.withResolvers<Awaited<ReturnType<typeof walletUtils.getTeamStandPlan>>>();
    const standardPlan: TeamPlanStandardType = {
      _id: '507f1f77bcf86cd799439014',
      teamId: mockTeamId,
      type: SubTypeEnum.standard,
      currentMode: SubModeEnum.month,
      nextMode: SubModeEnum.month,
      currentSubLevel: StandardSubLevelEnum.basic,
      nextSubLevel: StandardSubLevelEnum.basic,
      totalPoints: 2000,
      surplusPoints: 1500,
      currentExtraDatasetSize: 0,
      price: 99,
      maxTeamMember: 10,
      maxAppAmount: 50,
      maxDatasetAmount: 20,
      maxDatasetSize: 100,
      chatHistoryStoreDuration: 30
    };

    const planSpy = vi.spyOn(walletUtils, 'getTeamStandPlan').mockImplementation(() => {
      events.push('getTeamStandPlan:start');
      return planDeferred.promise;
    });
    const findOwnerSpy = vi.fn<TeamRepository['findOwnerById']>(async () => {
      events.push('findOwnerById');
      return { _id: mockTeamId, ownerId };
    });
    const findRootSpy = vi.fn<UserRepository['findIdByUsername']>(async () => {
      events.push('findIdByUsername');
      return rootUserId;
    });
    const countSpy = vi.fn<TeamMemberRepository['countByTeam']>(async () => {
      events.push('countByTeam');
      return 8;
    });
    teamRepoOverrides.findOwnerById = findOwnerSpy;
    userRepoOverrides.findIdByUsername = findRootSpy;
    teamMemberRepoOverrides.countByTeam = countSpy;

    await runInTransaction(
      async (tx) => {
        const promise = checkTeamMemberLimit({ teamId: mockTeamId, newCount: 3, tx });
        await Promise.resolve();
        expect(events).toEqual(['getTeamStandPlan:start']);
        expect(findOwnerSpy).not.toHaveBeenCalled();
        expect(findRootSpy).not.toHaveBeenCalled();
        expect(countSpy).not.toHaveBeenCalled();

        events.push('getTeamStandPlan:end');
        planDeferred.resolve({ [SubTypeEnum.standard]: standardPlan });
        await expect(promise).rejects.toBe(TeamErrEnum.teamOverSize);

        expect(events).toEqual([
          'getTeamStandPlan:start',
          'getTeamStandPlan:end',
          'findOwnerById',
          'findIdByUsername',
          'countByTeam'
        ]);
        expect(planSpy).toHaveBeenCalledWith({
          teamId: mockTeamId,
          readPreference: 'primary',
          tx
        });
        expect(findOwnerSpy).toHaveBeenCalledWith({ id: mockTeamId, tx });
        expect(findRootSpy).toHaveBeenCalledWith({ username: 'root', tx });
        expect(countSpy).toHaveBeenCalledWith({
          teamId: mockTeamId,
          statuses: [...effectiveTeamMemberStatuses],
          excludeUserId: rootUserId,
          tx
        });
      },
      { repos: [TeamSubscriptionRepoToken, TeamRepoToken, UserRepoToken, TeamMemberRepoToken] }
    );
  });
});

describe('checkTeamAppTypeLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().license.data = undefined;
  });

  describe('app 类型检查', () => {
    it('当应用数量未超限时正常通过', async () => {
      appRepoOverrides.count = vi.fn<AppRepository['count']>().mockResolvedValue(30);

      const mockStandard = {
        standard: {
          maxAppAmount: 50
        }
      };
      vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'app',
          amount: 10
        })
      ).resolves.toBeUndefined();
    });

    it('当应用数量超限时抛出错误', async () => {
      appRepoOverrides.count = vi.fn<AppRepository['count']>().mockResolvedValue(45);

      const mockStandard = {
        standard: {
          maxAppAmount: 50
        }
      };
      vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'app',
          amount: 10
        })
      ).rejects.toBe(TeamErrEnum.appAmountNotEnough);
    });

    it('当 maxAppAmount 未设置时不限制', async () => {
      appRepoOverrides.count = vi.fn<AppRepository['count']>().mockResolvedValue(100);

      const mockStandard = {
        standard: {}
      };
      vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'app',
          amount: 50
        })
      ).resolves.toBeUndefined();
    });

    it('默认 amount 为 1', async () => {
      appRepoOverrides.count = vi.fn<AppRepository['count']>().mockResolvedValue(49);

      const mockStandard = {
        standard: {
          maxAppAmount: 50
        }
      };
      vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'app'
        })
      ).resolves.toBeUndefined();
    });

    it('查询时只统计 chatAgent/simple/workflow 类型', async () => {
      const countSpy = vi.fn<AppRepository['count']>().mockResolvedValue(30);
      appRepoOverrides.count = countSpy;

      const mockStandard = {
        standard: {
          maxAppAmount: 50
        }
      };
      vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

      await checkTeamAppTypeLimit({
        teamId: mockTeamId,
        appCheckType: 'app'
      });

      expect(countSpy).toHaveBeenCalledWith({
        teamId: mockTeamId,
        types: AppTypeList
      });
    });

    it.each([99, 100])('系统配额将新增数量计入边界：已有 %s 个', async (totalApps) => {
      const countSpy = vi
        .fn<AppRepository['count']>()
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(totalApps);
      appRepoOverrides.count = countSpy;
      const standardSpy = vi
        .spyOn(walletUtils, 'getTeamStandPlan')
        .mockResolvedValue({ standard: undefined });
      (getTestInstanceConfig().license as any).data = { maxApps: 100 };

      const check = checkTeamAppTypeLimit({ teamId: mockTeamId, appCheckType: 'app' });
      if (totalApps === 99) {
        await expect(check).resolves.toBeUndefined();
      } else {
        await expect(check).rejects.toBe(SystemErrEnum.licenseAppAmountLimit);
      }
      expect(countSpy).toHaveBeenLastCalledWith({ types: AppTypeList });
      expect(standardSpy).toHaveBeenCalledWith({ teamId: mockTeamId, readPreference: 'primary' });
    });

    it('当系统许可证限制存在且超限时抛出系统错误', async () => {
      appRepoOverrides.count = vi
        .fn<AppRepository['count']>()
        .mockResolvedValueOnce(30) // 团队应用数
        .mockResolvedValueOnce(150); // 系统总应用数

      const mockStandard = {
        standard: {
          maxAppAmount: 50
        }
      };
      vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

      (getTestInstanceConfig().license as any).data = {
        maxApps: 100
      };

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'app'
        })
      ).rejects.toBe(SystemErrEnum.licenseAppAmountLimit);
    });

    it('当系统许可证限制存在但未超限时正常通过', async () => {
      appRepoOverrides.count = vi
        .fn<AppRepository['count']>()
        .mockResolvedValueOnce(30)
        .mockResolvedValueOnce(80);

      const mockStandard = {
        standard: {
          maxAppAmount: 50
        }
      };
      vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

      (getTestInstanceConfig().license as any).data = {
        maxApps: 100
      };

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'app'
        })
      ).resolves.toBeUndefined();
    });
  });

  describe('tool 类型检查', () => {
    it('当工具数量未超限时正常通过', async () => {
      appRepoOverrides.count = vi.fn<AppRepository['count']>().mockResolvedValue(500);

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'tool',
          amount: 100
        })
      ).resolves.toBeUndefined();
    });

    it('当工具数量超过 1000 时抛出错误', async () => {
      appRepoOverrides.count = vi.fn<AppRepository['count']>().mockResolvedValue(950);

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'tool',
          amount: 100
        })
      ).rejects.toBe(TeamErrEnum.pluginAmountNotEnough);
    });

    it('当工具数量刚好达到 1000 时正常通过', async () => {
      appRepoOverrides.count = vi.fn<AppRepository['count']>().mockResolvedValue(999);

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'tool',
          amount: 1
        })
      ).resolves.toBeUndefined();
    });
  });

  describe('folder 类型检查', () => {
    it('当文件夹数量未超限时正常通过', async () => {
      appRepoOverrides.count = vi.fn<AppRepository['count']>().mockResolvedValue(500);

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'folder',
          amount: 100
        })
      ).resolves.toBeUndefined();
    });

    it('当文件夹数量超过 1000 时抛出错误', async () => {
      appRepoOverrides.count = vi.fn<AppRepository['count']>().mockResolvedValue(950);

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'folder',
          amount: 100
        })
      ).rejects.toBe(TeamErrEnum.appFolderAmountNotEnough);
    });

    it('当文件夹数量刚好达到 1000 时正常通过', async () => {
      appRepoOverrides.count = vi.fn<AppRepository['count']>().mockResolvedValue(999);

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'folder',
          amount: 1
        })
      ).resolves.toBeUndefined();
    });
  });
});

describe('checkTeamDatasetFolderLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('当知识库文件夹数量未超限时正常通过', async () => {
    datasetRepoOverrides.count = vi.fn().mockResolvedValue(500);

    await expect(
      checkTeamDatasetFolderLimit({
        teamId: mockTeamId,
        amount: 100
      })
    ).resolves.toBeUndefined();
  });

  it('当知识库文件夹数量超过上限时抛出错误', async () => {
    datasetRepoOverrides.count = vi.fn().mockResolvedValue(950);

    await expect(
      checkTeamDatasetFolderLimit({
        teamId: mockTeamId,
        amount: 100
      })
    ).rejects.toBe(TeamErrEnum.datasetFolderAmountNotEnough);
  });

  it('当知识库文件夹数量刚好达到上限时正常通过', async () => {
    datasetRepoOverrides.count = vi.fn().mockResolvedValue(999);

    await expect(
      checkTeamDatasetFolderLimit({
        teamId: mockTeamId,
        amount: 1
      })
    ).resolves.toBeUndefined();
  });

  it('查询时只统计知识库 folder 类型', async () => {
    const countSpy = vi.fn().mockResolvedValue(0);
    datasetRepoOverrides.count = countSpy;

    await checkTeamDatasetFolderLimit({
      teamId: mockTeamId
    });

    expect(countSpy).toHaveBeenCalledWith({
      teamId: mockTeamId,
      type: DatasetTypeEnum.folder
    });
  });
});

describe('checkDatasetIndexLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('当 standard 不存在时直接返回积分余额', async () => {
    const mockPlanStatus = {
      standard: undefined,
      totalPoints: 1000,
      usedPoints: 500,
      datasetMaxSize: 10000
    };
    vi.spyOn(walletUtils, 'getTeamPlanStatus').mockResolvedValue(mockPlanStatus as any);
    vi.spyOn(vectorController, 'getVectorCountByTeamId').mockResolvedValue(5000);

    await expect(
      checkDatasetIndexLimit({
        teamId: mockTeamId,
        insertLen: 100
      })
    ).resolves.toEqual({ totalPoints: 1000, usedPoints: 500 });
  });

  it('当数据集大小未超限时正常通过', async () => {
    const mockPlanStatus = {
      standard: {
        maxDatasetSize: 10000
      },
      totalPoints: 2000,
      usedPoints: 500,
      datasetMaxSize: 10000
    };
    vi.spyOn(walletUtils, 'getTeamPlanStatus').mockResolvedValue(mockPlanStatus as any);
    vi.spyOn(vectorController, 'getVectorCountByTeamId').mockResolvedValue(5000);

    await expect(
      checkDatasetIndexLimit({
        teamId: mockTeamId,
        insertLen: 1000
      })
    ).resolves.toEqual({ totalPoints: 2000, usedPoints: 500 });
  });

  it('积分和知识库额度为 null 时不限制', async () => {
    vi.spyOn(walletUtils, 'getTeamPlanStatus').mockResolvedValue({
      standard: {
        maxDatasetSize: 10000
      },
      totalPoints: null,
      usedPoints: null,
      datasetMaxSize: null
    } as any);
    vi.spyOn(vectorController, 'getVectorCountByTeamId').mockResolvedValue(50000);

    await expect(
      checkDatasetIndexLimit({
        teamId: mockTeamId,
        insertLen: 1000
      })
    ).resolves.toEqual({ totalPoints: null, usedPoints: null });
  });

  it('当数据集大小超限时抛出错误', async () => {
    const mockPlanStatus = {
      standard: {
        maxDatasetSize: 10000
      },
      totalPoints: 2000,
      usedPoints: 500,
      datasetMaxSize: 10000
    };
    vi.spyOn(walletUtils, 'getTeamPlanStatus').mockResolvedValue(mockPlanStatus as any);
    vi.spyOn(vectorController, 'getVectorCountByTeamId').mockResolvedValue(9500);

    await expect(
      checkDatasetIndexLimit({
        teamId: mockTeamId,
        insertLen: 1000
      })
    ).rejects.toBe(TeamErrEnum.datasetSizeNotEnough);
  });

  it('当数据集大小刚好达到限制时抛出错误', async () => {
    const mockPlanStatus = {
      standard: {
        maxDatasetSize: 10000
      },
      totalPoints: 2000,
      usedPoints: 500,
      datasetMaxSize: 10000
    };
    vi.spyOn(walletUtils, 'getTeamPlanStatus').mockResolvedValue(mockPlanStatus as any);
    vi.spyOn(vectorController, 'getVectorCountByTeamId').mockResolvedValue(9000);

    await expect(
      checkDatasetIndexLimit({
        teamId: mockTeamId,
        insertLen: 1000
      })
    ).rejects.toBe(TeamErrEnum.datasetSizeNotEnough);
  });

  it('当积分不足时抛出错误', async () => {
    const mockPlanStatus = {
      standard: {
        maxDatasetSize: 10000
      },
      totalPoints: 2000,
      usedPoints: 2000,
      datasetMaxSize: 10000
    };
    vi.spyOn(walletUtils, 'getTeamPlanStatus').mockResolvedValue(mockPlanStatus as any);
    vi.spyOn(vectorController, 'getVectorCountByTeamId').mockResolvedValue(5000);

    await expect(
      checkDatasetIndexLimit({
        teamId: mockTeamId,
        insertLen: 100
      })
    ).rejects.toBe(TeamErrEnum.aiPointsNotEnough);
  });

  it('当积分超支时抛出错误', async () => {
    const mockPlanStatus = {
      standard: {
        maxDatasetSize: 10000
      },
      totalPoints: 2000,
      usedPoints: 2500,
      datasetMaxSize: 10000
    };
    vi.spyOn(walletUtils, 'getTeamPlanStatus').mockResolvedValue(mockPlanStatus as any);
    vi.spyOn(vectorController, 'getVectorCountByTeamId').mockResolvedValue(5000);

    await expect(
      checkDatasetIndexLimit({
        teamId: mockTeamId,
        insertLen: 100
      })
    ).rejects.toBe(TeamErrEnum.aiPointsNotEnough);
  });

  it('默认 insertLen 为 0', async () => {
    const mockPlanStatus = {
      standard: {
        maxDatasetSize: 10000
      },
      totalPoints: 2000,
      usedPoints: 500,
      datasetMaxSize: 10000
    };
    vi.spyOn(walletUtils, 'getTeamPlanStatus').mockResolvedValue(mockPlanStatus as any);
    vi.spyOn(vectorController, 'getVectorCountByTeamId').mockResolvedValue(5000);

    await expect(
      checkDatasetIndexLimit({
        teamId: mockTeamId
      })
    ).resolves.toEqual({ totalPoints: 2000, usedPoints: 500 });
  });

  it('数据集大小检查优先于积分检查', async () => {
    const mockPlanStatus = {
      standard: {
        maxDatasetSize: 10000
      },
      totalPoints: 2000,
      usedPoints: 2000,
      datasetMaxSize: 10000
    };
    vi.spyOn(walletUtils, 'getTeamPlanStatus').mockResolvedValue(mockPlanStatus as any);
    vi.spyOn(vectorController, 'getVectorCountByTeamId').mockResolvedValue(9500);

    await expect(
      checkDatasetIndexLimit({
        teamId: mockTeamId,
        insertLen: 1000
      })
    ).rejects.toBe(TeamErrEnum.datasetSizeNotEnough);
  });
});

describe('checkTeamDatasetLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().license.data = undefined;
  });

  it('当数据集数量未超限时正常通过', async () => {
    datasetRepoOverrides.count = vi.fn().mockResolvedValue(10);

    const mockStandard = {
      standard: {
        maxDatasetAmount: 20
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamDatasetLimit(mockTeamId)).resolves.toBeUndefined();
  });

  it('当数据集数量超限时抛出错误', async () => {
    datasetRepoOverrides.count = vi.fn().mockResolvedValue(20);

    const mockStandard = {
      standard: {
        maxDatasetAmount: 20
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamDatasetLimit(mockTeamId)).rejects.toBe(
      TeamErrEnum.datasetAmountNotEnough
    );
  });

  it('当数据集数量刚好达到限制时抛出错误', async () => {
    datasetRepoOverrides.count = vi.fn().mockResolvedValue(20);

    const mockStandard = {
      standard: {
        maxDatasetAmount: 20
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamDatasetLimit(mockTeamId)).rejects.toBe(
      TeamErrEnum.datasetAmountNotEnough
    );
  });

  it('当 maxDatasetAmount 未设置时不限制', async () => {
    datasetRepoOverrides.count = vi.fn().mockResolvedValue(100);

    const mockStandard = {
      standard: {}
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamDatasetLimit(mockTeamId)).resolves.toBeUndefined();
  });

  it('查询时排除文件夹类型', async () => {
    const countSpy = vi.fn().mockResolvedValue(10);
    datasetRepoOverrides.count = countSpy;

    const mockStandard = {
      standard: {
        maxDatasetAmount: 20
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await checkTeamDatasetLimit(mockTeamId);

    expect(countSpy).toHaveBeenCalledWith({
      teamId: mockTeamId,
      excludeFolder: true
    });
  });

  it('当系统许可证限制存在且超限时抛出系统错误', async () => {
    datasetRepoOverrides.count = vi
      .fn()
      .mockResolvedValueOnce(10) // 团队数据集数
      .mockResolvedValueOnce(150); // 系统总数据集数

    const mockStandard = {
      standard: {
        maxDatasetAmount: 20
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    (getTestInstanceConfig().license as any).data = {
      maxDatasets: 100
    };

    await expect(checkTeamDatasetLimit(mockTeamId)).rejects.toBe(
      SystemErrEnum.licenseDatasetAmountLimit
    );
  });

  it('当系统许可证限制存在但未超限时正常通过', async () => {
    datasetRepoOverrides.count = vi.fn().mockResolvedValueOnce(10).mockResolvedValueOnce(80);

    const mockStandard = {
      standard: {
        maxDatasetAmount: 20
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    (getTestInstanceConfig().license as any).data = {
      maxDatasets: 100
    };

    await expect(checkTeamDatasetLimit(mockTeamId)).resolves.toBeUndefined();
  });

  it('系统许可证限制检查也排除文件夹类型', async () => {
    const countSpy = vi.fn().mockResolvedValueOnce(10).mockResolvedValueOnce(80);
    datasetRepoOverrides.count = countSpy;

    const mockStandard = {
      standard: {
        maxDatasetAmount: 20
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    (getTestInstanceConfig().license as any).data = {
      maxDatasets: 100
    };

    await checkTeamDatasetLimit(mockTeamId);

    expect(countSpy).toHaveBeenNthCalledWith(2, {
      excludeFolder: true
    });
  });
});

describe('checkTeamDatasetSyncPermission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('当套餐支持网站同步时正常通过', async () => {
    const mockStandard = {
      standard: {
        websiteSyncPerDataset: 100
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamDatasetSyncPermission(mockTeamId)).resolves.toBeUndefined();
  });

  it('当套餐不支持网站同步时抛出错误', async () => {
    const mockStandard = {
      standard: {
        websiteSyncPerDataset: undefined
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamDatasetSyncPermission(mockTeamId)).rejects.toBe(
      TeamErrEnum.websiteSyncNotEnough
    );
  });

  it('当 websiteSyncPerDataset 为 0 时抛出错误', async () => {
    const mockStandard = {
      standard: {
        websiteSyncPerDataset: 0
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamDatasetSyncPermission(mockTeamId)).rejects.toBe(
      TeamErrEnum.websiteSyncNotEnough
    );
  });

  it('当 standard 不存在时不抛出错误', async () => {
    const mockStandard = {
      standard: undefined
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamDatasetSyncPermission(mockTeamId)).resolves.toBeUndefined();
  });

  it('当 websiteSyncPerDataset 为正数时正常通过', async () => {
    const mockStandard = {
      standard: {
        websiteSyncPerDataset: 50
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamDatasetSyncPermission(mockTeamId)).resolves.toBeUndefined();
  });
});

describe('checkTeamSandboxPermission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().commercial.subPlans = undefined;
  });

  it('当 实例套餐配置.standard 不存在时直接返回', async () => {
    const getTeamStandPlanSpy = vi.spyOn(walletUtils, 'getTeamStandPlan');

    await expect(checkTeamSandboxPermission(mockTeamId)).resolves.toBeUndefined();
    expect(getTeamStandPlanSpy).not.toHaveBeenCalled();
  });

  it('当 enableSandbox 为 false 时抛出错误', async () => {
    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: {}
      }
    };
    const mockStandard = {
      standard: {
        enableSandbox: false
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamSandboxPermission(mockTeamId)).rejects.toBe(
      TeamErrEnum.sandboxNotSupport
    );
  });

  it('当 standard 不存在时不抛出错误', async () => {
    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: {}
      }
    };
    const mockStandard = {
      standard: undefined
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamSandboxPermission(mockTeamId)).resolves.toBeUndefined();
  });

  it('当 enableSandbox 为 true 时正常通过', async () => {
    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: {}
      }
    };
    const mockStandard = {
      standard: {
        enableSandbox: true
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamSandboxPermission(mockTeamId)).resolves.toBeUndefined();
  });
});

describe('checkTeamModelPlanPermission', () => {
  const basePlanTemplate: TeamStandardSubPlanItemType = {
    price: 0,
    totalPoints: 100,
    maxTeamMember: 5,
    maxAppAmount: 10,
    maxDatasetAmount: 10,
    maxDatasetSize: 100,
    chatHistoryStoreDuration: 30
  };
  const makeTeamPlanStatus = (teamModelRequestsPerMinute?: number): TeamPlanStatusType => ({
    standard: {
      _id: '507f1f77bcf86cd799439015',
      teamId: mockTeamId,
      type: SubTypeEnum.standard,
      currentMode: SubModeEnum.month,
      nextMode: SubModeEnum.month,
      currentSubLevel: StandardSubLevelEnum.basic,
      nextSubLevel: StandardSubLevelEnum.basic,
      totalPoints: 100,
      surplusPoints: 100,
      currentExtraDatasetSize: 0,
      maxTeamMember: 5,
      maxAppAmount: 10,
      maxDatasetAmount: 10,
      maxDatasetSize: 100,
      chatHistoryStoreDuration: 30,
      ...(teamModelRequestsPerMinute !== undefined ? { teamModelRequestsPerMinute } : {})
    },
    totalPoints: 100,
    usedPoints: 0,
    datasetMaxSize: 100
  });

  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().commercial.subPlans = undefined;
  });

  it('当实例套餐配置 standard 不存在时直接放行', async () => {
    const getTeamPlanStatusSpy = vi.spyOn(walletUtils, 'getTeamPlanStatus');

    await expect(checkTeamModelPlanPermission(mockTeamId)).resolves.toBeUndefined();
    expect(getTeamPlanStatusSpy).not.toHaveBeenCalled();
  });

  it.each([undefined, 0])(
    '当 teamModelRequestsPerMinute 为 %s 时拒绝并抛出 teamModelNotSupport',
    async (limit) => {
      getTestInstanceConfig().commercial.subPlans = {
        standard: {
          [StandardSubLevelEnum.basic]: basePlanTemplate
        }
      };
      vi.spyOn(walletUtils, 'getTeamPlanStatus').mockResolvedValue(makeTeamPlanStatus(limit));

      await expect(checkTeamModelPlanPermission(mockTeamId)).rejects.toBe(
        ModelErrEnum.teamModelNotSupport
      );
    }
  );

  it('当 teamModelRequestsPerMinute 为正整数时正常通过', async () => {
    getTestInstanceConfig().commercial.subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: basePlanTemplate
      }
    };
    vi.spyOn(walletUtils, 'getTeamPlanStatus').mockResolvedValue(makeTeamPlanStatus(60));

    await expect(checkTeamModelPlanPermission(mockTeamId)).resolves.toBeUndefined();
  });
});

describe('getAppQuotaResource & withTeamResourceQuotaLock', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('maps app, tool, and folder types to distinct quota resources', () => {
    expect(getAppQuotaResource(AppTypeEnum.simple)).toBe('app');
    expect(getAppQuotaResource(AppTypeEnum.workflow)).toBe('app');
    expect(getAppQuotaResource(AppTypeEnum.chatAgent)).toBe('app');
    expect(getAppQuotaResource(AppTypeEnum.workflowTool)).toBe('tool');
    expect(getAppQuotaResource(AppTypeEnum.httpToolSet)).toBe('tool');
    expect(getAppQuotaResource(AppTypeEnum.mcpToolSet)).toBe('tool');
    expect(getAppQuotaResource(AppTypeEnum.folder)).toBe('appFolder');
    expect(getAppQuotaResource(AppTypeEnum.toolFolder)).toBe('appFolder');
  });

  it('uses team scope by default and switches to single instance scope when license limit is enabled', async () => {
    const withLockSpy = vi
      .spyOn(quotaLock, 'withLock')
      .mockImplementation(async (_target, fn) =>
        fn({ signal: new AbortController().signal, assertValid: () => undefined })
      );

    await withTeamResourceQuotaLock({ teamId: mockTeamId, resource: 'app' }, async () => 'ok');
    expect(withLockSpy).toHaveBeenLastCalledWith(
      { scope: 'team', teamId: mockTeamId, resource: 'app' },
      expect.any(Function)
    );

    setTestLicenseActive(true);
    try {
      const licenseData = getTestInstanceConfig().license.data;
      if (!licenseData) {
        throw new Error('Expected active test license fixture');
      }
      licenseData.limits.maxApps = 10;
      licenseData.limits.maxDatasets = 5;
      licenseData.maxApps = 10;
      licenseData.maxDatasets = 5;

      await withTeamResourceQuotaLock({ teamId: mockTeamId, resource: 'app' }, async () => 'ok');
      expect(withLockSpy).toHaveBeenLastCalledWith(
        { scope: 'instance', resource: 'app' },
        expect.any(Function)
      );

      await withTeamResourceQuotaLock(
        { teamId: mockTeamId, resource: 'dataset' },
        async () => 'ok'
      );
      expect(withLockSpy).toHaveBeenLastCalledWith(
        { scope: 'instance', resource: 'dataset' },
        expect.any(Function)
      );

      // 文件夹与工具不受实例 License 上限影响，始终使用团队锁。
      await withTeamResourceQuotaLock(
        { teamId: mockTeamId, resource: 'appFolder' },
        async () => 'ok'
      );
      expect(withLockSpy).toHaveBeenLastCalledWith(
        { scope: 'team', teamId: mockTeamId, resource: 'appFolder' },
        expect.any(Function)
      );
    } finally {
      setTestLicenseActive(false);
    }
  });
});
