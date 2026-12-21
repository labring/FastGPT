import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import {
  createRedisLogicalKey,
  getRedisRuntime,
  toPhysicalRedisKey
} from '@fastgpt/dal/redis/runtime';
import { RATE_LIMIT_KEY_PREFIX } from '@fastgpt/service/common/rateLimit/core';
import {
  assertMemberRateLimit,
  MemberRateLimitPolicy
} from '@fastgpt/service/common/rateLimit/interface/member';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const getMemberRateLimitKey = (policy: string, memberId: string) =>
  toPhysicalRedisKey(
    createRedisLogicalKey({
      namespace: RATE_LIMIT_KEY_PREFIX,
      segments: ['member', policy, 'member', memberId]
    })
  );

const getRedisConnection = () => getRedisRuntime().getCommandConnection();

describe('assertMemberRateLimit', () => {
  const memberId = 'member-rate-limit';

  beforeEach(async () => {
    await getRedisConnection().del(
      getMemberRateLimitKey(MemberRateLimitPolicy.Transcriptions, memberId),
      getMemberRateLimitKey(MemberRateLimitPolicy.Transcriptions, 'another-member'),
      getMemberRateLimitKey(MemberRateLimitPolicy.RedeemCoupon, memberId),
      getMemberRateLimitKey(MemberRateLimitPolicy.CheckPayResult, memberId),
      getMemberRateLimitKey(MemberRateLimitPolicy.ExportDataset, memberId),
      getMemberRateLimitKey(MemberRateLimitPolicy.DownloadDatasetArchive, memberId),
      getMemberRateLimitKey(MemberRateLimitPolicy.ModelManageMutate, memberId),
      getMemberRateLimitKey(MemberRateLimitPolicy.ModelManageMutate, '68ee0bd23d17260b7829b137'),
      getMemberRateLimitKey(MemberRateLimitPolicy.ModelManageQuery, memberId),
      getMemberRateLimitKey(MemberRateLimitPolicy.ModelTest, memberId)
    );
  });

  it('applies the configured one-request-per-second policy', async () => {
    const params = { policy: MemberRateLimitPolicy.Transcriptions, memberId } as const;

    await expect(assertMemberRateLimit(params)).resolves.toBeUndefined();
    await expect(assertMemberRateLimit(params)).rejects.toBeTruthy();

    const ttl = await getRedisConnection().ttl(
      getMemberRateLimitKey(MemberRateLimitPolicy.Transcriptions, memberId)
    );
    expect(ttl).toBeGreaterThanOrEqual(0);
    expect(ttl).toBeLessThanOrEqual(1);
  });

  it('keeps members and policies independent', async () => {
    await assertMemberRateLimit({ policy: MemberRateLimitPolicy.Transcriptions, memberId });

    await expect(
      assertMemberRateLimit({
        policy: MemberRateLimitPolicy.Transcriptions,
        memberId: 'another-member'
      })
    ).resolves.toBeUndefined();
    await expect(
      assertMemberRateLimit({ policy: MemberRateLimitPolicy.RedeemCoupon, memberId })
    ).resolves.toBeUndefined();
  });

  it('applies the configured 60-request-per-minute policy', async () => {
    const params = { policy: MemberRateLimitPolicy.CheckPayResult, memberId } as const;

    for (let index = 0; index < 60; index++) {
      await assertMemberRateLimit(params);
    }
    await expect(assertMemberRateLimit(params)).rejects.toBeTruthy();
  });

  it('applies a one-minute window to export policies', async () => {
    const params = { policy: MemberRateLimitPolicy.DownloadDatasetArchive, memberId } as const;

    await expect(assertMemberRateLimit(params)).resolves.toBeUndefined();
    await expect(assertMemberRateLimit(params)).rejects.toBeTruthy();

    const ttl = await getRedisConnection().ttl(
      getMemberRateLimitKey(MemberRateLimitPolicy.DownloadDatasetArchive, memberId)
    );
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);

    await expect(
      assertMemberRateLimit({ policy: MemberRateLimitPolicy.ExportDataset, memberId })
    ).resolves.toBeUndefined();
  });

  it('enforces QPS=2 on model manage policies, QPS=5 on model test, normalizes 24-hex memberId, and recovers after 1s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const hexMemberId = '68ee0bd23d17260b7829b137';

      await expect(
        assertMemberRateLimit({
          policy: MemberRateLimitPolicy.ModelManageMutate,
          memberId: hexMemberId
        })
      ).resolves.toBeUndefined();
      await expect(
        assertMemberRateLimit({
          policy: MemberRateLimitPolicy.ModelManageMutate,
          memberId: hexMemberId.toUpperCase()
        })
      ).resolves.toBeUndefined();
      await expect(
        assertMemberRateLimit({
          policy: MemberRateLimitPolicy.ModelManageMutate,
          memberId: hexMemberId
        })
      ).rejects.toBe(ERROR_ENUM.tooManyRequest);

      for (let index = 0; index < 2; index++) {
        await assertMemberRateLimit({
          policy: MemberRateLimitPolicy.ModelManageQuery,
          memberId
        });
      }
      await expect(
        assertMemberRateLimit({
          policy: MemberRateLimitPolicy.ModelManageQuery,
          memberId
        })
      ).rejects.toBe(ERROR_ENUM.tooManyRequest);

      for (let index = 0; index < 5; index++) {
        await assertMemberRateLimit({
          policy: MemberRateLimitPolicy.ModelTest,
          memberId
        });
      }
      await expect(
        assertMemberRateLimit({
          policy: MemberRateLimitPolicy.ModelTest,
          memberId
        })
      ).rejects.toBe(ERROR_ENUM.tooManyRequest);

      // 仍在同一 1 秒窗口内时继续拒绝，跨过 1 秒窗口后三类策略均恢复放行。
      vi.advanceTimersByTime(999);
      await expect(
        assertMemberRateLimit({
          policy: MemberRateLimitPolicy.ModelManageMutate,
          memberId: hexMemberId
        })
      ).rejects.toBe(ERROR_ENUM.tooManyRequest);

      vi.advanceTimersByTime(2);
      await expect(
        assertMemberRateLimit({
          policy: MemberRateLimitPolicy.ModelManageMutate,
          memberId: hexMemberId
        })
      ).resolves.toBeUndefined();
      await expect(
        assertMemberRateLimit({
          policy: MemberRateLimitPolicy.ModelManageQuery,
          memberId
        })
      ).resolves.toBeUndefined();
      await expect(
        assertMemberRateLimit({
          policy: MemberRateLimitPolicy.ModelTest,
          memberId
        })
      ).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
