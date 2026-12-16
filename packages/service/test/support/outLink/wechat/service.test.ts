import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type { wechatQrLoginCache } from '@fastgpt/dal/redis/caches';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { UserError } from '@fastgpt/global/common/error/utils';
import type { ILinkClient } from '../../../../support/outLink/wechat/ilinkClient';
import type { startWechatPolling } from '../../../../support/outLink/wechat/mq';

const {
  outLinkRepoOverrides,
  mockCacheSet,
  mockCacheGet,
  mockGetQRCode,
  mockGetQRCodeStatus,
  mockStartWechatPolling
} = vi.hoisted(() => ({
  outLinkRepoOverrides: {} as Partial<OutLinkRepository>,
  mockCacheSet: vi.fn<typeof wechatQrLoginCache.set>(),
  mockCacheGet: vi.fn<typeof wechatQrLoginCache.get>(),
  mockGetQRCode: vi.fn<ILinkClient['getQRCode']>(),
  mockGetQRCodeStatus: vi.fn<ILinkClient['getQRCodeStatus']>(),
  mockStartWechatPolling: vi.fn<typeof startWechatPolling>()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('../../../utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'OutLinkRepository',
    overrides: outLinkRepoOverrides
  });
});

vi.mock('@fastgpt/dal/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/redis/caches')>();
  return {
    ...actual,
    wechatQrLoginCache: {
      set: mockCacheSet,
      get: mockCacheGet
    }
  };
});

vi.mock('../../../../support/outLink/wechat/ilinkClient', () => ({
  ILinkClient: class {
    getQRCode = mockGetQRCode;
    getQRCodeStatus = mockGetQRCodeStatus;
  }
}));

vi.mock('../../../../support/outLink/wechat/mq', () => ({
  startWechatPolling: mockStartWechatPolling
}));

import {
  generateWechatQrCode,
  getWechatQrStatus,
  logoutWechatChannel
} from '../../../../support/outLink/wechat/service';

const ATTEMPT_1 = '11111111-1111-4111-8111-111111111111';
const ATTEMPT_OLD = '22222222-2222-4222-8222-222222222222';

const VALID_CONFIRMED_STATUS = {
  status: 'confirmed',
  bot_token: 'bot-secret-token',
  ilink_bot_id: 'bot-123',
  ilink_user_id: 'user-456',
  baseurl: 'https://ilinkai.weixin.qq.com'
} as const;

describe('support/outLink/wechat/service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    outLinkRepoOverrides.setWechatQrAttempt = vi
      .fn<OutLinkRepository['setWechatQrAttempt']>()
      .mockResolvedValue(true);
    outLinkRepoOverrides.confirmWechatBinding = vi
      .fn<OutLinkRepository['confirmWechatBinding']>()
      .mockResolvedValue('confirmed');
    outLinkRepoOverrides.logoutWechatChannel = vi
      .fn<OutLinkRepository['logoutWechatChannel']>()
      .mockResolvedValue(true);
    mockCacheSet.mockResolvedValue(undefined);
    mockCacheGet.mockResolvedValue({ qrcode: 'qr-token-1' });
    mockGetQRCode.mockResolvedValue({
      qrcode: 'qr-token-1',
      qrcode_img_content: 'https://ilink.example.com/qr.png'
    });
    mockGetQRCodeStatus.mockResolvedValue({ ...VALID_CONFIRMED_STATUS });
    mockStartWechatPolling.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers qrAttemptId before requesting iLink QR and rejects missing outLink or invalid QR payload', async () => {
    const res = await generateWechatQrCode({
      outLinkId: 'out-1',
      teamId: 'team-1',
      tmbId: 'tmb-1'
    });

    expect(res.qrcode).toBe('qr-token-1');
    expect(res.attemptId).toBeTruthy();
    expect(outLinkRepoOverrides.setWechatQrAttempt).toHaveBeenCalledWith({
      id: 'out-1',
      teamId: 'team-1',
      attemptId: res.attemptId
    });
    expect(mockCacheSet).toHaveBeenCalledWith({
      outLinkId: 'out-1',
      tmbId: 'tmb-1',
      attemptId: res.attemptId,
      data: { qrcode: 'qr-token-1' }
    });

    // 目标渠道不存在直接抛 unExist，不外呼 iLink
    outLinkRepoOverrides.setWechatQrAttempt = vi
      .fn<OutLinkRepository['setWechatQrAttempt']>()
      .mockResolvedValue(false);
    await expect(
      generateWechatQrCode({ outLinkId: 'missing', teamId: 'team-1', tmbId: 'tmb-1' })
    ).rejects.toBe(OutLinkErrEnum.unExist);
    expect(mockGetQRCode).toHaveBeenCalledTimes(1);

    // 上游返回空 qrcode（保留合法图片地址）时报错且不写入 Redis 缓存
    outLinkRepoOverrides.setWechatQrAttempt = vi
      .fn<OutLinkRepository['setWechatQrAttempt']>()
      .mockResolvedValue(true);
    mockGetQRCode.mockResolvedValueOnce({
      qrcode: '',
      qrcode_img_content: 'https://ilink.example.com/qr.png'
    });
    await expect(
      generateWechatQrCode({ outLinkId: 'out-1', teamId: 'team-1', tmbId: 'tmb-1' })
    ).rejects.toThrow(/invalid QR image content/i);
    expect(mockCacheSet).toHaveBeenCalledTimes(1);
  });

  it('returns expired for stale requestedAttemptId, missing qrAttemptId, or missing Redis cache without calling iLink', async () => {
    await expect(
      getWechatQrStatus({
        outLink: { _id: 'out-1', shareId: 'share-1', teamId: 'team-1', app: {} },
        tmbId: 'tmb-1'
      })
    ).resolves.toBe('expired');

    await expect(
      getWechatQrStatus({
        outLink: {
          _id: 'out-1',
          shareId: 'share-1',
          teamId: 'team-1',
          app: { qrAttemptId: ATTEMPT_1 }
        },
        tmbId: 'tmb-1',
        requestedAttemptId: ATTEMPT_OLD
      })
    ).resolves.toBe('expired');

    mockCacheGet.mockResolvedValueOnce(undefined);
    await expect(
      getWechatQrStatus({
        outLink: {
          _id: 'out-1',
          shareId: 'share-1',
          teamId: 'team-1',
          app: { qrAttemptId: ATTEMPT_1 }
        },
        tmbId: 'tmb-1',
        requestedAttemptId: ATTEMPT_1
      })
    ).resolves.toBe('expired');

    expect(mockGetQRCodeStatus).not.toHaveBeenCalled();
    expect(mockStartWechatPolling).not.toHaveBeenCalled();
  });

  it('fences non-confirmed, error, missing-credential, and expired-binding responses from starting BullMQ polling', async () => {
    const outLink = {
      _id: 'out-1',
      shareId: 'share-1',
      teamId: 'team-1',
      app: { qrAttemptId: ATTEMPT_1 }
    };

    // 1. 仍在等待扫码：透传状态，不绑定也不启轮询
    mockGetQRCodeStatus.mockResolvedValueOnce({ status: 'wait' });
    await expect(
      getWechatQrStatus({ outLink, tmbId: 'tmb-1', requestedAttemptId: ATTEMPT_1 })
    ).resolves.toBe('wait');
    expect(outLinkRepoOverrides.confirmWechatBinding).not.toHaveBeenCalled();

    // 2. 上游接口错误码（基于合法确认响应仅注入 ret=-1）-> 抛 UserError 且不绑定不调度
    mockGetQRCodeStatus.mockResolvedValueOnce({
      ...VALID_CONFIRMED_STATUS,
      ret: -1,
      errmsg: 'upstream err'
    });
    await expect(
      getWechatQrStatus({ outLink, tmbId: 'tmb-1', requestedAttemptId: ATTEMPT_1 })
    ).rejects.toBeInstanceOf(UserError);
    expect(outLinkRepoOverrides.confirmWechatBinding).not.toHaveBeenCalled();
    expect(mockStartWechatPolling).not.toHaveBeenCalled();

    // 3. confirmed 但缺少 bot_token（保留合法 ilink_bot_id）-> 报错且不绑定不调度
    mockGetQRCodeStatus.mockResolvedValueOnce({
      ...VALID_CONFIRMED_STATUS,
      bot_token: ''
    });
    await expect(
      getWechatQrStatus({ outLink, tmbId: 'tmb-1', requestedAttemptId: ATTEMPT_1 })
    ).rejects.toThrow(/without binding credentials/i);
    expect(outLinkRepoOverrides.confirmWechatBinding).not.toHaveBeenCalled();
    expect(mockStartWechatPolling).not.toHaveBeenCalled();

    // 4. confirmWechatBinding 返回 expired（扫码期间已被新会话覆盖）-> 不得启动轮询
    outLinkRepoOverrides.confirmWechatBinding = vi
      .fn<OutLinkRepository['confirmWechatBinding']>()
      .mockResolvedValueOnce('expired');
    await expect(
      getWechatQrStatus({ outLink, tmbId: 'tmb-1', requestedAttemptId: ATTEMPT_1 })
    ).resolves.toBe('expired');
    expect(mockStartWechatPolling).not.toHaveBeenCalled();
  });

  it('confirms binding and starts polling, and takes the retry shortcut when bindingId already equals attemptId', async () => {
    // 正常首次确认：落库绑定后启动轮询
    const status = await getWechatQrStatus({
      outLink: {
        _id: 'out-1',
        shareId: 'share-1',
        teamId: 'team-1',
        app: { qrAttemptId: ATTEMPT_1 }
      },
      tmbId: 'tmb-1',
      requestedAttemptId: ATTEMPT_1
    });
    expect(status).toBe('confirmed');
    expect(outLinkRepoOverrides.confirmWechatBinding).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'out-1',
        teamId: 'team-1',
        data: expect.objectContaining({
          attemptId: ATTEMPT_1,
          token: 'bot-secret-token',
          accountId: 'bot-123',
          userId: 'user-456'
        })
      })
    );
    expect(mockStartWechatPolling).toHaveBeenCalledWith('share-1');

    // 客户端重试（bindingId === attemptId）：跳过 iLink 查状态与重复落库，仅补调度轮询
    vi.clearAllMocks();
    mockCacheGet.mockResolvedValueOnce({ qrcode: 'qr-token-1' });
    const retryStatus = await getWechatQrStatus({
      outLink: {
        _id: 'out-1',
        shareId: 'share-1',
        teamId: 'team-1',
        app: { qrAttemptId: ATTEMPT_1, bindingId: ATTEMPT_1 }
      },
      tmbId: 'tmb-1',
      requestedAttemptId: ATTEMPT_1
    });
    expect(retryStatus).toBe('confirmed');
    expect(mockGetQRCodeStatus).not.toHaveBeenCalled();
    expect(outLinkRepoOverrides.confirmWechatBinding).not.toHaveBeenCalled();
    expect(mockStartWechatPolling).toHaveBeenCalledWith('share-1');
  });

  it('forwards outLinkId, teamId, and optional tx on logoutWechatChannel', async () => {
    const { session: fakeTx, dispose } = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      await logoutWechatChannel({ outLinkId: 'out-1', teamId: 'team-1', tx: fakeTx });
      expect(outLinkRepoOverrides.logoutWechatChannel).toHaveBeenCalledWith({
        id: 'out-1',
        teamId: 'team-1',
        tx: fakeTx
      });
    } finally {
      dispose('aborted');
    }
  });
});
