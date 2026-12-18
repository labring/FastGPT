import type z from 'zod';
import { fallbackEnum, strictEnum } from '../../../../common/zod/enum';
import { DiscountCouponStatusEnum, DiscountCouponTypeEnum } from './constants';

/** 折扣券类型写契约：折扣券写入与核销强校验，禁止未知券类型参与计费或落库。 */
export const DiscountCouponTypeWriteSchema = strictEnum(DiscountCouponTypeEnum, {
  reason: '折扣券写入与核销类型强校验，禁止未知券类型参与计费或落库'
});

/** 折扣券类型读契约：合法值原样保留，跨版本或已退役的未知类型回退为 `'unknown'`，避免列表或历史订单读取失败。 */
export const DiscountCouponTypeReadSchema = fallbackEnum(DiscountCouponTypeEnum);
export type DiscountCouponTypeRead = z.infer<typeof DiscountCouponTypeReadSchema>;

/** 折扣券状态读契约：合法值原样保留，跨版本未知状态回退为 `'unknown'`。 */
export const DiscountCouponStatusReadSchema = fallbackEnum(DiscountCouponStatusEnum);
export type DiscountCouponStatusRead = z.infer<typeof DiscountCouponStatusReadSchema>;

const knownDiscountCouponTypeSet = new Set<string>(Object.values(DiscountCouponTypeEnum));

/** 判断读取到的折扣券类型是否为当前版本已知枚举值。 */
export const isKnownDiscountCouponType = (type: unknown): type is DiscountCouponTypeEnum =>
  typeof type === 'string' && knownDiscountCouponTypeSet.has(type);
