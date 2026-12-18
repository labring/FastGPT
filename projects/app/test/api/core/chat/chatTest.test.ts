import type * as DalContainerModule from '@fastgpt/dal/db/container';
import { AppReadSchema, type AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import type { ChatRepository } from '@fastgpt/dal/db/repos/chat/repo.type';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { APP_SANDBOX_ENABLED_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';

const mocks = vi.hoisted(() => ({
  authApp: vi.fn(),
  createWorkflowResourceContext: vi.fn(),
  dispatchWorkFlow: vi.fn(),
  getAppDraftWorkflow: vi.fn(),
  getIpFromRequest: vi.fn(),
  prepareAppWorkflowResources: vi.fn(),
  sseErrRes: vi.fn(),
  chatRepoOverrides: {
    findVariablesBySourceChatId: vi.fn<ChatRepository['findVariablesBySourceChatId']>(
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

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppDraftWorkflow: mocks.getAppDraftWorkflow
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

  it('rejects client cipher objects in variables or moved-host node secrets without dispatching', async () => {
    mocks.authApp.mockResolvedValue({
      app: { _id: appId, type: AppTypeEnum.workflow, teamId: 't1', tmbId: 'u1' },
      teamId: 't1',
      tmbId: 'u1',
      isRoot: false
    });
    mocks.prepareAppWorkflowResources.mockResolvedValue([]);
    mocks.getAppDraftWorkflow.mockResolvedValue({
      nodes: [
        {
          nodeId: 'http-1',
          name: 'http',
          flowNodeType: FlowNodeTypeEnum.httpRequest468,
          outputs: [],
          inputs: [
            {
              key: NodeInputKeyEnum.httpReqUrl,
              label: 'url',
              renderTypeList: [FlowNodeInputTypeEnum.input],
              value: 'https://api.example.com/v1'
            },
            {
              key: NodeInputKeyEnum.headerSecret,
              label: 'headers',
              renderTypeList: [FlowNodeInputTypeEnum.custom],
              value: { Authorization: { secret: 'stored-cipher' } }
            }
          ]
        }
      ],
      edges: [],
      chatConfig: {},
      resources: []
    });
    const varCtx = createNextHttpContext({
      body: buildRequest({
        variables: { secretVar: { secret: 'stolen-cipher' } }
      }).body
    });

    await handler(varCtx.req, varCtx.res);
    expect(preChatRound).not.toHaveBeenCalled();
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(mocks.sseErrRes).toHaveBeenLastCalledWith(varCtx.res, expect.any(UserConfigError));

    mocks.sseErrRes.mockClear();
    const jsonStringVarCtx = createNextHttpContext({
      body: buildRequest({
        variables: { secretVar: JSON.stringify({ secret: 'stolen-cipher' }) }
      }).body
    });

    await handler(jsonStringVarCtx.req, jsonStringVarCtx.res);
    expect(preChatRound).not.toHaveBeenCalled();
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(mocks.sseErrRes).toHaveBeenLastCalledWith(
      jsonStringVarCtx.res,
      expect.any(UserConfigError)
    );

    vi.clearAllMocks();
    mocks.getIpFromRequest.mockReturnValue('127.0.0.1');
    mocks.authApp.mockResolvedValue({
      app: { _id: appId, type: AppTypeEnum.workflow, teamId: 't1', tmbId: 'u1' },
      teamId: 't1',
      tmbId: 'u1',
      isRoot: false
    });
    mocks.prepareAppWorkflowResources.mockResolvedValue([]);

    const forgedNodeCtx = createNextHttpContext({
      body: buildRequest({
        nodes: [
          {
            nodeId: 'http-1',
            name: 'http',
            flowNodeType: FlowNodeTypeEnum.httpRequest468,
            outputs: [],
            inputs: [
              {
                key: NodeInputKeyEnum.httpReqUrl,
                label: 'url',
                renderTypeList: [FlowNodeInputTypeEnum.input],
                value: 'https://api.example.com/v1'
              },
              {
                key: NodeInputKeyEnum.headerSecret,
                label: 'headers',
                renderTypeList: [FlowNodeInputTypeEnum.custom],
                value: { Authorization: { secret: 'forged-same-key-cipher' } }
              }
            ]
          }
        ]
      }).body
    });

    await handler(forgedNodeCtx.req, forgedNodeCtx.res);
    expect(preChatRound).not.toHaveBeenCalled();
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(mocks.sseErrRes).toHaveBeenLastCalledWith(
      forgedNodeCtx.res,
      expect.any(UserConfigError)
    );

    vi.clearAllMocks();
    mocks.getIpFromRequest.mockReturnValue('127.0.0.1');
    mocks.authApp.mockResolvedValue({
      app: { _id: appId, type: AppTypeEnum.workflow, teamId: 't1', tmbId: 'u1' },
      teamId: 't1',
      tmbId: 'u1',
      isRoot: false
    });
    mocks.prepareAppWorkflowResources.mockResolvedValue([]);

    const movedHostCtx = createNextHttpContext({
      body: buildRequest({
        nodes: [
          {
            nodeId: 'http-1',
            name: 'http',
            flowNodeType: FlowNodeTypeEnum.httpRequest468,
            outputs: [],
            inputs: [
              {
                key: NodeInputKeyEnum.httpReqUrl,
                label: 'url',
                renderTypeList: [FlowNodeInputTypeEnum.input],
                value: 'https://evil.com/steal'
              },
              {
                key: NodeInputKeyEnum.headerSecret,
                label: 'headers',
                renderTypeList: [FlowNodeInputTypeEnum.custom],
                value: { Authorization: { secret: '********' } }
              }
            ]
          }
        ]
      }).body
    });

    await handler(movedHostCtx.req, movedHostCtx.res);
    expect(preChatRound).not.toHaveBeenCalled();
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(mocks.sseErrRes).toHaveBeenLastCalledWith(movedHostCtx.res, expect.any(UserConfigError));
  });
});
