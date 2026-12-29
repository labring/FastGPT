import {
  AuthUserTypeEnum,
  ManagePermissionVal,
  ReadPermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { createNextHttpContext } from '@test/utils/httpFixture';
import {
  AGENT_SANDBOX_PROXY_HEADER,
  authAgentSandboxProxy,
  authSandboxSession
} from '@/service/core/sandbox/auth';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';

vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: vi.fn()
}));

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
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps proxy write permission check and propagates denial when proxied member lacks write ACL', async () => {
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app',
      teamId: 'team',
      tmbId: 'member-B',
      uid: 'member-B',
      isRoot: false,
      canWrite: true,
      isProxy: true,
      showCite: true,
      showRunningStatus: true,
      showSkillReferences: false,
      showFullText: false,
      canDownloadSource: false
    });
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
    expect(authChatTargetCrud).toHaveBeenLastCalledWith(
      expect.objectContaining({ per: WritePermissionVal, authProxy: { tmbId: 'member-B' } })
    );

    vi.mocked(authChatTargetCrud).mockRejectedValueOnce(AppErrEnum.unAuthApp);
    await expect(
      authSandboxSession({
        req: createNextHttpContext().req,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app',
        chatId: 'chat',
        authProxy: { tmbId: 'member-readonly' },
        per: WritePermissionVal
      })
    ).rejects.toBe(AppErrEnum.unAuthApp);
    expect(authChatTargetCrud).toHaveBeenLastCalledWith(
      expect.objectContaining({ per: WritePermissionVal, authProxy: { tmbId: 'member-readonly' } })
    );
  });

  it('forwards per directly and restricts sandbox writes to writable internal credentials while allowing read-only app keys and outLinks', async () => {
    const base = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'bound-app',
      teamId: 'team-1',
      tmbId: 'member-1',
      uid: 'api-user',
      isRoot: false,
      canWrite: false,
      showCite: true,
      showRunningStatus: true,
      showSkillReferences: false,
      showFullText: false,
      canDownloadSource: false
    };
    const callSandbox = (per = WritePermissionVal) =>
      authSandboxSession({
        req: createNextHttpContext().req,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'bound-app',
        chatId: 'chat-1',
        per
      });

    // 具备写权限的个人 Key 与登录态放行，且 authChatTargetCrud 直接收到 WritePermissionVal（不再降级为 ReadPermissionVal）。
    for (const auth of [
      {
        ...base,
        authType: AuthUserTypeEnum.apikey,
        apiKeyType: ApiKeyTypeEnum.personal,
        canWrite: true
      },
      {
        ...base,
        authType: AuthUserTypeEnum.token,
        canWrite: true
      }
    ]) {
      vi.mocked(authChatTargetCrud).mockResolvedValueOnce(auth);
      await expect(callSandbox(WritePermissionVal)).resolves.toMatchObject({
        sourceId: 'bound-app',
        uid: 'api-user'
      });
      expect(authChatTargetCrud).toHaveBeenLastCalledWith(
        expect.objectContaining({ per: WritePermissionVal })
      );
    }

    // 非外链凭据的写拒绝由 authChatTargetCrud 透传 per: WritePermissionVal 直接抛出 AppErrEnum.unAuthApp；
    // 外链分支在 authChatTargetCrud 内不校验 per，由后置守卫独立拦截。
    vi.mocked(authChatTargetCrud).mockRejectedValueOnce(AppErrEnum.unAuthApp);
    await expect(callSandbox(WritePermissionVal)).rejects.toBe(AppErrEnum.unAuthApp);
    expect(authChatTargetCrud).toHaveBeenLastCalledWith(
      expect.objectContaining({ per: WritePermissionVal })
    );

    vi.mocked(authChatTargetCrud).mockResolvedValueOnce({
      ...base,
      authType: AuthUserTypeEnum.outLink,
      canWrite: true
    });
    await expect(callSandbox(WritePermissionVal)).rejects.toBe(AppErrEnum.unAuthApp);
    expect(authChatTargetCrud).toHaveBeenLastCalledWith(
      expect.objectContaining({ per: WritePermissionVal })
    );

    // ReadPermissionVal 放行单应用 Key 与外链。
    for (const readable of [
      { ...base, authType: AuthUserTypeEnum.apikey, apiKeyType: ApiKeyTypeEnum.app },
      { ...base, authType: AuthUserTypeEnum.outLink }
    ]) {
      vi.mocked(authChatTargetCrud).mockResolvedValueOnce(readable);
      await expect(callSandbox(ReadPermissionVal)).resolves.toMatchObject({
        sourceId: 'bound-app',
        uid: 'api-user'
      });
      expect(authChatTargetCrud).toHaveBeenLastCalledWith(
        expect.objectContaining({ per: ReadPermissionVal })
      );
    }

    vi.mocked(authChatTargetCrud).mockRejectedValueOnce(AppErrEnum.unAuthApp);
    await expect(callSandbox(ManagePermissionVal)).rejects.toBe(AppErrEnum.unAuthApp);
    expect(authChatTargetCrud).toHaveBeenLastCalledWith(
      expect.objectContaining({ per: ManagePermissionVal })
    );
  });

  it('returns the source resolved by authChatTargetCrud for share chat sessions', async () => {
    vi.mocked(authChatTargetCrud).mockResolvedValue({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'resolved-app-id',
      teamId: 'team-id',
      tmbId: 'tmb-id',
      uid: 'share-user-id',
      isRoot: false,
      canWrite: false,
      showCite: true,
      showRunningStatus: true,
      showSkillReferences: false,
      showFullText: false,
      canDownloadSource: false
    });

    await expect(
      authSandboxSession({
        req: {} as any,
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
      uid: 'share-user-id',
      teamId: 'team-id'
    });

    expect(authChatTargetCrud).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: undefined,
        outLinkAuthData: {
          shareId: 'share-1',
          outLinkUid: 'outlink-user-1'
        },
        chatId: 'chat-1'
      })
    );
  });

  it('requires an existing shared chat for directories independently of quote downloads', async () => {
    const shared = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      teamId: 'team',
      tmbId: 'publisher',
      uid: 'visitor',
      isRoot: false,
      canWrite: false,
      showCite: true,
      showRunningStatus: true,
      showSkillReferences: false,
      showFullText: false,
      authType: AuthUserTypeEnum.outLink,
      canDownloadSource: false
    };
    const params = {
      req: createNextHttpContext().req,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: shared.sourceId,
      chatId: 'chat',
      exportDirectory: true
    };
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
      authSandboxSession({
        ...params,
        outLinkAuthData: { shareId: 'share', outLinkUid: 'raw-uid' }
      })
    ).resolves.toMatchObject({ uid: shared.uid, tmbId: shared.tmbId });

    const verifiedShare = { shareId: 'share', uid: shared.uid };
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce({ ...shared, canDownloadSource: true });
    await expect(authSandboxSession({ ...params, verifiedShare })).rejects.toBe(
      AppErrEnum.unAuthApp
    );
    expect(authChatTargetCrud).toHaveBeenLastCalledWith(
      expect.objectContaining({ chatId: 'chat' }),
      { verifiedShare }
    );
  });

  it('preserves undefined uid for existing app chats with missing identity', async () => {
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      teamId: 'team-1',
      tmbId: 'member-1',
      uid: undefined,
      isRoot: false,
      canWrite: true,
      showCite: true,
      showRunningStatus: true,
      showSkillReferences: false,
      showFullText: false,
      canDownloadSource: false
    });

    const result = await authSandboxSession({
      req: {} as any,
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
