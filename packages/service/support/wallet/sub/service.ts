import { getFileUploadLimits, type FileUploadLimitsType } from '@fastgpt/global/common/file/limit';
import { StandardSubLevelEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { findActiveTeamStandardPlans, findTeamStandardPlans } from './entity';
import { getPlansCanHideShareBrand, getStandardPlanConfig, sortStandPlans } from './utils';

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
 * 按应用/资源所属团队的套餐与系统配置解析有效文件上传限制（供外链初始化与预签名共用）。
 * 保持纯只读，避免 GET 初始化或预签名触发免费套餐初始化写入；
 * 仅当团队没有任何标准订阅记录时回退免费套餐配置，已有订阅但对应等级配置已移除时保留团队覆盖值并回退系统上限。
 */
export const getTeamFileUploadLimits = async (teamId: string): Promise<FileUploadLimitsType> => {
  const plans = sortStandPlans(await findTeamStandardPlans(teamId));
  const standard = plans[0];
  const plan = standard
    ? getStandardPlanConfig(standard.currentSubLevel)
    : getStandardPlanConfig(StandardSubLevelEnum.free);

  return getFileUploadLimits({
    teamPlan: standard,
    plan,
    systemLimit: getSystemInstanceConfig().resource
  });
};
