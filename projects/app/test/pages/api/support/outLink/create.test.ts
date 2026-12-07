import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handler } from '@/pages/api/support/outLink/create';
import { serviceEnv } from '@fastgpt/service/env';
import { MongoOutLink } from '@fastgpt/service/support/outLink/schema';
import { getTeamCanHideShareBrand } from '@fastgpt/service/support/wallet/sub/service';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';

vi.mock('@fastgpt/service/support/outLink/schema', () => ({ MongoOutLink: { create: vi.fn() } }));
vi.mock('@fastgpt/service/support/wallet/sub/service', () => ({
  getTeamCanHideShareBrand: vi.fn()
}));
vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authApp: vi.fn(async () => ({
    teamId: 'team',
    tmbId: 'member',
    app: { name: 'app', type: 'workflow' }
  }))
}));
vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: vi.fn(),
  getI18nAppType: vi.fn()
}));
vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
const initialEnabled = serviceEnv.SHOW_OUTLINK_BRAND;
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getTeamCanHideShareBrand).mockResolvedValue(false);
});
afterEach(() => {
  serviceEnv.SHOW_OUTLINK_BRAND = initialEnabled;
});

describe('create outlink branding', () => {
  it.each([undefined, false, true])(
    'resets client or copied brand value %s to true when team cannot hide brand',
    async (isShowBrand) => {
      serviceEnv.SHOW_OUTLINK_BRAND = true;
      await handler({
        body: {
          appId: '68ad85a7463006c963799a05',
          name: 'copied link',
          type: PublishChannelEnum.share,
          isShowBrand
        }
      } as any);
      expect(getTeamCanHideShareBrand).toHaveBeenCalledWith('team');
      expect(MongoOutLink.create).toHaveBeenCalledWith(
        expect.objectContaining({ isShowBrand: true })
      );
    }
  );
  it.each([undefined, false, true])(
    'defaults isShowBrand to false regardless of client value %s when team can hide brand',
    async (isShowBrand) => {
      serviceEnv.SHOW_OUTLINK_BRAND = true;
      vi.mocked(getTeamCanHideShareBrand).mockResolvedValueOnce(true);
      await handler({
        body: {
          appId: '68ad85a7463006c963799a05',
          name: 'entitled link',
          type: PublishChannelEnum.share,
          isShowBrand
        }
      } as any);
      expect(getTeamCanHideShareBrand).toHaveBeenCalledWith('team');
      expect(MongoOutLink.create).toHaveBeenCalledWith(
        expect.objectContaining({ isShowBrand: false })
      );
    }
  );
  it('falls back to isShowBrand true when entitlement lookup fails', async () => {
    serviceEnv.SHOW_OUTLINK_BRAND = true;
    vi.mocked(getTeamCanHideShareBrand).mockRejectedValueOnce(new Error('entitlement unavailable'));
    await handler({
      body: {
        appId: '68ad85a7463006c963799a05',
        name: 'fallback link',
        type: PublishChannelEnum.share,
        isShowBrand: false
      }
    } as any);
    expect(MongoOutLink.create).toHaveBeenCalledWith(
      expect.objectContaining({ isShowBrand: true })
    );
  });
  it.each([PublishChannelEnum.share, PublishChannelEnum.feishu])(
    'does not write a brand field when disabled: %s',
    async (type) => {
      serviceEnv.SHOW_OUTLINK_BRAND = false;
      await handler({
        body: { appId: '68ad85a7463006c963799a05', name: 'link', type, isShowBrand: true }
      } as any);
      expect(getTeamCanHideShareBrand).not.toHaveBeenCalled();
      expect(vi.mocked(MongoOutLink.create).mock.calls[0][0]).not.toHaveProperty('isShowBrand');
    }
  );
  it('creates WeChat channels without client-supplied connection state', async () => {
    await handler({
      body: {
        appId: '68ad85a7463006c963799a05',
        name: 'bot',
        type: PublishChannelEnum.wechat,
        app: { token: 'submitted-token', status: 'online' }
      }
    } as any);
    const stored = vi.mocked(MongoOutLink.create).mock.calls[0][0];
    expect(stored).toMatchObject({ name: 'bot', type: PublishChannelEnum.wechat });
    expect(stored).not.toHaveProperty('app');
  });

  it('never adds branding to other channels even when enabled', async () => {
    serviceEnv.SHOW_OUTLINK_BRAND = true;
    await handler({
      body: {
        appId: '68ad85a7463006c963799a05',
        name: 'bot',
        type: PublishChannelEnum.feishu,
        isShowBrand: false
      }
    } as any);
    expect(getTeamCanHideShareBrand).not.toHaveBeenCalled();
    expect(vi.mocked(MongoOutLink.create).mock.calls[0][0]).not.toHaveProperty('isShowBrand');
  });
});
