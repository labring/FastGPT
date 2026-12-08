import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutLinkDTO, OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { FeishuAppSchema } from '@fastgpt/global/support/outLink/type';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import {
  authOutLinkValid,
  loadOutlinkProviderConfig
} from '@fastgpt/service/support/permission/publish/authLink';
import { assertCancellation } from '@fastgpt/service/support/user/account/cancellation/guard';
import { getUserIdByTmbId } from '@fastgpt/service/support/user/team/utils';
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
});
