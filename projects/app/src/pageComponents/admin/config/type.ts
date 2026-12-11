/**
 * settings/config 管理员页面本地类型。
 */
import type { FastGPTConfigFileType } from '@fastgpt/global/common/system/types';
import type { SystemConfigsTypeEnum } from '@fastgpt/global/common/system/config/constants';
import type {
  PointsPackageItem,
  StandSubPlanLevelMapType
} from '@fastgpt/global/support/wallet/sub/type';

export type ConfigStoreType = {
  [SystemConfigsTypeEnum.fastgpt]: FastGPTConfigFileType;
  /** 套餐对应的 commercial 域 revision，用于套餐保存的乐观锁校验 */
  subPlansRevision?: number;
};

export type ConfigFormType = {
  paySettings: {
    subPlans: {
      planDescriptionUrl: string;
      appRegistrationUrl: string;
      communitySupportTip: string;
      activityExpirationTime?: Date;
      standard?: StandSubPlanLevelMapType;
      extraDatasetSizePrice: number;
      extraPointsPackages: PointsPackageItem[];
    };
  };
};
