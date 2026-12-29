import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { OutLinkDTO, OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import type { TeamMemberRepository } from '@fastgpt/dal/db/repos/teamMember/repo.type';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handler } from '@/pages/api/support/outLink/create';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getTeamCanHideShareBrand } from '@fastgpt/service/support/wallet/sub/service';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';

const brandingEnv = vi.hoisted(() => ({ enabled: false }));
const mocks = vi.hoisted(() => ({
  authApp: vi.fn(),
  getTmbInfoByTmbId: vi.fn<() => Promise<{ teamId: string; permission: { isOwner: boolean } }>>(),
  count: vi.fn<OutLinkRepository['countByAppAndType']>(),
  createOutLink: vi.fn<OutLinkRepository['create']>(),
  outLinkRepoOverrides: {} as Partial<OutLinkRepository>,
  teamMemberRepoOverrides: {} as Partial<TeamMemberRepository>
}));

vi.mock('@fastgpt/service/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/env')>();
  return {
    ...actual,
    serviceEnv: {
      ...actual.serviceEnv,
      get SHOW_OUTLINK_BRAND() {
        return brandingEnv.enabled;
      }
    }
  };
});

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  const withOutLinkMock = createDalRepoContainerMock({
    actual,
    tokenName: 'OutLinkRepository',
    overrides: mocks.outLinkRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withOutLinkMock,
    tokenName: 'TeamMemberRepository',
    overrides: mocks.teamMemberRepoOverrides
  });
});

vi.mock('@fastgpt/service/support/wallet/sub/service', () => ({
  getTeamCanHideShareBrand: vi.fn()
}));
vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authApp: mocks.authApp
}));
vi.mock('@fastgpt/service/support/user/team/controller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/user/team/controller')>()),
  getTmbInfoByTmbId: mocks.getTmbInfoByTmbId
}));
vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: vi.fn(),
  getI18nAppType: vi.fn()
}));
vi.mock('@/service/middleware/entry', () => ({ NextAPI: (fn: unknown) => fn }));

const TEAM_ID = '507f1f77bcf86cd799439011';
const APP_ID = '68ad85a7463006c963799a05';
const TMB_ID = '507f1f77bcf86cd799439012';
const MCP_BODY = {
  appId: APP_ID,
  name: 'Support MCP',
  type: PublishChannelEnum.mcp,
  app: { toolName: 'support_ask', description: 'Answer support questions' }
};
const agentAuth = {
  teamId: TEAM_ID,
  tmbId: TMB_ID,
  app: { _id: APP_ID, name: 'Agent V2', type: AppTypeEnum.chatAgent, teamId: TEAM_ID },
  permission: { isOwner: false }
};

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
  brandingEnv.enabled = false;
  resetDalRepoOverrides(mocks.outLinkRepoOverrides);
  resetDalRepoOverrides(mocks.teamMemberRepoOverrides);
  mocks.outLinkRepoOverrides.countByAppAndType = mocks.count.mockResolvedValue(0);
  mocks.outLinkRepoOverrides.create = mocks.createOutLink;
  mocks.teamMemberRepoOverrides.findActiveIdByIdAndTeam = async ({ id, teamId }) =>
    teamId === TEAM_ID && id === TMB_ID ? id : null;
  mocks.authApp.mockResolvedValue({
    teamId: TEAM_ID,
    tmbId: '507f1f77bcf86cd799439012',
    app: {
      name: 'app',
      type: 'workflow',
      teamId: TEAM_ID,
      tmbId: '507f1f77bcf86cd799439012'
    }
  });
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

describe('create outlink branding', () => {
  it.each([undefined, false, true])(
    'resets client or copied brand value %s to true when team cannot hide brand',
    async (isShowBrand) => {
      brandingEnv.enabled = true;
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
      brandingEnv.enabled = true;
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
    brandingEnv.enabled = true;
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
      brandingEnv.enabled = false;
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
    brandingEnv.enabled = true;
    await invokeCreate({
      appId: APP_ID,
      name: 'bot',
      type: PublishChannelEnum.feishu,
      isShowBrand: false
    });
    expect(getTeamCanHideShareBrand).not.toHaveBeenCalled();
    expect(mocks.createOutLink.mock.calls[0]?.[0].data).not.toHaveProperty('isShowBrand');
  });

  it('forwards explicit app: null and preserves baseline session team/member ownership on cross-team root creation', async () => {
    const foreignTeamId = '507f1f77bcf86cd799439021';
    const foreignTmbId = '507f1f77bcf86cd799439022';
    brandingEnv.enabled = true;
    mocks.authApp.mockResolvedValueOnce({
      teamId: TEAM_ID,
      tmbId: '507f1f77bcf86cd799439012',
      app: {
        name: 'foreign app',
        type: 'workflow',
        teamId: foreignTeamId,
        tmbId: foreignTmbId
      }
    });

    await invokeCreate({
      appId: APP_ID,
      name: 'share null app',
      type: PublishChannelEnum.share,
      app: null
    });

    expect(getTeamCanHideShareBrand).toHaveBeenCalledWith(TEAM_ID);
    expect(mocks.createOutLink).toHaveBeenCalledWith({
      data: expect.objectContaining({
        teamId: TEAM_ID,
        tmbId: '507f1f77bcf86cd799439012',
        appId: APP_ID,
        app: null
      })
    });
  });

  it('allows the 100th MCP link and rejects the next one by default', async () => {
    mocks.authApp.mockResolvedValue(agentAuth);
    mocks.count.mockResolvedValueOnce(99).mockResolvedValueOnce(100);
    await invokeCreate(MCP_BODY);
    await expect(invokeCreate(MCP_BODY)).rejects.toBe('outlinkExceedLimit');
    expect(mocks.createOutLink).toHaveBeenCalledTimes(1);
  });

  it('creates an Agent V2 MCP channel and accepts only its supported options', async () => {
    mocks.authApp.mockResolvedValueOnce(agentAuth);
    await invokeCreate({
      ...MCP_BODY,
      showCite: true,
      limit: { QPM: 60, maxUsagePoints: 500, hookUrl: 'https://ignored.example.com' }
    });

    const stored = mocks.createOutLink.mock.calls[0]?.[0].data;
    expect(stored).toMatchObject({
      name: MCP_BODY.name,
      type: PublishChannelEnum.mcp,
      limit: { QPM: 60, maxUsagePoints: 500 },
      app: MCP_BODY.app
    });
    expect(stored).not.toHaveProperty('limit.hookUrl');
    expect(stored).not.toHaveProperty('showCite');
  });

  it('requires the app owner or its team owner to create an MCP channel with identity proxy', async () => {
    const body = { ...MCP_BODY, app: { ...MCP_BODY.app, authProxy: true } };
    mocks.authApp.mockResolvedValue(agentAuth);
    mocks.getTmbInfoByTmbId.mockResolvedValueOnce({
      teamId: TEAM_ID,
      permission: { isOwner: false }
    });
    await expect(invokeCreate(body)).rejects.toBe(AppErrEnum.unAuthApp);

    mocks.getTmbInfoByTmbId.mockResolvedValueOnce({
      teamId: '507f1f77bcf86cd799439021',
      permission: { isOwner: true }
    });
    await expect(invokeCreate(body)).rejects.toBe(AppErrEnum.unAuthApp);
    expect(mocks.createOutLink).not.toHaveBeenCalled();

    mocks.getTmbInfoByTmbId.mockResolvedValueOnce({
      teamId: TEAM_ID,
      permission: { isOwner: true }
    });
    await invokeCreate(body);
    expect(mocks.createOutLink).toHaveBeenNthCalledWith(1, {
      data: expect.objectContaining({ app: body.app })
    });

    mocks.authApp.mockResolvedValueOnce({ ...agentAuth, permission: { isOwner: true } });
    await invokeCreate(body);
    expect(mocks.createOutLink).toHaveBeenNthCalledWith(2, {
      data: expect.objectContaining({ app: body.app })
    });
  });

  it('rejects creating an MCP channel for an MCP tool set', async () => {
    mocks.authApp.mockResolvedValueOnce({
      ...agentAuth,
      app: { ...agentAuth.app, type: AppTypeEnum.mcpToolSet }
    });
    await expect(invokeCreate(MCP_BODY)).rejects.toBe(CommonErrEnum.invalidResource);
    expect(mocks.createOutLink).not.toHaveBeenCalled();
  });
});
