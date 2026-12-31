import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamSubscriptionRepoToken } from '@fastgpt/dal/db/repos/teamSubscription/repo';
import type {
  TeamSubscriptionDTO,
  TeamSubscriptionRepository
} from '@fastgpt/dal/db/repos/teamSubscription/repo.type';
import { getFileUploadLimits, type FileUploadLimitsType } from '@fastgpt/global/common/file/limit';
import { StandardSubLevelEnum, SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import {
  getPlansCanHideShareBrand,
  getStandardPlanConfig,
  resolveTeamModelQPMLimitFromPlans,
  resolveTeamStandardPlan
} from './utils';

export type TeamSubscriptionServiceDeps = {
  teamSubscriptionRepo?: TeamSubscriptionRepository;
};

/** 团队订阅只读权益与配额服务（主库强一致读取，构造函数注入仓储以便单测隔离）。 */
export class TeamSubscriptionService {
  private readonly teamSubscriptionRepo?: TeamSubscriptionRepository;

  constructor(deps: TeamSubscriptionServiceDeps = {}) {
    this.teamSubscriptionRepo = deps.teamSubscriptionRepo;
  }

  private getRepo(): TeamSubscriptionRepository {
    return this.teamSubscriptionRepo ?? injectRepo(TeamSubscriptionRepoToken);
  }

  /** 从主库判断团队是否存在非免费标准套餐记录（不校验过期时间；0 条或仅免费标准套餐视为免费）。 */
  async hasPaidTeamSubscription(teamId: string): Promise<boolean> {
    return this.getRepo().hasPaidSubscription({
      teamId: String(teamId),
      useReadReplica: false
    });
  }

  /** 从主库读取团队标准订阅列表，避免限额与权益校验受从库复制延迟影响。 */
  async findTeamStandardPlans(teamId: string): Promise<TeamSubscriptionDTO[]> {
    return this.getRepo().listByTeam({
      teamId: String(teamId),
      type: SubTypeEnum.standard,
      useReadReplica: false
    });
  }

  /** 从主库读取团队当前未过期的标准订阅，避免权益校验受从库复制延迟影响。 */
  async findActiveTeamStandardPlans(teamId: string): Promise<TeamSubscriptionDTO[]> {
    return this.getRepo().listByTeam({
      teamId: String(teamId),
      type: SubTypeEnum.standard,
      activeAfter: new Date(),
      useReadReplica: false
    });
  }

  /** 使用有效订阅和实时套餐配置判断隐藏品牌权益；读取异常交由调用方处理。 */
  async getTeamCanHideShareBrand(teamId: string): Promise<boolean> {
    const plans = await this.findActiveTeamStandardPlans(teamId);
    return getPlansCanHideShareBrand({
      plans,
      standardPlans: getSystemInstanceConfig().commercial.subPlans?.standard,
      now: Date.now()
    });
  }

  /**
   * 一次主库读取同时计算当前团队的品牌隐藏与团队模型准入权益（纯只读不写库）。
   * 团队模型准入复用 `resolveTeamModelQPMLimitFromPlans`，与管理端和推理链路保持同一口径。
   */
  async getTeamPlanEntitlements(
    teamId: string
  ): Promise<{ canHideShareBrand: boolean; canUseTeamModel: boolean }> {
    const plans = await this.findTeamStandardPlans(teamId);
    const standardPlans = getSystemInstanceConfig().commercial.subPlans?.standard;
    const now = Date.now();
    const teamModelLimit = resolveTeamModelQPMLimitFromPlans({ plans, standardPlans, now });

    return {
      canHideShareBrand: getPlansCanHideShareBrand({ plans, standardPlans, now }),
      canUseTeamModel: teamModelLimit === undefined || teamModelLimit > 0
    };
  }

  /**
   * 按应用/资源所属团队的套餐与系统配置解析有效文件上传限制（供外链初始化与预签名共用）。
   * 无商业标准套餐时直接使用系统上限。开启后只读标准订阅，与完整权益查询共用套餐判定：
   * 仅当团队尚无任何标准订阅记录时等效回退免费套餐配置；已有订阅但对应等级配置已移除时统一回退系统上限。
   */
  async getTeamFileUploadLimits(teamId: string): Promise<FileUploadLimitsType> {
    const { commercial, resource } = getSystemInstanceConfig();
    if (!commercial.subPlans?.standard) {
      return getFileUploadLimits({ systemLimit: resource });
    }

    const plans = await this.findTeamStandardPlans(teamId);
    const { standardPlan, resolvedStandard } = resolveTeamStandardPlan({ plans });

    return getFileUploadLimits({
      teamPlan: resolvedStandard,
      plan: standardPlan ? undefined : getStandardPlanConfig(StandardSubLevelEnum.free),
      systemLimit: resource
    });
  }
}

export const teamSubscriptionService = new TeamSubscriptionService();

/** 从主库判断团队是否存在非免费标准套餐记录（不校验过期时间；0 条或仅免费标准套餐视为免费）。 */
export const hasPaidTeamSubscription = (teamId: string): Promise<boolean> =>
  teamSubscriptionService.hasPaidTeamSubscription(teamId);

/** 从主库读取团队标准订阅列表，避免限额与权益校验受从库复制延迟影响。 */
export const findTeamStandardPlans = (teamId: string): Promise<TeamSubscriptionDTO[]> =>
  teamSubscriptionService.findTeamStandardPlans(teamId);

/** 从主库读取团队当前未过期的标准订阅，避免权益校验受从库复制延迟影响。 */
export const findActiveTeamStandardPlans = (teamId: string): Promise<TeamSubscriptionDTO[]> =>
  teamSubscriptionService.findActiveTeamStandardPlans(teamId);

/** 使用有效订阅和实时套餐配置判断隐藏品牌权益；读取异常交由调用方处理。 */
export const getTeamCanHideShareBrand = (teamId: string): Promise<boolean> =>
  teamSubscriptionService.getTeamCanHideShareBrand(teamId);

/** 纯只读获取当前团队品牌隐藏与团队模型准入权益（主库强一致）。 */
export const getTeamPlanEntitlements = (
  teamId: string
): Promise<{ canHideShareBrand: boolean; canUseTeamModel: boolean }> =>
  teamSubscriptionService.getTeamPlanEntitlements(teamId);

/**
 * 按应用/资源所属团队的套餐与系统配置解析有效文件上传限制（供外链初始化与预签名共用）。
 */
export const getTeamFileUploadLimits = (teamId: string): Promise<FileUploadLimitsType> =>
  teamSubscriptionService.getTeamFileUploadLimits(teamId);
