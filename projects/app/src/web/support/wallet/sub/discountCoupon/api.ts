import { GET } from '@/web/common/api/request';
import { assertResponseObject, normalizeArrayResponse } from '@/web/common/api/readBoundary';
import type { DiscountCouponListResponseType } from '@fastgpt/global/openapi/support/wallet/discountCoupon/api';
import {
  DiscountCouponStatusReadSchema,
  DiscountCouponTypeReadSchema
} from '@fastgpt/global/support/wallet/sub/discountCoupon/type';

export const getDiscountCouponList = (teamId: string) =>
  GET<DiscountCouponListResponseType>({
    url: `/proApi/support/wallet/discountCoupon/list`,
    params: { teamId }
  }).then((res) =>
    normalizeArrayResponse(res, (item) => {
      const valid = assertResponseObject(item, 'discount coupon');
      return {
        ...valid,
        type: DiscountCouponTypeReadSchema.parse(valid.type),
        status: DiscountCouponStatusReadSchema.parse(valid.status)
      };
    })
  );
