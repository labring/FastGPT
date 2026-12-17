import { i18nT } from '../../../common/i18n/utils';
import { UNKNOWN_ENUM_VALUE } from '../../../common/zod/enum';
import { billPayWayMap, billStatusMap, billTypeMap } from './constants';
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
