import { chargeLabels, UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import {
  createTestWorkflowFileContext,
  runWithTestWorkflowContext,
  createTestWorkflowDispatch
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  dispatchRunTool as dispatchRunToolWithoutContext,
  parseToolId
} from '@fastgpt/service/core/workflow/dispatch/child/runTool';
const dispatchRunTool = createTestWorkflowDispatch(dispatchRunToolWithoutContext);
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { NodeOutputKeyEnum, VARIABLE_NODE_ID } from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { PluginPermissionEnum } from '@fastgpt/global/sdk/fastgpt-plugin';
import { MCPClient } from '@fastgpt/service/core/app/mcp';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';

const {
  authAppByTmbIdMock,
  getAppVersionByIdMock,
  getHTTPToolListMock,
  getMCPChildrenMock,
  runHTTPToolMock,
  mcpToolCallMock,
  runToolStreamMock,
  getSystemToolRuntimeMock,
  getSystemToolDetailMock,
  resolveSystemToolInputConfigMock,
  withPluginClientIdempotencyKeyMock,
  workflowContextMock,
  mockLogger
} = vi.hoisted(() => ({
  authAppByTmbIdMock: vi.fn(),
  getAppVersionByIdMock: vi.fn(),
  getHTTPToolListMock: vi.fn(),
  getMCPChildrenMock: vi.fn(),
  runHTTPToolMock: vi.fn(),
  mcpToolCallMock: vi.fn(),
  runToolStreamMock: vi.fn(),
  getSystemToolRuntimeMock: vi.fn(),
  getSystemToolDetailMock: vi.fn(),
  resolveSystemToolInputConfigMock: vi.fn(),
  withPluginClientIdempotencyKeyMock: vi.fn((_key: string | undefined, fn: () => unknown) => fn()),
  workflowContextMock: { mcpClientMemory: {} as Record<string, unknown> },
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authAppByTmbId: authAppByTmbIdMock
}));

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppVersionById: getAppVersionByIdMock
}));

vi.mock('@fastgpt/service/core/app/http', () => ({
  getHTTPToolList: getHTTPToolListMock,
  runHTTPTool: runHTTPToolMock
}));

vi.mock('@fastgpt/service/core/app/mcp', () => ({
  assertMCPUrlNotInternal: vi.fn(),
  getMCPChildren: getMCPChildrenMock,
  normalizeLegacyMcpHeaderSecret: (headerSecret: any) => {
    if (!headerSecret || typeof headerSecret !== 'object') return undefined;
    if ('value' in headerSecret || 'secret' in headerSecret || 'ref' in headerSecret) {
      return { Authorization: headerSecret };
    }
    return headerSecret;
  },
  MCPClient: vi.fn(function () {
    return { toolCall: mcpToolCallMock };
  })
}));

vi.mock('@fastgpt/service/common/logger', () => {
  const logCategories = new Proxy({}, { get: () => logCategories });
  return {
    LogCategories: logCategories,
    getLogger: vi.fn(() => mockLogger)
  };
});

vi.mock('@fastgpt/service/common/middle/tracks/utils', () => ({
  pushTrack: {
    runSystemTool: vi.fn()
  }
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin', () => ({
  pluginClient: {
    runToolStream: runToolStreamMock
  },
  withPluginClientIdempotencyKey: withPluginClientIdempotencyKeyMock
}));

vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: vi.fn(() => ({
      getSystemToolRuntime: getSystemToolRuntimeMock,
      getSystemToolDetail: getSystemToolDetailMock
    }))
  }
}));

vi.mock('@fastgpt/service/core/plugin/secret/service', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/plugin/secret/service')>();
  resolveSystemToolInputConfigMock.mockImplementation(actual.resolveSystemToolInputConfig);
  return {
    ...actual,
    resolveSystemToolInputConfig: resolveSystemToolInputConfigMock
  };
});

const createRunToolProps = (
  toolConfig: Record<string, any>,
  params: Record<string, any> = { keyword: 'fastgpt' }
) =>
  ({
    params,
    runningAppInfo: {
      id: 'attacker-app',
      teamId: 'attacker-team',
      tmbId: 'attacker-tmb',
      name: 'Attacker workflow'
    },
    runningUserInfo: {
      username: 'attacker',
      teamName: 'Attacker team',
      memberName: 'Attacker member',
      contact: '',
      teamId: 'attacker-team',
      // 调用者与应用创建者不同；工具引用按当前运行人鉴权。
      tmbId: 'caller-without-toolset-permission'
    },
    variableContext: {
      get: vi.fn()
    },
    node: {
      nodeId: 'tool-node',
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'Tool node',
      avatar: '',
      toolConfig,
      inputs: [],
      outputs: []
    },
    uid: 'uid',
    chatId: 'chat',
    responseChatItemId: 'response',
    usagePush: vi.fn()
  }) as any;

describe('dispatchRunTool runtime toolset auth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    workflowContextMock.mcpClientMemory = {};
    mcpToolCallMock.mockResolvedValue({ ok: true });
    authAppByTmbIdMock.mockResolvedValue({
      app: {
        _id: 'victim-toolset',
        modules: []
      }
    });
    getAppVersionByIdMock.mockImplementation(({ app }: { app?: any }) =>
      Promise.resolve({
        nodes: app?.modules ?? [],
        edges: app?.edges ?? [],
        chatConfig: app?.chatConfig
      })
    );
    getHTTPToolListMock.mockResolvedValue([]);
    getMCPChildrenMock.mockResolvedValue([]);
    getSystemToolRuntimeMock.mockResolvedValue({
      id: 'search',
      version: '1.0.0',
      currentCost: 0,
      systemKeyCost: 0
    });
    getSystemToolDetailMock.mockResolvedValue({ inputSchema: undefined });
    runToolStreamMock.mockResolvedValue({ output: { ok: true } });
  });

  it.each([
    { source: 'mcp', failure: 'id', message: 'Invalid MCP tool id: invalid-id' },
    { source: 'mcp', failure: 'set', message: 'MCP tool set is missing' },
    { source: 'mcp', failure: 'tool', message: 'MCP tool missing not found' },
    { source: 'mcp', failure: 'url', message: 'MCP tool set URL is missing' },
    { source: 'http', failure: 'id', message: 'Invalid HTTP tool id: invalid-id' },
    { source: 'http', failure: 'set', message: 'HTTP tool set not found' },
    { source: 'http', failure: 'tool', message: 'HTTP tool missing not found' }
  ])('reports $source $failure failures as system errors', async ({ source, failure, message }) => {
    const tool = { name: 'available', description: 'Tool', path: '/search', method: 'GET' };
    getAppVersionByIdMock.mockResolvedValue({
      nodes:
        failure === 'set'
          ? []
          : [
              {
                toolConfig: {
                  mcpToolSet: {
                    url: failure === 'url' ? '' : 'https://example.com/mcp',
                    toolList: [tool]
                  },
                  httpToolSet: { baseUrl: 'https://example.com', toolList: [tool] }
                }
              }
            ]
    });
    getMCPChildrenMock.mockResolvedValue([tool]);
    getHTTPToolListMock.mockResolvedValue([tool]);
    const toolId =
      failure === 'id'
        ? 'invalid-id'
        : `${source}-victim-toolset/${failure === 'tool' ? 'missing' : 'available'}`;

    const result = await dispatchRunTool(
      createRunToolProps({ [source === 'mcp' ? 'mcpTool' : 'httpTool']: { toolId } })
    );

    expect(result.rawError).toBeInstanceOf(Error);
    expect(result.rawError).not.toBeInstanceOf(UserConfigError);
    expect(result.rawError).toMatchObject({ name: 'Error', message });
    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBe(message);
    expect(mockLogger.error).toHaveBeenCalledExactlyOnceWith('Tool Run Error', {
      error: result.rawError
    });
    expect(mcpToolCallMock).not.toHaveBeenCalled();
    expect(runHTTPToolMock).not.toHaveBeenCalled();
  });

  it.each(['mcp', 'http'] as const)(
    'executes a %s child authorized by the member outside the snapshot selection',
    async (source) => {
      const tool = {
        name: 'search',
        description: 'Search documents',
        path: '/search',
        method: 'GET',
        inputSchema: { type: 'object', properties: { keyword: { type: 'string' } } },
        requestSchema: { type: 'object', properties: { keyword: { type: 'string' } } }
      };
      getAppVersionByIdMock.mockResolvedValue({
        nodes: [
          {
            toolConfig: {
              [source === 'mcp' ? 'mcpToolSet' : 'httpToolSet']: {
                url: 'https://example.com/mcp',
                baseUrl: 'https://example.com',
                toolList: [tool]
              }
            }
          }
        ]
      });
      getMCPChildrenMock.mockResolvedValue([tool]);
      getHTTPToolListMock.mockResolvedValue([tool]);
      mcpToolCallMock.mockResolvedValue({ ok: true });
      runHTTPToolMock.mockResolvedValue({ data: { ok: true } });
      const resourceContext = {
        isRoot: false,
        resourceMap: new Map([
          [
            'tool:victim-toolset',
            {
              type: 'tool' as const,
              id: 'victim-toolset',
              data: { toolNames: ['staticTool'] }
            }
          ]
        ])
      };
      const props = createRunToolProps({
        [source === 'mcp' ? 'mcpTool' : 'httpTool']: { toolId: `${source}-victim-toolset/search` }
      });

      await runWithTestWorkflowContext(
        {
          checkIsStopping: () => false,
          mcpClientMemory: {},
          fileContext: await createTestWorkflowFileContext(),
          resourceContext
        },
        async () => {
          const result = await dispatchRunTool(props);
          expect(result.error).toBeUndefined();
          const execute = source === 'mcp' ? mcpToolCallMock : runHTTPToolMock;
          expect(execute).toHaveBeenCalledOnce();
          expect(authAppByTmbIdMock).toHaveBeenCalledOnce();

          execute.mockClear();
          authAppByTmbIdMock.mockRejectedValueOnce(AppErrEnum.unAuthApp);
          const denied = await dispatchRunTool(props);
          expect(denied.error?.[NodeOutputKeyEnum.errorText]).toBeTruthy();
          expect(execute).not.toHaveBeenCalled();
        }
      );
    }
  );

  it('keeps the resolved tool ID when the node has no billing name', async () => {
    getSystemToolRuntimeMock.mockResolvedValueOnce({
      id: 'search',
      version: '1.0.0',
      currentCost: 2,
      secretsVal: {}
    });
    const props = createRunToolProps({ systemTool: { toolId: 'systemTool-search' } });
    props.node.name = '';
    await dispatchRunTool(props);
    expect(props.usagePush).toHaveBeenCalledWith([
      {
        moduleName: chargeLabels.toolCall,
        itemType: UsageItemTypeEnum.toolCall,
        toolId: 'search',
        totalPoints: 2
      }
    ]);
  });

  it.each([
    {
      systemInputConfig: { type: SystemToolSecretInputTypeEnum.system, value: {} },
      expectedPoints: 5,
      title: 'system key'
    },
    {
      systemInputConfig: { type: SystemToolSecretInputTypeEnum.manual, value: {} },
      expectedPoints: 2,
      title: 'manual key'
    },
    {
      systemInputConfig: {
        type: SystemToolSecretInputTypeEnum.manual,
        value: {}
      },
      expectedPoints: 2,
      title: 'explicitly unconfigured key (no system key billing)'
    }
  ])(
    'charges call cost and key-dependent cost for $title',
    async ({ systemInputConfig, expectedPoints }) => {
      getSystemToolRuntimeMock.mockResolvedValueOnce({
        id: 'search',
        version: '1.0.0',
        currentCost: 2,
        systemKeyCost: 3,
        secretsVal: {}
      });
      const props = createRunToolProps(
        {
          systemTool: {
            toolId: 'systemTool-search'
          }
        },
        {
          keyword: 'fastgpt',
          system_input_config: systemInputConfig
        }
      );

      await dispatchRunTool(props);

      expect(props.usagePush).toHaveBeenCalledWith([
        {
          moduleName: 'Tool node',
          itemType: UsageItemTypeEnum.toolCall,
          toolId: 'search',
          totalPoints: expectedPoints
        }
      ]);
      expect(pushTrack.runSystemTool).toHaveBeenCalledWith({
        teamId: props.runningUserInfo.teamId,
        tmbId: props.runningUserInfo.tmbId,
        toolId: 'search',
        result: 1,
        usagePoint: expectedPoints,
        msg: ''
      });
    }
  );

  it('returns value to workflow and ordered content to the agent', async () => {
    getSystemToolDetailMock.mockResolvedValueOnce({
      outputSchema: { properties: { summary: { 'x-fastgpt-output-kind': 'model-content' } } }
    });
    runToolStreamMock.mockResolvedValueOnce({
      output: { summary: { value: ['generated'], images: [] } }
    });
    const props = createRunToolProps({ systemTool: { toolId: 'systemTool-search' } });
    const result = await dispatchRunTool({ ...props, isToolCall: true });
    expect(result.data).toEqual({ summary: ['generated'] });
    expect(result[DispatchNodeResponseKeyEnum.toolResponse]).toEqual({
      __fastgptPluginModelContent: true,
      result: { summary: '["generated"]' },
      content: [
        { type: 'text', text: '{}' },
        { type: 'text', text: '["generated"]' }
      ]
    });
  });

  it('should reject HTTP tool execution when running app tmb has no parent toolset permission', async () => {
    authAppByTmbIdMock.mockRejectedValueOnce(new Error('unAuthApp'));

    const result = await dispatchRunTool(
      createRunToolProps({
        httpTool: {
          toolId: 'http-victim-toolset/sandbox_echo'
        }
      })
    );

    expect(authAppByTmbIdMock).toHaveBeenCalledWith({
      tmbId: 'caller-without-toolset-permission',
      appId: 'victim-toolset',
      per: ReadPermissionVal
    });
    expect(runHTTPToolMock).not.toHaveBeenCalled();
    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBeTruthy();
  });

  it('should authorize HTTP parent toolset before loading version and running tool', async () => {
    authAppByTmbIdMock.mockResolvedValueOnce({
      app: {
        _id: 'victim-toolset',
        modules: [
          {
            toolConfig: {
              httpToolSet: {
                baseUrl: 'https://example.com',
                toolList: [
                  {
                    name: 'sandbox_echo',
                    description: 'Sandbox echo',
                    path: '/echo',
                    method: 'post'
                  }
                ]
              }
            }
          }
        ]
      }
    });
    getHTTPToolListMock.mockResolvedValueOnce([
      {
        name: 'sandbox_echo',
        path: '/echo',
        method: 'post'
      }
    ]);
    runHTTPToolMock.mockResolvedValueOnce({
      data: {
        ok: true
      }
    });

    const result = await dispatchRunTool(
      createRunToolProps({
        httpTool: {
          toolId: 'http-victim-toolset/sandbox_echo'
        }
      })
    );

    expect(authAppByTmbIdMock).toHaveBeenCalledWith({
      tmbId: 'caller-without-toolset-permission',
      appId: 'victim-toolset',
      per: ReadPermissionVal
    });
    expect(runHTTPToolMock).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://example.com',
        toolPath: '/echo',
        method: 'post'
      })
    );
    expect(result.data).toEqual({
      [NodeOutputKeyEnum.rawResponse]: {
        ok: true
      },
      ok: true
    });
  });

  it('should pass HTTP params through without validating against the toolset schema', async () => {
    authAppByTmbIdMock.mockResolvedValueOnce({
      app: {
        _id: 'victim-toolset',
        modules: [
          {
            toolConfig: {
              httpToolSet: {
                baseUrl: 'https://example.com',
                toolList: [
                  {
                    name: 'sandbox_echo',
                    description: 'Sandbox echo',
                    path: '/echo',
                    method: 'post',
                    requestSchema: {
                      type: 'object',
                      properties: { keyword: { type: 'string', pattern: '^allowed$' } },
                      required: ['keyword']
                    }
                  }
                ]
              }
            }
          }
        ]
      }
    });
    getHTTPToolListMock.mockResolvedValueOnce([
      {
        name: 'sandbox_echo',
        path: '/echo',
        method: 'post',
        requestSchema: {
          type: 'object',
          properties: { keyword: { type: 'string', pattern: '^allowed$' } },
          required: ['keyword']
        }
      }
    ]);
    runHTTPToolMock.mockResolvedValueOnce({ data: { ok: true } });

    const props = createRunToolProps(
      { httpTool: { toolId: 'http-victim-toolset/sandbox_echo' } },
      { keyword: 'blocked', extra: true }
    );
    props.node.jsonSchema = {
      type: 'object',
      properties: { keyword: { type: 'string' } },
      required: ['keyword']
    };

    const result = await dispatchRunTool(props);

    expect(result.error).toBeUndefined();
    expect(runHTTPToolMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ params: { keyword: 'blocked', extra: true } })
    );
  });

  it('executes inline HTTP tools without external authorization', async () => {
    const tool = {
      name: 'search',
      description: 'Search documents',
      path: '/search',
      method: 'get',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query']
      },
      requestSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query']
      },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      baseUrl: 'https://api.example.com',
      apiSchemaStr: '{"openapi":"3.0.0"}',
      customHeaders: '{"X-Trace":"enabled"}',
      headerSecret: { Authorization: { value: '', secret: 'encrypted-token' } }
    };
    runHTTPToolMock.mockResolvedValueOnce({ data: { ok: true } });

    const result = await dispatchRunTool(
      createRunToolProps({ httpTool: tool }, { query: 'fastgpt' })
    );

    expect(authAppByTmbIdMock).not.toHaveBeenCalled();
    expect(getHTTPToolListMock).not.toHaveBeenCalled();
    expect(runHTTPToolMock).toHaveBeenCalledExactlyOnceWith({
      apiSchemaStr: tool.apiSchemaStr,
      baseUrl: tool.baseUrl,
      toolPath: tool.path,
      method: tool.method,
      params: { query: 'fastgpt' },
      headerSecret: tool.headerSecret,
      customHeaders: { 'X-Trace': 'enabled' },
      staticParams: undefined,
      staticHeaders: undefined,
      staticBody: undefined,
      resolveReference: expect.any(Function)
    });
    expect(result.data).toEqual({ [NodeOutputKeyEnum.rawResponse]: { ok: true }, ok: true });
  });

  it('should reject MCP tool execution when running app tmb has no parent toolset permission', async () => {
    authAppByTmbIdMock.mockRejectedValueOnce(new Error('unAuthApp'));

    const result = await dispatchRunTool(
      createRunToolProps({
        mcpTool: {
          toolId: 'mcp-victim-toolset/search'
        }
      })
    );

    expect(authAppByTmbIdMock).toHaveBeenCalledWith({
      tmbId: 'caller-without-toolset-permission',
      appId: 'victim-toolset',
      per: ReadPermissionVal
    });
    expect(mcpToolCallMock).not.toHaveBeenCalled();
    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBeTruthy();
  });

  it.each([false, true])('preserves modern MCP results and detects isError=%s', async (isError) => {
    authAppByTmbIdMock.mockResolvedValueOnce({
      app: {
        _id: 'victim-toolset',
        modules: [
          {
            toolConfig: {
              mcpToolSet: {
                url: 'https://mcp.example.com',
                toolList: [
                  {
                    name: 'search',
                    description: 'Search',
                    inputSchema: {
                      type: 'object',
                      properties: { query: { type: 'string' } },
                      required: ['query']
                    }
                  }
                ]
              }
            }
          }
        ]
      }
    });
    getMCPChildrenMock.mockResolvedValueOnce([
      {
        name: 'search',
        description: 'Search',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query']
        }
      }
    ]);

    const toolResult = { isError, content: [{ type: 'text', text: 'MCP call failed' }] };
    mcpToolCallMock.mockResolvedValueOnce(toolResult);
    const result = await dispatchRunTool(
      createRunToolProps({ mcpTool: { toolId: 'mcp-victim-toolset/search' } }, { extra: true })
    );

    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBe(
      isError ? 'MCP call failed' : undefined
    );
    expect(result.responseData?.errorText).toBe(isError ? 'MCP call failed' : undefined);
    expect(result.rawError).toBeUndefined();
    expect(result.data?.[NodeOutputKeyEnum.rawResponse]).toEqual(toolResult);
    expect(result.responseData?.toolRes).toEqual(toolResult);
    expect(result.toolResponse).toEqual(toolResult);
    expect(mcpToolCallMock).toHaveBeenCalledExactlyOnceWith({
      toolName: 'search',
      params: { extra: true },
      closeConnection: false
    });
  });

  it('should preserve MCP user config errors for centralized log classification', async () => {
    authAppByTmbIdMock.mockResolvedValueOnce({
      app: {
        _id: 'victim-toolset',
        modules: [
          {
            toolConfig: {
              mcpToolSet: {
                url: 'https://mcp.example.com',
                toolList: [
                  {
                    name: 'search',
                    description: 'Search',
                    inputSchema: { type: 'object', properties: {} }
                  }
                ]
              }
            }
          }
        ]
      }
    });
    getMCPChildrenMock.mockResolvedValueOnce([
      {
        name: 'search',
        description: 'Search',
        inputSchema: { type: 'object', properties: {} }
      }
    ]);
    mcpToolCallMock.mockRejectedValueOnce(new UserConfigError('Invalid MCP URL'));

    const result = await dispatchRunTool(
      createRunToolProps({ mcpTool: { toolId: 'mcp-victim-toolset/search' } })
    );

    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBe('Invalid MCP URL');
    expect(mockLogger.error).toHaveBeenCalledWith('Tool Run Error', { error: result.rawError });
  });

  it('executes inline MCP tools without external resource authorization', async () => {
    const url = 'https://mcp.example.com';
    mcpToolCallMock.mockResolvedValueOnce({ ok: true });

    const result = await dispatchRunTool(
      createRunToolProps(
        {
          mcpTool: {
            name: 'search',
            description: 'Search documents',
            inputSchema: { type: 'object' },
            url,
            headerSecret: { 'X-API-Key': { value: 'inline-token', secret: '' } }
          }
        },
        { query: 'fastgpt' }
      )
    );

    expect(authAppByTmbIdMock).not.toHaveBeenCalled();
    expect(getMCPChildrenMock).not.toHaveBeenCalled();
    expect(MCPClient).toHaveBeenCalledWith({
      url,
      headers: { 'X-API-Key': 'inline-token' }
    });
    expect(mcpToolCallMock).toHaveBeenCalledWith({
      toolName: 'search',
      params: { query: 'fastgpt' },
      closeConnection: false
    });
    expect(result.data).toEqual({ [NodeOutputKeyEnum.rawResponse]: { ok: true } });
  });

  it('resolves MCP auth references per call and reuses clients for matching auth', async () => {
    const url = 'https://mcp.example.com';
    const mcpTool = { name: 'search', description: 'Search' };
    authAppByTmbIdMock.mockResolvedValue({
      app: {
        _id: 'victim-toolset',
        modules: [
          {
            toolConfig: {
              mcpToolSet: {
                url,
                headerSecret: {
                  Authorization: { ref: [VARIABLE_NODE_ID, 'token'] }
                },
                toolList: [mcpTool]
              }
            }
          }
        ]
      }
    });
    getMCPChildrenMock.mockResolvedValue([mcpTool]);

    let token = 'token-a';
    const props = createRunToolProps({ mcpTool: { toolId: 'mcp-victim-toolset/search' } });
    props.runtimeNodesMap = {};
    props.variableContext.toRuntimeRecord = () => ({ token });

    await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        fileContext: await createTestWorkflowFileContext(),
        mcpClientMemory: workflowContextMock.mcpClientMemory as any
      },
      async () => {
        await dispatchRunTool(props);
        token = 'token-b';
        await dispatchRunTool(props);
        await dispatchRunTool(props);
      }
    );

    expect(MCPClient).toHaveBeenNthCalledWith(1, {
      url,
      headers: { Authorization: 'token-a' }
    });
    expect(MCPClient).toHaveBeenNthCalledWith(2, {
      url,
      headers: { Authorization: 'token-b' }
    });
    expect(MCPClient).toHaveBeenCalledTimes(2);
    expect(mcpToolCallMock).toHaveBeenCalledTimes(3);
    expect(Object.keys(workflowContextMock.mcpClientMemory)).toHaveLength(2);
    expect(Object.keys(workflowContextMock.mcpClientMemory).join(' ')).not.toContain('token-');
  });

  it.each(['toolData', 'system_toolData'] as const)(
    'should keep the baseline fallback for legacy single MCP tool params (%s)',
    async (legacyKey) => {
      const props = createRunToolProps({});
      props.params = {
        query: 'fastgpt',
        [legacyKey]: {
          name: 'search',
          url: 'https://mcp.example.com',
          headerSecret: { Authorization: { value: 'legacy-token' }, 'X-Key': { value: 'api-key' } },
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query']
          }
        }
      };
      mcpToolCallMock.mockResolvedValueOnce({ ok: true });

      const result = await dispatchRunTool(props);
      expect(result.error).toBeUndefined();
      expect(MCPClient).toHaveBeenCalledWith({
        url: 'https://mcp.example.com',
        headers: { Authorization: 'legacy-token', 'X-Key': 'api-key' }
      });
      expect(mcpToolCallMock).toHaveBeenCalledWith({
        toolName: 'search',
        params: { query: 'fastgpt' }
      });
    }
  );

  it('should normalize a legacy single MCP header secret', async () => {
    const props = createRunToolProps({});
    props.params = {
      query: 'fastgpt',
      toolData: {
        name: 'search',
        url: 'https://mcp.example.com',
        headerSecret: { value: 'legacy-token' },
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query']
        }
      }
    };
    mcpToolCallMock.mockResolvedValueOnce({ ok: true });

    const result = await dispatchRunTool(props);

    expect(result.error).toBeUndefined();
    expect(MCPClient).toHaveBeenCalledWith({
      url: 'https://mcp.example.com',
      headers: { Authorization: 'legacy-token' }
    });
  });

  it('should pass system tool params through without validating against the tool schema', async () => {
    getSystemToolDetailMock.mockResolvedValueOnce({
      inputSchema: {
        type: 'object',
        properties: { keyword: { type: 'string', minLength: 20 } },
        required: ['keyword']
      }
    });

    const result = await dispatchRunTool(createRunToolProps({ systemTool: { toolId: 'search' } }));

    expect(result.error).toBeUndefined();
    expect(result.toolResponse).toEqual({ ok: true });
    expect(runToolStreamMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ input: { keyword: 'fastgpt' } })
    );
  });

  it('passes the complete child ID to the plugin when running a system tool node', async () => {
    const result = await dispatchRunTool(
      createRunToolProps({ systemTool: { toolId: 'systemTool-search/catalog/search' } })
    );

    expect(result.error).toBeUndefined();
    expect(runToolStreamMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pluginId: 'search', childId: 'catalog/search' })
    );
  });
  it('should inject usageId into systemVar and invokeToken', async () => {
    const props = createRunToolProps({ systemTool: { toolId: 'search' } });
    props.usageId = 'usage-1';
    props.runningAppInfo = {
      ...props.runningAppInfo,
      sourceType: 'app',
      sourceId: 'app-id'
    };

    await dispatchRunTool(props);

    const runParams = runToolStreamMock.mock.calls[0][0];
    expect(runParams.systemVar.chat.usageId).toBe('usage-1');
    expect(runParams.systemVar.usageId).toBe('usage-1');

    const token = runToolStreamMock.mock.calls[0][0].systemVar.invokeToken as string;
    const [, payload] = token.split('.');
    const tokenPayload = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    expect(tokenPayload.usageId).toBe('usage-1');
  });

  it('strips null and non-string empty strings from optional system tool inputs while preserving raw nodeResponse', async () => {
    getSystemToolDetailMock.mockResolvedValueOnce({
      inputSchema: {
        type: 'object',
        properties: {
          keyword: { type: 'string' },
          limit: { type: 'number' },
          offset: { type: 'number' },
          note: { type: 'string' },
          nullableMeta: { anyOf: [{ type: 'object' }, { type: 'null' }] }
        },
        required: ['keyword']
      }
    });

    const rawParams = {
      keyword: 'fastgpt',
      limit: null,
      offset: '',
      note: '',
      nullableMeta: null
    };
    const result = await dispatchRunTool(
      createRunToolProps({ systemTool: { toolId: 'search' } }, rawParams)
    );

    expect(result.error).toBeUndefined();
    expect(runToolStreamMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: {
          keyword: 'fastgpt',
          note: '',
          nullableMeta: null
        }
      })
    );
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]?.toolInput).toEqual(rawParams);
  });

  it('includes usageId, toolId and model:invoke permission in system-tool invokeToken', async () => {
    getSystemToolRuntimeMock.mockResolvedValueOnce({
      id: 'systemTool-search',
      version: '1.0.0',
      currentCost: 0,
      systemKeyCost: 0,
      permissions: [PluginPermissionEnum['model:invoke']]
    });

    const props = createRunToolProps({
      systemTool: {
        toolId: 'systemTool-search'
      }
    });
    props.usageId = 'usage-run-tool-1';
    props.runningAppInfo = {
      ...props.runningAppInfo,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-run-tool-1'
    };

    const result = await dispatchRunTool(props);
    expect(result.error).toBeUndefined();

    const token = runToolStreamMock.mock.calls[0][0].systemVar.invokeToken as string;
    const [, payload] = token.split('.');
    const tokenPayload = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));

    expect(tokenPayload).toMatchObject({
      appId: 'app-run-tool-1',
      chatId: 'chat',
      uId: 'uid',
      teamId: 'attacker-team',
      tmbId: 'caller-without-toolset-permission',
      permissions: ['model:invoke'],
      usageId: 'usage-run-tool-1',
      toolId: 'systemTool-search'
    });
  });

  it('narrows authorizedModelIds to only the model bound to the current tool across two tools in the same workflow', async () => {
    const modelA = '65f000000000000000000101';
    const modelB = '65f000000000000000000102';
    const resourceContext = createWorkflowResourceContext({
      teamId: 'attacker-team',
      resources: [
        { type: 'model', id: modelA },
        { type: 'model', id: modelB }
      ]
    });

    const toolModelSchema = {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          format: 'modelId'
        }
      }
    };

    getSystemToolRuntimeMock
      .mockResolvedValueOnce({
        id: 'systemTool-toolA',
        version: '1.0.0',
        currentCost: 0,
        systemKeyCost: 0,
        permissions: [PluginPermissionEnum['model:invoke']]
      })
      .mockResolvedValueOnce({
        id: 'systemTool-toolB',
        version: '1.0.0',
        currentCost: 0,
        systemKeyCost: 0,
        permissions: [PluginPermissionEnum['model:invoke']]
      });
    getSystemToolDetailMock
      .mockResolvedValueOnce({ inputSchema: toolModelSchema })
      .mockResolvedValueOnce({ inputSchema: toolModelSchema });

    const propsA = createRunToolProps({ systemTool: { toolId: 'systemTool-toolA' } });
    propsA.params = { model: modelA };
    propsA.node.inputs = [
      {
        key: 'model',
        label: 'Model',
        renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel, FlowNodeInputTypeEnum.reference],
        selectedType: FlowNodeInputTypeEnum.selectLLMModel,
        value: modelA
      }
    ];
    propsA.runningAppInfo = {
      ...propsA.runningAppInfo,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-isolated-models'
    };

    const propsB = createRunToolProps({ systemTool: { toolId: 'systemTool-toolB' } });
    propsB.params = { model: modelB };
    propsB.node.inputs = [
      {
        key: 'model',
        label: 'Model',
        renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel, FlowNodeInputTypeEnum.reference],
        selectedType: FlowNodeInputTypeEnum.selectLLMModel,
        value: modelB
      }
    ];
    propsB.runningAppInfo = {
      ...propsB.runningAppInfo,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-isolated-models'
    };

    const fileContext = await createTestWorkflowFileContext();
    await runWithTestWorkflowContext(
      { checkIsStopping: () => false, mcpClientMemory: {}, fileContext, resourceContext },
      async () => {
        await dispatchRunToolWithoutContext(propsA);
        await dispatchRunToolWithoutContext(propsB);
      }
    );

    const tokenA = runToolStreamMock.mock.calls[0][0].systemVar.invokeToken as string;
    const tokenB = runToolStreamMock.mock.calls[1][0].systemVar.invokeToken as string;
    const payloadA = JSON.parse(Buffer.from(tokenA.split('.')[1], 'base64url').toString('utf8'));
    const payloadB = JSON.parse(Buffer.from(tokenB.split('.')[1], 'base64url').toString('utf8'));

    expect(payloadA.authorizedModelIds).toEqual([modelA]);
    expect(payloadB.authorizedModelIds).toEqual([modelB]);
  });

  it('does not authorize datasetIds supplied via dynamic reference or debug override even when present in app resource snapshot', async () => {
    const datasetOtherNode = '507f1f77bcf86cd799439011';
    const datasetBoundHere = '507f1f77bcf86cd799439012';
    const resourceContext = createWorkflowResourceContext({
      teamId: 'attacker-team',
      resources: [
        { type: 'dataset', id: datasetOtherNode },
        { type: 'dataset', id: datasetBoundHere }
      ]
    });

    const toolDatasetSchema = {
      type: 'object',
      properties: {
        datasetIds: {
          type: 'array',
          items: { type: 'string' },
          format: 'datasetIds'
        },
        extraDatasets: {
          type: 'array',
          items: { type: 'string' },
          format: 'datasetIds'
        }
      }
    };

    getSystemToolRuntimeMock.mockResolvedValueOnce({
      id: 'systemTool-kbTool',
      version: '1.0.0',
      currentCost: 0,
      systemKeyCost: 0,
      permissions: [PluginPermissionEnum['dataset:read']]
    });
    getSystemToolDetailMock.mockResolvedValueOnce({ inputSchema: toolDatasetSchema });

    const props = createRunToolProps({ systemTool: { toolId: 'systemTool-kbTool' } });
    // Runtime params resolved from dynamic reference + bound input
    props.params = {
      datasetIds: [datasetOtherNode],
      extraDatasets: [{ datasetId: datasetBoundHere }]
    };
    props.node.inputs = [
      {
        key: 'datasetIds',
        label: 'Datasets',
        renderTypeList: [FlowNodeInputTypeEnum.selectDataset, FlowNodeInputTypeEnum.reference],
        selectedType: FlowNodeInputTypeEnum.reference,
        value: ['upstreamNode', 'out']
      },
      {
        key: 'extraDatasets',
        label: 'Extra Datasets',
        renderTypeList: [FlowNodeInputTypeEnum.selectDataset, FlowNodeInputTypeEnum.reference],
        selectedType: FlowNodeInputTypeEnum.selectDataset,
        value: [{ datasetId: datasetBoundHere }]
      }
    ];
    props.runningAppInfo = {
      ...props.runningAppInfo,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-dynamic-ref-dataset'
    };

    const fileContext = await createTestWorkflowFileContext();
    await runWithTestWorkflowContext(
      { checkIsStopping: () => false, mcpClientMemory: {}, fileContext, resourceContext },
      async () => {
        await dispatchRunToolWithoutContext(props);
      }
    );

    const token = runToolStreamMock.mock.calls[0][0].systemVar.invokeToken as string;
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    expect(payload.authorizedDatasetIds).toEqual([datasetBoundHere]);
  });
  it('forwards workflowContext.nodeIdempotencyKey to system tools, modern MCP tools, and legacy MCP tools', async () => {
    const idempotencyKey = 'run-idem-1:root::tool-node::0';
    await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        nodeIdempotencyKey: idempotencyKey
      },
      async () => {
        // 1. System tool (via withPluginClientIdempotencyKey)
        await dispatchRunToolWithoutContext(
          createRunToolProps({ systemTool: { toolId: 'systemTool-search' } })
        );
        expect(withPluginClientIdempotencyKeyMock).toHaveBeenCalledWith(
          idempotencyKey,
          expect.any(Function)
        );

        // 2. Modern inline MCP tool
        mcpToolCallMock.mockClear();
        await dispatchRunToolWithoutContext(
          createRunToolProps({
            mcpTool: {
              name: 'search',
              description: 'Search',
              inputSchema: { type: 'object' },
              url: 'https://mcp.example.com'
            }
          })
        );
        expect(mcpToolCallMock).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey }));

        // 3. Legacy single MCP tool (toolData)
        mcpToolCallMock.mockClear();
        const legacyProps = createRunToolProps({});
        legacyProps.params = {
          query: 'fastgpt',
          toolData: { name: 'search', url: 'https://mcp.example.com' }
        };
        await dispatchRunToolWithoutContext(legacyProps);
        expect(mcpToolCallMock).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey }));
      }
    );
  });
});

describe('parseToolId', () => {
  describe('新版格式: source-appId/toolName', () => {
    it('should parse mcp tool format correctly', () => {
      const result = parseToolId('mcp-507f1f77bcf86cd799439011/apiTool');
      expect(result.parentId).toBe('507f1f77bcf86cd799439011');
      expect(result.toolName).toBe('apiTool');
    });

    it('should parse http tool format correctly', () => {
      const result = parseToolId('http-507f1f77bcf86cd799439011/weatherAPI');
      expect(result.parentId).toBe('507f1f77bcf86cd799439011');
      expect(result.toolName).toBe('weatherAPI');
    });

    it('should handle tool names with special characters', () => {
      const result = parseToolId('mcp-507f1f77bcf86cd799439011/api-tool_v2');
      expect(result.parentId).toBe('507f1f77bcf86cd799439011');
      expect(result.toolName).toBe('api-tool_v2');
    });

    it('should handle tool names with numbers', () => {
      const result = parseToolId('http-507f1f77bcf86cd799439011/tool123');
      expect(result.parentId).toBe('507f1f77bcf86cd799439011');
      expect(result.toolName).toBe('tool123');
    });
  });

  describe('旧版格式: source-appId/toolsetName/toolName', () => {
    it('should parse old mcp format correctly', () => {
      const result = parseToolId('mcp-507f1f77bcf86cd799439011/toolset/apiTool');
      expect(result.parentId).toBe('507f1f77bcf86cd799439011');
      expect(result.toolName).toBe('apiTool');
    });

    it('should parse old http format correctly', () => {
      const result = parseToolId('http-507f1f77bcf86cd799439011/MyToolset/weatherAPI');
      expect(result.parentId).toBe('507f1f77bcf86cd799439011');
      expect(result.toolName).toBe('weatherAPI');
    });

    it('should ignore toolset name in old format', () => {
      const result = parseToolId('mcp-507f1f77bcf86cd799439011/ignoredToolset/actualTool');
      expect(result.parentId).toBe('507f1f77bcf86cd799439011');
      expect(result.toolName).toBe('actualTool');
    });

    it('should handle toolset names with special characters', () => {
      const result = parseToolId('http-507f1f77bcf86cd799439011/tool-set_v1/myTool');
      expect(result.parentId).toBe('507f1f77bcf86cd799439011');
      expect(result.toolName).toBe('myTool');
    });
  });

  describe('边界情况', () => {
    it('should handle appId with hyphens', () => {
      const result = parseToolId('mcp-507f-1f77-bcf8-6cd7-99439011/tool');
      expect(result.parentId).toBe('507f-1f77-bcf8-6cd7-99439011');
      expect(result.toolName).toBe('tool');
    });

    it('should handle multiple hyphens in source prefix', () => {
      const result = parseToolId('custom-source-507f1f77bcf86cd799439011/tool');
      expect(result.parentId).toBe('source-507f1f77bcf86cd799439011');
      expect(result.toolName).toBe('tool');
    });

    it('should handle tool names with slashes in old format', () => {
      const result = parseToolId('mcp-507f1f77bcf86cd799439011/toolset/tool/extra');
      expect(result.parentId).toBe('507f1f77bcf86cd799439011');
      expect(result.toolName).toBe('tool/extra');
    });

    it('should preserve leading slash in tool name', () => {
      const result = parseToolId('http-69e20f48dbec7c6ece77556b//test');
      expect(result.parentId).toBe('69e20f48dbec7c6ece77556b');
      expect(result.toolName).toBe('/test');
    });

    it('should handle empty tool name', () => {
      const result = parseToolId('mcp-507f1f77bcf86cd799439011/');
      expect(result.parentId).toBe('507f1f77bcf86cd799439011');
      expect(result.toolName).toBe('');
    });

    it('should handle empty toolset and tool name in old format', () => {
      const result = parseToolId('mcp-507f1f77bcf86cd799439011//');
      expect(result.parentId).toBe('507f1f77bcf86cd799439011');
      expect(result.toolName).toBe('/');
    });
  });

  describe('向后兼容性', () => {
    it('should correctly identify new format vs old format', () => {
      // 新版格式: 只有两个部分(appId 和 toolName)
      const newFormat = parseToolId('mcp-507f1f77bcf86cd799439011/tool');
      expect(newFormat.toolName).toBe('tool');

      // 旧版格式: 有三个部分(appId, toolsetName, toolName)
      const oldFormat = parseToolId('mcp-507f1f77bcf86cd799439011/toolset/tool');
      expect(oldFormat.toolName).toBe('tool');

      // 两者的 toolName 应该相同
      expect(newFormat.toolName).toBe(oldFormat.toolName);
    });

    it('should handle migration from old to new format', () => {
      const oldId = 'mcp-507f1f77bcf86cd799439011/MyToolset/weatherAPI';
      const newId = 'mcp-507f1f77bcf86cd799439011/weatherAPI';

      const oldResult = parseToolId(oldId);
      const newResult = parseToolId(newId);

      expect(oldResult.parentId).toBe(newResult.parentId);
      expect(oldResult.toolName).toBe(newResult.toolName);
    });
  });

  describe('真实场景测试', () => {
    it('should parse real MCP tool ID', () => {
      const result = parseToolId('mcp-65f8a9b2c3d4e5f6a7b8c9d0/filesystem/readFile');
      expect(result.parentId).toBe('65f8a9b2c3d4e5f6a7b8c9d0');
      expect(result.toolName).toBe('readFile');
    });

    it('should parse real HTTP tool ID', () => {
      const result = parseToolId('http-65f8a9b2c3d4e5f6a7b8c9d0/WeatherAPI');
      expect(result.parentId).toBe('65f8a9b2c3d4e5f6a7b8c9d0');
      expect(result.toolName).toBe('WeatherAPI');
    });

    it('should handle Chinese tool names', () => {
      const result = parseToolId('mcp-507f1f77bcf86cd799439011/天气查询');
      expect(result.parentId).toBe('507f1f77bcf86cd799439011');
      expect(result.toolName).toBe('天气查询');
    });

    it('should handle tool names with spaces', () => {
      const result = parseToolId('http-507f1f77bcf86cd799439011/Weather API');
      expect(result.parentId).toBe('507f1f77bcf86cd799439011');
      expect(result.toolName).toBe('Weather API');
    });
  });

  describe('性能测试', () => {
    it('should parse tool IDs efficiently', () => {
      const iterations = 10000;
      const start = Date.now();

      for (let i = 0; i < iterations; i++) {
        parseToolId('mcp-507f1f77bcf86cd799439011/toolset/tool');
      }

      const duration = Date.now() - start;

      // 性能检查: 10000 次解析应该在 100ms 内完成
      expect(duration).toBeLessThan(100);
    });

    it('should handle batch parsing', () => {
      const toolIds = [
        'mcp-507f1f77bcf86cd799439011/tool1',
        'http-507f1f77bcf86cd799439011/tool2',
        'mcp-507f1f77bcf86cd799439011/toolset/tool3',
        'http-507f1f77bcf86cd799439011/toolset/tool4'
      ];

      const results = toolIds.map((id) => parseToolId(id));

      expect(results).toHaveLength(4);
      expect(results[0].toolName).toBe('tool1');
      expect(results[1].toolName).toBe('tool2');
      expect(results[2].toolName).toBe('tool3');
      expect(results[3].toolName).toBe('tool4');
    });
  });

  describe('错误处理', () => {
    it('should handle missing slash', () => {
      const result = parseToolId('mcp-507f1f77bcf86cd799439011');
      expect(result.parentId).toBe('507f1f77bcf86cd799439011');
      expect(result.toolName).toBeUndefined();
    });

    it('should handle only source prefix', () => {
      const result = parseToolId('mcp-');
      expect(result.parentId).toBe('');
      expect(result.toolName).toBeUndefined();
    });

    it('should handle malformed ID gracefully', () => {
      // 虽然这些是无效的 ID,但函数应该不会崩溃
      expect(() => parseToolId('invalid')).not.toThrow();
      expect(() => parseToolId('')).not.toThrow();
      expect(() => parseToolId('/')).not.toThrow();
    });
  });

  describe('stop signal handling for streaming and sync tools', () => {
    it('immediately detaches streaming system plugin on abort and preserves streamed answerText', async () => {
      const stopController = new AbortController();
      const emittedChunks: unknown[] = [];
      const hungStream = new Promise<never>(() => {});
      runToolStreamMock.mockImplementationOnce(async (params: any) => {
        params.onMessage?.({ type: 'answer', content: 'streamed part 1 ' });
        params.onMessage?.({ type: 'fastAnswer', content: 'part 2' });
        stopController.abort();
        // 停止后再到来的 chunk 应被忽略，且即使底层 Promise 不 resolve 也要立即返回。
        params.onMessage?.({ type: 'answer', content: 'late ignored' });
        return hungStream;
      });

      const res = await dispatchRunTool({
        ...createRunToolProps({ systemTool: { toolId: 'systemTool-search' } }),
        checkIsStopping: () => stopController.signal.aborted,
        stopSignal: stopController.signal,
        workflowStreamResponse: (event: unknown) => emittedChunks.push(event)
      });

      expect(emittedChunks).toHaveLength(2);
      expect(res[DispatchNodeResponseKeyEnum.answerText]).toBe('streamed part 1 part 2');
      expect(res[DispatchNodeResponseKeyEnum.nodeResponse]).toEqual(
        expect.objectContaining({ finishReason: 'close' })
      );
      expect(res.error).toBeUndefined();
      expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it('immediately discards sync system plugin result on abort when no answerText was streamed', async () => {
      const stopController = new AbortController();
      runToolStreamMock.mockImplementationOnce(async () => {
        stopController.abort();
        return { error: new Error('AbortError') };
      });

      const res = await dispatchRunTool({
        ...createRunToolProps({ systemTool: { toolId: 'systemTool-search' } }),
        checkIsStopping: () => stopController.signal.aborted,
        stopSignal: stopController.signal
      });

      expect(res).toEqual({});
      expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it('immediately discards HTTP tool result on abort without error logging', async () => {
      const stopController = new AbortController();
      const hungHttp = new Promise<never>(() => {});
      runHTTPToolMock.mockImplementationOnce(async () => {
        stopController.abort();
        return hungHttp;
      });

      const res = await dispatchRunTool({
        ...createRunToolProps({
          httpTool: {
            name: 'slowHttp',
            path: '/slow',
            method: 'GET',
            baseUrl: 'https://example.com'
          }
        }),
        checkIsStopping: () => stopController.signal.aborted,
        stopSignal: stopController.signal
      });

      expect(res).toEqual({});
      expect(mockLogger.error).not.toHaveBeenCalled();
    });
  });

  it('resolves team tool secret under runningAppInfo.teamId when caller team differs', async () => {
    getSystemToolRuntimeMock.mockResolvedValueOnce({
      id: 'search',
      version: '1.0.0',
      currentCost: 0,
      systemKeyCost: 5,
      secretsVal: { apiKey: 'system-key' }
    });
    getSystemToolDetailMock.mockResolvedValueOnce({
      secretSchema: {
        type: 'object',
        properties: { apiKey: { type: 'string', 'x-secret': true } },
        required: ['apiKey']
      }
    });
    resolveSystemToolInputConfigMock.mockResolvedValueOnce({
      inputConfigParams: { apiKey: 'app-team-secret' },
      useSystemKey: false
    });
    runToolStreamMock.mockResolvedValueOnce({ output: { result: 'ok' } });

    const props = createRunToolProps(
      { systemTool: { toolId: 'systemTool-search' } },
      {
        keyword: 'fastgpt',
        system_input_config: {
          type: SystemToolSecretInputTypeEnum.team,
          secretId: '68ad85a7463006c963799a10'
        }
      }
    );
    props.runningAppInfo = { ...props.runningAppInfo, teamId: 'app-owner-team' };
    props.runningUserInfo = { ...props.runningUserInfo, teamId: 'caller-other-team' };

    await dispatchRunTool(props);

    expect(resolveSystemToolInputConfigMock).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: 'app-owner-team',
        toolId: 'systemTool-search',
        systemInputConfig: {
          type: SystemToolSecretInputTypeEnum.team,
          secretId: '68ad85a7463006c963799a10'
        }
      })
    );
    expect(runToolStreamMock).toHaveBeenCalledWith(
      expect.objectContaining({
        secrets: { apiKey: 'app-team-secret' }
      })
    );
  });

  it('rejects explicitly unconfigured required-secret tool while preserving legacy undefined fallback billing', async () => {
    const toolRuntime = {
      id: 'search',
      version: '1.0.0',
      currentCost: 1,
      systemKeyCost: 5,
      secretsVal: { apiKey: 'platform-key' }
    };
    const toolDetail = {
      secretSchema: {
        type: 'object',
        properties: { apiKey: { type: 'string', 'x-secret': true } },
        required: ['apiKey']
      }
    };

    // 1. 显式未激活态（复制/导入/导出清除后）：不启用平台密钥，直接返回错误、不计系统密钥费
    runToolStreamMock.mockClear();
    getSystemToolRuntimeMock.mockResolvedValueOnce(toolRuntime);
    getSystemToolDetailMock.mockResolvedValueOnce(toolDetail);
    const unconfiguredProps = createRunToolProps(
      { systemTool: { toolId: 'systemTool-search' } },
      {
        keyword: 'fastgpt',
        system_input_config: {
          type: SystemToolSecretInputTypeEnum.manual,
          value: {}
        }
      }
    );
    const unconfiguredRes = await dispatchRunTool(unconfiguredProps);
    expect(unconfiguredRes.error).toBeDefined();
    expect(runToolStreamMock).not.toHaveBeenCalled();
    expect(unconfiguredProps.usagePush).not.toHaveBeenCalled();

    // 2. 真正的历史缺省（undefined）：保留 v4.18.0 回退，使用平台密钥并计费 1 + 5 = 6
    getSystemToolRuntimeMock.mockResolvedValueOnce(toolRuntime);
    getSystemToolDetailMock.mockResolvedValueOnce(toolDetail);
    runToolStreamMock.mockResolvedValueOnce({ output: { result: 'ok' } });
    const legacyProps = createRunToolProps(
      { systemTool: { toolId: 'systemTool-search' } },
      { keyword: 'fastgpt' }
    );
    await dispatchRunTool(legacyProps);
    expect(runToolStreamMock).toHaveBeenCalledWith(
      expect.objectContaining({
        secrets: { apiKey: 'platform-key' }
      })
    );
    expect(legacyProps.usagePush).toHaveBeenCalledWith([
      {
        moduleName: 'Tool node',
        itemType: UsageItemTypeEnum.toolCall,
        toolId: 'search',
        totalPoints: 6
      }
    ]);
  });

  it('blocks foreign debug:tmbId:* system tools while allowing the debug owner', async () => {
    getSystemToolRuntimeMock.mockClear();
    runToolStreamMock.mockClear();

    const foreignRes = await dispatchRunTool(
      createRunToolProps({
        systemTool: {
          toolId: 'systemTool-debugSearch',
          source: 'debug:tmbId:victim-tmb'
        }
      })
    );
    expect(foreignRes.error).toBeDefined();
    expect(getSystemToolRuntimeMock).not.toHaveBeenCalled();
    expect(runToolStreamMock).not.toHaveBeenCalled();

    getSystemToolRuntimeMock.mockResolvedValueOnce({
      id: 'debugSearch',
      version: '1.0.0',
      currentCost: 0,
      systemKeyCost: 0,
      secretsVal: {}
    });
    getSystemToolDetailMock.mockResolvedValueOnce({ outputSchema: undefined });
    runToolStreamMock.mockResolvedValueOnce({ output: { ok: true } });

    const ownerProps = createRunToolProps({
      systemTool: {
        toolId: 'systemTool-debugSearch',
        source: 'debug:tmbId:caller-without-toolset-permission'
      }
    });
    const ownerRes = await dispatchRunTool(ownerProps);
    expect(ownerRes.error).toBeUndefined();
    expect(getSystemToolRuntimeMock).toHaveBeenCalledWith({
      pluginId: 'systemTool-debugSearch',
      source: 'debug:tmbId:caller-without-toolset-permission',
      version: undefined
    });
    expect(runToolStreamMock).toHaveBeenCalledTimes(1);
  });

  it('omits empty toolInput from nodeResponse while preserving empty toolRes object', async () => {
    getSystemToolRuntimeMock.mockResolvedValueOnce({
      id: 'search',
      version: '1.0.0',
      currentCost: 0,
      systemKeyCost: 0,
      secretsVal: {}
    });
    getSystemToolDetailMock.mockResolvedValueOnce({ outputSchema: undefined });
    runToolStreamMock.mockResolvedValueOnce({ output: {} });

    const res = await dispatchRunTool(
      createRunToolProps({ systemTool: { toolId: 'systemTool-search' } }, {})
    );

    expect(res.error).toBeUndefined();
    const nodeResponse = res[DispatchNodeResponseKeyEnum.nodeResponse];
    expect(nodeResponse).toBeDefined();
    expect('toolInput' in (nodeResponse ?? {})).toBe(false);
    expect(nodeResponse?.toolRes).toEqual({});
  });
});
