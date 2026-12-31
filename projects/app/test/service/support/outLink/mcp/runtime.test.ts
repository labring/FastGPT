import { createServer, type Server as HttpServer, type RequestListener } from 'node:http';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { apiResolver } from 'next/dist/server/api-utils/node/api-resolver';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { McpAuthProxyHeader } from '@fastgpt/global/support/mcp/type';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import {
  TeamMemberCollectionName,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { OutLinkLimitError } from '@fastgpt/global/support/outLink/error';
import { OutLinkPath } from '@fastgpt/global/openapi/support/outLink';
import { OutLinkMcpStreamableErrorSchema } from '@fastgpt/global/openapi/support/outLink/api';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
import { getCurrentRequestOrigins } from '@fastgpt/service/common/http/requestContext';
import { getCurrentSandboxPreviewMode } from '@fastgpt/service/core/ai/sandbox/application/preview';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { WorkflowVariableState } from '@fastgpt/service/core/workflow/dispatch/context/variables';
import { getWorkflowNodeRunParams } from '@fastgpt/service/core/workflow/dispatch/utils/runtime';

// SDK 协议测试使用真实的 NextAPI 包装器和 HTTP 响应出口。
vi.unmock('@fastgpt/service/common/http/entry');
vi.unmock('@fastgpt/service/common/response');
vi.unmock('@fastgpt/service/common/logger');

const mocks = vi.hoisted(() => ({
  loadOutlinkProviderConfig: vi.fn(),
  existsActiveTeam: vi.fn(),
  findActiveOrPendingLeaveUserId: vi.fn(),
  assertCancellation: vi.fn(),
  findActiveAppById: vi.fn(),
  getAppLatestVersion: vi.fn(),
  isProVersion: vi.fn(),
  authOutLinkLimit: vi.fn(),
  authAppByTmbId: vi.fn(),
  assertTeamFrequencyLimit: vi.fn(),
  prepareWorkflowFileQuery: vi.fn(),
  preChatRound: vi.fn(),
  getRunningUserInfoByTmbId: vi.fn(),
  createWorkflowResourceContext: vi.fn(),
  dispatchWorkFlow: vi.fn(),
  finalizeChatRound: vi.fn(),
  failChatRound: vi.fn(),
  addOutLinkUsage: vi.fn(),
  backend: { origin: '' }
}));

vi.mock('@fastgpt/service/support/permission/publish/authLink', () => ({
  loadOutlinkProviderConfig: mocks.loadOutlinkProviderConfig
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withTeam = createDalRepoContainerMock({
    actual,
    tokenName: 'TeamRepository',
    overrides: { existsActiveById: mocks.existsActiveTeam }
  });
  const withTeamMember = createDalRepoContainerMock({
    actual: withTeam,
    tokenName: 'TeamMemberRepository',
    overrides: { findActiveOrPendingLeaveUserId: mocks.findActiveOrPendingLeaveUserId }
  });
  return createDalRepoContainerMock({
    actual: withTeamMember,
    tokenName: 'AppRepository',
    overrides: { findActiveById: mocks.findActiveAppById }
  });
});
vi.mock('@fastgpt/service/support/user/account/cancellation/guard', () => ({
  assertCancellation: mocks.assertCancellation
}));
vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: mocks.getAppLatestVersion
}));
vi.mock('@fastgpt/service/common/system/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/system/constants')>()),
  isProVersion: mocks.isProVersion
}));
vi.mock('@fastgpt/service/support/outLink/runtime/auth', () => ({
  authOutLinkLimit: mocks.authOutLinkLimit
}));
vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authAppByTmbId: mocks.authAppByTmbId
}));
vi.mock('@fastgpt/service/common/api/frequencyLimit', () => ({
  LimitTypeEnum: { chat: 'chat' },
  assertTeamFrequencyLimit: mocks.assertTeamFrequencyLimit
}));
vi.mock('@fastgpt/service/core/workflow/utils/fileLimits', () => ({
  prepareWorkflowFileQuery: mocks.prepareWorkflowFileQuery
}));
vi.mock('@fastgpt/service/core/chat/utils/prepare', () => ({
  preChatRound: mocks.preChatRound
}));
vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getRunningUserInfoByTmbId: mocks.getRunningUserInfoByTmbId
}));
vi.mock('@fastgpt/service/core/workflow/dispatch/context/resource', () => ({
  createWorkflowResourceContext: mocks.createWorkflowResourceContext
}));
vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: mocks.dispatchWorkFlow
}));
vi.mock('@fastgpt/service/core/chat/saveChat', () => ({
  finalizeChatRound: mocks.finalizeChatRound,
  failChatRound: mocks.failChatRound
}));
vi.mock('@fastgpt/service/support/outLink/tools', () => ({
  addOutLinkUsage: mocks.addOutLinkUsage
}));
vi.mock('../../../../../../mcp_server/src/env', () => ({
  mcpServerEnv: {
    get FASTGPT_ENDPOINT() {
      return mocks.backend.origin;
    }
  }
}));

import { callOutLinkMcpTool, getOutLinkMcpTools } from '@/service/support/outLink/mcp/runtime';
import streamableMcp from '@/pages/api/mcp/outLink/[shareId]/mcp';
import toolList from '@/pages/api/support/outLink/mcp/toolList';
import toolCall from '@/pages/api/support/outLink/mcp/toolCall';
import { getOutLinkMcpSseUrl, stringifyMcpClientConfig } from '@/web/support/mcp/utils';
import { outLinkMcpRouter } from '../../../../../../mcp_server/src/outLink';

const listen = async (server: HttpServer) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP test server');
  return `http://127.0.0.1:${address.port}`;
};

const closeServer = (server: HttpServer) => {
  server.closeAllConnections();
  return new Promise<void>((resolve) => server.close(() => resolve()));
};

const mockOutLink = {
  _id: '68ad85a7463006c963799a10',
  shareId: 'abcdef0123456789abcdefgh',
  teamId: '68ad85a7463006c963799a01',
  tmbId: '68ad85a7463006c963799a02',
  appId: '68ad85a7463006c963799a03',
  type: PublishChannelEnum.mcp,
  name: 'Support MCP',
  showCite: false,
  limit: {
    QPM: 60,
    maxUsagePoints: 1000,
    hookUrl: 'https://should-be-ignored.example.com'
  },
  app: {
    toolName: 'support_ask',
    description: 'Ask support assistant'
  }
};

const mockApp = {
  _id: '68ad85a7463006c963799a03',
  teamId: '68ad85a7463006c963799a01',
  tmbId: '68ad85a7463006c963799a02',
  name: 'Support App',
  type: AppTypeEnum.simple
};

const publishedVersion = {
  versionId: 'v1',
  nodes: [
    { nodeId: 'start', flowNodeType: FlowNodeTypeEnum.workflowStart, inputs: [], outputs: [] }
  ],
  edges: [],
  chatConfig: {},
  resources: [],
  referenceSnapshots: []
};

const workflowResult = {
  flowUsages: [{ totalPoints: 12 }, { totalPoints: 8 }],
  assistantResponses: [{ text: { content: 'Answer[68ad85a7463006c963799a01](CITE)' } }],
  newVariables: {},
  durationSeconds: 1.2,
  system_memories: undefined,
  workflowRuntimeSummary: {}
};

describe('OutLink single-app MCP runtime', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadOutlinkProviderConfig.mockResolvedValue(mockOutLink);
    mocks.existsActiveTeam.mockResolvedValue(true);
    mocks.findActiveOrPendingLeaveUserId.mockResolvedValue({
      _id: mockOutLink.tmbId,
      userId: 'user-1'
    });
    mocks.assertCancellation.mockResolvedValue(undefined);
    mocks.findActiveAppById.mockResolvedValue(mockApp);
    mocks.getAppLatestVersion.mockResolvedValue(publishedVersion);
    mocks.isProVersion.mockReturnValue(true);
    mocks.authOutLinkLimit.mockResolvedValue({ uid: mockOutLink.shareId });
    mocks.authAppByTmbId.mockResolvedValue({ app: mockApp });
    mocks.assertTeamFrequencyLimit.mockResolvedValue(undefined);
    mocks.prepareWorkflowFileQuery.mockImplementation(async ({ query }) => ({
      query,
      maxFileAmount: 10,
      maxBytesPerFile: 1024
    }));
    mocks.preChatRound.mockResolvedValue({
      stopped: false,
      chatId: 'chat-1',
      responseChatItemId: 'item-1',
      publishSource: { type: ChatSourceEnum.mcpPublish, id: mockOutLink._id },
      shouldPersistChatRound: true,
      releaseGenerationLease: vi.fn()
    });
    mocks.getRunningUserInfoByTmbId.mockResolvedValue({
      teamId: mockOutLink.teamId,
      tmbId: mockOutLink.tmbId
    });
    mocks.createWorkflowResourceContext.mockReturnValue({});
    mocks.dispatchWorkFlow.mockResolvedValue(workflowResult);
    mocks.finalizeChatRound.mockResolvedValue(undefined);
    mocks.failChatRound.mockResolvedValue(undefined);
    mocks.addOutLinkUsage.mockResolvedValue(undefined);
  });

  it('returns single tool schema for the bound app', async () => {
    const tools = await getOutLinkMcpTools('abcdef0123456789abcdefgh');
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      name: 'support_ask',
      description: 'Ask support assistant',
      inputSchema: {
        type: 'object',
        required: ['question']
      }
    });
  });

  it('serializes client configurations with a quoted site name for either transport', () => {
    const systemTitle = 'Support "EU"';
    const urls = [
      `https://example.com/api/mcp/outLink/${mockOutLink.shareId}/mcp`,
      getOutLinkMcpSseUrl('https://example.com/gateway/', mockOutLink.shareId).toString()
    ];
    for (const url of urls) {
      const json = stringifyMcpClientConfig({ systemTitle, id: mockOutLink._id, url });
      expect(JSON.parse(json)).toEqual({
        mcpServers: { [`${systemTitle}-mcp-${mockOutLink._id}`]: { url } }
      });
    }
  });

  it('publishes and validates only public variables while keeping internal defaults in the workflow', async () => {
    const variables = [
      {
        key: 'internalValue',
        label: 'Internal value',
        description: '',
        type: VariableInputEnum.internal,
        defaultValue: 'configured internally',
        required: true
      },
      {
        key: 'color',
        label: 'Color',
        description: '',
        type: VariableInputEnum.select,
        valueType: WorkflowIOValueTypeEnum.string,
        list: [
          { value: 'red', label: 'Red' },
          { value: 'blue', label: 'Blue' }
        ]
      },
      {
        key: 'colors',
        label: 'Colors',
        description: '',
        type: VariableInputEnum.multipleSelect,
        valueType: WorkflowIOValueTypeEnum.arrayString,
        enums: [
          { value: 'red', label: 'Red' },
          { value: 'blue', label: 'Blue' }
        ]
      }
    ];
    const chatConfig = { variables };
    mocks.getAppLatestVersion.mockResolvedValue({ ...publishedVersion, chatConfig });
    const [tool] = await getOutLinkMcpTools(mockOutLink.shareId);

    expect(tool.inputSchema.properties).not.toHaveProperty('internalValue');
    expect(tool.inputSchema.required).toEqual(['question']);
    expect(tool.inputSchema.properties).toMatchObject({
      color: { type: 'string', enum: ['red', 'blue'] },
      colors: { type: 'array', items: { type: 'string', enum: ['red', 'blue'] } }
    });

    const call = (inputs: Record<string, unknown>) =>
      callOutLinkMcpTool({
        shareId: mockOutLink.shareId,
        toolName: mockOutLink.app.toolName,
        inputs: { question: 'hello', ...inputs }
      });

    for (const inputs of [
      { internalValue: 'caller value' },
      { color: 'green' },
      { colors: ['green'] }
    ]) {
      await expect(call(inputs)).rejects.toBe(CommonErrEnum.invalidParams);
    }
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    await expect(call({ color: 'red', colors: ['blue'] })).resolves.toBe('Answer');
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        chatConfig,
        variables: { color: 'red', colors: ['blue'] }
      })
    );
  });

  it('preserves published workflow tool values from schema validation to dispatch', async () => {
    const workflowTool = { ...mockApp, type: AppTypeEnum.workflowTool };
    const anyInputs = {
      numberText: '123',
      booleanText: 'false',
      objectText: '{"status":"ready"}',
      nullText: 'null',
      nullValue: null
    };
    const storedValue = 'configured default';
    const defaultValue = 'declared default';
    mocks.findActiveAppById.mockResolvedValue(workflowTool);
    mocks.authAppByTmbId.mockResolvedValue({ app: workflowTool });
    mocks.getAppLatestVersion.mockResolvedValue({
      ...publishedVersion,
      nodes: [
        {
          nodeId: 'input',
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          inputs: [
            {
              key: 'colors',
              label: 'Colors',
              renderTypeList: [FlowNodeInputTypeEnum.multipleSelect],
              valueType: WorkflowIOValueTypeEnum.arrayString,
              list: [{ value: '1', label: 'First' }]
            },
            ...[...Object.keys(anyInputs), 'omittedValue'].map((key) => ({
              key,
              label: key,
              renderTypeList: [FlowNodeInputTypeEnum.JSONEditor],
              valueType: WorkflowIOValueTypeEnum.any,
              value: storedValue,
              defaultValue
            })),
            {
              key: 'omittedDefault',
              label: 'Omitted default',
              renderTypeList: [FlowNodeInputTypeEnum.JSONEditor],
              valueType: WorkflowIOValueTypeEnum.any,
              defaultValue
            }
          ],
          outputs: []
        }
      ]
    });

    const [tool] = await getOutLinkMcpTools(mockOutLink.shareId);
    expect(tool.inputSchema.properties).toMatchObject({
      colors: { type: 'array', items: { type: 'string', enum: ['1'] } }
    });

    await callOutLinkMcpTool({
      shareId: mockOutLink.shareId,
      toolName: mockOutLink.app.toolName,
      inputs: { colors: ['1'], ...anyInputs }
    });

    const dispatched = vi.mocked(dispatchWorkFlow).mock.lastCall?.[0];
    if (!dispatched) throw new Error('Expected workflow dispatch');
    const [node] = dispatched.runtimeNodes;
    const variableState = await WorkflowVariableState.create({
      runningAppInfo: dispatched.runningAppInfo,
      uid: dispatched.uid,
      chatId: dispatched.chatId,
      timezone: 'UTC'
    });

    expect(getWorkflowNodeRunParams({ node, runtimeNodesMap: new Map(), variableState })).toEqual({
      colors: ['1'],
      ...anyInputs,
      omittedValue: storedValue,
      omittedDefault: defaultValue
    });
  });

  it.each(['canSelectAudio', 'canSelectVideo', 'canSelectCustomFileExtension'] as const)(
    'lists and accepts attachments when only %s is enabled',
    async (mode) => {
      mocks.getAppLatestVersion.mockResolvedValue({
        ...publishedVersion,
        chatConfig: { fileSelectConfig: { [mode]: true } }
      });
      const [tool] = await getOutLinkMcpTools(mockOutLink.shareId);
      expect(tool.inputSchema.properties).toHaveProperty('fileUrlList');
      await expect(
        callOutLinkMcpTool({
          shareId: mockOutLink.shareId,
          toolName: mockOutLink.app.toolName,
          inputs: { question: 'hello', fileUrlList: ['https://example.com/attachment'] }
        })
      ).resolves.toBe('Answer');
    }
  );

  it('rejects when bound app is deleted or unsupported type', async () => {
    mocks.findActiveAppById.mockResolvedValueOnce(null);

    await expect(getOutLinkMcpTools('abcdef0123456789abcdefgh')).rejects.toBe(
      OutLinkErrEnum.linkUnInvalid
    );
  });

  it('calls tool with mcpPublish sources, strips hookUrl during limit check, and records outLink usage', async () => {
    mocks.loadOutlinkProviderConfig.mockResolvedValueOnce({ ...mockOutLink, showCite: true });
    const result = await callOutLinkMcpTool({
      shareId: 'abcdef0123456789abcdefgh',
      toolName: 'support_ask',
      inputs: { question: 'hello' }
    });

    expect(result).toBe('Answer');
    expect(mocks.authOutLinkLimit).toHaveBeenCalledWith(
      expect.objectContaining({
        outLink: expect.objectContaining({
          limit: {
            QPM: 60,
            maxUsagePoints: 1000
          }
        }),
        outLinkUid: mockOutLink._id,
        question: ''
      })
    );
    expect(mocks.preChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        source: ChatSourceEnum.mcpPublish,
        publishSource: { type: ChatSourceEnum.mcpPublish, id: mockOutLink._id },
        sourceName: 'Support MCP',
        resolveInteractiveCheckpoint: false
      })
    );
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        usageSource: UsageSourceEnum.mcpPublish,
        runningUserInfo: expect.objectContaining({ hasVerifiedMember: false })
      })
    );
    expect(mocks.addOutLinkUsage).toHaveBeenCalledWith({
      shareId: 'abcdef0123456789abcdefgh',
      totalPoints: 20
    });
  });

  it('rejects mismatched toolName before executing workflow', async () => {
    await expect(
      callOutLinkMcpTool({
        shareId: 'abcdef0123456789abcdefgh',
        toolName: 'wrong_tool',
        inputs: { question: 'hello' }
      })
    ).rejects.toBe(CommonErrEnum.missingParams);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
  });

  it.each([
    { question: 42 },
    { question: 'hello', fileUrlList: ['https://example.com/report'] },
    {}
  ])(
    'rejects arguments outside the published schema before consuming quota: %j',
    async (inputs) => {
      await expect(
        callOutLinkMcpTool({
          shareId: mockOutLink.shareId,
          toolName: mockOutLink.app.toolName,
          inputs
        })
      ).rejects.toBe(CommonErrEnum.invalidParams);
      expect(mocks.authOutLinkLimit).not.toHaveBeenCalled();
      expect(mocks.preChatRound).not.toHaveBeenCalled();
      expect(mocks.addOutLinkUsage).not.toHaveBeenCalled();
    }
  );

  describe('published MCP over real HTTP transports', () => {
    const ssePathPrefix = '/gateway';
    const protocols = ['streamable', 'sse'] as const;
    let appServer: HttpServer;
    let sseServer: HttpServer;
    let sseOrigin: string;

    const createTransport = (protocol: (typeof protocols)[number], headers?: HeadersInit) => {
      if (protocol === 'streamable') {
        return new StreamableHTTPClientTransport(
          new URL(`/api/mcp/outLink/${mockOutLink.shareId}/mcp`, mocks.backend.origin),
          { requestInit: { headers } }
        );
      }

      return new SSEClientTransport(
        getOutLinkMcpSseUrl(`${sseOrigin}${ssePathPrefix}`, mockOutLink.shareId),
        {
          eventSourceInit: {
            fetch: (url, init) => {
              const requestHeaders = new Headers(init?.headers);
              new Headers(headers).forEach((value, key) => requestHeaders.set(key, value));
              return fetch(url, { ...init, headers: requestHeaders });
            }
          }
        }
      );
    };

    beforeAll(async () => {
      // 使用 Next 的实际请求解析器和响应出口，保留 SDK 读取和写入的 Node 流。
      appServer = createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const handlers = new Map([
          [`/api/mcp/outLink/${mockOutLink.shareId}/mcp`, streamableMcp],
          ['/api/support/outLink/mcp/toolList', toolList],
          ['/api/support/outLink/mcp/toolCall', toolCall]
        ]);
        const handler = handlers.get(url.pathname);
        if (!handler) {
          res.writeHead(404).end();
          return;
        }

        const query =
          handler === streamableMcp
            ? { shareId: mockOutLink.shareId }
            : Object.fromEntries(url.searchParams);
        await apiResolver(
          req,
          res,
          query,
          { default: handler },
          {
            dev: false,
            previewModeId: '',
            previewModeEncryptionKey: '',
            previewModeSigningKey: ''
          },
          false
        );
      });
      mocks.backend.origin = await listen(appServer);

      // Express 由独立 MCP workspace 持有，测试使用同一版本挂载正式路由。
      const requireFromMcp = createRequire(
        new URL('../../../../../../mcp_server/package.json', import.meta.url)
      );
      const express: () => RequestListener & { use: (router: typeof outLinkMcpRouter) => void } =
        requireFromMcp('express');
      const app = express();
      app.use(outLinkMcpRouter);
      sseServer = createServer((req, res) => {
        // 模拟只在公开前缀下接入，并在转发时剥离该前缀的反向代理。
        if (!req.url?.startsWith(`${ssePathPrefix}/`)) {
          res.writeHead(404).end();
          return;
        }
        req.url = req.url.slice(ssePathPrefix.length);
        app(req, res);
      });
      sseOrigin = await listen(sseServer);
    });

    afterAll(async () => {
      await Promise.all([closeServer(appServer), closeServer(sseServer)]);
    });

    it.each([
      {
        status: 400,
        accept: 'application/json, text/event-stream',
        contentType: 'application/json',
        body: null
      },
      {
        status: 406,
        accept: 'application/json',
        contentType: 'application/json',
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }
      },
      {
        status: 415,
        accept: 'application/json, text/event-stream',
        contentType: 'text/plain',
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }
      }
    ])(
      'documents the Streamable HTTP $status response',
      async ({ status, accept, contentType, body }) => {
        const response = await fetch(
          new URL(`/api/mcp/outLink/${mockOutLink.shareId}/mcp`, mocks.backend.origin),
          {
            method: 'POST',
            headers: { accept, 'content-type': contentType },
            body: JSON.stringify(body)
          }
        );
        expect(response.status).toBe(status);
        const documentedResponses = OutLinkPath['/mcp/outLink/{shareId}/mcp'].post?.responses;
        expect(documentedResponses).toHaveProperty(
          [String(status), 'content', 'application/json', 'schema'],
          OutLinkMcpStreamableErrorSchema
        );
        expect(OutLinkMcpStreamableErrorSchema.parse(await response.json()).id).toBeNull();
        expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
      }
    );

    it.each([
      { status: 400, body: '{', message: 'Invalid JSON' },
      { status: 413, body: ' '.repeat(1024 * 1024 + 1), message: 'Body exceeded 1mb limit' }
    ])(
      'documents the Next.js request parser $status response',
      async ({ status, body, message }) => {
        const response = await fetch(
          new URL(`/api/mcp/outLink/${mockOutLink.shareId}/mcp`, mocks.backend.origin),
          { method: 'POST', headers: { 'content-type': 'application/json' }, body }
        );
        expect(response.status).toBe(status);
        expect(await response.text()).toBe(message);
        expect(OutLinkPath['/mcp/outLink/{shareId}/mcp'].post?.responses).toHaveProperty(
          String(status)
        );
        expect(mocks.loadOutlinkProviderConfig).not.toHaveBeenCalled();
      }
    );

    it.each(protocols)('lists and calls an Agent V2 tool over %s', async (protocol) => {
      const agent = { ...mockApp, type: AppTypeEnum.chatAgent };
      mocks.findActiveAppById.mockResolvedValue(agent);
      mocks.authAppByTmbId.mockResolvedValue({ app: agent });
      mocks.getAppLatestVersion.mockResolvedValue({
        ...publishedVersion,
        nodes: [
          ...publishedVersion.nodes,
          { nodeId: 'agent', flowNodeType: FlowNodeTypeEnum.agent, inputs: [], outputs: [] }
        ],
        edges: [
          {
            source: 'start',
            target: 'agent',
            sourceHandle: 'start-source-right',
            targetHandle: 'agent-target-left'
          }
        ]
      });
      const requestOptions = { timeout: 3000 };
      const client = new Client({ name: 'outlink-test', version: '1' });
      const transport = createTransport(protocol);

      try {
        await expect(client.connect(transport, requestOptions)).resolves.toBeUndefined();
        await expect(client.listTools(undefined, requestOptions)).resolves.toMatchObject({
          tools: [{ name: mockOutLink.app.toolName, inputSchema: { required: ['question'] } }]
        });
        await expect(
          client.callTool(
            { name: mockOutLink.app.toolName, arguments: { question: 42 } },
            undefined,
            requestOptions
          )
        ).resolves.toMatchObject({ isError: true });
        expect(mocks.preChatRound).not.toHaveBeenCalled();

        mocks.authOutLinkLimit.mockRejectedValueOnce(new OutLinkLimitError('测试渠道已达上限'));
        const call = { name: mockOutLink.app.toolName, arguments: { question: 'hello' } };
        await expect(client.callTool(call, undefined, requestOptions)).resolves.toMatchObject({
          isError: true,
          content: [{ type: 'text', text: '测试渠道已达上限' }]
        });
        expect(mocks.preChatRound).not.toHaveBeenCalled();

        await expect(client.callTool(call, undefined, requestOptions)).resolves.toMatchObject({
          isError: false,
          content: [{ type: 'text', text: 'Answer' }]
        });
        expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
          expect.objectContaining({
            runtimeNodes: expect.arrayContaining([
              expect.objectContaining({ flowNodeType: FlowNodeTypeEnum.agent })
            ])
          })
        );

        mocks.dispatchWorkFlow.mockResolvedValueOnce({
          ...workflowResult,
          workflowRuntimeSummary: { errorCount: 1 }
        });
        await expect(client.callTool(call, undefined, requestOptions)).resolves.toMatchObject({
          isError: true
        });
        expect(mocks.finalizeChatRound).toHaveBeenCalledTimes(2);
        expect(mocks.addOutLinkUsage).toHaveBeenCalledTimes(2);
        expect(mocks.addOutLinkUsage).toHaveBeenLastCalledWith({
          shareId: mockOutLink.shareId,
          totalPoints: 20
        });
        expect(mocks.failChatRound).not.toHaveBeenCalled();

        mocks.dispatchWorkFlow.mockRejectedValueOnce(new Error('Internal diagnostic'));
        await expect(client.callTool(call, undefined, requestOptions)).resolves.toMatchObject({
          isError: true,
          content: [{ type: 'text', text: 'Internal server error' }]
        });
      } finally {
        await client.close();
      }
    });

    it.each(protocols)(
      'gates MCP proxy calls and uses the proxy member over %s',
      async (protocol) => {
        const { _id: tmbId } = await injectRepo(TeamMemberRepoToken).create({
          data: {
            teamId: mockOutLink.teamId,
            userId: '68ad85a7463006c963799a04',
            status: TeamMemberStatusEnum.active
          }
        });
        const client = new Client({ name: 'outlink-test', version: '1' });
        const transport = createTransport(protocol, { [McpAuthProxyHeader.tmbId]: tmbId });
        const options = { timeout: 3000 };
        const call = { name: mockOutLink.app.toolName, arguments: { question: 'hello' } };

        try {
          await client.connect(transport, options);
          await expect(client.callTool(call, undefined, options)).resolves.toMatchObject({
            isError: true
          });
          expect(mocks.authAppByTmbId).not.toHaveBeenCalled();

          mocks.loadOutlinkProviderConfig.mockResolvedValue({
            ...mockOutLink,
            app: { ...mockOutLink.app, authProxy: true }
          });
          mocks.authAppByTmbId.mockRejectedValueOnce(AppErrEnum.unAuthApp);
          await expect(client.callTool(call, undefined, options)).resolves.toMatchObject({
            isError: true
          });
          expect(mocks.preChatRound).not.toHaveBeenCalled();

          await expect(client.callTool(call, undefined, options)).resolves.toMatchObject({
            isError: false,
            content: [{ type: 'text', text: 'Answer' }]
          });
          expect(mocks.authAppByTmbId).toHaveBeenLastCalledWith({
            tmbId,
            appId: mockOutLink.appId,
            per: ReadPermissionVal
          });
          expect(mocks.getRunningUserInfoByTmbId).toHaveBeenCalledWith(tmbId);
          expect(mocks.preChatRound).toHaveBeenCalledWith(expect.objectContaining({ tmbId }));
          expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
            expect.objectContaining({
              uid: tmbId,
              runningUserInfo: expect.objectContaining({ hasVerifiedMember: false })
            })
          );
        } finally {
          await client.close();
          await connectionMongo.connection
            .collection(TeamMemberCollectionName)
            .deleteOne({ _id: new Types.ObjectId(tmbId) });
        }
      }
    );

    it('propagates HTTP request origins via context from outLink MCP and toolCall routes into dispatchWorkFlow', async () => {
      const config = getTestInstanceConfig();
      const prev = [config.site.publicUrl, config.subservice.agentSandbox.proxy.previewUrl];
      onTestFinished(() => {
        [config.site.publicUrl, config.subservice.agentSandbox.proxy.previewUrl] = prev;
      });
      config.site.publicUrl = 'https://app.example.com';
      config.subservice.agentSandbox.proxy.previewUrl = 'https://outlink-mcp.example.com/sub';

      const observed: Array<{ origins?: readonly string[]; mode: string }> = [];
      mocks.dispatchWorkFlow.mockImplementation(async () => {
        observed.push({
          origins: getCurrentRequestOrigins(),
          mode: getCurrentSandboxPreviewMode()
        });
        return workflowResult;
      });
      const client = new Client({ name: 'outlink-origin-test', version: '1' });
      onTestFinished(() => client.close());
      await client.connect(
        createTransport('streamable', { 'x-forwarded-host': 'outlink-mcp.example.com' }),
        { timeout: 3000 }
      );
      await expect(
        client.callTool(
          { name: mockOutLink.app.toolName, arguments: { question: 'hello' } },
          undefined,
          { timeout: 3000 }
        )
      ).resolves.toMatchObject({ isError: false });

      const response = await fetch(
        new URL('/api/support/outLink/mcp/toolCall', mocks.backend.origin),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-host': 'app.example.com' },
          body: JSON.stringify({
            shareId: mockOutLink.shareId,
            toolName: mockOutLink.app.toolName,
            inputs: { question: 'hello' }
          })
        }
      );
      expect(response.status).toBe(200);
      expect(observed).toEqual([
        { origins: expect.arrayContaining(['http://outlink-mcp.example.com']), mode: 'download' },
        { origins: expect.arrayContaining(['http://app.example.com']), mode: 'preview' }
      ]);
    });

    it('rejects a client configured to send SSE messages to a different publishing link', async () => {
      const client = new Client({ name: 'outlink-test', version: '1' });
      const transport = new SSEClientTransport(
        getOutLinkMcpSseUrl(`${sseOrigin}${ssePathPrefix}`, mockOutLink.shareId),
        {
          fetch: (input, init) => {
            if (init?.method !== 'POST') return fetch(input, init);
            const url = new URL(String(input));
            url.pathname = `${ssePathPrefix}/outLink/xyzdef0123456789abcdefgh/messages`;
            return fetch(url, init);
          }
        }
      );

      try {
        await expect(client.connect(transport)).rejects.toThrow('404');
        expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
      } finally {
        await client.close();
      }
    });
  });
});
