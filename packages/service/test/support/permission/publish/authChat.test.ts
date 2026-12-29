import { createNextHttpContext } from '@test/utils/httpFixture';
import { setTestProLicense } from '../../../utils/instanceConfig';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamMemberRepository } from '@fastgpt/dal/db/repos/teamMember/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { authOutLinkValid } from '@fastgpt/service/support/permission/publish/authLink';
import { authOutLinkInit, authOutLinkLimit } from '@fastgpt/service/support/outLink/runtime/auth';
import {
  authOutLink,
  recheckExportShare,
  authOutLinkChatStart
} from '@fastgpt/service/support/permission/publish/authChat';
import { authAppByTmbId } from '@fastgpt/service/support/permission/app/auth';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import {
  OutLinkCreateBodySchema,
  ShareOutLinkEditSchema
} from '@fastgpt/global/openapi/support/outLink/api';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';

vi.mock('@fastgpt/service/support/permission/publish/authLink', () => ({
  authOutLinkValid: vi.fn()
}));

vi.mock('@fastgpt/service/support/outLink/runtime/auth', () => ({
  authOutLinkInit: vi.fn(),
  authOutLinkLimit: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authAppByTmbId: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  parseHeaderCert: vi.fn()
}));

const teamMemberRepoOverrides = vi.hoisted<Partial<TeamMemberRepository>>(() => ({}));

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'TeamMemberRepository',
    overrides: teamMemberRepoOverrides
  });
});

const outLinkConfig = {
  _id: 'out-link-id',
  appId: 'app-id',
  name: 'Public link',
  teamId: 'team-id',
  tmbId: 'member-id',
  showCite: true,
  showRunningStatus: true,
  showSkillReferences: false,
  showFullText: false,
  canDownloadSource: false,
  allowAnonymous: true,
  limit: {
    QPM: 10,
    maxUsagePoints: -1
  }
};

const originalInstanceConfig = global.systemInstanceConfig;

describe('authOutLink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authOutLinkValid).mockResolvedValue({
      outLinkConfig,
      appId: 'app-id'
    } as any);
    vi.mocked(authOutLinkInit).mockResolvedValue({ uid: 'verified-uid' });
    vi.mocked(parseHeaderCert).mockResolvedValue({
      userId: 'user-id',
      tmbId: 'current-team-member-id',
      isRoot: false
    } as any);
    teamMemberRepoOverrides.findActiveIdByTeamAndUser = vi.fn(async () => 'link-team-member-id');
    vi.mocked(authAppByTmbId).mockResolvedValue({} as any);
  });

  afterEach(() => {
    resetDalRepoOverrides(teamMemberRepoOverrides);
  });

  it('rechecks shared exports without replaying visitor credentials and rejects revoked links', async () => {
    const { req } = createNextHttpContext({ method: 'GET' });
    const share = { shareId: 'share-id', uid: 'verified-uid' };
    await expect(recheckExportShare(req, share)).resolves.toMatchObject({ uid: share.uid });
    vi.mocked(authOutLinkValid).mockRejectedValueOnce(OutLinkErrEnum.linkUnInvalid);
    await expect(recheckExportShare(req, share)).rejects.toBe(OutLinkErrEnum.linkUnInvalid);
    expect(authOutLinkValid).toHaveBeenCalledTimes(2);
    expect(authOutLinkInit).not.toHaveBeenCalled();
    expect(parseHeaderCert).not.toHaveBeenCalled();
  });

  it('rechecks login and link-team membership on protected downloads without replaying the hook', async () => {
    const { req } = createNextHttpContext({ method: 'GET' });
    const share = { shareId: 'share-id', uid: 'link-team-member-id' };
    const link = await authOutLinkValid(share);
    vi.mocked(authOutLinkValid).mockResolvedValue({
      ...link,
      outLinkConfig: { ...link.outLinkConfig, allowAnonymous: false }
    });
    await expect(recheckExportShare(req, share)).resolves.toMatchObject({ uid: share.uid });
    vi.mocked(parseHeaderCert).mockRejectedValueOnce(SessionErrEnum.accessExpired);
    await expect(recheckExportShare(req, share)).rejects.toBe(SessionErrEnum.accessExpired);
    vi.mocked(teamMemberRepoOverrides.findActiveIdByTeamAndUser!).mockResolvedValueOnce('other');
    await expect(recheckExportShare(req, share)).rejects.toBe(OutLinkErrEnum.unAuthUser);
    expect(authOutLinkInit).not.toHaveBeenCalled();
  });

  it('refuses an expired export share before invoking the visitor hook and when consuming a ticket', async () => {
    const { req } = createNextHttpContext({ method: 'POST' });
    const expired = await authOutLinkValid({ shareId: 'share-id' });
    vi.mocked(authOutLinkValid).mockResolvedValue({
      ...expired,
      outLinkConfig: {
        ...expired.outLinkConfig,
        limit: { ...expired.outLinkConfig.limit, expiredTime: new Date(0) }
      }
    });
    await expect(
      authOutLink({
        req,
        shareId: 'share-id',
        outLinkUid: 'raw-uid',
        checkExpiry: true
      })
    ).rejects.toBe(OutLinkErrEnum.linkUnInvalid);
    await expect(
      recheckExportShare(req, { shareId: 'share-id', uid: 'verified-uid' })
    ).rejects.toBe(OutLinkErrEnum.linkUnInvalid);
    expect(authOutLinkInit).not.toHaveBeenCalled();
  });

  it('keeps anonymous links accessible without a login', async () => {
    const result = await authOutLink({
      shareId: 'share-id',
      outLinkUid: 'raw-uid',
      req: {} as any
    });

    expect(authAppByTmbId).not.toHaveBeenCalled();
    expect(authOutLinkInit).toHaveBeenCalledWith({
      outLinkUid: 'raw-uid',
      tokenUrl: undefined
    });
    expect(result.uid).toBe('verified-uid');
  });

  it('rejects an empty external UID before loading or initializing the link', async () => {
    await expect(authOutLink({ shareId: 'share-id', outLinkUid: '', req: {} as any })).rejects.toBe(
      OutLinkErrEnum.linkUnInvalid
    );
    expect(authOutLinkValid).not.toHaveBeenCalled();
    expect(authOutLinkInit).not.toHaveBeenCalled();
  });

  it('requires app read permission for protected links', async () => {
    vi.mocked(authOutLinkValid).mockResolvedValue({
      outLinkConfig: { ...outLinkConfig, allowAnonymous: false },
      appId: 'app-id'
    } as any);

    const req = { headers: { token: 'login-token' } } as any;
    await authOutLink({
      shareId: 'share-id',
      outLinkUid: 'raw-uid',
      req
    });

    expect(parseHeaderCert).toHaveBeenCalledWith({ req, authToken: true });
    expect(teamMemberRepoOverrides.findActiveIdByTeamAndUser).toHaveBeenCalledWith({
      teamId: 'team-id',
      userId: 'user-id'
    });
    expect(authAppByTmbId).toHaveBeenCalledWith({
      tmbId: 'link-team-member-id',
      appId: 'app-id',
      per: ReadPermissionVal,
      isRoot: false
    });
  });

  it('checks app permission for root access without resolving another team membership', async () => {
    vi.mocked(authOutLinkValid).mockResolvedValueOnce({
      outLinkConfig: { ...outLinkConfig, allowAnonymous: false },
      appId: 'app-id'
    } as any);
    vi.mocked(parseHeaderCert).mockResolvedValueOnce({
      tmbId: 'root-member-id',
      isRoot: true
    } as any);

    const result = await authOutLink({
      shareId: 'share-id',
      outLinkUid: 'raw-uid',
      req: {} as any
    });

    expect(authAppByTmbId).toHaveBeenCalledExactlyOnceWith({
      tmbId: 'root-member-id',
      appId: 'app-id',
      per: ReadPermissionVal,
      isRoot: true
    });
    expect(teamMemberRepoOverrides.findActiveIdByTeamAndUser).not.toHaveBeenCalled();
    expect(result.uid).toBe('root-member-id');
  });

  it('binds a protected link to the member in the link team, not the submitted UID', async () => {
    vi.mocked(authOutLinkValid).mockResolvedValue({
      outLinkConfig: { ...outLinkConfig, allowAnonymous: false },
      appId: 'app-id'
    } as any);

    const result = await authOutLink({
      shareId: 'share-id',
      outLinkUid: 'victim-member-id',
      req: {} as any
    });

    expect(result.uid).toBe('link-team-member-id');
    expect(authOutLinkInit).toHaveBeenCalledWith({
      outLinkUid: 'victim-member-id',
      tokenUrl: undefined
    });
  });

  it('rejects protected links when the user is not a member of the link team', async () => {
    vi.mocked(authOutLinkValid).mockResolvedValue({
      outLinkConfig: { ...outLinkConfig, allowAnonymous: false },
      appId: 'app-id'
    } as any);
    vi.mocked(teamMemberRepoOverrides.findActiveIdByTeamAndUser!).mockResolvedValueOnce(null);

    await expect(
      authOutLink({
        shareId: 'share-id',
        outLinkUid: 'raw-uid',
        req: {} as any
      })
    ).rejects.toBe(AppErrEnum.unAuthApp);

    expect(authOutLinkInit).not.toHaveBeenCalled();
  });

  it('stops before outlink initialization when app permission is denied', async () => {
    vi.mocked(authOutLinkValid).mockResolvedValue({
      outLinkConfig: { ...outLinkConfig, allowAnonymous: false },
      appId: 'app-id'
    } as any);
    vi.mocked(authAppByTmbId).mockRejectedValueOnce(new Error('unauthorized'));

    await expect(
      authOutLink({
        shareId: 'share-id',
        outLinkUid: 'raw-uid',
        req: {} as any
      })
    ).rejects.toThrow('unauthorized');

    expect(authOutLinkInit).not.toHaveBeenCalled();
  });
});

describe('authOutLinkChatStart', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authOutLinkValid).mockResolvedValue({
      outLinkConfig,
      appId: 'app-id'
    } as any);
    vi.mocked(authOutLinkLimit).mockResolvedValue({ uid: 'verified-uid' });
    vi.mocked(parseHeaderCert).mockResolvedValue({
      userId: 'user-id',
      tmbId: 'current-team-member-id',
      isRoot: false
    } as any);
    teamMemberRepoOverrides.findActiveIdByTeamAndUser = vi.fn(async () => 'link-team-member-id');
    vi.mocked(authAppByTmbId).mockResolvedValue({} as any);
  });

  afterEach(() => {
    resetDalRepoOverrides(teamMemberRepoOverrides);
  });

  afterAll(() => {
    global.systemInstanceConfig = originalInstanceConfig;
  });

  it('商业版在 FastGPT 进程内执行外链校验', async () => {
    setTestProLicense(true);

    const result = await authOutLinkChatStart({
      shareId: 'share-id',
      outLinkUid: 'raw-uid',
      question: 'hello',
      req: {} as any
    });

    expect(authOutLinkLimit).toHaveBeenCalledWith({
      outLink: outLinkConfig,
      outLinkUid: 'raw-uid',
      question: 'hello'
    });
    expect(result.uid).toBe('verified-uid');
  });

  it('社区版保持历史行为，不执行商业版外链校验', async () => {
    setTestProLicense(false);

    const result = await authOutLinkChatStart({
      shareId: 'share-id',
      outLinkUid: 'raw-uid',
      question: 'hello',
      req: {} as any
    });

    expect(authOutLinkLimit).not.toHaveBeenCalled();
    expect(authAppByTmbId).not.toHaveBeenCalled();
    expect(result.uid).toBe('raw-uid');
  });

  it('免登录链接不做登录校验，运行身份保持发布者', async () => {
    const result = await authOutLinkChatStart({
      shareId: 'share-id',
      outLinkUid: 'raw-uid',
      question: 'hello',
      req: {} as any
    });

    expect(parseHeaderCert).not.toHaveBeenCalled();
    expect(result.tmbId).toBe('member-id');
    expect(result.teamId).toBe('team-id');
  });

  it('需登录链接用已登录访客作为运行身份', async () => {
    vi.mocked(authOutLinkValid).mockResolvedValue({
      outLinkConfig: { ...outLinkConfig, allowAnonymous: false },
      appId: 'app-id'
    } as any);

    const result = await authOutLinkChatStart({
      shareId: 'share-id',
      outLinkUid: 'raw-uid',
      question: 'hello',
      req: {} as any
    });

    expect(result.tmbId).toBe('link-team-member-id');
    expect(result.uid).toBe('link-team-member-id');
    expect(result.teamId).toBe('team-id');
  });

  it('需登录链接在访客不是链接团队成员时拒绝', async () => {
    vi.mocked(authOutLinkValid).mockResolvedValue({
      outLinkConfig: { ...outLinkConfig, allowAnonymous: false },
      appId: 'app-id'
    } as any);
    vi.mocked(teamMemberRepoOverrides.findActiveIdByTeamAndUser!).mockResolvedValueOnce(null);

    await expect(
      authOutLinkChatStart({
        shareId: 'share-id',
        outLinkUid: 'raw-uid',
        question: 'hello',
        req: {} as any
      })
    ).rejects.toBe(AppErrEnum.unAuthApp);
  });
});

describe('share outlink input schemas', () => {
  const input = {
    appId: '68ad85a7463006c963799a05',
    name: 'link'
  };

  it('defaults share links to anonymous access when allowAnonymous is omitted', () => {
    expect(ShareOutLinkEditSchema.parse({ name: 'link' }).allowAnonymous).toBe(true);

    expect(
      OutLinkCreateBodySchema.parse({ ...input, type: PublishChannelEnum.share })
    ).toMatchObject({
      allowAnonymous: true
    });
    expect(
      OutLinkCreateBodySchema.parse({
        ...input,
        type: PublishChannelEnum.share,
        allowAnonymous: false
      })
    ).toMatchObject({
      allowAnonymous: false
    });
  });

  it('does not expose allowAnonymous to non-share channels', () => {
    const result = OutLinkCreateBodySchema.parse({
      ...input,
      type: PublishChannelEnum.feishu,
      allowAnonymous: false
    });

    expect(result).not.toHaveProperty('allowAnonymous');
  });
});
