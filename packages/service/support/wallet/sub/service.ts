import { getFileUploadLimits, type FileUploadLimitsType } from '@fastgpt/global/common/file/limit';
import { StandardSubLevelEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { findActiveTeamStandardPlans } from './entity';
import { getPlansCanHideShareBrand, getStandardPlanConfig, getTeamStandPlan } from './utils';

/** 使用有效订阅和实时套餐配置判断隐藏品牌权益；读取异常交由调用方处理。 */
export const getTeamCanHideShareBrand = async (teamId: string): Promise<boolean> => {
  const plans = await findActiveTeamStandardPlans(teamId);
  return getPlansCanHideShareBrand({
    plans,
    standardPlans: getSystemInstanceConfig().commercial.subPlans?.standard,
    now: Date.now()
  });
};

/**
 * 按应用/资源所属团队的套餐与系统配置解析有效文件上传限制。
 * 保持纯只读，避免外链初始化等 GET 请求触发免费套餐初始化写入。
 */
export const getTeamFileUploadLimits = async (teamId: string): Promise<FileUploadLimitsType> => {
  const { standard } = await getTeamStandPlan({ teamId, readPreference: 'primary' });
  const fallbackFreePlan = !standard ? getStandardPlanConfig(StandardSubLevelEnum.free) : undefined;

  return getFileUploadLimits({
    teamPlan: standard,
    plan: fallbackFreePlan,
    systemLimit: getSystemInstanceConfig().resource
  });
};
