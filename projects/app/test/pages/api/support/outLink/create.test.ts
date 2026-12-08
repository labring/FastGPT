import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { OutLinkDTO, OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handler } from '@/pages/api/support/outLink/create';
import { serviceEnv } from '@fastgpt/service/env';
import { getTeamCanHideShareBrand } from '@fastgpt/service/support/wallet/sub/service';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  createOutLink: vi.fn<OutLinkRepository['create']>(),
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

vi.mock('@fastgpt/service/support/wallet/sub/service', () => ({
  getTeamCanHideShareBrand: vi.fn()
}));
vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authApp: vi.fn(async () => ({
    teamId: '507f1f77bcf86cd799439011',
    tmbId: '507f1f77bcf86cd799439012',
    app: { name: 'app', type: 'workflow' }
  }))
}));
vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: vi.fn(),
  getI18nAppType: vi.fn()
}));
vi.mock('@/service/middleware/entry', () => ({ NextAPI: (fn: unknown) => fn }));

const TEAM_ID = '507f1f77bcf86cd799439011';
const APP_ID = '68ad85a7463006c963799a05';
const initialEnabled = serviceEnv.SHOW_OUTLINK_BRAND;

const invokeCreate = (body: Record<string, unknown>) =>
  handler(
    createNextHttpContext({
      method: 'POST',
      url: '/api/support/outLink/create',
      body
    }).req
  );

beforeEach(() => {
  vi.clearAllMocks();
  resetDalRepoOverrides(mocks.outLinkRepoOverrides);
  mocks.outLinkRepoOverrides.create = mocks.createOutLink;
  mocks.createOutLink.mockResolvedValue({
    _id: '507f1f77bcf86cd799439099',
    shareId: 'share-id',
    teamId: TEAM_ID,
    tmbId: '507f1f77bcf86cd799439012',
    appId: APP_ID,
    type: PublishChannelEnum.share,
    name: 'link',
    usagePoints: 0,
    showRunningStatus: false,
    showSkillReferences: false,
    showCite: false,
    showFullText: false,
    canDownloadSource: false,
    showWholeResponse: true
  } satisfies OutLinkDTO);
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
      await invokeCreate({
        appId: APP_ID,
        name: 'copied link',
        type: PublishChannelEnum.share,
        isShowBrand
      });
      expect(getTeamCanHideShareBrand).toHaveBeenCalledWith(TEAM_ID);
      expect(mocks.createOutLink).toHaveBeenCalledWith({
        data: expect.objectContaining({ isShowBrand: true })
      });
    }
  );
  it.each([undefined, false, true])(
    'defaults isShowBrand to false regardless of client value %s when team can hide brand',
    async (isShowBrand) => {
      serviceEnv.SHOW_OUTLINK_BRAND = true;
      vi.mocked(getTeamCanHideShareBrand).mockResolvedValueOnce(true);
      await invokeCreate({
        appId: APP_ID,
        name: 'entitled link',
        type: PublishChannelEnum.share,
        isShowBrand
      });
      expect(getTeamCanHideShareBrand).toHaveBeenCalledWith(TEAM_ID);
      expect(mocks.createOutLink).toHaveBeenCalledWith({
        data: expect.objectContaining({ isShowBrand: false })
      });
    }
  );
  it('falls back to isShowBrand true when entitlement lookup fails', async () => {
    serviceEnv.SHOW_OUTLINK_BRAND = true;
    vi.mocked(getTeamCanHideShareBrand).mockRejectedValueOnce(new Error('entitlement unavailable'));
    await invokeCreate({
      appId: APP_ID,
      name: 'fallback link',
      type: PublishChannelEnum.share,
      isShowBrand: false
    });
    expect(mocks.createOutLink).toHaveBeenCalledWith({
      data: expect.objectContaining({ isShowBrand: true })
    });
  });
  it.each([PublishChannelEnum.share, PublishChannelEnum.feishu])(
    'does not write a brand field when disabled: %s',
    async (type) => {
      serviceEnv.SHOW_OUTLINK_BRAND = false;
      await invokeCreate({ appId: APP_ID, name: 'link', type, isShowBrand: true });
      expect(getTeamCanHideShareBrand).not.toHaveBeenCalled();
      expect(mocks.createOutLink.mock.calls[0]?.[0].data).not.toHaveProperty('isShowBrand');
    }
  );
  it('creates WeChat channels without client-supplied connection state', async () => {
    await invokeCreate({
      appId: APP_ID,
      name: 'bot',
      type: PublishChannelEnum.wechat,
      app: { token: 'submitted-token', status: 'online' }
    });
    const stored = mocks.createOutLink.mock.calls[0]?.[0].data;
    expect(stored).toMatchObject({ name: 'bot', type: PublishChannelEnum.wechat });
    expect(stored).not.toHaveProperty('app');
  });

  it('never adds branding to other channels even when enabled', async () => {
    serviceEnv.SHOW_OUTLINK_BRAND = true;
    await invokeCreate({
      appId: APP_ID,
      name: 'bot',
      type: PublishChannelEnum.feishu,
      isShowBrand: false
    });
    expect(getTeamCanHideShareBrand).not.toHaveBeenCalled();
    expect(mocks.createOutLink.mock.calls[0]?.[0].data).not.toHaveProperty('isShowBrand');
  });
});
