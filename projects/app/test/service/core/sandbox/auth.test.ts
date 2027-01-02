import {
  AuthUserTypeEnum,
  ManagePermissionVal,
  ReadPermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { createNextHttpContext } from '@test/utils/httpFixture';
import {
  AGENT_SANDBOX_PROXY_HEADER,
  authAgentSandboxProxy,
  authSandboxSession
} from '@/service/core/sandbox/auth';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { SANDBOX_USER_ID_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';

vi.mock('@fastgpt/service/core/chat/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/core/chat/auth')>();
  return { ...actual, authChatTargetCrud: vi.fn() };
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
    const result = authAgentSandboxProxy({
      headers: {
        [AGENT_SANDBOX_PROXY_HEADER]: 'proxy-secret-at-least-32-characters'
      }
    } as any);

    expect(result).toBe('proxy-secret-at-least-32-characters');
  });

  it('uses a rotated secret immediately and rejects an unconfigured secret', () => {
    const req = {
      headers: { [AGENT_SANDBOX_PROXY_HEADER]: 'proxy-secret-at-least-32-characters' }
    } as any;
    getTestInstanceConfig().subservice.agentSandbox.proxy.secret =
      'rotated-secret-at-least-32-characters';
    expect(() => authAgentSandboxProxy(req)).toThrow(ERROR_ENUM.unAuthorization);
    req.headers[AGENT_SANDBOX_PROXY_HEADER] = 'rotated-secret-at-least-32-characters';
    expect(authAgentSandboxProxy(req)).toBe('rotated-secret-at-least-32-characters');
    getTestInstanceConfig().subservice.agentSandbox.proxy.secret = '';
    expect(() => authAgentSandboxProxy(req)).toThrow('proxy secret is not configured');
  });

  it('throws authorization error when header token is missing or invalid', () => {
    expect(() => authAgentSandboxProxy({ headers: {} } as any)).toThrow(ERROR_ENUM.unAuthorization);
    expect(() =>
      authAgentSandboxProxy({
        headers: {
          [AGENT_SANDBOX_PROXY_HEADER]: 'wrong-secret'
        }
      } as any)
    ).toThrow(ERROR_ENUM.unAuthorization);
  });
});

describe('authSandboxSession', () => {
  const baseAuth = {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: 'bound-app',
    teamId: 'team-1',
    tmbId: 'member-1',
    uid: 'api-user',
    sandboxUserId: 'app-apikey:11111111111111111111111111111111',
    isRoot: false,
    canWrite: false,
    showCite: true,
    showRunningStatus: true,
    showSkillReferences: false,
    showFullText: false,
    canDownloadSource: false
  };
  const [R, W] = [ReadPermissionVal, WritePermissionVal];
  const [kAuth, tAuth, oAuth] = [
    AuthUserTypeEnum.apikey,
    AuthUserTypeEnum.token,
    AuthUserTypeEnum.outLink
  ];
  const callSession = (extra: Partial<Parameters<typeof authSandboxSession>[0]> = {}) =>
    authSandboxSession({
      req: createNextHttpContext().req,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'bound-app',
      chatId: 'chat-1',
      ...extra
    });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps proxy write permission check and propagates denial when proxied member lacks write ACL', async () => {
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce({
      ...baseAuth,
      sourceId: 'app',
      teamId: 'team',
      tmbId: 'member-B',
      uid: 'member-B',
      sandboxUserId: 'member-B',
      canWrite: true,
      isProxy: true
    });
    const proxyBase = { sourceId: 'app', chatId: 'chat', per: W };
    await expect(
      callSession({ ...proxyBase, authProxy: { tmbId: 'member-B' } })
    ).resolves.toMatchObject({ uid: 'member-B' });
    expect(authChatTargetCrud).toHaveBeenLastCalledWith(
      expect.objectContaining({
        per: W,
        authProxy: { tmbId: 'member-B' },
        allowMissingChat: false,
        resolveSandboxUserId: true
      })
    );

    vi.mocked(authChatTargetCrud).mockRejectedValueOnce(AppErrEnum.unAuthApp);
    await expect(
      callSession({ ...proxyBase, authProxy: { tmbId: 'member-readonly' } })
    ).rejects.toBe(AppErrEnum.unAuthApp);
    expect(authChatTargetCrud).toHaveBeenLastCalledWith(
      expect.objectContaining({ per: W, authProxy: { tmbId: 'member-readonly' } })
    );
  });

  it('forwards per directly and restricts sandbox writes to writable internal credentials while allowing read-only app keys and outLinks', async () => {
    const callSandbox = (per = W) => callSession({ per });
    const kPer = ApiKeyTypeEnum.personal;

    // 具备写权限的个人 Key 与登录态放行，且 authChatTargetCrud 直接收到 WritePermissionVal（不再降级为 ReadPermissionVal）。
    for (const override of [
      { authType: kAuth, apiKeyType: kPer, canWrite: true },
      { authType: tAuth, canWrite: true }
    ]) {
      vi.mocked(authChatTargetCrud).mockResolvedValueOnce({ ...baseAuth, ...override });
      await expect(callSandbox(W)).resolves.toMatchObject({
        sourceId: 'bound-app',
        uid: baseAuth.sandboxUserId
      });
      expect(authChatTargetCrud).toHaveBeenLastCalledWith(
        expect.objectContaining({ per: W, allowMissingChat: false })
      );
    }

    // 非外链凭据的写拒绝由 authChatTargetCrud 透传 per: WritePermissionVal 直接抛出 AppErrEnum.unAuthApp；外链分支由后置守卫独立拦截。
    vi.mocked(authChatTargetCrud).mockRejectedValueOnce(AppErrEnum.unAuthApp);
    await expect(callSandbox(W)).rejects.toBe(AppErrEnum.unAuthApp);
    expect(authChatTargetCrud).toHaveBeenLastCalledWith(expect.objectContaining({ per: W }));

    vi.mocked(authChatTargetCrud).mockResolvedValueOnce({
      ...baseAuth,
      authType: oAuth,
      canWrite: true
    });
    await expect(callSandbox(W)).rejects.toBe(AppErrEnum.unAuthApp);
    expect(authChatTargetCrud).toHaveBeenLastCalledWith(expect.objectContaining({ per: W }));

    // ReadPermissionVal 放行单应用 Key 与外链。
    for (const override of [
      { authType: kAuth, apiKeyType: ApiKeyTypeEnum.app },
      { authType: oAuth }
    ]) {
      vi.mocked(authChatTargetCrud).mockResolvedValueOnce({ ...baseAuth, ...override });
      await expect(callSandbox(R)).resolves.toMatchObject({
        sourceId: 'bound-app',
        uid: baseAuth.sandboxUserId
      });
      expect(authChatTargetCrud).toHaveBeenLastCalledWith(
        expect.objectContaining({ per: R, allowMissingChat: false })
      );
    }

    vi.mocked(authChatTargetCrud).mockRejectedValueOnce(AppErrEnum.unAuthApp);
    await expect(callSandbox(ManagePermissionVal)).rejects.toBe(AppErrEnum.unAuthApp);
    expect(authChatTargetCrud).toHaveBeenLastCalledWith(
      expect.objectContaining({ per: ManagePermissionVal })
    );

    // 跨主体守卫（D16）：个人 Key、authProxy、无 ReadChatLog token 与写入口均拒绝操作站外隔离沙盒；仅具 ReadChatLog 登录态允许只读审计，authProxy 保留读写自身沙盒。
    const SB = SANDBOX_USER_ID_CHAT_METADATA_KEY;
    const memberTmb = '507f1f77bcf86cd799439011';
    const extChat = {
      _id: '507f1f77bcf86cd799439021',
      chatId: 'chat-1',
      teamId: 'team-1',
      tmbId: memberTmb,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'bound-app',
      metadata: { [SB]: 'outlink:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }
    };
    const proxyBase = { authType: kAuth, apiKeyType: kPer, isProxy: true, hasReadChatLogPer: true };
    for (const [override, per] of [
      [{ authType: kAuth, apiKeyType: kPer, canWrite: true }, W],
      [proxyBase, R],
      [{ ...proxyBase, canWrite: true }, W],
      [{ authType: tAuth, canWrite: true, hasReadChatLogPer: true }, W],
      [{ authType: tAuth, isRoot: true, canWrite: true, hasReadChatLogPer: true }, W],
      [{ authType: tAuth, hasReadChatLogPer: false }, R],
      [{ authType: tAuth, canWrite: true, hasReadChatLogPer: false }, W]
    ] as const) {
      vi.mocked(authChatTargetCrud).mockResolvedValueOnce({
        ...baseAuth,
        tmbId: memberTmb,
        chat: extChat,
        ...override
      });
      await expect(callSandbox(per)).rejects.toBe(ChatErrEnum.unAuthChat);
    }
    const ownChat = { ...extChat, metadata: { [SB]: memberTmb } };
    const proxyOwn = {
      ...proxyBase,
      tmbId: memberTmb,
      sandboxUserId: memberTmb,
      canWrite: true,
      chat: ownChat
    };
    for (const [override, per, expUid] of [
      [{ authType: tAuth, hasReadChatLogPer: true, chat: extChat }, R, baseAuth.sandboxUserId],
      [proxyOwn, R, memberTmb],
      [proxyOwn, W, memberTmb],
      [{ authType: oAuth, chat: extChat }, R, baseAuth.sandboxUserId]
    ] as const) {
      vi.mocked(authChatTargetCrud).mockResolvedValueOnce({ ...baseAuth, ...override });
      await expect(callSandbox(per)).resolves.toMatchObject({ uid: expUid });
    }
  });

  it.each([
    { label: 'source=test', shape: { source: ChatSourceEnum.test } },
    { label: 'publishSource=test', shape: { publishSource: { type: ChatSourceEnum.test } } }
  ])('enforces direct-login write access on chatTest ($label) sessions', async ({ shape }) => {
    const memberTmb = '507f1f77bcf86cd799439011';
    const testChat = {
      _id: '507f1f77bcf86cd799439022',
      chatId: 'chat-test-1',
      teamId: 'team-1',
      tmbId: memberTmb,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'bound-app',
      metadata: { [SANDBOX_USER_ID_CHAT_METADATA_KEY]: memberTmb },
      ...shape
    };
    const memberAuth = {
      ...baseAuth,
      tmbId: memberTmb,
      uid: memberTmb,
      sandboxUserId: memberTmb,
      chat: testChat
    };
    const pKey = { authType: kAuth, apiKeyType: ApiKeyTypeEnum.personal, canWrite: true };
    for (const [override, per] of [
      [pKey, R],
      [pKey, W],
      [{ authType: kAuth, apiKeyType: ApiKeyTypeEnum.app, canWrite: false }, R],
      [{ ...pKey, isProxy: true }, R],
      [{ ...pKey, isProxy: true }, W],
      [{ authType: tAuth, isProxy: true, canWrite: true }, R],
      [{ authType: oAuth, canWrite: false }, R],
      [{ authType: tAuth, canWrite: false, hasReadChatLogPer: false }, R],
      [{ authType: tAuth, canWrite: false, hasReadChatLogPer: true }, R]
    ] as const) {
      vi.mocked(authChatTargetCrud).mockResolvedValueOnce({ ...memberAuth, ...override });
      await expect(callSession({ chatId: 'chat-test-1', per })).rejects.toBe(
        ChatErrEnum.unAuthChat
      );
    }
    for (const per of [R, W]) {
      vi.mocked(authChatTargetCrud).mockResolvedValueOnce({
        ...memberAuth,
        authType: tAuth,
        canWrite: true,
        isProxy: false
      });
      await expect(callSession({ chatId: 'chat-test-1', per })).resolves.toMatchObject({
        uid: memberTmb
      });
    }
  });

  it('returns the source resolved by authChatTargetCrud for share chat sessions', async () => {
    vi.mocked(authChatTargetCrud).mockResolvedValue({
      ...baseAuth,
      sourceId: 'resolved-app-id',
      teamId: 'team-id',
      tmbId: 'tmb-id',
      uid: 'share-user-id',
      sandboxUserId: 'outlink:22222222222222222222222222222222'
    });
    const outLinkAuthData = { shareId: 'share-1', outLinkUid: 'outlink-user-1' };
    await expect(callSession({ sourceId: undefined, outLinkAuthData })).resolves.toMatchObject({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'resolved-app-id',
      uid: 'outlink:22222222222222222222222222222222',
      teamId: 'team-id'
    });
    expect(authChatTargetCrud).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: undefined,
        allowMissingChat: false,
        resolveSandboxUserId: true,
        outLinkAuthData,
        chatId: 'chat-1'
      })
    );
  });

  it('requires an existing shared chat for directories and returns raw shareUid separately from isolated sandbox uid', async () => {
    const shared = {
      ...baseAuth,
      sourceId: 'app-1',
      teamId: 'team',
      tmbId: 'publisher',
      uid: 'visitor',
      sandboxUserId: 'outlink:33333333333333333333333333333333',
      authType: oAuth
    };
    const params = { sourceId: shared.sourceId, chatId: 'chat', exportDirectory: true };
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce({
      ...shared,
      chat: {
        _id: 'chat-id',
        chatId: params.chatId,
        teamId: shared.teamId,
        sourceType: shared.sourceType,
        sourceId: shared.sourceId,
        outLinkUid: shared.uid
      }
    });
    await expect(
      callSession({ ...params, outLinkAuthData: { shareId: 'share', outLinkUid: 'raw-uid' } })
    ).resolves.toMatchObject({
      uid: shared.sandboxUserId,
      shareUid: shared.uid,
      tmbId: shared.tmbId
    });

    const verifiedShare = { shareId: 'share', uid: shared.uid };
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce({ ...shared, canDownloadSource: true });
    await expect(callSession({ ...params, verifiedShare })).rejects.toBe(AppErrEnum.unAuthApp);
    expect(authChatTargetCrud).toHaveBeenLastCalledWith(
      expect.objectContaining({ chatId: 'chat' }),
      { verifiedShare }
    );
  });

  it('allows explicit allowMissingChat=true for checkExist and preserves undefined sandboxUserId', async () => {
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce({
      ...baseAuth,
      sourceId: 'app-1',
      uid: undefined,
      sandboxUserId: undefined,
      canWrite: true
    });
    const result = await callSession({
      sourceId: 'app-1',
      chatId: 'legacy-chat',
      allowMissingChat: true
    });
    expect(authChatTargetCrud).toHaveBeenCalledWith(
      expect.objectContaining({ allowMissingChat: true, resolveSandboxUserId: true })
    );
    expect(result).toEqual({
      uid: undefined,
      teamId: 'team-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chat: undefined
    });
  });
});
