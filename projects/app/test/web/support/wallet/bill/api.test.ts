import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BillStatusEnum } from '@fastgpt/global/support/wallet/bill/constants';

const mockGet = vi.hoisted(() => vi.fn());

vi.mock('@/web/common/api/request', () => ({
  GET: mockGet,
  POST: vi.fn(),
  PUT: vi.fn(),
  DELETE: vi.fn()
}));

import { balanceConversion, checkBalancePayResult } from '@/web/support/wallet/bill/api';
import { redeemCoupon } from '@/web/support/user/team/api';

describe('wallet quota top-up unlockTask trigger', () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it('triggers unlockTask after successful payment, balance conversion, and coupon redeem', async () => {
    mockGet
      .mockResolvedValueOnce({ status: BillStatusEnum.NOTPAY })
      .mockResolvedValueOnce({ status: BillStatusEnum.SUCCESS })
      .mockRejectedValueOnce(new Error('unlock failed'))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ redeemed: true })
      .mockResolvedValueOnce(undefined);

    await expect(checkBalancePayResult('pay-1')).resolves.toEqual({
      status: BillStatusEnum.NOTPAY
    });
    expect(mockGet).toHaveBeenCalledTimes(1);

    await expect(checkBalancePayResult('pay-2')).resolves.toEqual({
      status: BillStatusEnum.SUCCESS
    });
    await expect(balanceConversion()).resolves.toBeUndefined();
    await expect(redeemCoupon('COUPON-1')).resolves.toEqual({ redeemed: true });

    expect(mockGet).toHaveBeenCalledWith('/proApi/support/wallet/bill/balanceConversion');
    expect(mockGet).toHaveBeenCalledWith('/proApi/support/wallet/coupon/redeem', {
      key: 'COUPON-1'
    });
    expect(mockGet.mock.calls.filter(([url]) => url === '/common/system/unlockTask')).toHaveLength(
      3
    );
  });
});
