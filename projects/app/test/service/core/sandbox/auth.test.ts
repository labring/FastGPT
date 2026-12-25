import {
  AuthUserTypeEnum,
  ReadPermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import {
  AGENT_SANDBOX_PROXY_HEADER,
  authAgentSandboxProxy,
  authSandboxSession
} from '@/service/core/sandbox/auth';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { resolveAppSandboxUserId } from '@fastgpt/service/core/ai/sandbox/utils/id';
import { createNextHttpContext } from '@test/utils/httpFixture';

vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: vi.fn()
}));

type AuthChatTargetCrudResult = Awaited<ReturnType<typeof authChatTargetCrud>>;
type AuthChatRecord = NonNullable<AuthChatTargetCrudResult['chat']>;

const makeChat = (overrides: Partial<AuthChatRecord> = {}): AuthChatRecord => ({
  _id: '68ad85a7463006c963799a98',
  chatId: 'api-chat',
  teamId: 'team-1',
  tmbId: '68ad85a7463006c963799a01',
  sourceType: ChatSourceTypeEnum.app,
  sourceId: '68ad85a7463006c963799a10',
  source: ChatSourceEnum.api,
  publishSource: { type: ChatSourceEnum.api, id: '68ad85a7463006c963799a30' },
  ...overrides
});

const makeAuthResult = (
  overrides: Partial<AuthChatTargetCrudResult> = {}
): AuthChatTargetCrudResult => ({
  sourceType: ChatSourceTypeEnum.app,
  sourceId: 'app-1',
  teamId: 'team-1',
  tmbId: 'member-1',
  uid: 'member-1',
  sandboxUserId: 'member-1',
  isRoot: false,
  canWrite: false,
  showCite: true,
  showRunningStatus: true,
  showSkillReferences: false,
  showFullText: false,
  canDownloadSource: false,
  ...overrides
});

const originalSecret = getTestInstanceConfig().subservice.agentSandbox.proxy.secret;

describe('authAgentSandboxProxy', () => {
  beforeEach(() => {
    getTestInstanceConfig().subservice.agentSandbox.proxy.secret =
      'proxy-secret-at-least-32-characters';
  });

  afterEach(() => {
    getTestInstanceConfig().subservice.agentSandbox.proxy.secret = originalSecret;
  });

  it('returns proxy secret when header token matches', () => {
    const result = authAgentSandboxProxy(
      createNextHttpContext({
        headers: {
          [AGENT_SANDBOX_PROXY_HEADER]: 'proxy-secret-at-least-32-characters'
        }
      }).req
    );

    expect(result).toBe('proxy-secret-at-least-32-characters');
  });

  it('uses a rotated secret immediately and rejects an unconfigured secret', () => {
    const { req } = createNextHttpContext({
      headers: { [AGENT_SANDBOX_PROXY_HEADER]: 'proxy-secret-at-least-32-characters' }
    });
    getTestInstanceConfig().subservice.agentSandbox.proxy.secret =
      'rotated-secret-at-least-32-characters';
    expect(() => authAgentSandboxProxy(req)).toThrow(ERROR_ENUM.unAuthorization);
    req.headers[AGENT_SANDBOX_PROXY_HEADER] = 'rotated-secret-at-least-32-characters';
    expect(authAgentSandboxProxy(req)).toBe('rotated-secret-at-least-32-characters');
    getTestInstanceConfig().subservice.agentSandbox.proxy.secret = '';
    expect(() => authAgentSandboxProxy(req)).toThrow('proxy secret is not configured');
  });

  it('throws authorization error when header token is missing or invalid', () => {
    expect(() => authAgentSandboxProxy(createNextHttpContext({ headers: {} }).req)).toThrow(
      ERROR_ENUM.unAuthorization
    );
    expect(() =>
      authAgentSandboxProxy(
        createNextHttpContext({
          headers: {
            [AGENT_SANDBOX_PROXY_HEADER]: 'wrong-secret'
          }
        }).req
      )
    ).toThrow(ERROR_ENUM.unAuthorization);
  });
});

describe('authSandboxSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('enforces allowMissingChat=false by default for app and allows missing chat for skillEdit', async () => {
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce(makeAuthResult());
    await authSandboxSession({
      req: createNextHttpContext().req,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1'
    });
    expect(authChatTargetCrud).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowMissingChat: false, resolveSandboxUserId: true })
    );

    vi.mocked(authChatTargetCrud).mockResolvedValueOnce(
      makeAuthResult({ sourceType: ChatSourceTypeEnum.skillEdit, sourceId: 'skill-1' })
    );
    await authSandboxSession({
      req: createNextHttpContext().req,
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: 'skill-1',
      chatId: 'edit-debug'
    });
    expect(authChatTargetCrud).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowMissingChat: true, resolveSandboxUserId: true })
    );
  });

  it('delegates write permission checks to authChatTargetCrud without duplicate authApp calls', async () => {
    vi.mocked(authChatTargetCrud).mockResolvedValue(
      makeAuthResult({
        sourceId: 'app',
        teamId: 'team',
        tmbId: 'member-B',
        uid: 'member-B',
        sandboxUserId: 'member-B',
        isProxy: true
      })
    );
    await expect(
      authSandboxSession({
        req: createNextHttpContext().req,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app',
        chatId: 'chat',
        authProxy: { tmbId: 'member-B' },
        per: WritePermissionVal
      })
    ).resolves.toMatchObject({ uid: 'member-B' });
    expect(authChatTargetCrud).toHaveBeenCalledWith(
      expect.objectContaining({
        per: WritePermissionVal,
        authProxy: { tmbId: 'member-B' },
        allowMissingChat: false,
        resolveSandboxUserId: true
      })
    );
  });

  it('returns the isolated sandboxUserId resolved by authChatTargetCrud for share chat sessions', async () => {
    const shareSandboxUid = resolveAppSandboxUserId({
      type: 'share',
      outLinkId: '68ad85a7463006c963799a20',
      outLinkUid: 'outlink-user-1'
    });
    vi.mocked(authChatTargetCrud).mockResolvedValue(
      makeAuthResult({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'resolved-app-id',
        teamId: 'team-id',
        tmbId: 'tmb-id',
        uid: 'outlink-user-1',
        sandboxUserId: shareSandboxUid,
        authType: AuthUserTypeEnum.outLink
      })
    );

    await expect(
      authSandboxSession({
        req: createNextHttpContext().req,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: undefined,
        chatId: 'chat-1',
        outLinkAuthData: {
          shareId: 'share-1',
          outLinkUid: 'outlink-user-1'
        }
      })
    ).resolves.toMatchObject({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'resolved-app-id',
      uid: shareSandboxUid,
      teamId: 'team-id'
    });
  });

  it('rejects outLink write requests immediately without falling back to ambient cookie auth', async () => {
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce(
      makeAuthResult({
        authType: AuthUserTypeEnum.outLink,
        uid: 'visitor-1',
        sandboxUserId: 'share:0123456789abcdef0123456789abcdef'
      })
    );

    await expect(
      authSandboxSession({
        req: createNextHttpContext().req,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'chat-1',
        outLinkAuthData: { shareId: 'share-1', outLinkUid: 'visitor-1' },
        per: WritePermissionVal
      })
    ).rejects.toBe(AppErrEnum.unAuthApp);
  });

  it('enforces cross-source, customUid and cross-key boundaries for app and personal API keys', async () => {
    const appId = '68ad85a7463006c963799a10';
    const apiKeyId = '68ad85a7463006c963799a30';
    const otherApiKeyId = '68ad85a7463006c963799a31';
    const customSandboxUid = resolveAppSandboxUserId({
      type: 'appApiKey',
      appId,
      apiKeyId,
      customUid: 'cust-1'
    });
    const defaultSandboxUid = resolveAppSandboxUserId({
      type: 'appApiKey',
      appId,
      apiKeyId
    });

    // 1. App API Key 尝试访问内部成员的 online 会话：拦截，绝不回落 chat.tmbId
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce(
      makeAuthResult({
        sourceId: appId,
        apiKeyType: ApiKeyTypeEnum.app,
        apiKeyId,
        sandboxUserId: defaultSandboxUid,
        chat: makeChat({
          chatId: 'online-chat',
          source: ChatSourceEnum.online,
          publishSource: { type: ChatSourceEnum.online }
        })
      })
    );
    await expect(
      authSandboxSession({
        req: createNextHttpContext().req,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'online-chat',
        per: ReadPermissionVal
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);

    // 2. 带 customUid 的会话：省略或匹配 customUid 均按方案 A 放行并命中同一 app-apikey 沙盒
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce(
      makeAuthResult({
        sourceId: appId,
        apiKeyType: ApiKeyTypeEnum.app,
        apiKeyId: otherApiKeyId,
        uid: 'cust-1',
        sandboxUserId: customSandboxUid,
        chat: makeChat({ chatId: 'custom-chat', outLinkUid: 'cust-1' })
      })
    );
    const omitted = await authSandboxSession({
      req: createNextHttpContext().req,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'custom-chat',
      per: ReadPermissionVal
    });
    expect(omitted.uid).toBe(customSandboxUid);

    vi.mocked(authChatTargetCrud).mockResolvedValueOnce(
      makeAuthResult({
        sourceId: appId,
        apiKeyType: ApiKeyTypeEnum.app,
        apiKeyId: otherApiKeyId,
        uid: 'cust-1',
        sandboxUserId: customSandboxUid,
        chat: makeChat({ chatId: 'custom-chat', outLinkUid: 'cust-1' })
      })
    );
    const matched = await authSandboxSession({
      req: createNextHttpContext().req,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'custom-chat',
      customUid: 'cust-1',
      per: ReadPermissionVal
    });
    expect(matched.uid).toBe(customSandboxUid);

    // 3. 无 customUid 会话跨 App Key 访问拒绝
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce(
      makeAuthResult({
        sourceId: appId,
        apiKeyType: ApiKeyTypeEnum.app,
        apiKeyId: otherApiKeyId,
        sandboxUserId: resolveAppSandboxUserId({
          type: 'appApiKey',
          appId,
          apiKeyId: otherApiKeyId
        }),
        chat: makeChat({ chatId: 'default-api-chat' })
      })
    );
    await expect(
      authSandboxSession({
        req: createNextHttpContext().req,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'default-api-chat',
        per: ReadPermissionVal
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);

    // 4. 个人 API Key + customUid 跨 Key 访问同一 chatId 拒绝（防双沙盒分裂）
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce(
      makeAuthResult({
        sourceId: appId,
        authType: AuthUserTypeEnum.apikey,
        apiKeyType: ApiKeyTypeEnum.personal,
        apiKeyId: otherApiKeyId,
        uid: 'cust-1',
        sandboxUserId: resolveAppSandboxUserId({
          type: 'personalApiKey',
          tmbId: '68ad85a7463006c963799a01',
          apiKeyId: otherApiKeyId,
          customUid: 'cust-1'
        }),
        chat: makeChat({ chatId: 'personal-custom-chat', outLinkUid: 'cust-1' })
      })
    );
    await expect(
      authSandboxSession({
        req: createNextHttpContext().req,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'personal-custom-chat',
        customUid: 'cust-1',
        per: ReadPermissionVal
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
  });

  it('preserves undefined uid for existing app chats with missing identity', async () => {
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce(
      makeAuthResult({
        sourceId: 'app-1',
        teamId: 'team-1',
        tmbId: 'member-1',
        uid: undefined,
        sandboxUserId: undefined,
        canWrite: true
      })
    );

    const result = await authSandboxSession({
      req: createNextHttpContext().req,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'legacy-chat'
    });

    expect(result).toEqual({
      uid: undefined,
      teamId: 'team-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chat: undefined
    });
    expect(result.uid).toBeUndefined();
  });
});
