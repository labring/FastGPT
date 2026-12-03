import { AsyncLocalStorage } from 'node:async_hooks';
import { LeaseCache, RedisLeaseLostError, type RedisLeaseContext } from '@fastgpt/dal/redis/caches';
import { getTeamPlanStatus, getTeamStandPlan, teamPoint } from '../../support/wallet/sub/utils';
import { MongoApp } from '../../core/app/schema';
import { MongoDataset } from '../../core/dataset/schema';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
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
import { ReadPreference } from '../../common/mongo';
import { getSystemInstanceConfig } from '../../common/system/systemInstanceConfig/runtime';
import { logInstanceConfigRead } from '../../common/system/migrationCoverageLog';
import { getLogger, LogCategories } from '../../common/logger';

const logger = getLogger(LogCategories.MODULE.PERMISSION);

const RESOURCE_QUOTA_LOCK_TTL_MS = 30_000;
const RESOURCE_QUOTA_LOCK_WAIT_TIMEOUT_MS = 15_000;
const RESOURCE_QUOTA_LOCK_RETRY_INTERVAL_MS = 50;
const MAX_INSTANCE_LOCK_UPGRADE_RETRIES = 2;

const resourceQuotaLeaseCache = new LeaseCache();
const heldResourceQuotaLeases = new AsyncLocalStorage<ReadonlyMap<string, RedisLeaseContext>>();

class InstanceQuotaLockUpgradeError extends Error {
  constructor() {
    super('Instance quota limit enabled while acquiring team quota lock');
  }
}

export type TeamResourceQuotaType = 'app' | 'tool' | 'appFolder' | 'dataset' | 'datasetFolder';

/** 将应用类型映射为配额串行锁对应的资源桶，确保目录、工具与普通应用互不阻塞。 */
export const getAppQuotaResource = (type: AppTypeEnum): 'app' | 'tool' | 'appFolder' => {
  if (AppFolderTypeList.includes(type)) return 'appFolder';
  if (ToolTypeList.includes(type)) return 'tool';
  return 'app';
};

const getTeamResourceQuotaLockKey = (teamId: string, resource: TeamResourceQuotaType) =>
  `quota:team:${String(teamId)}:${resource}`;

/** 返回实例级 License 配额锁 key；未配置实例上限时返回 undefined。 */
const getInstanceResourceQuotaLockKey = (resource: TeamResourceQuotaType): string | undefined => {
  const licenseData = getSystemInstanceConfig().license.data;
  if (resource === 'app' && typeof licenseData?.maxApps === 'number' && licenseData.maxApps > 0) {
    return 'quota:instance:app';
  }
  if (
    resource === 'dataset' &&
    typeof licenseData?.maxDatasets === 'number' &&
    licenseData.maxDatasets > 0
  ) {
    return 'quota:instance:dataset';
  }
  return undefined;
};

const combineLeases = (
  outerLease: RedisLeaseContext,
  innerLease: RedisLeaseContext
): RedisLeaseContext => ({
  signal: AbortSignal.any([outerLease.signal, innerLease.signal]),
  assertValid: () => {
    outerLease.assertValid();
    innerLease.assertValid();
  }
});

/**
 * 若当前异步调用链已处于配额锁内、未持有实例锁且实例 License 上限刚热更新开启，
 * 立即中断当前尝试以释放团队锁并按 `instance → team` 固定顺序重入，避免与另一团队持实例锁的创建并发计数。
 */
const assertInstanceQuotaLockSynced = (resource: TeamResourceQuotaType) => {
  const instanceKey = getInstanceResourceQuotaLockKey(resource);
  if (!instanceKey) return;
  const held = heldResourceQuotaLeases.getStore();
  if (held && !held.has(instanceKey)) {
    throw new InstanceQuotaLockUpgradeError();
  }
};

/**
 * 串行化「配额计数校验 + 资源落库提交」临界区，防止并发创建绕过团队或 License 数量上限。
 *
 * 锁边界与防死锁约定：
 * 1. 团队锁 `quota:team:<teamId>:<resource>` 始终必持，保证 License 热更新切换期间同一团队仍严格互斥。
 * 2. 配置实例 License 上限时，按固定全局序先持 `quota:instance:<resource>` 再持团队锁；若等待团队锁期间、
 *    配额计数阶段或事务提交前 `lease.assertValid()` 检测到 License 刚开启实例上限，则中止未提交事务、
 *    释放团队锁并按 `instance → team` 固定顺序重入获取，避免倒序加锁死锁与跨团队漏互斥。
 * 3. 同异步调用链内支持按团队锁 key 重入，供外层事务先持锁、内层 `onCreateApp` 复用同一租约。
 * 4. 仅当临界区（含数据库事务提交）已正常返回结果后、在提交应答/收尾阶段失去租约时保留已提交结果，
 *    避免误报失败引发客户端重试重复创建或跳过提交后任务；提交前失租仍由事务内 `lease.assertValid()` 中止回滚。
 */
export const withTeamResourceQuotaLock = async <T>(
  {
    teamId,
    resource
  }: {
    teamId: string;
    resource: TeamResourceQuotaType;
  },
  fn: (lease: RedisLeaseContext) => Promise<T>
): Promise<T> => {
  const teamKey = getTeamResourceQuotaLockKey(teamId, resource);
  const held = heldResourceQuotaLeases.getStore();
  const existingLease = held?.get(teamKey);
  if (existingLease) {
    existingLease.assertValid();
    return fn(existingLease);
  }

  const acquireLock = <R>(key: string, runner: (lease: RedisLeaseContext) => Promise<R>) =>
    resourceQuotaLeaseCache.withConcurrency({
      key,
      label: `team-resource-quota:${resource}`,
      concurrency: 1,
      ttlMs: RESOURCE_QUOTA_LOCK_TTL_MS,
      waitTimeoutMs: RESOURCE_QUOTA_LOCK_WAIT_TIMEOUT_MS,
      retryIntervalMs: RESOURCE_QUOTA_LOCK_RETRY_INTERVAL_MS,
      fn: runner
    });

  let completed = false;
  let completedResult!: T;

  const runCriticalSection = (activeLease: RedisLeaseContext, instanceKey?: string) => {
    const nextHeld = new Map(held);
    nextHeld.set(teamKey, activeLease);
    if (instanceKey) {
      nextHeld.set(instanceKey, activeLease);
    }
    return heldResourceQuotaLeases.run(nextHeld, async () => {
      completedResult = await fn(activeLease);
      completed = true;
      return completedResult;
    });
  };

  try {
    for (let upgradeAttempt = 0; ; upgradeAttempt++) {
      const instanceKey = getInstanceResourceQuotaLockKey(resource);
      if (instanceKey) {
        return await acquireLock(instanceKey, (instanceLease) =>
          acquireLock(teamKey, (teamLease) => {
            const compositeLease = combineLeases(instanceLease, teamLease);
            compositeLease.assertValid();
            return runCriticalSection(compositeLease, instanceKey);
          })
        );
      }

      try {
        return await acquireLock(teamKey, (teamLease) => {
          // 等待团队锁期间若 License 刚开启实例上限，先释放团队锁再按 instance → team 顺序重入获取。
          if (getInstanceResourceQuotaLockKey(resource)) {
            throw new InstanceQuotaLockUpgradeError();
          }
          const guardedTeamLease: RedisLeaseContext = {
            signal: teamLease.signal,
            assertValid: () => {
              teamLease.assertValid();
              assertInstanceQuotaLockSynced(resource);
            }
          };
          return runCriticalSection(guardedTeamLease);
        });
      } catch (error) {
        if (
          error instanceof InstanceQuotaLockUpgradeError &&
          upgradeAttempt < MAX_INSTANCE_LOCK_UPGRADE_RETRIES
        ) {
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    if (completed && error instanceof RedisLeaseLostError) {
      logger.warn('Resource quota lease lost after critical section committed', {
        teamId: String(teamId),
        resource,
        error
      });
      return completedResult;
    }
    throw error;
  }
};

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

    // 同一次校验使用同一份授权快照，避免查询期间配置更新导致上限前后不一致；
    // 若在进入团队锁后才热更新启用实例上限，须先退出当前尝试并按 instance → team 顺序重入获取实例锁。
    const maxApps = getSystemInstanceConfig().license.data?.maxApps;
    if (maxApps && typeof maxApps === 'number') {
      assertInstanceQuotaLockSynced('app');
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
    getTeamStandPlan({ teamId, readPreference: ReadPreference.PRIMARY }),
    MongoDataset.countDocuments({
      teamId,
      type: { $ne: DatasetTypeEnum.folder }
    })
  ]);

  // User check
  if (standard?.maxDatasetAmount && datasetCount >= standard.maxDatasetAmount) {
    return Promise.reject(TeamErrEnum.datasetAmountNotEnough);
  }

  // 同一次校验使用同一份授权快照，避免查询期间配置更新导致上限前后不一致；
  // 若在进入团队锁后才热更新启用实例上限，须先退出当前尝试并按 instance → team 顺序重入获取实例锁。
  const maxDatasets = getSystemInstanceConfig().license.data?.maxDatasets;
  if (maxDatasets && typeof maxDatasets === 'number') {
    assertInstanceQuotaLockSynced('dataset');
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
