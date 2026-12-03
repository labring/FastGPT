import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  checkTeamAIPoints,
  checkTeamMemberLimit,
  checkTeamAppTypeLimit,
  checkTeamDatasetFolderLimit,
  checkDatasetIndexLimit,
  checkTeamDatasetLimit,
  checkTeamDatasetSyncPermission,
  checkTeamSandboxPermission,
  getAppQuotaResource,
  withTeamResourceQuotaLock
} from '@fastgpt/service/support/permission/teamLimit';
import { LeaseCache, RedisLeaseLostError } from '@fastgpt/dal/redis/caches';
import * as walletUtils from '@fastgpt/service/support/wallet/sub/utils';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { MongoTeamMember } from '@fastgpt/service/support/user/team/teamMemberSchema';
import * as vectorController from '@fastgpt/service/common/vectorDB/controller';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { SystemErrEnum } from '@fastgpt/global/common/error/code/system';
import { AppTypeEnum, AppTypeList } from '@fastgpt/global/core/app/constants';
import { effectiveTeamMemberStatuses } from '@fastgpt/global/support/user/team/constant';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { StandardSubLevelEnum } from '@fastgpt/global/support/wallet/sub/constants';

beforeEach(() => {
  global.systemInstanceConfig = createDefaultInstanceConfig();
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
    vi.spyOn(MongoTeamMember, 'countDocuments').mockResolvedValue(5);

    const mockStandard = {
      standard: {
        maxTeamMember: 10
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamMemberLimit(mockTeamId, 3)).resolves.toBeUndefined();
  });

  it('当新增成员后超过限制时抛出错误', async () => {
    vi.spyOn(MongoTeamMember, 'countDocuments').mockResolvedValue(8);

    const mockStandard = {
      standard: {
        maxTeamMember: 10
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamMemberLimit(mockTeamId, 3)).rejects.toBe(TeamErrEnum.teamOverSize);
  });

  it('当新增成员后刚好达到限制时正常通过', async () => {
    vi.spyOn(MongoTeamMember, 'countDocuments').mockResolvedValue(8);

    const mockStandard = {
      standard: {
        maxTeamMember: 10
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamMemberLimit(mockTeamId, 2)).resolves.toBeUndefined();
  });

  it('当 maxTeamMember 未设置时不限制', async () => {
    vi.spyOn(MongoTeamMember, 'countDocuments').mockResolvedValue(100);

    const mockStandard = {
      standard: {}
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamMemberLimit(mockTeamId, 50)).resolves.toBeUndefined();
  });

  it('查询时仅统计有效在册状态成员（排除已离开与待确认离开）', async () => {
    const countSpy = vi.spyOn(MongoTeamMember, 'countDocuments').mockResolvedValue(5);

    const mockStandard = {
      standard: {
        maxTeamMember: 10
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await checkTeamMemberLimit(mockTeamId, 2);

    expect(countSpy).toHaveBeenCalledWith({
      teamId: mockTeamId,
      status: { $in: [...effectiveTeamMemberStatuses] }
    });
  });
});

describe('checkTeamAppTypeLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().license.data = undefined;
  });

  describe('app 类型检查', () => {
    it('当应用数量未超限时正常通过', async () => {
      vi.spyOn(MongoApp, 'countDocuments').mockResolvedValue(30);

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
      vi.spyOn(MongoApp, 'countDocuments').mockResolvedValue(45);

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
      vi.spyOn(MongoApp, 'countDocuments').mockResolvedValue(100);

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
      vi.spyOn(MongoApp, 'countDocuments').mockResolvedValue(49);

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
      const countSpy = vi.spyOn(MongoApp, 'countDocuments').mockResolvedValue(30);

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
        type: {
          $in: AppTypeList
        }
      });
    });

    it.each([99, 100])('系统配额将新增数量计入边界：已有 %s 个', async (totalApps) => {
      const countSpy = vi
        .spyOn(MongoApp, 'countDocuments')
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(totalApps);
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
      expect(countSpy).toHaveBeenLastCalledWith({ type: { $in: AppTypeList } });
      expect(standardSpy).toHaveBeenCalledWith({ teamId: mockTeamId, readPreference: 'primary' });
    });

    it('当系统许可证限制存在且超限时抛出系统错误', async () => {
      vi.spyOn(MongoApp, 'countDocuments')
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
      vi.spyOn(MongoApp, 'countDocuments').mockResolvedValueOnce(30).mockResolvedValueOnce(80);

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
      vi.spyOn(MongoApp, 'countDocuments').mockResolvedValue(500);

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'tool',
          amount: 100
        })
      ).resolves.toBeUndefined();
    });

    it('当工具数量超过 1000 时抛出错误', async () => {
      vi.spyOn(MongoApp, 'countDocuments').mockResolvedValue(950);

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'tool',
          amount: 100
        })
      ).rejects.toBe(TeamErrEnum.pluginAmountNotEnough);
    });

    it('当工具数量刚好达到 1000 时正常通过', async () => {
      vi.spyOn(MongoApp, 'countDocuments').mockResolvedValue(999);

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
      vi.spyOn(MongoApp, 'countDocuments').mockResolvedValue(500);

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'folder',
          amount: 100
        })
      ).resolves.toBeUndefined();
    });

    it('当文件夹数量超过 1000 时抛出错误', async () => {
      vi.spyOn(MongoApp, 'countDocuments').mockResolvedValue(950);

      await expect(
        checkTeamAppTypeLimit({
          teamId: mockTeamId,
          appCheckType: 'folder',
          amount: 100
        })
      ).rejects.toBe(TeamErrEnum.appFolderAmountNotEnough);
    });

    it('当文件夹数量刚好达到 1000 时正常通过', async () => {
      vi.spyOn(MongoApp, 'countDocuments').mockResolvedValue(999);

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
    vi.spyOn(MongoDataset, 'countDocuments').mockResolvedValue(500);

    await expect(
      checkTeamDatasetFolderLimit({
        teamId: mockTeamId,
        amount: 100
      })
    ).resolves.toBeUndefined();
  });

  it('当知识库文件夹数量超过上限时抛出错误', async () => {
    vi.spyOn(MongoDataset, 'countDocuments').mockResolvedValue(950);

    await expect(
      checkTeamDatasetFolderLimit({
        teamId: mockTeamId,
        amount: 100
      })
    ).rejects.toBe(TeamErrEnum.datasetFolderAmountNotEnough);
  });

  it('当知识库文件夹数量刚好达到上限时正常通过', async () => {
    vi.spyOn(MongoDataset, 'countDocuments').mockResolvedValue(999);

    await expect(
      checkTeamDatasetFolderLimit({
        teamId: mockTeamId,
        amount: 1
      })
    ).resolves.toBeUndefined();
  });

  it('查询时只统计知识库 folder 类型', async () => {
    const countSpy = vi.spyOn(MongoDataset, 'countDocuments').mockResolvedValue(0);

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
    vi.spyOn(MongoDataset, 'countDocuments').mockResolvedValue(10);

    const mockStandard = {
      standard: {
        maxDatasetAmount: 20
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamDatasetLimit(mockTeamId)).resolves.toBeUndefined();
  });

  it('当数据集数量超限时抛出错误', async () => {
    vi.spyOn(MongoDataset, 'countDocuments').mockResolvedValue(20);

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
    vi.spyOn(MongoDataset, 'countDocuments').mockResolvedValue(20);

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
    vi.spyOn(MongoDataset, 'countDocuments').mockResolvedValue(100);

    const mockStandard = {
      standard: {}
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await expect(checkTeamDatasetLimit(mockTeamId)).resolves.toBeUndefined();
  });

  it('查询时排除文件夹类型', async () => {
    const countSpy = vi.spyOn(MongoDataset, 'countDocuments').mockResolvedValue(10);

    const mockStandard = {
      standard: {
        maxDatasetAmount: 20
      }
    };
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue(mockStandard as any);

    await checkTeamDatasetLimit(mockTeamId);

    expect(countSpy).toHaveBeenCalledWith({
      teamId: mockTeamId,
      type: { $ne: DatasetTypeEnum.folder }
    });
  });

  it('当系统许可证限制存在且超限时抛出系统错误', async () => {
    vi.spyOn(MongoDataset, 'countDocuments')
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
    vi.spyOn(MongoDataset, 'countDocuments').mockResolvedValueOnce(10).mockResolvedValueOnce(80);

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
    const countSpy = vi
      .spyOn(MongoDataset, 'countDocuments')
      .mockResolvedValueOnce(10)
      .mockResolvedValueOnce(80);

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
      type: { $ne: DatasetTypeEnum.folder }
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

describe('withTeamResourceQuotaLock', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    getTestInstanceConfig().license.data = undefined;
  });

  it('将应用类型正确映射到配额资源桶', () => {
    expect(getAppQuotaResource(AppTypeEnum.simple)).toBe('app');
    expect(getAppQuotaResource(AppTypeEnum.workflow)).toBe('app');
    expect(getAppQuotaResource(AppTypeEnum.chatAgent)).toBe('app');
    expect(getAppQuotaResource(AppTypeEnum.workflowTool)).toBe('tool');
    expect(getAppQuotaResource(AppTypeEnum.mcpToolSet)).toBe('tool');
    expect(getAppQuotaResource(AppTypeEnum.httpToolSet)).toBe('tool');
    expect(getAppQuotaResource(AppTypeEnum.folder)).toBe('appFolder');
    expect(getAppQuotaResource(AppTypeEnum.toolFolder)).toBe('appFolder');
  });

  it('无实例 License 上限时按团队与资源类型串行化并发请求并排队执行', async () => {
    const withConcurrencySpy = vi.spyOn(LeaseCache.prototype, 'withConcurrency');
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let allowFirstExit: (() => void) | undefined;
    const firstHold = new Promise<void>((resolve) => {
      allowFirstExit = resolve;
    });

    const first = withTeamResourceQuotaLock({ teamId: mockTeamId, resource: 'app' }, async () => {
      order.push('first:start');
      releaseFirst?.();
      await firstHold;
      order.push('first:end');
      return 'first';
    });

    await firstEntered;

    const second = withTeamResourceQuotaLock({ teamId: mockTeamId, resource: 'app' }, async () => {
      order.push('second:start');
      order.push('second:end');
      return 'second';
    });

    const otherResource = withTeamResourceQuotaLock(
      { teamId: mockTeamId, resource: 'dataset' },
      async () => {
        order.push('dataset:run');
        return 'dataset';
      }
    );

    await expect(otherResource).resolves.toBe('dataset');
    expect(order).toEqual(['first:start', 'dataset:run']);

    allowFirstExit?.();
    await expect(Promise.all([first, second])).resolves.toEqual(['first', 'second']);
    expect(order).toEqual([
      'first:start',
      'dataset:run',
      'first:end',
      'second:start',
      'second:end'
    ]);
    expect(withConcurrencySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        key: `quota:team:${mockTeamId}:app`,
        concurrency: 1
      })
    );
  });

  it('配置实例 License 上限时按 instance → team 固定顺序加锁，跨团队与同团队均严格互斥', async () => {
    const withConcurrencySpy = vi.spyOn(LeaseCache.prototype, 'withConcurrency');
    getTestInstanceConfig().license.data = { maxApps: 10, maxDatasets: 5 };

    await withTeamResourceQuotaLock({ teamId: mockTeamId, resource: 'app' }, async () => 'ok');
    await withTeamResourceQuotaLock({ teamId: mockTeamId, resource: 'dataset' }, async () => 'ok');

    expect(withConcurrencySpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ key: 'quota:instance:app', concurrency: 1 })
    );
    expect(withConcurrencySpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ key: `quota:team:${mockTeamId}:app`, concurrency: 1 })
    );
    expect(withConcurrencySpy).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ key: 'quota:instance:dataset', concurrency: 1 })
    );
    expect(withConcurrencySpy).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({ key: `quota:team:${mockTeamId}:dataset`, concurrency: 1 })
    );
  });

  it('License 配置热切换期间，同一团队在途请求仍保持严格互斥且等待者自动升级实例锁', async () => {
    const acquiredKeys: string[] = [];
    const originalWithConcurrency = LeaseCache.prototype.withConcurrency;
    vi.spyOn(LeaseCache.prototype, 'withConcurrency').mockImplementation(function (
      this: LeaseCache,
      options
    ) {
      acquiredKeys.push(options.key);
      return originalWithConcurrency.call(this, options);
    });

    const events: string[] = [];
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      markFirstEntered = resolve;
    });
    let releaseFirst!: () => void;
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    // 1. 请求 A 在无 License 快照下进入团队锁
    const reqA = withTeamResourceQuotaLock({ teamId: mockTeamId, resource: 'app' }, async () => {
      events.push('A:start');
      markFirstEntered();
      await firstHold;
      events.push('A:end');
      return 'A';
    });
    await firstEntered;

    // 2. 请求 B 在无 License 快照下开始等待团队锁；随后运行期热更新开启 maxApps
    const reqB = withTeamResourceQuotaLock({ teamId: mockTeamId, resource: 'app' }, async () => {
      events.push('B:start');
      events.push('B:end');
      return 'B';
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    getTestInstanceConfig().license.data = { maxApps: 10 };

    // 3. 请求 C 在新 License 快照下进入（先拿 instance 锁，再等 team 锁），同样不能与 A 并发
    const reqC = withTeamResourceQuotaLock({ teamId: mockTeamId, resource: 'app' }, async () => {
      events.push('C:start');
      events.push('C:end');
      return 'C';
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(['A:start']);

    releaseFirst();
    await expect(Promise.all([reqA, reqB, reqC])).resolves.toEqual(['A', 'B', 'C']);

    // 验证 A 完整结束后 B/C 才依次进入，且期间未出现重叠执行
    expect(events.slice(0, 2)).toEqual(['A:start', 'A:end']);
    expect(events).toHaveLength(6);
    expect(events[2].slice(0, 1)).toBe(events[3].slice(0, 1));
    expect(events[4].slice(0, 1)).toBe(events[5].slice(0, 1));
    // B 等待期间检测到 License 开启后，应释放团队锁并按 instance → team 顺序重入获取
    expect(
      acquiredKeys.filter((key) => key === 'quota:instance:app').length
    ).toBeGreaterThanOrEqual(2);
  });

  it('请求已进入团队锁回调后才开启实例上限时，不同团队并发仍通过重入实例锁严格互斥', async () => {
    const teamA = '507f1f77bcf86cd799439011';
    const teamB = '507f1f77bcf86cd799439022';
    let totalApps = 0;

    let markTeamAInPlanRead!: () => void;
    const teamAInPlanRead = new Promise<void>((resolve) => {
      markTeamAInPlanRead = resolve;
    });
    let releaseTeamAPlanRead!: () => void;
    const teamAPlanGate = new Promise<void>((resolve) => {
      releaseTeamAPlanRead = resolve;
    });
    let markTeamBInCritical!: () => void;
    const teamBInCritical = new Promise<void>((resolve) => {
      markTeamBInCritical = resolve;
    });
    let releaseTeamBCritical!: () => void;
    const teamBCriticalGate = new Promise<void>((resolve) => {
      releaseTeamBCritical = resolve;
    });
    let markTeamARequestedInstanceLock!: () => void;
    const teamARequestedInstanceLock = new Promise<void>((resolve) => {
      markTeamARequestedInstanceLock = resolve;
    });

    let instanceLockAttempts = 0;
    const originalWithConcurrency = LeaseCache.prototype.withConcurrency;
    vi.spyOn(LeaseCache.prototype, 'withConcurrency').mockImplementation(function (
      this: LeaseCache,
      options
    ) {
      if (options.key === 'quota:instance:app') {
        instanceLockAttempts += 1;
        // 第 1 次由 Team B 申请，第 2 次即 Team A 释放团队锁后升级申请实例锁
        if (instanceLockAttempts === 2) {
          markTeamARequestedInstanceLock();
        }
      }
      return originalWithConcurrency.call(this, options);
    });

    let teamAPlanCalls = 0;
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockImplementation(async ({ teamId }) => {
      if (teamId === teamA) {
        teamAPlanCalls += 1;
        if (teamAPlanCalls === 1) {
          markTeamAInPlanRead();
          await teamAPlanGate;
        }
      }
      return { standard: undefined };
    });
    vi.spyOn(MongoApp, 'countDocuments').mockImplementation(async () => totalApps);

    // 1. 无 License 时 Team A 已进入团队锁临界区，并在异步读取套餐时挂起
    const reqA = withTeamResourceQuotaLock({ teamId: teamA, resource: 'app' }, async (lease) => {
      await checkTeamAppTypeLimit({ teamId: teamA, appCheckType: 'app' });
      lease.assertValid();
      totalApps += 1;
      return 'teamA-created';
    });
    await teamAInPlanRead;

    // 2. Team A 已在临界区内时热更新开启实例上限 maxApps = 1，随后 Team B 并发创建并持有实例锁
    getTestInstanceConfig().license.data = { maxApps: 1 };
    const reqB = withTeamResourceQuotaLock({ teamId: teamB, resource: 'app' }, async (lease) => {
      await checkTeamAppTypeLimit({ teamId: teamB, appCheckType: 'app' });
      markTeamBInCritical();
      await teamBCriticalGate;
      lease.assertValid();
      totalApps += 1;
      return 'teamB-created';
    });
    await teamBInCritical;

    // 3. 放行 Team A 并等待其确已触发第二次实例锁申请，再验证尚未出现提前写入
    releaseTeamAPlanRead();
    await teamARequestedInstanceLock;
    expect(totalApps).toBe(0);

    // 4. 放行 Team B 提交后，Team A 取得实例锁重算看到 totalApps = 1，被实例上限拒绝
    releaseTeamBCritical();
    await expect(reqB).resolves.toBe('teamB-created');
    await expect(reqA).rejects.toBe(SystemErrEnum.licenseAppAmountLimit);
    expect(totalApps).toBe(1);
    expect(teamAPlanCalls).toBe(2);
  });

  it('已过配额校验但尚未提交时热更新开启实例上限，提交前 assertValid 中止并升级重入实例锁', async () => {
    const teamA = '507f1f77bcf86cd799439011';
    let totalDatasets = 0;
    let attempts = 0;
    vi.spyOn(walletUtils, 'getTeamStandPlan').mockResolvedValue({
      standard: undefined
    });
    vi.spyOn(MongoDataset, 'countDocuments').mockImplementation(async () => totalDatasets);

    const req = withTeamResourceQuotaLock({ teamId: teamA, resource: 'dataset' }, async (lease) => {
      attempts += 1;
      await checkTeamDatasetLimit(teamA);
      if (attempts === 1) {
        // 模拟校验后、提交前其他团队已占满新开启的 License 上限
        getTestInstanceConfig().license.data = { maxDatasets: 1 };
        totalDatasets = 1;
      }
      lease.assertValid();
      totalDatasets += 1;
      return 'created';
    });

    await expect(req).rejects.toBe(SystemErrEnum.licenseDatasetAmountLimit);
    expect(attempts).toBe(2);
    expect(totalDatasets).toBe(1);
  });

  it('临界区已确认提交后才触发失租时保留已提交结果，提交前失租仍正常抛错', async () => {
    // 1. 提交后失租（模拟 LeaseCache.runWithLease 在 fn 返回后末次 assertValid 抛 RedisLeaseLostError）
    const withConcurrencySpy = vi
      .spyOn(LeaseCache.prototype, 'withConcurrency')
      .mockImplementationOnce(async ({ fn, key, label }) => {
        await fn({
          signal: new AbortController().signal,
          assertValid: () => {}
        });
        throw new RedisLeaseLostError({ key, label });
      });

    await expect(
      withTeamResourceQuotaLock({ teamId: mockTeamId, resource: 'app' }, async () => 'committed-id')
    ).resolves.toBe('committed-id');

    // 2. 提交前失租（事务内 assertValid 抛错导致临界区未完成）必须继续向上抛出
    withConcurrencySpy.mockImplementationOnce(async ({ fn, key, label }) => {
      return await fn({
        signal: new AbortController().signal,
        assertValid: () => {
          throw new RedisLeaseLostError({ key, label });
        }
      });
    });

    await expect(
      withTeamResourceQuotaLock({ teamId: mockTeamId, resource: 'app' }, async (lease) => {
        lease.assertValid();
        return 'should-not-commit';
      })
    ).rejects.toBeInstanceOf(RedisLeaseLostError);
  });

  it('同异步调用链内支持同 key 重入且复用外层租约不死锁', async () => {
    const withConcurrencySpy = vi.spyOn(LeaseCache.prototype, 'withConcurrency');

    const result = await withTeamResourceQuotaLock(
      { teamId: mockTeamId, resource: 'app' },
      async (outerLease) => {
        return await withTeamResourceQuotaLock(
          { teamId: mockTeamId, resource: 'app' },
          async (innerLease) => {
            expect(innerLease).toBe(outerLease);
            return 'reentrant';
          }
        );
      }
    );

    expect(result).toBe('reentrant');
    expect(withConcurrencySpy).toHaveBeenCalledTimes(1);
  });
});
