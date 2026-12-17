import { i18nT } from '../../../common/i18n/utils';
import { UNKNOWN_ENUM_VALUE, type UnknownEnumValue } from '../../../common/zod/enum';
import { StandardSubLevelEnum, standardSubLevelMap, subModeMap } from './constants';
import type {
  PlanLevelFormat,
  StandardSubLevelReadType,
  StandSubPlanLevelMapType,
  SubModeRead,
  SubPlanType,
  TeamStandardSubPlanItemType
} from './type';

/** 未知订阅只继承免费版配置，不能据此修改实际等级、签发积分或发起续费。 */
export const getStandardPlanConfigLevel = (level: `${StandardSubLevelEnum}` | UnknownEnumValue) =>
  level === UNKNOWN_ENUM_VALUE ? StandardSubLevelEnum.free : level;

/**
 * 仅供 HTTP 响应序列化。旧页面刷新时不能收到未知枚举，保留实际配额、积分和日期。
 * 所有受支持客户端都能处理 unknown 后可移除此兼容分支。
 */
export const getClientPlanLevel = (level: StandardSubLevelReadType, format: PlanLevelFormat) =>
  format === 'extended' || level !== UNKNOWN_ENUM_VALUE ? level : StandardSubLevelEnum.free;

export const getStandardPlanLabel = (
  level: `${StandardSubLevelEnum}` | UnknownEnumValue,
  plans?: StandSubPlanLevelMapType
) =>
  level === UNKNOWN_ENUM_VALUE
    ? i18nT('common:support.wallet.subscription.standardSubLevel.unknown')
    : plans?.[level]?.name || standardSubLevelMap[level].label;

/** 获取订阅周期展示文案键；跨版本未知周期回退为通用未知文案。 */
export const getSubModeLabel = (mode: SubModeRead) =>
  mode === UNKNOWN_ENUM_VALUE ? i18nT('common:UnKnow') : subModeMap[mode].label;

/**
 * 获取套餐运行时生效配置。定制套餐缺失权益继承高级版，水印控制权益始终独立。
 * 该函数仅合并内存数据，不承担配置清洗或持久化转换。
 */
export const getRuntimeStandardPlanConfig = ({
  plans,
  level
}: {
  plans?: StandSubPlanLevelMapType;
  level: `${StandardSubLevelEnum}` | UnknownEnumValue;
}): TeamStandardSubPlanItemType | undefined => {
  const plan = plans?.[getStandardPlanConfigLevel(level)];
  if (level === UNKNOWN_ENUM_VALUE && plan) {
    return { ...plan, name: getStandardPlanLabel(level), desc: undefined };
  }
  if (level !== StandardSubLevelEnum.custom) return plan;

  const advancedPlan = plans?.[StandardSubLevelEnum.advanced];
  if (!plan || !advancedPlan) return;

  // 兼容旧版 Pro 配置中由表单空值写入的 null/空字符串，避免覆盖高级版的有效默认值。
  const configuredOverrides = Object.fromEntries(
    Object.entries(plan).filter(([key, value]) => {
      // 上传额度的 0 表示未配置，应继续继承高级版；其他权益保留原有零值语义。
      if ((key === 'maxUploadFileSize' || key === 'maxUploadFileCount') && value === 0)
        return false;
      return value !== undefined && value !== null && value !== '';
    })
  );
  return {
    ...advancedPlan,
    ...configuredOverrides,
    canHideShareBrand: plan.canHideShareBrand === true
  };
};

/** 返回可直接用于运行时和客户端展示的套餐配置，不修改原始系统配置。 */
export const getRuntimeSubPlansConfig = (subPlans?: SubPlanType): SubPlanType | undefined => {
  const customPlan = getRuntimeStandardPlanConfig({
    plans: subPlans?.standard,
    level: StandardSubLevelEnum.custom
  });
  if (!subPlans?.standard?.custom || !customPlan) return subPlans;

  return {
    ...subPlans,
    standard: {
      ...subPlans.standard,
      [StandardSubLevelEnum.custom]: customPlan
    }
  };
};
