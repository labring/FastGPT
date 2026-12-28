import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppReadChatLogRoleVal } from '@fastgpt/global/support/permission/app/constant';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  AuthUserTypeEnum,
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { insertAppDoc } from '@test/utils/appFixture';
import { insertChatDoc } from '@test/utils/chatFixture';
import { getUser } from '@test/datas/users';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { PluginPermissionEnum } from '@fastgpt/global/sdk/fastgpt-plugin';
import { InvokeProcessor, prepareSystemToolInvoke } from '@fastgpt/service/support/invoke/invoke';
import { authChatCompletionHeaderRequest } from '@/service/support/permission/auth/chatCompletion';

type TestUser = Awaited<ReturnType<typeof getUser>>;

const createApiApp = (owner: TestUser) => {
  return insertAppDoc({
    name: `app-${owner.tmbId}`,
    type: AppTypeEnum.simple,
    teamId: owner.teamId,
    tmbId: owner.tmbId
  });
};

const createApiKeyAuth = ({
  owner,
  appId,
  legacyAppId,
  parsedAppId,
  apiKeyAuthProxy = true,
  isRoot
}: {
  owner: TestUser;
  appId?: string;
  legacyAppId?: string;
  parsedAppId?: string;
  apiKeyAuthProxy?: boolean;
  isRoot?: boolean;
}) => ({
  ...owner,
  appId: appId || '',
  legacyAppId: legacyAppId || '',
  apiKeyType: legacyAppId ? 'app' : 'personal',
  boundAppId: legacyAppId || undefined,
  parsedAppId: parsedAppId || '',
  authType: AuthUserTypeEnum.apikey,
  apikey: 'test-api-key',
  apiKeyAuthProxy,
  ...(isRoot !== undefined ? { isRoot } : {})
});

const grantAppReadPermission = async ({
  teamId,
  tmbId,
  appId
}: {
  teamId: string;
  tmbId: string;
  appId: unknown;
}) => {
  await insertResourcePermissionDoc({
    teamId,
    tmbId,
    resourceType: PerResourceTypeEnum.app,
    resourceId: String(appId),
    permission: ReadPermissionVal
  });
};

describe('authChatCompletionHeaderRequest', () => {
  beforeEach(() => {
    vi.mocked(authCert).mockClear();
  });

  it('returns the proxied tmbId and keeps API key usage attribution data', async () => {
    const owner = await getUser('completion-header-owner-proxy');
    const member = await getUser('completion-header-member-proxy', owner.teamId);
    const app = await createApiApp(owner);
    await grantAppReadPermission({
      teamId: owner.teamId,
      tmbId: member.tmbId,
      appId: app._id
    });

    const result = await authChatCompletionHeaderRequest({
      req: {
        auth: createApiKeyAuth({
          owner,
          isRoot: true
        })
      } as any,
      appId: String(app._id),
      authProxy: {
        username: 'completion-header-member-proxy'
      },
      showSkillReferences: true
    });

    expect(result.tmbId).toBe(member.tmbId);
    expect(result.isRoot).toBe(false);
    expect(result.isProxy).toBe(true);
    expect(result.teamId).toBe(owner.teamId);
    expect(result.apikey).toBe('test-api-key');
    expect(result.canReadModerationRecords).toBe(false);
    expect(result.showSkillReferences).toBe(true);
    expect(vi.mocked(authCert)).toHaveBeenCalledWith(
      expect.objectContaining({
        authToken: true,
        authApiKey: true
      })
    );
  });

  it('allows a proxied caller to continue their own chat', async () => {
    const owner = await getUser('completion-header-owner-own-chat');
    const member = await getUser('completion-header-member-own-chat', owner.teamId);
    const app = await createApiApp(owner);
    const chatId = 'own-chat';
    await grantAppReadPermission({
      teamId: owner.teamId,
      tmbId: member.tmbId,
      appId: app._id
    });
    await insertChatDoc({
      appId: app._id,
      chatId,
      teamId: owner.teamId,
      tmbId: member.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.api
    });

    const result = await authChatCompletionHeaderRequest({
      req: {
        auth: createApiKeyAuth({
          owner
        })
      } as any,
      appId: String(app._id),
      chatId,
      authProxy: {
        tmbId: member.tmbId
      }
    });

    expect(result.tmbId).toBe(member.tmbId);
  });

  it('rejects a proxied caller continuing another member chat', async () => {
    const owner = await getUser('completion-header-owner-other-chat');
    const memberA = await getUser('completion-header-member-a-other-chat', owner.teamId);
    const memberB = await getUser('completion-header-member-b-other-chat', owner.teamId);
    const app = await createApiApp(owner);
    const chatId = 'other-chat';
    await grantAppReadPermission({
      teamId: owner.teamId,
      tmbId: memberB.tmbId,
      appId: app._id
    });
    await insertChatDoc({
      appId: app._id,
      chatId,
      teamId: owner.teamId,
      tmbId: memberA.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.api
    });

    await expect(
      authChatCompletionHeaderRequest({
        req: {
          auth: createApiKeyAuth({
            owner
          })
        } as any,
        appId: String(app._id),
        chatId,
        authProxy: {
          tmbId: memberB.tmbId
        }
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
  });

  it.each(['personal', 'app'])(
    'only accepts matching customUid on existing chats with app credentials (%s)',
    async (type) => {
      const owner = await getUser('completion-fixed-uid-' + type);
      const app = await createApiApp(owner);
      const chatId = 'fixed-uid';
      await insertChatDoc({
        appId: app._id,
        chatId,
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.api,
        outLinkUid: 'u1'
      });
      const params = {
        req: {
          auth: createApiKeyAuth({
            owner,
            ...(type === 'app' ? { legacyAppId: String(app._id) } : {})
          })
        } as any,
        appId: String(app._id),
        chatId
      };
      await expect(authChatCompletionHeaderRequest(params)).rejects.toBe(ChatErrEnum.unAuthChat);
      if (type === 'personal') {
        await expect(
          authChatCompletionHeaderRequest({ ...params, customUid: 'u1' })
        ).rejects.toThrow(ChatErrEnum.unAuthChat);
        return;
      }
      for (const customUid of ['', 'u2']) {
        await expect(authChatCompletionHeaderRequest({ ...params, customUid })).rejects.toBe(
          ChatErrEnum.unAuthChat
        );
      }
      await expect(
        authChatCompletionHeaderRequest({ ...params, customUid: 'u1' })
      ).resolves.toMatchObject({ tmbId: owner.tmbId });
    }
  );

  it('rejects authProxy when the APIKey is bound to an app', async () => {
    const owner = await getUser('completion-header-owner-app-key');
    const member = await getUser('completion-header-member-app-key', owner.teamId);
    const app = await createApiApp(owner);

    await expect(
      authChatCompletionHeaderRequest({
        req: {
          auth: createApiKeyAuth({
            owner,
            appId: String(app._id),
            legacyAppId: String(app._id)
          })
        } as any,
        authProxy: {
          tmbId: member.tmbId
        }
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
  });

  it('uses the app API key binding before a different body appId', async () => {
    const owner = await getUser('completion-header-owner-app-key-same-team');
    const boundApp = await createApiApp(owner);
    const requestApp = await createApiApp(owner);

    const result = await authChatCompletionHeaderRequest({
      req: {
        auth: createApiKeyAuth({
          owner,
          appId: String(boundApp._id),
          legacyAppId: String(boundApp._id)
        })
      } as any,
      appId: String(requestApp._id)
    });

    expect(String(result.app._id)).toBe(String(boundApp._id));
    expect(result.teamId).toBe(owner.teamId);
    expect(result.tmbId).toBe(owner.tmbId);
  });

  it('ignores a foreign body appId and executes the app API key binding', async () => {
    const owner = await getUser('completion-header-owner-app-key-cross-team');
    const outsider = await getUser('completion-header-outsider-app-key-cross-team');
    const boundApp = await createApiApp(owner);
    const outsiderApp = await createApiApp(outsider);

    const result = await authChatCompletionHeaderRequest({
      req: {
        auth: createApiKeyAuth({
          owner,
          appId: String(boundApp._id),
          legacyAppId: String(boundApp._id)
        })
      } as any,
      appId: String(outsiderApp._id)
    });
    expect(String(result.app._id)).toBe(String(boundApp._id));
  });

  it('rejects authProxy when the proxied member lacks target app permission', async () => {
    const owner = await getUser('completion-header-owner-proxy-app-per');
    const member = await getUser('completion-header-member-proxy-app-per', owner.teamId);
    const app = await createApiApp(owner);

    await expect(
      authChatCompletionHeaderRequest({
        req: {
          auth: createApiKeyAuth({
            owner
          })
        } as any,
        appId: String(app._id),
        authProxy: {
          tmbId: member.tmbId
        }
      })
    ).rejects.toBe(AppErrEnum.unAuthApp);
  });

  it('allows authProxy when the proxied member has target app permission', async () => {
    const owner = await getUser('completion-header-owner-proxy-own-app-per');
    const member = await getUser('completion-header-member-proxy-own-app-per', owner.teamId);
    const app = await createApiApp(owner);
    await grantAppReadPermission({
      teamId: owner.teamId,
      tmbId: member.tmbId,
      appId: app._id
    });

    const result = await authChatCompletionHeaderRequest({
      req: {
        auth: createApiKeyAuth({
          owner
        })
      } as any,
      appId: String(app._id),
      authProxy: {
        tmbId: member.tmbId
      }
    });

    expect(result.tmbId).toBe(member.tmbId);
    expect(result.hasVerifiedMember).toBe(true);
  });

  it('propagates hasVerifiedMember=false for app API keys and true for personal API keys into tool invoke tokens', async () => {
    const owner = await getUser('completion-header-owner-invoke-boundary');
    const member = await getUser('completion-header-member-invoke-boundary', owner.teamId);
    const app = await createApiApp(owner);
    await grantAppReadPermission({
      teamId: owner.teamId,
      tmbId: member.tmbId,
      appId: app._id
    });

    const appKeyAuth = await authChatCompletionHeaderRequest({
      req: {
        auth: createApiKeyAuth({
          owner,
          appId: String(app._id),
          legacyAppId: String(app._id)
        })
      } as any,
      appId: String(app._id)
    });
    expect(appKeyAuth.hasVerifiedMember).toBe(false);

    const appKeyInvoke = await prepareSystemToolInvoke({
      appId: String(appKeyAuth.app._id),
      chatId: 'chat-app-key',
      uId: 'biz-user-1',
      teamId: appKeyAuth.teamId,
      tmbId: appKeyAuth.tmbId,
      hasVerifiedMember: appKeyAuth.hasVerifiedMember,
      toolId: 'systemTool-kbSearch',
      permissions: [PluginPermissionEnum['dataset:read']],
      rawToolInput: {}
    });
    const appKeySession = InvokeProcessor.getInstanceFromToken(
      appKeyInvoke.invokeToken
    ).getDatasetReadSession();
    expect(appKeySession.hasVerifiedMember).toBeUndefined();
    expect(appKeySession.isAnonymousVisitor).toBeUndefined();

    const personalKeyAuth = await authChatCompletionHeaderRequest({
      req: {
        auth: createApiKeyAuth({
          owner
        })
      } as any,
      appId: String(app._id),
      authProxy: {
        tmbId: member.tmbId
      }
    });
    expect(personalKeyAuth.hasVerifiedMember).toBe(true);

    const personalKeyInvoke = await prepareSystemToolInvoke({
      appId: String(personalKeyAuth.app._id),
      chatId: 'chat-personal-key',
      uId: personalKeyAuth.tmbId,
      teamId: personalKeyAuth.teamId,
      tmbId: personalKeyAuth.tmbId,
      hasVerifiedMember: personalKeyAuth.hasVerifiedMember,
      toolId: 'systemTool-kbSearch',
      permissions: [PluginPermissionEnum['dataset:read']],
      rawToolInput: {}
    });
    const personalKeySession = InvokeProcessor.getInstanceFromToken(
      personalKeyInvoke.invokeToken
    ).getDatasetReadSession();
    expect(personalKeySession.hasVerifiedMember).toBe(true);
  });

  it('rejects ReadChatLog collaborator on foreign online chat while keeping root, owner, and App API Key', async () => {
    const o = await getUser('completion-header-rcl-owner');
    const r = await getUser('completion-header-rcl-reader', o.teamId);
    const v = await getUser('completion-header-rcl-victim', o.teamId);
    const app = await createApiApp(o);
    const appId = String(app._id);
    const chatId = 'victim-online-chat';
    await insertResourcePermissionDoc({
      teamId: o.teamId,
      tmbId: r.tmbId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      permission: AppReadChatLogRoleVal
    });
    await grantAppReadPermission({ teamId: o.teamId, tmbId: v.tmbId, appId });
    await insertChatDoc({
      appId: app._id,
      chatId,
      teamId: o.teamId,
      tmbId: v.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.online
    });
    const call = (opts: Parameters<typeof createApiKeyAuth>[0], authProxy?: { tmbId: string }) =>
      authChatCompletionHeaderRequest({
        req: Object.assign(new IncomingMessage(new Socket()), {
          query: {},
          cookies: {},
          body: {},
          env: {},
          auth: createApiKeyAuth(opts)
        }),
        appId,
        chatId,
        ...(authProxy ? { authProxy } : {})
      });
    const rootOpts = { owner: o, isRoot: true };

    await expect(call(rootOpts, { tmbId: r.tmbId })).rejects.toBe(ChatErrEnum.unAuthChat);
    await expect(call({ owner: r })).rejects.toBe(ChatErrEnum.unAuthChat);
    await expect(call(rootOpts)).resolves.toMatchObject({ tmbId: o.tmbId, isRoot: true });
    await expect(call(rootOpts, { tmbId: v.tmbId })).resolves.toMatchObject({
      tmbId: v.tmbId,
      isRoot: false,
      isProxy: true
    });
    await expect(call({ owner: o, appId, legacyAppId: appId })).resolves.toMatchObject({
      tmbId: o.tmbId,
      isProxy: false
    });
  });
});
