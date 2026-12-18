import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { JSDOM } from 'jsdom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  DiscountCouponStatusEnum,
  DiscountCouponTypeEnum
} from '@fastgpt/global/support/wallet/sub/discountCoupon/constants';
import type { DiscountCouponListResponseType } from '@fastgpt/global/openapi/support/wallet/discountCoupon/api';

const state = vi.hoisted(() => ({
  coupons: [] as DiscountCouponListResponseType
}));

vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ userInfo: { team: { teamId: 'team-1' } } })
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } })
}));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: () => ({ data: state.coupons, loading: false })
}));
vi.mock('next/router', () => ({
  useRouter: () => ({ push: vi.fn() })
}));
vi.mock('@/web/support/wallet/sub/discountCoupon/api', () => ({
  getDiscountCouponList: vi.fn()
}));
vi.mock('@/pageComponents/account/bill/BillDetailModal', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/components/common/MyModal', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', {}, children)
}));
vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({
  default: () => React.createElement('div', { 'data-empty': 'true' })
}));
vi.mock('@fastgpt/web/components/common/Image/MyImage', () => ({
  default: ({ src, alt }: { src: string; alt?: string }) => React.createElement('img', { src, alt })
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name })
}));
vi.mock('@chakra-ui/react', () => {
  const Element = ({ children, ...props }: Record<string, unknown>) =>
    React.createElement(
      'div',
      {
        'data-opacity': props.opacity !== undefined ? String(props.opacity) : undefined,
        'data-color': typeof props.color === 'string' ? props.color : undefined
      },
      children as React.ReactNode
    );
  const Button = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('button', {}, children);
  return {
    Box: Element,
    Flex: Element,
    ModalBody: Element,
    Button
  };
});

import DiscountCouponsModal, {
  getDiscountCouponStatusText,
  isDiscountCouponUsable
} from '@/pageComponents/account/info/DiscountCouponsModal';

describe('DiscountCouponsModal enum fallback guards', () => {
  const identityT = ((key: string) => key) as Parameters<typeof getDiscountCouponStatusText>[1];

  beforeEach(() => {
    state.coupons = [];
  });

  it('computes usable flag and status prefix safely for known and unknown enum values', () => {
    expect(
      isDiscountCouponUsable({
        status: DiscountCouponStatusEnum.active,
        type: DiscountCouponTypeEnum.monthStandardDiscount70
      })
    ).toBe(true);
    expect(
      isDiscountCouponUsable({
        status: DiscountCouponStatusEnum.active,
        type: UNKNOWN_ENUM_VALUE
      })
    ).toBe(false);
    expect(
      isDiscountCouponUsable({
        status: UNKNOWN_ENUM_VALUE,
        type: DiscountCouponTypeEnum.monthStandardDiscount70
      })
    ).toBe(false);

    expect(getDiscountCouponStatusText(DiscountCouponStatusEnum.active, identityT)).toBe('');
    expect(getDiscountCouponStatusText(DiscountCouponStatusEnum.expired, identityT)).toBe(
      '(discount_coupon:expired)'
    );
    expect(getDiscountCouponStatusText(UNKNOWN_ENUM_VALUE, identityT)).toBe('(common:UnKnow)');
  });

  it('hides CTA and broken image for unknown-type active coupons and renders unknown status cleanly', () => {
    state.coupons = [
      {
        _id: '68ee0bd23d17260b7829b131',
        teamId: '68ee0bd23d17260b7829b130',
        type: DiscountCouponTypeEnum.monthStandardDiscount70,
        status: DiscountCouponStatusEnum.active,
        name: 'common:old_user_month_discount_70',
        description: 'common:old_user_month_discount_70_description',
        discount: 0.7,
        iconZh: '/imgs/system/discount70CN.svg',
        iconEn: '/imgs/system/discount70EN.svg',
        expiredTime: new Date('2026-12-31T00:00:00.000Z'),
        createTime: new Date('2026-01-01T00:00:00.000Z')
      },
      {
        _id: '68ee0bd23d17260b7829b132',
        teamId: '68ee0bd23d17260b7829b130',
        type: UNKNOWN_ENUM_VALUE,
        status: DiscountCouponStatusEnum.active,
        name: 'common:UnKnow',
        description: '',
        discount: 1,
        iconZh: '',
        iconEn: '',
        expiredTime: new Date('2026-12-31T00:00:00.000Z'),
        createTime: new Date('2026-01-02T00:00:00.000Z')
      },
      {
        _id: '68ee0bd23d17260b7829b133',
        teamId: '68ee0bd23d17260b7829b130',
        type: DiscountCouponTypeEnum.yearStandardDiscount90,
        status: UNKNOWN_ENUM_VALUE,
        name: 'common:old_user_year_discount_90',
        description: '',
        discount: 0.9,
        iconZh: '/imgs/system/discount90CN.svg',
        iconEn: '/imgs/system/discount90EN.svg',
        expiredTime: new Date('2026-12-31T00:00:00.000Z'),
        createTime: new Date('2026-01-03T00:00:00.000Z')
      }
    ];

    const dom = new JSDOM(
      renderToStaticMarkup(React.createElement(DiscountCouponsModal, { onClose: vi.fn() }))
    );
    const doc = dom.window.document;

    // 仅第 1 张已知可用券渲染“去使用”按钮（第 2 个按钮为底部 Close）
    const buttons = Array.from(doc.querySelectorAll('button')).map((btn) => btn.textContent);
    expect(buttons).toEqual(['discount_coupon:use', 'common:Close']);

    // 空图标路径不渲染破损 <img>，改为 common/info 占位图标
    const images = Array.from(doc.querySelectorAll('img')).map((img) => img.getAttribute('src'));
    expect(images).toEqual(['/imgs/system/discount70CN.svg', '/imgs/system/discount90CN.svg']);
    expect(doc.querySelector('[data-icon="common/info"]')).not.toBeNull();

    // 未知类型活跃券展示不可用提示，未知状态券展示未知状态前缀与操作列兜底文案
    expect(doc.body.textContent).toContain('common:coupon_unavailable');
    expect(doc.body.textContent).toContain('(common:UnKnow)');
    dom.window.close();
  });
});
