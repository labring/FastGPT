import BigNumber from 'bignumber.js';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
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
import type { DbSession } from '@fastgpt/dal/db/types';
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
  'currentSubLevel' | 'totalPoints' | 'surplusPoints'
> & {
  currentSubLevel?: TeamSubSchemaType['currentSubLevel'];
  totalPoints?: TeamSubSchemaType['totalPoints'] | null;
  surplusPoints?: TeamSubSchemaType['surplusPoints'] | null;
};

/** 将非有限套餐数值归一化为 null，统一表示无限或不限制。 */
const normalizeUnlimitedValue = (value?: number | null): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const normalizeTeamModelQPMLimit = (value?: number | null): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

const normalizeTeamModelOverride = (value?: number | null): number | null =>
  value === null || value === undefined ? null : normalizeTeamModelQPMLimit(value);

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
const getStandardPlanWeight = (level: TeamSubscriptionDTO['currentSubLevel']) => {
  if (!level) return 0;
  if (level === UNKNOWN_ENUM_VALUE) return standardSubLevelMap.free.weight + 0.5;
  return standardSubLevelMap[level].weight;
};

/** 同一团队的多个历史等级都可能映射为 unknown，以最早的 ID 打破平局，避免依赖查询顺序。 */
export const sortStandPlans = <T extends Pick<TeamSubscriptionDTO, '_id' | 'currentSubLevel'>>(
  plans: T[]
): T[] =>
  plans.sort((a, b) => {
    if (a.currentSubLevel === UNKNOWN_ENUM_VALUE && b.currentSubLevel === UNKNOWN_ENUM_VALUE) {
      return a._id.localeCompare(b._id);
    }
    return getStandardPlanWeight(b.currentSubLevel) - getStandardPlanWeight(a.currentSubLevel);
  });

/**
 * 未知套餐不会被已知付费等级的清理任务回收。仅在有效期内参与权益与支付判断，
 * 缺少开始时间沿用历史读取语义，不补写时间；到期时间缺失时不能推断永久有效。
 * 已知套餐保留原有重排、续期和免费重置时机。
 */
const isCurrentStandardPlan = (
  plan: Pick<TeamSubscriptionDTO, 'type' | 'currentSubLevel' | 'startTime' | 'expiredTime'>,
  now: number
) =>
  plan.type === SubTypeEnum.standard &&
  (plan.currentSubLevel !== UNKNOWN_ENUM_VALUE ||
    (!!plan.expiredTime &&
      plan.expiredTime.getTime() > now &&
      (!plan.startTime || plan.startTime.getTime() <= now)));

/** 状态、清理与扣费使用同一套有效期判定和排序，返回新数组以保留原查询顺序。 */
export const getCurrentStandardPlans = <
  T extends Pick<
    TeamSubscriptionDTO,
    '_id' | 'type' | 'currentSubLevel' | 'startTime' | 'expiredTime'
  >
>(
  plans: T[],
  now = Date.now()
) => sortStandPlans(plans.filter((plan) => isCurrentStandardPlan(plan, now)));

/**
 * 将标准套餐的历史数据库记录与当前静态配置合并为完整的客户端格式。
 * 缺失的续订字段仅在读取结果中按当前套餐补齐，不回写原始订阅记录。
 * 团队级品牌权益由调用方基于全部订阅统一解析，不在单条记录的格式转换中判断。
 */
export const buildStandardPlan = (
  standard: TeamSubPlanRecord & { currentSubLevel: TeamSubSchemaType['currentSubLevel'] },
  standardConstants: TeamStandardSubPlanItemType
): Omit<TeamPlanStandardType, 'canHideShareBrand'> => ({
  // 历史标准套餐记录的 startTime / expiredTime 在 Mongo 中可能为 null 或缺失；原样透传不在读路径伪造时间。
  ...standard,
  currentMode: standard.currentMode ?? SubModeEnum.month,
  nextMode: standard.nextMode ?? standard.currentMode ?? SubModeEnum.month,
  nextSubLevel: standard.nextSubLevel ?? standard.currentSubLevel,
  totalPoints: normalizeUnlimitedValue(standard.totalPoints),
  surplusPoints:
    typeof standard.surplusPoints !== 'number'
      ? null
      : normalizeUnlimitedValue(Math.max(0, standard.surplusPoints)),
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
  teamModelRequestsPerMinute:
    standard?.teamModelRequestsPerMinute ?? standardConstants.teamModelRequestsPerMinute,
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
      isCurrentStandardPlan(plan, now) &&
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

/** 积分实际到账时在同一事务开启新周期，旧扫描按版本失效。 */
export const resetPointNotice = async (teamId: string, tx: DbSession) =>
  injectRepo(TeamRepoToken).savePointNotice?.({
    id: String(teamId),
    notice: { revision: createEntityId(), lowCount: 0, exhausted: false, observedAt: Date.now() },
    tx
  });

export const initTeamFreePlan = async ({
  teamId,
  isWecomTeam = false,
  expectedExpiredTime,
  createOnlyIfMissing = false,
  tx
}: {
  teamId: string;
  isWecomTeam?: boolean;
  /** 仅用于懒重置并发防重：传入观察到的旧 `expiredTime`，仅首个匹配更新重置周期，不追扣上期超额部分。 */
  expectedExpiredTime?: Date;
  /** 仅用于缺失套餐时的懒初始化：若已被并发创建，直接返回现有记录而不覆盖积分。 */
  createOnlyIfMissing?: boolean;
  tx?: DbSession;
}) => {
  const normalizedTeamId = String(teamId);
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
        teamModelRequestsPerMinute: config.teamModelRequestsPerMinute,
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

  const grant = async <T>(write: (session: DbSession) => Promise<T>) => {
    const apply = async (session: DbSession) => {
      const changed = await write(session);
      if (changed && freePoints > 0) await resetPointNotice(normalizedTeamId, session);
      return changed;
    };
    return tx
      ? apply(tx)
      : runInTransaction(apply, { repos: [TeamSubscriptionRepoToken, TeamRepoToken] });
  };

  // Reset one month free plan
  if (freePlan) {
    if (createOnlyIfMissing) {
      return freePlan;
    }

    const now = new Date();
    const baseResetPatch = {
      currentMode: SubModeEnum.month,
      nextMode: SubModeEnum.month,
      startTime: now,
      expiredTime: addMonths(now, 1),

      currentSubLevel: StandardSubLevelEnum.free,
      nextSubLevel: StandardSubLevelEnum.free,

      totalPoints: freePoints,

      // Apply basic plan config for wecom, but with limited points and dataset size
      ...(specialConfig ?? {})
    };

    if (expectedExpiredTime !== undefined && teamSubRepo.resetExpiredFreePlanById) {
      const reset = teamSubRepo.resetExpiredFreePlanById;
      const updated = await grant((tx) =>
        reset({
          id: freePlan._id,
          expectedExpiredTime,
          grantPoints: freePoints,
          data: baseResetPatch,
          tx
        })
      );
      if (!updated) {
        return freePlan;
      }
      return {
        ...freePlan,
        ...baseResetPatch,
        surplusPoints: freePoints
      };
    }

    const resetPatch = {
      ...baseResetPatch,
      surplusPoints: freePoints
    };
    const updated = await grant((tx) =>
      teamSubRepo.updateById({
        id: freePlan._id,
        data: resetPatch,
        tx
      })
    );
    if (!updated) return freePlan;
    return {
      ...freePlan,
      ...resetPatch
    };
  }

  const now = new Date();
  let created;
  try {
    created = await grant((tx) =>
      teamSubRepo.create({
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
      })
    );
  } catch (error) {
    if (createOnlyIfMissing && isDbUniqueConflictError(error)) {
      return [];
    }
    throw error;
  }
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
  resolvedStandard?: TeamPlanStandardType;
} => {
  const teamStandardPlans = getCurrentStandardPlans(plans, now);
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
 * 团队模型套餐配额单一判定入口（供管理端、前端 entitlements 与推理链路保持同一口径）：
 * - 未开启商业套餐（`standardPlans` 缺失）：返回 `undefined`（放行且不做套餐级限流）；
 * - 商业套餐已开启：仅无任何标准订阅记录时等效回退免费版模板；已有免费订阅（含到期等待续期）
 *   会由 `initTeamFreePlan` 保留其团队覆盖，故直接复用与模板合并后的结果；已知等级模板被移除时返回 `0`。
 */
export const resolveTeamModelQPMLimitFromPlans = ({
  plans,
  standardPlans = getStandardPlansConfig(),
  now = Date.now()
}: {
  plans: TeamSubPlanRecord[];
  standardPlans?: StandSubPlanLevelMapType;
  now?: number;
}): number | undefined => {
  if (!standardPlans) return undefined;

  const { teamStandardPlans, resolvedStandard } = resolveTeamStandardPlan({
    plans,
    standardPlans,
    now
  });

  if (teamStandardPlans.length === 0) {
    return normalizeTeamModelQPMLimit(
      standardPlans[StandardSubLevelEnum.free]?.teamModelRequestsPerMinute
    );
  }

  return normalizeTeamModelQPMLimit(resolvedStandard?.teamModelRequestsPerMinute);
};

/**
 * 获取团队标准套餐；普通展示场景默认读从库，额度和权限校验可显式传入 `readPreference`（如主库读）或 `tx`。
 */
export const getTeamStandPlan = async ({
  teamId,
  readPreference,
  tx
}: {
  teamId: string;
  readPreference?: TeamStandPlanReadPreference;
  tx?: DbSession;
}) => {
  const plans = await getTeamSubscriptionRepo().listByTeam({
    teamId: String(teamId),
    type: SubTypeEnum.standard,
    tx,
    ...(readPreference !== undefined ? { readPreference } : { useReadReplica: true })
  });
  const { resolvedStandard } = resolveTeamStandardPlan({ plans });

  return {
    [SubTypeEnum.standard]: resolvedStandard
  };
};

// 付费附加包可与免费主套餐共存。旧企业版沿用高级版阈值，其他历史付费档按基础版。
const getDefaultPointThreshold = (level: TeamSubscriptionDTO['currentSubLevel']) => {
  if (!level || level === StandardSubLevelEnum.free) return 200;
  if (level === StandardSubLevelEnum.custom) return 5000;
  if (level === StandardSubLevelEnum.advanced || level === StandardSubLevelEnum.enterprise)
    return 3000;
  return 1000;
};

export const isActivePlan = (
  plan: Pick<TeamSubscriptionDTO, 'startTime' | 'expiredTime'>,
  now: number
) =>
  (!plan.startTime || plan.startTime.getTime() <= now) &&
  (!plan.expiredTime || plan.expiredTime.getTime() > now);

/** 展示与结算共用同一主套餐和到期顺序。过期免费版只保留给懒重置，不能参与扣费。 */
export const getTeamPointPlans = <T extends TeamSubscriptionDTO>(plans: T[], now = Date.now()) => {
  const teamStandardPlans = getCurrentStandardPlans(
    plans.filter(
      (plan) => plan.currentSubLevel === StandardSubLevelEnum.free || isActivePlan(plan, now)
    ),
    now
  );
  const standard = teamStandardPlans[0];
  const current = standard && isActivePlan(standard, now) ? standard : undefined;
  const sources = plans.filter(
    (plan) => plan.type === SubTypeEnum.extraPoints && isActivePlan(plan, now)
  );
  if (current) sources.push(current);
  sources.sort(
    (a, b) =>
      (a.expiredTime?.getTime() ?? Infinity) - (b.expiredTime?.getTime() ?? Infinity) ||
      a._id.localeCompare(b._id)
  );
  return { teamStandardPlans, current, sources };
};

/** 仅供提醒任务比较两次积分快照，不属于对外套餐状态。 */
export type PointTiming = { observedAt: number; latestStart: number };

/** 积分和 QPM 共用一个订阅快照判断是否可缓存，不向 API 暴露缓存策略。 */
const readTeamPlanSnapshot = async ({
  teamId,
  hasRetriedFreePlanInit = false
}: {
  teamId: string;
  hasRetriedFreePlanInit?: boolean;
}): Promise<{
  status: TeamPlanStatusType;
  pointTiming: PointTiming;
  standardPlan?: TeamSubscriptionDTO;
  cacheable: boolean;
}> => {
  /** 配置里的套餐 */
  const standardPlans = getSystemInstanceConfig().commercial.subPlans?.standard;

  /* Get all plans and datasetSize */
  const plans = await getTeamSubscriptionRepo().listByTeam({
    teamId: String(teamId),
    useReadReplica: false
  });

  /* Get all standardPlans and active standardPlan */
  const now = Date.now();
  // 权益延续订阅清理任务的切换时机。只有积分计算提前排除未生效和已过期来源。
  const { standardPlan, standardConstants, resolvedStandard } = resolveTeamStandardPlan({
    plans,
    standardPlans,
    now
  });
  const { teamStandardPlans: pointStandards, current, sources } = getTeamPointPlans(plans, now);
  const pointStandard = pointStandards[0];
  const extraDatasetSize = plans.filter((plan) => plan.type === SubTypeEnum.extraDatasetSize);

  // Free user, first login after expiration. The free subscription plan will be reset
  if (pointStandards.length === 0) {
    if (hasRetriedFreePlanInit) {
      throw new Error(`Failed to initialize free standard plan for team ${teamId}`);
    }
    logger.info('Initializing free standard plan', { teamId });
    await initTeamFreePlan({ teamId, createOnlyIfMissing: true });
    return readTeamPlanSnapshot({ teamId, hasRetriedFreePlanInit: true });
  }
  if (
    pointStandard &&
    pointStandard.expiredTime &&
    pointStandard.currentSubLevel === StandardSubLevelEnum.free &&
    pointStandard.expiredTime.getTime() <= now
  ) {
    if (hasRetriedFreePlanInit) {
      throw new Error(`Failed to reset expired free standard plan for team ${teamId}`);
    }
    logger.info('Initializing free standard plan', { teamId });
    await initTeamFreePlan({
      teamId,
      expectedExpiredTime: pointStandard.expiredTime
    });
    return readTeamPlanSnapshot({ teamId, hasRetriedFreePlanInit: true });
  }

  // 已耗尽的包仍决定提醒资格。仅当前主套餐和生效的积分包参与可用量计算。
  const paid = plans.some(
    (plan) =>
      plan.expiredTime &&
      plan.expiredTime.getTime() > now &&
      (plan.type !== SubTypeEnum.standard ||
        (plan.currentSubLevel && plan.currentSubLevel !== StandardSubLevelEnum.free))
  );
  const totalPoints = standardPlans
    ? normalizeUnlimitedValue(
        sources.reduce((sum, plan) => sum.plus(plan.totalPoints ?? 0), new BigNumber(0)).toNumber()
      )
    : null;
  // 每项独立截断，先相加再取零会让一个已耗尽的包侵占其他包的可用积分。
  const surplusPoints =
    totalPoints === null
      ? null
      : normalizeUnlimitedValue(
          sources
            .reduce((sum, plan) => sum.plus(Math.max(0, plan.surplusPoints ?? 0)), new BigNumber(0))
            .toNumber()
        );
  const pointSources =
    surplusPoints === null
      ? []
      : sources.flatMap((plan) => {
          if (!plan.surplusPoints || plan.surplusPoints <= 0) return [];
          return [
            {
              id: plan._id,
              standard: plan.type === SubTypeEnum.standard,
              remaining: plan.surplusPoints,
              total: plan.totalPoints ?? plan.surplusPoints,
              expiresAt: plan.expiredTime?.getTime()
            }
          ];
        });
  const defaultPointThreshold = paid
    ? getDefaultPointThreshold(current?.currentSubLevel)
    : undefined;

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
  // 未知套餐开始与到期均无写事件。只要还可能生效，就不能缓存当前免费版或历史权益。
  const cacheable = !plans.some(
    (plan) =>
      (plan.startTime &&
        plan.startTime.getTime() > now &&
        plan.startTime.getTime() <= now + TeamPointCache.ttlMs) ||
      (plan.expiredTime &&
        plan.expiredTime.getTime() > now &&
        plan.expiredTime.getTime() <= now + TeamPointCache.ttlMs) ||
      (plan.type === SubTypeEnum.standard &&
        plan.currentSubLevel === UNKNOWN_ENUM_VALUE &&
        plan.expiredTime &&
        plan.expiredTime.getTime() > now)
  );
  if (totalPoints === null || surplusPoints === null || !cacheable) {
    void teamPointCache.clear(teamId);
  } else {
    void teamPointCache.set({ teamId, totalPoints, surplusPoints });
  }

  return {
    cacheable,
    // 使用额度与生效时间识别预约到账，包含两次扫描之间已经耗尽的来源。
    pointTiming: {
      observedAt: now,
      latestStart: sources.reduce(
        (latest, plan) =>
          (plan.totalPoints ?? plan.surplusPoints ?? 0) > 0
            ? Math.max(latest, plan.startTime?.getTime() ?? 0)
            : latest,
        0
      )
    },
    standardPlan,
    status: {
      [SubTypeEnum.standard]: resolvedStandard,
      pointSources,
      remainingPoints: surplusPoints,
      defaultPointThreshold,
      totalPoints,
      usedPoints:
        totalPoints === null || surplusPoints === null
          ? null
          : new BigNumber(totalPoints).minus(surplusPoints).toNumber(),

      datasetMaxSize: totalDatasetSize
    }
  };
};

/** 获取团队当前生效的套餐与合并后的资源额度。 */
export const getTeamPlanStatus = async ({
  teamId,
  includePointTiming
}: {
  teamId: string;
  includePointTiming?: boolean;
}): Promise<TeamPlanStatusType & { pointTiming?: PointTiming }> => {
  const { status, pointTiming } = await readTeamPlanSnapshot({ teamId });
  return includePointTiming ? { ...status, pointTiming } : status;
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
        usedPoints: new BigNumber(totalPoints).minus(surplusPoints).toNumber()
      };
    }

    const planStatus = await getTeamPlanStatus({ teamId });
    return {
      totalPoints: planStatus.totalPoints,
      surplusPoints: planStatus.remainingPoints ?? null,
      usedPoints: planStatus.usedPoints
    };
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
    const { status: teamPlanStatus, cacheable } = await readTeamPlanSnapshot({ teamId });
    const limit = teamPlanStatus[SubTypeEnum.standard]?.requestsPerMinute;

    if (!limit) {
      return getSystemInstanceConfig().performance.chat.maxQpm;
    }

    // 3. Set cache
    if (cacheable) {
      await teamQPM.setCachedTeamQPMLimit(teamId, limit);
    }

    return limit;
  },
  setCachedTeamQPMLimit: async (teamId: string, limit: number): Promise<void> => {
    await teamQpmCache.setCachedLimit({ teamId, limit });
  },
  /**
   * 获取团队模型 QPM 上限：
   * - 未开启商业套餐（`subPlans.standard` 缺失）：返回 `undefined`（放行且不做套餐级限流）。
   * - 已开启商业套餐但有效套餐未配置、模板缺失或为 0：返回 `0`（表示当前套餐不支持使用团队模型）。
   * - 已开启商业套餐且配置正整数：返回每分钟限流上限。
   * 缓存仅保存团队订阅侧的 `{ level, override }`，读时实时叠加当前全局模板，确保模板双向切换立即生效。
   */
  getTeamModelQPMLimit: async (teamId: string): Promise<number | undefined> => {
    const standardPlans = getSystemInstanceConfig().commercial.subPlans?.standard;
    if (!standardPlans) {
      return undefined;
    }

    try {
      const cached = await teamQpmCache.getCachedTeamModelPlan(teamId);
      if (cached !== null) {
        const standardConstants = getRuntimeStandardPlanConfig({
          plans: standardPlans,
          level: cached.level
        });
        if (!standardConstants) return 0;
        return normalizeTeamModelQPMLimit(
          cached.override ?? standardConstants.teamModelRequestsPerMinute
        );
      }
    } catch (error) {
      // Redis 读取故障时回源数据库，避免因缓存异常跳过套餐开关校验。
      logger.warn('Failed to read team model QPM cache, falling back to database', {
        teamId,
        error
      });
    }

    const {
      status: teamPlanStatus,
      standardPlan,
      cacheable
    } = await readTeamPlanSnapshot({
      teamId
    });
    const limit = normalizeTeamModelQPMLimit(
      teamPlanStatus[SubTypeEnum.standard]?.teamModelRequestsPerMinute
    );

    if (
      cacheable &&
      standardPlan?.currentSubLevel &&
      standardPlan.currentSubLevel !== UNKNOWN_ENUM_VALUE
    ) {
      await teamQpmCache
        .setCachedTeamModelPlan({
          teamId,
          level: standardPlan.currentSubLevel,
          override: normalizeTeamModelOverride(standardPlan.teamModelRequestsPerMinute)
        })
        .catch((error) => {
          logger.warn('Failed to write team model QPM cache', { teamId, limit, error });
        });
    }

    return limit;
  },
  clearTeamQPMLimitCache: async (teamId: string): Promise<void> => {
    await Promise.all([
      teamQpmCache.clearCachedLimit(teamId),
      teamQpmCache.clearCachedTeamModelLimit(teamId)
    ]);
  }
};

// controler
export const clearTeamPlanCache = async (teamId: string) => {
  await teamPoint.clearTeamPointsCache(teamId);
  await teamQPM.clearTeamQPMLimitCache(teamId);
};
