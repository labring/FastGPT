import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamSubscriptionRepoToken } from '@fastgpt/dal/db/repos/teamSubscription/repo';
import type {
  TeamSubscriptionDTO,
  TeamSubscriptionReadPreference
} from '@fastgpt/dal/db/repos/teamSubscription/repo.type';
import {
  StandardSubLevelEnum,
  SubModeEnum,
  SubTypeEnum,
  standardSubLevelMap
} from '@fastgpt/global/support/wallet/sub/constants';
import {
  SubscriptionGrantPointsSchema,
  type TeamStandardSubPlanItemType,
  type TeamPlanStatusType,
  type TeamPlanStandardType,
  type TeamSubSchemaType,
  type StandSubPlanLevelMapType
} from '@fastgpt/global/support/wallet/sub/type';
import dayjs from 'dayjs';
import { type ClientSession } from '../../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../../common/mongo/sessionRun';
import { addMonths, addDays } from 'date-fns';
import { TeamPointCache, teamQpmCache } from '@fastgpt/dal/redis/caches';
import { getLogger, LogCategories } from '../../../common/logger';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  getRuntimeStandardPlanConfig,
  getStandardPlanConfigLevel
} from '@fastgpt/global/support/wallet/sub/utils';
import { getFileUploadLimits } from '@fastgpt/global/common/file/limit';

const logger = getLogger(LogCategories.MODULE.WALLET.SUB);
const teamPointCache = new TeamPointCache({ logger });
const getTeamSubscriptionRepo = () => injectRepo(TeamSubscriptionRepoToken);

/** 兼容历史 `TeamSubSchemaType` 与 DAL `TeamSubscriptionDTO` 的只读订阅记录形态。 */
type TeamSubPlanRecord = Omit<
  TeamSubSchemaType,
  'startTime' | 'expiredTime' | 'currentSubLevel' | 'totalPoints' | 'surplusPoints'
> & {
  startTime?: TeamSubSchemaType['startTime'] | null;
  expiredTime?: TeamSubSchemaType['expiredTime'] | null;
  currentSubLevel?: TeamSubSchemaType['currentSubLevel'];
  totalPoints?: TeamSubSchemaType['totalPoints'] | null;
  surplusPoints?: TeamSubSchemaType['surplusPoints'] | null;
};

/** 内部标准套餐读模型：如实保留 `startTime` / `expiredTime` 的可空或缺失形态，公开 API 仍由既有响应 Schema 校验。 */
export type ResolvedTeamPlanStandardType = Omit<
  TeamPlanStandardType,
  'startTime' | 'expiredTime'
> & {
  startTime?: TeamPlanStandardType['startTime'] | null;
  expiredTime?: TeamPlanStandardType['expiredTime'] | null;
};

/** 内部团队套餐状态读模型：与 `TeamPlanStatusType` 字段对齐，仅如实放宽标准套餐日期字段的可空/缺失类型。 */
export type ResolvedTeamPlanStatusType = Omit<TeamPlanStatusType, `${SubTypeEnum.standard}`> & {
  [SubTypeEnum.standard]?: ResolvedTeamPlanStandardType;
};

/** 将非有限套餐数值归一化为 null，统一表示无限或不限制。 */
const normalizeUnlimitedValue = (value?: number | null): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export const getStandardPlansConfig = () => {
  return getSystemInstanceConfig().commercial.subPlans?.standard;
};
export const getStandardPlanConfig = (level: `${StandardSubLevelEnum}`) => {
  return getRuntimeStandardPlanConfig({
    plans: getSystemInstanceConfig().commercial.subPlans?.standard,
    level
  });
};

/** 未知套餐排在已知付费和免费之间，避免旧免费记录覆盖真实权益。清理任务与权益解析共用此顺序。 */
export const getStandardPlanWeight = (level: TeamSubscriptionDTO['currentSubLevel']) => {
  if (!level) return 0;
  if (level === UNKNOWN_ENUM_VALUE) return standardSubLevelMap.free.weight + 0.5;
  return standardSubLevelMap[level].weight;
};

export const sortStandPlans = <T extends Pick<TeamSubscriptionDTO, 'currentSubLevel'>>(
  plans: T[]
): T[] =>
  plans.sort(
    (a, b) => getStandardPlanWeight(b.currentSubLevel) - getStandardPlanWeight(a.currentSubLevel)
  );

/**
 * 将标准套餐的历史数据库记录与当前静态配置合并为完整的客户端格式。
 * 缺失的续订字段仅在读取结果中按当前套餐补齐，不回写原始订阅记录。
 * 团队级品牌权益由调用方基于全部订阅统一解析，不在单条记录的格式转换中判断。
 */
export const buildStandardPlan = (
  standard: TeamSubPlanRecord & { currentSubLevel: TeamSubSchemaType['currentSubLevel'] },
  standardConstants: TeamStandardSubPlanItemType
): Omit<ResolvedTeamPlanStandardType, 'canHideShareBrand'> => ({
  // 历史标准套餐记录的 startTime / expiredTime 在 Mongo 中可能为 null 或缺失；原样透传不在读路径伪造时间。
  ...standard,
  currentMode: standard.currentMode ?? SubModeEnum.month,
  nextMode: standard.nextMode ?? standard.currentMode ?? SubModeEnum.month,
  nextSubLevel: standard.nextSubLevel ?? standard.currentSubLevel,
  totalPoints: normalizeUnlimitedValue(standard.totalPoints),
  surplusPoints: normalizeUnlimitedValue(standard.surplusPoints),
  currentExtraDatasetSize: standard.currentExtraDatasetSize ?? 0,
  name: standardConstants.name,
  desc: standardConstants.desc,
  price: standardConstants.price,
  priceDescription: standardConstants.priceDescription,
  customFormUrl: standardConstants.customFormUrl,
  customDescriptions: standardConstants.customDescriptions,
  wecom: standardConstants.wecom,
  maxTeamMember: standard?.maxTeamMember ?? standardConstants.maxTeamMember,
  maxAppAmount: standard?.maxApp ?? standardConstants.maxAppAmount,
  maxDatasetAmount: standard?.maxDataset ?? standardConstants.maxDatasetAmount,
  requestsPerMinute: standard?.requestsPerMinute ?? standardConstants.requestsPerMinute,
  chatHistoryStoreDuration:
    standard?.chatHistoryStoreDuration ?? standardConstants.chatHistoryStoreDuration,
  maxDatasetSize: standard?.maxDatasetSize ?? standardConstants.maxDatasetSize,
  websiteSyncPerDataset: standard?.websiteSyncPerDataset ?? standardConstants.websiteSyncPerDataset,
  appRegistrationCount: standard?.appRegistrationCount ?? standardConstants.appRegistrationCount,
  auditLogStoreDuration: standard?.auditLogStoreDuration ?? standardConstants.auditLogStoreDuration,
  ticketResponseTime: standard?.ticketResponseTime ?? standardConstants.ticketResponseTime,
  customDomain: standard?.customDomain ?? standardConstants.customDomain,
  ...getFileUploadLimits({
    teamPlan: standard,
    plan: standardConstants,
    systemLimit: getSystemInstanceConfig().resource
  }),
  enableSandbox: standard?.enableSandbox ?? standardConstants.enableSandbox
});

/** 按有效订阅优先级解析品牌权益，显式覆盖优先于对应等级的实时配置。 */
export const getPlansCanHideShareBrand = ({
  plans,
  standardPlans,
  now
}: {
  plans: TeamSubPlanRecord[];
  standardPlans?: StandSubPlanLevelMapType;
  now: number;
}): boolean => {
  const activePlans = plans.filter(
    (plan) =>
      plan.type === SubTypeEnum.standard &&
      plan.expiredTime !== null &&
      plan.expiredTime !== undefined &&
      new Date(plan.expiredTime).getTime() > now
  );
  const plan = sortStandPlans(activePlans)[0];
  return (
    !!plan &&
    (plan.canHideShareBrandOverride ??
      (plan.currentSubLevel
        ? standardPlans?.[getStandardPlanConfigLevel(plan.currentSubLevel)]?.canHideShareBrand
        : undefined)) === true
  );
};

export const initTeamFreePlan = async ({
  teamId,
  isWecomTeam = false,
  session
}: {
  teamId: string;
  isWecomTeam?: boolean;
  session?: ClientSession;
}) => {
  const normalizedTeamId = String(teamId);
  const tx = bridgeClientSessionToDbSession(session, 'main');
  const teamSubRepo = getTeamSubscriptionRepo();

  const freePoints = SubscriptionGrantPointsSchema.parse(
    isWecomTeam
      ? Math.round(
          (getSystemInstanceConfig().commercial.subPlans?.standard?.basic?.totalPoints ?? 4000) / 2
        )
      : getSystemInstanceConfig().commercial.subPlans?.standard?.[StandardSubLevelEnum.free]
          ?.totalPoints || 100
  );

  // 保持与基线一致的非事务预查，仅写入操作复用外部 session。
  const freePlan = await teamSubRepo.findByTeamAndStandardLevel({
    teamId: normalizedTeamId,
    level: StandardSubLevelEnum.free
  });

  // Get basic plan config for wecom mode
  const specialConfig = (() => {
    const config =
      getSystemInstanceConfig().commercial.subPlans?.standard?.[StandardSubLevelEnum.basic];
    if (isWecomTeam && config) {
      return {
        maxTeamMember: config.maxTeamMember,
        maxApp: config.maxAppAmount,
        maxDataset: config.maxDatasetAmount,
        requestsPerMinute: config.requestsPerMinute,
        chatHistoryStoreDuration: config.chatHistoryStoreDuration,
        maxDatasetSize: config.maxDatasetSize,
        websiteSyncPerDataset: config.websiteSyncPerDataset,
        appRegistrationCount: config.appRegistrationCount,
        auditLogStoreDuration: config.auditLogStoreDuration,
        ticketResponseTime: config.ticketResponseTime,
        customDomain: config.customDomain
      };
    }
    return null;
  })();

  // Reset one month free plan
  if (freePlan) {
    const now = new Date();
    const nextSurplusPoints =
      freePlan.surplusPoints && freePlan.surplusPoints < 0
        ? freePlan.surplusPoints + freePoints
        : freePoints;
    const resetPatch = {
      currentMode: SubModeEnum.month,
      nextMode: SubModeEnum.month,
      startTime: now,
      expiredTime: addMonths(now, 1),

      currentSubLevel: StandardSubLevelEnum.free,
      nextSubLevel: StandardSubLevelEnum.free,

      totalPoints: freePoints,
      surplusPoints: nextSurplusPoints,

      // Apply basic plan config for wecom, but with limited points and dataset size
      ...(specialConfig ?? {})
    };

    await teamSubRepo.updateById({
      id: freePlan._id,
      data: resetPatch,
      tx
    });
    return {
      ...freePlan,
      ...resetPatch
    };
  }

  const now = new Date();
  const created = await teamSubRepo.create({
    data: {
      teamId: normalizedTeamId,
      type: SubTypeEnum.standard,
      currentMode: SubModeEnum.month,
      nextMode: SubModeEnum.month,
      startTime: now,
      expiredTime: isWecomTeam ? addDays(now, 15) : addMonths(now, 1),

      currentSubLevel: StandardSubLevelEnum.free,
      nextSubLevel: StandardSubLevelEnum.free,

      totalPoints: freePoints,
      surplusPoints: freePoints,
      ...(specialConfig ?? {})
    },
    tx
  });
  return [created];
};

type TeamStandPlanReadPreference = TeamSubscriptionReadPreference;

/**
 * 统一解析团队标准套餐记录与生效配置（供 getTeamStandPlan / getTeamPlanStatus / getTeamFileUploadLimits 共用）。
 * 按套餐等级权重取最高优先级记录；仅当标准订阅记录与对应等级配置同时存在时，标准套餐整体生效，
 * 未知等级的缺省权益继承免费配置。已知等级配置被移除则返回 `resolvedStandard = undefined`，保证登录页、分享页与预签名口径一致。
 */
export const resolveTeamStandardPlan = <T extends TeamSubPlanRecord>({
  plans,
  standardPlans = getStandardPlansConfig(),
  now = Date.now()
}: {
  plans: T[];
  standardPlans?: StandSubPlanLevelMapType;
  now?: number;
}): {
  teamStandardPlans: T[];
  standardPlan?: T;
  standardConstants?: TeamStandardSubPlanItemType;
  resolvedStandard?: ResolvedTeamPlanStandardType;
} => {
  const teamStandardPlans = sortStandPlans(
    plans.filter((plan) => plan.type === SubTypeEnum.standard)
  );
  const standardPlan = teamStandardPlans[0];
  const standardLevel = standardPlan?.currentSubLevel;
  const standardConstants = standardLevel
    ? getRuntimeStandardPlanConfig({
        plans: standardPlans,
        level: standardLevel
      })
    : undefined;

  return {
    teamStandardPlans,
    standardPlan,
    standardConstants,
    resolvedStandard:
      standardPlan && standardLevel && standardConstants
        ? {
            ...buildStandardPlan(
              { ...standardPlan, currentSubLevel: standardLevel },
              standardConstants
            ),
            canHideShareBrand: getPlansCanHideShareBrand({
              plans: teamStandardPlans,
              standardPlans,
              now
            })
          }
        : undefined
  };
};

/**
 * 获取团队标准套餐；普通展示场景默认读从库，额度和权限校验可显式传入 `readPreference`（如主库读）。
 */
export const getTeamStandPlan = async ({
  teamId,
  readPreference
}: {
  teamId: string;
  readPreference?: TeamStandPlanReadPreference;
}) => {
  const plans = await getTeamSubscriptionRepo().listByTeam({
    teamId: String(teamId),
    type: SubTypeEnum.standard,
    ...(readPreference !== undefined ? { readPreference } : { useReadReplica: true })
  });
  const { resolvedStandard } = resolveTeamStandardPlan({ plans });

  return {
    [SubTypeEnum.standard]: resolvedStandard
  };
};

// 获取团队所有套餐内容
export const getTeamPlanStatus = async ({
  teamId
}: {
  teamId: string;
}): Promise<ResolvedTeamPlanStatusType> => {
  /** 配置里的套餐 */
  const standardPlans = getSystemInstanceConfig().commercial.subPlans?.standard;

  /* Get all plans and datasetSize */
  const plans = await getTeamSubscriptionRepo().listByTeam({
    teamId: String(teamId),
    useReadReplica: false
  });

  /* Get all standardPlans and active standardPlan */
  const { teamStandardPlans, standardPlan, standardConstants, resolvedStandard } =
    resolveTeamStandardPlan({ plans, standardPlans });

  const extraDatasetSize = plans.filter((plan) => plan.type === SubTypeEnum.extraDatasetSize);
  const extraPoints = plans.filter((plan) => plan.type === SubTypeEnum.extraPoints);

  // Free user, first login after expiration. The free subscription plan will be reset
  if (
    (standardPlan &&
      standardPlan.expiredTime &&
      standardPlan.currentSubLevel === StandardSubLevelEnum.free &&
      dayjs(standardPlan.expiredTime).isBefore(new Date())) ||
    teamStandardPlans.length === 0
  ) {
    logger.info('Initializing free standard plan', { teamId });
    await initTeamFreePlan({ teamId });
    return getTeamPlanStatus({ teamId });
  }

  const totalPoints = standardPlans
    ? normalizeUnlimitedValue(
        (standardPlan?.totalPoints || 0) +
          extraPoints.reduce((acc, cur) => acc + (cur.totalPoints || 0), 0)
      )
    : null;
  const surplusPoints = standardPlans
    ? normalizeUnlimitedValue(
        (standardPlan?.surplusPoints || 0) +
          extraPoints.reduce((acc, cur) => acc + (cur.surplusPoints || 0), 0)
      )
    : null;

  const configuredStandardMaxDatasetSize =
    standardPlan?.currentSubLevel && standardPlans
      ? (standardPlan?.maxDatasetSize ?? standardConstants?.maxDatasetSize)
      : undefined;
  const standardMaxDatasetSize =
    configuredStandardMaxDatasetSize === undefined
      ? null
      : normalizeUnlimitedValue(configuredStandardMaxDatasetSize);
  const totalDatasetSize =
    standardMaxDatasetSize === null
      ? null
      : normalizeUnlimitedValue(
          standardMaxDatasetSize +
            extraDatasetSize.reduce((acc, cur) => acc + (cur.currentExtraDatasetSize || 0), 0)
        );

  // Redis 只承担积分读取加速，刷新失败或变慢都不应阻塞套餐主流程。
  if (totalPoints === null || surplusPoints === null) {
    void teamPointCache.clear(teamId);
  } else {
    void teamPointCache.set({ teamId, totalPoints, surplusPoints });
  }

  return {
    [SubTypeEnum.standard]: resolvedStandard,

    totalPoints,
    usedPoints: totalPoints === null || surplusPoints === null ? null : totalPoints - surplusPoints,

    datasetMaxSize: totalDatasetSize
  };
};

/* ===== Buffer controller ===== */
export const teamPoint = {
  getTeamPoints: async ({ teamId }: { teamId: string }) => {
    const cached = await teamPointCache.get(teamId);

    if (cached) {
      const { totalPoints, surplusPoints } = cached;
      return {
        totalPoints,
        surplusPoints,
        usedPoints: totalPoints - surplusPoints
      };
    }

    const planStatus = await getTeamPlanStatus({ teamId });
    return {
      totalPoints: planStatus.totalPoints,
      surplusPoints:
        planStatus.totalPoints === null || planStatus.usedPoints === null
          ? null
          : planStatus.totalPoints - planStatus.usedPoints,
      usedPoints: planStatus.usedPoints
    };
  },
  incrTeamPointsCache: async ({ teamId, value }: { teamId: string; value: number }) => {
    await teamPointCache.incrementSurplus({ teamId, value });
  },
  updateTeamPointsCache: async ({
    teamId,
    totalPoints,
    surplusPoints
  }: {
    teamId: string;
    totalPoints: number;
    surplusPoints: number;
  }) => {
    await teamPointCache.set({ teamId, totalPoints, surplusPoints });
  },
  clearTeamPointsCache: async (teamId: string) => {
    await teamPointCache.clear(teamId);
  }
};
export const teamQPM = {
  getTeamQPMLimit: async (teamId: string): Promise<number | undefined> => {
    // 1. 尝试从缓存中获取
    const cached = await teamQpmCache.getCachedLimit(teamId);

    if (cached !== null) {
      return cached;
    }

    // 2. Computed
    const teamPlanStatus = await getTeamPlanStatus({ teamId });
    const limit = teamPlanStatus[SubTypeEnum.standard]?.requestsPerMinute;

    if (!limit) {
      return getSystemInstanceConfig().performance.chat.maxQpm;
    }

    // 3. Set cache
    await teamQPM.setCachedTeamQPMLimit(teamId, limit);

    return limit;
  },
  setCachedTeamQPMLimit: async (teamId: string, limit: number): Promise<void> => {
    await teamQpmCache.setCachedLimit({ teamId, limit });
  },
  clearTeamQPMLimitCache: async (teamId: string): Promise<void> => {
    await teamQpmCache.clearCachedLimit(teamId);
  }
};

// controler
export const clearTeamPlanCache = async (teamId: string) => {
  await teamPoint.clearTeamPointsCache(teamId);
  await teamQPM.clearTeamQPMLimitCache(teamId);
};
