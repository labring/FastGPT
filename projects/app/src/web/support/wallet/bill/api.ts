import { GET, POST, PUT } from '@/web/common/api/request';
import type {
  CreateBillPropsType,
  CreateBillResponseType,
  GetBillListQueryType,
  GetBillListResponseType,
  CheckPayResultResponseType,
  UpdatePaymentPropsType,
  BillDetailResponseType,
  CancelBillPropsType,
  UpdateBillResponseType
} from '@fastgpt/global/openapi/support/wallet/bill/api';

export const getBills = (data: GetBillListQueryType) =>
  POST<GetBillListResponseType>({ url: `/proApi/support/wallet/bill/list`, data });

export const postCreatePayBill = (data: CreateBillPropsType) =>
  POST<CreateBillResponseType>({
    url: `/proApi/support/wallet/bill/create`,
    data,
    config: {
      deduplicate: true
    }
  });

export const checkBalancePayResult = (payId: string): Promise<CheckPayResultResponseType> =>
  GET<CheckPayResultResponseType>({
    url: `/proApi/support/wallet/bill/pay/checkPayResult`,
    params: { payId }
  });

export const putUpdatePayment = (data: UpdatePaymentPropsType) =>
  PUT<UpdateBillResponseType>({ url: `/proApi/support/wallet/bill/pay/updatePayment`, data });

export const balanceConversion = () =>
  GET<void>({ url: `/proApi/support/wallet/bill/balanceConversion` });

export const cancelBill = (data: CancelBillPropsType) =>
  POST({ url: `/proApi/support/wallet/bill/cancel`, data });

export const getBillDetail = (billId: string) =>
  GET<BillDetailResponseType>({ url: `/proApi/support/wallet/bill/detail`, params: { billId } });
