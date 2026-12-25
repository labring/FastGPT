import * as commonAuth from '@fastgpt/service/support/permission/auth/common';
import * as chatIdentity from '@fastgpt/service/core/chat/identity';
import { MarkChatReadBodySchema } from '@fastgpt/global/openapi/core/chat/history/api';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { authChatTargetCrud, assertChatAccess } from '@fastgpt/service/core/chat/auth';
import { mergeChatMetadata } from '@fastgpt/service/core/chat/saveChat';
import {
  AuthUserTypeEnum,
  ReadPermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { authApp, authAppByTmbId } from '@fastgpt/service/support/permission/app/auth';
import { authSkill } from '@fastgpt/service/support/permission/skill/auth';
import { authOutLink } from '@fastgpt/service/support/permission/publish/authChat';
import { AppPermission } from '@fastgpt/global/support/permission/app/controller';
import { AppReadChatLogPerVal } from '@fastgpt/global/support/permission/app/constant';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import type { ShareOutLinkSchemaType } from '@fastgpt/global/support/outLink/type';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { MCP_PUBLISH_AUTH_PROXY_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import { resolveAppSandboxUserId } from '@fastgpt/service/core/ai/sandbox/utils/id';
import { createNextHttpContext } from '@test/utils/httpFixture';

const chatRepoMocks = vi.hoisted(() => ({
  findInitDetailBySourceChatId: vi.fn()
}));
const openApiRepoMocks = vi.hoisted(() => ({
  findByIdInTeam: vi.fn()
}));
const outLinkRepoMocks = vi.hoisted(() => ({
  findByIdInTeam: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: (token: { name?: string }) => {
      if (token?.name === 'ChatRepository') {
        return chatRepoMocks;
      }
      if (token?.name === 'OpenApiRepository') {
        return openApiRepoMocks;
      }
      if (token?.name === 'OutLinkRepository') {
        return outLinkRepoMocks;
      }
      return actual.injectRepo(token as Parameters<typeof actual.injectRepo>[0]);
    }
  };
});

vi.mock('@fastgpt/service/support/permission/app/auth');
vi.mock('@fastgpt/service/support/permission/skill/auth');
vi.mock('@fastgpt/service/support/permission/publish/authChat');

const buildOutLinkConfig = (
  overrides: Partial<ShareOutLinkSchemaType> = {},
  omitKeys: (keyof ShareOutLinkSchemaType)[] = []
): ShareOutLinkSchemaType => {
  const config: ShareOutLinkSchemaType = {
    _id: 'outLink1',
    shareId: 'share1',
    teamId: 'team1',
    tmbId: 'tmb1',
    appId: 'app1',
    name: 'out-link',
    usagePoints: 0,
    lastTime: new Date(),
    type: PublishChannelEnum.share,
    showCite: true,
    showRunningStatus: true,
    showSkillReferences: false,
    showFullText: false,
    canDownloadSource: false,
    showWholeResponse: false,
    allowAnonymous: true,
    app: undefined,
    ...overrides
  };

  omitKeys.forEach((key) => {
    delete (config as Partial<ShareOutLinkSchemaType>)[key];
  });

  return config;
};

describe('authChatTargetCrud App and share access', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('validation', () => {
    it.each(['', undefined, null])(
      'delegates an omitted appId to authentication: %s',
      async (sourceId) => {
        vi.mocked(authApp).mockRejectedValueOnce(ChatErrEnum.unAuthChat);
        await expect(
          authChatTargetCrud({
            sourceId: sourceId as string,
            req: {} as any,
            authToken: true,
            sourceType: ChatSourceTypeEnum.app
          })
        ).rejects.toBe(ChatErrEnum.unAuthChat);
        expect(authApp).toHaveBeenCalled();
      }
    );
  });

  describe('outLink authentication', () => {
    it('should auth outLink without chatId', async () => {
      vi.mocked(authOutLink).mockResolvedValue({
        outLinkConfig: buildOutLinkConfig({
          canDownloadSource: true
        }),
        uid: 'user1',
        appId: 'app1',
        hasVerifiedMember: false
      });

      const result = await authChatTargetCrud({
        req: {} as any,
        authToken: true,
        sourceType: ChatSourceTypeEnum.app,
        outLinkAuthData: { shareId: 'share1', outLinkUid: 'user1' }
      });

      expect(result).toMatchObject({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app1',
        teamId: 'team1',
        tmbId: 'tmb1',
        uid: 'user1',
        showCite: true,
        showRunningStatus: true,
        showFullText: false,
        canDownloadSource: true,
        authType: AuthUserTypeEnum.outLink
      });
    });

    it('should auth outLink with default showRunningStatus and canDownloadSource', async () => {
      vi.mocked(authOutLink).mockResolvedValue({
        outLinkConfig: buildOutLinkConfig(
          {
            showCite: false
          },
          ['showRunningStatus', 'canDownloadSource']
        ),
        uid: 'user1',
        appId: 'app1',
        hasVerifiedMember: false
      });

      const result = await authChatTargetCrud({
        sourceId: 'app1',
        req: {} as any,
        authToken: true,
        sourceType: ChatSourceTypeEnum.app,
        outLinkAuthData: { shareId: 'share1', outLinkUid: 'user1' }
      });

      expect(result).toMatchObject({
        teamId: 'team1',
        tmbId: 'tmb1',
        uid: 'user1',
        showCite: false,
        showRunningStatus: true, // default
        canDownloadSource: false, // default
        authType: AuthUserTypeEnum.outLink
      });
    });

    it('should auth outLink with chatId', async () => {
      const mockChat = {
        appId: 'app1',
        outLinkUid: 'user1'
      };

      vi.mocked(authOutLink).mockResolvedValue({
        outLinkConfig: buildOutLinkConfig({
          canDownloadSource: true
        }),
        uid: 'user1',
        appId: 'app1',
        hasVerifiedMember: false
      });

      chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue(mockChat);

      const result = await authChatTargetCrud({
        sourceId: 'app1',
        chatId: 'chat1',
        req: {} as any,
        authToken: true,
        sourceType: ChatSourceTypeEnum.app,
        outLinkAuthData: { shareId: 'share1', outLinkUid: 'user1' }
      });

      expect(result).toMatchObject({
        teamId: 'team1',
        tmbId: 'tmb1',
        uid: 'user1',
        chat: mockChat,
        showCite: true,
        showRunningStatus: true,
        showFullText: false,
        canDownloadSource: true,
        authType: AuthUserTypeEnum.outLink
      });
    });

    it('should handle missing chat for outLink auth', async () => {
      vi.mocked(authOutLink).mockResolvedValue({
        outLinkConfig: buildOutLinkConfig({
          showRunningStatus: false,
          canDownloadSource: true
        }),
        uid: 'user1',
        appId: 'app1',
        hasVerifiedMember: false
      });

      chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue(null);

      const result = await authChatTargetCrud({
        sourceId: 'app1',
        chatId: 'chat1',
        req: {} as any,
        authToken: true,
        sourceType: ChatSourceTypeEnum.app,
        outLinkAuthData: { shareId: 'share1', outLinkUid: 'user1' }
      });

      expect(result).toMatchObject({
        sourceId: 'app1',
        teamId: 'team1',
        tmbId: 'tmb1',
        uid: 'user1',
        showCite: true,
        showRunningStatus: false,
        showSkillReferences: false,
        showFullText: false,
        canDownloadSource: true,
        authType: AuthUserTypeEnum.outLink,
        isRoot: false
      });
    });

    it('should reject if chat outLinkUid does not match for outLink auth', async () => {
      const mockChat = {
        appId: 'app1',
        outLinkUid: 'different-user'
      };

      vi.mocked(authOutLink).mockResolvedValue({
        outLinkConfig: buildOutLinkConfig({
          showFullText: true,
          canDownloadSource: true
        }),
        uid: 'user1',
        appId: 'app1',
        hasVerifiedMember: false
      });

      chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue(mockChat);

      await expect(
        authChatTargetCrud({
          sourceId: 'app1',
          chatId: 'chat1',
          req: {} as any,
          authToken: true,
          sourceType: ChatSourceTypeEnum.app,
          outLinkAuthData: { shareId: 'share1', outLinkUid: 'user1' }
        })
      ).rejects.toBe(ChatErrEnum.unAuthChat);
    });

    it('should reject if outLink appId does not match', async () => {
      vi.mocked(authOutLink).mockResolvedValue({
        outLinkConfig: buildOutLinkConfig(),
        uid: 'user1',
        appId: 'different-app',
        hasVerifiedMember: false
      });

      await expect(
        authChatTargetCrud({
          sourceId: 'app1',
          req: {} as any,
          authToken: true,
          sourceType: ChatSourceTypeEnum.app,
          outLinkAuthData: { shareId: 'share1', outLinkUid: 'user1' }
        })
      ).rejects.toBe(ChatErrEnum.unAuthChat);
    });

    it.each([{ shareId: 'share1' }, { outLinkUid: 'user1' }])(
      'uses App authentication for incomplete share credentials: %j',
      async (outLinkAuthData) => {
        vi.mocked(authApp).mockRejectedValueOnce(new Error('Auth failed'));

        await expect(
          authChatTargetCrud({
            sourceId: 'app1',
            req: {} as any,
            authToken: true,
            sourceType: ChatSourceTypeEnum.app,
            outLinkAuthData: outLinkAuthData as any
          })
        ).rejects.toThrow('Auth failed');
        expect(authOutLink).not.toHaveBeenCalled();
      }
    );
  });

  describe('cookie authentication', () => {
    beforeEach(() => {
      vi.mocked(authApp).mockResolvedValue({
        teamId: 'team1',
        tmbId: 'tmb1',
        permission: new AppPermission({
          isOwner: true
        }),
        authType: AuthUserTypeEnum.token
      } as any);
    });

    it('should auth with cookie without chatId', async () => {
      const result = await authChatTargetCrud({
        sourceId: 'app1',
        req: {} as any,
        authToken: true,
        sourceType: ChatSourceTypeEnum.app
      });

      expect(result).toMatchObject({
        teamId: 'team1',
        tmbId: 'tmb1',
        uid: 'tmb1',
        showCite: true,
        showRunningStatus: true,
        showSkillReferences: true,
        showFullText: true,
        canDownloadSource: true,
        authType: AuthUserTypeEnum.token
      });
    });

    it('keeps ordinary App API Key support without requiring callers to opt in again', async () => {
      vi.mocked(authApp).mockResolvedValue({
        teamId: 'team1',
        tmbId: 'tmb1',
        permission: new AppPermission({
          isOwner: true
        }),
        authType: AuthUserTypeEnum.apikey
      } as any);

      await authChatTargetCrud({
        sourceId: 'app1',
        req: {} as any,
        authToken: true,
        sourceType: ChatSourceTypeEnum.app
      });

      expect(vi.mocked(authApp)).toHaveBeenCalledWith(
        expect.objectContaining({
          authToken: true,
          authApiKey: true,
          appId: 'app1'
        })
      );
    });

    it('should auth with cookie and valid chatId for same team', async () => {
      const mockChat = {
        appId: 'app1',
        teamId: 'team1',
        tmbId: 'tmb1'
      };

      chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue(mockChat);

      const result = await authChatTargetCrud({
        sourceId: 'app1',
        chatId: 'chat1',
        req: {} as any,
        authToken: true,
        sourceType: ChatSourceTypeEnum.app
      });

      expect(result).toMatchObject({
        teamId: 'team1',
        tmbId: 'tmb1',
        uid: 'tmb1',
        chat: mockChat,
        showCite: true,
        showRunningStatus: true,
        showSkillReferences: true,
        showFullText: true,
        canDownloadSource: true,
        authType: AuthUserTypeEnum.token
      });
    });

    it('should auth with readChatLogPer permission for different user chat', async () => {
      const mockChat = {
        appId: 'app1',
        teamId: 'team1',
        tmbId: 'different-tmb'
      };

      vi.mocked(authApp).mockResolvedValue({
        teamId: 'team1',
        tmbId: 'tmb1',
        permission: new AppPermission({
          isOwner: false,
          role: 8 // ReadChatLogRole value 0b1000
        }),
        authType: AuthUserTypeEnum.token
      } as any);

      chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue(mockChat);

      const result = await authChatTargetCrud({
        sourceId: 'app1',
        chatId: 'chat1',
        req: {} as any,
        authToken: true,
        sourceType: ChatSourceTypeEnum.app
      });

      expect(result).toMatchObject({
        teamId: 'team1',
        tmbId: 'tmb1',
        uid: 'different-tmb',
        chat: mockChat,
        showCite: true,
        showRunningStatus: true,
        showSkillReferences: true,
        showFullText: true,
        canDownloadSource: true,
        authType: AuthUserTypeEnum.token
      });
    });

    it('should handle missing chat for cookie auth', async () => {
      chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue(null);

      const result = await authChatTargetCrud({
        sourceId: 'app1',
        chatId: 'chat1',
        req: {} as any,
        authToken: true,
        sourceType: ChatSourceTypeEnum.app
      });

      expect(result).toMatchObject({
        teamId: 'team1',
        tmbId: 'tmb1',
        uid: 'tmb1',
        showCite: true,
        showRunningStatus: true,
        showSkillReferences: true,
        showFullText: true,
        canDownloadSource: true,
        authType: AuthUserTypeEnum.token
      });
    });

    it('should reject if chat belongs to different team', async () => {
      const mockChat = {
        appId: 'app1',
        teamId: 'different-team',
        tmbId: 'tmb1'
      };

      chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue(mockChat);

      await expect(
        authChatTargetCrud({
          sourceId: 'app1',
          chatId: 'chat1',
          req: {} as any,
          authToken: true,
          sourceType: ChatSourceTypeEnum.app
        })
      ).rejects.toBe(ChatErrEnum.unAuthChat);
    });

    it('should reject if user has no permission for different user chat', async () => {
      const mockChat = {
        appId: 'app1',
        teamId: 'team1',
        tmbId: 'different-tmb'
      };

      vi.mocked(authApp).mockResolvedValue({
        teamId: 'team1',
        tmbId: 'tmb1',
        permission: new AppPermission({
          isOwner: false,
          role: 0 // no role/permissions
        }),
        authType: AuthUserTypeEnum.token
      } as any);

      chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue(mockChat);

      await expect(
        authChatTargetCrud({
          sourceId: 'app1',
          chatId: 'chat1',
          req: {} as any,
          authToken: true,
          sourceType: ChatSourceTypeEnum.app
        })
      ).rejects.toBe(ChatErrEnum.unAuthChat);
    });
  });
});

describe('authChatTargetCrud', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('selects the external identity even when token and API Key headers are present', async () => {
    const req = { headers: { token: 'login-token', authorization: 'Bearer test-key' } } as any;
    const target = MarkChatReadBodySchema.parse({
      outLinkAuthData: { shareId: 'share1', outLinkUid: 'user1' },
      chatId: 'chat1'
    });
    vi.mocked(authOutLink).mockResolvedValue({
      outLinkConfig: buildOutLinkConfig(),
      uid: 'user1',
      appId: 'app1',
      hasVerifiedMember: false
    });
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue(null);

    const result = await authChatTargetCrud({ req, authToken: true, authApiKey: true, ...target });

    expect(result.authType).toBe(AuthUserTypeEnum.outLink);
    expect(result.uid).toBe('user1');
    expect(authOutLink).toHaveBeenCalledWith({ req, shareId: 'share1', outLinkUid: 'user1' });
    expect(authApp).not.toHaveBeenCalled();
    expect(authSkill).not.toHaveBeenCalled();
  });

  it('does not fall back to token or API Key when external authentication fails', async () => {
    const target = MarkChatReadBodySchema.parse({
      outLinkAuthData: { shareId: 'share1', outLinkUid: 'user1' },
      chatId: 'chat1'
    });
    vi.mocked(authOutLink).mockRejectedValueOnce(ChatErrEnum.unAuthChat);

    await expect(
      authChatTargetCrud({
        req: { headers: { token: 'login-token', authorization: 'Bearer test-key' } } as any,
        authToken: true,
        authApiKey: true,
        ...target
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(authApp).not.toHaveBeenCalled();
    expect(authSkill).not.toHaveBeenCalled();
  });

  it('should pass requested app permission to app auth', async () => {
    vi.mocked(authApp).mockResolvedValue({
      teamId: 'team1',
      tmbId: 'tmb1',
      permission: new AppPermission({
        isOwner: true
      }),
      authType: AuthUserTypeEnum.token
    } as any);

    await authChatTargetCrud({
      req: {} as any,
      authToken: true,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app1',
      per: WritePermissionVal
    });

    expect(authApp).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: 'app1',
        per: WritePermissionVal
      })
    );
  });

  it('should auth skill edit target and query chat by source-aware condition', async () => {
    const mockChat = {
      appId: '507f1f77bcf86cd799439021',
      sourceType: ChatSourceTypeEnum.skillEdit,
      teamId: 'team1'
    };

    vi.mocked(authSkill).mockResolvedValue({
      teamId: 'team1',
      tmbId: 'tmb1',
      authType: AuthUserTypeEnum.token
    } as any);
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue(mockChat);

    const result = await authChatTargetCrud({
      req: {} as any,
      authToken: true,
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: '507f1f77bcf86cd799439021',
      chatId: 'chat1'
    });

    expect(authSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        skillId: '507f1f77bcf86cd799439021'
      })
    );
    expect(chatRepoMocks.findInitDetailBySourceChatId).toHaveBeenCalledWith({
      sourceId: '507f1f77bcf86cd799439021',
      sourceType: ChatSourceTypeEnum.skillEdit,
      chatId: 'chat1'
    });
    expect(result).toMatchObject({
      teamId: 'team1',
      tmbId: 'tmb1',
      uid: 'tmb1',
      chat: mockChat,
      showCite: true,
      showRunningStatus: true,
      showSkillReferences: true,
      showFullText: true,
      canDownloadSource: true
    });
  });

  it('should reject skill edit chat when chat team mismatches authorized skill team', async () => {
    vi.mocked(authSkill).mockResolvedValue({
      teamId: 'team1',
      tmbId: 'tmb1',
      authType: AuthUserTypeEnum.token
    } as any);
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue({
      appId: '507f1f77bcf86cd799439021',
      sourceType: ChatSourceTypeEnum.skillEdit,
      teamId: 'other-team'
    });

    await expect(
      authChatTargetCrud({
        req: {} as any,
        authToken: true,
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: '507f1f77bcf86cd799439021',
        chatId: 'chat1'
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
  });

  it('should authorize workflow builder with app write permission and member-owned chat', async () => {
    const mockChat = {
      appId: '507f1f77bcf86cd799439021',
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      teamId: 'team1',
      tmbId: 'tmb1'
    };
    vi.mocked(authApp).mockResolvedValue({
      userId: 'user1',
      teamId: 'team1',
      tmbId: 'tmb1',
      permission: new AppPermission({ isOwner: true }),
      authType: AuthUserTypeEnum.token
    } as any);
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue(mockChat);

    const result = await authChatTargetCrud({
      req: {} as any,
      authToken: true,
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId: '507f1f77bcf86cd799439021',
      chatId: 'chat1'
    });

    expect(authApp).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: '507f1f77bcf86cd799439021',
        per: WritePermissionVal
      })
    );
    expect(chatRepoMocks.findInitDetailBySourceChatId).toHaveBeenCalledWith({
      sourceId: '507f1f77bcf86cd799439021',
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      chatId: 'chat1'
    });
    expect(result).toMatchObject({
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId: '507f1f77bcf86cd799439021',
      teamId: 'team1',
      tmbId: 'tmb1',
      uid: 'tmb1',
      chat: mockChat
    });
  });

  it('should reject workflow builder chat owned by another member', async () => {
    vi.mocked(authApp).mockResolvedValue({
      userId: 'user1',
      teamId: 'team1',
      tmbId: 'tmb1',
      permission: new AppPermission({ isOwner: true }),
      authType: AuthUserTypeEnum.token
    } as any);
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue({
      appId: '507f1f77bcf86cd799439021',
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      teamId: 'team1',
      tmbId: 'other-member'
    });

    await expect(
      authChatTargetCrud({
        req: {} as any,
        authToken: true,
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        sourceId: '507f1f77bcf86cd799439021',
        chatId: 'chat1'
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
  });
});

const params = { req: {} as any, authToken: true as const, sourceId: 'app-1' };

describe('authChatTargetCrud resource context', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authApp).mockResolvedValue({
      teamId: 'team-1',
      tmbId: 'member-1',
      userId: 'user-1',
      app: { _id: 'app-1', name: 'App' },
      appId: 'app-1',
      permission: new AppPermission({ role: 0 })
    } as any);
    vi.mocked(authSkill).mockResolvedValue({
      teamId: 'team-1',
      tmbId: 'member-1',
      skill: { name: 'Skill' }
    } as any);
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue(null);
  });

  it('checks the resource once and permits a new chat without querying a chat record', async () => {
    const result = await authChatTargetCrud({
      ...params,
      sourceType: ChatSourceTypeEnum.workflowBuilder
    });
    expect(result).toMatchObject({
      scope: { teamId: 'team-1', tmbId: 'member-1' },
      chat: undefined,
      app: { name: 'App' }
    });
    expect(authApp).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ per: WritePermissionVal })
    );
    expect(chatRepoMocks.findInitDetailBySourceChatId).not.toHaveBeenCalled();
  });

  it('does not treat a foreign Builder chat as a new conversation even with log permission', async () => {
    vi.mocked(authApp).mockResolvedValueOnce({
      teamId: 'team-1',
      tmbId: 'member-1',
      permission: new AppPermission({ isOwner: true })
    } as any);
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValueOnce({
      teamId: 'team-1',
      tmbId: 'member-2'
    });
    await expect(
      authChatTargetCrud({
        ...params,
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        chatId: 'chat-1',
        per: ReadPermissionVal
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
  });

  it('limits ordinary members to their own App chats while permitting a missing chat ID', async () => {
    const target = { ...params, sourceType: ChatSourceTypeEnum.app, chatId: 'chat-1' };
    const newChat = await authChatTargetCrud(target);
    expect(newChat).toMatchObject({
      chat: undefined,
      scope: { teamId: 'team-1', tmbId: 'member-1' }
    });
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValueOnce({
      teamId: 'team-1',
      tmbId: 'member-1'
    });
    await expect(authChatTargetCrud(target)).resolves.toMatchObject({ uid: 'member-1' });
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValueOnce({
      teamId: 'team-1',
      tmbId: 'member-2'
    });
    await expect(authChatTargetCrud(target)).rejects.toBe(ChatErrEnum.unAuthChat);
  });

  it.each([ChatSourceTypeEnum.app, ChatSourceTypeEnum.chatAgentHelper])(
    'keeps log-reader access and file owner identity for %s',
    async (sourceType) => {
      vi.mocked(authApp).mockResolvedValueOnce({
        teamId: 'team-1',
        tmbId: 'member-1',
        userId: 'user-1',
        permission: new AppPermission({ isOwner: true })
      } as any);
      chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValueOnce({
        teamId: 'team-1',
        tmbId: 'member-2',
        outLinkUid: 'external-user'
      });
      const result = await authChatTargetCrud({ ...params, sourceType, chatId: 'chat-1' });
      expect(result.scope).toEqual({ teamId: 'team-1' });
      expect(result.uid).toBe(sourceType === ChatSourceTypeEnum.app ? 'external-user' : 'member-2');
    }
  );

  it('authorizes the proxy member before resource ACL and uses that member’s actual chat permissions', async () => {
    const cert = vi.spyOn(commonAuth, 'parseHeaderCert').mockResolvedValue({
      teamId: 'team-1',
      tmbId: 'creator',
      userId: 'creator-user',
      authType: AuthUserTypeEnum.apikey,
      apiKeyType: 'personal',
      apiKeyAuthProxy: true
    } as any);
    const proxy = vi
      .spyOn(chatIdentity, 'resolveChatProxyMember')
      .mockResolvedValue({ tmbId: 'member-2', userId: 'user-2', isProxy: true });
    vi.mocked(authAppByTmbId).mockResolvedValue({
      app: { _id: 'app-1', permission: new AppPermission({ isOwner: true }) }
    } as any);
    const target = {
      ...params,
      sourceType: ChatSourceTypeEnum.app,
      chatId: 'proxy-chat',
      authProxy: { tmbId: 'member-2' }
    };
    try {
      chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue({
        teamId: 'team-1',
        tmbId: 'member-2'
      });
      await expect(authChatTargetCrud(target)).resolves.toMatchObject({
        tmbId: 'member-2',
        userId: 'user-2',
        isProxy: true,
        scope: { teamId: 'team-1' }
      });
      expect(authApp).not.toHaveBeenCalled();
      expect(authAppByTmbId).toHaveBeenCalledWith(
        expect.objectContaining({ tmbId: 'member-2', appId: 'app-1' })
      );
      vi.mocked(authAppByTmbId).mockResolvedValue({
        app: { _id: 'app-1', permission: new AppPermission({ role: 4 }) }
      } as any);
      chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue({
        teamId: 'team-1',
        tmbId: 'creator'
      });
      await expect(authChatTargetCrud(target)).rejects.toBe(ChatErrEnum.unAuthChat);
    } finally {
      cert.mockRestore();
      proxy.mockRestore();
    }
  });

  it('narrows API access by the exact external UID and never falls back to member ID', async () => {
    vi.mocked(authApp).mockResolvedValue({
      teamId: 'team-1',
      tmbId: 'member-1',
      authType: AuthUserTypeEnum.apikey,
      app: { _id: 'app-1' },
      appId: 'app-1',
      permission: new AppPermission({ isOwner: true })
    } as any);
    const target = {
      ...params,
      sourceType: ChatSourceTypeEnum.app,
      chatId: 'chat-1',
      customUid: 'external'
    };
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue({
      teamId: 'team-1',
      tmbId: 'member-2',
      outLinkUid: 'external'
    });
    await expect(authChatTargetCrud(target)).resolves.toMatchObject({
      uid: 'external',
      scope: { teamId: 'team-1', outLinkUid: 'external' }
    });
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue({
      teamId: 'team-1',
      tmbId: 'external'
    });
    await expect(authChatTargetCrud(target)).rejects.toBe(ChatErrEnum.unAuthChat);
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue(null);
    await expect(authChatTargetCrud(target)).rejects.toBe(ChatErrEnum.unAuthChat);
    await expect(authChatTargetCrud({ ...target, allowMissingChat: true })).resolves.toMatchObject({
      uid: 'external'
    });
  });

  it('rejects external user scopes on login and auxiliary generation', async () => {
    vi.mocked(authApp).mockResolvedValue({
      teamId: 'team-1',
      tmbId: 'member-1',
      authType: AuthUserTypeEnum.token
    } as any);
    await expect(
      authChatTargetCrud({ ...params, sourceType: ChatSourceTypeEnum.app, customUid: 'u1' })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
    await expect(
      authChatTargetCrud({
        ...params,
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        customUid: 'u1'
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
  });

  it('keeps Skill chats team-scoped and uses the authenticated member for its identity', async () => {
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValueOnce({
      teamId: 'team-1',
      tmbId: 'member-2'
    });
    const result = await authChatTargetCrud({
      ...params,
      sourceType: ChatSourceTypeEnum.skillEdit,
      chatId: 'chat-1'
    });
    expect(result).toMatchObject({
      uid: 'member-1',
      scope: { teamId: 'team-1' },
      skill: { name: 'Skill' }
    });
    expect(authApp).not.toHaveBeenCalled();
  });

  it('permits legacy chats missing tmbId and outLinkUid for team-scoped access while preserving undefined uid', async () => {
    vi.mocked(authApp).mockResolvedValueOnce({
      teamId: 'team-1',
      tmbId: 'member-1',
      permission: new AppPermission({ role: AppReadChatLogPerVal })
    } as any);
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValueOnce({
      teamId: 'team-1'
    });
    const result = await authChatTargetCrud({
      ...params,
      sourceType: ChatSourceTypeEnum.app,
      chatId: 'legacy-chat'
    });
    expect(result.uid).toBeUndefined();
    expect(result.scope).toEqual({ teamId: 'team-1' });
  });

  it('rejects helper access without an authenticated user and empty resource targets', async () => {
    vi.mocked(authApp).mockResolvedValueOnce({ teamId: 'team-1', tmbId: 'member-1' } as any);
    await expect(
      authChatTargetCrud({ ...params, sourceType: ChatSourceTypeEnum.chatAgentHelper })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
    await expect(
      authChatTargetCrud({ ...params, sourceType: ChatSourceTypeEnum.app, sourceId: '' })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(authApp).toHaveBeenCalledTimes(2);
  });
});

describe('assertChatAccess', () => {
  it.each([
    { chat: { teamId: 'team-2', tmbId: 'member-1' }, scope: { teamId: 'team-1' } },
    {
      chat: { teamId: 'team-1', tmbId: 'member-2' },
      scope: { teamId: 'team-1', tmbId: 'member-1' }
    },
    {
      chat: { teamId: 'team-1' },
      scope: { teamId: 'team-1', tmbId: 'member-1' }
    }
  ])('rejects records outside the authorized scope: $chat', (params) => {
    expect(() => assertChatAccess(params)).toThrow(ChatErrEnum.unAuthChat);
  });
});

describe('authChatTargetCrud allowMissingChat and sandboxUserId isolation', () => {
  type ParseHeaderCertResult = Awaited<ReturnType<typeof commonAuth.parseHeaderCert>>;

  const memberTmbId = '68ad85a7463006c963799a01';
  const appId = '68ad85a7463006c963799a10';
  const outLinkId = '68ad85a7463006c963799a20';
  const apiKeyId = '68ad85a7463006c963799a30';

  const mockAuthAppResult = (overrides: {
    teamId: string;
    tmbId: string;
    appId: string;
    permission: AppPermission;
    authType: AuthUserTypeEnum;
    apiKeyType?: ApiKeyTypeEnum;
    apiKeyId?: string;
  }) => {
    vi.mocked(authApp).mockImplementationOnce(async () =>
      Object.assign(Object.create(null), {
        ...overrides,
        app: { _id: overrides.appId }
      })
    );
  };

  beforeEach(() => {
    vi.clearAllMocks();
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValue(null);
    openApiRepoMocks.findByIdInTeam.mockResolvedValue(null);
    outLinkRepoMocks.findByIdInTeam.mockResolvedValue(null);
  });

  it.each([
    {
      branch: 'outLink',
      setup: () => {
        vi.mocked(authOutLink).mockResolvedValueOnce({
          outLinkConfig: buildOutLinkConfig(),
          uid: 'visitor-1',
          appId: 'app-1',
          hasVerifiedMember: false
        });
      },
      extraParams: { outLinkAuthData: { shareId: 'share1', outLinkUid: 'visitor-1' } }
    },
    {
      branch: 'token',
      setup: () =>
        mockAuthAppResult({
          teamId: 'team-1',
          tmbId: 'member-1',
          appId: 'app-1',
          permission: new AppPermission({ role: ReadPermissionVal }),
          authType: AuthUserTypeEnum.token
        }),
      extraParams: { sourceId: 'app-1' }
    },
    {
      branch: 'personalApiKey',
      setup: () =>
        mockAuthAppResult({
          teamId: 'team-1',
          tmbId: 'member-1',
          appId: 'app-1',
          permission: new AppPermission({ role: ReadPermissionVal }),
          authType: AuthUserTypeEnum.apikey,
          apiKeyType: ApiKeyTypeEnum.personal,
          apiKeyId: 'key-1'
        }),
      extraParams: { sourceId: 'app-1' }
    },
    {
      branch: 'appApiKey',
      setup: () =>
        mockAuthAppResult({
          teamId: 'team-1',
          tmbId: 'creator-1',
          appId: 'app-1',
          permission: new AppPermission({ role: ReadPermissionVal }),
          authType: AuthUserTypeEnum.apikey,
          apiKeyType: ApiKeyTypeEnum.app,
          apiKeyId: 'app-key-1'
        }),
      extraParams: { sourceId: 'app-1' }
    },
    {
      branch: 'authProxy',
      setup: () => {
        const proxyCert: ParseHeaderCertResult = {
          userId: 'creator-user',
          teamId: 'team-1',
          tmbId: 'creator-1',
          appId: '',
          authType: AuthUserTypeEnum.apikey,
          sourceName: undefined,
          legacyAppId: '',
          parsedAppId: '',
          apiKeyAuthProxy: true,
          apiKeyId: 'key-1',
          apiKeyType: ApiKeyTypeEnum.personal,
          boundAppId: undefined,
          apikey: 'key-secret',
          isRoot: false,
          sessionId: undefined,
          session: undefined
        };
        const cert = vi.spyOn(commonAuth, 'parseHeaderCert').mockResolvedValueOnce(proxyCert);
        const proxy = vi
          .spyOn(chatIdentity, 'resolveChatProxyMember')
          .mockResolvedValueOnce({ tmbId: 'member-2', userId: 'user-2', isProxy: true });
        vi.mocked(authAppByTmbId).mockImplementationOnce(async () => ({
          app: Object.assign(Object.create(null), {
            _id: 'app-1',
            permission: new AppPermission({ role: ReadPermissionVal })
          })
        }));
        return () => {
          cert.mockRestore();
          proxy.mockRestore();
        };
      },
      extraParams: { sourceId: 'app-1', authProxy: { tmbId: 'member-2' } }
    }
  ])(
    'rejects missing chat when allowMissingChat=false on $branch branch',
    async ({ setup, extraParams }) => {
      const cleanup = setup();
      try {
        await expect(
          authChatTargetCrud({
            req: createNextHttpContext().req,
            authToken: true,
            sourceType: ChatSourceTypeEnum.app,
            chatId: 'missing-chat',
            allowMissingChat: false,
            ...extraParams
          })
        ).rejects.toBe(ChatErrEnum.unAuthChat);
      } finally {
        cleanup?.();
      }
    }
  );

  it.each([
    {
      name: 'anonymous share isolates even when outLinkUid matches a member tmbId',
      setup: () =>
        vi.mocked(authOutLink).mockResolvedValueOnce({
          outLinkConfig: buildOutLinkConfig({ _id: outLinkId, appId, allowAnonymous: true }),
          uid: memberTmbId,
          appId,
          hasVerifiedMember: false
        }),
      extraParams: { outLinkAuthData: { shareId: 'share1', outLinkUid: memberTmbId } },
      expectedUid: memberTmbId,
      expectedSandboxUserId: resolveAppSandboxUserId({
        type: 'share',
        outLinkId,
        outLinkUid: memberTmbId
      })
    },
    {
      name: 'protected share (allowAnonymous=false) reuses verified member bare tmbId',
      setup: () =>
        vi.mocked(authOutLink).mockResolvedValueOnce({
          outLinkConfig: buildOutLinkConfig({ _id: outLinkId, appId, allowAnonymous: false }),
          uid: memberTmbId,
          appId,
          hasVerifiedMember: true
        }),
      extraParams: { outLinkAuthData: { shareId: 'share1', outLinkUid: 'ignored-raw' } },
      expectedUid: memberTmbId,
      expectedSandboxUserId: memberTmbId
    },
    {
      name: 'appApiKey without customUid uses apikey default namespace instead of chat.tmbId',
      setup: () => {
        mockAuthAppResult({
          teamId: 'team-1',
          tmbId: memberTmbId,
          appId,
          permission: new AppPermission({ role: ReadPermissionVal }),
          authType: AuthUserTypeEnum.apikey,
          apiKeyType: ApiKeyTypeEnum.app,
          apiKeyId
        });
        chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValueOnce({
          teamId: 'team-1',
          tmbId: memberTmbId,
          source: ChatSourceEnum.api,
          publishSource: { type: ChatSourceEnum.api, id: apiKeyId }
        });
      },
      extraParams: { chatId: 'api-chat-1' },
      expectedUid: memberTmbId,
      expectedSandboxUserId: resolveAppSandboxUserId({ type: 'appApiKey', appId, apiKeyId })
    },
    {
      name: 'appApiKey with customUid anchors to appId',
      setup: () => {
        mockAuthAppResult({
          teamId: 'team-1',
          tmbId: memberTmbId,
          appId,
          permission: new AppPermission({ role: ReadPermissionVal }),
          authType: AuthUserTypeEnum.apikey,
          apiKeyType: ApiKeyTypeEnum.app,
          apiKeyId
        });
        chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValueOnce({
          teamId: 'team-1',
          tmbId: memberTmbId,
          outLinkUid: 'cust-1',
          source: ChatSourceEnum.api
        });
      },
      extraParams: { chatId: 'api-chat-2', customUid: 'cust-1' },
      expectedUid: 'cust-1',
      expectedSandboxUserId: resolveAppSandboxUserId({
        type: 'appApiKey',
        appId,
        apiKeyId,
        customUid: 'cust-1'
      })
    },
    {
      name: 'appApiKey omitting customUid on a customUid-bound api chat resolves app-apikey via chat.outLinkUid',
      setup: () => {
        mockAuthAppResult({
          teamId: 'team-1',
          tmbId: memberTmbId,
          appId,
          permission: new AppPermission({ role: ReadPermissionVal }),
          authType: AuthUserTypeEnum.apikey,
          apiKeyType: ApiKeyTypeEnum.app,
          apiKeyId
        });
        chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValueOnce({
          teamId: 'team-1',
          tmbId: memberTmbId,
          outLinkUid: 'cust-1',
          source: ChatSourceEnum.api,
          publishSource: { type: ChatSourceEnum.api, id: apiKeyId }
        });
      },
      extraParams: { chatId: 'api-chat-2b' },
      expectedUid: 'cust-1',
      expectedSandboxUserId: resolveAppSandboxUserId({
        type: 'appApiKey',
        appId,
        apiKeyId,
        customUid: 'cust-1'
      })
    },
    {
      name: 'personalApiKey with customUid anchors to apiKeyId without colliding with tmbId',
      setup: () => {
        mockAuthAppResult({
          teamId: 'team-1',
          tmbId: memberTmbId,
          appId,
          permission: new AppPermission({ isOwner: true }),
          authType: AuthUserTypeEnum.apikey,
          apiKeyType: ApiKeyTypeEnum.personal,
          apiKeyId
        });
        chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValueOnce({
          teamId: 'team-1',
          tmbId: memberTmbId,
          outLinkUid: memberTmbId,
          source: ChatSourceEnum.api
        });
      },
      extraParams: { sourceId: appId, chatId: 'api-chat-3', customUid: memberTmbId },
      expectedUid: memberTmbId,
      expectedSandboxUserId: resolveAppSandboxUserId({
        type: 'personalApiKey',
        tmbId: memberTmbId,
        apiKeyId,
        customUid: memberTmbId
      })
    }
  ])(
    'decouples uid and sandboxUserId: $name',
    async ({ setup, extraParams, expectedUid, expectedSandboxUserId }) => {
      setup();
      const result = await authChatTargetCrud({
        req: createNextHttpContext().req,
        authToken: true,
        sourceType: ChatSourceTypeEnum.app,
        resolveSandboxUserId: true,
        ...extraParams
      });
      expect(result.uid).toBe(expectedUid);
      expect(result.sandboxUserId).toBe(expectedSandboxUserId);
    }
  );

  it('rejects explicit customUid mismatch on appApiKey api chat via assertChatAccess', async () => {
    mockAuthAppResult({
      teamId: 'team-1',
      tmbId: memberTmbId,
      appId,
      permission: new AppPermission({ role: ReadPermissionVal }),
      authType: AuthUserTypeEnum.apikey,
      apiKeyType: ApiKeyTypeEnum.app,
      apiKeyId
    });
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValueOnce({
      teamId: 'team-1',
      tmbId: memberTmbId,
      outLinkUid: 'cust-1',
      source: ChatSourceEnum.api,
      publishSource: { type: ChatSourceEnum.api, id: apiKeyId }
    });
    await expect(
      authChatTargetCrud({
        req: createNextHttpContext().req,
        authToken: true,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'api-chat-mismatch',
        customUid: 'cust-2',
        resolveSandboxUserId: true
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
  });

  it('skips sandboxUserId DB lookups when resolveSandboxUserId is omitted', async () => {
    mockAuthAppResult({
      teamId: 'team-1',
      tmbId: '68ad85a7463006c963799a02',
      appId,
      permission: new AppPermission({ role: AppReadChatLogPerVal }),
      authType: AuthUserTypeEnum.token
    });
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValueOnce({
      teamId: 'team-1',
      tmbId: memberTmbId,
      outLinkUid: 'visitor-1',
      source: ChatSourceEnum.share,
      publishSource: { type: ChatSourceEnum.share, id: outLinkId }
    });

    const result = await authChatTargetCrud({
      req: createNextHttpContext().req,
      authToken: true,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'non-sandbox-read'
    });
    expect(result.sandboxUserId).toBeUndefined();
    expect(outLinkRepoMocks.findByIdInTeam).not.toHaveBeenCalled();
    expect(openApiRepoMocks.findByIdInTeam).not.toHaveBeenCalled();
  });

  it('rejects public share access to an internal online chat', async () => {
    vi.mocked(authOutLink).mockResolvedValueOnce({
      outLinkConfig: buildOutLinkConfig({ _id: outLinkId, appId, allowAnonymous: true }),
      uid: memberTmbId,
      appId,
      hasVerifiedMember: false
    });
    chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValueOnce({
      teamId: 'team1',
      tmbId: memberTmbId,
      source: ChatSourceEnum.online,
      publishSource: { type: ChatSourceEnum.online }
    });
    await expect(
      authChatTargetCrud({
        req: createNextHttpContext().req,
        authToken: true,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'internal-online-chat',
        outLinkAuthData: { shareId: 'share1', outLinkUid: memberTmbId }
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
  });

  it.each([
    {
      name: 'api chat created by appApiKey with outLinkUid -> app-apikey namespace',
      chat: {
        teamId: 'team-1',
        tmbId: memberTmbId,
        outLinkUid: 'cust-1',
        source: ChatSourceEnum.api,
        publishSource: { type: ChatSourceEnum.api, id: apiKeyId }
      },
      apiKeyDoc: { _id: apiKeyId, type: ApiKeyTypeEnum.app, appId },
      expectedSandboxUserId: resolveAppSandboxUserId({
        type: 'appApiKey',
        appId,
        apiKeyId,
        customUid: 'cust-1'
      })
    },
    {
      name: 'api chat created by appApiKey without outLinkUid -> apikey default namespace (never bare tmbId)',
      chat: {
        teamId: 'team-1',
        tmbId: memberTmbId,
        source: ChatSourceEnum.api,
        publishSource: { type: ChatSourceEnum.api, id: apiKeyId }
      },
      apiKeyDoc: { _id: apiKeyId, type: ApiKeyTypeEnum.app, appId },
      expectedSandboxUserId: resolveAppSandboxUserId({ type: 'appApiKey', appId, apiKeyId })
    },
    {
      name: 'api chat whose key was deleted without outLinkUid -> apikey default namespace (never bare tmbId)',
      chat: {
        teamId: 'team-1',
        tmbId: memberTmbId,
        source: ChatSourceEnum.api,
        publishSource: { type: ChatSourceEnum.api, id: apiKeyId }
      },
      apiKeyDoc: null,
      expectedSandboxUserId: resolveAppSandboxUserId({ type: 'appApiKey', appId, apiKeyId })
    },
    {
      name: 'api chat created by personalApiKey with outLinkUid -> apikey namespace',
      chat: {
        teamId: 'team-1',
        tmbId: memberTmbId,
        outLinkUid: 'cust-2',
        source: ChatSourceEnum.api,
        publishSource: { type: ChatSourceEnum.api, id: apiKeyId }
      },
      apiKeyDoc: { _id: apiKeyId, type: ApiKeyTypeEnum.personal },
      expectedSandboxUserId: resolveAppSandboxUserId({
        type: 'personalApiKey',
        tmbId: memberTmbId,
        apiKeyId,
        customUid: 'cust-2'
      })
    },
    {
      name: 'api chat created by personalApiKey without outLinkUid -> bare chat.tmbId',
      chat: {
        teamId: 'team-1',
        tmbId: memberTmbId,
        source: ChatSourceEnum.api,
        publishSource: { type: ChatSourceEnum.api, id: apiKeyId }
      },
      apiKeyDoc: { _id: apiKeyId, type: ApiKeyTypeEnum.personal },
      expectedSandboxUserId: memberTmbId
    },
    {
      name: 'share chat with allowAnonymous=false and verified member (outLinkUid === tmbId) -> bare chat.tmbId',
      chat: {
        teamId: 'team-1',
        tmbId: memberTmbId,
        outLinkUid: memberTmbId,
        source: ChatSourceEnum.share,
        publishSource: { type: ChatSourceEnum.share, id: outLinkId }
      },
      outLinkDoc: { _id: outLinkId, allowAnonymous: false },
      expectedSandboxUserId: memberTmbId
    },
    {
      name: 'historical anonymous share chat after outLink switched to allowAnonymous=false -> share namespace (never creator tmbId)',
      chat: {
        teamId: 'team-1',
        tmbId: memberTmbId,
        outLinkUid: 'legacy-anon-visitor',
        source: ChatSourceEnum.share,
        publishSource: { type: ChatSourceEnum.share, id: outLinkId }
      },
      outLinkDoc: { _id: outLinkId, allowAnonymous: false },
      expectedSandboxUserId: resolveAppSandboxUserId({
        type: 'share',
        outLinkId,
        outLinkUid: 'legacy-anon-visitor'
      })
    },
    {
      name: 'share chat with allowAnonymous omitted (legacy public) -> share namespace',
      chat: {
        teamId: 'team-1',
        tmbId: memberTmbId,
        outLinkUid: 'visitor-1',
        source: ChatSourceEnum.share,
        publishSource: { type: ChatSourceEnum.share, id: outLinkId }
      },
      outLinkDoc: { _id: outLinkId },
      expectedSandboxUserId: resolveAppSandboxUserId({
        type: 'share',
        outLinkId,
        outLinkUid: 'visitor-1'
      })
    },
    {
      name: 'mcpPublish anonymous chat -> channel namespace consistent with runtime',
      chat: {
        teamId: 'team-1',
        tmbId: memberTmbId,
        source: ChatSourceEnum.mcpPublish,
        publishSource: { type: ChatSourceEnum.mcpPublish, id: outLinkId }
      },
      expectedSandboxUserId: resolveAppSandboxUserId({ type: 'channel', outLinkId })
    },
    {
      name: 'mcpPublish authProxy chat with server metadata flag -> bare chat.tmbId',
      chat: {
        teamId: 'team-1',
        tmbId: memberTmbId,
        source: ChatSourceEnum.mcpPublish,
        publishSource: { type: ChatSourceEnum.mcpPublish, id: outLinkId },
        metadata: { [MCP_PUBLISH_AUTH_PROXY_CHAT_METADATA_KEY]: true }
      },
      expectedSandboxUserId: memberTmbId
    }
  ])(
    'restores external sandboxUserId during log inspection: $name',
    async ({ chat, apiKeyDoc, outLinkDoc, expectedSandboxUserId }) => {
      mockAuthAppResult({
        teamId: 'team-1',
        tmbId: '68ad85a7463006c963799a02',
        appId,
        permission: new AppPermission({ role: AppReadChatLogPerVal }),
        authType: AuthUserTypeEnum.token
      });
      chatRepoMocks.findInitDetailBySourceChatId.mockResolvedValueOnce(chat);
      if (apiKeyDoc !== undefined) {
        openApiRepoMocks.findByIdInTeam.mockResolvedValueOnce(apiKeyDoc);
      }
      if (outLinkDoc !== undefined) {
        outLinkRepoMocks.findByIdInTeam.mockResolvedValueOnce(outLinkDoc);
      }

      const result = await authChatTargetCrud({
        req: createNextHttpContext().req,
        authToken: true,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'log-chat-1',
        resolveSandboxUserId: true
      });
      expect(result.sandboxUserId).toBe(expectedSandboxUserId);
    }
  );

  it('persists mcpPublishAuthProxy only via server systemMetadata and strips spoofed client metadata', () => {
    expect(
      mergeChatMetadata({
        source: ChatSourceEnum.mcpPublish,
        metadata: { [MCP_PUBLISH_AUTH_PROXY_CHAT_METADATA_KEY]: true, custom: 'keep' }
      })
    ).toEqual({ custom: 'keep' });

    expect(
      mergeChatMetadata({
        source: ChatSourceEnum.mcpPublish,
        systemMetadata: { [MCP_PUBLISH_AUTH_PROXY_CHAT_METADATA_KEY]: true }
      })
    ).toEqual({ [MCP_PUBLISH_AUTH_PROXY_CHAT_METADATA_KEY]: true });

    expect(
      mergeChatMetadata({
        source: ChatSourceEnum.online,
        systemMetadata: { [MCP_PUBLISH_AUTH_PROXY_CHAT_METADATA_KEY]: true }
      })
    ).toEqual({});
  });
});
