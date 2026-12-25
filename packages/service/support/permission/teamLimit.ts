import { runTransactionalReadPair } from '@fastgpt/dal/db/base';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { quotaLock, type QuotaLockResource } from '@fastgpt/dal/redis/lease/quotaLock';
import type { RedisLeaseContext } from '@fastgpt/dal/redis/caches';
import { getTeamPlanStatus, getTeamStandPlan, teamPoint } from '../../support/wallet/sub/utils';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { SystemErrEnum } from '@fastgpt/global/common/error/code/system';
import type { TeamPlanStatusType } from '@fastgpt/global/support/wallet/sub/type';
import {
  type AppTypeEnum,
  AppTypeList,
  ToolTypeList,
  AppFolderTypeList
} from '@fastgpt/global/core/app/constants';
import { countEffectiveTeamMembers } from '../user/team/controller';
import { getVectorCountByTeamId } from '../../common/vectorDB/controller';
import { getSystemInstanceConfig } from '../../common/system/systemInstanceConfig/runtime';

/** 将应用类型映射为配额锁对应的资源域，确保普通应用、工具与文件夹互不阻塞。 */
export const getAppQuotaResource = (type: AppTypeEnum): 'app' | 'tool' | 'appFolder' => {
  if (AppFolderTypeList.includes(type)) return 'appFolder';
  if (ToolTypeList.includes(type)) return 'tool';
  return 'app';
};

/**
 * 串行化「配额计数校验 + 资源创建提交」临界区，防止并发绕过团队或 License 数量上限。
 * 启用实例级 License 上限时直接持单把实例锁（天然覆盖同团队互斥），否则持团队锁。
 */
export const withTeamResourceQuotaLock = <T>(
  { teamId, resource }: { teamId: string; resource: QuotaLockResource },
  fn: (lease: RedisLeaseContext) => Promise<T>
): Promise<T> => {
  const licenseData = getSystemInstanceConfig().license.data;
  const isInstanceWide =
    (resource === 'app' && typeof licenseData?.maxApps === 'number' && licenseData.maxApps > 0) ||
    (resource === 'dataset' &&
      typeof licenseData?.maxDatasets === 'number' &&
      licenseData.maxDatasets > 0);

  return quotaLock.withLock(
    isInstanceWide ? { scope: 'instance', resource } : { scope: 'team', teamId, resource },
    fn
  );
};

export type TeamAIPointBalance = Pick<
  TeamPlanStatusType,
  'totalPoints' | 'usedPoints' | 'remainingPoints'
>;

/** 优先比较原始余量，避免极小正值被总量与用量的浮点减法抹掉。兼容旧的双字段快照。 */
export const hasTeamAIPoints = ({
  totalPoints,
  usedPoints,
  remainingPoints
}: TeamAIPointBalance) =>
  remainingPoints === undefined
    ? totalPoints === null || usedPoints === null || usedPoints < totalPoints
    : remainingPoints === null || remainingPoints > 0;

export const checkTeamAIPoints = async (
  teamId: string,
  { refreshBalance = false }: { refreshBalance?: boolean } = {}
) => {
  if (!getSystemInstanceConfig().commercial.subPlans?.standard) return;

  const balance = refreshBalance
    ? await getTeamPlanStatus({ teamId })
    : await teamPoint.getTeamPoints({ teamId });

  const { totalPoints, usedPoints } = balance;
  const remainingPoints =
    'surplusPoints' in balance ? balance.surplusPoints : balance.remainingPoints;
  if (!hasTeamAIPoints({ totalPoints, usedPoints, remainingPoints })) {
    return Promise.reject(TeamErrEnum.aiPointsNotEnough);
  }

  return {
    totalPoints,
    usedPoints
  };
};

/** 校验团队成员数量上限（支持 `{ teamId, newCount, tx }` 在事务快照内串行校验，并兼容旧位置参数调用）。 */
export function checkTeamMemberLimit(params: {
  teamId: string;
  newCount: number;
  tx?: DbSession;
}): Promise<void>;
export function checkTeamMemberLimit(teamId: string, newCount: number): Promise<void>;
export async function checkTeamMemberLimit(
  teamIdOrParams: string | { teamId: string; newCount: number; tx?: DbSession },
  newCountArg?: number
): Promise<void> {
  const { teamId, newCount, tx } =
    typeof teamIdOrParams === 'string'
      ? { teamId: teamIdOrParams, newCount: newCountArg ?? 0, tx: undefined }
      : teamIdOrParams;

  const [{ standard }, memberCount] = await runTransactionalReadPair({
    tx,
    runFirst: () =>
      getTeamStandPlan({
        teamId,
        // 成员上限属于强一致的权限校验，不能接受从库复制延迟导致放行超额成员。
        readPreference: 'primary',
        tx
      }),
    runSecond: () => countEffectiveTeamMembers(teamId, { tx })
  });

  if (standard?.maxTeamMember && newCount + memberCount > standard.maxTeamMember) {
    return Promise.reject(TeamErrEnum.teamOverSize);
  }
}

export const checkTeamDatasetFolderLimit = async ({
  teamId,
  amount = 1
}: {
  teamId: string;
  amount?: number;
}) => {
  const folderCount = await injectRepo(DatasetRepoToken).count({
    teamId: String(teamId),
    type: DatasetTypeEnum.folder
  });
  const maxDatasetFolderAmount = getSystemInstanceConfig().resource.datasetFolderMaxAmount;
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
  const appRepo = injectRepo(AppRepoToken);
  if (appCheckType === 'app') {
    const [{ standard }, appCount] = await Promise.all([
      getTeamStandPlan({ teamId, readPreference: 'primary' }),
      appRepo.count({
        teamId,
        types: AppTypeList
      })
    ]);

    if (standard?.maxAppAmount && appCount + amount > standard.maxAppAmount) {
      return Promise.reject(TeamErrEnum.appAmountNotEnough);
    }

    // 同一次校验使用同一份授权快照，避免查询期间配置更新导致上限前后不一致。
    const maxApps = getSystemInstanceConfig().license.data?.maxApps;
    if (maxApps && typeof maxApps === 'number') {
      const totalApps = await appRepo.count({
        types: AppTypeList
      });
      if (totalApps + amount > maxApps) {
        return Promise.reject(SystemErrEnum.licenseAppAmountLimit);
      }
    }
  } else if (appCheckType === 'tool') {
    const toolCount = await appRepo.count({
      teamId,
      types: ToolTypeList
    });
    const maxToolAmount = 1000;
    if (toolCount + amount > maxToolAmount) {
      return Promise.reject(TeamErrEnum.pluginAmountNotEnough);
    }
  } else if (appCheckType === 'folder') {
    const folderCount = await appRepo.count({
      teamId,
      types: AppFolderTypeList
    });
    const maxAppFolderAmount = getSystemInstanceConfig().resource.appFolderMaxAmount;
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
  const [
    { standard, totalPoints, usedPoints, remainingPoints, datasetMaxSize },
    usedDatasetIndexSize
  ] = await Promise.all([getTeamPlanStatus({ teamId }), getVectorCountByTeamId(teamId)]);

  const teamPoints = {
    totalPoints,
    usedPoints,
    ...(remainingPoints !== undefined ? { remainingPoints } : {})
  };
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
  const datasetRepo = injectRepo(DatasetRepoToken);
  const [{ standard }, datasetCount] = await Promise.all([
    getTeamStandPlan({ teamId, readPreference: 'primary' }),
    datasetRepo.count({
      teamId: String(teamId),
      excludeFolder: true
    })
  ]);

  // User check
  if (standard?.maxDatasetAmount && datasetCount >= standard.maxDatasetAmount) {
    return Promise.reject(TeamErrEnum.datasetAmountNotEnough);
  }

  // 同一次校验使用同一份授权快照，避免查询期间配置更新导致上限前后不一致。
  const maxDatasets = getSystemInstanceConfig().license.data?.maxDatasets;
  if (maxDatasets && typeof maxDatasets === 'number') {
    const totalDatasets = await datasetRepo.count({
      excludeFolder: true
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

/**
 * 校验团队当前套餐是否支持使用团队模型：
 * 仅在商业套餐体系启用（`subPlans.standard` 存在）时生效；`teamModelRequestsPerMinute` 未配置或为 0 均拒绝。
 */
export const checkTeamModelPlanPermission = async (teamId: string) => {
  if (!getSystemInstanceConfig().commercial.subPlans?.standard) return;

  const { standard } = await getTeamPlanStatus({ teamId });
  if (!standard?.teamModelRequestsPerMinute || standard.teamModelRequestsPerMinute <= 0) {
    return Promise.reject(ModelErrEnum.teamModelNotSupport);
  }
};
