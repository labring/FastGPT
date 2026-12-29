import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import { AppReadSchema, type AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import type { ChatRepository } from '@fastgpt/dal/db/repos/chat/repo.type';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { APP_SANDBOX_ENABLED_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum, VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { SecretMaskedValue } from '@fastgpt/global/common/secret/constants';
import { getSecretCipherValue } from '@fastgpt/global/common/secret/utils';
import { decryptSecret, encryptSecret } from '@fastgpt/service/common/secret/aes256gcm';
import * as appVersionController from '@fastgpt/service/core/app/version/controller';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  authApp: vi.fn(),
  createWorkflowResourceContext: vi.fn(),
  dispatchWorkFlow: vi.fn(),
  getIpFromRequest: vi.fn(),
  prepareAppWorkflowResources: vi.fn(),
  sseErrRes: vi.fn(),
  chatRepoOverrides: {
    findVariablesBySourceChatId: vi.fn<ChatRepository['findVariablesBySourceChatId']>(
      async () => null
    ),
    findAuthCheckBySourceChatId: vi.fn<ChatRepository['findAuthCheckBySourceChatId']>(
      async () => null
    )
  } satisfies Partial<ChatRepository>,
  appRepoOverrides: {
    findById: vi.fn<AppRepository['findById']>()
  } satisfies Partial<AppRepository>
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authApp: mocks.authApp
}));

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: mocks.dispatchWorkFlow
}));

vi.mock('@fastgpt/service/core/workflow/dispatch/context/resource', () => ({
  createWorkflowResourceContext: mocks.createWorkflowResourceContext
}));

vi.mock('@fastgpt/service/core/app/resource/service', () => ({
  prepareAppWorkflowResources: mocks.prepareAppWorkflowResources
}));

vi.mock('@fastgpt/service/common/response', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/response')>()),
  sseErrRes: mocks.sseErrRes
}));

vi.mock('@fastgpt/service/common/geo', () => ({
  getIpFromRequest: mocks.getIpFromRequest
}));

vi.mock('@fastgpt/service/common/api/frequencyLimit', () => ({
  LimitTypeEnum: { chat: 'chat' },
  teamFrequencyLimit: vi.fn().mockResolvedValue(true)
}));

vi.mock('@fastgpt/service/common/middle/tracks/utils', () => ({
  pushTrack: { teamChatQPM: vi.fn() }
}));

vi.mock('@fastgpt/service/common/middle/i18n', () => ({
  getLocale: () => 'zh-CN'
}));

vi.mock('@fastgpt/service/core/workflow/utils/fileLimits', () => ({
  prepareWorkflowFileQuery: vi.fn().mockResolvedValue({
    query: [{ type: 'text', text: { content: 'hi' } }],
    maxFileAmount: 5,
    maxBytesPerFile: 1024
  })
}));

vi.mock('@fastgpt/service/core/workflow/dispatch/context/streamResponse', () => ({
  createWorkflowStreamResponseContext: vi.fn().mockResolvedValue({
    responseWrite: vi.fn(),
    writeStreamError: vi.fn(),
    flushResume: vi.fn()
  })
}));

vi.mock('@fastgpt/service/core/chat/controller', () => ({
  getChatItems: vi.fn().mockResolvedValue({ histories: [] })
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  const withChat = createDalRepoContainerMock({
    actual,
    tokenName: 'ChatRepository',
    overrides: mocks.chatRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withChat,
    tokenName: 'AppRepository',
    overrides: mocks.appRepoOverrides
  });
});

vi.mock('@fastgpt/service/core/chat/saveChat', () => ({
  failChatRound: vi.fn(),
  finalizeChatRound: vi.fn(),
  updateInteractiveChat: vi.fn()
}));

vi.mock('@fastgpt/service/core/chat/utils/prepare', () => ({
  preChatRound: vi.fn().mockResolvedValue({
    chatId: 'chat-id',
    responseChatItemId: 'resp-id',
    generationToken: 'tok',
    shouldPersistChatRound: true,
    shouldFinalizePreparedRound: true,
    releaseGenerationLease: vi.fn()
  })
}));

vi.mock('@fastgpt/service/support/user/team/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/user/team/utils')>()),
  getRunningUserInfoByTmbId: vi.fn().mockResolvedValue({})
}));

import { getChatItems } from '@fastgpt/service/core/chat/controller';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import { finalizeChatRound } from '@fastgpt/service/core/chat/saveChat';
import handler from '@/pages/api/core/chat/chatTest';

const appId = '68ad85a7463006c963799a05';

const buildRequest = (overrides: Record<string, unknown> = {}) => ({
  body: {
    messages: [{ role: 'user', content: 'hello' }],
    nodes: [],
    edges: [],
    chatConfig: {},
    appId,
    appName: 'test-app',
    chatId: 'chat-id',
    ...overrides
  },
  headers: {}
});

describe('chatTest API permission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getIpFromRequest.mockReturnValue('127.0.0.1');
    mocks.authApp.mockRejectedValue(new Error('permission denied'));
  });

  it('requires write permission before executing request-provided workflow nodes', async () => {
    const res = {
      status: vi.fn().mockReturnThis(),
      end: vi.fn()
    };

    await handler(buildRequest() as any, res as any);

    expect(mocks.authApp).toHaveBeenCalledWith(
      expect.objectContaining({ appId, per: WritePermissionVal })
    );
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
  });

  it('rejects non-test, cross-member, or cross-team chatId before reading history or variables', async () => {
    const app = AppReadSchema.parse({
      _id: appId,
      name: 'test-app',
      type: AppTypeEnum.workflow,
      teamId: '68ad85a7463006c963799a01',
      tmbId: '68ad85a7463006c963799a02'
    });
    mocks.authApp.mockResolvedValue({
      app,
      teamId: app.teamId,
      tmbId: app.tmbId,
      isRoot: false
    });

    for (const existingChat of [
      {
        _id: 'chat-doc-1',
        teamId: app.teamId,
        tmbId: app.tmbId,
        source: 'share',
        publishSource: { type: 'share' }
      },
      {
        _id: 'chat-doc-2',
        teamId: app.teamId,
        tmbId: app.tmbId,
        source: 'online',
        publishSource: { type: 'online' }
      },
      {
        _id: 'chat-doc-3',
        teamId: app.teamId,
        tmbId: '68ad85a7463006c963799a99',
        source: 'test',
        publishSource: { type: 'test' }
      },
      {
        _id: 'chat-doc-4',
        teamId: '68ad85a7463006c963799a88',
        tmbId: app.tmbId,
        source: 'test',
        publishSource: { type: 'test' }
      }
    ]) {
      vi.mocked(getChatItems).mockClear();
      mocks.chatRepoOverrides.findVariablesBySourceChatId.mockClear();
      mocks.dispatchWorkFlow.mockClear();
      mocks.chatRepoOverrides.findAuthCheckBySourceChatId.mockResolvedValueOnce(
        existingChat as Awaited<ReturnType<ChatRepository['findAuthCheckBySourceChatId']>>
      );
      const statusSpy = vi.fn();
      const jsonSpy = vi.fn();
      const req = Object.assign(new IncomingMessage(new Socket()), {
        query: {},
        cookies: {},
        env: {},
        ...buildRequest({ chatId: 'victim-chat-id' })
      });
      const res = Object.assign(new ServerResponse(new IncomingMessage(new Socket())), {
        send: vi.fn().mockReturnThis(),
        json: jsonSpy.mockReturnThis(),
        status: statusSpy.mockReturnThis(),
        redirect: vi.fn().mockReturnThis(),
        setDraftMode: vi.fn().mockReturnThis(),
        setPreviewData: vi.fn().mockReturnThis(),
        clearPreviewData: vi.fn().mockReturnThis(),
        revalidate: vi.fn(async () => undefined)
      });

      await handler(req, res);

      expect(statusSpy).toHaveBeenCalledWith(403);
      expect(getChatItems).not.toHaveBeenCalled();
      expect(mocks.chatRepoOverrides.findVariablesBySourceChatId).not.toHaveBeenCalled();
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    }
  });

  it('passes appSandboxEnabled into preChatRound before dispatchWorkFlow across Round 1 ON and Round 2 OFF', async () => {
    const app = AppReadSchema.parse({
      _id: appId,
      name: 'test-app',
      type: AppTypeEnum.workflow,
      teamId: '68ad85a7463006c963799a01',
      tmbId: '68ad85a7463006c963799a02'
    });
    mocks.appRepoOverrides.findById.mockResolvedValue(app);
    mocks.authApp.mockResolvedValue({
      app,
      teamId: app.teamId,
      tmbId: app.tmbId,
      isRoot: false
    });
    mocks.prepareAppWorkflowResources.mockResolvedValue([]);
    mocks.dispatchWorkFlow.mockResolvedValue({
      assistantResponses: [],
      system_memories: {},
      newVariables: {},
      durationSeconds: 1,
      customFeedbacks: [],
      workflowRuntimeSummary: {}
    });
    const res = { status: vi.fn().mockReturnThis(), end: vi.fn() };
    const agentNode = (value: boolean) => ({
      nodeId: 'a1',
      name: 'a1',
      flowNodeType: FlowNodeTypeEnum.agent,
      outputs: [],
      inputs: [
        {
          key: NodeInputKeyEnum.useAgentSandbox,
          label: '',
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          value
        }
      ]
    });

    vi.mocked(getChatItems).mockResolvedValue({
      histories: [
        {
          dataId: 'ai-stale-1',
          obj: ChatRoleEnum.AI,
          value: [
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'int-expired-chat-test',
                status: 'expired',
                params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
              }
            }
          ]
        }
      ],
      total: 1
    } as any);

    await handler(buildRequest({ nodes: [agentNode(true)] }) as any, res as any);
    expect(preChatRound).toHaveBeenLastCalledWith(
      expect.objectContaining({ chatId: 'chat-id', appSandboxEnabled: true })
    );
    expect(vi.mocked(preChatRound).mock.invocationCallOrder[0]).toBeLessThan(
      mocks.dispatchWorkFlow.mock.invocationCallOrder[0]
    );
    expect(
      mocks.dispatchWorkFlow.mock.calls[0]?.[0]?.histories?.[0]?.value?.[0]?.interactive?.status
    ).toBe('expired');

    await handler(buildRequest({ nodes: [agentNode(false)] }) as any, res as any);
    expect(preChatRound).toHaveBeenLastCalledWith(
      expect.objectContaining({ chatId: 'chat-id', appSandboxEnabled: false })
    );
    expect(finalizeChatRound).toHaveBeenLastCalledWith(
      expect.objectContaining({
        systemMetadata: expect.objectContaining({ [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: false })
      })
    );
  });

  it('preserves password global variable defaultValue on first-turn chatTest and rejects raw ciphertext via key or label', async () => {
    const app = AppReadSchema.parse({
      _id: appId,
      name: 'test-app',
      type: AppTypeEnum.workflow,
      teamId: '68ad85a7463006c963799a01',
      tmbId: '68ad85a7463006c963799a02'
    });
    const defaultCipher = encryptSecret('DRAFT-DEFAULT-PWD');
    const stolenCipher = encryptSecret('STOLEN-CIPHER');
    mocks.appRepoOverrides.findById.mockResolvedValue(app);
    mocks.authApp.mockResolvedValue({
      app,
      teamId: app.teamId,
      tmbId: app.tmbId,
      isRoot: false
    });
    mocks.prepareAppWorkflowResources.mockResolvedValue([]);
    mocks.chatRepoOverrides.findVariablesBySourceChatId.mockResolvedValue(null);
    mocks.dispatchWorkFlow.mockResolvedValue({
      assistantResponses: [],
      system_memories: {},
      newVariables: {},
      durationSeconds: 1,
      customFeedbacks: [],
      workflowRuntimeSummary: {}
    });

    const draftSpy = vi.spyOn(appVersionController, 'getAppDraftWorkflow').mockResolvedValue({
      versionId: 'draft-v1',
      nodes: [],
      edges: [],
      resources: [],
      referenceSnapshots: [],
      chatConfig: {
        variables: [
          {
            key: 'apiKey',
            label: 'API Secret',
            description: '',
            type: VariableInputEnum.password,
            defaultValue: { secret: defaultCipher }
          }
        ]
      }
    });

    try {
      const maskedChatConfig = {
        variables: [
          {
            id: 'pwd-var-1',
            key: 'apiKey',
            label: 'API Secret',
            description: '',
            type: VariableInputEnum.password,
            defaultValue: { secret: SecretMaskedValue }
          }
        ]
      };

      // 1. 首轮调试（chatDetail 为 null）：前端提交脱敏占位时须保留草稿默认值，不可清为空
      const okCtx = createNextHttpContext({
        body: buildRequest({
          chatConfig: maskedChatConfig,
          variables: { apiKey: { secret: SecretMaskedValue } }
        }).body
      });
      await handler(okCtx.req, okCtx.res);
      expect(mocks.sseErrRes).not.toHaveBeenCalled();
      const dispatchedVars = mocks.dispatchWorkFlow.mock.calls.at(-1)?.[0]?.variables as Record<
        string,
        unknown
      >;
      expect(decryptSecret(getSecretCipherValue(dispatchedVars?.apiKey))).toBe('DRAFT-DEFAULT-PWD');

      // 2. 显式清空（{ value: '' }）不回填默认值
      const clearCtx = createNextHttpContext({
        body: buildRequest({
          chatConfig: maskedChatConfig,
          variables: { apiKey: { value: '' } }
        }).body
      });
      await handler(clearCtx.req, clearCtx.res);
      const clearedVars = mocks.dispatchWorkFlow.mock.calls.at(-1)?.[0]?.variables as Record<
        string,
        unknown
      >;
      expect(clearedVars?.apiKey).toEqual({ value: '' });

      // 3. 通过 label 别名或 key 提交真实密文一律拒绝，不触发工作流执行
      mocks.dispatchWorkFlow.mockClear();
      mocks.sseErrRes.mockClear();
      const rejectCtx = createNextHttpContext({
        body: buildRequest({
          chatConfig: maskedChatConfig,
          variables: { 'API Secret': { secret: stolenCipher } }
        }).body
      });
      await handler(rejectCtx.req, rejectCtx.res);
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
      expect(mocks.sseErrRes).toHaveBeenCalledOnce();
    } finally {
      draftSpy.mockRestore();
    }
  });
});
