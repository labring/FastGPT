import { i18nT } from '../../../common/i18n/utils';
import { BillTypeEnum } from '../bill/constants';

/** 当前来源用尽后，缺口不超过此积分数就由当前来源超扣。 */
export const POINT_OVERDRAFT_LIMIT = 100;

export enum SubTypeEnum {
  standard = 'standard',
  extraDatasetSize = 'extraDatasetSize',
  extraPoints = 'extraPoints'
}

export const subTypeMap = {
  [SubTypeEnum.standard]: {
    label: i18nT('common:support.wallet.subscription.type.standard'),
    icon: 'support/account/plans',
    orderType: BillTypeEnum.standSubPlan
  },
  [SubTypeEnum.extraDatasetSize]: {
    label: i18nT('common:support.wallet.subscription.type.extraDatasetSize'),
    icon: 'core/dataset/datasetLight',
    orderType: BillTypeEnum.extraDatasetSub
  },
  [SubTypeEnum.extraPoints]: {
    label: i18nT('common:support.wallet.subscription.type.extraPoints'),
    icon: 'core/chat/chatLight',
    orderType: BillTypeEnum.extraPoints
  }
};

export enum SubModeEnum {
  month = 'month',
  year = 'year'
}
export const subModeMap = {
  [SubModeEnum.month]: {
    label: i18nT('common:support.wallet.subscription.mode.Month'),
    durationMonth: 1,
    payMonth: 1
  },
  [SubModeEnum.year]: {
    label: i18nT('common:support.wallet.subscription.mode.Year'),
    durationMonth: 12,
    payMonth: 10
  }
};

export enum StandardSubLevelEnum {
  free = 'free',
  basic = 'basic',
  advanced = 'advanced',
  custom = 'custom',

  /** @deprecated */
  experience = 'experience',
  /** @deprecated */
  team = 'team',
  /** @deprecated */
  enterprise = 'enterprise'
}

/** 各套餐等级的审计日志默认保留天数。 */
export const defaultAuditLogRetentionDays: Record<StandardSubLevelEnum, number> = {
  [StandardSubLevelEnum.free]: 90,
  [StandardSubLevelEnum.basic]: 360,
  [StandardSubLevelEnum.advanced]: 1080,
  [StandardSubLevelEnum.custom]: 1080,
  [StandardSubLevelEnum.experience]: 360,
  [StandardSubLevelEnum.team]: 1080,
  [StandardSubLevelEnum.enterprise]: 1080
};

export const standardSubLevelMap = {
  [StandardSubLevelEnum.free]: {
    label: i18nT('common:support.wallet.subscription.standardSubLevel.free'),
    desc: i18nT('common:support.wallet.subscription.standardSubLevel.free desc'),
    weight: 1
  },
  [StandardSubLevelEnum.basic]: {
    label: i18nT('common:support.wallet.subscription.standardSubLevel.basic'),
    desc: i18nT('common:support.wallet.subscription.standardSubLevel.basic_desc'),
    weight: 4
  },
  [StandardSubLevelEnum.advanced]: {
    label: i18nT('common:support.wallet.subscription.standardSubLevel.advanced'),
    desc: i18nT('common:support.wallet.subscription.standardSubLevel.advanced_desc'),
    weight: 5
  },
  [StandardSubLevelEnum.custom]: {
    label: i18nT('common:support.wallet.subscription.standardSubLevel.custom'),
    desc: i18nT('common:support.wallet.subscription.standardSubLevel.custom_desc'),
    weight: 7
  },

  // deprecated
  [StandardSubLevelEnum.experience]: {
    label: i18nT('common:support.wallet.subscription.standardSubLevel.experience'),
    desc: i18nT('common:support.wallet.subscription.standardSubLevel.experience_desc'),
    weight: 2
  },
  [StandardSubLevelEnum.team]: {
    label: i18nT('common:support.wallet.subscription.standardSubLevel.team'),
    desc: i18nT('common:support.wallet.subscription.standardSubLevel.team_desc'),
    weight: 3
  },
  [StandardSubLevelEnum.enterprise]: {
    label: i18nT('common:support.wallet.subscription.standardSubLevel.enterprise'),
    desc: i18nT('common:support.wallet.subscription.standardSubLevel.enterprise_desc'),
    weight: 6
  }
};
