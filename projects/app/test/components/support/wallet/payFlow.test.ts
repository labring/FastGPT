import { JSDOM } from 'jsdom';
import React, { act, forwardRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { BillPayWayEnum, BillStatusEnum } from '@fastgpt/global/support/wallet/bill/constants';
import Standard from '@/pageComponents/price/Standard';
import ExtraPlan from '@/pageComponents/price/ExtraPlan';
import QRCodePayModal from '@/components/support/wallet/QRCodePayModal';

const mocks = vi.hoisted(() => {
  const plan = {
    price: 99,
    totalPoints: 1000,
    maxTeamMember: 5,
    maxAppAmount: 10,
    maxDatasetAmount: 10,
    maxDatasetSize: 100,
    chatHistoryStoreDuration: 30,
    annualBonusPoints: 0,
    canHideShareBrand: false
  };
  return {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    toast: vi.fn(),
    toCanvas: vi.fn().mockResolvedValue(undefined),
    feConfigs: {
      show_outlink_brand: false,
      payConfig: { wx: true, alipay: true, bank: false }
    },
    subPlans: {
      standard: {
        free: { ...plan, price: 0 },
        basic: { ...plan, price: 99 },
        advanced: { ...plan, price: 299 }
      },
      extraDatasetSize: { price: 10 },
      extraPoints: {
        packages: [{ points: 1000, month: 1, price: 50 }]
      }
    },
    userInfo: {
      team: { isWecomTeam: false }
    },
    teamPlanStatus: {
      standard: { currentSubLevel: 'basic' }
    }
  };
});

vi.mock('@/web/common/api/request', () => ({
  GET: (...args: unknown[]) => mocks.get(...args),
  POST: (...args: unknown[]) => mocks.post(...args),
  PUT: (...args: unknown[]) => mocks.put(...args)
}));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: mocks.feConfigs, subPlans: mocks.subPlans })
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ userInfo: mocks.userInfo, teamPlanStatus: mocks.teamPlanStatus })
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: mocks.toast })
}));
vi.mock('qrcode', () => ({
  default: { toCanvas: (...args: unknown[]) => mocks.toCanvas(...args) }
}));
vi.mock('next-i18next', () => ({ Trans: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/LightTip', () => ({
  default: ({ text }: { text: string }) => React.createElement('div', { 'data-tip': text }, text)
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', { 'data-qr-pay-modal': 'true' }, children)
}));
vi.mock('@/components/Markdown', () => ({
  default: ({ source }: { source?: string }) =>
    React.createElement('div', { 'data-markdown': source })
}));
vi.mock('@/components/support/wallet/StandardPlanContentList', () => ({ default: () => null }));
vi.mock('@/components/support/wallet/ShareBrandFeature', () => ({ default: () => null }));
vi.mock('@/web/support/wallet/sub/discountCoupon/api', () => ({
  getDiscountCouponList: vi.fn().mockResolvedValue([])
}));
vi.mock('@fastgpt/web/components/common/Input/NumberInput', () => ({
  default: () => React.createElement('input', { type: 'number', defaultValue: 1 })
}));
vi.mock('@fastgpt/web/components/common/MySelect', () => ({ default: () => null }));
vi.mock('@chakra-ui/react', () => {
  const Div = forwardRef<HTMLDivElement, Record<string, unknown>>(function Div(props, ref) {
    return React.createElement('div', { ref }, props.children as React.ReactNode);
  });
  const Button = forwardRef<HTMLButtonElement, Record<string, unknown>>(
    function Button(props, ref) {
      return React.createElement(
        'button',
        {
          ref,
          type: 'button',
          disabled: Boolean(props.isDisabled),
          onClick: props.onClick as React.MouseEventHandler<HTMLButtonElement> | undefined
        },
        props.children as React.ReactNode
      );
    }
  );
  const Link = ({ children, href }: { children?: React.ReactNode; href?: string }) =>
    React.createElement('a', { href }, children);

  return { Box: Div, Flex: Div, Grid: Div, VStack: Div, HStack: Div, Text: Div, Button, Link };
});

const BILL_ID = '68ee0bd23d17260b7829b137';

describe('New purchase and QRCodePayModal payment channel narrowing', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;
  let windowOpenSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();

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
    vi.useRealTimers();
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it.each([
    {
      label: 'unknown channel with payUrl stops redirect, modal and polling',
      rawResponse: {
        billId: BILL_ID,
        readPrice: 99,
        payment: 'apple_pay',
        payUrl: 'https://pay.example.com/apple-1'
      },
      expectWarning: true,
      expectOpenUrl: undefined,
      expectQrModal: false
    },
    {
      label: 'unknown channel with qrCode stops modal and polling',
      rawResponse: {
        billId: BILL_ID,
        readPrice: 99,
        payment: 'apple_pay',
        qrCode: 'applepay://qr/1'
      },
      expectWarning: true,
      expectOpenUrl: undefined,
      expectQrModal: false
    },
    {
      label: 'known wecom channel with payUrl opens payment URL',
      rawResponse: {
        readPrice: 99,
        payment: BillPayWayEnum.wecom,
        payUrl: 'https://pay.wecom.example/std-1'
      },
      expectWarning: false,
      expectOpenUrl: 'https://pay.wecom.example/std-1',
      expectQrModal: false
    },
    {
      label: 'known wx channel with qrCode opens QRCodePayModal and polls pay result',
      rawResponse: {
        billId: BILL_ID,
        readPrice: 99,
        payment: BillPayWayEnum.wx,
        qrCode: 'weixin://pay/std-wx'
      },
      expectWarning: false,
      expectOpenUrl: undefined,
      expectQrModal: true
    }
  ])(
    'Standard purchase: $label',
    async ({ rawResponse, expectWarning, expectOpenUrl, expectQrModal }) => {
      mocks.post.mockResolvedValueOnce(rawResponse);
      mocks.get.mockResolvedValue({ status: BillStatusEnum.NOTPAY });

      await act(async () => {
        root.render(React.createElement(Standard, {}));
      });

      const buyButton = Array.from(container.querySelectorAll('button')).find(
        (btn) => btn.textContent === 'price:bill.buy_plan'
      );
      expect(buyButton).toBeDefined();

      await act(async () => {
        buyButton!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });

      expect(mocks.post).toHaveBeenCalledTimes(1);
      if (expectWarning) {
        expect(mocks.toast).toHaveBeenCalledWith({
          title: 'common:no_pay_way',
          status: 'warning'
        });
      } else {
        expect(mocks.toast).not.toHaveBeenCalledWith(
          expect.objectContaining({ title: 'common:no_pay_way' })
        );
      }

      if (expectOpenUrl) {
        expect(windowOpenSpy).toHaveBeenCalledTimes(1);
        expect(windowOpenSpy).toHaveBeenCalledWith(expectOpenUrl, '_blank');
      } else {
        expect(windowOpenSpy).not.toHaveBeenCalled();
      }

      const modal = container.querySelector('[data-qr-pay-modal="true"]');
      if (expectQrModal) {
        expect(modal).not.toBeNull();
        expect(mocks.toCanvas).toHaveBeenCalled();
        expect(mocks.get).toHaveBeenCalledWith({
          url: '/proApi/support/wallet/bill/pay/checkPayResult',
          params: { payId: BILL_ID }
        });
      } else {
        expect(modal).toBeNull();
        expect(mocks.toCanvas).not.toHaveBeenCalled();
        expect(mocks.get).not.toHaveBeenCalled();
      }
    }
  );

  it.each([
    {
      flow: 'extra points',
      buttonIndex: 0,
      expectedTip: 'price:button.extra_points_tip',
      rawResponse: {
        billId: BILL_ID,
        readPrice: 50,
        payment: 'apple_pay',
        qrCode: 'applepay://qr/points'
      },
      expectWarning: true,
      expectOpenUrl: undefined,
      expectQrModal: false
    },
    {
      flow: 'extra dataset size',
      buttonIndex: 1,
      expectedTip: 'price:button.extra_dataset_size_tip',
      rawResponse: {
        billId: BILL_ID,
        readPrice: 10,
        payment: 'apple_pay',
        payUrl: 'https://pay.example.com/dataset'
      },
      expectWarning: true,
      expectOpenUrl: undefined,
      expectQrModal: false
    },
    {
      flow: 'extra points with known wx qrCode',
      buttonIndex: 0,
      expectedTip: 'price:button.extra_points_tip',
      rawResponse: {
        billId: BILL_ID,
        readPrice: 50,
        payment: BillPayWayEnum.wx,
        qrCode: 'weixin://pay/points'
      },
      expectWarning: false,
      expectOpenUrl: undefined,
      expectQrModal: true
    },
    {
      flow: 'extra dataset size with known wx qrCode',
      buttonIndex: 1,
      expectedTip: 'price:button.extra_dataset_size_tip',
      rawResponse: {
        billId: BILL_ID,
        readPrice: 10,
        payment: BillPayWayEnum.wx,
        qrCode: 'weixin://pay/dataset'
      },
      expectWarning: false,
      expectOpenUrl: undefined,
      expectQrModal: true
    },
    {
      flow: 'extra dataset size with known wecom payUrl',
      buttonIndex: 1,
      expectedTip: 'price:button.extra_dataset_size_tip',
      rawResponse: {
        readPrice: 10,
        payment: BillPayWayEnum.wecom,
        payUrl: 'https://pay.wecom.example/dataset'
      },
      expectWarning: false,
      expectOpenUrl: 'https://pay.wecom.example/dataset',
      expectQrModal: false
    }
  ])(
    'ExtraPlan purchase ($flow)',
    async ({
      buttonIndex,
      expectedTip,
      rawResponse,
      expectWarning,
      expectOpenUrl,
      expectQrModal
    }) => {
      mocks.post.mockResolvedValueOnce(rawResponse);
      mocks.get.mockResolvedValue({ status: BillStatusEnum.NOTPAY });

      await act(async () => {
        root.render(React.createElement(ExtraPlan, {}));
      });

      const buyButtons = Array.from(container.querySelectorAll('button')).filter(
        (btn) => btn.textContent === 'price:support.wallet.Buy'
      );
      expect(buyButtons).toHaveLength(2);

      await act(async () => {
        buyButtons[buttonIndex]!.dispatchEvent(
          new dom.window.MouseEvent('click', { bubbles: true })
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });

      expect(mocks.post).toHaveBeenCalledTimes(1);
      if (expectWarning) {
        expect(mocks.toast).toHaveBeenCalledWith({
          title: 'common:no_pay_way',
          status: 'warning'
        });
      }

      if (expectOpenUrl) {
        expect(windowOpenSpy).toHaveBeenCalledTimes(1);
        expect(windowOpenSpy).toHaveBeenCalledWith(expectOpenUrl, '_blank');
      } else {
        expect(windowOpenSpy).not.toHaveBeenCalled();
      }

      const modal = container.querySelector('[data-qr-pay-modal="true"]');
      if (expectQrModal) {
        expect(modal).not.toBeNull();
        expect(container.querySelector(`[data-tip="${expectedTip}"]`)).not.toBeNull();
        expect(mocks.toCanvas).toHaveBeenCalled();
        expect(mocks.get).toHaveBeenCalledWith({
          url: '/proApi/support/wallet/bill/pay/checkPayResult',
          params: { payId: BILL_ID }
        });
      } else {
        expect(modal).toBeNull();
        expect(mocks.toCanvas).not.toHaveBeenCalled();
        expect(mocks.get).not.toHaveBeenCalled();
      }
    }
  );

  it('QRCodePayModal defense-in-depth refuses rendering and polling for unknown payment at runtime', async () => {
    const createUntypedElement: (
      type: typeof QRCodePayModal,
      props: Record<string, unknown>
    ) => React.ReactElement = React.createElement;

    await act(async () => {
      root.render(
        createUntypedElement(QRCodePayModal, {
          billId: BILL_ID,
          readPrice: 99,
          payment: UNKNOWN_ENUM_VALUE,
          qrCode: 'applepay://qr/bypass',
          iframeCode: '<form></form>',
          markdown: 'bank account'
        })
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });

    expect(container.innerHTML).toBe('');
    expect(mocks.toCanvas).not.toHaveBeenCalled();
    expect(mocks.get).not.toHaveBeenCalled();
  });
});
