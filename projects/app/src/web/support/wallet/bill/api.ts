import { GET, POST, PUT } from '@/web/common/api/request';
import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import {
  BillPayWayReadSchema,
  BillStatusReadSchema,
  BillTypeReadSchema
} from '@fastgpt/global/support/wallet/bill/type';
import { CouponTypeReadSchema } from '@fastgpt/global/support/wallet/sub/coupon/type';
import {
  OptionalStandardSubLevelReadSchema,
  StandardSubLevelReadSchema,
  SubModeReadSchema,
  SubTypeReadSchema
} from '@fastgpt/global/support/wallet/sub/type';
import type {
  BillDetailResponseType,
  BillItemType,
  CancelBillPropsType,
  CheckPayResultResponseType,
  CreateBillPropsType,
  CreateBillResponseType,
  GetBillListQueryType,
  GetBillListResponseType,
  UpdateBillResponseType,
  UpdatePaymentPropsType
} from '@fastgpt/global/openapi/support/wallet/bill/api';

const normalizeBillMetadata = (metadata: BillItemType['metadata']): BillItemType['metadata'] => {
  const validMetadata = assertResponseObject(metadata, 'bill metadata');
  return {
    ...validMetadata,
    ...(validMetadata.payWay !== undefined
      ? { payWay: BillPayWayReadSchema.parse(validMetadata.payWay) }
      : {}),
    ...(validMetadata.subMode !== undefined
      ? { subMode: SubModeReadSchema.parse(validMetadata.subMode) }
      : {}),
    ...(validMetadata.standSubLevel !== undefined
      ? { standSubLevel: StandardSubLevelReadSchema.parse(validMetadata.standSubLevel) }
      : {})
  };
};

const normalizeBillItem = <T extends BillItemType>(item: T): T => ({
  ...item,
  status: BillStatusReadSchema.parse(item.status),
  type: BillTypeReadSchema.parse(item.type),
  metadata: normalizeBillMetadata(item.metadata)
});

const normalizeCouponDetail = (
  couponDetail: NonNullable<BillDetailResponseType['couponDetail']>
): NonNullable<BillDetailResponseType['couponDetail']> => {
  const validCouponDetail = assertResponseObject(couponDetail, 'bill coupon detail');
  return {
    ...validCouponDetail,
    type: CouponTypeReadSchema.parse(validCouponDetail.type),
    subscriptions: normalizeArrayResponse(validCouponDetail.subscriptions, (sub) => {
      const validSub = assertResponseObject(sub, 'bill coupon subscription');
      const { level: rawLevel, ...restSub } = validSub;
      const normalizedLevel =
        rawLevel === undefined ? undefined : OptionalStandardSubLevelReadSchema.parse(rawLevel);
      return {
        ...restSub,
        type: SubTypeReadSchema.parse(validSub.type),
        ...(normalizedLevel !== undefined ? { level: normalizedLevel } : {})
      };
    })
  };
};

export const getBills = async (data: GetBillListQueryType): Promise<GetBillListResponseType> => {
  const response = await POST<GetBillListResponseType>({
    url: `/proApi/support/wallet/bill/list`,
    data
  });
  return normalizeListResponse(response, normalizeBillItem);
};

export const postCreatePayBill = async (
  data: CreateBillPropsType
): Promise<CreateBillResponseType> => {
  const response = await POST<CreateBillResponseType>({
    url: `/proApi/support/wallet/bill/create`,
    data,
    config: {
      deduplicate: true
    }
  });
  const validResponse = assertResponseObject(response, 'create pay bill');
  return {
    ...validResponse,
    payment: BillPayWayReadSchema.parse(validResponse.payment)
  };
};

export const checkBalancePayResult = async (payId: string): Promise<CheckPayResultResponseType> => {
  const response = await GET<CheckPayResultResponseType>({
    url: `/proApi/support/wallet/bill/pay/checkPayResult`,
    params: { payId }
  });
  const validResponse = assertResponseObject(response, 'check pay result');
  return {
    ...validResponse,
    status: BillStatusReadSchema.parse(validResponse.status)
  };
};

export const putUpdatePayment = (data: UpdatePaymentPropsType) =>
  PUT<UpdateBillResponseType>({ url: `/proApi/support/wallet/bill/pay/updatePayment`, data });

export const balanceConversion = () =>
  GET<void>({ url: `/proApi/support/wallet/bill/balanceConversion` });

export const cancelBill = (data: CancelBillPropsType) =>
  POST({ url: `/proApi/support/wallet/bill/cancel`, data });

export const getBillDetail = async (billId: string): Promise<BillDetailResponseType | null> => {
  const response = await GET<BillDetailResponseType | null>({
    url: `/proApi/support/wallet/bill/detail`,
    params: { billId }
  });
  if (response === null || response === undefined) {
    return null;
  }
  const validResponse = assertResponseObject(response, 'bill detail');
  return {
    ...normalizeBillItem(validResponse),
    ...(validResponse.couponDetail !== undefined
      ? { couponDetail: normalizeCouponDetail(validResponse.couponDetail) }
      : {})
  };
};
