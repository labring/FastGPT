import { i18nT } from '../../../common/i18n/utils';
import { UNKNOWN_ENUM_VALUE } from '../../../common/zod/enum';
import { BillStatusEnum, billPayWayMap, billStatusMap, billTypeMap } from './constants';
import type { BillPayWayRead, BillStatusRead, BillTypeRead, PriceOption } from './type';

/** 获取账单类型展示文案键；跨版本未知类型回退为通用未知文案。 */
export const getBillTypeLabel = (type: BillTypeRead) =>
  type === UNKNOWN_ENUM_VALUE ? i18nT('common:UnKnow') : billTypeMap[type].label;

/** 获取账单状态展示文案键；跨版本未知状态回退为通用未知文案。 */
export const getBillStatusLabel = (status: BillStatusRead) =>
  status === UNKNOWN_ENUM_VALUE ? i18nT('common:UnKnow') : billStatusMap[status].label;

/** 获取支付方式展示文案键；跨版本未知支付方式回退为通用未知文案。 */
export const getBillPayWayLabel = (payWay: BillPayWayRead) =>
  payWay === UNKNOWN_ENUM_VALUE ? i18nT('common:UnKnow') : billPayWayMap[payWay].label;

// 根据月份获取积分下限
export const getMinPointsByMonth = (month: number): number => {
  switch (month) {
    case 12:
      return 200;
    case 6:
      return 100;
    case 3:
      return 50;
    case 1:
      return 1;
    default:
      return 1;
  }
};

// 计算额外资源包的所需付款价格
export const calculatePrice = (unitPrice: number, option: PriceOption) => {
  switch (option.type) {
    case 'points':
      return unitPrice * option.points * 1;
    case 'dataset':
      return unitPrice * option.size * option.month;
    default:
      throw new Error('Invalid price option type');
  }
};

/** 从展示映射表中安全解析已知枚举项，遇到 `'unknown'`、缺省或未收录值时返回 `undefined` 供上层统一兜底。 */
export const resolveBillEnumEntry = <
  TEnum extends string,
  TMap extends Partial<Record<TEnum, unknown>>
>(
  value: TEnum | typeof UNKNOWN_ENUM_VALUE | undefined,
  entryMap: TMap
): TMap[TEnum] | undefined => {
  if (!value || value === UNKNOWN_ENUM_VALUE) {
    return undefined;
  }
  return entryMap[value];
};

/** 仅未支付且订单类型已知的账单允许发起支付方式更新，未知类型仅保留详情查看。 */
export const canUpdateBillPayment = (bill: {
  status: BillStatusRead;
  type: BillTypeRead;
}): boolean => bill.status === BillStatusEnum.NOTPAY && bill.type !== UNKNOWN_ENUM_VALUE;
