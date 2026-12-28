import { serializeAgentTool } from '@fastgpt/global/core/app/formEdit/utils';
import { getModelTestDefaults } from '@test/modelCache';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { insertAgentSkillDocs } from '@test/utils/agentSkillFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { DatasetTypeEnum, DatasetTypeMap } from '@fastgpt/global/core/dataset/constants';
import { SecretMaskedValue } from '@fastgpt/global/common/secret/constants';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type {
  AppFormEditFormType,
  SelectedAgentSkillItemType
} from '@fastgpt/global/core/app/formEdit/type';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { OpenAPIStoreNodeItemTypeSchema } from '@fastgpt/global/openapi/core/workflow/node';
import { getUser } from '@test/datas/users';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';

const toStoreNode = (
  node: Partial<Omit<StoreNodeItemType, 'inputs' | 'outputs'>> & {
    nodeId: string;
    flowNodeType: FlowNodeTypeEnum;
    inputs?: Array<Record<string, unknown>>;
    outputs?: Array<Record<string, unknown>>;
  }
): StoreNodeItemType => {
  const base: Partial<StoreNodeItemType> = {};
  Object.assign(base, node);
  return base as StoreNodeItemType;
};

const { getClientToolPreviewNodeMock, authAppByTmbIdMock } = vi.hoisted(() => ({
  getClientToolPreviewNodeMock: vi.fn(),
  authAppByTmbIdMock: vi.fn()
}));

vi.mock('@fastgpt/service/core/app/tool/utils/client', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@fastgpt/service/core/app/tool/utils/client')>();
  return {
    ...mod,
    getClientToolPreviewNode: getClientToolPreviewNodeMock
  };
});

vi.mock('@fastgpt/service/support/permission/app/auth', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@fastgpt/service/support/permission/app/auth')>();
  return {
    ...mod,
    authAppByTmbId: authAppByTmbIdMock
  };
});

const { rewriteAppWorkflowToDetail } = await import('@fastgpt/service/core/app/utils');

describe('rewriteAppWorkflowToDetail - current workflow tool inputs', () => {
  beforeEach(() => {
    getClientToolPreviewNodeMock.mockReset();
    authAppByTmbIdMock.mockReset();
  });

  it('loads a persisted team tool from its saved source even when a system tool shares its ID', async () => {
    const id = 'systemTool-search';
    const teamSource = 'teamId:team-1';
    const teamToolConfig = {
      systemTool: { toolId: id, source: teamSource }
    };
    getClientToolPreviewNodeMock.mockImplementation(async ({ appId, source }) => ({
      pluginId: appId,
      name: source === teamSource ? 'Team search' : 'System search',
      inputs: [],
      outputs: []
    }));
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'agent',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Tools',
            renderTypeList: [FlowNodeInputTypeEnum.selectTool],
            value: [
              { id, config: {}, toolConfig: teamToolConfig },
              { id, config: {}, source: 'system', toolConfig: teamToolConfig }
            ]
          }
        ],
        outputs: []
      }
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(getClientToolPreviewNodeMock).toHaveBeenCalledWith(
      expect.objectContaining({ appId: id, source: teamSource, teamId: 'team-1' })
    );
    expect(nodes[0].inputs[0].value).toMatchObject([
      { id, source: teamSource, name: 'Team search' },
      { id, source: 'system', name: 'System search' }
    ]);
  });

  it('protects historical Agent tool credentials in detail when the preview is unavailable', async () => {
    getClientToolPreviewNodeMock.mockRejectedValue(new Error('Tool deleted'));
    const nodes = [
      toStoreNode({
        nodeId: 'agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        name: 'Agent',
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Selected tools',
            renderTypeList: [FlowNodeInputTypeEnum.selectTool],
            value: [
              {
                id: 'systemTool-missing',
                config: {},
                toolConfig: {
                  mcpToolSet: {
                    url: 'https://mcp.example.com',
                    headerSecret: { Authorization: { value: 'historical-plaintext' } },
                    toolList: []
                  }
                }
              }
            ]
          },
          {
            key: 'business',
            label: 'Business',
            renderTypeList: [],
            value: { headerSecret: 'ordinary-business-value' }
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    const tool = nodes[0].inputs[0].value[0];
    expect(tool.toolConfig.mcpToolSet.headerSecret.Authorization).toEqual({
      secret: expect.any(String)
    });
    expect(JSON.stringify(nodes)).not.toContain('historical-plaintext');
    expect(nodes[0].inputs[1].value).toEqual({ headerSecret: 'ordinary-business-value' });
  });

  it('keeps the baseline invalid placeholder and error detail', async () => {
    getClientToolPreviewNodeMock.mockRejectedValue(new Error('Tool deleted'));
    const nodes = [
      toStoreNode({
        nodeId: 'agent-1',
        flowNodeType: FlowNodeTypeEnum.agent,
        name: 'Agent',
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Selected tools',
            renderTypeList: [FlowNodeInputTypeEnum.selectTool],
            value: [
              {
                id: 'systemTool-missing',
                metadataLocale: 'zh-CN',
                version: 'v1',
                source: 'debug:tmbId:tmb-1',
                config: { apiKey: 'saved' },
                inputs: [{ key: 'query', mode: 'agentGenerated' }]
              }
            ]
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });
    const tool = (nodes[0].inputs[0].value as any)[0];

    expect(tool).toMatchObject({
      pluginId: 'systemTool-missing',
      metadataLocale: 'zh-CN',
      source: 'debug:tmbId:tmb-1',
      version: 'v1',
      config: { apiKey: 'saved' }
    });
    expect(tool.inputs).toEqual([]);
    expect(tool.rawInputs).toEqual([{ key: 'query', mode: 'agentGenerated' }]);
    expect(tool.pluginData.error).toContain('Tool deleted');
    expect(serializeAgentTool({ tool })).toMatchObject({
      id: 'systemTool-missing',
      config: { apiKey: 'saved' },
      inputs: [{ key: 'query', mode: 'agentGenerated' }]
    });
  });

  it('marks tool as resource_no_permission and preserves snapshot name/avatar when unauthorized', async () => {
    const toolAppId = '507f1f77bcf86cd799439011';
    authAppByTmbIdMock.mockRejectedValue(AppErrEnum.unAuthApp);
    const nodes = [
      toStoreNode({
        nodeId: 'agent-1',
        flowNodeType: FlowNodeTypeEnum.agent,
        name: 'Agent',
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Selected tools',
            renderTypeList: [],
            value: [
              {
                id: toolAppId,
                name: 'Snapshot Tool Name',
                avatar: 'core/workflow/template/tool',
                config: {}
              }
            ]
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'owner-tmb',
      viewerTmbId: 'viewer-tmb',
      isRoot: false
    });

    const tool = (nodes[0].inputs[0].value as any)[0];
    expect(authAppByTmbIdMock).toHaveBeenCalledWith({
      tmbId: 'viewer-tmb',
      appId: toolAppId,
      per: expect.anything(),
      isRoot: false
    });
    expect(getClientToolPreviewNodeMock).not.toHaveBeenCalled();
    expect(tool.name).toBe('Snapshot Tool Name');
    expect(tool.avatar).toBe('core/workflow/template/tool');
    expect(tool.pluginData).toMatchObject({
      error: 'resource_no_permission'
    });
  });

  it('marks tool as tool_missing and preserves snapshot name/avatar when external tool is deleted (unExist)', async () => {
    const toolAppId = '507f1f77bcf86cd799439011';
    authAppByTmbIdMock.mockRejectedValue(AppErrEnum.unExist);
    const nodes = [
      toStoreNode({
        nodeId: 'agent-1',
        flowNodeType: FlowNodeTypeEnum.agent,
        name: 'Agent',
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Selected tools',
            renderTypeList: [],
            value: [
              {
                id: toolAppId,
                name: 'Snapshot Tool Name',
                avatar: 'core/workflow/template/tool',
                config: {}
              }
            ]
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'owner-tmb',
      viewerTmbId: 'viewer-tmb',
      isRoot: false
    });

    const tool = (nodes[0].inputs[0].value as any)[0];
    expect(authAppByTmbIdMock).toHaveBeenCalledWith({
      tmbId: 'viewer-tmb',
      appId: toolAppId,
      per: expect.anything(),
      isRoot: false
    });
    expect(getClientToolPreviewNodeMock).not.toHaveBeenCalled();
    expect(tool.name).toBe('Snapshot Tool Name');
    expect(tool.avatar).toBe('core/workflow/template/tool');
    expect(tool.pluginData).toMatchObject({
      error: 'tool_missing'
    });
  });

  it('passes only viewerTmbId (never ownerTmbId) when previewing debug tools and blocks unauthorized or missing viewer', async () => {
    const createDebugNodes = (source: string): StoreNodeItemType[] => [
      {
        nodeId: 'agent-debug-1',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Selected tools',
            renderTypeList: [FlowNodeInputTypeEnum.selectTool],
            value: [
              {
                id: 'systemTool-weather',
                metadataLocale: 'en',
                source,
                config: {}
              }
            ]
          }
        ],
        outputs: []
      }
    ];

    // 1. 查看者与所有者不同：仅传 viewerTmbId，不回退 ownerTmbId
    getClientToolPreviewNodeMock.mockRejectedValueOnce('plugin.debug_source_forbidden');
    const foreignNodes = createDebugNodes('debug:tmbId:tmb-owner');
    await rewriteAppWorkflowToDetail({
      nodes: foreignNodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-owner',
      viewerTmbId: 'tmb-viewer',
      isRoot: false
    });
    expect(getClientToolPreviewNodeMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        appId: 'systemTool-weather',
        source: 'debug:tmbId:tmb-owner',
        teamId: 'team-1',
        tmbId: 'tmb-viewer'
      })
    );
    expect(foreignNodes[0].inputs[0].value).toMatchObject([
      { pluginData: { error: 'plugin.debug_source_forbidden' } }
    ]);

    // 2. 查看者缺失：不传 tmbId，且绝不回退 ownerTmbId
    getClientToolPreviewNodeMock.mockRejectedValueOnce('plugin.debug_tmb_id_required');
    const noViewerNodes = createDebugNodes('debug:tmbId:tmb-owner');
    await rewriteAppWorkflowToDetail({
      nodes: noViewerNodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-owner',
      isRoot: false
    });
    const lastCallArg = getClientToolPreviewNodeMock.mock.lastCall?.[0];
    expect(lastCallArg).not.toHaveProperty('tmbId');
    expect(noViewerNodes[0].inputs[0].value).toMatchObject([
      { pluginData: { error: 'plugin.debug_tmb_id_required' } }
    ]);

    // 3. 查看者即调试工具所有者（即使与 app 所有者不同）：传 viewerTmbId 且正常加载
    getClientToolPreviewNodeMock.mockResolvedValueOnce({
      pluginId: 'systemTool-weather',
      name: 'Owner Debug Tool',
      avatar: 'tool-avatar',
      inputs: [],
      outputs: []
    });
    const ownerNodes = createDebugNodes('debug:tmbId:tmb-debug-owner');
    await rewriteAppWorkflowToDetail({
      nodes: ownerNodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-app-owner',
      viewerTmbId: 'tmb-debug-owner',
      isRoot: false
    });
    expect(getClientToolPreviewNodeMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        appId: 'systemTool-weather',
        source: 'debug:tmbId:tmb-debug-owner',
        teamId: 'team-1',
        tmbId: 'tmb-debug-owner'
      })
    );
    expect(ownerNodes[0].inputs[0].value).toMatchObject([{ name: 'Owner Debug Tool' }]);
    expect(ownerNodes[0].inputs[0].value).not.toMatchObject([
      { pluginData: { error: expect.anything() } }
    ]);
  });

  it('普通节点不投影 customVariable 输入', async () => {
    const input = {
      key: 'externalVariable',
      label: 'External variable',
      valueType: WorkflowIOValueTypeEnum.string,
      renderTypeList: [FlowNodeInputTypeEnum.customVariable],
      selectedType: FlowNodeInputTypeEnum.customVariable
    };
    const nodes = [
      toStoreNode({
        nodeId: 'ordinary-node',
        name: 'Ordinary node',
        flowNodeType: FlowNodeTypeEnum.textEditor,
        inputs: [input],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].inputs[0]).toEqual(input);
  });

  it('preserves explicit current HTTP tool input modes', async () => {
    const nodes = [
      toStoreNode({
        nodeId: 'http-tool',
        name: 'HTTP tool',
        flowNodeType: FlowNodeTypeEnum.httpRequest468,
        inputs: [
          {
            key: 'query',
            label: 'query',
            valueType: WorkflowIOValueTypeEnum.string,
            renderTypeList: [FlowNodeInputTypeEnum.reference],
            selectedType: FlowNodeInputTypeEnum.reference
          },
          {
            key: 'manual',
            label: 'manual',
            valueType: WorkflowIOValueTypeEnum.string,
            renderTypeList: [FlowNodeInputTypeEnum.reference],
            selectedType: FlowNodeInputTypeEnum.reference,
            defaultToAgentGenerated: false
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].inputs[0]).toMatchObject({
      selectedType: FlowNodeInputTypeEnum.reference
    });
    expect(nodes[0].inputs[1]).toMatchObject({
      defaultToAgentGenerated: false,
      selectedType: FlowNodeInputTypeEnum.reference
    });
  });
});

describe('rewriteAppWorkflowToDetail - workflow tool inputs', () => {
  it('preserves explicit current tool configuration', async () => {
    const agentInput = {
      key: 'legacy',
      label: 'Legacy',
      valueType: WorkflowIOValueTypeEnum.string,
      renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
      selectedType: FlowNodeInputTypeEnum.agentGenerated,
      defaultToAgentGenerated: true
    };
    const explicitManualInput = {
      key: 'manual',
      label: 'Manual',
      valueType: WorkflowIOValueTypeEnum.string,
      renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
      selectedType: FlowNodeInputTypeEnum.input,
      defaultToAgentGenerated: false
    };
    const nodes = [
      toStoreNode({
        nodeId: 'plugin-input',
        name: 'Plugin input',
        flowNodeType: FlowNodeTypeEnum.pluginInput,
        inputs: [agentInput, explicitManualInput],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].inputs[0]).toMatchObject({
      defaultToAgentGenerated: true,
      selectedType: FlowNodeInputTypeEnum.agentGenerated
    });
    expect(nodes[0].inputs[1]).toMatchObject({
      defaultToAgentGenerated: false,
      selectedType: FlowNodeInputTypeEnum.input
    });
  });

  it('hydrates a fixed-version workflow tool without changing its selected mode', async () => {
    const toolAppId = '507f1f77bcf86cd799439011';
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: toolAppId,
      pluginId: toolAppId,
      flowNodeType: FlowNodeTypeEnum.pluginModule,
      name: 'Workflow tool',
      avatar: '',
      intro: '',
      inputs: [],
      outputs: [],
      version: 'legacy-version-id',
      versionLabel: '2026-07-24 14:16:01',
      isLatestVersion: false
    });
    authAppByTmbIdMock.mockResolvedValue({});

    const nodes = [
      toStoreNode({
        nodeId: 'legacy-workflow-tool',
        name: 'Workflow tool',
        flowNodeType: FlowNodeTypeEnum.pluginModule,
        pluginId: toolAppId,
        version: 'legacy-version-id',
        inputs: [
          {
            key: 'text',
            label: 'text',
            valueType: WorkflowIOValueTypeEnum.string,
            required: true,
            value: '',
            selectedType: FlowNodeInputTypeEnum.input,
            renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference]
          },
          {
            key: 'text2',
            label: 'text2',
            valueType: WorkflowIOValueTypeEnum.string,
            value: '',
            selectedType: FlowNodeInputTypeEnum.input,
            renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference]
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].inputs[0]).toMatchObject({
      key: 'text',
      selectedType: FlowNodeInputTypeEnum.input
    });
    expect(nodes[0].inputs[1]).toMatchObject({
      key: 'text2',
      selectedType: FlowNodeInputTypeEnum.input,
      renderTypeList: [
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.input,
        FlowNodeInputTypeEnum.reference
      ]
    });
  });

  it('strips legacy canEdit from saved fixed-version system/commercial workflow tools while preserving version, values, and personal dynamic inputs', async () => {
    const systemToolId = 'systemTool-workflow-markdown';
    const personalPluginId = '507f1f77bcf86cd799439011';
    getClientToolPreviewNodeMock
      .mockResolvedValueOnce({
        id: systemToolId,
        pluginId: systemToolId,
        flowNodeType: FlowNodeTypeEnum.pluginModule,
        name: 'Markdown Converter',
        avatar: '',
        intro: '',
        inputs: [
          {
            key: 'markdown',
            label: 'Markdown',
            valueType: WorkflowIOValueTypeEnum.string,
            required: true,
            renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
            selectedType: FlowNodeInputTypeEnum.input
          }
        ],
        outputs: [],
        version: 'v1.0.0',
        versionLabel: 'v1.0.0',
        isLatestVersion: true
      })
      .mockResolvedValueOnce({
        id: personalPluginId,
        pluginId: personalPluginId,
        flowNodeType: FlowNodeTypeEnum.pluginModule,
        name: 'Personal Plugin',
        avatar: '',
        intro: '',
        inputs: [],
        outputs: [],
        version: 'v1.0.0',
        versionLabel: 'v1.0.0',
        isLatestVersion: true
      });
    authAppByTmbIdMock.mockResolvedValue({});

    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'fixed-system-workflow-tool',
        name: 'Markdown Converter',
        flowNodeType: FlowNodeTypeEnum.pluginModule,
        pluginId: systemToolId,
        version: 'v1.0.0',
        inputs: [
          {
            key: 'markdown',
            label: 'Markdown',
            valueType: WorkflowIOValueTypeEnum.string,
            required: true,
            canEdit: true,
            value: '',
            selectedType: FlowNodeInputTypeEnum.input,
            renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference]
          },
          {
            key: 'format',
            label: 'Format',
            valueType: WorkflowIOValueTypeEnum.string,
            required: true,
            canEdit: true,
            value: 'pdf',
            selectedType: FlowNodeInputTypeEnum.select,
            renderTypeList: [FlowNodeInputTypeEnum.select, FlowNodeInputTypeEnum.reference]
          }
        ],
        outputs: []
      },
      {
        nodeId: 'fixed-personal-dynamic-plugin',
        name: 'Personal Plugin',
        flowNodeType: FlowNodeTypeEnum.pluginModule,
        pluginId: personalPluginId,
        version: 'v1.0.0',
        inputs: [
          {
            key: NodeInputKeyEnum.addInputParam,
            label: 'Custom Inputs',
            valueType: WorkflowIOValueTypeEnum.object,
            canEdit: false,
            renderTypeList: [FlowNodeInputTypeEnum.addInputParam]
          },
          {
            key: 'dynamicVar',
            label: 'dynamicVar',
            valueType: WorkflowIOValueTypeEnum.string,
            canEdit: true,
            value: ['start', 'userChatInput'],
            selectedType: FlowNodeInputTypeEnum.reference,
            renderTypeList: [FlowNodeInputTypeEnum.reference]
          }
        ],
        outputs: []
      }
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].version).toBe('v1.0.0');
    expect(nodes[0].inputs[0]).toMatchObject({
      key: 'markdown',
      required: true,
      selectedType: FlowNodeInputTypeEnum.input,
      value: ''
    });
    expect(nodes[0].inputs[0]).not.toHaveProperty('canEdit');
    expect(nodes[0].inputs[1]).toMatchObject({
      key: 'format',
      required: true,
      selectedType: FlowNodeInputTypeEnum.select,
      value: 'pdf'
    });
    expect(nodes[0].inputs[1]).not.toHaveProperty('canEdit');

    expect(nodes[1].inputs[1]).toMatchObject({
      key: 'dynamicVar',
      canEdit: true,
      value: ['start', 'userChatInput']
    });
  });

  it('将已有节点保存的外部变量类型投影为父工作流可配置输入', async () => {
    const toolAppId = '507f1f77bcf86cd799439011';
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: toolAppId,
      pluginId: toolAppId,
      flowNodeType: FlowNodeTypeEnum.pluginModule,
      name: 'Workflow tool',
      avatar: '',
      intro: '',
      inputs: [
        {
          key: 'externalVariable',
          label: 'External variable',
          valueType: WorkflowIOValueTypeEnum.string,
          defaultValue: 'fallback',
          renderTypeList: [FlowNodeInputTypeEnum.reference, FlowNodeInputTypeEnum.input],
          selectedType: FlowNodeInputTypeEnum.reference
        }
      ],
      outputs: [],
      version: '',
      isLatestVersion: true
    });
    authAppByTmbIdMock.mockResolvedValue({});
    const nodes = [
      toStoreNode({
        nodeId: 'workflow-tool',
        name: 'Workflow tool',
        flowNodeType: FlowNodeTypeEnum.pluginModule,
        pluginId: toolAppId,
        version: '',
        inputs: [
          {
            key: 'externalVariable',
            label: 'External variable',
            valueType: WorkflowIOValueTypeEnum.string,
            value: 'saved-value',
            renderTypeList: [FlowNodeInputTypeEnum.customVariable],
            selectedType: FlowNodeInputTypeEnum.customVariable
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].inputs[0]).toMatchObject({
      value: 'saved-value',
      defaultValue: 'fallback',
      canAgentGenerated: true,
      defaultToAgentGenerated: true,
      renderTypeList: [
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.reference,
        FlowNodeInputTypeEnum.input
      ],
      selectedType: FlowNodeInputTypeEnum.agentGenerated
    });
  });

  it.each([FlowNodeInputTypeEnum.reference, FlowNodeInputTypeEnum.input])(
    '投影外部变量时保留旧节点显式选择的 %s 类型',
    async (selectedType) => {
      const toolAppId = '507f1f77bcf86cd799439011';
      getClientToolPreviewNodeMock.mockResolvedValue({
        id: toolAppId,
        pluginId: toolAppId,
        flowNodeType: FlowNodeTypeEnum.pluginModule,
        name: 'Workflow tool',
        avatar: '',
        intro: '',
        inputs: [
          {
            key: 'externalVariable',
            label: 'External variable',
            valueType: WorkflowIOValueTypeEnum.string,
            renderTypeList: [FlowNodeInputTypeEnum.customVariable]
          }
        ],
        outputs: [],
        version: '',
        isLatestVersion: true
      });
      authAppByTmbIdMock.mockResolvedValue({});
      const nodes = [
        toStoreNode({
          nodeId: 'workflow-tool',
          name: 'Workflow tool',
          flowNodeType: FlowNodeTypeEnum.pluginModule,
          pluginId: toolAppId,
          version: '',
          inputs: [
            {
              key: 'externalVariable',
              label: 'External variable',
              valueType: WorkflowIOValueTypeEnum.string,
              value:
                selectedType === FlowNodeInputTypeEnum.reference
                  ? ['workflowStart', 'userChatInput']
                  : 'fixed value',
              renderTypeList: [
                FlowNodeInputTypeEnum.customVariable,
                FlowNodeInputTypeEnum.reference,
                FlowNodeInputTypeEnum.input
              ],
              selectedType
            }
          ],
          outputs: []
        })
      ];

      await rewriteAppWorkflowToDetail({
        nodes,
        teamId: 'team-1',
        ownerTmbId: 'tmb-1',
        isRoot: false
      });

      expect(nodes[0].inputs[0]).toMatchObject({
        renderTypeList: [
          FlowNodeInputTypeEnum.agentGenerated,
          FlowNodeInputTypeEnum.reference,
          FlowNodeInputTypeEnum.input
        ],
        selectedType
      });
    }
  );

  it.each([
    ['工作流工具', FlowNodeTypeEnum.pluginModule],
    ['嵌套工作流', FlowNodeTypeEnum.appModule]
  ])('将固定版本%s保存的外部变量投影为父工作流可配置输入', async (_, flowNodeType) => {
    const toolAppId = '507f1f77bcf86cd799439012';
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: toolAppId,
      pluginId: toolAppId,
      flowNodeType,
      name: 'Fixed workflow',
      avatar: '',
      intro: '',
      inputs: [],
      outputs: [],
      version: 'fixed-version-id',
      isLatestVersion: false
    });
    authAppByTmbIdMock.mockResolvedValue({});
    const nodes = [
      toStoreNode({
        nodeId: 'fixed-workflow',
        name: 'Fixed workflow',
        flowNodeType,
        pluginId: toolAppId,
        version: 'fixed-version-id',
        inputs: [
          {
            key: 'externalVariable',
            label: 'External variable',
            valueType: WorkflowIOValueTypeEnum.string,
            value: 'saved-value',
            renderTypeList: [FlowNodeInputTypeEnum.customVariable],
            selectedType: FlowNodeInputTypeEnum.customVariable
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].inputs[0]).toMatchObject({
      value: 'saved-value',
      canAgentGenerated: true,
      defaultToAgentGenerated: true,
      renderTypeList: [
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.reference,
        FlowNodeInputTypeEnum.input
      ],
      selectedType: FlowNodeInputTypeEnum.agentGenerated
    });
  });

  it('hydrates a fixed-version system tool without changing its selected mode', async () => {
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: 'systemTool-bocha',
      pluginId: 'systemTool-bocha',
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'System tool',
      avatar: '',
      intro: '',
      inputs: [],
      outputs: [],
      version: '0.1.1',
      versionLabel: '0.1.1',
      isLatestVersion: false
    });

    const nodes = [
      toStoreNode({
        nodeId: 'legacy-system-tool',
        name: 'System tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        pluginId: 'systemTool-bocha',
        version: '0.1.1',
        inputs: [
          {
            key: 'query',
            label: 'query',
            valueType: WorkflowIOValueTypeEnum.string,
            required: true,
            value: '',
            selectedType: FlowNodeInputTypeEnum.input,
            renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference]
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].inputs[0]).toMatchObject({
      key: 'query',
      selectedType: FlowNodeInputTypeEnum.input
    });
  });
  it('preserves node and Agent metadata snapshots when reopening in another UI locale', async () => {
    const queryPreview = {
      key: 'query',
      label: 'English query',
      description: 'English query description',
      placeholder: 'Enter query',
      valueType: WorkflowIOValueTypeEnum.string,
      renderTypeList: [FlowNodeInputTypeEnum.input]
    };
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: 'systemTool-search',
      pluginId: 'systemTool-search',
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'English definition name',
      intro: 'English definition intro',
      metadataLocale: 'en',
      avatar: 'search.svg',
      version: '',
      inputs: [queryPreview],
      outputs: [
        {
          id: 'result',
          key: 'result',
          label: 'English result',
          description: 'English result description',
          valueType: WorkflowIOValueTypeEnum.string,
          type: 'static'
        }
      ]
    });
    const nodes = [
      {
        nodeId: 'tool-node',
        flowNodeType: FlowNodeTypeEnum.tool,
        pluginId: 'systemTool-search',
        metadataLocale: 'en',
        name: 'User node name',
        intro: 'User node intro',
        pluginData: { name: 'Saved plugin name', readmeUrl: 'https://example.com/saved.md' },
        inputs: [
          {
            ...queryPreview,
            label: 'Saved query label',
            description: '',
            placeholder: 'Saved query placeholder',
            value: 'saved query value'
          }
        ],
        outputs: [
          {
            id: 'result',
            key: 'result',
            label: 'Saved result label',
            description: 'Saved result description',
            value: 'saved output value',
            valueType: WorkflowIOValueTypeEnum.string,
            type: 'static'
          }
        ]
      },
      {
        nodeId: 'agent-node',
        flowNodeType: FlowNodeTypeEnum.agent,
        name: 'Agent',
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: '',
            renderTypeList: [FlowNodeInputTypeEnum.selectTool],
            value: [
              {
                id: 'systemTool-search',
                name: 'User Agent tool name',
                metadataLocale: 'en',
                config: { query: 'Agent saved value' },
                inputs: [{ key: 'query', mode: 'agentGenerated' }]
              }
            ]
          }
        ],
        outputs: []
      }
    ] as StoreNodeItemType[];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(getClientToolPreviewNodeMock).toHaveBeenCalledWith(
      expect.objectContaining({ appId: 'systemTool-search', lang: 'en' })
    );
    expect(nodes[0]).toMatchObject({
      name: 'User node name',
      intro: 'User node intro',
      metadataLocale: 'en',
      pluginData: {
        name: 'Saved plugin name',
        readmeUrl: 'https://example.com/saved.md'
      },
      inputs: [
        {
          label: 'Saved query label',
          description: '',
          placeholder: 'Saved query placeholder',
          value: 'saved query value'
        }
      ],
      outputs: [
        {
          label: 'Saved result label',
          description: 'Saved result description',
          value: 'saved output value'
        }
      ]
    });
    expect(nodes[1].inputs[0].value).toEqual([
      expect.objectContaining({
        name: 'User Agent tool name',
        metadataLocale: 'en',
        inputs: expect.arrayContaining([expect.objectContaining({ key: 'query' })])
      })
    ]);
  });

  it('uses English for legacy metadata rebuilds but preserves existing empty snapshot text', async () => {
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: 'systemTool-search',
      pluginId: 'systemTool-search',
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'English definition',
      intro: 'English summary',
      metadataLocale: 'en',
      avatar: 'search.svg',
      version: '',
      inputs: [
        {
          key: 'query',
          label: 'English query',
          description: 'English description',
          placeholder: 'Enter query',
          valueType: WorkflowIOValueTypeEnum.string,
          renderTypeList: [FlowNodeInputTypeEnum.input]
        }
      ],
      outputs: [
        {
          id: 'result',
          key: 'result',
          label: 'English result',
          description: 'English output',
          valueType: WorkflowIOValueTypeEnum.string,
          type: 'static'
        }
      ]
    });
    const nodes = [
      {
        nodeId: 'legacy-tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        pluginId: 'systemTool-search',
        name: 'Legacy node name',
        intro: '',
        pluginData: { name: '', readmeUrl: '' },
        inputs: [
          {
            key: 'query',
            label: '',
            description: '',
            placeholder: '',
            value: '',
            valueType: WorkflowIOValueTypeEnum.string,
            renderTypeList: [FlowNodeInputTypeEnum.input]
          }
        ],
        outputs: [
          {
            id: 'result',
            key: 'result',
            label: '',
            description: '',
            value: '',
            valueType: WorkflowIOValueTypeEnum.string,
            type: 'static'
          }
        ]
      },
      {
        nodeId: 'legacy-agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        name: 'Agent',
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: '',
            renderTypeList: [FlowNodeInputTypeEnum.selectTool],
            value: [{ id: 'systemTool-search', name: '', config: {} }]
          }
        ],
        outputs: []
      }
    ] as StoreNodeItemType[];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(getClientToolPreviewNodeMock).toHaveBeenCalledWith(
      expect.objectContaining({ appId: 'systemTool-search', lang: 'en' })
    );
    expect(nodes[0]).toMatchObject({
      name: 'Legacy node name',
      intro: '',
      pluginData: { name: '', readmeUrl: '' }
    });
    expect(nodes[0]).not.toHaveProperty('metadataLocale');
    expect(nodes[0].inputs[0]).toMatchObject({
      label: '',
      description: '',
      placeholder: '',
      value: ''
    });
    expect(nodes[0].outputs[0]).toMatchObject({
      label: '',
      description: '',
      value: ''
    });
    expect(nodes[1].inputs[0].value).toEqual([expect.objectContaining({ name: '' })]);
    expect(nodes[1].inputs[0].value).not.toHaveProperty('0.metadataLocale');
  });
});

describe('rewriteAppWorkflowToDetail - tool set descriptions', () => {
  beforeEach(() => {
    getClientToolPreviewNodeMock.mockReset();
    authAppByTmbIdMock.mockReset();
  });

  it('keeps the plugin reference ID after migrating a legacy hidden MCP input', async () => {
    const pluginId = '507f1f77bcf86cd799439011';
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: pluginId,
      pluginId,
      flowNodeType: FlowNodeTypeEnum.toolSet,
      name: 'External MCP tool set',
      avatar: '',
      intro: '',
      inputs: [],
      outputs: [],
      version: '',
      isLatestVersion: true,
      source: 'mcp',
      toolConfig: {
        mcpToolSet: {
          toolId: pluginId,
          toolList: [{ name: 'search', description: 'Search' }]
        }
      }
    });
    authAppByTmbIdMock.mockResolvedValue({});
    const workflow = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'legacy-external-tool-set',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          pluginId,
          name: 'External MCP tool set',
          inputs: [
            {
              key: 'legacy-tool-set-config',
              label: 'MCP tool set config',
              renderTypeList: [FlowNodeInputTypeEnum.input],
              value: {
                url: 'https://mcp.example.com',
                toolList: [{ name: 'search', description: 'Search' }]
              }
            }
          ],
          outputs: []
        }
      ],
      edges: []
    });

    await rewriteAppWorkflowToDetail({
      nodes: workflow.nodes,
      teamId: 'team-1',
      ownerTmbId: 'owner-1',
      isRoot: false
    });

    expect(getClientToolPreviewNodeMock).toHaveBeenCalledWith(
      expect.objectContaining({ appId: pluginId })
    );
    expect(OpenAPIStoreNodeItemTypeSchema.safeParse(workflow.nodes[0]).success).toBe(true);
    expect(workflow.nodes[0].toolConfig?.mcpToolSet).toMatchObject({
      toolId: pluginId,
      toolList: [{ name: 'search', description: 'Search' }]
    });
  });

  it('保留工具集节点已编辑的子工具描述', async () => {
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: 'systemTool-toolset',
      pluginId: 'systemTool-toolset',
      flowNodeType: FlowNodeTypeEnum.toolSet,
      name: 'Tool set',
      avatar: '',
      intro: '',
      inputs: [],
      outputs: [],
      version: 'v2',
      isLatestVersion: true,
      toolConfig: {
        systemToolSet: {
          toolId: 'systemTool-toolset',
          toolList: [
            { toolId: 'search', name: 'Search', description: 'Definition description' },
            { toolId: 'blank', name: 'Blank', description: 'Definition blank description' },
            { toolId: 'new', name: 'New', description: 'New definition description' }
          ]
        }
      }
    });
    const nodes = [
      toStoreNode({
        nodeId: 'tool-set',
        name: 'Tool set',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        pluginId: 'systemTool-toolset',
        inputs: [],
        outputs: [],
        toolConfig: {
          systemToolSet: {
            toolId: 'systemTool-toolset',
            toolList: [
              { toolId: 'search', name: 'Search', description: 'Custom description' },
              { toolId: 'blank', name: 'Blank', description: '' },
              { toolId: 'removed', name: 'Removed', description: 'Removed description' }
            ]
          }
        }
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].toolConfig?.systemToolSet?.toolList).toEqual([
      { toolId: 'search', name: 'Search', description: 'Custom description' },
      { toolId: 'blank', name: 'Blank', description: '' },
      { toolId: 'new', name: 'New', description: 'New definition description' }
    ]);
  });

  it('encrypts inline HTTP parent auth before returning a detail response', async () => {
    const secret = 'http-detail-secret';
    const httpToolSet = {
      baseUrl: 'https://api.example.com',
      headerSecret: { Authorization: { value: secret } },
      toolList: [
        {
          name: 'search',
          description: 'Search',
          path: '/search',
          method: 'GET'
        }
      ]
    };
    const nodes = [
      toStoreNode({
        nodeId: 'tool-set',
        name: 'Tool set',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig: { httpToolSet }
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(getClientToolPreviewNodeMock).not.toHaveBeenCalled();
    const resultToolSet = nodes[0].toolConfig?.httpToolSet;
    if (!resultToolSet || !('headerSecret' in resultToolSet)) {
      throw new Error('HTTP toolset auth is missing');
    }
    expect(resultToolSet.headerSecret?.Authorization).toEqual({
      secret: SecretMaskedValue
    });
    expect(JSON.stringify(nodes)).not.toContain(secret);
  });

  it('masks per-tool auth on complete HTTP tool-set detail responses without returning ciphertext', async () => {
    const secret = 'stored-http-tool-secret';
    const encryptedSecret = 'encrypted-http-tool-secret';
    const httpToolSet = {
      baseUrl: 'https://api.example.com',
      toolList: [
        {
          name: 'search',
          description: 'Search',
          path: '/search',
          method: 'GET',
          headerSecret: { Authorization: { secret: encryptedSecret } }
        },
        {
          name: 'create',
          description: 'Create',
          path: '/create',
          method: 'POST',
          headerSecret: { Authorization: { value: secret } }
        }
      ]
    };
    const nodes = [
      toStoreNode({
        nodeId: 'tool-set',
        name: 'Tool set',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig: { httpToolSet }
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].toolConfig?.httpToolSet?.toolList?.[0]).toMatchObject({
      headerSecret: { Authorization: { secret: SecretMaskedValue } }
    });
    expect(nodes[0].toolConfig?.httpToolSet?.toolList?.[1]).toMatchObject({
      headerSecret: { Authorization: { secret: SecretMaskedValue } }
    });
    expect(JSON.stringify(nodes)).not.toContain(secret);
    expect(JSON.stringify(nodes)).not.toContain(encryptedSecret);
  });
});

describe('rewriteAppWorkflowToDetail - tool call inputs', () => {
  it('保留候选类型并由画布按工具上下文处理用户问题', async () => {
    const userQuestion = {
      key: NodeInputKeyEnum.userChatInput,
      label: 'User question',
      valueType: WorkflowIOValueTypeEnum.string,
      renderTypeList: [
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.reference,
        FlowNodeInputTypeEnum.textarea
      ],
      selectedType: FlowNodeInputTypeEnum.agentGenerated
    };
    const nodes = [
      toStoreNode({
        nodeId: 'tool-call',
        name: 'Tool call',
        flowNodeType: FlowNodeTypeEnum.toolCall,
        inputs: [userQuestion],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].inputs[0]).toMatchObject({
      selectedType: FlowNodeInputTypeEnum.agentGenerated,
      renderTypeList: [
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.reference,
        FlowNodeInputTypeEnum.textarea
      ]
    });
  });
});

describe('rewriteAppWorkflowToDetail - agent skills', () => {
  beforeEach(() => {
    getClientToolPreviewNodeMock.mockReset();
    authAppByTmbIdMock.mockReset();
  });

  it('在 app detail 改写阶段标记已删除 Skill，并刷新可用 Skill 的快照信息', async () => {
    const user = await getUser(`agent-skill-detail-${getNanoid(6)}`);
    const [activeSkill, deletedSkill] = await insertAgentSkillDocs([
      {
        name: 'Current Skill Name',
        description: 'Current skill description',
        avatar: 'current-avatar',
        type: AgentSkillTypeEnum.skill,
        source: AgentSkillSourceEnum.personal,
        teamId: user.teamId,
        tmbId: user.tmbId
      },
      {
        name: 'Deleted Skill Name',
        description: 'Deleted skill description',
        type: AgentSkillTypeEnum.skill,
        source: AgentSkillSourceEnum.personal,
        teamId: user.teamId,
        tmbId: user.tmbId,
        deleteTime: new Date()
      }
    ]);
    const skillsInput = {
      key: NodeInputKeyEnum.skills,
      label: 'Skills',
      renderTypeList: [],
      value: [
        {
          skillId: String(activeSkill._id)
        },
        {
          skillId: String(deletedSkill._id),
          name: 'Deleted Snapshot',
          description: 'Deleted snapshot description'
        }
      ]
    };
    const nodes = [
      toStoreNode({
        nodeId: 'agent',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Selected tools',
            renderTypeList: [],
            value: []
          },
          skillsInput
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: user.teamId,
      ownerTmbId: user.tmbId,
      isRoot: false,
      resources: [{ type: 'skill', id: String(activeSkill._id) }]
    });

    const rewrittenSkills = nodes[0].inputs.find((input) => input.key === NodeInputKeyEnum.skills)
      ?.value as SelectedAgentSkillItemType[];

    expect(rewrittenSkills).toEqual([
      {
        skillId: String(activeSkill._id),
        source: activeSkill.source,
        name: 'Current Skill Name',
        description: 'Current skill description',
        avatar: 'current-avatar'
      },
      {
        skillId: String(deletedSkill._id),
        name: 'Deleted Snapshot',
        description: 'Deleted snapshot description',
        avatar: undefined,
        error: 'resource_missing'
      }
    ]);
  });

  it('刷新最新工具节点时保留旧节点选中的引用类型', async () => {
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: 'mcp-app-1/tool',
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'Tool',
      avatar: 'new-avatar',
      intro: '',
      inputs: [
        {
          key: 'size',
          label: 'Size',
          valueType: WorkflowIOValueTypeEnum.number,
          value: '1',
          renderTypeList: [FlowNodeInputTypeEnum.select, FlowNodeInputTypeEnum.reference],
          list: [
            { label: '1', value: '1' },
            { label: '2', value: '2' }
          ]
        }
      ],
      outputs: [
        {
          id: 'rawResponse',
          key: 'rawResponse',
          type: FlowNodeOutputTypeEnum.static,
          valueType: WorkflowIOValueTypeEnum.any
        }
      ],
      version: '',
      versionLabel: 'latest',
      isLatestVersion: true
    });
    authAppByTmbIdMock.mockResolvedValue({});

    const nodes = [
      toStoreNode({
        nodeId: 'tool',
        name: 'Tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        pluginId: 'mcp-app-1/tool',
        inputs: [
          {
            key: 'size',
            label: 'Size',
            valueType: WorkflowIOValueTypeEnum.number,
            value: ['start', 'amount'],
            selectedType: FlowNodeInputTypeEnum.reference,
            renderTypeList: [FlowNodeInputTypeEnum.reference]
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].inputs[0]).toMatchObject({
      key: 'size',
      value: ['start', 'amount'],
      selectedType: FlowNodeInputTypeEnum.reference,
      renderTypeList: [
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.reference,
        FlowNodeInputTypeEnum.select
      ],
      list: [
        { label: '1', value: '1' },
        { label: '2', value: '2' }
      ]
    });
  });

  it.each([
    ['mcp-app-1/search', 'MCP search description'],
    ['http-app-1/search', 'HTTP search description']
  ])('补齐 %s 工具节点的空 intro', async (pluginId, description) => {
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: pluginId,
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'Search Tool',
      avatar: 'tool-avatar',
      intro: description,
      inputs: [],
      outputs: [],
      version: '',
      isLatestVersion: true
    });
    authAppByTmbIdMock.mockResolvedValue({});

    for (const [originalIntro, expectedIntro] of [
      [undefined, description],
      ['', ''],
      ['  ', '  ']
    ] as const) {
      const nodes = [
        toStoreNode({
          nodeId: 'tool',
          name: 'Search Tool',
          flowNodeType: FlowNodeTypeEnum.tool,
          pluginId,
          intro: originalIntro,
          inputs: [],
          outputs: []
        })
      ];

      await rewriteAppWorkflowToDetail({
        nodes,
        teamId: 'team-1',
        ownerTmbId: 'tmb-1',
        isRoot: false
      });

      expect(nodes[0].intro).toBe(expectedIntro);
    }
  });

  it.each([
    ['mcp-app-1/search', 'Saved MCP description'],
    ['http-app-1/search', 'Saved HTTP description']
  ])('保留 %s 工具节点已有 intro', async (pluginId, originalIntro) => {
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: pluginId,
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'Search Tool',
      avatar: 'tool-avatar',
      intro: 'Remote description',
      inputs: [],
      outputs: [],
      version: '',
      isLatestVersion: true
    });
    authAppByTmbIdMock.mockResolvedValue({});

    const nodes = [
      toStoreNode({
        nodeId: 'tool',
        name: 'Search Tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        pluginId,
        intro: originalIntro,
        inputs: [],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].intro).toBe(originalIntro);
  });

  it('刷新最新工具节点时保留 agentGenerated 推荐并显式保存手动类型', async () => {
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: 'mcp-app-1/search',
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'Search Tool',
      avatar: 'new-avatar',
      intro: '',
      inputs: [
        {
          key: 'query',
          label: 'Query',
          valueType: WorkflowIOValueTypeEnum.string,
          value: '',
          renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
          defaultToAgentGenerated: true,
          toolDescription: 'Search query'
        }
      ],
      outputs: [],
      version: '',
      versionLabel: 'latest',
      isLatestVersion: true
    });
    authAppByTmbIdMock.mockResolvedValue({});

    const nodes = [
      toStoreNode({
        nodeId: 'tool',
        name: 'Search Tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        pluginId: 'mcp-app-1/search',
        inputs: [
          {
            key: 'query',
            label: 'Query',
            valueType: WorkflowIOValueTypeEnum.string,
            value: 'legacy value',
            renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference]
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].inputs[0]).toMatchObject({
      key: 'query',
      value: 'legacy value',
      renderTypeList: [
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.input,
        FlowNodeInputTypeEnum.reference
      ],
      defaultToAgentGenerated: true,
      toolDescription: 'Search query'
    });
    expect(nodes[0].inputs[0].selectedType).toBe(FlowNodeInputTypeEnum.input);
  });

  it('刷新最新工具节点时保留当前 selectedType', async () => {
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: 'mcp-app-1/search',
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'Search Tool',
      avatar: 'new-avatar',
      intro: '',
      inputs: [
        {
          key: 'query',
          label: 'Query',
          valueType: WorkflowIOValueTypeEnum.string,
          value: '',
          renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
          defaultToAgentGenerated: true,
          toolDescription: 'Search query'
        }
      ],
      outputs: [],
      version: '',
      versionLabel: 'latest',
      isLatestVersion: true
    });
    authAppByTmbIdMock.mockResolvedValue({});

    const nodes = [
      toStoreNode({
        nodeId: 'tool',
        name: 'Search Tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        pluginId: 'mcp-app-1/search',
        inputs: [
          {
            key: 'query',
            label: 'Query',
            valueType: WorkflowIOValueTypeEnum.string,
            value: '',
            selectedType: FlowNodeInputTypeEnum.input,
            renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference]
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].inputs[0]).toMatchObject({
      key: 'query',
      renderTypeList: [
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.input,
        FlowNodeInputTypeEnum.reference
      ]
    });
    expect(nodes[0].inputs[0].selectedType).toBe(FlowNodeInputTypeEnum.input);
  });

  it('保留 Agent 工具和 Skill 输入的引用模式值，不按选择列表重写', async () => {
    const toolReferenceValue = ['source-node', 'tools'];
    const skillReferenceValue = ['source-node', 'skills'];
    const toolInput = {
      key: NodeInputKeyEnum.selectedTools,
      label: 'Selected tools',
      renderTypeList: [FlowNodeInputTypeEnum.selectTool, FlowNodeInputTypeEnum.reference],
      selectedType: FlowNodeInputTypeEnum.reference,
      value: toolReferenceValue
    };
    const skillsInput = {
      key: NodeInputKeyEnum.skills,
      label: 'Skills',
      renderTypeList: [FlowNodeInputTypeEnum.selectSkill, FlowNodeInputTypeEnum.reference],
      selectedType: FlowNodeInputTypeEnum.reference,
      value: skillReferenceValue
    };
    const nodes = [
      toStoreNode({
        nodeId: 'agent',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [toolInput, skillsInput],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(toolInput.value).toEqual(toolReferenceValue);
    expect(skillsInput.value).toEqual(skillReferenceValue);
    expect(getClientToolPreviewNodeMock).not.toHaveBeenCalled();
  });

  it('校验嵌套工具权限时透传 root 身份', async () => {
    const toolAppId = '507f1f77bcf86cd799439011';
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: toolAppId,
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'Personal Tool',
      avatar: '',
      intro: '',
      inputs: [],
      outputs: [],
      version: 'v1'
    });
    authAppByTmbIdMock.mockResolvedValue({});

    const nodes = [
      toStoreNode({
        nodeId: 'agent',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Selected tools',
            renderTypeList: [],
            value: [
              {
                id: toolAppId,
                config: {}
              }
            ]
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: true
    });

    expect(authAppByTmbIdMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tmbId: 'tmb-1',
        appId: toolAppId,
        isRoot: true
      })
    );
  });

  it('保留有效 Agent 工具，不因单个缺少 config 清空工具列表', async () => {
    const validToolId = '507f1f77bcf86cd799439014';
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: validToolId,
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'Valid tool',
      avatar: '',
      intro: '',
      inputs: [],
      outputs: [],
      version: 'v1'
    });
    authAppByTmbIdMock.mockResolvedValue({});

    const nodes = [
      toStoreNode({
        nodeId: 'agent',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Selected tools',
            renderTypeList: [],
            value: [{ id: 'invalid-tool' }, { id: validToolId, config: {} }]
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(nodes[0].inputs[0].value).toMatchObject([expect.objectContaining({ id: validToolId })]);
  });

  it('刷新 Agent 工具时保留已保存的 input selectedType 配置', async () => {
    const toolAppId = '507f1f77bcf86cd799439012';
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: toolAppId,
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'Personal Tool',
      avatar: '',
      intro: '',
      inputs: [
        {
          key: 'query',
          label: 'Query',
          valueType: WorkflowIOValueTypeEnum.string,
          value: '',
          renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
          defaultToAgentGenerated: true,
          toolDescription: 'Query'
        }
      ],
      outputs: [],
      version: 'v1'
    });
    authAppByTmbIdMock.mockResolvedValue({});

    const toolInput = {
      key: NodeInputKeyEnum.selectedTools,
      label: 'Selected tools',
      renderTypeList: [],
      value: [
        {
          id: toolAppId,
          inputs: [
            {
              key: 'query',
              mode: 'manual'
            }
          ],
          config: {
            query: 'manual value'
          }
        }
      ]
    };
    const nodes = [
      toStoreNode({
        nodeId: 'agent',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [toolInput],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(
      nodes[0].inputs.find((input) => input.key === NodeInputKeyEnum.selectedTools)?.value
    ).toMatchObject([
      {
        inputs: [
          {
            key: 'query',
            value: 'manual value',
            renderTypeList: [
              FlowNodeInputTypeEnum.agentGenerated,
              FlowNodeInputTypeEnum.input,
              FlowNodeInputTypeEnum.reference
            ],
            selectedType: FlowNodeInputTypeEnum.input
          }
        ]
      }
    ]);
  });

  it('刷新 Agent 中的旧工作流工具时恢复 toolDescription 对应的 AI 生成类型', async () => {
    const toolAppId = '507f1f77bcf86cd799439013';
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: toolAppId,
      flowNodeType: FlowNodeTypeEnum.pluginModule,
      name: 'Legacy workflow tool',
      avatar: '',
      intro: '',
      inputs: [
        {
          key: 'text',
          label: 'text',
          valueType: WorkflowIOValueTypeEnum.string,
          required: true,
          value: '',
          renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
          toolDescription: 'text'
        }
      ],
      outputs: [],
      version: 'v1'
    });
    authAppByTmbIdMock.mockResolvedValue({});

    const toolInput = {
      key: NodeInputKeyEnum.selectedTools,
      label: 'Selected tools',
      renderTypeList: [],
      value: [
        {
          id: toolAppId,
          config: {}
        }
      ]
    };
    const nodes = [
      toStoreNode({
        nodeId: 'agent',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [toolInput],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(
      nodes[0].inputs.find((input) => input.key === NodeInputKeyEnum.selectedTools)?.value
    ).toMatchObject([
      {
        inputs: [
          {
            key: 'text',
            selectedType: FlowNodeInputTypeEnum.agentGenerated,
            renderTypeList: [
              FlowNodeInputTypeEnum.agentGenerated,
              FlowNodeInputTypeEnum.input,
              FlowNodeInputTypeEnum.reference
            ]
          }
        ]
      }
    ]);
  });

  it('刷新 Agent 中的旧系统工具时保留 toolDescription AI 参数兼容', async () => {
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: 'systemTool-bocha',
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'Legacy system tool',
      avatar: '',
      intro: '',
      inputs: [
        {
          key: 'query',
          label: 'query',
          valueType: WorkflowIOValueTypeEnum.string,
          required: true,
          value: '',
          renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
          defaultToAgentGenerated: false,
          toolDescription: 'Search query'
        }
      ],
      outputs: [],
      version: '0.1.1'
    });

    const toolInput = {
      key: NodeInputKeyEnum.selectedTools,
      label: 'Selected tools',
      renderTypeList: [],
      value: [
        {
          id: 'systemTool-bocha',
          config: {}
        }
      ]
    };
    const nodes = [
      toStoreNode({
        nodeId: 'agent',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [toolInput],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false
    });

    expect(
      nodes[0].inputs.find((input) => input.key === NodeInputKeyEnum.selectedTools)?.value
    ).toMatchObject([
      {
        inputs: [
          {
            key: 'query',
            selectedType: FlowNodeInputTypeEnum.agentGenerated,
            renderTypeList: [
              FlowNodeInputTypeEnum.agentGenerated,
              FlowNodeInputTypeEnum.input,
              FlowNodeInputTypeEnum.reference
            ]
          }
        ]
      }
    ]);
  });

  it('按当前语言展示调试工具 metadata 缺失错误', async () => {
    getClientToolPreviewNodeMock.mockRejectedValueOnce({
      response: {
        data: {
          error: {
            message: 'Debug plugin metadata not found: debug:tmbId:tmb-1',
            reason: {
              en: 'Debug plugin metadata not found: debug:tmbId:tmb-1',
              'zh-CN': '调试插件元数据不存在: debug:tmbId:tmb-1'
            }
          }
        }
      }
    });

    const toolInput = {
      key: NodeInputKeyEnum.selectedTools,
      label: 'Selected tools',
      renderTypeList: [],
      value: [
        {
          id: 'systemTool-weather',
          source: 'debug:tmbId:tmb-1',
          config: {}
        }
      ]
    };
    const nodes = [
      toStoreNode({
        nodeId: 'agent',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [toolInput],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false,
      lang: 'zh-CN'
    });

    expect(
      nodes[0].inputs.find((input) => input.key === NodeInputKeyEnum.selectedTools)?.value
    ).toMatchObject([
      {
        pluginData: {
          error: '调试插件元数据不存在: debug:tmbId:tmb-1'
        },
        inputs: [],
        rawInputs: undefined
      }
    ]);
  });

  it('保留 Agent 知识库选择输入的引用模式值，不按知识库列表重写', async () => {
    const user = await getUser(`agent-dataset-reference-${getNanoid(6)}`);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Reference Trigger Dataset',
        vectorModel: 'text-embedding-3-small',
        teamId: String(user.teamId),
        tmbId: String(user.tmbId)
      }
    });
    const referenceValue = ['source-node', 'datasets'];
    const datasetSelectInput = {
      key: NodeInputKeyEnum.datasetSelectList,
      label: 'Datasets',
      renderTypeList: [FlowNodeInputTypeEnum.selectDataset, FlowNodeInputTypeEnum.reference],
      selectedType: FlowNodeInputTypeEnum.reference,
      value: referenceValue
    };
    const nodes = [
      toStoreNode({
        nodeId: 'agent',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Selected tools',
            renderTypeList: [],
            value: []
          },
          datasetSelectInput,
          {
            key: NodeInputKeyEnum.datasetParams,
            label: 'Dataset params',
            renderTypeList: [],
            value: {
              datasets: [
                {
                  datasetId: String(dataset._id),
                  avatar: 'old-avatar',
                  name: 'Old Name',
                  vectorModel: {
                    model: 'old-model'
                  }
                }
              ]
            }
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: user.teamId,
      ownerTmbId: user.tmbId,
      isRoot: false,
      resources: [{ type: 'dataset', id: String(dataset._id) }]
    });

    expect(datasetSelectInput.value).toEqual(referenceValue);
  });

  it('刷新 ChatAgent 的知识库参数快照信息', async () => {
    const user = await getUser(`agent-dataset-params-${getNanoid(6)}`);
    const embeddingModel = getModelTestDefaults().embedding;
    if (!embeddingModel) throw new Error('Embedding test model default is missing');
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Current Dataset Name',
        avatar: '/icon/current-dataset.svg',
        vectorModelId: embeddingModel.modelId,
        teamId: String(user.teamId),
        tmbId: String(user.tmbId)
      }
    });
    const datasetParamsInput = {
      key: NodeInputKeyEnum.datasetParams,
      label: 'Dataset params',
      renderTypeList: [],
      value: {
        datasets: [
          {
            datasetId: String(dataset._id),
            avatar: 'old-avatar',
            name: 'Old Dataset Name',
            vectorModel: {
              model: 'old-model'
            }
          }
        ]
      }
    };
    const nodes = [
      toStoreNode({
        nodeId: 'agent',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Selected tools',
            renderTypeList: [],
            value: []
          },
          datasetParamsInput
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: user.teamId,
      ownerTmbId: user.tmbId,
      isRoot: false,
      resources: [{ type: 'dataset', id: String(dataset._id) }]
    });

    const rewrittenDatasetParams = nodes[0].inputs.find(
      (input) => input.key === NodeInputKeyEnum.datasetParams
    )?.value as AppFormEditFormType['dataset'];

    expect(rewrittenDatasetParams.datasets).toEqual([
      {
        datasetId: String(dataset._id),
        name: 'Current Dataset Name',
        avatar: '/icon/current-dataset.svg',
        type: DatasetTypeEnum.dataset,
        vectorModel: expect.objectContaining({
          modelId: embeddingModel.modelId,
          model: ''
        })
      }
    ]);
  });

  it('兼容旧版单对象知识库选择项并补齐详情快照', async () => {
    const user = await getUser(`legacy-single-dataset-detail-${getNanoid(6)}`);
    const embeddingModel = getModelTestDefaults().embedding;
    if (!embeddingModel) throw new Error('Embedding test model default is missing');
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Legacy Dataset Name',
        avatar: '/icon/legacy-dataset.svg',
        vectorModelId: embeddingModel.modelId,
        teamId: String(user.teamId),
        tmbId: String(user.tmbId)
      }
    });
    const datasetSelectInput = {
      key: NodeInputKeyEnum.datasetSelectList,
      label: 'Datasets',
      renderTypeList: [],
      value: {
        datasetId: String(dataset._id)
      }
    };
    const nodes = [
      toStoreNode({
        nodeId: 'dataset-search',
        name: 'Dataset search',
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
        inputs: [datasetSelectInput],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: user.teamId,
      ownerTmbId: user.tmbId,
      isRoot: false,
      resources: [{ type: 'dataset', id: String(dataset._id) }]
    });

    expect(
      nodes[0].inputs.find((input) => input.key === NodeInputKeyEnum.datasetSelectList)?.value
    ).toEqual([
      {
        datasetId: String(dataset._id),
        name: 'Legacy Dataset Name',
        avatar: '/icon/legacy-dataset.svg',
        type: DatasetTypeEnum.dataset,
        vectorModel: expect.objectContaining({
          modelId: embeddingModel.modelId,
          model: ''
        })
      }
    ]);
  });

  it('已删除知识库在 app detail 改写阶段使用通用知识库默认头像', async () => {
    const user = await getUser(`deleted-dataset-detail-${getNanoid(6)}`);
    const deletedDataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        type: DatasetTypeEnum.dataset,
        name: 'Deleted Dataset',
        avatar: '/icon/logo.svg',
        vectorModel: 'text-embedding-3-small',
        agentModel: 'gpt-4o-mini',
        deleteTime: new Date()
      }
    });
    const deletedDatasetId = String(deletedDataset._id);
    const datasetSelectInput = {
      key: NodeInputKeyEnum.datasetSelectList,
      label: 'Datasets',
      renderTypeList: [],
      value: [
        {
          datasetId: deletedDatasetId,
          name: 'Deleted Dataset Snapshot',
          avatar: '/icon/logo.svg',
          vectorModel: {
            model: 'text-embedding-3-small'
          }
        }
      ]
    };
    const nodes = [
      toStoreNode({
        nodeId: 'agent',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Selected tools',
            renderTypeList: [],
            value: []
          },
          datasetSelectInput
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: user.teamId,
      ownerTmbId: user.tmbId,
      isRoot: false
    });

    expect(
      nodes[0].inputs.find((input) => input.key === NodeInputKeyEnum.datasetSelectList)?.value
    ).toEqual([
      {
        datasetId: deletedDatasetId,
        name: 'Deleted Dataset Snapshot',
        avatar: DatasetTypeMap[DatasetTypeEnum.dataset].avatar,
        vectorModel: {
          model: 'text-embedding-3-small'
        },
        error: 'resource_missing'
      }
    ]);
  });

  it('缺失知识库在 app detail 改写阶段保留合法快照并标记删除态', async () => {
    const user = await getUser(`missing-dataset-detail-${getNanoid(6)}`);
    const datasetRepo = injectRepo(DatasetRepoToken);
    const missingDataset = await datasetRepo.create({
      data: {
        name: 'Missing Dataset',
        teamId: String(user.teamId),
        tmbId: String(user.tmbId)
      }
    });
    const missingDatasetId = String(missingDataset._id);
    await datasetRepo.deleteByIds({
      teamId: missingDataset.teamId,
      datasetIds: [missingDataset._id]
    });
    const datasetSelectInput = {
      key: NodeInputKeyEnum.datasetSelectList,
      label: 'Datasets',
      renderTypeList: [],
      value: [
        {
          datasetId: missingDatasetId,
          name: 'Missing Dataset Snapshot',
          avatar: '/icon/snapshot.svg',
          vectorModel: {
            model: 'text-embedding-3-small'
          }
        }
      ]
    };
    const nodes = [
      toStoreNode({
        nodeId: 'dataset-search',
        name: 'Dataset search',
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
        inputs: [datasetSelectInput],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: user.teamId,
      ownerTmbId: user.tmbId,
      isRoot: false
    });

    expect(
      nodes[0].inputs.find((input) => input.key === NodeInputKeyEnum.datasetSelectList)?.value
    ).toEqual([
      {
        datasetId: missingDatasetId,
        name: 'Missing Dataset Snapshot',
        avatar: DatasetTypeMap[DatasetTypeEnum.dataset].avatar,
        vectorModel: {
          model: 'text-embedding-3-small'
        },
        error: 'resource_missing'
      }
    ]);
  });

  it('已存在知识库在窄引用视图遇到未知/缺省/null 类型时仍返回实时名称与模型，不误标为 resource_missing', async () => {
    const user = await getUser(`legacy-type-dataset-detail-${getNanoid(6)}`);
    const datasetRepo = injectRepo(DatasetRepoToken);
    const nativeDataset = await datasetRepo.create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        type: DatasetTypeEnum.dataset,
        name: 'Native Live',
        avatar: '/icon/native.svg',
        vectorModel: 'v1'
      }
    });
    const externalDataset = await datasetRepo.create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        type: DatasetTypeEnum.externalDataset,
        name: 'External Live',
        avatar: '/icon/external.svg',
        externalDatasetConfig: {
          pluginId: 'dify',
          source: 'system',
          remoteDatasetId: 'remote-1'
        }
      }
    });
    const legacyUnknownId = new Types.ObjectId();
    const missingTypeId = new Types.ObjectId();
    const nullTypeId = new Types.ObjectId();
    await connectionMongo.connection.collection('datasets').insertMany([
      {
        _id: legacyUnknownId,
        teamId: new Types.ObjectId(String(user.teamId)),
        tmbId: new Types.ObjectId(String(user.tmbId)),
        type: 'legacy-unknown',
        name: 'Legacy Unknown Live',
        avatar: '/icon/legacy-live.svg',
        vectorModel: 'v1',
        deleteTime: null
      },
      {
        _id: missingTypeId,
        teamId: new Types.ObjectId(String(user.teamId)),
        tmbId: new Types.ObjectId(String(user.tmbId)),
        name: 'Missing Type Live',
        avatar: '/icon/missing-live.svg',
        vectorModel: 'v2',
        deleteTime: null
      },
      {
        _id: nullTypeId,
        teamId: new Types.ObjectId(String(user.teamId)),
        tmbId: new Types.ObjectId(String(user.tmbId)),
        type: null,
        name: 'Null Type Live',
        avatar: '/icon/null-live.svg',
        vectorModel: 'v3',
        deleteTime: null
      }
    ]);

    const nodes = [
      toStoreNode({
        nodeId: 'dataset-search',
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
        inputs: [
          {
            key: NodeInputKeyEnum.datasetSelectList,
            value: [
              {
                datasetId: String(nativeDataset._id),
                name: 'Stale Native',
                vectorModel: { model: 'old' }
              },
              {
                datasetId: String(externalDataset._id),
                name: 'Stale External',
                vectorModel: { model: '' }
              },
              {
                datasetId: String(legacyUnknownId),
                name: 'Stale Legacy Unknown',
                vectorModel: { model: 'old' }
              },
              {
                datasetId: String(missingTypeId),
                name: 'Stale Missing Type',
                vectorModel: { model: 'old' }
              },
              {
                datasetId: String(nullTypeId),
                name: 'Stale Null Type',
                vectorModel: { model: 'old' }
              }
            ]
          }
        ],
        outputs: []
      })
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: user.teamId,
      ownerTmbId: user.tmbId,
      isRoot: false
    });

    expect(
      nodes[0].inputs.find((input) => input.key === NodeInputKeyEnum.datasetSelectList)?.value
    ).toEqual([
      {
        datasetId: String(nativeDataset._id),
        name: 'Native Live',
        avatar: '/icon/native.svg',
        type: DatasetTypeEnum.dataset,
        vectorModel: { modelId: undefined, model: 'v1' }
      },
      {
        datasetId: String(externalDataset._id),
        name: 'External Live',
        avatar: '/icon/external.svg',
        type: DatasetTypeEnum.externalDataset,
        vectorModel: { modelId: undefined, model: '' }
      },
      {
        datasetId: String(legacyUnknownId),
        name: 'Legacy Unknown Live',
        avatar: '/icon/legacy-live.svg',
        type: undefined,
        vectorModel: { modelId: undefined, model: 'v1' }
      },
      {
        datasetId: String(missingTypeId),
        name: 'Missing Type Live',
        avatar: '/icon/missing-live.svg',
        type: undefined,
        vectorModel: { modelId: undefined, model: 'v2' }
      },
      {
        datasetId: String(nullTypeId),
        name: 'Null Type Live',
        avatar: '/icon/null-live.svg',
        type: undefined,
        vectorModel: { modelId: undefined, model: 'v3' }
      }
    ]);
  });

  it('refreshes the resolved MCP tool config without overwriting the saved child ID', async () => {
    const appId = '507f1f77bcf86cd799439031';
    const savedTool = serializeAgentTool({
      tool: {
        id: `mcp-${appId}/catalog/search`,
        pluginId: `mcp-${appId}/catalog/search`,
        name: 'catalog/search',
        avatar: 'mcp.svg',
        intro: '',
        flowNodeType: FlowNodeTypeEnum.tool,
        templateType: 'tools',
        inputs: [],
        outputs: [],
        toolConfig: {
          mcpTool: {
            toolId: `mcp-${appId}/catalog/search`
          }
        }
      } as any
    });

    getClientToolPreviewNodeMock.mockResolvedValueOnce({
      id: `mcp-${appId}/catalog/search`,
      pluginId: `mcp-${appId}/catalog/search`,
      name: 'search',
      avatar: 'mcp.svg',
      intro: 'Search',
      flowNodeType: FlowNodeTypeEnum.tool,
      templateType: 'tools',
      inputs: [],
      outputs: [],
      version: '',
      isLatestVersion: true,
      toolConfig: {
        mcpTool: {
          toolId: `mcp-${appId}/search`
        }
      }
    });

    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'agent-node',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            valueType: WorkflowIOValueTypeEnum.arrayObject,
            label: 'Tools',
            renderTypeList: [FlowNodeInputTypeEnum.selectTool],
            value: [savedTool]
          }
        ],
        outputs: []
      }
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: true
    });

    const reloadedTool = nodes[0].inputs[0].value[0];
    expect(reloadedTool.id).toBe(`mcp-${appId}/catalog/search`);
    expect(reloadedTool.toolConfig).toEqual({
      mcpTool: {
        toolId: `mcp-${appId}/search`
      }
    });
  });
});
