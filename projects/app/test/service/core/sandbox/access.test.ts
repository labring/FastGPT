import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import {
  APP_SANDBOX_ENABLED_CHAT_METADATA_KEY,
  SandboxUnavailableReasonEnum
} from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { WorkflowResponseItemType } from '@fastgpt/global/core/workflow/runtime/sse';
import { findOneChatDoc, insertChatDoc, updateOneChatDoc } from '@test/utils/chatFixture';
import { Types } from '@fastgpt/service/common/mongo';
import { ensureWorkflowSandboxReadyForUse } from '@fastgpt/service/core/workflow/dispatch/ai/sandbox';
import {
  createTestWorkflowFileContext,
  runWithTestWorkflowContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';

const mocks = vi.hoisted(() => ({
  assertSandboxAvailable: vi.fn(),
  authSandboxSession: vi.fn(),
  createAgentSandboxPermissionDeniedError: vi.fn(),
  findAppById: vi.fn(),
  getAppLatestVersion: vi.fn(),
  getAppDraftWorkflow: vi.fn(),
  resolveAppSandboxAvailability: vi.fn()
}));

vi.mock('@/service/core/sandbox/auth', () => ({
  authSandboxSession: mocks.authSandboxSession
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/availability', () => ({
  assertSandboxAvailable: mocks.assertSandboxAvailable,
  resolveAppSandboxAvailability: mocks.resolveAppSandboxAvailability
}));
vi.mock('@fastgpt/service/core/ai/sandbox/error', () => ({
  createAgentSandboxPermissionDeniedError: mocks.createAgentSandboxPermissionDeniedError
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: { findById: mocks.findAppById }
  });
});

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: mocks.getAppLatestVersion,
  getAppDraftWorkflow: mocks.getAppDraftWorkflow
}));

import {
  authSandboxRuntimeSession,
  resolveSandboxSessionAvailability
} from '@/service/core/sandbox/access';

const sandboxNode = (enabled: boolean, nodeId = 'agent-1') =>
  ({
    nodeId,
    flowNodeType: FlowNodeTypeEnum.agent,
    inputs: [{ key: NodeInputKeyEnum.useAgentSandbox, value: enabled }]
  }) as any;

const appSession = {
  uid: 'user_1',
  teamId: 'team_1',
  sourceType: ChatSourceTypeEnum.app,
  sourceId: 'app_1'
};

describe('resolveSandboxSessionAvailability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().subservice.agentSandbox.enabled = true;
    mocks.resolveAppSandboxAvailability.mockImplementation(async ({ appEnabled }) =>
      appEnabled
        ? { available: true }
        : { available: false, reason: SandboxUnavailableReasonEnum.appDisabled }
    );
    mocks.findAppById.mockResolvedValue({ _id: 'app_1', modules: [] });
    mocks.getAppLatestVersion.mockResolvedValue({ nodes: [], edges: [], chatConfig: {} });
    mocks.getAppDraftWorkflow.mockResolvedValue({ nodes: [], edges: [], chatConfig: {} });
  });

  it('short-circuits before App queries when the system feature is disabled', async () => {
    getTestInstanceConfig().subservice.agentSandbox.enabled = false;

    await expect(resolveSandboxSessionAvailability(appSession)).resolves.toEqual({
      available: false,
      reason: SandboxUnavailableReasonEnum.systemDisabled
    });
    expect(mocks.resolveAppSandboxAvailability).not.toHaveBeenCalled();
    expect(mocks.findAppById).not.toHaveBeenCalled();
    expect(mocks.getAppLatestVersion).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'uses the exact Chat Test metadata switch when it is %s',
    async (appEnabled) => {
      await resolveSandboxSessionAvailability({
        ...appSession,
        chat: {
          source: ChatSourceEnum.test,
          metadata: { [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: appEnabled }
        } as any
      });

      expect(mocks.resolveAppSandboxAvailability).toHaveBeenCalledWith({
        appEnabled,
        teamId: 'team_1'
      });
      expect(mocks.findAppById).not.toHaveBeenCalled();
      expect(mocks.getAppLatestVersion).not.toHaveBeenCalled();
    }
  );

  it('falls back to current draft nodes only for legacy Chat Test sessions', async () => {
    mocks.getAppDraftWorkflow.mockResolvedValueOnce({
      nodes: [sandboxNode(true)],
      edges: [],
      chatConfig: {}
    });

    await resolveSandboxSessionAvailability({
      ...appSession,
      chat: { source: ChatSourceEnum.test, metadata: {} } as any
    });

    expect(mocks.resolveAppSandboxAvailability).toHaveBeenCalledWith({
      appEnabled: true,
      teamId: 'team_1'
    });
    expect(mocks.getAppDraftWorkflow).toHaveBeenCalled();
    expect(mocks.getAppLatestVersion).not.toHaveBeenCalled();
  });

  it('uses the published version for non-test App sessions', async () => {
    const app = { _id: 'app_1', modules: [] };
    mocks.findAppById.mockResolvedValueOnce(app);
    mocks.getAppLatestVersion.mockResolvedValueOnce({
      nodes: [sandboxNode(true)],
      edges: [],
      chatConfig: {}
    });

    await resolveSandboxSessionAvailability({
      ...appSession,
      chat: { source: ChatSourceEnum.online } as any
    });

    expect(mocks.getAppLatestVersion).toHaveBeenCalledWith('app_1', app);
    expect(mocks.resolveAppSandboxAvailability).toHaveBeenCalledWith({
      appEnabled: true,
      teamId: 'team_1'
    });
  });

  it('ignores client-writable chat metadata and legacy v4.18.0 summary.hasAgentSandbox on non-test App sessions', async () => {
    await expect(
      resolveSandboxSessionAvailability({
        ...appSession,
        chat: {
          source: ChatSourceEnum.api,
          metadata: { [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: true },
          summary: { hasAgentSandbox: true }
        } as any
      })
    ).resolves.toEqual({
      available: false,
      reason: SandboxUnavailableReasonEnum.appDisabled
    });

    expect(mocks.getAppLatestVersion).toHaveBeenCalled();
    expect(mocks.resolveAppSandboxAvailability).toHaveBeenCalledWith({
      appEnabled: false,
      teamId: 'team_1'
    });
  });

  it('uses strong system and plan authorization for non-App sources', async () => {
    const skillSession = {
      ...appSession,
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: 'skill_1'
    };

    await expect(resolveSandboxSessionAvailability(skillSession)).resolves.toEqual({
      available: true
    });
    expect(mocks.assertSandboxAvailable).toHaveBeenCalledWith('team_1');
    expect(mocks.resolveAppSandboxAvailability).not.toHaveBeenCalled();
    expect(mocks.findAppById).not.toHaveBeenCalled();
  });
});

describe('authSandboxRuntimeSession', () => {
  const source = {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: new Types.ObjectId().toString(),
    teamId: new Types.ObjectId().toString(),
    userId: new Types.ObjectId().toString(),
    chatId: 'streaming-chat'
  };
  const createChat = (appSandboxEnabled: boolean) =>
    insertChatDoc({
      appId: source.sourceId,
      sourceType: source.sourceType,
      teamId: source.teamId,
      tmbId: source.userId,
      chatId: source.chatId,
      source: ChatSourceEnum.test,
      metadata: { [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: appSandboxEnabled, custom: 'keep' },
      summary: { llmInputTokens: 10, llmOutputTokens: 5 }
    });

  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().subservice.agentSandbox.enabled = true;
    mocks.authSandboxSession.mockResolvedValue({
      ...appSession,
      chat: {
        source: ChatSourceEnum.test,
        metadata: { [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: true }
      }
    });
    mocks.resolveAppSandboxAvailability.mockResolvedValue({ available: true });
    mocks.createAgentSandboxPermissionDeniedError.mockReturnValue(new Error('sandbox denied'));
  });

  it('blocks runtime API access when Sandbox is unavailable', async () => {
    mocks.resolveAppSandboxAvailability.mockResolvedValueOnce({
      available: false,
      reason: SandboxUnavailableReasonEnum.teamPlanUnavailable
    });

    await expect(
      authSandboxRuntimeSession({
        req: {} as any,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app_1',
        chatId: 'chat_1'
      })
    ).rejects.toThrow('sandbox denied');
  });

  it('rejects missing uid with sandbox denied when unavailable and unAuthChat when available', async () => {
    mocks.authSandboxSession.mockResolvedValue({
      ...appSession,
      uid: undefined,
      chat: {
        source: ChatSourceEnum.test,
        metadata: { [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: true }
      }
    });

    mocks.resolveAppSandboxAvailability.mockResolvedValueOnce({
      available: false,
      reason: SandboxUnavailableReasonEnum.appDisabled
    });
    await expect(
      authSandboxRuntimeSession({
        req: {} as any,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app_1',
        chatId: 'chat_1'
      })
    ).rejects.toThrow('sandbox denied');

    mocks.resolveAppSandboxAvailability.mockResolvedValueOnce({ available: true });
    await expect(
      authSandboxRuntimeSession({
        req: {} as any,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app_1',
        chatId: 'chat_1'
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
  });

  it('follows Chat Test metadata across ready streaming and immediately blocks when Round 2 toggles sandbox off', async () => {
    await createChat(true);
    mocks.authSandboxSession.mockImplementation(async () => ({
      ...source,
      uid: source.userId,
      chat: await findOneChatDoc({ chatId: source.chatId })
    }));
    mocks.resolveAppSandboxAvailability.mockImplementation(async ({ appEnabled }) =>
      appEnabled
        ? { available: true }
        : { available: false, reason: SandboxUnavailableReasonEnum.appDisabled }
    );
    const authParams = { req: {} as any, ...source };

    let runtimeAccess: ReturnType<typeof authSandboxRuntimeSession> | undefined;
    await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        workflowStreamResponse: (event: WorkflowResponseItemType) => {
          if (
            event.event === 'sandboxStatus' &&
            typeof event.data === 'object' &&
            event.data !== null &&
            'phase' in event.data &&
            event.data.phase === 'ready'
          ) {
            runtimeAccess = authSandboxRuntimeSession(authParams);
          }
        }
      },
      () =>
        ensureWorkflowSandboxReadyForUse({
          sourceType: source.sourceType,
          sourceId: source.sourceId,
          userId: source.userId,
          prepareRuntime: async () => 'runtime'
        })
    );
    expect(runtimeAccess).toBeDefined();
    await expect(runtimeAccess).resolves.toMatchObject({
      chat: {
        metadata: { [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: true, custom: 'keep' }
      }
    });

    await updateOneChatDoc(
      { chatId: source.chatId },
      {
        $set: { [`metadata.${APP_SANDBOX_ENABLED_CHAT_METADATA_KEY}`]: false }
      }
    );
    await expect(authSandboxRuntimeSession(authParams)).rejects.toThrow('sandbox denied');
  });

  it('keeps root chat sandbox disabled when a child app prepares the shared container', async () => {
    await createChat(false);
    mocks.authSandboxSession.mockImplementation(async () => ({
      ...source,
      uid: source.userId,
      chat: await findOneChatDoc({ chatId: source.chatId })
    }));
    mocks.resolveAppSandboxAvailability.mockImplementation(async ({ appEnabled }) =>
      appEnabled
        ? { available: true }
        : { available: false, reason: SandboxUnavailableReasonEnum.appDisabled }
    );
    const workflowStreamResponse = vi.fn();

    const runtime = await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        workflowStreamResponse
      },
      () =>
        ensureWorkflowSandboxReadyForUse({
          sourceType: source.sourceType,
          sourceId: source.sourceId,
          userId: source.userId,
          isChildApp: true,
          prepareRuntime: async () => 'shared-runtime'
        })
    );

    expect(runtime).toBe('shared-runtime');
    expect(workflowStreamResponse).not.toHaveBeenCalled();
    await expect(authSandboxRuntimeSession({ req: {} as any, ...source })).rejects.toThrow(
      'sandbox denied'
    );
  });
});
