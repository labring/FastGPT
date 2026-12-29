import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { OutLinkDTO, OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTeamCanHideShareBrand } from '@fastgpt/service/support/wallet/sub/service';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import {
  WechatAppSchema,
  WechatConnectionStatusValues
} from '@fastgpt/global/support/outLink/type';
import { isActiveWechatConnection } from '@fastgpt/service/support/outLink/wechat/utils';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { handler } from '@/pages/api/support/outLink/list';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  authApp: vi.fn(),
  getTeamMemberMap: vi.fn(),
  listByAppAndType: vi.fn<OutLinkRepository['listByAppAndType']>(),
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

vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getTeamMemberMap: mocks.getTeamMemberMap
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: unknown) => fn
}));

const id = '68ad85a7463006c963799a05';
const tmbId = '68ad85a7463006c963799a06';
const creator = {
  name: 'Alice',
  avatar: '/imgs/avatar.svg',
  status: TeamMemberStatusEnum.active
};
const baseOutLink: OutLinkDTO = {
  _id: id,
  shareId: 'share-id',
  teamId: id,
  tmbId,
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
    mocks.outLinkRepoOverrides.listByAppAndType = mocks.listByAppAndType;
    mocks.outLinkRepoOverrides.updateById = mocks.updateById;
    mocks.getTeamMemberMap.mockResolvedValue(new Map());
    mocks.authApp.mockResolvedValue({
      teamId: id,
      app: { teamId: id }
    });
  });

  it('returns the saved hiding preference without checking or rewriting entitlement', async () => {
    vi.mocked(getTeamCanHideShareBrand).mockResolvedValue(false);
    mocks.listByAppAndType.mockResolvedValue([{ ...baseOutLink, isShowBrand: false }]);
    const result = await invokeList({ appId: id, type: PublishChannelEnum.share });
    expect(result[0].isShowBrand).toBe(false);
    expect(mocks.listByAppAndType).toHaveBeenCalledWith({
      appId: id,
      type: PublishChannelEnum.share
    });
    expect(getTeamCanHideShareBrand).not.toHaveBeenCalled();
    expect(mocks.updateById).not.toHaveBeenCalled();
  });

  it.each([
    { stored: 0, displayed: 100 },
    { stored: 1000, displayed: 1000 }
  ])('shows the effective QPM for $stored without rewriting it', async ({ stored, displayed }) => {
    mocks.listByAppAndType.mockResolvedValue([
      { ...baseOutLink, limit: { QPM: stored, maxUsagePoints: 0 } }
    ]);
    const [item] = await invokeList({ appId: id, type: PublishChannelEnum.share });
    expect(item.limit).toMatchObject({ QPM: displayed, maxUsagePoints: 0 });
    expect(mocks.updateById).not.toHaveBeenCalled();
  });

  it('normalizes legacy share links to anonymous access', async () => {
    mocks.listByAppAndType.mockResolvedValue([baseOutLink]);
    mocks.getTeamMemberMap.mockResolvedValueOnce(new Map([[tmbId, creator]]));

    const result = await invokeList({ appId: id, type: PublishChannelEnum.share });

    expect(result[0].allowAnonymous).toBe(true);
    expect(result[0]).not.toHaveProperty('isShowBrand');
    expect(result[0].sourceMember).toEqual(creator);
  });

  it('returns the channel when the creator name is missing', async () => {
    mocks.listByAppAndType.mockResolvedValue([baseOutLink]);
    mocks.getTeamMemberMap.mockResolvedValueOnce(new Map([[tmbId, { status: creator.status }]]));

    const [item] = await invokeList({ appId: id, type: PublishChannelEnum.share });

    expect(item._id).toBe(baseOutLink._id);
    expect(item.sourceMember).toBeUndefined();
  });

  it('keeps missing QPM and disables citations for legacy MCP links', async () => {
    const type = PublishChannelEnum.mcp;
    const app = { toolName: 'support', description: 'Support', authProxy: true };
    mocks.getTeamMemberMap.mockResolvedValueOnce(new Map([[tmbId, creator]]));
    mocks.listByAppAndType.mockResolvedValue([{ ...baseOutLink, type, showCite: true, app }]);

    const [item] = await invokeList({ appId: id, type });
    expect(item.sourceMember).toEqual(creator);
    expect(item).toMatchObject({ showCite: false, app, limit: { maxUsagePoints: -1 } });
    expect(item.limit?.QPM).toBeUndefined();
    expect(mocks.updateById).not.toHaveBeenCalled();
  });

  it('only exposes WeChat binding status to the editor', async () => {
    mocks.getTeamMemberMap.mockResolvedValueOnce(new Map([[tmbId, { ...creator, _id: tmbId }]]));
    mocks.listByAppAndType.mockResolvedValue([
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
    expect(result[0].sourceMember).toEqual(creator);
  });

  it.each([
    ['private_address', 'private_address'],
    ['session_expired', 'session_expired'],
    ['raw upstream failure', undefined],
    [{ detail: 'legacy failure' }, undefined]
  ])('only exposes a known WeChat error reason (%s)', async (lastError, errorReason) => {
    mocks.listByAppAndType.mockResolvedValue([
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
    mocks.listByAppAndType.mockResolvedValue([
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
    mocks.listByAppAndType.mockResolvedValue([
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

  it('queries channels by appId and type across teams and applies list display defaults', async () => {
    const foreignTeamId = '68ad85a7463006c963799a99';
    mocks.authApp.mockResolvedValueOnce({
      teamId: id,
      app: { teamId: foreignTeamId }
    });
    mocks.listByAppAndType.mockResolvedValueOnce([
      {
        _id: id,
        shareId: 'legacy-share',
        teamId: foreignTeamId,
        tmbId,
        appId: id,
        name: 'legacy',
        type: PublishChannelEnum.share,
        usagePoints: 0,
        limit: {}
      },
      {
        _id: '68ad85a7463006c963799a08',
        shareId: 'legacy-share-no-limit',
        teamId: foreignTeamId,
        tmbId: id,
        appId: id,
        name: 'legacy-without-limit',
        type: PublishChannelEnum.share,
        usagePoints: 0
      }
    ]);

    const result = await invokeList({ appId: id, type: PublishChannelEnum.share });

    expect(mocks.listByAppAndType).toHaveBeenCalledWith({
      appId: id,
      type: PublishChannelEnum.share
    });
    expect(mocks.getTeamMemberMap).toHaveBeenCalledWith({
      teamId: foreignTeamId,
      memberIds: [tmbId, id],
      fields: '_id name avatar status'
    });
    expect(result[0].sourceMember).toBeUndefined();
    expect(result[0].limit?.QPM).toBeUndefined();
    expect(result[1].limit?.QPM).toBeUndefined();
    expect(result[0]).toMatchObject({
      showRunningStatus: false,
      showCite: false,
      showWholeResponse: true,
      allowAnonymous: true,
      limit: { maxUsagePoints: -1 }
    });
    expect(result[1]).toMatchObject({
      shareId: 'legacy-share-no-limit',
      limit: { maxUsagePoints: -1 }
    });
  });

  it('keeps WeChat list wire status within v4.18.1-compatible values while treating unknown stored status as inactive', async () => {
    mocks.listByAppAndType.mockResolvedValue([
      {
        ...baseOutLink,
        type: PublishChannelEnum.wechat,
        app: undefined
      },
      {
        ...baseOutLink,
        _id: '68ad85a7463006c963799a06',
        type: PublishChannelEnum.wechat,
        app: {}
      },
      {
        ...baseOutLink,
        _id: '68ad85a7463006c963799a07',
        type: PublishChannelEnum.wechat,
        app: { status: 'reconnecting', token: 'stored-token' }
      },
      {
        ...baseOutLink,
        _id: '68ad85a7463006c963799a08',
        type: PublishChannelEnum.wechat,
        app: { status: UNKNOWN_ENUM_VALUE, token: 'stored-token' }
      }
    ]);

    const result = await invokeList({ appId: id, type: PublishChannelEnum.wechat });

    expect(result[0].app).toEqual({ status: 'offline', isBound: false });
    expect(result[1].app).toEqual({ status: 'offline', isBound: false });
    expect(result[2].app).toEqual({ status: 'offline', isBound: true });
    expect(result[3].app).toEqual({ status: 'offline', isBound: true });
    for (const item of result) {
      expect(WechatConnectionStatusValues).toContain(item.app.status);
    }
    expect(
      isActiveWechatConnection(
        WechatAppSchema.parse({ status: 'reconnecting', token: 'stored-token' })
      )
    ).toBe(false);
  });

  it('returns an empty list after auth when querying an unknown future channel type and rejects missing type', async () => {
    await expect(invokeList({ appId: id, type: 'future_channel' })).resolves.toEqual([]);
    expect(mocks.authApp).toHaveBeenCalledTimes(1);
    expect(mocks.listByAppAndType).not.toHaveBeenCalled();

    await expect(invokeList({ appId: id })).rejects.toBeDefined();
    await expect(invokeList({ appId: id, type: '' })).rejects.toBeDefined();
  });
});
