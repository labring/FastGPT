import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { APP_COLLECTION_NAME, insertAppDoc } from '@test/utils/appFixture';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { serviceSideProps } from '@/web/common/i18n/utils';
import {
  formatShareCustomVariables,
  getServerSideProps,
  mergeShareChatVariables
} from '@/pages/chat/share';

vi.mock('@/web/common/i18n/utils', () => ({
  serviceSideProps: vi.fn().mockResolvedValue({})
}));
vi.mock('@/components/core/chat/ChatContainer/ChatBox', () => ({ default: () => null }));
vi.mock('@/components/SideBar', () => ({ default: () => null }));
vi.mock('@/pageComponents/chat/ChatQuoteList', () => ({ default: () => null }));
vi.mock('@/pageComponents/chat/slider/ChatSliderSidebar', () => ({ default: () => null }));
vi.mock('@/pageComponents/chat/slider/ChatSliderMobileDrawer', () => ({ default: () => null }));
vi.mock('@/pageComponents/chat/ChatWindow/ChatWindowHeader', () => ({ default: () => null }));
vi.mock('@/pageComponents/chat/ToolMenu', () => ({ default: () => null }));
vi.mock('@/pageComponents/chat/SandboxEditor/hook', () => ({
  useSandboxEditor: vi.fn(),
  useSandboxStatus: vi.fn()
}));

const { ObjectId } = connectionMongo.Types;
const appId = new ObjectId();
const teamId = new ObjectId();
const tmbId = new ObjectId();
const metadata = {
  name: 'Confidential project',
  avatar: '/private-avatar.png',
  intro: 'Confidential client information'
};
const displayFlags = {
  canDownloadSource: true,
  showCite: true,
  showFullText: true,
  showRunningStatus: true,
  showSkillReferences: true
};
const fallbackProps = {
  appId: '',
  appName: 'AI',
  appAvatar: '',
  appIntro: 'AI',
  canDownloadSource: false,
  isShowCite: false,
  isShowFullText: false,
  showRunningStatus: false,
  showSkillReferences: false
};

describe('getServerSideProps', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await insertAppDoc({ _id: appId, teamId, tmbId, type: 'simple', ...metadata });
  });

  it.each(Object.values(PublishChannelEnum).filter((type) => type !== PublishChannelEnum.share))(
    'does not expose application metadata or display flags for the %s channel',
    async (type) => {
      const shareId = type === PublishChannelEnum.playground ? `playground-${appId}` : `${type}-id`;
      await injectRepo(OutLinkRepoToken).create({
        data: {
          appId: String(appId),
          teamId: String(teamId),
          tmbId: String(tmbId),
          shareId,
          type,
          name: 'Private channel',
          ...displayFlags
        }
      });

      const result = await getServerSideProps({ query: { shareId } });

      expect(result.props).toMatchObject({ ...fallbackProps, shareId });
      expect(JSON.stringify(result.props)).not.toContain(metadata.name);
      expect(JSON.stringify(result.props)).not.toContain(metadata.intro);
    }
  );

  it('preserves metadata and display flags for a public share link', async () => {
    const shareId = 'public-share';
    await injectRepo(OutLinkRepoToken).create({
      data: {
        appId: String(appId),
        teamId: String(teamId),
        tmbId: String(tmbId),
        shareId,
        type: PublishChannelEnum.share,
        name: 'Public share',
        ...displayFlags
      }
    });
    const context = { query: { shareId, authToken: 'token', customUid: 'custom-user' } };

    const result = await getServerSideProps(context);

    expect(result.props).toMatchObject({
      appId: String(appId),
      appName: metadata.name,
      appAvatar: metadata.avatar,
      appIntro: metadata.intro,
      canDownloadSource: true,
      isShowCite: true,
      isShowFullText: true,
      showRunningStatus: true,
      showSkillReferences: true,
      ...context.query
    });
    expect(serviceSideProps).toHaveBeenCalledWith({
      content: context,
      ns: ['file', 'app', 'chat', 'workflow', 'account_team'],
      options: expect.any(Object)
    });
  });

  it.each(['missing-share', ''])(
    'returns safe defaults for an unknown or empty shareId: %s',
    async (shareId) => {
      const result = await getServerSideProps({ query: { shareId } });
      expect(result.props).toMatchObject({
        ...fallbackProps,
        shareId,
        authToken: '',
        customUid: ''
      });
    }
  );

  it('returns safe defaults when the linked application no longer exists', async () => {
    await injectRepo(OutLinkRepoToken).create({
      data: {
        appId: String(new ObjectId()),
        teamId: String(teamId),
        tmbId: String(tmbId),
        shareId: 'deleted-app',
        type: PublishChannelEnum.share,
        name: 'Deleted app'
      }
    });

    const result = await getServerSideProps({ query: { shareId: 'deleted-app' } });

    expect(result.props).toMatchObject({ appName: 'AI', appAvatar: '', appIntro: 'AI' });
  });

  it('resolves linked application metadata by appId for cross-team share links matching baseline populate', async () => {
    await injectRepo(OutLinkRepoToken).create({
      data: {
        appId: String(appId),
        teamId: String(new ObjectId()),
        tmbId: String(tmbId),
        shareId: 'cross-team-share',
        type: PublishChannelEnum.share,
        name: 'Cross-team share',
        ...displayFlags
      }
    });

    const result = await getServerSideProps({ query: { shareId: 'cross-team-share' } });

    expect(result.props).toMatchObject({
      appId: String(appId),
      appName: metadata.name,
      appAvatar: metadata.avatar,
      appIntro: metadata.intro,
      canDownloadSource: true,
      isShowCite: true,
      isShowFullText: true,
      showRunningStatus: true,
      showSkillReferences: true
    });
  });

  it('preserves share page metadata via narrow projection even when unrelated strict app fields are corrupted', async () => {
    const corruptedAppId = new ObjectId();
    await connectionMongo.connection.collection(APP_COLLECTION_NAME).insertOne({
      _id: corruptedAppId,
      teamId: 'corrupted-team',
      tmbId: 'corrupted-tmb',
      type: 'legacy-unknown-type',
      name: 'Corrupted Metadata App',
      avatar: '/corrupted-avatar.png',
      intro: 'Corrupted Metadata Intro'
    });
    await injectRepo(OutLinkRepoToken).create({
      data: {
        appId: String(corruptedAppId),
        teamId: String(teamId),
        tmbId: String(tmbId),
        shareId: 'corrupted-app-share',
        type: PublishChannelEnum.share,
        name: 'Corrupted App Share',
        ...displayFlags
      }
    });

    const result = await getServerSideProps({ query: { shareId: 'corrupted-app-share' } });

    expect(result.props).toMatchObject({
      appId: String(corruptedAppId),
      appName: 'Corrupted Metadata App',
      appAvatar: '/corrupted-avatar.png',
      appIntro: 'Corrupted Metadata Intro'
    });
  });
});

describe('share custom variable merging', () => {
  it('filters empty query values so they do not overwrite app variable defaults', () => {
    expect(
      formatShareCustomVariables({
        empty_var: '',
        undef_var: undefined,
        empty_arr: ['', ''],
        valid_var: 'hello',
        zero_str: '0'
      })
    ).toEqual({
      valid_var: 'hello',
      zero_str: '0'
    });

    expect(
      mergeShareChatVariables({
        customVariables: { empty_var: '', implicit_var: 'from-url' },
        formVariables: { empty_var: 'KEEP_DEFAULT' }
      })
    ).toEqual({
      empty_var: 'KEEP_DEFAULT',
      implicit_var: 'from-url'
    });
  });

  it('prefers edited and typed form variables over URL query strings while keeping implicit query params', () => {
    expect(
      mergeShareChatVariables({
        customVariables: {
          region: 'cn',
          count: '42',
          hidden_ext: 'token-123',
          hidden_empty: ''
        },
        formVariables: {
          region: 'us',
          count: 42
        }
      })
    ).toEqual({
      region: 'us',
      count: 42,
      hidden_ext: 'token-123'
    });
  });
});
