import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';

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

type AgentSelectedToolValue = Array<{
  metadataLocale?: string;
  toolConfig?: {
    systemToolSet?: {
      toolId: string;
      toolList: Array<{
        toolId: string;
        name: string;
        description: string;
      }>;
    };
  };
}>;

describe('rewriteAppWorkflowToDetail - systemToolSet child name locale', () => {
  beforeEach(() => {
    getClientToolPreviewNodeMock.mockReset();
    authAppByTmbIdMock.mockReset();
  });

  it('uses request lang for legacy systemToolSet hydration and self-heals corrupted English child names', async () => {
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: 'systemTool-metaso',
      pluginId: 'systemTool-metaso',
      flowNodeType: FlowNodeTypeEnum.toolSet,
      name: '秘塔搜索工具集',
      avatar: 'metaso.svg',
      intro: '秘塔AI搜索工具集',
      metadataLocale: 'zh-CN',
      inputs: [],
      outputs: [],
      version: '0.0.1',
      isLatestVersion: true,
      toolConfig: {
        systemToolSet: {
          toolId: 'systemTool-metaso',
          toolList: [{ toolId: 'metasoSearch', name: '秘塔搜索', description: '中文默认描述' }]
        }
      }
    });
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'tool-set',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        pluginId: 'systemTool-metaso',
        name: '秘塔搜索工具集',
        intro: '秘塔AI搜索工具集',
        inputs: [],
        outputs: [],
        toolConfig: {
          systemToolSet: {
            toolId: 'systemTool-metaso',
            toolList: [{ toolId: 'metasoSearch', name: 'Metaso Search', description: '自定义描述' }]
          }
        }
      }
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false,
      lang: 'zh-CN'
    });

    expect(getClientToolPreviewNodeMock).toHaveBeenCalledWith(
      expect.objectContaining({ appId: 'systemTool-metaso', lang: 'zh-CN' })
    );
    expect(nodes[0]).not.toHaveProperty('metadataLocale');
    expect(nodes[0].toolConfig?.systemToolSet?.toolList).toEqual([
      { toolId: 'metasoSearch', name: '秘塔搜索', description: '自定义描述' }
    ]);
  });

  it.each(['en', undefined] as const)(
    'preserves legacy systemToolSet Chinese child names when request lang is %s',
    async (lang) => {
      getClientToolPreviewNodeMock.mockResolvedValue({
        id: 'systemTool-metaso',
        pluginId: 'systemTool-metaso',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        name: 'Metaso Tool Set',
        avatar: 'metaso.svg',
        intro: 'Metaso intro',
        metadataLocale: 'en',
        inputs: [],
        outputs: [],
        version: '0.0.1',
        isLatestVersion: true,
        toolConfig: {
          systemToolSet: {
            toolId: 'systemTool-metaso',
            toolList: [
              { toolId: 'metasoSearch', name: 'Metaso Search', description: 'English default' }
            ]
          }
        }
      });
      const nodes: StoreNodeItemType[] = [
        {
          nodeId: 'tool-set',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          pluginId: 'systemTool-metaso',
          name: '秘塔搜索工具集',
          inputs: [],
          outputs: [],
          toolConfig: {
            systemToolSet: {
              toolId: 'systemTool-metaso',
              toolList: [
                { toolId: 'metasoSearch', name: '秘塔搜索', description: '自定义中文描述' }
              ]
            }
          }
        }
      ];

      await rewriteAppWorkflowToDetail({
        nodes,
        teamId: 'team-1',
        ownerTmbId: 'tmb-1',
        isRoot: false,
        lang
      });

      expect(getClientToolPreviewNodeMock).toHaveBeenCalledWith(
        expect.objectContaining({ appId: 'systemTool-metaso', lang: 'en' })
      );
      expect(nodes[0].toolConfig?.systemToolSet?.toolList).toEqual([
        { toolId: 'metasoSearch', name: '秘塔搜索', description: '自定义中文描述' }
      ]);
    }
  );

  it('keeps pinned metadataLocale en for systemToolSet even when viewer lang is zh-CN', async () => {
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: 'systemTool-metaso',
      pluginId: 'systemTool-metaso',
      flowNodeType: FlowNodeTypeEnum.toolSet,
      name: 'Metaso Tool Set',
      avatar: 'metaso.svg',
      intro: 'Metaso intro',
      metadataLocale: 'en',
      inputs: [],
      outputs: [],
      version: '0.0.1',
      isLatestVersion: true,
      toolConfig: {
        systemToolSet: {
          toolId: 'systemTool-metaso',
          toolList: [
            { toolId: 'metasoSearch', name: 'Metaso Search', description: 'English default' }
          ]
        }
      }
    });
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'tool-set',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        pluginId: 'systemTool-metaso',
        metadataLocale: 'en',
        name: 'Metaso Tool Set',
        inputs: [],
        outputs: [],
        toolConfig: {
          systemToolSet: {
            toolId: 'systemTool-metaso',
            toolList: [
              { toolId: 'metasoSearch', name: 'Metaso Search', description: 'Custom description' }
            ]
          }
        }
      }
    ];

    await rewriteAppWorkflowToDetail({
      nodes,
      teamId: 'team-1',
      ownerTmbId: 'tmb-1',
      isRoot: false,
      lang: 'zh-CN'
    });

    expect(getClientToolPreviewNodeMock).toHaveBeenCalledWith(
      expect.objectContaining({ appId: 'systemTool-metaso', lang: 'en' })
    );
    expect(nodes[0].toolConfig?.systemToolSet?.toolList).toEqual([
      { toolId: 'metasoSearch', name: 'Metaso Search', description: 'Custom description' }
    ]);
  });

  it('merges legacy Agent systemToolSet toolList using request lang and self-heals English names', async () => {
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: 'systemTool-metaso',
      pluginId: 'systemTool-metaso',
      flowNodeType: FlowNodeTypeEnum.toolSet,
      name: '秘塔搜索工具集',
      avatar: 'metaso.svg',
      intro: '秘塔AI搜索工具集',
      metadataLocale: 'zh-CN',
      inputs: [],
      outputs: [],
      version: '0.0.1',
      isLatestVersion: true,
      toolConfig: {
        systemToolSet: {
          toolId: 'systemTool-metaso',
          toolList: [{ toolId: 'metasoSearch', name: '秘塔搜索', description: '中文默认描述' }]
        }
      }
    });
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'agent-1',
        flowNodeType: FlowNodeTypeEnum.agent,
        name: 'Agent',
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: '',
            renderTypeList: [FlowNodeInputTypeEnum.selectTool],
            value: [
              {
                id: 'systemTool-metaso',
                name: '秘塔搜索工具集',
                config: {},
                toolConfig: {
                  systemToolSet: {
                    toolId: 'systemTool-metaso',
                    toolList: [
                      {
                        toolId: 'metasoSearch',
                        name: 'Metaso Search',
                        description: '自定义 Agent 描述'
                      }
                    ]
                  }
                }
              }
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
      isRoot: false,
      lang: 'zh-CN'
    });

    expect(getClientToolPreviewNodeMock).toHaveBeenCalledWith(
      expect.objectContaining({ appId: 'systemTool-metaso', lang: 'zh-CN' })
    );
    const agentTool = (nodes[0].inputs[0].value as AgentSelectedToolValue)[0];
    expect(agentTool).not.toHaveProperty('metadataLocale');
    expect(agentTool.toolConfig?.systemToolSet?.toolList).toEqual([
      { toolId: 'metasoSearch', name: '秘塔搜索', description: '自定义 Agent 描述' }
    ]);
  });

  it('preserves legacy Agent Chinese child name and custom description for full child IDs under en request', async () => {
    getClientToolPreviewNodeMock.mockResolvedValue({
      id: 'systemTool-metaso',
      pluginId: 'systemTool-metaso',
      flowNodeType: FlowNodeTypeEnum.toolSet,
      name: 'Metaso Tool Set',
      avatar: 'metaso.svg',
      intro: 'Metaso intro',
      metadataLocale: 'en',
      inputs: [],
      outputs: [],
      version: '0.0.1',
      isLatestVersion: true,
      toolConfig: {
        systemToolSet: {
          toolId: 'systemTool-metaso',
          toolList: [{ toolId: 'metasoSearch', name: 'Metaso Search', description: 'Search web' }]
        }
      }
    });
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'agent-1',
        flowNodeType: FlowNodeTypeEnum.agent,
        name: 'Agent',
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: '',
            renderTypeList: [FlowNodeInputTypeEnum.selectTool],
            value: [
              {
                id: 'systemTool-metaso',
                name: '秘塔搜索工具集',
                config: {},
                toolConfig: {
                  systemToolSet: {
                    toolId: 'systemTool-metaso',
                    toolList: [
                      {
                        toolId: 'systemTool-metaso/metasoSearch',
                        name: '秘塔搜索',
                        description: '自定义 Agent 描述'
                      }
                    ]
                  }
                }
              }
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
      isRoot: false,
      lang: 'en'
    });

    expect(getClientToolPreviewNodeMock).toHaveBeenCalledWith(
      expect.objectContaining({ appId: 'systemTool-metaso', lang: 'en' })
    );
    const agentTool = (nodes[0].inputs[0].value as AgentSelectedToolValue)[0];
    expect(agentTool).not.toHaveProperty('metadataLocale');
    expect(agentTool.toolConfig?.systemToolSet?.toolList).toEqual([
      { toolId: 'metasoSearch', name: '秘塔搜索', description: '自定义 Agent 描述' }
    ]);
  });
});
