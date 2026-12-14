import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutLinkDTO, OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { FeishuAppSchema } from '@fastgpt/global/support/outLink/type';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { AuthUserTypeEnum, ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import { AppPermission } from '@fastgpt/global/support/permission/app/controller';
import { authAppByTmbId } from '@fastgpt/service/support/permission/app/auth';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import {
  authOutLinkCrud,
  authOutLinkValid,
  loadOutlinkProviderConfig
} from '@fastgpt/service/support/permission/publish/authLink';
import { assertWechatOutLink } from '@fastgpt/service/support/outLink/wechat/utils';
import { assertCancellation } from '@fastgpt/service/support/user/account/cancellation/guard';
import { getUserIdByTmbId } from '@fastgpt/service/support/user/team/utils';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { resetDalRepoOverrides } from '../../../utils/dalRepoMock';

const outLinkRepoOverrides = vi.hoisted(() => ({}) as Partial<OutLinkRepository>);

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

vi.mock('@fastgpt/service/support/user/account/cancellation/guard', () => ({
  assertCancellation: vi.fn()
}));

vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getUserIdByTmbId: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  parseHeaderCert: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authAppByTmbId: vi.fn()
}));

const config: OutLinkDTO = {
  _id: '507f1f77bcf86cd799439011',
  shareId: 'share-id',
  teamId: '507f1f77bcf86cd799439012',
  tmbId: '507f1f77bcf86cd799439013',
  appId: '507f1f77bcf86cd799439014',
  name: 'Feishu',
  usagePoints: 0,
  lastTime: new Date('2026-07-23T00:00:00.000Z'),
  type: PublishChannelEnum.feishu,
  showCite: true,
  showRunningStatus: true,
  showSkillReferences: false,
  showFullText: true,
  canDownloadSource: true,
  showWholeResponse: true,
  app: {
    appId: ' feishu-app-id ',
    appSecret: ' feishu-app-secret '
  }
};

describe('authOutLinkCrud', () => {
  const findByIdInTeam = vi.fn<OutLinkRepository['findByIdInTeam']>();
  const appPermission = new AppPermission({ isOwner: true });

  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(outLinkRepoOverrides);
    outLinkRepoOverrides.findByIdInTeam = findByIdInTeam;
    vi.mocked(parseHeaderCert).mockResolvedValue({
      userId: 'user-id',
      teamId: config.teamId,
      tmbId: config.tmbId,
      appId: '',
      authType: AuthUserTypeEnum.token,
      sourceName: undefined,
      legacyAppId: undefined,
      parsedAppId: undefined,
      apiKeyAuthProxy: undefined,
      apiKeyId: undefined,
      apiKeyType: undefined,
      boundAppId: undefined,
      apikey: '',
      isRoot: false,
      sessionId: undefined,
      session: undefined
    });
    vi.mocked(authAppByTmbId).mockResolvedValue({
      app: {
        _id: config.appId,
        name: 'App',
        type: 'simple',
        teamId: config.teamId,
        tmbId: config.tmbId,
        permission: appPermission
      } as Awaited<ReturnType<typeof authAppByTmbId>>['app']
    });
  });

  it('allows unknown historical channel types through CRUD auth (for cleanup/delete) while WeChat guard still rejects them', async () => {
    findByIdInTeam.mockResolvedValue({ ...config, type: UNKNOWN_ENUM_VALUE });

    const result = await authOutLinkCrud({
      req: createNextHttpContext().req,
      authToken: true,
      outLinkId: config._id
    });

    expect(result.outLink.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(authAppByTmbId).toHaveBeenCalledTimes(1);
    await expect(assertWechatOutLink(result.outLink)).rejects.toBe(OutLinkErrEnum.linkUnInvalid);
  });

  it('authorizes recognized channels and returns the narrowed PublishChannelEnum', async () => {
    findByIdInTeam.mockResolvedValue(config);

    const result = await authOutLinkCrud({
      req: createNextHttpContext().req,
      authToken: true,
      outLinkId: config._id
    });

    expect(result.outLink.type).toBe(PublishChannelEnum.feishu);
    expect(result.permission).toBe(appPermission);
    expect(authAppByTmbId).toHaveBeenCalledWith({
      tmbId: config.tmbId,
      appId: config.appId,
      per: ManagePermissionVal,
      isRoot: false,
      allowPendingLeave: false
    });
  });
});

describe('authOutLinkValid', () => {
  const findByShareIdAndType = vi.fn<OutLinkRepository['findByShareIdAndType']>();

  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(outLinkRepoOverrides);
    outLinkRepoOverrides.findByShareIdAndType = findByShareIdAndType;
    vi.mocked(getUserIdByTmbId).mockResolvedValue('user-id');
  });

  it('keeps legacy share links anonymously accessible', async () => {
    findByShareIdAndType.mockResolvedValue({ ...config, type: PublishChannelEnum.share });

    const result = await authOutLinkValid({ shareId: 'share-id' });

    expect(findByShareIdAndType).toHaveBeenCalledWith({
      shareId: 'share-id',
      type: PublishChannelEnum.share
    });
    expect(result.outLinkConfig.allowAnonymous).toBe(true);
    expect(assertCancellation).toHaveBeenCalled();
  });

  it('preserves an explicit login requirement', async () => {
    findByShareIdAndType.mockResolvedValue({
      ...config,
      type: PublishChannelEnum.share,
      allowAnonymous: false
    });

    await expect(authOutLinkValid({ shareId: 'share-id' })).resolves.toMatchObject({
      outLinkConfig: { allowAnonymous: false }
    });
  });

  it('rejects unknown or non-share channel types fail-closed', async () => {
    findByShareIdAndType.mockResolvedValue({ ...config, type: UNKNOWN_ENUM_VALUE });

    await expect(authOutLinkValid({ shareId: 'share-id' })).rejects.toBe(
      OutLinkErrEnum.linkUnInvalid
    );
    expect(assertCancellation).not.toHaveBeenCalled();
  });
});

describe('loadOutlinkProviderConfig', () => {
  const findByShareIdAndType = vi.fn<OutLinkRepository['findByShareIdAndType']>();

  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(outLinkRepoOverrides);
    outLinkRepoOverrides.findByShareIdAndType = findByShareIdAndType;
    findByShareIdAndType.mockResolvedValue(config);
  });

  it('loads by shareId and channel and parses the app config', async () => {
    await expect(
      loadOutlinkProviderConfig({
        shareId: 'share-id',
        channel: PublishChannelEnum.feishu,
        appSchema: FeishuAppSchema
      })
    ).resolves.toEqual({
      ...config,
      app: {
        appId: 'feishu-app-id',
        appSecret: 'feishu-app-secret'
      }
    });
    expect(findByShareIdAndType).toHaveBeenCalledWith({
      shareId: 'share-id',
      type: PublishChannelEnum.feishu
    });
  });

  it('rejects a config from a different or missing channel', async () => {
    findByShareIdAndType.mockResolvedValue(null);

    await expect(
      loadOutlinkProviderConfig({
        shareId: 'share-id',
        channel: PublishChannelEnum.feishu,
        appSchema: FeishuAppSchema
      })
    ).rejects.toBe(OutLinkErrEnum.linkUnInvalid);
  });

  it('rejects an invalid app config', async () => {
    findByShareIdAndType.mockResolvedValue({ ...config, app: { appId: '' } });

    await expect(
      loadOutlinkProviderConfig({
        shareId: 'share-id',
        channel: PublishChannelEnum.feishu,
        appSchema: FeishuAppSchema
      })
    ).rejects.toBe(OutLinkErrEnum.linkUnInvalid);
  });

  it('rejects unknown or mismatched channel types fail-closed', async () => {
    findByShareIdAndType.mockResolvedValue({ ...config, type: UNKNOWN_ENUM_VALUE });

    await expect(
      loadOutlinkProviderConfig({
        shareId: 'share-id',
        channel: PublishChannelEnum.feishu,
        appSchema: FeishuAppSchema
      })
    ).rejects.toBe(OutLinkErrEnum.linkUnInvalid);

    findByShareIdAndType.mockResolvedValue({ ...config, type: PublishChannelEnum.share });

    await expect(
      loadOutlinkProviderConfig({
        shareId: 'share-id',
        channel: PublishChannelEnum.feishu,
        appSchema: FeishuAppSchema
      })
    ).rejects.toBe(OutLinkErrEnum.linkUnInvalid);
  });
});
