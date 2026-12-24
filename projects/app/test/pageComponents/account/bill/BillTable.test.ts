import { JSDOM } from 'jsdom';
import React, { act, forwardRef, useCallback, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BillPayWayEnum,
  BillStatusEnum,
  BillTypeEnum
} from '@fastgpt/global/support/wallet/bill/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { refreshBillPayOrder } from '@/web/support/wallet/bill/utils';
import BillTable from '@/pageComponents/account/bill/BillTable';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  toast: vi.fn(),
  qrPayProps: [] as Array<Record<string, unknown>>
}));

vi.mock('@/web/common/api/request', () => ({
  GET: (...args: unknown[]) => mocks.get(...args),
  POST: (...args: unknown[]) => mocks.post(...args),
  PUT: (...args: unknown[]) => mocks.put(...args)
}));

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: mocks.toast })
}));

vi.mock('@fastgpt/web/components/common/Pagination', () => ({ default: () => null }));
vi.mock('@fastgpt/web/hooks/usePagination', () => ({
  usePagination: (
    api: (params: Record<string, unknown>) => Promise<{ list: unknown[]; total: number }>
  ) => {
    const [data, setData] = useState<unknown[]>([]);
    const [total, setTotal] = useState(0);

    const getData = useCallback(
      (pageNum: number) => {
        void api({ pageNum, pageSize: 20 }).then((res) => {
          setData(res.list);
          setTotal(res.total);
        });
      },
      [api]
    );

    useEffect(() => {
      getData(1);
    }, [getData]);

    return {
      data,
      isLoading: false,
      paginationProps: {},
      getData,
      total,
      pageSize: 20
    };
  }
}));

vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyBox', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', {}, children)
}));
vi.mock('@fastgpt/web/components/common/MyPopover/PopoverConfirm', () => ({
  default: ({ Trigger }: { Trigger: React.ReactNode }) => React.createElement('div', {}, Trigger)
}));
vi.mock('@fastgpt/web/components/common/FixedTable', () => ({
  FixedTableLayout: ({
    renderHeader,
    renderBody
  }: {
    renderHeader: (props: { headerTableWidth: string }) => React.ReactNode;
    renderBody: () => React.ReactNode;
  }) => React.createElement('div', {}, renderHeader({ headerTableWidth: '100%' }), renderBody())
}));
vi.mock('@/pageComponents/account/bill/BillDetailModal', () => ({ default: () => null }));
vi.mock('@/components/support/wallet/QRCodePayModal', () => ({
  default: (props: Record<string, unknown>) => {
    mocks.qrPayProps.push(props);
    return React.createElement('div', {
      'data-qr-pay-modal': 'true',
      'data-bill-id': String(props.billId ?? ''),
      'data-payment': String(props.payment ?? '')
    });
  }
}));
vi.mock('@chakra-ui/react', () => {
  const Div = forwardRef<HTMLDivElement, Record<string, unknown>>(function Div(props, ref) {
    return React.createElement('div', { ref }, props.children as React.ReactNode);
  });
  const Table = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('table', {}, children);
  const Thead = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('thead', {}, children);
  const Tbody = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('tbody', {}, children);
  const Tr = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('tr', {}, children);
  const Th = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('th', {}, children);
  const Td = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('td', {}, children);
  const Button = ({
    children,
    isDisabled,
    onClick
  }: {
    children?: React.ReactNode;
    isDisabled?: boolean;
    onClick?: () => void;
  }) =>
    React.createElement(
      'button',
      { type: 'button', disabled: Boolean(isDisabled), onClick },
      children
    );

  return { Box: Div, Flex: Div, Table, Thead, Tbody, Tr, Th, Td, Button };
});

const BILL_ID = '68ee0bd23d17260b7829b137';

const createRawBill = (
  metadata: Record<string, unknown>,
  overrides: Record<string, unknown> = {}
) => ({
  _id: BILL_ID,
  teamId: '68ee0bd23d17260b7829b138',
  tmbId: '68ee0bd23d17260b7829b139',
  createTime: '2026-01-01T00:00:00.000Z',
  orderId: 'order-1',
  status: BillStatusEnum.NOTPAY,
  type: BillTypeEnum.standSubPlan,
  price: 9900000,
  metadata,
  ...overrides
});

describe('BillTable NOTPAY retry payment guard', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;
  let windowOpenSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qrPayProps.length = 0;

    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
    windowOpenSpy = vi.spyOn(dom.window, 'open').mockImplementation(() => null);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  });

  const renderAndClickUpdate = async (rawMetadata: Record<string, unknown>) => {
    mocks.post.mockResolvedValueOnce({
      total: 1,
      list: [createRawBill(rawMetadata)]
    });
    mocks.get.mockResolvedValueOnce({
      status: BillStatusEnum.NOTPAY
    });

    await act(async () => {
      root.render(React.createElement(BillTable, {}));
    });

    const updateButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Update'
    );
    expect(updateButton).toBeDefined();

    await act(async () => {
      updateButton!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    });
  };

  it.each([
    { label: 'missing payWay', metadata: {} },
    { label: 'unknown future payWay normalized to unknown', metadata: { payWay: 'apple_pay' } }
  ])('warns and blocks putUpdatePayment when NOTPAY bill has $label', async ({ metadata }) => {
    await renderAndClickUpdate(metadata);

    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.get).toHaveBeenCalledWith({
      url: '/proApi/support/wallet/bill/pay/checkPayResult',
      params: { payId: BILL_ID }
    });
    expect(mocks.toast).toHaveBeenCalledWith({
      title: 'common:no_pay_way',
      status: 'warning'
    });
    expect(mocks.put).not.toHaveBeenCalled();
    expect(windowOpenSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-qr-pay-modal="true"]')).toBeNull();
  });

  it.each([
    {
      label: 'wx opens QRCodePayModal',
      payWay: BillPayWayEnum.wx,
      updateResponse: { qrCode: 'weixin://pay/wx' },
      expectOpenUrl: undefined,
      expectQrModal: true
    },
    {
      label: 'wecom opens external payUrl',
      payWay: BillPayWayEnum.wecom,
      updateResponse: { payUrl: 'https://pay.wecom.example/order-1' },
      expectOpenUrl: 'https://pay.wecom.example/order-1',
      expectQrModal: false
    }
  ])(
    'calls putUpdatePayment once with original billId and payWay when NOTPAY bill has known channel ($label)',
    async ({ payWay, updateResponse, expectOpenUrl, expectQrModal }) => {
      mocks.put.mockResolvedValueOnce(updateResponse);

      await renderAndClickUpdate({ payWay });

      expect(mocks.put).toHaveBeenCalledTimes(1);
      expect(mocks.put).toHaveBeenCalledWith({
        url: '/proApi/support/wallet/bill/pay/updatePayment',
        data: { billId: BILL_ID, payWay }
      });

      if (expectOpenUrl) {
        expect(mocks.toast).toHaveBeenCalledWith({
          title: 'account_bill:wecom_not_pay_tip',
          status: 'success'
        });
        expect(windowOpenSpy).toHaveBeenCalledTimes(1);
        expect(windowOpenSpy).toHaveBeenCalledWith(expectOpenUrl, '_blank');
      } else {
        expect(windowOpenSpy).not.toHaveBeenCalled();
      }

      const modal = container.querySelector('[data-qr-pay-modal="true"]');
      if (expectQrModal) {
        expect(modal).not.toBeNull();
        expect(modal?.getAttribute('data-bill-id')).toBe(BILL_ID);
        expect(modal?.getAttribute('data-payment')).toBe(payWay);
        expect(mocks.qrPayProps[0]).toMatchObject({
          billId: BILL_ID,
          payment: payWay,
          readPrice: 99,
          qrCode: 'weixin://pay/wx'
        });
      } else {
        expect(modal).toBeNull();
      }
    }
  );

  it('disables Update button, keeps Details enabled, and short-circuits refreshBillPayOrder for NOTPAY bills with unknown type', async () => {
    mocks.post.mockResolvedValueOnce({
      total: 1,
      list: [createRawBill({ payWay: BillPayWayEnum.wx }, { type: 'future_bill_type_v9' })]
    });

    await act(async () => {
      root.render(React.createElement(BillTable, {}));
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const updateButton = buttons.find((btn) => btn.textContent === 'common:Update');
    const detailButton = buttons.find((btn) => btn.textContent === 'account_bill:detail');
    expect(updateButton?.disabled).toBe(true);
    expect(detailButton?.disabled).toBe(false);

    await refreshBillPayOrder({
      bill: {
        _id: BILL_ID,
        teamId: '68ee0bd23d17260b7829b138',
        tmbId: '68ee0bd23d17260b7829b139',
        createTime: new Date('2026-01-01T00:00:00.000Z'),
        orderId: 'order-1',
        status: BillStatusEnum.NOTPAY,
        type: UNKNOWN_ENUM_VALUE,
        price: 9900000,
        metadata: { payWay: BillPayWayEnum.wx }
      },
      t: (key) => key,
      toast: mocks.toast,
      onOpenQrPay: () => undefined,
      onRefreshList: () => undefined
    });
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.put).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith({
      title: 'common:not_support',
      status: 'warning'
    });
  });
});
