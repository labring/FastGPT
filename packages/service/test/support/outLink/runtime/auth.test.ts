import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutLinkSchemaType } from '@fastgpt/global/support/outLink/type';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';

vi.mock('@fastgpt/service/common/rateLimit/interface/outLink', () => ({
  assertOutLinkRateLimit: vi.fn().mockResolvedValue(undefined)
}));

import { assertOutLinkRateLimit } from '@fastgpt/service/common/rateLimit/interface/outLink';
import { authOutLinkLimit } from '@fastgpt/service/support/outLink/runtime/auth';

const createOutLink = (
  usagePoints: number,
  maxUsagePoints?: number,
  QPM?: number
): OutLinkSchemaType =>
  ({
    _id: '68ad85a7463006c963799a01',
    shareId: 'share-test-id',
    teamId: '68ad85a7463006c963799a02',
    tmbId: '68ad85a7463006c963799a03',
    appId: '68ad85a7463006c963799a04',
    type: PublishChannelEnum.share,
    name: 'share-limit-test',
    usagePoints,
    lastTime: new Date(),
    limit:
      maxUsagePoints === undefined
        ? QPM === undefined
          ? {}
          : { QPM }
        : QPM === undefined
          ? { maxUsagePoints }
          : { QPM, maxUsagePoints }
  }) as OutLinkSchemaType;

describe('authOutLinkLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { maxUsagePoints: undefined, usagePoints: 100, overLimit: false },
    { maxUsagePoints: -1, usagePoints: 100, overLimit: false },
    { maxUsagePoints: 0, usagePoints: 0, overLimit: true },
    { maxUsagePoints: 0, usagePoints: 0.001, overLimit: true },
    { maxUsagePoints: 1, usagePoints: 0.5, overLimit: false },
    { maxUsagePoints: 1, usagePoints: 1, overLimit: true },
    { maxUsagePoints: 1, usagePoints: 1.001, overLimit: true }
  ])('enforces quota boundaries: %j', async ({ maxUsagePoints, usagePoints, overLimit }) => {
    const outLink = createOutLink(usagePoints, maxUsagePoints);

    if (overLimit) {
      await expect(
        authOutLinkLimit({ outLink, outLinkUid: 'guest-1', question: 'hi' })
      ).rejects.toThrow('链接超出使用限制');
    } else {
      await expect(
        authOutLinkLimit({ outLink, outLinkUid: 'guest-1', question: 'hi' })
      ).resolves.toEqual({ uid: 'guest-1' });
    }
  });

  it('limits legacy zero QPM to 100 requests per minute', async () => {
    const outLink = createOutLink(0, -1, 0);
    await authOutLinkLimit({ outLink, outLinkUid: 'guest-1', question: 'hi' });
    expect(assertOutLinkRateLimit).toHaveBeenCalledExactlyOnceWith({
      outLinkId: outLink._id,
      uid: 'guest-1',
      limit: 100
    });
  });

  it('skips QPM rate limit when limit.QPM is absent and enforces it when explicitly positive', async () => {
    await expect(
      authOutLinkLimit({
        outLink: createOutLink(0, -1, undefined),
        outLinkUid: 'guest-1',
        question: 'hi'
      })
    ).resolves.toEqual({ uid: 'guest-1' });
    expect(assertOutLinkRateLimit).not.toHaveBeenCalled();

    await expect(
      authOutLinkLimit({
        outLink: createOutLink(0, -1, 60),
        outLinkUid: 'guest-1',
        question: 'hi'
      })
    ).resolves.toEqual({ uid: 'guest-1' });
    expect(assertOutLinkRateLimit).toHaveBeenCalledExactlyOnceWith({
      outLinkId: '68ad85a7463006c963799a01',
      uid: 'guest-1',
      limit: 60
    });
  });
});
