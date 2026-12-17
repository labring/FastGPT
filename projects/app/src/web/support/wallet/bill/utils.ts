import type {
  BillItemType,
  CreateBillResponseType
} from '@fastgpt/global/openapi/support/wallet/bill/api';
import { BillPayWayEnum, BillStatusEnum } from '@fastgpt/global/support/wallet/bill/constants';
import { canUpdateBillPayment } from '@fastgpt/global/support/wallet/bill/tools';
import { BillPayWayWriteSchema } from '@fastgpt/global/support/wallet/bill/type';
import { formatStorePrice2Read } from '@fastgpt/global/support/wallet/usage/tools';
import { checkBalancePayResult, putUpdatePayment } from './api';

export type QRPayBillData = Omit<CreateBillResponseType, 'billId' | 'payment'> & {
  billId: string;
  payment: BillPayWayEnum;
};

type PayToastFn = (options: { title: string; status: 'success' | 'warning' }) => void;

/** 收窄支付渠道：直接复用写路径严格契约，拦截缺失与跨版本 `'unknown'`。 */
export const isKnownBillPayWay = (payWay: unknown): payWay is BillPayWayEnum =>
  BillPayWayWriteSchema.safeParse(payWay).success;

/**
 * 统一处理新购下单结果：先收窄支付渠道，未知渠道仅提示并中止外链跳转、支付弹窗与查单轮询，
 * 已创建订单保留在账单列表中供后续查询；已知渠道按原约定打开支付链接或拉起扫码弹窗。
 */
export const handleCreatedPayBillResult = ({
  res,
  t,
  toast,
  onOpenQrPay
}: {
  res: CreateBillResponseType;
  t: (key: string) => string;
  toast: PayToastFn;
  onOpenQrPay: (qrPayData: QRPayBillData) => void;
}) => {
  if (!isKnownBillPayWay(res.payment)) {
    toast({
      title: t('common:no_pay_way'),
      status: 'warning'
    });
    return;
  }

  if (res.payUrl) {
    window.open(res.payUrl, '_blank');
    return;
  }

  if (!res.billId) {
    toast({
      title: t('common:no_pay_way'),
      status: 'warning'
    });
    return;
  }

  onOpenQrPay({
    ...res,
    billId: res.billId,
    payment: res.payment
  });
};

/**
 * 查单并推进订单状态：
 * `NOTPAY` 时先收窄 `bill.metadata.payWay`，缺失或跨版本未知渠道仅提示并阻断 `putUpdatePayment`。
 */
export const refreshBillPayOrder = async ({
  bill,
  t,
  toast,
  onOpenQrPay,
  onRefreshList
}: {
  bill: BillItemType;
  t: (key: string) => string;
  toast: PayToastFn;
  onOpenQrPay: (qrPayData: QRPayBillData) => void;
  onRefreshList: () => void;
}) => {
  if (!canUpdateBillPayment(bill)) {
    toast({
      title: t('common:not_support'),
      status: 'warning'
    });
    return;
  }

  const { status, description } = await checkBalancePayResult(bill._id);

  if (status === BillStatusEnum.SUCCESS) {
    toast({
      title: t('common:pay_success'),
      status: 'success'
    });
    onRefreshList();
    return;
  }

  if (status === BillStatusEnum.NOTPAY) {
    const payWay = bill.metadata?.payWay;
    // 退场或跨版本未知支付方式禁止继续发起续付，避免把非法渠道写入支付接口。
    if (!isKnownBillPayWay(payWay)) {
      toast({
        title: t('common:no_pay_way'),
        status: 'warning'
      });
      return;
    }

    const paymentData = await putUpdatePayment({
      billId: bill._id,
      payWay
    });

    // 企微支付直接打开 URL
    if (payWay === BillPayWayEnum.wecom && paymentData.payUrl) {
      toast({
        title: t('account_bill:wecom_not_pay_tip'),
        status: 'success'
      });
      window.open(paymentData.payUrl, '_blank');
      return;
    }

    onOpenQrPay({
      billId: bill._id,
      readPrice: formatStorePrice2Read(bill.price),
      payment: payWay,
      ...paymentData
    });
    return;
  }

  toast({
    title: description ? t(description) : t('common:UnKnow'),
    status: 'warning'
  });

  if (status === BillStatusEnum.CLOSED) {
    onRefreshList();
  }
};
