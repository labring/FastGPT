import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { OutLinkDTO, OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTeamCanHideShareBrand } from '@fastgpt/service/support/wallet/sub/service';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { handler } from '@/pages/api/support/outLink/list';

const mocks = vi.hoisted(() => ({
  authApp: vi.fn(),
  listByTeamAppAndType: vi.fn<OutLinkRepository['listByTeamAppAndType']>(),
  updateById: vi.fn<OutLinkRepository['updateById']>(),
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

vi.mock('@fastgpt/service/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/env')>();
  return { ...actual, serviceEnv: { ...actual.serviceEnv, SHOW_OUTLINK_BRAND: true } };
});

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authApp: mocks.authApp
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: unknown) => fn
}));

const id = '68ad85a7463006c963799a05';
const baseOutLink: OutLinkDTO = {
  _id: id,
  shareId: 'share-id',
  teamId: id,
  tmbId: id,
  appId: id,
  name: 'link',
  type: PublishChannelEnum.share,
  usagePoints: 0,
  showRunningStatus: false,
  showSkillReferences: false,
  showCite: false,
  showFullText: false,
  canDownloadSource: false,
  showWholeResponse: true
};

const invokeList = (query: Record<string, string>) =>
  handler(
    createNextHttpContext({
      method: 'GET',
      url: '/api/support/outLink/list',
      query
    }).req
  );

describe('list outlink anonymous access', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(mocks.outLinkRepoOverrides);
    mocks.outLinkRepoOverrides.listByTeamAppAndType = mocks.listByTeamAppAndType;
    mocks.outLinkRepoOverrides.updateById = mocks.updateById;
    mocks.authApp.mockResolvedValue({
      teamId: id,
      app: { teamId: id }
    });
  });

  it('returns the saved hiding preference without checking or rewriting entitlement', async () => {
    vi.mocked(getTeamCanHideShareBrand).mockResolvedValue(false);
    mocks.listByTeamAppAndType.mockResolvedValue([{ ...baseOutLink, isShowBrand: false }]);
    const result = await invokeList({ appId: id, type: PublishChannelEnum.share });
    expect(result[0].isShowBrand).toBe(false);
    expect(mocks.listByTeamAppAndType).toHaveBeenCalledWith({
      teamId: id,
      appId: id,
      type: PublishChannelEnum.share
    });
    expect(getTeamCanHideShareBrand).not.toHaveBeenCalled();
    expect(mocks.updateById).not.toHaveBeenCalled();
  });

  it('normalizes legacy share links to anonymous access', async () => {
    mocks.listByTeamAppAndType.mockResolvedValue([baseOutLink]);

    const result = await invokeList({ appId: id, type: PublishChannelEnum.share });

    expect(result[0].allowAnonymous).toBe(true);
    expect(result[0]).not.toHaveProperty('isShowBrand');
  });

  it('only exposes WeChat binding status to the editor', async () => {
    mocks.listByTeamAppAndType.mockResolvedValue([
      {
        ...baseOutLink,
        type: PublishChannelEnum.wechat,
        app: {
          status: 'online',
          token: 'stored-token',
          baseUrl: 'https://ilinkai.weixin.qq.com',
          syncBuf: 'stored-cursor'
        }
      }
    ]);

    const result = await invokeList({ appId: id, type: PublishChannelEnum.wechat });
    expect(result[0].app).toEqual({ isBound: true, status: 'online' });
  });

  it.each([
    ['private_address', 'private_address'],
    ['raw upstream failure', undefined],
    [{ detail: 'legacy failure' }, undefined]
  ])('only exposes a known WeChat error reason (%s)', async (lastError, errorReason) => {
    mocks.listByTeamAppAndType.mockResolvedValue([
      {
        ...baseOutLink,
        type: PublishChannelEnum.wechat,
        app: { status: 'error', token: 'stored-token', lastError }
      }
    ]);

    const [item] = await invokeList({ appId: id, type: PublishChannelEnum.wechat });
    expect(item.app).toMatchObject({ status: 'error', isBound: true });
    expect(item.app.errorReason).toBe(errorReason);
    expect(item.app).not.toHaveProperty('lastError');
  });

  it('preserves the error status and reason when a stored token is malformed', async () => {
    mocks.listByTeamAppAndType.mockResolvedValue([
      {
        ...baseOutLink,
        type: PublishChannelEnum.wechat,
        app: { status: 'error', token: null, lastError: 'private_address' }
      }
    ]);

    const [item] = await invokeList({ appId: id, type: PublishChannelEnum.wechat });
    expect(item.app).toEqual({
      status: 'error',
      isBound: false,
      errorReason: 'private_address'
    });
  });

  it('removes allowAnonymous from non-share channel responses', async () => {
    mocks.listByTeamAppAndType.mockResolvedValue([
      {
        ...baseOutLink,
        type: PublishChannelEnum.feishu,
        allowAnonymous: false,
        isShowBrand: true
      }
    ]);

    const result = await invokeList({ appId: id, type: PublishChannelEnum.feishu });

    expect(result[0]).not.toHaveProperty('allowAnonymous');
    expect(result[0]).not.toHaveProperty('isShowBrand');
  });

  it('queries channels under app owning team when root manages another team app and applies list display defaults', async () => {
    const foreignTeamId = '68ad85a7463006c963799a99';
    mocks.authApp.mockResolvedValueOnce({
      teamId: id,
      app: { teamId: foreignTeamId }
    });
    mocks.listByTeamAppAndType.mockResolvedValueOnce([
      {
        _id: id,
        shareId: 'legacy-share',
        teamId: foreignTeamId,
        tmbId: id,
        appId: id,
        name: 'legacy',
        type: PublishChannelEnum.share,
        usagePoints: 0,
        limit: {}
      }
    ]);

    const result = await invokeList({ appId: id, type: PublishChannelEnum.share });

    expect(mocks.listByTeamAppAndType).toHaveBeenCalledWith({
      teamId: foreignTeamId,
      appId: id,
      type: PublishChannelEnum.share
    });
    expect(result[0]).toMatchObject({
      showRunningStatus: false,
      showCite: false,
      showWholeResponse: true,
      allowAnonymous: true,
      limit: {
        QPM: 1000,
        maxUsagePoints: -1
      }
    });
  });
});
