import type { ConfigFormType } from '@/pageComponents/admin/config/type';
import { SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import type { SubPlanType } from '@fastgpt/global/support/wallet/sub/type';

/** 将存储的订阅套餐转为管理表单，缺失时保留原有的空值默认行为。 */
export function formatSubPlansStore2FormSchema(
  subPlans: SubPlanType | undefined
): ConfigFormType['paySettings']['subPlans'] {
  return {
    planDescriptionUrl: subPlans?.planDescriptionUrl ?? '',
    appRegistrationUrl: subPlans?.appRegistrationUrl ?? '',
    communitySupportTip: subPlans?.communitySupportTip ?? '',
    activityExpirationTime: subPlans?.activityExpirationTime,
    standard: subPlans?.[SubTypeEnum.standard],
    extraDatasetSizePrice: subPlans?.[SubTypeEnum.extraDatasetSize]?.price ?? 0,
    extraPointsPackages: subPlans?.[SubTypeEnum.extraPoints]?.packages ?? []
  };
}
