import { getTeamPlanStatus, getTeamStandPlan, teamPoint } from '../../support/wallet/sub/utils';
import { MongoApp } from '../../core/app/schema';
import { MongoDataset } from '../../core/dataset/schema';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { SystemErrEnum } from '@fastgpt/global/common/error/code/system';
import type { TeamPlanStatusType } from '@fastgpt/global/support/wallet/sub/type';
import { AppTypeList, ToolTypeList, AppFolderTypeList } from '@fastgpt/global/core/app/constants';
import { countEffectiveTeamMembers } from '../user/team/controller';
import { getVectorCountByTeamId } from '../../common/vectorDB/controller';
import { ReadPreference } from '../../common/mongo';
import { getSystemInstanceConfig } from '../../common/system/systemInstanceConfig/runtime';
import { logInstanceConfigRead } from '../../common/system/migrationCoverageLog';

export type TeamAIPointBalance = Pick<TeamPlanStatusType, 'totalPoints' | 'usedPoints'>;

/** 按套餐余额判断是否还有可用积分，null 表示不限额。 */
export const hasTeamAIPoints = ({ totalPoints, usedPoints }: TeamAIPointBalance) =>
  totalPoints === null || usedPoints === null || usedPoints < totalPoints;

export const checkTeamAIPoints = async (
  teamId: string,
  { refreshBalance = false }: { refreshBalance?: boolean } = {}
) => {
  if (!getSystemInstanceConfig().commercial.subPlans?.standard) return;

  const { totalPoints, usedPoints } = refreshBalance
    ? await getTeamPlanStatus({ teamId })
    : await teamPoint.getTeamPoints({ teamId });

  if (!hasTeamAIPoints({ totalPoints, usedPoints })) {
    return Promise.reject(TeamErrEnum.aiPointsNotEnough);
  }

  return {
    totalPoints,
    usedPoints
  };
};

export const checkTeamMemberLimit = async (teamId: string, newCount: number) => {
  const [{ standard }, memberCount] = await Promise.all([
    getTeamStandPlan({
      teamId,
      // 成员上限属于强一致的权限校验，不能接受从库复制延迟导致放行超额成员。
      readPreference: ReadPreference.PRIMARY
    }),
    countEffectiveTeamMembers(teamId)
  ]);

  if (standard?.maxTeamMember && newCount + memberCount > standard.maxTeamMember) {
    return Promise.reject(TeamErrEnum.teamOverSize);
  }
};

export const checkTeamDatasetFolderLimit = async ({
  teamId,
  amount = 1
}: {
  teamId: string;
  amount?: number;
}) => {
  const folderCount = await MongoDataset.countDocuments({
    teamId,
    type: DatasetTypeEnum.folder
  });
  const maxDatasetFolderAmount = getSystemInstanceConfig().resource.datasetFolderMaxAmount;
  logInstanceConfigRead({
    callsite: 'runtime.support.permission.teamLimit.checkTeamDatasetFolderLimit',
    fields: [{ path: 'resource.datasetFolderMaxAmount', value: maxDatasetFolderAmount }]
  });
  if (folderCount + amount > maxDatasetFolderAmount) {
    return Promise.reject(TeamErrEnum.datasetFolderAmountNotEnough);
  }
};

/** 按 Agent、工具、文件夹分别校验新增数量，Agent 口径与账号资源用量共用 AppTypeList。 */
export const checkTeamAppTypeLimit = async ({
  teamId,
  appCheckType,
  amount = 1
}: {
  teamId: string;
  appCheckType: 'app' | 'tool' | 'folder';
  amount?: number;
}) => {
  if (appCheckType === 'app') {
    const [{ standard }, appCount] = await Promise.all([
      getTeamStandPlan({ teamId, readPreference: ReadPreference.PRIMARY }),
      MongoApp.countDocuments({
        teamId,
        type: {
          $in: AppTypeList
        }
      })
    ]);

    if (standard?.maxAppAmount && appCount + amount > standard.maxAppAmount) {
      return Promise.reject(TeamErrEnum.appAmountNotEnough);
    }

    // 同一次校验使用同一份授权快照，避免查询期间配置更新导致上限前后不一致。
    const maxApps = getSystemInstanceConfig().license.data?.maxApps;
    if (maxApps && typeof maxApps === 'number') {
      const totalApps = await MongoApp.countDocuments({
        type: {
          $in: AppTypeList
        }
      });
      if (totalApps + amount > maxApps) {
        return Promise.reject(SystemErrEnum.licenseAppAmountLimit);
      }
    }
  } else if (appCheckType === 'tool') {
    const toolCount = await MongoApp.countDocuments({
      teamId,
      type: {
        $in: ToolTypeList
      }
    });
    const maxToolAmount = 1000;
    if (toolCount + amount > maxToolAmount) {
      return Promise.reject(TeamErrEnum.pluginAmountNotEnough);
    }
  } else if (appCheckType === 'folder') {
    const folderCount = await MongoApp.countDocuments({
      teamId,
      type: {
        $in: AppFolderTypeList
      }
    });
    const maxAppFolderAmount = getSystemInstanceConfig().resource.appFolderMaxAmount;
    logInstanceConfigRead({
      callsite: 'runtime.support.permission.teamLimit.checkTeamAppTypeLimit',
      fields: [{ path: 'resource.appFolderMaxAmount', value: maxAppFolderAmount }]
    });
    if (folderCount + amount > maxAppFolderAmount) {
      return Promise.reject(TeamErrEnum.appFolderAmountNotEnough);
    }
  }
};

/** 校验训练配额并返回同次读取的积分余额，供追加文档时使用。 */
export const checkDatasetIndexLimit = async ({
  teamId,
  insertLen = 0
}: {
  teamId: string;
  insertLen?: number;
}): Promise<TeamAIPointBalance> => {
  const [{ standard, totalPoints, usedPoints, datasetMaxSize }, usedDatasetIndexSize] =
    await Promise.all([getTeamPlanStatus({ teamId }), getVectorCountByTeamId(teamId)]);

  const teamPoints = { totalPoints, usedPoints };
  if (!standard) return teamPoints;

  if (datasetMaxSize !== null && usedDatasetIndexSize + insertLen >= datasetMaxSize) {
    return Promise.reject(TeamErrEnum.datasetSizeNotEnough);
  }

  if (!hasTeamAIPoints(teamPoints)) {
    return Promise.reject(TeamErrEnum.aiPointsNotEnough);
  }
  return teamPoints;
};

export const checkTeamDatasetLimit = async (teamId: string) => {
  const [{ standard }, datasetCount] = await Promise.all([
    getTeamStandPlan({ teamId }),
    MongoDataset.countDocuments({
      teamId,
      type: { $ne: DatasetTypeEnum.folder }
    })
  ]);

  // User check
  if (standard?.maxDatasetAmount && datasetCount >= standard.maxDatasetAmount) {
    return Promise.reject(TeamErrEnum.datasetAmountNotEnough);
  }

  // 同一次校验使用同一份授权快照，避免查询期间配置更新导致上限前后不一致。
  const maxDatasets = getSystemInstanceConfig().license.data?.maxDatasets;
  if (maxDatasets && typeof maxDatasets === 'number') {
    const totalDatasets = await MongoDataset.countDocuments({
      type: { $ne: DatasetTypeEnum.folder }
    });
    if (totalDatasets >= maxDatasets) {
      return Promise.reject(SystemErrEnum.licenseDatasetAmountLimit);
    }
  }
};

export const checkTeamDatasetSyncPermission = async (teamId: string) => {
  const { standard } = await getTeamStandPlan({
    teamId
  });

  if (standard && !standard?.websiteSyncPerDataset) {
    return Promise.reject(TeamErrEnum.websiteSyncNotEnough);
  }
};

export const checkTeamSandboxPermission = async (teamId: string) => {
  if (!getSystemInstanceConfig().commercial.subPlans?.standard) return;

  const { standard } = await getTeamStandPlan({
    teamId
  });

  if (standard && !standard?.enableSandbox) {
    return Promise.reject(TeamErrEnum.sandboxNotSupport);
  }
};
