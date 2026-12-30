import {
  createTestWorkflowFileContext,
  runWithTestWorkflowContext as runWithContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AgentToolInputModeEnum } from '@fastgpt/global/core/app/tool/constants';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  NodeInputKeyEnum,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { getAgentRuntimeTools as getAgentRuntimeToolsRaw } from '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/tool/utils';
import type { NodeToolConfigType } from '@fastgpt/global/core/workflow/type/node';

const getAgentRuntimeTools = (
  params: Parameters<typeof getAgentRuntimeToolsRaw>[0]
): ReturnType<typeof getAgentRuntimeToolsRaw> =>
  getAgentRuntimeToolsRaw({
    hasVerifiedMember: true,
    ...params
  });

const {
  authAppByTmbIdMock,
  getAppVersionByIdMock,
  getAppLatestVersionMock,
  findActiveAppByIdMock,
  getMCPChildrenMock,
  getHTTPToolListMock,
  getSystemToolDetailMock,
  assertTeamPluginSourceAccessMock
} = vi.hoisted(() => ({
  authAppByTmbIdMock: vi.fn(),
  getAppVersionByIdMock: vi.fn(),
  getAppLatestVersionMock: vi.fn(),
  findActiveAppByIdMock: vi.fn<AppRepository['findActiveById']>(),
  getMCPChildrenMock: vi.fn(),
  getHTTPToolListMock: vi.fn(),
  getSystemToolDetailMock: vi.fn(),
  assertTeamPluginSourceAccessMock: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: { findActiveById: findActiveAppByIdMock }
  });
});

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authAppByTmbId: authAppByTmbIdMock
}));

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppVersionById: getAppVersionByIdMock,
  getAppLatestVersion: getAppLatestVersionMock
}));

vi.mock('@fastgpt/service/core/app/mcp', () => ({
  getMCPChildren: getMCPChildrenMock
}));

vi.mock('@fastgpt/service/core/app/http', () => ({
  getHTTPToolList: getHTTPToolListMock
}));

vi.mock('@fastgpt/service/support/user/team/controller', () => ({
  getTmbInfoByTmbId: vi.fn().mockResolvedValue({ teamId: 'team_1' })
}));

vi.mock('@fastgpt/service/core/plugin/teamPluginPolicy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/plugin/teamPluginPolicy')>()),
  assertTeamPluginSourceAccess: assertTeamPluginSourceAccessMock
}));

vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: vi.fn(() => ({
      getSystemToolDetail: getSystemToolDetailMock
    }))
  }
}));

vi.mock('@fastgpt/service/common/logger', () => {
  const logCategory = new Proxy(
    {},
    {
      get: () => logCategory
    }
  );

  return {
    LogCategories: logCategory,
    getLogger: vi.fn(() => ({
      warn: vi.fn()
    }))
  };
});

const mcpInputSchema = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description: 'Search query',
      isToolParam: true
    }
  },
  required: ['query']
};

const strippedMcpInputSchema = {
  type: 'object'
};

const httpInputSchema = {
  type: 'object',
  properties: {
    keyword: {
      type: 'string',
      description: 'Keyword',
      'x-tool-description': 'Keyword',
      isToolParam: true
    }
  },
  required: ['keyword']
};

const httpRequestSchema = {
  type: 'object',
  properties: {
    body: {
      type: 'object',
      description: 'Raw request body',
      isToolParam: true
    }
  },
  required: ['body']
};

const httpMixedInputSchema = {
  type: 'object',
  properties: {
    manual: {
      type: 'string',
      description: 'Fixed value',
      'x-tool-description': 'Fixed value',
      isToolParam: false
    },
    generated: {
      type: 'string',
      description: 'Generated value',
      'x-tool-description': 'Generated value',
      isToolParam: true
    }
  },
  required: ['manual', 'generated']
};

const httpMixedRequestSchema = {
  type: 'object',
  properties: {
    manual: { type: 'string', description: 'Fixed value', isToolParam: true },
    generated: { type: 'string', description: 'Generated value', isToolParam: true }
  },
  required: ['manual', 'generated']
};

const systemToolInputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    payload: {
      type: 'object',
      description: 'Structured payload',
      isToolParam: true,
      properties: {
        keyword: {
          type: 'string',
          pattern: '^[a-z]+$'
        },
        count: {
          type: 'integer',
          minimum: 1
        }
      },
      required: ['keyword']
    }
  },
  required: ['payload']
};

const getModelToolSchema = (schema: unknown): unknown => {
  if (Array.isArray(schema)) return schema.map(getModelToolSchema);
  if (!schema || typeof schema !== 'object') return schema;

  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => key !== 'isToolParam')
      .map(([key, value]) => [key, getModelToolSchema(value)])
  );
};

const mcpTool = {
  name: 'search',
  description: 'Search docs',
  inputSchema: mcpInputSchema
};

const mcpToolWithLeadingSlash = {
  ...mcpTool,
  name: '/test'
};

const legacyMcpTool = {
  name: 'legacySearch',
  description: 'Legacy search',
  inputSchema: {
    type: 'object',
    properties: {
      keyword: {
        type: 'string',
        description: 'Keyword'
      }
    },
    required: ['keyword']
  }
};

const httpTool = {
  name: 'create',
  description: 'Create record',
  path: '/records',
  method: 'post',
  inputSchema: httpInputSchema,
  requestSchema: httpRequestSchema,
  outputSchema: {
    type: 'object',
    properties: {}
  }
};

const httpToolWithLeadingSlash = {
  ...httpTool,
  name: '/test'
};

const httpMixedTool = {
  ...httpTool,
  name: 'mixed',
  inputSchema: httpMixedInputSchema,
  requestSchema: httpMixedRequestSchema
};

const legacyHttpTool = {
  ...httpTool,
  inputSchema: {
    type: 'object',
    properties: {
      keyword: {
        type: 'string',
        description: 'Keyword',
        'x-tool-description': 'Keyword'
      }
    },
    required: ['keyword']
  },
  requestSchema: {
    type: 'object',
    properties: {
      keyword: {
        type: 'string',
        description: 'Keyword'
      }
    },
    required: ['keyword']
  }
};

const createToolsetApp = ({
  id,
  type,
  toolConfig
}: {
  id: string;
  type: AppTypeEnum.mcpToolSet | AppTypeEnum.httpToolSet;
  toolConfig?: NodeToolConfigType;
}) => ({
  _id: id,
  teamId: 'team_1',
  tmbId: 'tmb_1',
  type,
  name: `${id} name`,
  avatar: `${id}.png`,
  intro: `${id} intro`,
  updateTime: new Date(),
  modules: [
    {
      nodeId: 'toolset_node',
      flowNodeType: FlowNodeTypeEnum.toolSet,
      name: `${id} node`,
      avatar: `${id}.png`,
      intro: `${id} intro`,
      inputs: [],
      outputs: [],
      ...(toolConfig ? { toolConfig } : {})
    }
  ],
  edges: [],
  chatConfig: {}
});

const createPersonalApp = ({
  id,
  type
}: {
  id: string;
  type: AppTypeEnum.simple | AppTypeEnum.chatAgent | AppTypeEnum.workflow;
}) => ({
  _id: id,
  teamId: 'team_1',
  tmbId: 'tmb_1',
  type,
  name: `${id} name`,
  avatar: `${id}.png`,
  intro: `${id} intro`,
  updateTime: new Date(),
  modules: [],
  edges: [],
  chatConfig: {}
});

describe('getAgentRuntimeTools schema loading', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getMCPChildrenMock.mockImplementation(
      async (app: { modules?: Array<{ toolConfig?: NodeToolConfigType }> }) =>
        app.modules?.[0]?.toolConfig?.mcpToolSet &&
        'toolList' in app.modules[0].toolConfig.mcpToolSet
          ? app.modules[0].toolConfig.mcpToolSet.toolList
          : []
    );
    getHTTPToolListMock.mockImplementation(
      async (app: { modules?: Array<{ toolConfig?: NodeToolConfigType }> }) =>
        app.modules?.[0]?.toolConfig?.httpToolSet &&
        'toolList' in app.modules[0].toolConfig.httpToolSet
          ? app.modules[0].toolConfig.httpToolSet.toolList
          : []
    );
    getSystemToolDetailMock.mockReset();

    authAppByTmbIdMock.mockImplementation(async ({ appId }: { appId: string }) => {
      const app = appMap[appId];
      if (!app) throw new Error(`missing app ${appId}`);
      return { app };
    });

    getAppVersionByIdMock.mockImplementation(
      async ({ app, versionId }: { app: any; versionId?: string }) => ({
        versionId: versionId ?? '',
        versionName: app.name,
        nodes: app.modules,
        edges: app.edges,
        chatConfig: app.chatConfig
      })
    );

    getAppLatestVersionMock.mockImplementation(async (appId: string, app?: any) => ({
      versionId: '',
      versionName: app?.name ?? '',
      nodes: app?.modules ?? [],
      edges: app?.edges ?? [],
      chatConfig: app?.chatConfig ?? {}
    }));

    findActiveAppByIdMock.mockImplementation(async ({ id }) => appMap[id] ?? null);
  });

  const appMap: Record<string, any> = {
    mcp_app: createToolsetApp({
      id: 'mcp_app',
      type: AppTypeEnum.mcpToolSet,
      toolConfig: {
        mcpToolSet: {
          url: 'https://current.example.com',
          headerSecret: {
            Authorization: { value: 'current-secret' }
          },
          toolList: [mcpTool]
        }
      }
    }),
    mcp_slash_app: createToolsetApp({
      id: 'mcp_slash_app',
      type: AppTypeEnum.mcpToolSet,
      toolConfig: {
        mcpToolSet: {
          url: 'https://mcp.example.com',
          headerSecret: {},
          toolList: [mcpToolWithLeadingSlash]
        }
      }
    }),
    '123_app': createToolsetApp({
      id: '123_app',
      type: AppTypeEnum.mcpToolSet,
      toolConfig: {
        mcpToolSet: {
          url: 'https://mcp.example.com',
          headerSecret: {},
          toolList: [mcpTool]
        }
      }
    }),
    legacy_mcp_app: createToolsetApp({
      id: 'legacy_mcp_app',
      type: AppTypeEnum.mcpToolSet
    }),
    legacy_mcp_schema_app: createToolsetApp({
      id: 'legacy_mcp_schema_app',
      type: AppTypeEnum.mcpToolSet,
      toolConfig: {
        mcpToolSet: {
          url: 'https://mcp.example.com',
          headerSecret: {},
          toolList: [legacyMcpTool]
        }
      }
    }),
    stripped_mcp_app: createToolsetApp({
      id: 'stripped_mcp_app',
      type: AppTypeEnum.mcpToolSet,
      toolConfig: {
        mcpToolSet: {
          url: 'https://mcp.example.com',
          headerSecret: {},
          toolList: [
            {
              ...mcpTool,
              inputSchema: strippedMcpInputSchema
            }
          ]
        }
      }
    }),
    http_app: createToolsetApp({
      id: 'http_app',
      type: AppTypeEnum.httpToolSet,
      toolConfig: {
        httpToolSet: {
          baseUrl: 'https://api.example.com',
          headerSecret: {},
          toolList: [httpTool]
        }
      }
    }),
    http_mixed_app: createToolsetApp({
      id: 'http_mixed_app',
      type: AppTypeEnum.httpToolSet,
      toolConfig: {
        httpToolSet: {
          baseUrl: 'https://api.example.com',
          headerSecret: {},
          toolList: [httpMixedTool]
        }
      }
    }),
    http_slash_app: createToolsetApp({
      id: 'http_slash_app',
      type: AppTypeEnum.httpToolSet,
      toolConfig: {
        httpToolSet: {
          baseUrl: 'https://api.example.com',
          headerSecret: {},
          toolList: [httpToolWithLeadingSlash]
        }
      }
    }),
    legacy_http_app: createToolsetApp({
      id: 'legacy_http_app',
      type: AppTypeEnum.httpToolSet,
      toolConfig: {
        httpToolSet: {
          baseUrl: 'https://api.example.com',
          headerSecret: {},
          toolList: [legacyHttpTool]
        }
      }
    }),
    simple_app: createPersonalApp({ id: 'simple_app', type: AppTypeEnum.simple }),
    chat_agent_app: createPersonalApp({
      id: 'chat_agent_app',
      type: AppTypeEnum.chatAgent
    }),
    workflow_app: createPersonalApp({ id: 'workflow_app', type: AppTypeEnum.workflow })
  };

  appMap.empty_schema_tool_app = {
    ...createPersonalApp({ id: 'empty_schema_tool_app', type: AppTypeEnum.workflow }),
    modules: [
      {
        nodeId: 'empty-schema-tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        name: 'Empty schema tool',
        inputs: [
          {
            key: 'query',
            valueType: 'string',
            required: true,
            renderTypeList: [FlowNodeInputTypeEnum.agentGenerated]
          }
        ],
        outputs: [],
        jsonSchema: { type: 'object' },
        toolConfig: {}
      }
    ]
  };

  appMap.legacy_workflow_tool = {
    ...createPersonalApp({ id: 'legacy_workflow_tool', type: AppTypeEnum.workflow }),
    type: AppTypeEnum.workflowTool,
    modules: [
      {
        nodeId: 'plugin-input',
        flowNodeType: FlowNodeTypeEnum.pluginInput,
        name: 'Input',
        inputs: [
          {
            key: 'query',
            label: 'Query',
            value: '',
            valueType: 'string',
            required: true,
            renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
            selectedType: FlowNodeInputTypeEnum.input,
            toolDescription: 'Search query'
          }
        ],
        outputs: []
      }
    ]
  };

  appMap.workflow_with_model_input = {
    ...createPersonalApp({ id: 'workflow_with_model_input', type: AppTypeEnum.workflow }),
    chatConfig: {
      variables: [
        {
          key: 'model',
          label: 'Model',
          type: VariableInputEnum.llmSelect,
          valueType: WorkflowIOValueTypeEnum.string,
          required: true,
          description: ''
        }
      ]
    }
  };

  appMap.workflow_with_external_variable = {
    ...createPersonalApp({ id: 'workflow_with_external_variable', type: AppTypeEnum.workflow }),
    chatConfig: {
      variables: [
        {
          key: 'external',
          label: 'External',
          type: VariableInputEnum.custom,
          valueType: WorkflowIOValueTypeEnum.string,
          required: true,
          description: ''
        }
      ]
    }
  };

  appMap.plugin_with_reference_only_input = {
    ...createPersonalApp({ id: 'plugin_with_reference_only_input', type: AppTypeEnum.workflow }),
    type: AppTypeEnum.workflowTool,
    modules: [
      {
        nodeId: 'plugin-input',
        flowNodeType: FlowNodeTypeEnum.pluginInput,
        name: 'Input',
        inputs: [
          {
            key: 'ref_param',
            label: 'Reference Param',
            description: 'Ref param description',
            value: '',
            valueType: WorkflowIOValueTypeEnum.string,
            required: true,
            renderTypeList: [FlowNodeInputTypeEnum.reference],
            selectedType: FlowNodeInputTypeEnum.reference
          }
        ],
        outputs: []
      }
    ]
  };

  it.each(['simple_app', 'chat_agent_app', 'workflow_app'] as const)(
    'loads %s as a callable tool with agent-generated user input',
    async (appId) => {
      const tools = await getAgentRuntimeTools({
        tmbId: 'tmb_1',
        tools: [{ id: appId, config: {} }]
      });

      expect(tools).toHaveLength(1);
      expect(tools[0].requestSchema.function.parameters).toMatchObject({
        type: 'object',
        properties: {
          [NodeInputKeyEnum.userChatInput]: expect.any(Object)
        }
      });
      expect(tools[0].agentGeneratedInputKeys).toContain(NodeInputKeyEnum.userChatInput);
    }
  );

  it('skips saved Agent tools with unsupported special inputs', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'workflow_with_model_input', config: {} }]
    });

    expect(tools).toEqual([]);
  });

  it('keeps plugin tools whose start node has reference-only inputs without toolDescription', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'plugin_with_reference_only_input', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].agentGeneratedInputKeys).toContain('ref_param');
    expect(tools[0].requestSchema.function.parameters).toMatchObject({
      type: 'object',
      properties: {
        ref_param: expect.objectContaining({
          description: 'Ref param description'
        })
      }
    });
  });

  it('keeps external variables that project to supported manual inputs', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [
        {
          id: 'workflow_with_external_variable',
          inputs: [{ key: 'external', mode: AgentToolInputModeEnum.manual }],
          config: { external: 'configured value' }
        }
      ]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'external',
          selectedType: FlowNodeInputTypeEnum.input,
          value: 'configured value'
        })
      ])
    );
  });

  it('falls back to saved agent-generated inputs when the runtime schema has no properties', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'empty_schema_tool_app', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].requestSchema.function.parameters).toMatchObject({
      type: 'object',
      properties: {
        query: expect.any(Object)
      },
      required: ['query']
    });
  });

  it('uses the configured App version and preserves keep-latest', async () => {
    const fixedVersionTools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'workflow_app', version: 'fixed-version', config: {} }]
    });

    expect(getAppVersionByIdMock).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: 'workflow_app',
        versionId: 'fixed-version'
      })
    );
    expect(fixedVersionTools[0]?.version).toBe('fixed-version');

    getAppVersionByIdMock.mockClear();
    const latestVersionTools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'workflow_app', version: '', config: {} }]
    });

    expect(getAppVersionByIdMock).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: 'workflow_app',
        versionId: ''
      })
    );
    expect(latestVersionTools[0]?.version).toBe('');
  });

  it('loads MCP toolset children with their input schema from the current toolset app', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'mcp_app', version: 'ignored-version', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].requestSchema.function.name).toBe('mcp_app0');
    expect(tools[0].requestSchema.function.description).toBe('mcp_app name/search: Search docs');
    expect(tools[0].requestSchema.function.parameters).toEqual(getModelToolSchema(mcpInputSchema));
    expect(tools[0].toolConfig?.mcpTool).toMatchObject({ toolId: 'mcp-mcp_app/search' });
    expect(tools[0].version).toBe('');
    expect(tools[0].toolConfig).not.toHaveProperty('mcpToolSet');
    expect(tools[0].promptReference).toEqual({
      name: 'mcp_app name',
      ref: {
        type: 'app',
        source: 'team',
        id: 'mcp_app'
      }
    });
    expect(tools[0].childPromptReference).toEqual({
      name: 'mcp_app name/search',
      ref: {
        type: 'app',
        source: 'team',
        id: 'mcp_app/search'
      }
    });
  });

  it('loads a selected MCP tool with its input schema', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'mcp-mcp_app/search', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].id).toBe('mcp_appsearch');
    expect(tools[0].name).toBe('search');
    expect(tools[0].requestSchema.function.name).toBe('mcp_appsearch');
    expect(tools[0].requestSchema.function.description).toBe('search: Search docs');
    expect(tools[0].requestSchema.function.parameters).toEqual(getModelToolSchema(mcpInputSchema));
    expect(tools[0].toolConfig?.mcpTool).toMatchObject({ toolId: 'mcp-mcp_app/search' });
  });

  it('does not persist runtime MCP connection data in expanded Agent tools', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [
        {
          id: 'mcp_app',
          config: {},
          toolConfig: {
            mcpToolSet: {
              toolId: 'mcp_app',
              toolList: [mcpTool]
            }
          }
        }
      ]
    });

    expect(tools[0].toolConfig?.mcpTool).toMatchObject({ toolId: 'mcp-mcp_app/search' });
    expect(tools[0].toolConfig).not.toHaveProperty('mcpToolSet');
  });

  it('uses the current MCP configuration for a selected tool', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'mcp-mcp_app/search', version: 'ignored-version', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(getAppVersionByIdMock).not.toHaveBeenCalled();
    expect(tools[0].version).toBe('');
    expect(tools[0].toolConfig?.mcpTool).toMatchObject({ toolId: 'mcp-mcp_app/search' });
    expect(tools[0].toolConfig).not.toHaveProperty('mcpToolSet');
  });

  it('uses the dedicated Agent input mode at runtime', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [
        {
          id: 'mcp-mcp_app/search',
          config: {},
          inputs: [
            {
              key: 'query',
              mode: AgentToolInputModeEnum.agentGenerated
            }
          ]
        }
      ]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].inputs[0]).toMatchObject({
      key: 'query',
      selectedType: FlowNodeInputTypeEnum.agentGenerated,
      renderTypeList: [
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.input,
        FlowNodeInputTypeEnum.reference
      ]
    });
    expect(tools[0].requestSchema.function.parameters).toEqual(getModelToolSchema(mcpInputSchema));
  });

  it('loads a selected MCP tool whose name starts with slash', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'mcp-mcp_slash_app//test', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].id).toBe('mcp_slash_apptest');
    expect(tools[0].name).toBe('/test');
    expect(tools[0].toolConfig?.mcpTool).toMatchObject({ toolId: 'mcp-mcp_slash_app//test' });
  });

  it('keeps legacy 3-segment MCP tool id compatibility when loading a persisted single child tool', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'mcp-mcp_app/catalog/search', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('search');
    expect(tools[0].toolConfig?.mcpTool).toMatchObject({ toolId: 'mcp-mcp_app/search' });
    expect(tools[0].promptReference).toEqual({
      name: 'search',
      legacyExactKeys: ['mcp-mcp_app/catalog/search'],
      ref: {
        type: 'app',
        source: 'team',
        id: 'mcp_app/search'
      }
    });
  });

  it('prefixes tool function name only when the runtime tool id starts with a number', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'mcp-123_app/search', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].id).toBe('123_appsearch');
    expect(tools[0].requestSchema.function.name).toBe('t123_appsearch');
    expect(tools[0].requestSchema.function.parameters).toEqual(getModelToolSchema(mcpInputSchema));
  });

  it('uses the current MCP toolset when an Agent snapshot has a stripped schema', async () => {
    getMCPChildrenMock.mockResolvedValue([
      {
        avatar: 'mcp_app.png',
        id: 'mcp-mcp_app/search',
        ...mcpTool
      }
    ]);

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [
        {
          id: 'mcp_app',
          config: {},
          toolConfig: {
            mcpToolSet: {
              url: '',
              toolList: [
                {
                  ...mcpTool,
                  inputSchema: strippedMcpInputSchema
                }
              ]
            }
          }
        }
      ]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].requestSchema.function.parameters).toEqual(getModelToolSchema(mcpInputSchema));
  });

  it('fills stripped selected MCP tool schema from runtime children', async () => {
    getMCPChildrenMock.mockResolvedValue([
      {
        avatar: 'stripped_mcp_app.png',
        id: 'mcp-stripped_mcp_app/search',
        ...mcpTool
      }
    ]);

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'mcp-stripped_mcp_app/search', config: {} }]
    });

    expect(getMCPChildrenMock).toHaveBeenCalledWith(appMap.stripped_mcp_app);
    expect(tools).toHaveLength(1);
    expect(tools[0].requestSchema.function.parameters).toEqual(getModelToolSchema(mcpInputSchema));
  });

  it('loads legacy MCP toolset children from stored child tool data', async () => {
    getMCPChildrenMock.mockResolvedValue([
      {
        avatar: 'legacy_mcp_app.png',
        id: 'mcp-legacy_mcp_app/search',
        ...mcpTool
      }
    ]);

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'legacy_mcp_app', config: {} }]
    });

    expect(getMCPChildrenMock).toHaveBeenCalledWith(appMap.legacy_mcp_app);
    expect(tools).toHaveLength(1);
    expect(tools[0].requestSchema.function.name).toBe('legacy_mcp_app0');
    expect(tools[0].requestSchema.function.parameters).toEqual(getModelToolSchema(mcpInputSchema));
    expect(tools[0].toolConfig?.mcpTool).toMatchObject({ toolId: 'mcp-legacy_mcp_app/search' });
  });

  it('loads a selected legacy MCP tool with its input schema', async () => {
    getMCPChildrenMock.mockResolvedValue([
      {
        avatar: 'legacy_mcp_app.png',
        id: 'mcp-legacy_mcp_app/search',
        ...mcpTool
      }
    ]);

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'mcp-legacy_mcp_app/search', config: {} }]
    });

    expect(getMCPChildrenMock).toHaveBeenCalledWith(appMap.legacy_mcp_app);
    expect(tools).toHaveLength(1);
    expect(tools[0].id).toBe('legacy_mcp_appsearch');
    expect(tools[0].name).toBe('search');
    expect(tools[0].requestSchema.function.parameters).toEqual(getModelToolSchema(mcpInputSchema));
    expect(tools[0].toolConfig?.mcpTool).toMatchObject({ toolId: 'mcp-legacy_mcp_app/search' });
  });

  it('loads an MCP tool without isToolParam as an agent tool', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'mcp-legacy_mcp_schema_app/legacySearch', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].requestSchema.function.parameters).toMatchObject({
      type: 'object',
      properties: {
        keyword: expect.any(Object)
      }
    });
  });

  it('loads HTTP toolset children with their request schema from the current toolset app', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'http_app', version: 'ignored-version', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].requestSchema.function.name).toBe('http_app0');
    expect(tools[0].requestSchema.function.description).toBe('http_app name/create: Create record');
    expect(tools[0].requestSchema.function.parameters).toEqual(
      getModelToolSchema(httpRequestSchema)
    );
    expect(tools[0].requestSchema.function.parameters).not.toEqual(httpInputSchema);
    expect(tools[0].toolConfig?.httpTool).toMatchObject({ toolId: 'http-http_app/create' });
    expect(tools[0].version).toBe('');
    expect(tools[0].promptReference).toEqual({
      name: 'http_app name',
      ref: {
        type: 'app',
        source: 'team',
        id: 'http_app'
      }
    });
    expect(tools[0].childPromptReference).toEqual({
      name: 'http_app name/create',
      ref: {
        type: 'app',
        source: 'team',
        id: 'http_app/create'
      }
    });
  });

  it.each([
    { source: 'mcp', appId: 'mcp_app', toolName: 'search', authorization: 'snapshot' },
    { source: 'http', appId: 'http_app', toolName: 'create', authorization: 'snapshot' },
    { source: 'mcp', appId: 'mcp_app', toolName: 'search', authorization: 'member' },
    { source: 'http', appId: 'http_app', toolName: 'create', authorization: 'member' },
    { source: 'mcp', appId: 'mcp_app', toolName: 'search', authorization: 'denied' },
    { source: 'http', appId: 'http_app', toolName: 'create', authorization: 'denied' }
  ])(
    'loads $source child tools using $authorization authorization',
    async ({ source, appId, toolName, authorization }) => {
      if (authorization === 'denied') {
        authAppByTmbIdMock.mockRejectedValueOnce(AppErrEnum.unAuthApp);
      }
      const tools = await runWithContext(
        {
          checkIsStopping: () => false,
          fileContext: await createTestWorkflowFileContext(),

          mcpClientMemory: {},
          resourceContext: {
            isRoot: false,
            resourceMap: new Map([
              [
                `tool:${appId}`,
                {
                  type: 'tool',
                  id: appId,
                  data: { toolNames: [authorization === 'snapshot' ? toolName : 'otherTool'] }
                }
              ]
            ])
          }
        },
        () =>
          getAgentRuntimeTools({
            tmbId: 'tmb_1',
            tools: [{ id: `${source}-${appId}/${toolName}`, config: {} }]
          })
      );

      expect(tools).toHaveLength(authorization === 'denied' ? 0 : 1);
      if (authorization === 'snapshot') {
        expect(authAppByTmbIdMock).not.toHaveBeenCalled();
      } else {
        expect(authAppByTmbIdMock).toHaveBeenCalledOnce();
      }
      if (authorization !== 'denied') expect(tools[0].name).toBe(toolName);
    }
  );

  it.each([
    { appId: 'mcp_app', tool: mcpTool },
    { appId: 'http_app', tool: httpTool }
  ])('keeps snapshot child selection when expanding $appId', async ({ appId, tool }) => {
    const children = [tool, { ...tool, name: 'otherTool' }];
    getMCPChildrenMock.mockResolvedValue(children);
    getHTTPToolListMock.mockResolvedValue(children);

    const tools = await runWithContext(
      {
        checkIsStopping: () => false,
        fileContext: await createTestWorkflowFileContext(),

        mcpClientMemory: {},
        resourceContext: {
          isRoot: false,
          resourceMap: new Map([
            [`tool:${appId}`, { type: 'tool', id: appId, data: { toolNames: [tool.name] } }]
          ])
        }
      },
      () => getAgentRuntimeTools({ tmbId: 'tmb_1', tools: [{ id: appId, config: {} }] })
    );

    expect(tools).toHaveLength(1);
    const mcpTool = tools[0].toolConfig?.mcpTool;
    const httpTool = tools[0].toolConfig?.httpTool;
    const toolId =
      mcpTool && 'toolId' in mcpTool
        ? mcpTool.toolId
        : httpTool && 'toolId' in httpTool
          ? httpTool.toolId
          : undefined;
    expect(toolId).toContain(`/${tool.name}`);
    expect(authAppByTmbIdMock).not.toHaveBeenCalled();
  });

  it('loads a selected HTTP tool with its request schema', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'http-http_app/create', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].id).toBe('http_appcreate');
    expect(tools[0].name).toBe('create');
    expect(tools[0].requestSchema.function.name).toBe('http_appcreate');
    expect(tools[0].requestSchema.function.description).toBe('create: Create record');
    expect(tools[0].requestSchema.function.parameters).toEqual(
      getModelToolSchema(httpRequestSchema)
    );
    expect(tools[0].requestSchema.function.parameters).not.toEqual(httpInputSchema);
    expect(tools[0].toolConfig?.httpTool).toMatchObject({ toolId: 'http-http_app/create' });
  });

  it('filters HTTP model schema by inputSchema mode before using requestSchema properties', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [
        {
          id: 'http-http_mixed_app/mixed',
          config: { manual: 'fixed value' }
        }
      ]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].requestSchema.function.parameters).toMatchObject({
      type: 'object',
      properties: {
        generated: expect.any(Object)
      },
      required: ['generated']
    });
    expect(tools[0].requestSchema.function.parameters?.properties).not.toHaveProperty('manual');
    expect(tools[0].agentGeneratedInputKeys).toEqual(['generated']);
    expect(tools[0].params).toEqual({ manual: 'fixed value' });
  });

  it('preserves HTTP input modes when expanding a toolset', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'http_mixed_app', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'manual',
          selectedType: FlowNodeInputTypeEnum.input
        }),
        expect.objectContaining({
          key: 'generated',
          selectedType: FlowNodeInputTypeEnum.agentGenerated
        })
      ])
    );
    expect(tools[0].requestSchema.function.parameters?.properties).toEqual({
      generated: expect.any(Object)
    });
    expect(tools[0].requestSchema.function.parameters?.required).toEqual(['generated']);
  });

  it('falls back to member permissions when an MCP tool is not in the resource snapshot', async () => {
    const tools = await runWithContext(
      {
        checkIsStopping: () => false,
        fileContext: await createTestWorkflowFileContext(),
        mcpClientMemory: {},
        resourceContext: {
          teamId: 'team_1',
          isRoot: false,
          resourceMap: new Map()
        }
      },
      () =>
        getAgentRuntimeTools({
          tmbId: 'tmb_1',
          tools: [{ id: 'mcp-mcp_app/search', config: {} }]
        })
    );

    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('search');
    expect(authAppByTmbIdMock).toHaveBeenCalledWith(
      expect.objectContaining({ appId: 'mcp_app', tmbId: 'tmb_1' })
    );
  });

  it('loads a personal Agent tool from a tool resource snapshot', async () => {
    const resource = { type: 'tool' as const, id: 'workflow_app' };
    const tools = await runWithContext(
      {
        checkIsStopping: () => false,
        fileContext: await createTestWorkflowFileContext(),
        mcpClientMemory: {},
        resourceContext: {
          teamId: 'team_1',
          isRoot: false,
          resourceMap: new Map([['tool:workflow_app', resource]])
        }
      },
      () =>
        getAgentRuntimeTools({
          tmbId: 'tmb_1',
          tools: [{ id: 'workflow_app', config: {} }]
        })
    );

    expect(tools).toHaveLength(1);
    expect(tools[0].type).toBe('workflow');
    expect(authAppByTmbIdMock).not.toHaveBeenCalled();
  });

  it('loads a legacy HTTP tool without isToolParam as an agent tool', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'http-legacy_http_app/create', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].requestSchema.function.parameters).toMatchObject({
      type: 'object',
      properties: {
        keyword: expect.any(Object)
      }
    });
  });

  it('loads a selected HTTP tool whose name starts with slash', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'http-http_slash_app//test', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].id).toBe('http_slash_apptest');
    expect(tools[0].name).toBe('/test');
    expect(tools[0].toolConfig?.httpTool).toMatchObject({ toolId: 'http-http_slash_app//test' });
  });

  it('loads system toolset children with parent prompt reference name', async () => {
    getSystemToolDetailMock.mockResolvedValue({
      id: 'systemTool-metaso',
      name: '秘塔搜索',
      avatar: 'metaso.png',
      intro: '搜索工具集',
      status: 'active',
      source: 'system',
      isToolSet: true,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      tags: [],
      author: '',
      version: '1.0.0',
      isLatestVersion: true,
      children: [
        {
          id: 'search',
          name: '搜索网页',
          description: '搜索网页内容',
          currentCost: 0,
          systemKeyCost: 0
        }
      ]
    });

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'systemTool-metaso', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('搜索网页');
    expect(tools[0].promptReference).toEqual({
      name: '秘塔搜索',
      ref: {
        type: 'plugin',
        source: 'system',
        id: 'metaso'
      }
    });
    expect(tools[0].childPromptReference).toEqual({
      name: '搜索网页',
      ref: {
        type: 'plugin',
        source: 'system',
        id: 'metaso/search'
      }
    });
  });

  it('loads system tool params from its original input schema', async () => {
    getSystemToolDetailMock.mockResolvedValue({
      id: 'systemTool-gpjj5s',
      name: '热榜工具',
      avatar: 'hot-list.png',
      intro: '获取热榜信息，支持36氪、知乎、微博、掘金、头条等多个平台',
      status: 'active',
      source: 'system',
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      tags: [],
      author: '',
      version: '1.0.0',
      isLatestVersion: true,
      inputSchema: systemToolInputSchema
    });

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'systemTool-gpjj5s', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].requestSchema.function.name).toBe('gpjj5s');
    expect(tools[0].requestSchema.function.parameters).toEqual(
      getModelToolSchema(systemToolInputSchema)
    );
  });

  it('uses plugin intro instead of legacy toolDescription for model descriptions', async () => {
    getSystemToolDetailMock.mockResolvedValue({
      id: 'systemTool-search',
      name: { en: 'Document search', 'zh-CN': '文档搜索' },
      intro: { en: 'Search summary', 'zh-CN': '搜索简介' },
      toolDescription: { en: 'Legacy tool description', 'zh-CN': '旧工具级描述' },
      avatar: 'search.png',
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      tags: [],
      author: '',
      version: '1.0.0',
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: {
            type: 'string',
            isToolParam: true,
            'x-i18n': { title: { en: 'Query', 'zh-CN': '查询' } }
          }
        }
      }
    });

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      lang: 'zh-CN',
      tools: [{ id: 'systemTool-search', metadataLocale: 'en', config: {} }]
    });

    expect(tools[0].name).toBe('Document search');
    expect(tools[0].inputs.find((input) => input.key === 'query')?.label).toBe('Query');
    expect(tools[0].requestSchema.function.description).toBe('Document search: Search summary');
    expect(
      (
        tools[0].requestSchema.function.parameters?.properties as
          | Record<string, unknown>
          | undefined
      )?.query
    ).toEqual({
      type: 'string'
    });

    getSystemToolDetailMock.mockResolvedValue({
      id: 'systemTool-empty-intro',
      name: 'Search',
      intro: '',
      toolDescription: 'Legacy tool description',
      avatar: 'search.png',
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      tags: [],
      author: '',
      version: '1.0.0',
      inputSchema: { type: 'object', properties: {} }
    });

    const emptyIntroTools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'systemTool-empty-intro', config: {} }]
    });

    expect(emptyIntroTools[0].requestSchema.function.description).toBe('Search');
  });

  it('uses saved modes before recommendations and recommends modes for new inputs', async () => {
    getSystemToolDetailMock.mockResolvedValue({
      id: 'systemTool-search',
      name: 'Search',
      avatar: 'search.png',
      intro: 'Search tool',
      status: 'active',
      source: 'system',
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      tags: [],
      author: '',
      version: '1.0.0',
      isLatestVersion: true,
      inputSchema: {
        type: 'object',
        properties: {
          manual: { type: 'string', isToolParam: true },
          generated: { type: 'string', isToolParam: false },
          newInput: { type: 'string', isToolParam: true }
        },
        required: ['manual', 'generated', 'newInput']
      }
    });

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [
        {
          id: 'systemTool-search',
          inputs: [
            { key: 'manual', mode: AgentToolInputModeEnum.manual },
            { key: 'generated', mode: AgentToolInputModeEnum.agentGenerated }
          ],
          config: {
            manual: 'fixed value',
            generated: 'legacy fixed value'
          }
        }
      ]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'manual',
          selectedType: FlowNodeInputTypeEnum.input
        }),
        expect.objectContaining({
          key: 'generated',
          selectedType: FlowNodeInputTypeEnum.agentGenerated
        }),
        expect.objectContaining({
          key: 'newInput',
          selectedType: FlowNodeInputTypeEnum.agentGenerated
        })
      ])
    );
    expect(tools[0].requestSchema.function.parameters).toMatchObject({
      properties: {
        generated: expect.any(Object),
        newInput: expect.any(Object)
      },
      required: ['generated', 'newInput']
    });
    expect(tools[0].requestSchema.function.parameters?.properties).not.toHaveProperty('manual');
    expect(tools[0].params).toEqual({ manual: 'fixed value' });
  });

  it('restores Agent-generated defaults for legacy system tools without inputs', async () => {
    getSystemToolDetailMock.mockResolvedValue({
      id: 'systemTool-legacy',
      name: 'Legacy tool',
      avatar: 'legacy.png',
      intro: 'Legacy tool',
      status: 'active',
      source: 'system',
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      isLatestVersion: true,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', isToolParam: false }
        },
        required: ['query']
      }
    });

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'systemTool-legacy', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'query',
          selectedType: FlowNodeInputTypeEnum.agentGenerated
        })
      ])
    );
  });

  it('keeps commercial workflow tools as commercial runtime tools when list source is system', async () => {
    getSystemToolDetailMock.mockResolvedValue({
      id: 'commercial-workflow-tool',
      name: 'Workflow Tool',
      avatar: 'workflow.png',
      intro: 'Workflow tool',
      status: 'active',
      source: 'system',
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      associatedPluginId: 'workflow_app',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            isToolParam: true
          }
        },
        required: ['query']
      }
    });

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'commercial-workflow-tool', source: 'system', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].type).toBe('commercialTool');
    expect(tools[0].id).toBe('workflow-tool');
  });

  it('keeps workflow internal defaults at runtime but hides them from the model schema', async () => {
    getSystemToolDetailMock.mockResolvedValue({
      id: 'commercial-workflow-tool',
      name: 'Workflow Tool',
      avatar: 'workflow.png',
      intro: 'Workflow tool',
      status: 'active',
      source: 'system',
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      associatedPluginId: 'workflow_app',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            isToolParam: true
          },
          internal: {
            type: 'number',
            default: 7,
            'x-fastgpt-node-input': {
              valueType: 'number',
              defaultValue: 7,
              renderTypeList: [FlowNodeInputTypeEnum.hidden]
            }
          }
        },
        required: ['query', 'internal']
      }
    });

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'commercial-workflow-tool', source: 'system', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'internal',
          defaultValue: 7,
          renderTypeList: [FlowNodeInputTypeEnum.hidden]
        })
      ])
    );
    expect(tools[0].requestSchema.function.parameters).toMatchObject({
      properties: {
        query: expect.any(Object)
      },
      required: ['query']
    });
    expect((tools[0].requestSchema.function.parameters as any).properties.internal).toBeUndefined();
    expect(tools[0].agentGeneratedInputKeys).not.toContain('internal');
    expect(tools[0].params).toMatchObject({ internal: 7 });
  });

  it('parses validated JSON editor text into native runtime values', async () => {
    getSystemToolDetailMock.mockResolvedValue({
      id: 'commercial-workflow-tool',
      name: 'Workflow Tool',
      avatar: 'workflow.png',
      intro: 'Workflow tool',
      status: 'active',
      source: 'system',
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      associatedPluginId: 'workflow_app',
      inputSchema: {
        type: 'object',
        properties: {
          payload: {
            type: 'object',
            'x-fastgpt-node-input': {
              valueType: 'object',
              renderTypeList: [FlowNodeInputTypeEnum.JSONEditor],
              selectedType: FlowNodeInputTypeEnum.JSONEditor
            }
          },
          label: {
            type: 'string',
            'x-fastgpt-node-input': {
              valueType: 'string',
              renderTypeList: [FlowNodeInputTypeEnum.JSONEditor],
              selectedType: FlowNodeInputTypeEnum.JSONEditor
            }
          },
          nullable: {
            type: ['string', 'null'],
            'x-fastgpt-node-input': {
              valueType: 'any',
              renderTypeList: [FlowNodeInputTypeEnum.JSONEditor],
              selectedType: FlowNodeInputTypeEnum.JSONEditor
            }
          },
          optionalBlank: {
            type: 'object',
            'x-fastgpt-node-input': {
              valueType: 'object',
              renderTypeList: [FlowNodeInputTypeEnum.JSONEditor],
              selectedType: FlowNodeInputTypeEnum.JSONEditor
            }
          }
        }
      }
    });

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [
        {
          id: 'commercial-workflow-tool',
          source: 'system',
          inputs: [
            { key: 'payload', mode: AgentToolInputModeEnum.manual },
            { key: 'label', mode: AgentToolInputModeEnum.manual },
            { key: 'nullable', mode: AgentToolInputModeEnum.manual },
            { key: 'optionalBlank', mode: AgentToolInputModeEnum.manual }
          ],
          config: {
            payload: '{"enabled":true}',
            label: '"text"',
            nullable: 'null',
            optionalBlank: '   '
          }
        }
      ]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].params).toEqual({
      payload: { enabled: true },
      label: 'text',
      nullable: null
    });
  });

  it('does not register a tool with invalid persisted JSON editor text', async () => {
    getSystemToolDetailMock.mockResolvedValue({
      id: 'commercial-workflow-tool',
      name: 'Workflow Tool',
      avatar: 'workflow.png',
      intro: 'Workflow tool',
      status: 'active',
      source: 'system',
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      associatedPluginId: 'workflow_app',
      inputSchema: {
        type: 'object',
        properties: {
          payload: {
            type: 'object',
            'x-fastgpt-node-input': {
              valueType: 'object',
              renderTypeList: [FlowNodeInputTypeEnum.JSONEditor],
              selectedType: FlowNodeInputTypeEnum.JSONEditor
            }
          }
        }
      }
    });

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [
        {
          id: 'commercial-workflow-tool',
          source: 'system',
          inputs: [{ key: 'payload', mode: AgentToolInputModeEnum.manual }],
          config: { payload: '{"enabled":' }
        }
      ]
    });

    expect(tools).toEqual([]);
  });

  it('projects system workflow external variables to Agent manual inputs', async () => {
    getSystemToolDetailMock.mockResolvedValue({
      id: 'commercial-workflow-tool',
      name: 'Workflow Tool',
      avatar: 'workflow.png',
      intro: 'Workflow tool',
      status: 'active',
      source: 'system',
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      associatedPluginId: 'workflow_app',
      inputSchema: {
        type: 'object',
        properties: {
          externalVariable: {
            type: 'string',
            default: 'fallback',
            'x-fastgpt-node-input': {
              valueType: 'string',
              defaultValue: 'fallback',
              renderTypeList: [FlowNodeInputTypeEnum.customVariable],
              selectedType: FlowNodeInputTypeEnum.customVariable
            }
          }
        },
        required: ['externalVariable']
      }
    });

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [
        {
          id: 'commercial-workflow-tool',
          source: 'system',
          inputs: [{ key: 'externalVariable', mode: AgentToolInputModeEnum.manual }],
          config: { externalVariable: 'configured value' }
        }
      ]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'externalVariable',
          canAgentGenerated: true,
          renderTypeList: [
            FlowNodeInputTypeEnum.agentGenerated,
            FlowNodeInputTypeEnum.reference,
            FlowNodeInputTypeEnum.input
          ],
          selectedType: FlowNodeInputTypeEnum.input,
          value: 'configured value'
        })
      ])
    );
    expect(tools[0].requestSchema.function).not.toHaveProperty('parameters');
    expect(tools[0].agentGeneratedInputKeys).not.toContain('externalVariable');
    expect(tools[0].params).toMatchObject({ externalVariable: 'configured value' });
  });

  it('keeps debug source in selected system tool config', async () => {
    getSystemToolDetailMock.mockResolvedValue({
      id: 'systemTool-gpjj5s',
      name: '热榜工具',
      avatar: 'hot-list.png',
      intro: '获取热榜信息',
      status: 'active',
      source: 'debug:tmbId:tmb-1',
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      tags: [],
      author: '',
      version: '1.0.0',
      isLatestVersion: true,
      inputSchema: systemToolInputSchema
    });

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb-1',
      tools: [
        {
          id: 'systemTool-gpjj5s',
          source: 'debug:tmbId:tmb-1',
          toolConfig: {
            systemTool: {
              toolId: 'systemTool-gpjj5s',
              source: 'debug:tmbId:tmb-1'
            }
          },
          config: {}
        }
      ]
    });

    expect(getSystemToolDetailMock).toHaveBeenCalledWith({
      pluginId: 'systemTool-gpjj5s',
      lang: 'en',
      source: 'debug:tmbId:tmb-1'
    });
    expect(tools[0].toolConfig?.systemTool).toEqual({
      toolId: 'systemTool-gpjj5s',
      source: 'debug:tmbId:tmb-1'
    });
    const expectedId = hashStr('debug:tmbId:tmb-1:gpjj5s').slice(0, 16);
    expect(tools[0].id).toBe(expectedId);
    expect(tools[0].requestSchema.function.name).toBe(`t${expectedId}`);
  });

  it('uses distinct runtime ids for system, team and debug copies of the same plugin', async () => {
    getSystemToolDetailMock.mockImplementation(async ({ source }: { source: string }) => ({
      id: 'systemTool-weather',
      name: 'Weather',
      avatar: 'weather.png',
      intro: 'Weather',
      status: 'active',
      source,
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      tags: [],
      author: '',
      version: '1.0.0',
      isLatestVersion: true,
      inputSchema: systemToolInputSchema
    }));

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb-1',
      tools: [
        { id: 'systemTool-weather', source: 'system', config: {} },
        { id: 'systemTool-weather', source: 'teamId:team_1', config: {} },
        { id: 'systemTool-weather', source: 'debug:tmbId:tmb-1', config: {} }
      ]
    });

    expect(tools.map((tool) => tool.id)).toEqual([
      'weather',
      hashStr('teamId:team_1:weather').slice(0, 16),
      hashStr('debug:tmbId:tmb-1:weather').slice(0, 16)
    ]);
    expect(tools.map((tool) => tool.requestSchema.function.name)).toEqual([
      'weather',
      `t${hashStr('teamId:team_1:weather').slice(0, 16)}`,
      `t${hashStr('debug:tmbId:tmb-1:weather').slice(0, 16)}`
    ]);
    expect(tools.map((tool) => tool.toolConfig?.systemTool?.source)).toEqual([
      undefined,
      'teamId:team_1',
      'debug:tmbId:tmb-1'
    ]);
  });

  it('skips foreign debug source tools before reading SystemToolRepo', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb-attacker',
      tools: [{ id: 'systemTool-weather', source: 'debug:tmbId:tmb-victim', config: {} }]
    });

    expect(tools).toEqual([]);
    expect(getSystemToolDetailMock).not.toHaveBeenCalled();
  });

  it('keeps runtime ids distinct after normalizing plugin ids', async () => {
    getSystemToolDetailMock.mockImplementation(async ({ source }: { source: string }) => ({
      id: 'systemTool-weather',
      name: 'Weather',
      avatar: 'weather.png',
      intro: 'Weather',
      status: 'active',
      source,
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      tags: [],
      author: '',
      version: '1.0.0',
      isLatestVersion: true,
      inputSchema: systemToolInputSchema
    }));

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [
        { id: 'systemTool-foo.bar', source: 'teamId:team_1', config: {} },
        { id: 'systemTool-foobar', source: 'teamId:team_1', config: {} }
      ]
    });

    expect(tools.map((tool) => tool.id)).toEqual([
      hashStr('teamId:team_1:foo.bar').slice(0, 16),
      hashStr('teamId:team_1:foobar').slice(0, 16)
    ]);
    expect(new Set(tools.map((tool) => tool.id)).size).toBe(2);
  });

  it('omits parameters for an Agent tool without agent-generated inputs', async () => {
    getSystemToolDetailMock.mockResolvedValue({
      id: 'systemTool-gpjj5s',
      name: '热榜工具',
      avatar: 'hot-list.png',
      intro: '获取热榜信息，支持36氪、知乎、微博、掘金、头条等多个平台',
      status: 'active',
      source: 'system',
      isToolSet: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      tags: [],
      author: '',
      version: '1.0.0',
      isLatestVersion: true
    });

    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [{ id: 'systemTool-gpjj5s', config: {} }]
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].requestSchema.function.name).toBe('gpjj5s');
    expect(tools[0].requestSchema.function).not.toHaveProperty('parameters');
    expect(tools[0].agentGeneratedInputKeys).toEqual([]);
  });

  it('injects optional resumeAgentId parameter only for chatAgent tools and not plain workflow apps', async () => {
    const tools = await getAgentRuntimeTools({
      tmbId: 'tmb_1',
      tools: [
        { id: 'chat_agent_app', config: {} },
        { id: 'workflow_app', config: {} }
      ]
    });

    const chatAgentTool = tools.find((item) => item.id === 'chat_agent_app');
    const workflowTool = tools.find((item) => item.id === 'workflow_app');

    const getResumeAgentIdSchema = (properties: unknown) =>
      typeof properties === 'object' && properties !== null && 'resumeAgentId' in properties
        ? properties.resumeAgentId
        : undefined;

    expect(chatAgentTool?.agentGeneratedInputKeys).toContain('resumeAgentId');
    expect(chatAgentTool?.supportsResumeAgentId).toBe(true);
    expect(
      getResumeAgentIdSchema(chatAgentTool?.requestSchema.function.parameters?.properties)
    ).toMatchObject({
      type: 'string'
    });
    expect(chatAgentTool?.requestSchema.function.parameters?.required ?? []).not.toContain(
      'resumeAgentId'
    );

    expect(workflowTool?.agentGeneratedInputKeys).not.toContain('resumeAgentId');
    expect(workflowTool?.supportsResumeAgentId).toBeUndefined();
    expect(
      getResumeAgentIdSchema(workflowTool?.requestSchema.function.parameters?.properties)
    ).toBeUndefined();
  });
});
