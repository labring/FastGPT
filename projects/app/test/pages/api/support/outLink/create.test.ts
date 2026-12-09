import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { OutLinkDTO, OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handler } from '@/pages/api/support/outLink/create';
import { getTeamCanHideShareBrand } from '@fastgpt/service/support/wallet/sub/service';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';

const brandingEnv = vi.hoisted(() => ({ enabled: false }));
const mocks = vi.hoisted(() => ({
  authApp: vi.fn(),
  createOutLink: vi.fn<OutLinkRepository['create']>(),
  outLinkRepoOverrides: {} as Partial<OutLinkRepository>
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
  authApp: mocks.authApp
}));
vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: vi.fn(),
  getI18nAppType: vi.fn()
}));
vi.mock('@/service/middleware/entry', () => ({ NextAPI: (fn: unknown) => fn }));

const TEAM_ID = '507f1f77bcf86cd799439011';
const APP_ID = '68ad85a7463006c963799a05';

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
  mocks.outLinkRepoOverrides.create = mocks.createOutLink;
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

  it('creates single-app MCP channel with tool config and strips hookUrl', async () => {
    await invokeCreate({
      appId: APP_ID,
      name: 'Support MCP',
      type: PublishChannelEnum.mcp,
      showCite: true,
      limit: {
        QPM: 60,
        maxUsagePoints: 500,
        hookUrl: 'https://ignored.example.com'
      },
      app: {
        toolName: 'support_ask',
        description: 'Answer support questions'
      }
    });
    const stored = mocks.createOutLink.mock.calls[0]?.[0].data;
    expect(stored).toMatchObject({
      name: 'Support MCP',
      type: PublishChannelEnum.mcp,
      showCite: true,
      limit: { QPM: 60, maxUsagePoints: 500 },
      app: {
        toolName: 'support_ask',
        description: 'Answer support questions'
      }
    });
    expect(stored).not.toHaveProperty('limit.hookUrl');
  });

  it('rejects creating MCP channel for unsupported chatAgent app', async () => {
    mocks.authApp.mockResolvedValueOnce({
      teamId: TEAM_ID,
      tmbId: '507f1f77bcf86cd799439012',
      app: { _id: APP_ID, name: 'agent', type: AppTypeEnum.chatAgent, teamId: TEAM_ID }
    });

    await expect(
      invokeCreate({
        appId: APP_ID,
        name: 'Agent MCP',
        type: PublishChannelEnum.mcp,
        app: {
          toolName: 'agent_tool',
          description: 'Agent desc'
        }
      })
    ).rejects.toBe(CommonErrEnum.invalidResource);
    expect(mocks.createOutLink).not.toHaveBeenCalled();
  });
});
