import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { UserError } from '@fastgpt/global/common/error/utils';
import { WechatRequestPolicyError } from '@fastgpt/service/support/outLink/wechat/request';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  authOutLinkCrud: vi.fn(),
  assertWechatOutLink: vi.fn(),
  getQRCodeStatus: vi.fn(),
  repositoryGet: vi.fn(),
  confirmWechatBinding: vi.fn<OutLinkRepository['confirmWechatBinding']>(),
  startWechatPolling: vi.fn(),
  outLinkRepoOverrides: {} as Partial<OutLinkRepository>
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'OutLinkRepository',
    overrides: mocks.outLinkRepoOverrides
  });
});

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: unknown) => fn
}));

vi.mock('@fastgpt/service/support/permission/publish/authLink', () => ({
  authOutLinkCrud: mocks.authOutLinkCrud
}));

vi.mock('@fastgpt/service/support/outLink/wechat/utils', () => ({
  assertWechatOutLink: mocks.assertWechatOutLink
}));

vi.mock('@fastgpt/service/support/outLink/wechat/ilinkClient', () => ({
  ILinkClient: class {
    getQRCodeStatus = mocks.getQRCodeStatus;
  }
}));

vi.mock('@fastgpt/dal/redis/caches', () => ({
  wechatQrLoginCache: {
    get: mocks.repositoryGet
  }
}));

vi.mock('@fastgpt/service/support/outLink/wechat/mq', () => ({
  startWechatPolling: mocks.startWechatPolling
}));

import handler from '@/pages/api/support/outLink/wechat/qrcode/status';

const outLinkId = '68ad85a7463006c963799a05';
const teamId = '507f1f77bcf86cd799439011';
const attemptId = 'eab36734-81b6-4346-a623-fd3821712cd6';
const outLink = {
  _id: outLinkId,
  teamId,
  shareId: 'share-1',
  type: 'wechat',
  app: { qrAttemptId: attemptId }
};
const qrData = {
  qrcode: 'qr-id',
  qrcode_img_content: 'qr-content'
};

const invokeStatus = (query: Record<string, string>) => {
  const { req, res } = createNextHttpContext({
    method: 'GET',
    url: '/api/support/outLink/wechat/qrcode/status',
    query
  });
  const setHeaderSpy = vi.spyOn(res, 'setHeader');
  return { req, res, setHeaderSpy, promise: Promise.resolve(handler(req, res)) };
};

describe('GET /api/support/outLink/wechat/qrcode/status', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(mocks.outLinkRepoOverrides);
    mocks.outLinkRepoOverrides.confirmWechatBinding = mocks.confirmWechatBinding;
    mocks.authOutLinkCrud.mockResolvedValue({ teamId, tmbId: 'tmb-1', outLink });
    mocks.assertWechatOutLink.mockResolvedValue(undefined);
    mocks.repositoryGet.mockResolvedValue(qrData);
    mocks.confirmWechatBinding.mockResolvedValue('confirmed');
    mocks.startWechatPolling.mockResolvedValue(undefined);
    mocks.getQRCodeStatus.mockResolvedValue({ status: 'wait' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns expired only for a missing Redis value', async () => {
    mocks.repositoryGet.mockResolvedValue(undefined);
    const { setHeaderSpy, promise } = invokeStatus({ outLinkId });

    await expect(promise).resolves.toEqual({ status: 'expired' });

    expect(setHeaderSpy).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(mocks.repositoryGet).toHaveBeenCalledWith({ outLinkId, tmbId: 'tmb-1', attemptId });
    expect(mocks.getQRCodeStatus).not.toHaveBeenCalled();
    expect(mocks.confirmWechatBinding).not.toHaveBeenCalled();
  });

  it('returns the upstream QR status without changing the outLink', async () => {
    mocks.getQRCodeStatus.mockResolvedValue({ status: 'scaned' });

    await expect(invokeStatus({ outLinkId }).promise).resolves.toEqual({ status: 'scaned' });

    expect(mocks.getQRCodeStatus).toHaveBeenCalledWith('qr-id');
    expect(mocks.confirmWechatBinding).not.toHaveBeenCalled();
    expect(mocks.startWechatPolling).not.toHaveBeenCalled();
  });

  it('degrades explicit unrecognized upstream QR status values to unknown instead of throwing 500', async () => {
    mocks.getQRCodeStatus.mockResolvedValue({ ret: 0, errcode: 0, status: 'future_wechat_status' });

    await expect(invokeStatus({ outLinkId }).promise).resolves.toEqual({
      status: UNKNOWN_ENUM_VALUE
    });

    expect(mocks.confirmWechatBinding).not.toHaveBeenCalled();
    expect(mocks.startWechatPolling).not.toHaveBeenCalled();
  });

  it.each([
    { ret: -1, errmsg: 'session_invalid' },
    { errcode: 40001, errmsg: 'session_expired' },
    { ret: -1, status: 'wait', errmsg: 'session_invalid' },
    {},
    { ret: 0 },
    { status: '' },
    { status: '   ' }
  ])(
    'rejects explicit upstream error or missing status payloads instead of returning unknown (%j)',
    async (upstreamPayload) => {
      mocks.getQRCodeStatus.mockResolvedValueOnce(upstreamPayload);

      const caught = await invokeStatus({ outLinkId, attemptId }).promise.catch(
        (err: unknown) => err
      );
      expect(caught).toBeInstanceOf(UserError);
      expect(caught).toMatchObject({
        displayMessage: 'publish:wechat.status_check_failed'
      });
      expect(mocks.confirmWechatBinding).not.toHaveBeenCalled();
      expect(mocks.startWechatPolling).not.toHaveBeenCalled();
    }
  );

  it('persists confirmed credentials once for its attempt and starts polling', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-22T06:00:00.000Z'));
    mocks.getQRCodeStatus.mockResolvedValue({
      status: 'confirmed',
      bot_token: 'bot-token',
      ilink_bot_id: 'bot-id',
      baseurl: 'https://ilinkai.weixin.qq.com',
      ilink_user_id: 'user-id'
    });

    await expect(invokeStatus({ outLinkId }).promise).resolves.toEqual({ status: 'confirmed' });

    expect(mocks.confirmWechatBinding).toHaveBeenCalledWith({
      id: outLinkId,
      teamId,
      data: {
        attemptId,
        token: 'bot-token',
        baseUrl: 'https://ilinkai.weixin.qq.com',
        accountId: 'bot-id',
        userId: 'user-id',
        loginTime: '2026-07-22T06:00:00.000Z'
      }
    });
    expect(mocks.startWechatPolling).toHaveBeenCalledWith('share-1');
  });

  it('keeps the existing fallback values for optional confirmed fields', async () => {
    mocks.getQRCodeStatus.mockResolvedValue({
      status: 'confirmed',
      bot_token: 'bot-token',
      ilink_bot_id: 'bot-id'
    });

    await invokeStatus({ outLinkId }).promise;

    expect(mocks.confirmWechatBinding).toHaveBeenCalledWith({
      id: outLinkId,
      teamId,
      data: expect.objectContaining({
        attemptId,
        baseUrl: 'https://ilinkai.weixin.qq.com',
        userId: ''
      })
    });
  });

  it('does not bind credentials to an unapproved service address', async () => {
    mocks.getQRCodeStatus.mockResolvedValue({
      status: 'confirmed',
      bot_token: 'bot-token',
      ilink_bot_id: 'bot-id',
      baseurl: 'https://example.invalid'
    });

    await expect(invokeStatus({ outLinkId }).promise).rejects.toThrow(
      'outside the allowed endpoints'
    );
    expect(mocks.confirmWechatBinding).not.toHaveBeenCalled();
    expect(mocks.startWechatPolling).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'confirmed', ilink_bot_id: 'bot-id' },
    { status: 'confirmed', bot_token: 'bot-token' }
  ])('does not confirm incomplete credentials: $status', async (statusData) => {
    mocks.getQRCodeStatus.mockResolvedValue(statusData);
    await expect(invokeStatus({ outLinkId }).promise).rejects.toThrow(
      'without binding credentials'
    );

    expect(mocks.confirmWechatBinding).not.toHaveBeenCalled();
    expect(mocks.startWechatPolling).not.toHaveBeenCalled();
  });

  it('propagates Cache read errors instead of treating them as expired', async () => {
    const error = new Error('redis read failed');
    mocks.repositoryGet.mockRejectedValue(error);

    await expect(invokeStatus({ outLinkId }).promise).rejects.toBe(error);

    expect(mocks.getQRCodeStatus).not.toHaveBeenCalled();
    expect(mocks.confirmWechatBinding).not.toHaveBeenCalled();
  });

  it('does not apply a late confirmation after the attempt has been replaced', async () => {
    mocks.getQRCodeStatus.mockResolvedValue({
      status: 'confirmed',
      bot_token: 'bot-token',
      ilink_bot_id: 'bot-id'
    });
    mocks.confirmWechatBinding.mockResolvedValue('expired');

    await expect(invokeStatus({ outLinkId, attemptId }).promise).resolves.toEqual({
      status: 'expired'
    });
    expect(mocks.startWechatPolling).not.toHaveBeenCalled();
  });

  it('recognizes a parallel confirmation of the same attempt without writing again', async () => {
    mocks.getQRCodeStatus.mockResolvedValue({
      status: 'confirmed',
      bot_token: 'bot-token',
      ilink_bot_id: 'bot-id'
    });
    mocks.confirmWechatBinding.mockResolvedValue('already_confirmed');

    await expect(invokeStatus({ outLinkId, attemptId }).promise).resolves.toEqual({
      status: 'confirmed'
    });
    expect(mocks.confirmWechatBinding).toHaveBeenCalledTimes(1);
    expect(mocks.startWechatPolling).toHaveBeenCalledWith('share-1');
  });

  it('recovers queue scheduling after the binding was already saved', async () => {
    mocks.authOutLinkCrud.mockResolvedValue({
      teamId,
      tmbId: 'tmb-1',
      outLink: { ...outLink, app: { ...outLink.app, bindingId: attemptId } }
    });
    mocks.startWechatPolling.mockRejectedValueOnce(new Error('queue unavailable'));
    await expect(invokeStatus({ outLinkId, attemptId }).promise).rejects.toThrow(
      'queue unavailable'
    );
    await expect(invokeStatus({ outLinkId, attemptId }).promise).resolves.toEqual({
      status: 'confirmed'
    });
    expect(mocks.getQRCodeStatus).not.toHaveBeenCalled();
    expect(mocks.confirmWechatBinding).not.toHaveBeenCalled();
  });

  it('rejects a request for an old attempt without reading Redis or iLink', async () => {
    const oldAttemptId = '7526d2d7-a6c2-4327-89ed-bb77f3318515';
    await expect(invokeStatus({ outLinkId, attemptId: oldAttemptId }).promise).resolves.toEqual({
      status: 'expired'
    });
    expect(mocks.repositoryGet).not.toHaveBeenCalled();
    expect(mocks.getQRCodeStatus).not.toHaveBeenCalled();
  });

  it('maps raw upstream status failures to a localized UserError while keeping policy errors', async () => {
    const policyError = new WechatRequestPolicyError('private_address');
    mocks.getQRCodeStatus.mockRejectedValueOnce(policyError);
    await expect(invokeStatus({ outLinkId, attemptId }).promise).rejects.toBe(policyError);

    mocks.getQRCodeStatus.mockRejectedValueOnce(
      new Error('iLink GET ilink/bot/get_qrcode_status failed: TypeError: fetch failed')
    );
    const caughtUpstream = await invokeStatus({ outLinkId, attemptId }).promise.catch(
      (err: unknown) => err
    );
    expect(caughtUpstream).toBeInstanceOf(UserError);
    expect(caughtUpstream).toMatchObject({
      displayMessage: 'publish:wechat.status_check_failed'
    });
    expect(mocks.confirmWechatBinding).not.toHaveBeenCalled();
  });
});
