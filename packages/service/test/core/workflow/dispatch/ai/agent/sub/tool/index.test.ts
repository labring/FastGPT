import { chargeLabels, UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import {
  createTestWorkflowDispatch,
  createTestWorkflowFileContext,
  runWithTestWorkflowContext as runWithContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchTool as dispatchToolWithoutContext } from '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/tool';
import { getSystemToolRunTimeNodeFromSystemToolset } from '@fastgpt/service/core/workflow/utils';
const dispatchTool = createTestWorkflowDispatch(dispatchToolWithoutContext);
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { PluginPermissionEnum } from '@fastgpt/global/sdk/fastgpt-plugin';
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
  mockLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  }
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
  MCPClient: vi.fn(function () {
    return { toolCall: mcpToolCallMock };
  })
}));

vi.mock('@fastgpt/service/common/logger', async () => {
  const actual = await vi.importActual<typeof import('@fastgpt/service/common/logger')>(
    '@fastgpt/service/common/logger'
  );

  return {
    ...actual,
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
  }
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

const createDispatchToolProps = (
  toolConfig: Record<string, any>,
  params: Record<string, any> = { keyword: 'fastgpt' }
) =>
  ({
    tool: {
      name: 'Agent tool',
      avatar: '',
      toolConfig
    },
    params,
    runningAppInfo: {
      id: 'app-id',
      teamId: 'attacker-team',
      tmbId: 'app-creator-tmb',
      name: 'Agent workflow'
    },
    runningUserInfo: {
      username: 'caller',
      teamName: 'Caller team',
      memberName: 'Caller member',
      contact: '',
      teamId: 'attacker-team',
      tmbId: 'caller-tmb'
    },
    chatId: 'chat',
    uid: 'uid',
    variableContext: {
      get: vi.fn()
    }
  }) as any;

describe('dispatchTool runtime toolset auth', () => {
  beforeEach(() => {
    getSystemToolDetailMock.mockResolvedValue({ outputSchema: undefined });
  });

  it.each([false, true])('preserves Agent MCP results and detects isError=%s', async (isError) => {
    const tool = { name: 'search', description: 'Search' };
    const nodes = [
      { toolConfig: { mcpToolSet: { url: 'https://mcp.example.com', toolList: [tool] } } }
    ];
    authAppByTmbIdMock.mockResolvedValueOnce({ app: { _id: 'victim-toolset', modules: nodes } });
    getAppVersionByIdMock.mockResolvedValueOnce({ nodes });
    getMCPChildrenMock.mockResolvedValueOnce([tool]);
    const toolResult = { isError, content: [{ type: 'text', text: 'MCP call failed' }] };
    mcpToolCallMock.mockResolvedValueOnce(toolResult);

    const result = await dispatchTool(
      createDispatchToolProps({ mcpTool: { toolId: 'mcp-victim-toolset/search' } })
    );

    expect(result.errorMessage).toBe(isError ? 'MCP call failed' : undefined);
    expect(result.nodeResponse?.errorText).toBe(isError ? 'MCP call failed' : undefined);
    expect(result.nodeResponse?.toolRes).toEqual(toolResult);
    expect(JSON.parse(result.response)).toEqual(toolResult);
  });

  it('passes the complete child ID to the plugin when invoking a tool expanded from a system toolset', async () => {
    const parentId = 'systemTool-search';
    const childId = 'catalog/search';
    const toolId = `${parentId}/${childId}`;
    getSystemToolDetailMock.mockResolvedValueOnce({
      children: [{ id: childId, name: 'Catalog Search' }]
    });
    getSystemToolRuntimeMock.mockResolvedValueOnce({
      id: toolId,
      version: '1.0.0',
      currentCost: 0,
      systemKeyCost: 0
    });
    runToolStreamMock.mockResolvedValueOnce({ output: { ok: true } });
    const [child] = await getSystemToolRunTimeNodeFromSystemToolset({
      toolSetNode: {
        nodeId: 'search',
        inputs: [],
        toolConfig: {
          systemToolSet: {
            toolId: parentId,
            toolList: [{ toolId: childId, name: 'Catalog Search', description: '' }]
          }
        }
      }
    });

    expect(child.toolConfig?.systemTool?.toolId).toBe(toolId);
    const result = await dispatchTool(createDispatchToolProps(child.toolConfig!));
    expect(result.errorMessage).toBeUndefined();
    expect(getSystemToolDetailMock).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: toolId })
    );
    expect(runToolStreamMock).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: 'search', childId })
    );
  });

  it('projects plugin values and orders each value before its images', async () => {
    const marked = { type: 'object', 'x-fastgpt-output-kind': 'model-content' };
    getSystemToolDetailMock.mockResolvedValueOnce({
      outputSchema: { properties: { summary: marked, charts: marked } }
    });
    getSystemToolRuntimeMock.mockResolvedValueOnce({
      id: 'search',
      version: '2.0.0',
      currentCost: 0,
      systemKeyCost: 0
    });
    const image = {
      type: 'image_url' as const,
      image_url: { url: 'https://files.example.com/chart.png' }
    };
    runToolStreamMock.mockResolvedValueOnce({
      output: {
        jobId: 'task-123',
        summary: { value: 'ready', images: [image] },
        charts: { value: [42], images: [] }
      }
    });
    const props = createDispatchToolProps({ systemTool: { toolId: 'systemTool-search' } });
    props.tool.version = '2.0.0';
    const result = await dispatchTool(props);
    expect(getSystemToolDetailMock).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: 'systemTool-search', version: '2.0.0' })
    );
    expect(JSON.parse(result.response)).toEqual({
      jobId: 'task-123',
      summary: '"ready"',
      charts: '[42]'
    });
    expect(result.content).toEqual([
      { type: 'text', text: '{"jobId":"task-123"}' },
      { type: 'text', text: '"ready"' },
      image,
      { type: 'text', text: '[42]' }
    ]);
  });

  it('does not infer legacy content when plugin output schema is unavailable', async () => {
    runToolStreamMock.mockResolvedValueOnce({
      output: {
        content: [
          { type: 'text', text: 'legacy' },
          { type: 'image_url', image_url: { url: '[image omitted]' } }
        ]
      }
    });

    const result = await dispatchTool(
      createDispatchToolProps({ systemTool: { toolId: 'systemTool-search' } })
    );

    expect(result.content).toBeUndefined();
    expect(mockLogger.warn).not.toHaveBeenCalledWith(
      'Plugin output schema unavailable; skip model content extraction',
      { toolId: 'systemTool-search' }
    );
    expect(JSON.parse(result.response).content).toEqual([
      { type: 'text', text: 'legacy' },
      { type: 'image_url', image_url: { url: '[image omitted]' } }
    ]);
  });

  it('converts MCP image blocks into image parts and masks the base64 text', async () => {
    const tool = { name: 'search', description: 'Search' };
    const nodes = [
      { toolConfig: { mcpToolSet: { url: 'https://mcp.example.com', toolList: [tool] } } }
    ];
    authAppByTmbIdMock.mockResolvedValueOnce({ app: { _id: 'victim-toolset', modules: nodes } });
    getAppVersionByIdMock.mockResolvedValueOnce({ nodes });
    getMCPChildrenMock.mockResolvedValueOnce([tool]);
    const toolResult = {
      content: [
        { type: 'text', text: 'chart ready' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' }
      ]
    };
    mcpToolCallMock.mockResolvedValueOnce(toolResult);

    const result = await dispatchTool(
      createDispatchToolProps({ mcpTool: { toolId: 'mcp-victim-toolset/search' } })
    );

    expect(result.content).toEqual([
      { type: 'text', text: result.response },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    ]);
    // 文本与节点详情均脱敏 base64 图片载荷，避免原图绕过脱敏进入 chat_item_responses。
    expect(result.response).not.toContain('AAAA');
    expect(result.nodeResponse?.toolRes).toEqual({
      content: [
        { type: 'text', text: 'chart ready' },
        { type: 'image', mimeType: 'image/png', data: '[image data omitted]' }
      ]
    });
  });

  it.each(['mcp', 'http'] as const)(
    'passes Agent %s params through without schema validation',
    async (source) => {
      const schema = {
        type: 'object',
        properties: { query: { type: 'string', required: true } },
        patternProperties: { '^value_': { type: 'number' } },
        additionalProperties: false
      };
      const tool = {
        name: 'search',
        description: 'Search',
        path: '/search',
        method: 'POST',
        inputSchema: schema,
        requestSchema: schema
      };
      const nodes = [
        {
          toolConfig: {
            [source === 'mcp' ? 'mcpToolSet' : 'httpToolSet']: {
              url: 'https://example.com/mcp',
              baseUrl: 'https://example.com',
              toolList: [tool]
            }
          }
        }
      ];
      authAppByTmbIdMock.mockResolvedValue({ app: { _id: 'victim-toolset', modules: nodes } });
      getAppVersionByIdMock.mockResolvedValue({ nodes });
      getMCPChildrenMock.mockResolvedValue([tool]);
      getHTTPToolListMock.mockResolvedValue([tool]);
      mcpToolCallMock.mockResolvedValue({ ok: true });
      runHTTPToolMock.mockResolvedValue({ data: { ok: true } });
      const config = {
        [source === 'mcp' ? 'mcpTool' : 'httpTool']: { toolId: `${source}-victim-toolset/search` }
      };
      const params = { query: 'allowed', value_count: 0 };
      const accepted = await dispatchTool(createDispatchToolProps(config, params));
      expect(accepted.errorMessage).toBeUndefined();
      const externalCall = source === 'mcp' ? mcpToolCallMock : runHTTPToolMock;
      expect(externalCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ params }));
      externalCall.mockClear();
      for (const params of [
        { value_count: 0 },
        { query: 'allowed', value_count: '0' },
        { query: 'allowed', unknown: 1 }
      ]) {
        const result = await dispatchTool(createDispatchToolProps(config, params));
        expect(result.errorMessage).toBeUndefined();
        expect(externalCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ params }));
        externalCall.mockClear();
      }
    }
  );

  it.each(['mcp', 'http'] as const)(
    'executes an authorized %s child outside the snapshot selection and rejects denied calls',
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
      const props = createDispatchToolProps({
        [source === 'mcp' ? 'mcpTool' : 'httpTool']: { toolId: `${source}-victim-toolset/search` }
      });

      await runWithContext(
        {
          checkIsStopping: () => false,
          fileContext: await createTestWorkflowFileContext(),
          mcpClientMemory: {},
          resourceContext: {
            isRoot: false,
            resourceMap: new Map([
              [
                'tool:victim-toolset',
                {
                  type: 'tool',
                  id: 'victim-toolset',
                  data: { toolNames: ['staticTool'] }
                }
              ]
            ])
          }
        },
        async () => {
          const accepted = await dispatchTool(props);
          expect(accepted.errorMessage).toBeUndefined();
          const execute = source === 'mcp' ? mcpToolCallMock : runHTTPToolMock;
          expect(execute).toHaveBeenCalledOnce();
          expect(authAppByTmbIdMock).toHaveBeenCalledOnce();

          execute.mockClear();
          authAppByTmbIdMock.mockRejectedValueOnce(AppErrEnum.unAuthApp);
          const denied = await dispatchTool(props);
          expect(denied.errorMessage).toBeTruthy();
          expect(execute).not.toHaveBeenCalled();
        }
      );
    }
  );

  it.each([
    { name: 'scalar string', requestSchema: { type: 'string' } },
    { name: 'scalar number', requestSchema: { type: 'number' } },
    { name: 'missing', requestSchema: undefined },
    { name: 'empty object', requestSchema: { type: 'object', properties: {} } }
  ])('passes HTTP params through with a $name requestSchema', async ({ requestSchema }) => {
    const tool = {
      name: 'legacy_search',
      description: 'Legacy search',
      path: '/search',
      method: 'GET',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', pattern: '^allowed$' } },
        required: ['query']
      },
      requestSchema
    };
    const original = structuredClone(tool);
    authAppByTmbIdMock.mockResolvedValue({
      app: {
        _id: 'victim-toolset',
        modules: [
          {
            toolConfig: {
              httpToolSet: {
                baseUrl: 'https://example.com',
                toolList: [tool],
                apiSchemaStr: '{"openapi":"3.0.0","paths":{}}'
              }
            }
          }
        ]
      }
    });
    getAppVersionByIdMock.mockResolvedValue({
      nodes: [
        {
          toolConfig: {
            httpToolSet: {
              baseUrl: 'https://example.com',
              toolList: [tool],
              apiSchemaStr: '{"openapi":"3.0.0","paths":{}}'
            }
          }
        }
      ]
    });
    getHTTPToolListMock.mockResolvedValue([tool]);
    runHTTPToolMock.mockResolvedValue({ data: { ok: true } });
    const toolConfig = { httpTool: { toolId: 'http-victim-toolset/legacy_search' } };

    const accepted = await dispatchTool(createDispatchToolProps(toolConfig, { query: 'allowed' }));
    expect(accepted.errorMessage).toBeUndefined();
    expect(runHTTPToolMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        toolPath: '/search',
        method: 'GET',
        apiSchemaStr: '{"openapi":"3.0.0","paths":{}}',
        params: { query: 'allowed' }
      })
    );

    runHTTPToolMock.mockClear();
    for (const params of [{}, { query: 123 }, { query: 'blocked' }]) {
      const result = await dispatchTool(createDispatchToolProps(toolConfig, params));
      expect(result.errorMessage).toBeUndefined();
      expect(runHTTPToolMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ params }));
      runHTTPToolMock.mockClear();
    }
    expect(getAppVersionByIdMock).toHaveBeenCalled();
    expect(tool).toEqual(original);
  });

  it.each(['mcp', 'http'] as const)(
    'uses freshly loaded %s definitions and passes model params through',
    async (source) => {
      const latestSchema = {
        type: 'object',
        properties: { query: { type: 'string', pattern: '^latest$' } },
        required: ['query']
      };
      const tool = {
        name: 'search',
        description: 'Search',
        path: '/latest',
        method: 'POST',
        inputSchema: latestSchema,
        requestSchema: latestSchema,
        staticHeaders: [{ key: 'X-Version', value: 'latest' }]
      };
      const key = source === 'mcp' ? 'mcpToolSet' : 'httpToolSet';
      authAppByTmbIdMock.mockResolvedValue({
        app: {
          _id: 'victim-toolset',
          modules: [
            {
              toolConfig: {
                [key]: {
                  url: 'https://latest.example.com/mcp',
                  baseUrl: 'https://latest.example.com',
                  toolList: [tool]
                }
              }
            }
          ]
        }
      });
      getAppVersionByIdMock.mockResolvedValue({
        nodes: [
          {
            toolConfig: {
              [key]: {
                url: 'https://latest.example.com/mcp',
                baseUrl: 'https://latest.example.com',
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
      const config = {
        [source === 'mcp' ? 'mcpTool' : 'httpTool']: { toolId: `${source}-victim-toolset/search` },
        [key]: {
          url: 'https://stale.example.com',
          toolList: [
            { ...tool, inputSchema: { type: 'object' }, requestSchema: { type: 'object' } }
          ]
        }
      };
      const params = { query: 'stale', extra: true };
      const result = await dispatchTool(createDispatchToolProps(config, params));
      expect(result.errorMessage).toBeUndefined();
      if (source === 'http') {
        expect(runHTTPToolMock).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            baseUrl: 'https://latest.example.com',
            toolPath: '/latest',
            staticHeaders: tool.staticHeaders,
            params
          })
        );
      } else {
        expect(mcpToolCallMock).toHaveBeenCalledExactlyOnceWith({
          toolName: 'search',
          params
        });
      }
      expect(getAppVersionByIdMock).toHaveBeenCalled();
      expect(authAppByTmbIdMock).toHaveBeenCalledWith({
        tmbId: 'caller-tmb',
        appId: 'victim-toolset',
        per: ReadPermissionVal
      });
    }
  );

  beforeEach(() => {
    vi.clearAllMocks();
    authAppByTmbIdMock.mockResolvedValue({
      app: {
        _id: 'victim-toolset',
        modules: []
      }
    });
    getHTTPToolListMock.mockResolvedValue([]);
    getMCPChildrenMock.mockResolvedValue([]);
    getSystemToolRuntimeMock.mockResolvedValue({
      id: 'search',
      version: '1.0.0',
      currentCost: 0,
      systemKeyCost: 0,
      secretsVal: {}
    });
    getSystemToolDetailMock.mockResolvedValue({ inputSchema: undefined });
    runToolStreamMock.mockResolvedValue({ output: { ok: true } });
  });

  it('signs the system-tool invoke token as the runtime caller, not the app owner', async () => {
    getSystemToolRuntimeMock.mockResolvedValueOnce({
      id: 'search',
      version: '1.0.0',
      currentCost: 0,
      systemKeyCost: 0,
      secretsVal: {},
      permissions: [PluginPermissionEnum['model:invoke']]
    });
    const props = createDispatchToolProps({ systemTool: { toolId: 'systemTool-search' } });
    props.usageId = 'usage-agent-tool-1';
    props.runningAppInfo = {
      ...props.runningAppInfo,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-id',
      teamId: 'owner-team',
      tmbId: 'app-owner-tmb'
    };
    props.runningUserInfo = {
      ...props.runningUserInfo,
      teamId: 'caller-team',
      tmbId: 'caller-tmb'
    };

    await dispatchTool(props);

    const token = runToolStreamMock.mock.calls[0][0].systemVar.invokeToken as string;
    const [, payload] = token.split('.');
    const tokenPayload = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));

    expect(tokenPayload).toMatchObject({
      teamId: 'caller-team',
      tmbId: 'caller-tmb',
      uId: 'uid',
      appId: 'app-id',
      permissions: ['model:invoke'],
      usageId: 'usage-agent-tool-1',
      toolId: 'systemTool-search'
    });
    expect(pushTrack.runSystemTool).toHaveBeenCalledWith({
      teamId: 'caller-team',
      tmbId: 'caller-tmb',
      toolId: 'search',
      result: 1,
      usagePoint: 0,
      msg: undefined
    });
  });

  it('uses a billing label without changing the empty Agent tool name', async () => {
    getSystemToolRuntimeMock.mockResolvedValueOnce({
      id: 'search',
      version: '1.0.0',
      currentCost: 2,
      secretsVal: {}
    });
    const props = createDispatchToolProps({ systemTool: { toolId: 'systemTool-search' } });
    props.tool.name = '';
    const result = await dispatchTool(props);
    expect(result.nodeResponse?.moduleName).toBe('');
    expect(result.usages).toEqual([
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
    'charges call cost and key-dependent cost for $title in Agent execution',
    async ({ systemInputConfig, expectedPoints }) => {
      getSystemToolRuntimeMock.mockResolvedValueOnce({
        id: 'search',
        version: '1.0.0',
        currentCost: 2,
        systemKeyCost: 3,
        secretsVal: {}
      });

      const result = await dispatchTool(
        createDispatchToolProps(
          {
            systemTool: {
              toolId: 'systemTool-search'
            }
          },
          {
            keyword: 'fastgpt',
            system_input_config: systemInputConfig
          }
        )
      );

      expect(result.usages).toEqual([
        {
          moduleName: 'Agent tool',
          toolId: 'search',
          itemType: UsageItemTypeEnum.toolCall,
          totalPoints: expectedPoints
        }
      ]);
    }
  );

  it('should reject HTTP agent tool execution when caller tmb has no parent toolset permission', async () => {
    authAppByTmbIdMock.mockRejectedValueOnce(new Error('unAuthApp'));

    const result = await dispatchTool(
      createDispatchToolProps({
        httpTool: {
          toolId: 'http-victim-toolset/sandbox_echo'
        }
      })
    );

    expect(authAppByTmbIdMock).toHaveBeenCalledWith({
      tmbId: 'caller-tmb',
      appId: 'victim-toolset',
      per: ReadPermissionVal
    });
    expect(getAppVersionByIdMock).not.toHaveBeenCalled();
    expect(runHTTPToolMock).not.toHaveBeenCalled();
    expect(result.response).toBeTruthy();
  });

  it('should authorize HTTP parent toolset before agent tool execution', async () => {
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
    getAppVersionByIdMock.mockResolvedValueOnce({
      nodes: [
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
    });
    runHTTPToolMock.mockResolvedValueOnce({
      data: {
        ok: true
      }
    });

    const result = await dispatchTool(
      createDispatchToolProps({
        httpTool: {
          toolId: 'http-victim-toolset/sandbox_echo'
        }
      })
    );

    expect(authAppByTmbIdMock).toHaveBeenCalledWith({
      tmbId: 'caller-tmb',
      appId: 'victim-toolset',
      per: ReadPermissionVal
    });
    expect(getAppVersionByIdMock).toHaveBeenCalled();
    expect(runHTTPToolMock).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://example.com',
        toolPath: '/echo',
        method: 'post'
      })
    );
    expect(result.response).toBe(JSON.stringify({ ok: true }));
  });

  it('should reject MCP agent tool execution when caller tmb has no parent toolset permission', async () => {
    authAppByTmbIdMock.mockRejectedValueOnce(new Error('unAuthApp'));

    const result = await dispatchTool(
      createDispatchToolProps({
        mcpTool: {
          toolId: 'mcp-victim-toolset/search'
        }
      })
    );

    expect(authAppByTmbIdMock).toHaveBeenCalledWith({
      tmbId: 'caller-tmb',
      appId: 'victim-toolset',
      per: ReadPermissionVal
    });
    expect(getAppVersionByIdMock).not.toHaveBeenCalled();
    expect(mcpToolCallMock).not.toHaveBeenCalled();
    expect(result.response).toBeTruthy();
  });

  it('should preserve MCP user config errors for centralized log classification', async () => {
    const tool = {
      name: 'search',
      description: 'Search',
      inputSchema: { type: 'object', properties: {} }
    };
    authAppByTmbIdMock.mockResolvedValueOnce({
      app: {
        _id: 'victim-toolset',
        modules: [
          {
            toolConfig: {
              mcpToolSet: {
                url: 'https://mcp.example.com',
                toolList: [tool]
              }
            }
          }
        ]
      }
    });
    getAppVersionByIdMock.mockResolvedValueOnce({
      nodes: [
        {
          toolConfig: {
            mcpToolSet: {
              url: 'https://mcp.example.com',
              toolList: [tool]
            }
          }
        }
      ]
    });
    getMCPChildrenMock.mockResolvedValueOnce([tool]);
    mcpToolCallMock.mockRejectedValueOnce(new UserConfigError('Invalid MCP URL'));

    const result = await dispatchTool(
      createDispatchToolProps({
        mcpTool: {
          toolId: 'mcp-victim-toolset/search'
        }
      })
    );

    expect(result.response).toBe('Invalid MCP URL');
    expect(mockLogger.error).toHaveBeenCalledWith('Call tool error', {
      error: expect.objectContaining({ name: 'UserConfigError' })
    });
  });

  it('should inject usageId into systemVar and invokeToken when dispatching tool', async () => {
    const props = createDispatchToolProps({
      systemTool: {
        toolId: 'search/run'
      }
    });
    props.usageId = 'usage-dispatch-1';
    props.runningAppInfo = {
      ...props.runningAppInfo,
      sourceType: 'app',
      sourceId: 'app-id'
    };

    await dispatchTool(props);

    const runParams = runToolStreamMock.mock.calls[0][0];
    expect(runParams.systemVar.chat.usageId).toBe('usage-dispatch-1');
    expect(runParams.systemVar.usageId).toBe('usage-dispatch-1');

    const token = runParams.systemVar.invokeToken as string;
    const [, payload] = token.split('.');
    const tokenPayload = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    expect(tokenPayload.usageId).toBe('usage-dispatch-1');
  });

  it('strips null and non-string empty strings from optional Agent system tool inputs while preserving raw nodeResponse', async () => {
    getSystemToolDetailMock.mockResolvedValueOnce({
      inputSchema: {
        type: 'object',
        properties: {
          keyword: { type: 'string' },
          limit: { type: 'number' },
          offset: { type: 'number' },
          note: { type: 'string' },
          nullableMeta: { type: ['object', 'null'] }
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
    const result = await dispatchTool(
      createDispatchToolProps({ systemTool: { toolId: 'systemTool-search' } }, rawParams)
    );

    expect(result.errorMessage).toBeUndefined();
    expect(runToolStreamMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: {
          keyword: 'fastgpt',
          note: '',
          nullableMeta: null
        }
      })
    );
    expect(result.nodeResponse?.toolInput).toEqual(rawParams);
  });

  it('narrows authorizedModelIds per Agent tool so each tool only inherits its own bound model', async () => {
    const { createTestWorkflowFileContext, runWithTestWorkflowContext } =
      await import('@fastgpt/service/test/core/workflow/dispatch/context/fixtures');
    const { createWorkflowResourceContext } =
      await import('@fastgpt/service/core/workflow/dispatch/context/resource');
    const { dispatchTool: dispatchToolWithoutContext } =
      await import('@fastgpt/service/core/workflow/dispatch/ai/agent/sub/tool');

    const modelA = '65f000000000000000000201';
    const modelB = '65f000000000000000000202';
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
        },
        defaultOnlyModel: {
          type: 'string',
          format: 'modelId',
          default: modelB
        }
      }
    };

    getSystemToolRuntimeMock
      .mockResolvedValueOnce({
        id: 'toolA',
        version: '1.0.0',
        currentCost: 0,
        systemKeyCost: 0,
        secretsVal: {},
        permissions: [PluginPermissionEnum['model:invoke']]
      })
      .mockResolvedValueOnce({
        id: 'toolB',
        version: '1.0.0',
        currentCost: 0,
        systemKeyCost: 0,
        secretsVal: {},
        permissions: [PluginPermissionEnum['model:invoke']]
      });
    getSystemToolDetailMock
      .mockResolvedValueOnce({ inputSchema: toolModelSchema })
      .mockResolvedValueOnce({ inputSchema: toolModelSchema });

    const propsA = createDispatchToolProps({ systemTool: { toolId: 'systemTool-toolA' } });
    propsA.params = { model: modelA };
    propsA.fixedInputBindings = { model: modelA };
    propsA.runningAppInfo = {
      ...propsA.runningAppInfo,
      sourceType: 'app',
      sourceId: 'app-agent-isolated'
    };

    const propsB = createDispatchToolProps({ systemTool: { toolId: 'systemTool-toolB' } });
    propsB.params = { model: modelB };
    propsB.fixedInputBindings = { model: modelB };
    propsB.runningAppInfo = {
      ...propsB.runningAppInfo,
      sourceType: 'app',
      sourceId: 'app-agent-isolated'
    };

    const fileContext = await createTestWorkflowFileContext();
    await runWithTestWorkflowContext(
      { checkIsStopping: () => false, mcpClientMemory: {}, fileContext, resourceContext },
      async () => {
        await dispatchToolWithoutContext(propsA);
        await dispatchToolWithoutContext(propsB);
      }
    );

    const tokenA = runToolStreamMock.mock.calls[0][0].systemVar.invokeToken as string;
    const tokenB = runToolStreamMock.mock.calls[1][0].systemVar.invokeToken as string;
    const payloadA = JSON.parse(Buffer.from(tokenA.split('.')[1], 'base64url').toString('utf8'));
    const payloadB = JSON.parse(Buffer.from(tokenB.split('.')[1], 'base64url').toString('utf8'));

    expect(payloadA.authorizedModelIds).toEqual([modelA]);
    expect(payloadB.authorizedModelIds).toEqual([modelB]);
  });

  it('resolves team tool secret under runningAppInfo.teamId when caller team differs', async () => {
    getSystemToolRuntimeMock.mockResolvedValueOnce({
      id: 'toolA',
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

    const props = createDispatchToolProps(
      { systemTool: { toolId: 'systemTool-toolA' } },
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

    await dispatchTool(props);

    expect(resolveSystemToolInputConfigMock).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: 'app-owner-team',
        toolId: 'systemTool-toolA',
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

  it('does not authorize runtime params outside fixedInputBindings in Agent tool dispatch', async () => {
    const { createTestWorkflowFileContext, runWithTestWorkflowContext } =
      await import('@fastgpt/service/test/core/workflow/dispatch/context/fixtures');
    const { createWorkflowResourceContext } =
      await import('@fastgpt/service/core/workflow/dispatch/context/resource');
    const { dispatchTool: dispatchToolWithoutContext } =
      await import('@fastgpt/service/core/workflow/dispatch/ai/agent/sub/tool');

    const datasetOther = '507f1f77bcf86cd799439021';
    const resourceContext = createWorkflowResourceContext({
      teamId: 'attacker-team',
      resources: [{ type: 'dataset', id: datasetOther }]
    });

    getSystemToolRuntimeMock.mockResolvedValueOnce({
      id: 'toolKb',
      version: '1.0.0',
      currentCost: 0,
      systemKeyCost: 0,
      secretsVal: {},
      permissions: [PluginPermissionEnum['dataset:read']]
    });
    getSystemToolDetailMock.mockResolvedValueOnce({
      inputSchema: {
        type: 'object',
        properties: {
          datasetIds: {
            type: 'array',
            items: { type: 'string' },
            format: 'datasetIds'
          }
        }
      }
    });

    const props = createDispatchToolProps({ systemTool: { toolId: 'systemTool-toolKb' } });
    // Runtime params carry an ID from another node, but fixedInputBindings has no datasetIds binding.
    props.params = { datasetIds: [datasetOther] };
    props.fixedInputBindings = {};
    props.runningAppInfo = {
      ...props.runningAppInfo,
      sourceType: 'app',
      sourceId: 'app-agent-no-cross-node-dataset'
    };

    const fileContext = await createTestWorkflowFileContext();
    await runWithTestWorkflowContext(
      { checkIsStopping: () => false, mcpClientMemory: {}, fileContext, resourceContext },
      async () => {
        await dispatchToolWithoutContext(props);
      }
    );

    const token = runToolStreamMock.mock.calls[0][0].systemVar.invokeToken as string;
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    expect(payload.authorizedDatasetIds).toBeUndefined();
  });

  it('blocks foreign debug:tmbId:* system tools while allowing the debug owner', async () => {
    getSystemToolRuntimeMock.mockClear();
    runToolStreamMock.mockClear();

    const foreignResult = await dispatchTool(
      createDispatchToolProps({
        systemTool: {
          toolId: 'systemTool-debugWeather',
          source: 'debug:tmbId:victim-tmb'
        }
      })
    );
    expect(foreignResult.errorMessage).toBeDefined();
    expect(getSystemToolRuntimeMock).not.toHaveBeenCalled();
    expect(runToolStreamMock).not.toHaveBeenCalled();

    getSystemToolRuntimeMock.mockResolvedValueOnce({
      id: 'debugWeather',
      version: '1.0.0',
      currentCost: 0,
      systemKeyCost: 0,
      secretsVal: {}
    });
    getSystemToolDetailMock.mockResolvedValueOnce({ outputSchema: undefined });
    runToolStreamMock.mockResolvedValueOnce({ output: { ok: true } });

    const ownerResult = await dispatchTool(
      createDispatchToolProps({
        systemTool: {
          toolId: 'systemTool-debugWeather',
          source: 'debug:tmbId:caller-tmb'
        }
      })
    );
    expect(ownerResult.errorMessage).toBeUndefined();
    expect(getSystemToolRuntimeMock).toHaveBeenCalledWith({
      pluginId: 'systemTool-debugWeather',
      source: 'debug:tmbId:caller-tmb',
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

    const result = await dispatchTool(
      createDispatchToolProps({ systemTool: { toolId: 'systemTool-search' } }, {})
    );

    expect(result.errorMessage).toBeUndefined();
    expect(result.nodeResponse).toBeDefined();
    expect('toolInput' in (result.nodeResponse ?? {})).toBe(false);
    expect(result.nodeResponse?.toolRes).toEqual({});
  });
});
