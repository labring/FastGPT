import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SandboxUnavailableReasonEnum } from '@fastgpt/global/core/ai/sandbox/constants';

const mocks = vi.hoisted(() => ({
  authSandboxSession: vi.fn(),
  buildSandboxClientQueryFromChatSource: vi.fn(),
  checkSandboxSessionExist: vi.fn(),
  resolveSandboxSessionAvailability: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@/service/core/sandbox/auth', () => ({
  authSandboxSession: mocks.authSandboxSession
}));

vi.mock('@/service/core/sandbox/access', () => ({
  resolveSandboxSessionAvailability: mocks.resolveSandboxSessionAvailability
}));

vi.mock('@fastgpt/service/core/ai/sandbox/interface/session', () => ({
  checkSandboxSessionExist: mocks.checkSandboxSessionExist
}));

vi.mock('@fastgpt/service/core/ai/sandbox/interface/runtime', () => ({
  buildSandboxClientQueryFromChatSource: mocks.buildSandboxClientQueryFromChatSource
}));

import apiHandler from '@/pages/api/core/ai/sandbox/checkExist';

// NextAPI 在本文件中返回原始业务 handler，调用时无需 HTTP response 参数。
const handler = apiHandler as (req: {
  body: Record<string, unknown>;
}) => ReturnType<typeof apiHandler>;

describe('sandbox checkExist API', () => {
  const appId = '64f000000000000000000001';

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSandboxSession.mockResolvedValue({
      uid: 'user-1',
      teamId: 'team-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chat: {
        _id: '64f000000000000000000099',
        chatId: 'chat-1',
        teamId: 'team-1',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId
      }
    });
    mocks.buildSandboxClientQueryFromChatSource.mockReturnValue({
      sandboxId: 'sandbox-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      userId: 'user-1',
      chatId: 'chat-1'
    });
    mocks.checkSandboxSessionExist.mockResolvedValue(true);
    mocks.resolveSandboxSessionAvailability.mockResolvedValue({ available: true });
  });

  it.each([
    SandboxUnavailableReasonEnum.appDisabled,
    SandboxUnavailableReasonEnum.teamPlanUnavailable,
    SandboxUnavailableReasonEnum.systemDisabled
  ])(
    'returns exists: false with unavailableReason when Sandbox is unavailable: %s',
    async (reason) => {
      mocks.resolveSandboxSessionAvailability.mockResolvedValueOnce({
        available: false,
        reason
      });

      await expect(handler({ body: { appId, chatId: 'chat-1' } })).resolves.toEqual({
        exists: false,
        unavailableReason: reason
      });
      expect(mocks.checkSandboxSessionExist).not.toHaveBeenCalled();
    }
  );

  it('returns the actual instance state when sandbox is available', async () => {
    await expect(handler({ body: { appId, chatId: 'chat-1' } })).resolves.toEqual({
      exists: true
    });
    expect(mocks.checkSandboxSessionExist).toHaveBeenCalledOnce();

    mocks.checkSandboxSessionExist.mockResolvedValueOnce(false);
    await expect(handler({ body: { appId, chatId: 'chat-1' } })).resolves.toEqual({
      exists: false
    });
    expect(mocks.checkSandboxSessionExist).toHaveBeenCalledTimes(2);
  });

  it('uses the authenticated workflow builder identity to locate its sandbox', async () => {
    mocks.authSandboxSession.mockResolvedValueOnce({
      uid: 'member-1',
      teamId: 'team-1',
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId: appId
    });
    mocks.buildSandboxClientQueryFromChatSource.mockReturnValueOnce({
      sandboxId: 'builder-sandbox-1',
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId: appId,
      userId: 'member-1',
      chatId: 'chat-1'
    });

    await expect(
      handler({
        body: {
          appId,
          sourceType: ChatSourceTypeEnum.workflowBuilder,
          chatId: 'chat-1'
        }
      })
    ).resolves.toEqual({ exists: true });

    expect(mocks.buildSandboxClientQueryFromChatSource).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId: appId,
      userId: 'member-1',
      chatId: 'chat-1'
    });
  });

  it.each([SandboxUnavailableReasonEnum.appDisabled, SandboxUnavailableReasonEnum.systemDisabled])(
    'returns exists: false with unavailableReason when uid is undefined and sandbox is unavailable: %s',
    async (reason) => {
      mocks.authSandboxSession.mockResolvedValueOnce({
        uid: undefined,
        teamId: 'team-1',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId
      });
      mocks.resolveSandboxSessionAvailability.mockResolvedValueOnce({
        available: false,
        reason
      });

      await expect(handler({ body: { appId, chatId: 'chat-1' } })).resolves.toEqual({
        exists: false,
        unavailableReason: reason
      });
      expect(mocks.buildSandboxClientQueryFromChatSource).not.toHaveBeenCalled();
      expect(mocks.checkSandboxSessionExist).not.toHaveBeenCalled();
    }
  );

  it('returns exists: false without querying sandbox repo when app chat does not exist yet', async () => {
    mocks.authSandboxSession.mockResolvedValueOnce({
      uid: 'user-1',
      teamId: 'team-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chat: undefined
    });

    await expect(handler({ body: { appId, chatId: 'new-blank-chat' } })).resolves.toEqual({
      exists: false
    });
    expect(mocks.authSandboxSession).toHaveBeenCalledWith(
      expect.objectContaining({ allowMissingChat: true })
    );
    expect(mocks.buildSandboxClientQueryFromChatSource).not.toHaveBeenCalled();
    expect(mocks.checkSandboxSessionExist).not.toHaveBeenCalled();
  });

  it('rejects with unAuthChat when uid is undefined and sandbox is available', async () => {
    mocks.authSandboxSession.mockResolvedValueOnce({
      uid: undefined,
      teamId: 'team-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chat: {
        _id: '64f000000000000000000099',
        chatId: 'chat-1',
        teamId: 'team-1',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId
      }
    });
    mocks.resolveSandboxSessionAvailability.mockResolvedValueOnce({ available: true });

    await expect(handler({ body: { appId, chatId: 'chat-1' } })).rejects.toBe(
      ChatErrEnum.unAuthChat
    );
    expect(mocks.buildSandboxClientQueryFromChatSource).not.toHaveBeenCalled();
    expect(mocks.checkSandboxSessionExist).not.toHaveBeenCalled();
  });
});
