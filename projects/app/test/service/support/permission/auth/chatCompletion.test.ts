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
import { SANDBOX_USER_ID_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import { resolveAppSandboxUserId } from '@fastgpt/service/core/ai/sandbox/utils/id';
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

  it('rejects ReadChatLog collaborator, un-proxied personal key, and App API Key on foreign online chat while allowing proxy/token root', async () => {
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
    await expect(call({ owner: o, appId, legacyAppId: appId })).rejects.toBe(
      ChatErrEnum.unAuthChat
    );
    await expect(call(rootOpts, { tmbId: v.tmbId })).resolves.toMatchObject({
      tmbId: v.tmbId,
      sandboxUserId: v.tmbId,
      isRoot: false,
      isProxy: true
    });

    // 同应用轮换 Key 续聊隔离会话放行；token/root/authProxy 严禁跨主体续聊站外沙盒；root 续聊成员复用原成员。
    const makeReq = (auth: Record<string, unknown>) =>
      Object.assign(new IncomingMessage(new Socket()), {
        query: {},
        cookies: {},
        body: {},
        env: {},
        auth
      });
    const tokenAuth = (user: TestUser, isRoot = false) => ({
      ...user,
      authType: AuthUserTypeEnum.token,
      isRoot
    });
    const appCustomSandboxId = resolveAppSandboxUserId({
      type: 'appApiKey',
      appId,
      customUid: 'ext-42'
    });
    const baseDoc = {
      appId: app._id,
      teamId: o.teamId,
      tmbId: v.tmbId,
      sourceType: ChatSourceTypeEnum.app
    };
    const sbMeta = (id: string) => ({ metadata: { [SANDBOX_USER_ID_CHAT_METADATA_KEY]: id } });
    for (const extra of [
      {
        chatId: 'api-isolated-chat',
        tmbId: o.tmbId,
        source: ChatSourceEnum.api,
        outLinkUid: 'ext-42',
        ...sbMeta(appCustomSandboxId)
      },
      {
        chatId: 'stored-apikey-chat',
        source: ChatSourceEnum.api,
        ...sbMeta('app-apikey:11111111111111111111111111111111')
      },
      {
        chatId: 'stored-outlink-chat',
        source: ChatSourceEnum.mcpPublish,
        ...sbMeta('outlink:22222222222222222222222222222222')
      },
      {
        chatId: 'stored-channel-chat',
        source: ChatSourceEnum.feishu,
        ...sbMeta('channel:33333333333333333333333333333333')
      },
      {
        chatId: 'legacy-mcp-publish-chat',
        source: ChatSourceEnum.mcpPublish,
        publishSource: { type: ChatSourceEnum.mcpPublish, id: '507f1f77bcf86cd799439088' }
      },
      { chatId: 'stored-member-chat', source: ChatSourceEnum.online, ...sbMeta(v.tmbId) },
      { chatId: 'legacy-member-chat', source: ChatSourceEnum.online }
    ]) {
      await insertChatDoc({ ...baseDoc, ...extra });
    }
    await expect(
      authChatCompletionHeaderRequest({
        req: makeReq({
          ...createApiKeyAuth({ owner: o, appId, legacyAppId: appId }),
          apiKeyId: '507f1f77bcf86cd799439099'
        }),
        appId,
        chatId: 'api-isolated-chat',
        customUid: 'ext-42'
      })
    ).resolves.toMatchObject({ sandboxUserId: appCustomSandboxId });
    for (const cid of [
      'stored-apikey-chat',
      'stored-outlink-chat',
      'stored-channel-chat',
      'legacy-mcp-publish-chat'
    ]) {
      for (const reqParams of [
        { req: makeReq(tokenAuth(v)) },
        { req: makeReq(tokenAuth(o, true)) },
        { req: makeReq(createApiKeyAuth(rootOpts)), authProxy: { tmbId: v.tmbId } }
      ]) {
        await expect(
          authChatCompletionHeaderRequest({ ...reqParams, appId, chatId: cid })
        ).rejects.toBe(ChatErrEnum.unAuthChat);
      }
    }
    for (const cid of ['stored-member-chat', 'legacy-member-chat']) {
      await expect(
        authChatCompletionHeaderRequest({ req: makeReq(tokenAuth(o, true)), appId, chatId: cid })
      ).resolves.toMatchObject({ tmbId: o.tmbId, isRoot: true, sandboxUserId: v.tmbId });
    }
  });
});
