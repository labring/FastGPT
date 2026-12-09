import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@fastgpt/service/common/response');

import { WechatQrcodeGenerateResponseSchema } from '@fastgpt/global/openapi/support/outLink/provider/wechat';
import { UserError } from '@fastgpt/global/common/error/utils';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { jsonRes } from '@fastgpt/service/common/response';
import { WechatRequestPolicyError } from '@fastgpt/service/support/outLink/wechat/request';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { resolveWechatQrErrorMessage } from '@/pageComponents/app/detail/Publish/Wechat/QRLoginModal';

const mocks = vi.hoisted(() => ({
  authOutLinkCrud: vi.fn(),
  assertWechatOutLink: vi.fn(),
  getQRCode: vi.fn(),
  repositorySet: vi.fn(),
  setWechatQrAttempt: vi.fn<OutLinkRepository['setWechatQrAttempt']>(),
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
    getQRCode = mocks.getQRCode;
  }
}));

vi.mock('@fastgpt/service/support/outLink/wechat/mq', () => ({ startWechatPolling: vi.fn() }));

vi.mock('@fastgpt/dal/redis/caches', () => ({
  WECHAT_QR_LOGIN_TTL_SECONDS: 480,
  wechatQrLoginCache: {
    set: mocks.repositorySet
  }
}));

import handler from '@/pages/api/support/outLink/wechat/qrcode/generate';

const outLinkId = '68ad85a7463006c963799a05';
const teamId = '507f1f77bcf86cd799439011';
const outLink = { _id: outLinkId, teamId, type: 'wechat' };
const qrData = {
  qrcode: 'qr-id',
  qrcode_img_content: 'qr-content'
};

const invokeGenerate = (body: Record<string, unknown>) => {
  const { req, res } = createNextHttpContext({
    method: 'POST',
    url: '/api/support/outLink/wechat/qrcode/generate',
    body
  });
  return { req, promise: Promise.resolve(handler(req, res)) };
};

describe('POST /api/support/outLink/wechat/qrcode/generate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(mocks.outLinkRepoOverrides);
    mocks.outLinkRepoOverrides.setWechatQrAttempt = mocks.setWechatQrAttempt;
    mocks.authOutLinkCrud.mockResolvedValue({ teamId, tmbId: 'tmb-1', outLink });
    mocks.assertWechatOutLink.mockResolvedValue(undefined);
    mocks.getQRCode.mockResolvedValue(qrData);
    mocks.repositorySet.mockResolvedValue(undefined);
    mocks.setWechatQrAttempt.mockResolvedValue(true);
  });

  it('returns the QR image and TTL while caching the QR identifier', async () => {
    const { req, promise } = invokeGenerate({ outLinkId });

    const result = WechatQrcodeGenerateResponseSchema.parse(await promise);
    expect(result).toEqual({ ...qrData, expireTime: 480, attemptId: expect.any(String) });
    expect(mocks.setWechatQrAttempt).toHaveBeenCalledWith({
      id: outLinkId,
      teamId,
      attemptId: result.attemptId
    });

    expect(mocks.authOutLinkCrud).toHaveBeenCalledWith({
      req,
      authToken: true,
      outLinkId,
      per: expect.any(Number)
    });
    expect(mocks.assertWechatOutLink).toHaveBeenCalledWith(outLink);
    expect(mocks.repositorySet).toHaveBeenCalledWith({
      outLinkId,
      tmbId: 'tmb-1',
      attemptId: result.attemptId,
      data: { qrcode: qrData.qrcode }
    });
  });

  it('does not cache a QR code when iLink omits the image content', async () => {
    mocks.getQRCode.mockResolvedValue({ qrcode: qrData.qrcode });

    await expect(invokeGenerate({ outLinkId }).promise).rejects.toThrow('invalid QR image content');
    expect(mocks.repositorySet).not.toHaveBeenCalled();
  });

  it('propagates Cache write failures instead of returning an unusable QR code', async () => {
    const error = new Error('redis write failed');
    mocks.repositorySet.mockRejectedValue(error);

    await expect(invokeGenerate({ outLinkId }).promise).rejects.toBe(error);
  });

  it('rejects invalid input before authorization or upstream calls', async () => {
    await expect(invokeGenerate({ outLinkId: 'invalid' }).promise).rejects.toBeDefined();

    expect(mocks.authOutLinkCrud).not.toHaveBeenCalled();
    expect(mocks.getQRCode).not.toHaveBeenCalled();
    expect(mocks.repositorySet).not.toHaveBeenCalled();
  });

  it('preserves policy errors and maps raw upstream failures to controlled localized errors', async () => {
    const serializeError = (error: unknown) => {
      let payload: unknown;
      const { res } = createNextHttpContext({
        method: 'POST',
        url: '/api/support/outLink/wechat/qrcode/generate'
      });
      res.json = vi.fn((body: unknown) => {
        payload = body;
        return res;
      });
      jsonRes(res, { error });
      return payload as Record<string, unknown>;
    };

    const policyError = new WechatRequestPolicyError('private_address');
    mocks.getQRCode.mockRejectedValueOnce(policyError);

    const caughtPolicy = await invokeGenerate({ outLinkId }).promise.catch((err: unknown) => err);
    expect(caughtPolicy).toBe(policyError);
    const policyPayload = serializeError(caughtPolicy);
    expect(policyPayload).toMatchObject({
      message: 'publish:wechat.error.private_address',
      errorType: 'UserError'
    });
    expect(
      resolveWechatQrErrorMessage({
        error: policyPayload,
        fallback: 'fallback',
        translate: (key) => (key === 'publish:wechat.error.private_address' ? 'DNS 异常' : key)
      })
    ).toBe('DNS 异常');

    mocks.getQRCode.mockRejectedValueOnce(
      new Error(
        'iLink POST ilink/bot/get_bot_qrcode failed: Error: HTTP 502: <html>Bad Gateway</html>'
      )
    );

    const caughtUpstream = await invokeGenerate({ outLinkId }).promise.catch((err: unknown) => err);
    expect(caughtUpstream).toBeInstanceOf(UserError);
    const upstreamPayload = serializeError(caughtUpstream);
    expect(upstreamPayload).toMatchObject({
      message: 'publish:wechat.qr_generate_failed',
      errorType: 'UserError'
    });
    expect(
      resolveWechatQrErrorMessage({
        error: upstreamPayload,
        fallback: 'fallback',
        translate: (key) => (key === 'publish:wechat.qr_generate_failed' ? '生成失败' : key)
      })
    ).toBe('生成失败');

    // 已登记的 FastGPT 业务码可正常展示
    const businessPayload = serializeError(OutLinkErrEnum.unExist);
    expect(
      resolveWechatQrErrorMessage({
        error: businessPayload,
        fallback: '生成失败',
        translate: (key) => (key === businessPayload.message ? '分享链接不存在' : key)
      })
    ).toBe('分享链接不存在');

    // 未经业务边界包装的普通错误、网关非 FastGPT JSON 及不匹配的业务码均回退本地化兜底
    const rawPayload = serializeError(new Error('HTTP 502: <html>Bad Gateway</html>'));
    expect(
      resolveWechatQrErrorMessage({
        error: rawPayload,
        fallback: '生成失败',
        translate: (key) => key
      })
    ).toBe('生成失败');
    expect(
      resolveWechatQrErrorMessage({
        error: { code: 502, statusText: 'Bad Gateway', message: 'upstream gateway error' },
        fallback: '生成失败',
        translate: (key) => key
      })
    ).toBe('生成失败');
    expect(
      resolveWechatQrErrorMessage({
        error: { code: 502, statusText: OutLinkErrEnum.unExist, message: 'spoofed' },
        fallback: '生成失败',
        translate: (key) => key
      })
    ).toBe('生成失败');
  });
});
