import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import {
  AppVersionReadSchema,
  type AppVersionDTO,
  type AppVersionRepository,
  type AppVersionWorkflowDTO
} from '@fastgpt/dal/db/repos/appVersion/repo.type';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type { AppResourcesType } from '@fastgpt/global/core/app/type';
import { getHTTPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/httpTool/utils';
import { getMCPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/mcpTool/utils';
import { ContentTypes, NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  CreateAppBodySchema,
  GetAppDetailResponseSchema
} from '@fastgpt/global/openapi/core/app/common/api';
import {
  GetAppVersionDetailResponseSchema,
  GetLatestAppVersionResponseSchema,
  PublishHttpToolSetAppBodySchema
} from '@fastgpt/global/openapi/core/app/version/api';
import { AppPermission } from '@fastgpt/global/support/permission/app/controller';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  StoreNodeItemReadSchema,
  type StoreNodeItemType
} from '@fastgpt/global/core/workflow/type/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const {
  findByIdAndAppIdMock,
  findLatestByAppIdMock,
  findLatestPublishedByAppIdMock,
  findIdByIdAndAppIdMock,
  findLatestPublishedIdByAppIdMock,
  findWorkflowsByIdsMock,
  findLatestPublishedWorkflowsByAppIdsMock,
  updateNodesAndResourcesByIdAndAppIdMock,
  findAppByIdMock,
  findAppTypeByIdMock,
  findPublishedPointerByIdMock,
  repairOrTouchPublishedVersionMock
} = vi.hoisted(() => ({
  findByIdAndAppIdMock: vi.fn<AppVersionRepository['findByIdAndAppId']>(),
  findLatestByAppIdMock: vi.fn<AppVersionRepository['findLatestByAppId']>(),
  findLatestPublishedByAppIdMock: vi.fn<AppVersionRepository['findLatestPublishedByAppId']>(),
  findIdByIdAndAppIdMock: vi.fn<AppVersionRepository['findIdByIdAndAppId']>(),
  findLatestPublishedIdByAppIdMock: vi.fn<AppVersionRepository['findLatestPublishedIdByAppId']>(),
  findWorkflowsByIdsMock: vi.fn<AppVersionRepository['findWorkflowsByIds']>(),
  findLatestPublishedWorkflowsByAppIdsMock:
    vi.fn<AppVersionRepository['findLatestPublishedWorkflowsByAppIds']>(),
  updateNodesAndResourcesByIdAndAppIdMock:
    vi.fn<AppVersionRepository['updateNodesAndResourcesByIdAndAppId']>(),
  findAppByIdMock: vi.fn<AppRepository['findById']>(),
  findAppTypeByIdMock: vi.fn<AppRepository['findTypeById']>(),
  findPublishedPointerByIdMock: vi.fn<AppRepository['findPublishedPointerById']>(),
  repairOrTouchPublishedVersionMock: vi.fn<AppRepository['repairOrTouchPublishedVersion']>()
}));

const { appRepoOverrides, appVersionRepoOverrides } = vi.hoisted(
  (): {
    appRepoOverrides: Partial<AppRepository>;
    appVersionRepoOverrides: Partial<AppVersionRepository>;
  } => ({ appRepoOverrides: {}, appVersionRepoOverrides: {} })
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  const withApp = createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: appRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withApp,
    tokenName: 'AppVersionRepository',
    overrides: appVersionRepoOverrides
  });
});

import { DbTransactionConflictError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  getAppDraftVersion,
  getAppDraftWorkflow,
  getAppLatestVersion,
  getAppPublishedVersionId,
  getAppPublishedWorkflowMap,
  getAppVersionById,
  normalizeAppWorkflow,
  normalizeAppWorkflowForWrite,
  updateAppPublishedVersion
} from '@fastgpt/service/core/app/version/controller';

const createMockTx = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const bindAppVersionRepoMocks = () => {
  appRepoOverrides.findById = findAppByIdMock;
  appRepoOverrides.findTypeById = findAppTypeByIdMock;
  appRepoOverrides.findPublishedPointerById = findPublishedPointerByIdMock;
  appRepoOverrides.repairOrTouchPublishedVersion = repairOrTouchPublishedVersionMock;
  appVersionRepoOverrides.findByIdAndAppId = findByIdAndAppIdMock;
  appVersionRepoOverrides.findLatestByAppId = findLatestByAppIdMock;
  appVersionRepoOverrides.findLatestPublishedByAppId = findLatestPublishedByAppIdMock;
  appVersionRepoOverrides.findIdByIdAndAppId = findIdByIdAndAppIdMock;
  appVersionRepoOverrides.findLatestPublishedIdByAppId = findLatestPublishedIdByAppIdMock;
  appVersionRepoOverrides.findWorkflowsByIds = findWorkflowsByIdsMock;
  appVersionRepoOverrides.findLatestPublishedWorkflowsByAppIds =
    findLatestPublishedWorkflowsByAppIdsMock;
  appVersionRepoOverrides.updateNodesAndResourcesByIdAndAppId =
    updateNodesAndResourcesByIdAndAppIdMock;
};

afterEach(() => {
  resetDalRepoOverrides(appRepoOverrides);
  resetDalRepoOverrides(appVersionRepoOverrides);
});

const DEFAULT_VERSION_ID = '507f1f77bcf86cd799439011';
const DEFAULT_TMB_ID = '507f1f77bcf86cd799439012';
const DEFAULT_APP_ID = '507f1f77bcf86cd799439013';

const makeNode = (
  nodeId: string,
  overrides: Partial<StoreNodeItemType> = {}
): StoreNodeItemType => ({
  nodeId,
  name: nodeId,
  flowNodeType: FlowNodeTypeEnum.workflowStart,
  inputs: [],
  outputs: [],
  ...overrides
});

const makeAppVersionDto = (overrides: Partial<AppVersionDTO> = {}): AppVersionDTO => ({
  _id: DEFAULT_VERSION_ID,
  tmbId: DEFAULT_TMB_ID,
  appId: DEFAULT_APP_ID,
  nodes: [],
  edges: [],
  ...overrides
});

const makeAppVersionWorkflowDto = (
  overrides: Partial<AppVersionWorkflowDTO> = {}
): AppVersionWorkflowDTO => ({
  _id: DEFAULT_VERSION_ID,
  appId: 'app-id',
  nodes: [],
  edges: [],
  ...overrides
});

const createAgentVersion = (resources?: AppResourcesType): AppVersionDTO =>
  makeAppVersionDto({
    nodes: [
      {
        nodeId: 'agent-node',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.appModule,
        pluginId: 'legacy-agent-id',
        inputs: [],
        outputs: []
      }
    ],
    edges: [],
    chatConfig: undefined,
    ...(resources === undefined ? {} : { resources })
  });

const createToolSetVersion = (toolConfig: StoreNodeItemType['toolConfig']): AppVersionDTO =>
  makeAppVersionDto({
    versionName: 'Toolset version',
    nodes: [
      {
        nodeId: 'toolset-root',
        name: 'Toolset',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig
      }
    ],
    edges: [],
    chatConfig: {},
    resources: []
  });

const toolSetVersionCases = [
  {
    protocol: 'MCP',
    appType: AppTypeEnum.mcpToolSet,
    toolSetKey: 'mcpToolSet',
    createVersion: () => ({
      ...createToolSetVersion({}),
      nodes: [
        getMCPToolSetRuntimeNode({
          url: 'https://mcp.example.com/sse',
          toolList: [
            {
              name: 'search',
              description: 'Search tool',
              inputSchema: {
                type: 'object',
                properties: { query: { type: 'string' } },
                required: ['query']
              }
            }
          ]
        })
      ]
    })
  },
  {
    protocol: 'HTTP',
    appType: AppTypeEnum.httpToolSet,
    toolSetKey: 'httpToolSet',
    createVersion: () => ({
      ...createToolSetVersion({}),
      nodes: [
        getHTTPToolSetRuntimeNode({
          baseUrl: 'https://http.example.com',
          toolList: [
            {
              name: 'search',
              description: 'Search tool',
              path: '/search',
              method: 'POST',
              inputSchema: {
                type: 'object',
                properties: { query: { type: 'string' } },
                required: ['query']
              }
            }
          ]
        })
      ]
    })
  }
] as const;

describe('normalizeAppWorkflow', () => {
  it('preserves the full MCP source definition from the legacy hidden input', () => {
    const tool = {
      name: 'search',
      description: 'Search documents',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } }
    };
    const workflow = {
      nodes: [
        {
          nodeId: 'legacy-root',
          name: 'Legacy MCP',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          inputs: [
            {
              key: NodeInputKeyEnum.toolSetData,
              label: '',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: {
                url: 'https://example.com/mcp',
                headerSecret: { Authorization: { secret: 'encrypted', value: '' } },
                toolList: [tool]
              }
            },
            { key: 'option', label: 'Option', renderTypeList: [FlowNodeInputTypeEnum.input] }
          ],
          outputs: []
        }
      ],
      edges: []
    };
    const original = structuredClone(workflow);

    const result = normalizeAppWorkflow(workflow, AppTypeEnum.mcpToolSet);

    expect(result.nodes[0].toolConfig?.mcpToolSet).toEqual({
      url: 'https://example.com/mcp',
      headerSecret: { Authorization: { secret: 'encrypted' } },
      toolList: [tool]
    });
    expect(result.nodes[0].inputs.map(({ key }) => key)).toEqual(['option']);
    expect(workflow).toEqual(original);
  });

  it.each([
    { key: 'other', renderTypeList: [FlowNodeInputTypeEnum.hidden], toolList: [] },
    {
      key: NodeInputKeyEnum.toolSetData,
      renderTypeList: [FlowNodeInputTypeEnum.input],
      toolList: []
    },
    {
      key: NodeInputKeyEnum.toolSetData,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      toolList: 'invalid'
    }
  ])(
    'keeps non-legacy or invalid source inputs untouched: %j',
    ({ key, renderTypeList, toolList }) => {
      const result = normalizeAppWorkflow(
        {
          nodes: [
            {
              nodeId: 'root',
              name: 'Toolset',
              flowNodeType: FlowNodeTypeEnum.toolSet,
              inputs: [
                { key, label: '', renderTypeList, value: { url: 'https://example.com', toolList } }
              ],
              outputs: []
            }
          ]
        },
        AppTypeEnum.mcpToolSet
      );

      expect(result.nodes[0].toolConfig?.mcpToolSet).toBeUndefined();
      expect(result.nodes[0].inputs[0]).toMatchObject({ key, value: { toolList } });
    }
  );

  it('degrades unknown HTTP tool staticBody.type on read normalization while keeping write schemas strict', () => {
    const baseRoot = getHTTPToolSetRuntimeNode({
      name: 'HTTP toolset',
      baseUrl: 'https://http.example.com',
      toolList: [
        {
          name: 'validJson',
          description: 'Valid JSON tool',
          path: '/valid',
          method: 'POST',
          staticBody: { type: ContentTypes.json, content: '{"ok":true}' }
        },
        {
          name: 'futureGraphql',
          description: 'Future GraphQL tool',
          path: '/graphql',
          method: 'POST',
          staticBody: { type: ContentTypes.json, content: '{ viewer { id } }' }
        }
      ]
    });
    const baseToolSet = baseRoot.toolConfig?.httpToolSet;
    if (!baseToolSet || !('toolList' in baseToolSet) || !baseToolSet.toolList) {
      throw new Error('Expected runtime HTTP toolset node');
    }
    const persistedRoot = {
      ...baseRoot,
      toolConfig: {
        ...baseRoot.toolConfig,
        httpToolSet: {
          ...baseToolSet,
          toolList: baseToolSet.toolList.map((tool, index) =>
            index === 1
              ? {
                  ...tool,
                  staticBody: { type: 'graphql', content: '{ viewer { id } }' }
                }
              : tool
          )
        }
      }
    };

    const readResult = normalizeAppWorkflow(
      { nodes: [persistedRoot], edges: [] },
      AppTypeEnum.httpToolSet
    );
    const readToolSet = readResult.nodes[0].toolConfig?.httpToolSet;
    expect(readToolSet && 'toolList' in readToolSet ? readToolSet.toolList : []).toEqual([
      expect.objectContaining({
        name: 'validJson',
        staticBody: { type: ContentTypes.json, content: '{"ok":true}' }
      }),
      expect.objectContaining({
        name: 'futureGraphql',
        staticBody: { type: UNKNOWN_ENUM_VALUE, content: '{ viewer { id } }' }
      })
    ]);

    // 版本详情 / 最新版本读响应契约可正常解析降级后的根节点
    expect(
      GetAppVersionDetailResponseSchema.safeParse({
        _id: DEFAULT_VERSION_ID,
        tmbId: DEFAULT_TMB_ID,
        appId: DEFAULT_APP_ID,
        time: new Date('2026-01-01T00:00:00Z'),
        versionName: 'v1',
        nodes: readResult.nodes,
        edges: readResult.edges,
        chatConfig: readResult.chatConfig,
        referenceSnapshots: readResult.referenceSnapshots,
        resources: []
      }).success
    ).toBe(true);
    expect(
      GetLatestAppVersionResponseSchema.safeParse({
        versionId: DEFAULT_VERSION_ID,
        versionName: 'v1',
        nodes: readResult.nodes,
        edges: readResult.edges,
        chatConfig: readResult.chatConfig,
        referenceSnapshots: readResult.referenceSnapshots,
        resources: []
      }).success
    ).toBe(true);

    // 写路径严格保持拒绝：创建、发布与写归一化均拒绝未知 staticBody.type 及 unknown
    expect(() =>
      normalizeAppWorkflowForWrite({ nodes: [persistedRoot], edges: [] }, AppTypeEnum.httpToolSet)
    ).toThrow(
      expect.objectContaining({
        issues: expect.arrayContaining([
          expect.objectContaining({
            code: 'custom',
            path: ['nodes', 0, 'toolConfig', 'httpToolSet']
          })
        ])
      })
    );
    expect(
      CreateAppBodySchema.safeParse({
        name: 'HTTP toolset',
        type: AppTypeEnum.httpToolSet,
        nodes: [persistedRoot]
      }).success
    ).toBe(false);
    expect(
      PublishHttpToolSetAppBodySchema.safeParse({
        nodes: [persistedRoot]
      }).success
    ).toBe(false);
    expect(
      PublishHttpToolSetAppBodySchema.safeParse({
        nodes: readResult.nodes
      }).success
    ).toBe(false);

    // 读契约与版本归一化支持未来扩展字段（如 futureOption: true）自动剔除，并显式区分外部 toolId 引用
    const rootWithFutureOption = {
      ...persistedRoot,
      toolConfig: {
        ...persistedRoot.toolConfig,
        httpToolSet: {
          ...persistedRoot.toolConfig.httpToolSet,
          futureOption: true
        }
      }
    };
    const futureNormalized = normalizeAppWorkflow(
      { nodes: [rootWithFutureOption], edges: [] },
      AppTypeEnum.httpToolSet
    );
    const futureHttpToolSet = futureNormalized.nodes[0].toolConfig?.httpToolSet;
    expect(futureHttpToolSet).not.toHaveProperty('futureOption');
    expect(
      futureHttpToolSet && 'toolList' in futureHttpToolSet ? futureHttpToolSet.toolList : []
    ).toEqual([
      expect.objectContaining({
        name: 'validJson',
        staticBody: { type: ContentTypes.json, content: '{"ok":true}' }
      }),
      expect.objectContaining({
        name: 'futureGraphql',
        staticBody: { type: UNKNOWN_ENUM_VALUE, content: '{ viewer { id } }' }
      })
    ]);

    const parsedDetailWithFutureField = GetAppDetailResponseSchema.safeParse({
      _id: DEFAULT_APP_ID,
      teamId: DEFAULT_TMB_ID,
      tmbId: DEFAULT_TMB_ID,
      name: 'HTTP toolset',
      intro: '',
      type: AppTypeEnum.httpToolSet,
      updateTime: new Date('2026-01-01T00:00:00Z'),
      modules: [],
      nodes: [rootWithFutureOption],
      edges: [],
      chatConfig: {},
      referenceSnapshots: [],
      permission: new AppPermission({ isOwner: true })
    });
    expect(parsedDetailWithFutureField.success).toBe(true);
    if (parsedDetailWithFutureField.success) {
      expect(parsedDetailWithFutureField.data.nodes[0].toolConfig?.httpToolSet).not.toHaveProperty(
        'futureOption'
      );
    }

    // 外部引用（含 toolId）不会落入完整根配置分支，且保留 toolId、剔除未来字段
    const externalRefNode = {
      nodeId: 'ext-http-ref',
      name: 'External HTTP ToolSet',
      flowNodeType: FlowNodeTypeEnum.toolSet,
      pluginId: 'http-toolset-ext',
      inputs: [],
      outputs: [],
      toolConfig: {
        httpToolSet: {
          toolId: 'http-toolset-ext',
          toolList: [{ name: 'search', description: 'Search tool' }],
          futureOption: true
        }
      }
    };
    const parsedExternalRef = StoreNodeItemReadSchema.parse(externalRefNode);
    expect(parsedExternalRef.toolConfig?.httpToolSet).toEqual({
      toolId: 'http-toolset-ext',
      toolList: [{ name: 'search', description: 'Search tool' }]
    });
    expect(
      StoreNodeItemReadSchema.safeParse({
        ...externalRefNode,
        toolConfig: { httpToolSet: { toolId: '', toolList: [] } }
      }).success
    ).toBe(false);
  });
});

describe('getAppLatestVersion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bindAppVersionRepoMocks();
    findByIdAndAppIdMock.mockResolvedValue(null);
    findLatestPublishedByAppIdMock.mockResolvedValue(null);
    findAppByIdMock.mockResolvedValue(null);
    findAppTypeByIdMock.mockResolvedValue(null);
  });

  it('normalizes a legacy published version before returning it', async () => {
    const scheduledTriggerConfig = {
      cronString: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      defaultPrompt: 'Run scheduled workflow'
    };
    const version = AppVersionReadSchema.parse({
      _id: DEFAULT_VERSION_ID,
      tmbId: DEFAULT_TMB_ID,
      appId: DEFAULT_APP_ID,
      versionName: 'Legacy version',
      nodes: [
        {
          nodeId: 'userGuide',
          name: 'System config',
          flowNodeType: 'userGuide',
          inputs: [
            {
              key: NodeInputKeyEnum.scheduleTrigger,
              label: 'Schedule trigger',
              value: scheduledTriggerConfig,
              renderTypeList: [FlowNodeInputTypeEnum.hidden]
            }
          ],
          outputs: []
        },
        {
          nodeId: 'start',
          name: 'Start',
          flowNodeType: 'workflowStart',
          inputs: [
            {
              key: 'system_input_config',
              label: 'Config',
              renderTypeList: [FlowNodeInputTypeEnum.reference],
              selectedType: null,
              inputList: [{ key: 'secret', label: 'Secret', inputType: 'secret', value: null }]
            }
          ],
          outputs: []
        }
      ],
      edges: [
        {
          source: 'userGuide',
          target: 'start',
          sourceHandle: 'userGuide-source-right',
          targetHandle: 'start-target-left'
        }
      ],
      chatConfig: {},
      referenceSnapshots: [{ reference: ['deleted-node', 'output'], sourceLabel: 'Deleted node' }],
      resources: []
    });
    findLatestPublishedByAppIdMock.mockResolvedValue(version);

    const result = await getAppLatestVersion('app-id');

    expect(result.nodes.map((node) => node.nodeId)).toEqual(['start']);
    expect(result.edges).toEqual([]);
    expect(result.chatConfig.scheduledTriggerConfig).toEqual(scheduledTriggerConfig);
    expect(result.referenceSnapshots).toEqual(version.referenceSnapshots);
    expect(result.nodes[0].inputs[0].selectedType).toBe(FlowNodeInputTypeEnum.reference);
    expect(result.nodes[0].inputs[0].inputList?.[0]).not.toHaveProperty('value');
  });

  it('reads the legacy App workflow when the App has no published Version', async () => {
    findLatestPublishedByAppIdMock.mockResolvedValue(null);

    const result = await getAppLatestVersion('app-id', {
      name: 'App without version',
      pluginData: { nodeVersion: 'legacy-version-id' },
      modules: createAgentVersion().nodes,
      edges: [],
      chatConfig: {}
    } as any);

    expect(result.nodes.map((node) => node.nodeId)).toEqual(['agent-node']);
    expect(result.versionId).toBeUndefined();
    expect(result.versionName).toBeUndefined();
    expect(result.resources).toEqual([{ type: 'agent', id: 'legacy-agent-id' }]);
  });

  it('returns an empty workflow when neither a Version nor legacy workflow exists', async () => {
    findLatestPublishedByAppIdMock.mockResolvedValue(null);

    const result = await getAppLatestVersion('app-id', {
      name: 'Empty app'
    } as any);

    expect(result.nodes).toEqual([]);
    expect(result.resources).toEqual([]);
  });

  it('still reads the legacy App workflow when only a draft Version exists', async () => {
    findLatestPublishedByAppIdMock.mockResolvedValue(null);

    const result = await getAppLatestVersion('app-id', {
      name: 'App with draft only',
      modules: createAgentVersion().nodes,
      edges: [],
      chatConfig: {}
    } as any);

    expect(result.nodes.map((node) => node.nodeId)).toEqual(['agent-node']);
    expect(result.resources).toEqual([{ type: 'agent', id: 'legacy-agent-id' }]);
    expect(findLatestByAppIdMock).not.toHaveBeenCalled();
  });

  it('preserves a legacy version config when the current app config differs', async () => {
    const version = AppVersionReadSchema.parse({
      _id: DEFAULT_VERSION_ID,
      tmbId: DEFAULT_TMB_ID,
      appId: DEFAULT_APP_ID,
      versionName: 'Legacy version',
      nodes: [
        {
          nodeId: 'userGuide',
          name: 'System config',
          flowNodeType: 'userGuide',
          inputs: [
            {
              key: NodeInputKeyEnum.welcomeText,
              label: 'Welcome text',
              value: 'Legacy welcome',
              renderTypeList: [FlowNodeInputTypeEnum.hidden]
            }
          ],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: undefined,
      resources: []
    });
    findLatestPublishedByAppIdMock.mockResolvedValue(version);

    const result = await getAppLatestVersion('app-id', {
      chatConfig: {
        welcomeConfig: {
          welcomeText: 'Current welcome'
        },
        welcomeText: 'Current welcome'
      }
    } as any);

    expect(result.nodes).toEqual([]);
    expect(result.chatConfig.welcomeConfig?.welcomeText).toBe('Legacy welcome');
    expect(result.chatConfig.welcomeText).toBe('Legacy welcome');
  });

  it('reads the version pointed by publishedVersionId', async () => {
    const version = makeAppVersionDto({
      versionName: 'Pinned published',
      chatConfig: {},
      resources: [{ type: 'skill', id: 'pinned-skill' }]
    });
    findByIdAndAppIdMock.mockResolvedValue(version);

    const result = await getAppLatestVersion('app-id', {
      publishedVersionId: '507f1f77bcf86cd799439011'
    } as any);

    expect(findByIdAndAppIdMock).toHaveBeenCalledWith({
      id: '507f1f77bcf86cd799439011',
      appId: 'app-id'
    });
    expect(result.resources).toEqual([{ type: 'skill', id: 'pinned-skill' }]);
  });

  it('preserves full MCP tool definitions on the MCP toolset App root', async () => {
    const toolSetConfig = {
      toolId: '',
      url: 'https://mcp.example.com',
      toolList: [
        {
          name: 'search',
          description: 'Search documents',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } }
          }
        }
      ]
    };
    const version = createToolSetVersion({ mcpToolSet: toolSetConfig });
    findLatestPublishedByAppIdMock.mockResolvedValue(version);

    const result = await getAppLatestVersion('app-id', { type: AppTypeEnum.mcpToolSet } as any);

    expect(result.nodes[0].toolConfig?.mcpToolSet).toEqual({
      url: toolSetConfig.url,
      toolList: toolSetConfig.toolList
    });
  });

  it('preserves full HTTP tool definitions and import config on the HTTP toolset App root', async () => {
    const toolSetConfig = {
      baseUrl: 'https://api.example.com',
      apiSchemaStr: '{"openapi":"3.0.0"}',
      customHeaders: '{}',
      toolList: [
        {
          name: 'search',
          description: 'Search documents',
          path: '/search',
          method: 'GET',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } }
          }
        }
      ]
    };
    const version = createToolSetVersion({ httpToolSet: toolSetConfig });
    findLatestPublishedByAppIdMock.mockResolvedValue(version);

    const result = await getAppLatestVersion('app-id', { type: AppTypeEnum.httpToolSet } as any);

    expect(result.nodes[0].toolConfig?.httpToolSet).toEqual(toolSetConfig);
  });
});

describe('getAppDraftVersion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bindAppVersionRepoMocks();
  });

  it('reads the latest Version by time', async () => {
    const version = createAgentVersion([]);
    findLatestByAppIdMock.mockResolvedValue(version);

    const result = await getAppDraftVersion('app-id');

    expect(findLatestByAppIdMock).toHaveBeenCalledWith({ appId: 'app-id', tx: undefined });
    expect(findAppByIdMock).not.toHaveBeenCalled();
    expect(result).toBe(version);
  });

  it('uses the provided transaction session when reading the latest Version', async () => {
    const version = createAgentVersion([]);
    const tx = createMockTx();
    findLatestByAppIdMock.mockResolvedValue(version);

    const result = await getAppDraftVersion('app-id', tx);

    const callArg = findLatestByAppIdMock.mock.calls[0]?.[0];
    expect(callArg?.appId).toBe('app-id');
    expect(callArg?.tx).toBe(tx);
    expect(result).toBe(version);
  });
});

describe('getAppDraftWorkflow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bindAppVersionRepoMocks();
  });

  it('reads the Version selected by the latest write query', async () => {
    const version: AppVersionDTO = {
      ...createAgentVersion([{ type: 'agent', id: 'saved-agent' }]),
      isAutoSave: false,
      versionName: 'Saved V2'
    };
    findLatestByAppIdMock.mockResolvedValue(version);

    const result = await getAppDraftWorkflow('app-id');

    expect(findLatestByAppIdMock).toHaveBeenCalledWith({ appId: 'app-id', tx: undefined });
    expect(result.versionName).toBe('Saved V2');
    expect(result.resources).toEqual([{ type: 'agent', id: 'saved-agent' }]);
  });

  it('reads the legacy App workflow before the zero-Version migration completes', async () => {
    findLatestByAppIdMock.mockResolvedValue(null);
    findAppByIdMock.mockResolvedValue({
      _id: 'app-id',
      name: 'Legacy draft',
      modules: createAgentVersion().nodes,
      edges: [],
      chatConfig: {},
      resourceRefs: { skillIds: ['legacy-skill'] }
    } as any);

    const result = await getAppDraftWorkflow('app-id');

    expect(result.nodes.map((node) => node.nodeId)).toEqual(['agent-node']);
    expect(result.resources).toEqual([
      { type: 'agent', id: 'legacy-agent-id' },
      { type: 'skill', id: 'legacy-skill' }
    ]);
  });

  it.each(toolSetVersionCases)(
    'loads App type dynamically for migrated $protocol draft Versions',
    async ({ appType, toolSetKey, createVersion }) => {
      const version = createVersion();
      findLatestByAppIdMock.mockResolvedValue(version);
      findAppTypeByIdMock.mockResolvedValue(appType);

      const result = await getAppDraftWorkflow('app-id');

      expect(findAppTypeByIdMock).toHaveBeenCalledWith({ id: 'app-id' });
      expect(result.nodes[0]).toHaveProperty(`toolConfig.${toolSetKey}.toolList.0.inputSchema`);
    }
  );
});

describe('getAppVersionById', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bindAppVersionRepoMocks();
    findAppByIdMock.mockResolvedValue(null);
    findAppTypeByIdMock.mockResolvedValue(null);
  });

  it('extracts resources from a version that has not been migrated', async () => {
    findByIdAndAppIdMock.mockResolvedValue(createAgentVersion());

    const result = await getAppVersionById({
      appId: 'app-id',
      versionId: '507f1f77bcf86cd799439011'
    });

    expect(result.resources).toEqual([{ type: 'agent', id: 'legacy-agent-id' }]);
  });

  it.each(toolSetVersionCases)(
    'loads App type dynamically for migrated $protocol requested Versions',
    async ({ appType, toolSetKey, createVersion }) => {
      findByIdAndAppIdMock.mockResolvedValue(createVersion());
      findAppTypeByIdMock.mockResolvedValue(appType);

      const result = await getAppVersionById({
        appId: 'app-id',
        versionId: '507f1f77bcf86cd799439011'
      });

      expect(findAppTypeByIdMock).toHaveBeenCalledWith({ id: 'app-id' });
      expect(result.nodes[0]).toHaveProperty(`toolConfig.${toolSetKey}.toolList.0.inputSchema`);
    }
  );
});

describe('getAppPublishedWorkflowMap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bindAppVersionRepoMocks();
  });

  it('uses the pointer version when it belongs to the same app', async () => {
    const versionId = '507f1f77bcf86cd799439011';
    findWorkflowsByIdsMock.mockResolvedValue([
      makeAppVersionWorkflowDto({
        _id: versionId,
        appId: 'app-id',
        nodes: [makeNode('pointer-node')]
      })
    ]);

    const result = await getAppPublishedWorkflowMap([
      {
        _id: 'app-id',
        publishedVersionId: versionId
      } as any
    ]);

    expect(findLatestPublishedWorkflowsByAppIdsMock).not.toHaveBeenCalled();
    expect(result.get('app-id')?.nodes.map((node) => node.nodeId)).toEqual(['pointer-node']);
  });

  it('ignores a pointer that belongs to another app and falls back to latest publish', async () => {
    const foreignVersionId = '507f1f77bcf86cd799439012';
    findWorkflowsByIdsMock.mockResolvedValue([
      makeAppVersionWorkflowDto({
        _id: foreignVersionId,
        appId: 'other-app',
        nodes: [makeNode('foreign-node')]
      })
    ]);
    findLatestPublishedWorkflowsByAppIdsMock.mockResolvedValue([
      makeAppVersionWorkflowDto({
        _id: DEFAULT_VERSION_ID,
        appId: 'app-id',
        nodes: [makeNode('own-node')]
      })
    ]);

    const result = await getAppPublishedWorkflowMap([
      {
        _id: 'app-id',
        publishedVersionId: foreignVersionId
      } as any
    ]);

    expect(findLatestPublishedWorkflowsByAppIdsMock).toHaveBeenCalledWith({
      appIds: ['app-id']
    });
    expect(result.get('app-id')?.nodes.map((node) => node.nodeId)).toEqual(['own-node']);
  });

  it('normalizes legacy MCP nodes in the batch published workflow path', async () => {
    const versionId = '507f1f77bcf86cd799439011';
    findWorkflowsByIdsMock.mockResolvedValue([
      makeAppVersionWorkflowDto({
        _id: versionId,
        appId: 'app-id',
        nodes: [
          {
            nodeId: 'legacy-mcp',
            name: 'Legacy MCP',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            pluginId: 'mcp-app-id',
            inputs: [
              {
                key: NodeInputKeyEnum.toolSetData,
                label: 'Tool set',
                renderTypeList: [FlowNodeInputTypeEnum.hidden],
                value: { url: 'https://example.com/mcp', toolList: [] }
              }
            ],
            outputs: []
          }
        ],
        edges: [],
        chatConfig: {}
      })
    ]);

    const result = await getAppPublishedWorkflowMap([
      { _id: 'app-id', publishedVersionId: versionId } as any
    ]);

    expect(result.get('app-id')?.nodes[0].toolConfig?.mcpToolSet).toMatchObject({
      url: 'https://example.com/mcp',
      toolList: []
    });
    expect(result.get('app-id')?.nodes[0].inputs).toEqual([]);
  });

  it('preserves full HTTP tool definitions on a published toolset App root', async () => {
    const versionId = '507f1f77bcf86cd799439011';
    const toolSetConfig = {
      baseUrl: 'https://api.example.com',
      toolList: [
        { name: 'search', description: 'Search documents', path: '/search', method: 'GET' }
      ]
    };
    const version = {
      ...createToolSetVersion({ httpToolSet: toolSetConfig }),
      _id: versionId,
      appId: 'app-id'
    };
    findWorkflowsByIdsMock.mockResolvedValue([version]);

    const result = await getAppPublishedWorkflowMap([
      { _id: 'app-id', type: AppTypeEnum.httpToolSet, publishedVersionId: versionId } as any
    ]);

    expect(result.get('app-id')?.nodes[0].toolConfig?.httpToolSet).toEqual(toolSetConfig);
  });
});

describe('updateAppPublishedVersion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bindAppVersionRepoMocks();
  });

  it('updates the pointed version and guards the App pointer with CAS', async () => {
    const tx = createMockTx();
    findPublishedPointerByIdMock.mockResolvedValue({
      _id: 'app-id',
      publishedVersionId: '507f1f77bcf86cd799439011'
    });
    findIdByIdAndAppIdMock.mockResolvedValue('507f1f77bcf86cd799439011');
    updateNodesAndResourcesByIdAndAppIdMock.mockResolvedValue(true);
    repairOrTouchPublishedVersionMock.mockResolvedValue(true);

    await updateAppPublishedVersion({
      appId: 'app-id',
      nodes: [],
      resources: [],
      tx
    });

    const pointerCall = findPublishedPointerByIdMock.mock.calls[0]?.[0];
    expect(pointerCall?.id).toBe('app-id');
    expect(pointerCall?.tx).toBe(tx);
    const lookupCall = findIdByIdAndAppIdMock.mock.calls[0]?.[0];
    expect(lookupCall?.id).toBe('507f1f77bcf86cd799439011');
    expect(lookupCall?.appId).toBe('app-id');
    expect(lookupCall?.tx).toBe(tx);
    const updateCall = updateNodesAndResourcesByIdAndAppIdMock.mock.calls[0]?.[0];
    expect(updateCall?.id).toBe('507f1f77bcf86cd799439011');
    expect(updateCall?.appId).toBe('app-id');
    expect(updateCall?.data).toEqual({ nodes: [], resources: [] });
    expect(updateCall?.tx).toBe(tx);
    const repairCall = repairOrTouchPublishedVersionMock.mock.calls[0]?.[0];
    expect(repairCall?.appId).toBe('app-id');
    expect(repairCall?.expectedPublishedVersionId).toBe('507f1f77bcf86cd799439011');
    expect(repairCall?.repairPublishedVersionId).toBeUndefined();
    expect(repairCall?.updateTime).toBeInstanceOf(Date);
    expect(repairCall?.tx).toBe(tx);
  });

  it('falls back to the latest published version and repairs a missing pointer', async () => {
    const tx = createMockTx();
    findPublishedPointerByIdMock.mockResolvedValue({
      _id: 'app-id',
      publishedVersionId: undefined
    });
    findLatestPublishedIdByAppIdMock.mockResolvedValue('published-version');
    updateNodesAndResourcesByIdAndAppIdMock.mockResolvedValue(true);
    repairOrTouchPublishedVersionMock.mockResolvedValue(true);

    await updateAppPublishedVersion({
      appId: 'app-id',
      nodes: [],
      resources: [],
      tx
    });

    const fallbackCall = findLatestPublishedIdByAppIdMock.mock.calls[0]?.[0];
    expect(fallbackCall?.appId).toBe('app-id');
    expect(fallbackCall?.tx).toBe(tx);
    const repairCall = repairOrTouchPublishedVersionMock.mock.calls[0]?.[0];
    expect(repairCall?.appId).toBe('app-id');
    expect(repairCall?.expectedPublishedVersionId).toBeUndefined();
    expect(repairCall?.repairPublishedVersionId).toBe('published-version');
    expect(repairCall?.updateTime).toBeInstanceOf(Date);
    expect(repairCall?.tx).toBe(tx);
  });

  it('repairs a pointer whose version no longer belongs to the App', async () => {
    const tx = createMockTx();
    findPublishedPointerByIdMock.mockResolvedValue({
      _id: 'app-id',
      publishedVersionId: '507f1f77bcf86cd799439011'
    });
    findIdByIdAndAppIdMock.mockResolvedValue(null);
    findLatestPublishedIdByAppIdMock.mockResolvedValue('published-version');
    updateNodesAndResourcesByIdAndAppIdMock.mockResolvedValue(true);
    repairOrTouchPublishedVersionMock.mockResolvedValue(true);

    await updateAppPublishedVersion({
      appId: 'app-id',
      nodes: [],
      resources: [],
      tx
    });

    const repairCall = repairOrTouchPublishedVersionMock.mock.calls[0]?.[0];
    expect(repairCall?.appId).toBe('app-id');
    expect(repairCall?.expectedPublishedVersionId).toBe('507f1f77bcf86cd799439011');
    expect(repairCall?.repairPublishedVersionId).toBe('published-version');
    expect(repairCall?.updateTime).toBeInstanceOf(Date);
    expect(repairCall?.tx).toBe(tx);
  });

  it('raises a transaction conflict when the App pointer changed', async () => {
    const tx = createMockTx();
    findPublishedPointerByIdMock.mockResolvedValue({
      _id: 'app-id',
      publishedVersionId: '507f1f77bcf86cd799439011'
    });
    findIdByIdAndAppIdMock.mockResolvedValue('507f1f77bcf86cd799439011');
    updateNodesAndResourcesByIdAndAppIdMock.mockResolvedValue(true);
    repairOrTouchPublishedVersionMock.mockResolvedValue(false);

    await expect(
      updateAppPublishedVersion({
        appId: 'app-id',
        nodes: [],
        resources: [],
        tx
      })
    ).rejects.toBeInstanceOf(DbTransactionConflictError);
  });

  it('forces primary reads (useReadReplica: false) across all lookups in getAppPublishedVersionId', async () => {
    const appId = '507f1f77bcf86cd799439011';
    const pointerVerId = '507f1f77bcf86cd799439012';
    const fallbackVerId = '507f1f77bcf86cd799439013';

    findPublishedPointerByIdMock.mockResolvedValueOnce({
      _id: appId,
      publishedVersionId: pointerVerId
    });
    findIdByIdAndAppIdMock.mockResolvedValueOnce(pointerVerId);
    expect(await getAppPublishedVersionId({ appId })).toBe(pointerVerId);
    expect(findPublishedPointerByIdMock).toHaveBeenCalledWith({
      id: appId,
      tx: undefined,
      useReadReplica: false
    });
    expect(findIdByIdAndAppIdMock).toHaveBeenCalledWith({
      id: pointerVerId,
      appId,
      tx: undefined,
      useReadReplica: false
    });
    expect(findLatestPublishedIdByAppIdMock).not.toHaveBeenCalled();

    // Pointer missing/stale falls back to findLatestPublishedIdByAppId with useReadReplica: false
    findPublishedPointerByIdMock.mockResolvedValueOnce({
      _id: appId,
      publishedVersionId: pointerVerId
    });
    findIdByIdAndAppIdMock.mockResolvedValueOnce(null);
    findLatestPublishedIdByAppIdMock.mockResolvedValueOnce(fallbackVerId);
    expect(await getAppPublishedVersionId({ appId })).toBe(fallbackVerId);
    expect(findLatestPublishedIdByAppIdMock).toHaveBeenCalledWith({
      appId,
      tx: undefined,
      useReadReplica: false
    });
  });
});
