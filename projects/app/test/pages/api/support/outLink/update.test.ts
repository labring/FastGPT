import type * as DalContainerModule from '@fastgpt/dal/db/container';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import type { OutLinkDTO, OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTeamCanHideShareBrand } from '@fastgpt/service/support/wallet/sub/service';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { handler } from '@/pages/api/support/outLink/update';

const mocks = vi.hoisted(() => ({
  authOutLinkCrud: vi.fn(),
  getTmbInfoByTmbId: vi.fn<() => Promise<{ teamId: string; permission: { isOwner: boolean } }>>(),
  updateById: vi.fn<OutLinkRepository['updateById']>(),
  updateMcpById: vi.fn<OutLinkRepository['updateMcpById']>(),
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

vi.mock('@fastgpt/service/support/permission/publish/authLink', () => ({
  authOutLinkCrud: mocks.authOutLinkCrud
}));
vi.mock('@fastgpt/service/support/user/team/controller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/user/team/controller')>()),
  getTmbInfoByTmbId: mocks.getTmbInfoByTmbId
}));

vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: vi.fn(),
  getI18nAppType: vi.fn(() => 'workflow')
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: unknown) => fn
}));

const id = '68ad85a7463006c963799a05';
const teamId = '507f1f77bcf86cd799439011';
const tmbId = '507f1f77bcf86cd799439012';
const appId = '507f1f77bcf86cd799439013';

const request = (body: Record<string, unknown>) =>
  handler(
    createNextHttpContext({
      method: 'PUT',
      url: '/api/support/outLink/update',
      body
    }).req
  );

const createOutLink = (
  type: PublishChannelEnum,
  overrides: Partial<OutLinkDTO> = {}
): OutLinkDTO => ({
  _id: id,
  shareId: 'share-id',
  teamId,
  tmbId,
  appId,
  type,
  name: 'link',
  usagePoints: 0,
  showRunningStatus: false,
  showSkillReferences: false,
  showCite: false,
  showFullText: false,
  canDownloadSource: false,
  showWholeResponse: true,
  ...overrides
});

const mockCrudResult = (type: PublishChannelEnum, outLinkOverrides: Partial<OutLinkDTO> = {}) => {
  mocks.authOutLinkCrud.mockResolvedValue({
    tmbId,
    teamId,
    outLink: createOutLink(type, outLinkOverrides),
    app: { _id: appId, name: 'app', type: AppTypeEnum.workflow, permission: { isOwner: false } }
  });
};

describe('update outlink anonymous access', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(mocks.outLinkRepoOverrides);
    mocks.outLinkRepoOverrides.updateById = mocks.updateById;
    mocks.outLinkRepoOverrides.updateMcpById = mocks.updateMcpById;
    mocks.updateById.mockResolvedValue({ shareId: 'share-id' });
    mocks.updateMcpById.mockResolvedValue({ shareId: 'share-id' });
  });

  it('preserves historical brand absence during ordinary edits', async () => {
    mockCrudResult(PublishChannelEnum.share);
    await request({ _id: id, name: 'edited name' });
    expect(mocks.updateById.mock.calls[0]?.[0].data).not.toHaveProperty('isShowBrand');
    expect(getTeamCanHideShareBrand).not.toHaveBeenCalled();
  });

  it('updates only the brand preference without resubmitting or overwriting the name', async () => {
    mockCrudResult(PublishChannelEnum.share);
    await request({ _id: id, isShowBrand: true });
    const call = mocks.updateById.mock.calls[0]?.[0];
    expect(call?.id).toBe(id);
    expect(call?.teamId).toBe(teamId);
    expect(call?.data).toHaveProperty('isShowBrand', true);
    expect(call?.data).not.toHaveProperty('name');
  });

  it('returns existing shareId without a no-op write when submitted brand preference is unchanged', async () => {
    mockCrudResult(PublishChannelEnum.share, { isShowBrand: true });
    const result = await request({ _id: id, isShowBrand: true });
    expect(result).toBe('share-id');
    expect(mocks.updateById).not.toHaveBeenCalled();
  });

  it('still validates an explicitly supplied name', async () => {
    mockCrudResult(PublishChannelEnum.share);
    await expect(request({ _id: id, name: '', isShowBrand: true })).rejects.toBeDefined();
    expect(mocks.updateById).not.toHaveBeenCalled();
  });

  it('requires owning-team entitlement to hide and isolates other channels', async () => {
    mockCrudResult(PublishChannelEnum.share, { isShowBrand: true });
    vi.mocked(getTeamCanHideShareBrand).mockResolvedValue(false);
    await expect(request({ _id: id, name: 'link', isShowBrand: false })).rejects.toBe(
      OutLinkErrEnum.cannotHideBrand
    );
    expect(mocks.updateById).not.toHaveBeenCalled();
    expect(getTeamCanHideShareBrand).toHaveBeenCalledWith(teamId);
    vi.mocked(getTeamCanHideShareBrand).mockResolvedValue(true);
    await request({ _id: id, name: 'link', isShowBrand: false });
    expect(mocks.updateById).toHaveBeenCalledWith({
      id,
      teamId,
      data: expect.objectContaining({ isShowBrand: false })
    });
    mocks.updateById.mockClear();
    mockCrudResult(PublishChannelEnum.feishu);
    await request({ _id: id, name: 'link', isShowBrand: true });
    expect(mocks.updateById.mock.calls[0]?.[0].data).not.toHaveProperty('isShowBrand');
  });

  it('edits WeChat channel preferences without writing the connection object', async () => {
    mockCrudResult(PublishChannelEnum.wechat);
    await request({
      _id: id,
      name: 'renamed channel',
      limit: { maxUsagePoints: 30 },
      app: { token: 'stale-token', status: 'offline' }
    });

    const update = mocks.updateById.mock.calls[0]?.[0].data;
    expect(update).toMatchObject({ name: 'renamed channel', limit: { maxUsagePoints: 30 } });
    expect(update).not.toHaveProperty('app');
  });

  it('preserves a share link anonymous-access setting when omitted', async () => {
    mockCrudResult(PublishChannelEnum.share);

    await request({ _id: id, name: 'link' });

    const update = mocks.updateById.mock.calls[0]?.[0].data;
    expect(update).not.toHaveProperty('allowAnonymous');
  });

  it('persists an explicitly supplied share value', async () => {
    mockCrudResult(PublishChannelEnum.share);

    await request({ _id: id, name: 'link', allowAnonymous: false });

    expect(mocks.updateById).toHaveBeenCalledWith({
      id,
      teamId,
      data: expect.objectContaining({ allowAnonymous: false })
    });
  });

  it('does not persist allowAnonymous for non-share channels', async () => {
    mockCrudResult(PublishChannelEnum.feishu);

    await request({ _id: id, name: 'link', allowAnonymous: false });

    const update = mocks.updateById.mock.calls[0]?.[0].data;
    expect(update).not.toHaveProperty('allowAnonymous');
  });

  it('passes explicit app: null to clear non-wechat config while keeping omitted app untouched and ignoring wechat app: null', async () => {
    mockCrudResult(PublishChannelEnum.share);
    await request({ _id: id, app: null });
    expect(mocks.updateById).toHaveBeenCalledWith({
      id,
      teamId,
      data: { app: null }
    });

    mocks.updateById.mockClear();
    mockCrudResult(PublishChannelEnum.feishu);
    await request({ _id: id, name: 'keep-app' });
    expect(mocks.updateById.mock.calls[0]?.[0].data).not.toHaveProperty('app');

    mocks.updateById.mockClear();
    mockCrudResult(PublishChannelEnum.wechat);
    const shareId = await request({ _id: id, app: null });
    expect(shareId).toBe('share-id');
    expect(mocks.updateById).not.toHaveBeenCalled();
  });

  it('validates MCP tool config and ignores unsupported options', async () => {
    mockCrudResult(PublishChannelEnum.mcp);
    await request({
      _id: id,
      name: 'Support MCP',
      showCite: true,
      limit: { QPM: 30, maxUsagePoints: 100, hookUrl: 'https://ignored.example.com' },
      app: { toolName: ' support_ask ', description: ' Updated desc ' }
    });

    expect(mocks.updateMcpById).toHaveBeenCalledWith({
      id,
      teamId,
      data: {
        name: 'Support MCP',
        limit: { QPM: 30, maxUsagePoints: 100 },
        app: { toolName: 'support_ask', description: 'Updated desc' }
      }
    });
    expect(mocks.updateById).not.toHaveBeenCalled();
  });

  it('only lets app owners or owners of the app team turn MCP identity proxy on', async () => {
    const body = { _id: id, app: { authProxy: true } };
    mockCrudResult(PublishChannelEnum.mcp);
    mocks.getTmbInfoByTmbId.mockResolvedValueOnce({ teamId, permission: { isOwner: false } });
    await expect(request(body)).rejects.toBe(AppErrEnum.unAuthApp);
    expect(mocks.updateMcpById).not.toHaveBeenCalled();

    mocks.getTmbInfoByTmbId.mockResolvedValueOnce({ teamId, permission: { isOwner: true } });
    await request(body);
    expect(mocks.updateMcpById).toHaveBeenNthCalledWith(1, {
      id,
      teamId,
      data: expect.objectContaining({ app: { authProxy: true } })
    });

    mocks.authOutLinkCrud.mockResolvedValueOnce({
      tmbId,
      teamId,
      outLink: createOutLink(PublishChannelEnum.mcp),
      app: { _id: appId, name: 'app', type: AppTypeEnum.workflow, permission: { isOwner: true } }
    });
    await request(body);
    expect(mocks.updateMcpById).toHaveBeenNthCalledWith(2, {
      id,
      teamId,
      data: expect.objectContaining({ app: { authProxy: true } })
    });
  });

  it('merges MCP channel patches and clears expiry on explicit null', async () => {
    mockCrudResult(PublishChannelEnum.mcp);
    delete mocks.outLinkRepoOverrides.updateMcpById;
    const repo = injectRepo(OutLinkRepoToken);
    await repo.create({
      data: {
        _id: id,
        shareId: 'share-id',
        teamId,
        tmbId,
        appId,
        name: 'Support',
        type: PublishChannelEnum.mcp,
        limit: { QPM: 15, maxUsagePoints: 75 },
        app: { toolName: 'support_ask', description: 'Ask support', authProxy: true }
      }
    });

    const expiredTime = new Date('2099-01-01T00:00:00Z');
    await Promise.all([
      request({ _id: id, limit: { expiredTime } }),
      request({ _id: id, limit: { QPM: 20 }, app: { description: 'Updated description' } })
    ]);
    const updated = await repo.findByIdInTeam({ id, teamId });
    expect(updated?.limit).toMatchObject({ QPM: 20, maxUsagePoints: 75, expiredTime });
    expect(updated?.app).toEqual({
      toolName: 'support_ask',
      description: 'Updated description',
      authProxy: true
    });

    await request({
      _id: id,
      limit: { expiredTime: null, maxUsagePoints: 0 },
      app: { authProxy: false }
    });
    const cleared = await repo.findByIdInTeam({ id, teamId });
    expect(cleared?.limit).toEqual({ QPM: 20, maxUsagePoints: 0 });
    expect(cleared?.app).toEqual({
      toolName: 'support_ask',
      description: 'Updated description',
      authProxy: false
    });
  });

  it('rejects invalid MCP tool config on update', async () => {
    mockCrudResult(PublishChannelEnum.mcp);
    await expect(request({ _id: id, app: { toolName: '', description: '' } })).rejects.toBe(
      CommonErrEnum.invalidParams
    );
    expect(mocks.updateMcpById).not.toHaveBeenCalled();
  });
});
