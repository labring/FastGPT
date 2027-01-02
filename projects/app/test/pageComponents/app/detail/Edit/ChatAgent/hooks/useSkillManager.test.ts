import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import type { AgentSkillSourceRead, AgentSkillTypeRead } from '@fastgpt/global/core/ai/skill/type';
import { AGENT_SANDBOX_TOOLSET_ID } from '@fastgpt/global/core/ai/sandbox/tools';
import { SubAppIds } from '@fastgpt/global/core/workflow/node/agent/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { SelectedToolItemType } from '@fastgpt/global/core/app/formEdit/type';
import type { NodeTemplateListItemType } from '@fastgpt/global/core/workflow/type/node';

const mocks = vi.hoisted(() => ({
  feConfigs: { show_agent_sandbox: false } as Record<string, any>,
  teamPlanStatus: undefined as Record<string, any> | undefined,
  systemToolsData: [] as any[],
  getAppToolTemplates: vi.fn<() => Promise<NodeTemplateListItemType[]>>(async () => []),
  getNewToolPreviewNode: vi.fn(),
  getTeamAppTemplatesV2: vi.fn(async () => ({ list: [] as unknown[], total: 0 })),
  getSkillListV2: vi.fn(async () => ({
    list: [] as Array<{
      _id: string;
      source: AgentSkillSourceRead;
      type: AgentSkillTypeRead;
      name: string;
      description: string;
    }>,
    total: 0
  })),
  toast: vi.fn()
}));

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  useRef: (initial: unknown) => ({ current: initial }),
  useState: (initial: unknown) => [initial, vi.fn()]
}));
vi.mock('@fastgpt/web/hooks/useMemoEnhance', () => ({
  useMemoEnhance: (fn: () => unknown) => fn()
}));
vi.mock('ahooks', () => ({
  useLatest: (value: unknown) => ({ current: value })
}));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (fn: () => Promise<any>) => {
    mocks.systemToolsData = [];
    void fn().then((res) => {
      mocks.systemToolsData = res;
    });
    return { data: mocks.systemToolsData };
  }
}));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: mocks.feConfigs })
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ teamPlanStatus: mocks.teamPlanStatus })
}));
vi.mock('@/web/core/app/api/tool', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/web/core/app/api/tool')>();
  return {
    ...actual,
    getAppToolTemplates: mocks.getAppToolTemplates,
    getNewToolPreviewNode: mocks.getNewToolPreviewNode,
    getTeamAppTemplatesV2: mocks.getTeamAppTemplatesV2
  };
});
vi.mock('@/web/core/skill/api', () => ({
  getSkillListV2: mocks.getSkillListV2
}));

import { getCanonicalKeyForTool } from '@fastgpt/global/core/workflow/node/agent/promptRef/registry';
import { useSkillManager } from '@/pageComponents/app/detail/Edit/ChatAgent/hooks/useSkillManager';

describe('useSkillManager sandbox & skill visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.feConfigs = { show_agent_sandbox: false };
    mocks.teamPlanStatus = undefined;
    mocks.systemToolsData = [];
  });

  it.each([
    {
      name: 'system disabled',
      systemEnabled: false,
      planEnabled: undefined,
      showSkills: false,
      status: 'invalid'
    },
    {
      name: 'plan disabled',
      systemEnabled: true,
      planEnabled: false,
      showSkills: false,
      status: 'invalid'
    },
    {
      name: 'system and plan enabled',
      systemEnabled: true,
      planEnabled: true,
      showSkills: true,
      status: 'noConfig'
    }
  ])(
    'reflects sandbox availability with $name',
    async ({ systemEnabled, planEnabled, showSkills, status }) => {
      mocks.feConfigs = { show_agent_sandbox: systemEnabled };
      mocks.teamPlanStatus =
        planEnabled === undefined ? undefined : { standard: { enableSandbox: planEnabled } };

      const manager = useSkillManager({
        selectedTools: [],
        selectedAgentSkills: [
          {
            skillId: 'skill-1',
            source: AgentSkillSourceEnum.personal,
            name: '演示技能',
            description: ''
          }
        ],
        onUpdateOrAddTool: vi.fn(),
        onAddAgentSkill: vi.fn(() => true),
        onEnableSandbox: vi.fn(),
        canUploadFile: true,
        hasSelectedDataset: true,
        useAgentSandbox: true
      });

      expect(manager.skillOption.list.map((item) => item.id)).toEqual([
        'systemTool',
        'myTools',
        'agent',
        ...(showSkills ? ['agentSkill'] : [])
      ]);
      if (!showSkills) {
        expect(await manager.skillOption.onSelect?.('agentSkill')).toBeUndefined();
        expect(mocks.getSkillListV2).not.toHaveBeenCalled();
      }

      await vi.waitFor(() =>
        expect(mocks.systemToolsData.map((item) => item.id)).toEqual(
          expect.arrayContaining([SubAppIds.readFiles, SubAppIds.datasetSearch])
        )
      );
      expect(mocks.systemToolsData.some((item) => item.id === AGENT_SANDBOX_TOOLSET_ID)).toBe(
        showSkills
      );

      for (const key of ['builtin:agent_sandbox', 'skill:team:skill-1']) {
        expect(manager.promptRefRegistry.resolve(key)).toMatchObject({
          status: 'resolved',
          entry: { meta: { configStatus: status } }
        });
      }
    }
  );

  it('uses the saved toolset source and qualifies slash-named system children in the editor', () => {
    const id = 'systemTool-search';
    const systemToolSet = {
      toolId: id,
      toolList: [
        { toolId: 'catalog/search', name: 'Search catalog', description: '' },
        { toolId: `${id}/catalog/list`, name: 'List catalog', description: '' }
      ]
    };
    const tool: SelectedToolItemType = {
      id,
      pluginId: id,
      name: 'Search',
      flowNodeType: FlowNodeTypeEnum.toolSet,
      inputs: [],
      outputs: [],
      toolConfig: { systemToolSet }
    };
    const teamTool = {
      ...tool,
      toolConfig: {
        systemToolSet: {
          ...systemToolSet,
          source: 'teamId:team-1'
        }
      }
    };
    const { promptRefRegistry } = useSkillManager({
      selectedTools: [tool, teamTool],
      onUpdateOrAddTool: vi.fn(),
      canUploadFile: true,
      hasSelectedDataset: true,
      useAgentSandbox: false
    });

    expect(getCanonicalKeyForTool(teamTool)).toBe('plugin:team:team-1:search');
    expect(promptRefRegistry.resolve('plugin:system:search/catalog/search')).toMatchObject({
      status: 'resolved',
      entry: { meta: { configTarget: tool } }
    });
    expect(promptRefRegistry.resolve('plugin:team:team-1:search/catalog/list')).toMatchObject({
      status: 'resolved',
      entry: { meta: { configTarget: teamTool } }
    });
    expect(promptRefRegistry.resolve('app:team:catalog/search').status).toBe('unresolved');
  });

  it('uses resolved toolConfig.toolId so deleted slash-named V2 child refs stay unresolved in editor just like runtime', () => {
    const appId = '507f1f77bcf86cd799439031';
    const manager = useSkillManager({
      selectedTools: [
        {
          id: `mcp-${appId}/catalog/search`,
          pluginId: `mcp-${appId}/catalog/search`,
          name: 'search',
          avatar: '',
          intro: '',
          flowNodeType: 'tool' as any,
          templateType: 'tools' as any,
          inputs: [],
          outputs: [],
          toolConfig: {
            mcpTool: {
              toolId: `mcp-${appId}/search`
            }
          }
        } as any
      ],
      onUpdateOrAddTool: vi.fn(),
      onAddAgentSkill: vi.fn(() => true),
      onEnableSandbox: vi.fn(),
      canUploadFile: true,
      hasSelectedDataset: true,
      useAgentSandbox: true
    });

    expect(manager.promptRefRegistry.resolve(`app:team:${appId}/catalog/search`).status).toBe(
      'unresolved'
    );
    const legacyEntry = manager.promptRefRegistry.resolve(`mcp-${appId}/catalog/search`);
    expect(legacyEntry.status).toBe('resolved');
    if (legacyEntry.status === 'resolved') {
      expect(legacyEntry.entry.displayName).toBe('search');
      expect(legacyEntry.entry.meta.configTarget?.id).toBe(`mcp-${appId}/catalog/search`);
    }
    const actualEntry = manager.promptRefRegistry.resolve(`app:team:${appId}/search`);
    expect(actualEntry.status).toBe('resolved');
    if (actualEntry.status === 'resolved') {
      expect(actualEntry.entry.displayName).toBe('search');
      expect(actualEntry.entry.meta.configTarget?.id).toBe(`mcp-${appId}/catalog/search`);
    }
  });

  it('validates MCP/HTTP child menu items via live preview even when selectedTools still holds pre-deletion data, and reuses existing tool when confirmed', async () => {
    const appId = '507f1f77bcf86cd799439031';
    const httpAppId = '507f1f77bcf86cd799439032';
    const onUpdateOrAddTool = vi.fn();
    mocks.getNewToolPreviewNode
      .mockResolvedValueOnce({
        id: `mcp-${appId}/catalog/search`,
        pluginId: `mcp-${appId}/catalog/search`,
        name: 'search',
        avatar: '',
        intro: '',
        flowNodeType: 'tool',
        templateType: 'tools',
        inputs: [],
        outputs: [],
        toolConfig: {
          mcpTool: {
            toolId: `mcp-${appId}/search`
          }
        }
      })
      .mockResolvedValueOnce({
        id: `http-${httpAppId}//api/v1/users`,
        pluginId: `http-${httpAppId}//api/v1/users`,
        name: 'users',
        avatar: '',
        intro: '',
        flowNodeType: 'tool',
        templateType: 'tools',
        inputs: [],
        outputs: [],
        toolConfig: {
          httpTool: {
            toolId: `http-${httpAppId}/users`
          }
        }
      })
      .mockResolvedValueOnce({
        id: `mcp-${appId}/search`,
        pluginId: `mcp-${appId}/search`,
        name: 'search',
        avatar: '',
        intro: '',
        flowNodeType: 'tool',
        templateType: 'tools',
        inputs: [],
        outputs: [],
        toolConfig: {
          mcpTool: {
            toolId: `mcp-${appId}/search`
          }
        }
      });

    const manager = useSkillManager({
      selectedTools: [
        // 模拟未刷新编辑页中仍保留删除前的 toolConfig.toolId
        {
          id: `mcp-${appId}/catalog/search`,
          pluginId: `mcp-${appId}/catalog/search`,
          name: 'catalog/search',
          avatar: '',
          intro: '',
          flowNodeType: 'tool' as any,
          templateType: 'tools' as any,
          inputs: [],
          outputs: [],
          toolConfig: {
            mcpTool: {
              toolId: `mcp-${appId}/catalog/search`
            }
          }
        } as any,
        {
          id: `http-${httpAppId}//api/v1/users`,
          pluginId: `http-${httpAppId}//api/v1/users`,
          name: '/api/v1/users',
          avatar: '',
          intro: '',
          flowNodeType: 'tool' as any,
          templateType: 'tools' as any,
          inputs: [],
          outputs: [],
          toolConfig: {
            httpTool: {
              toolId: `http-${httpAppId}//api/v1/users`
            }
          }
        } as any,
        {
          id: `mcp-${appId}/search`,
          pluginId: `mcp-${appId}/search`,
          name: 'search',
          avatar: '',
          intro: '',
          flowNodeType: 'tool' as any,
          templateType: 'tools' as any,
          inputs: [],
          outputs: [],
          toolConfig: {
            mcpTool: {
              toolId: `mcp-${appId}/search`
            }
          }
        } as any
      ],
      onUpdateOrAddTool,
      onAddAgentSkill: vi.fn(() => true),
      onEnableSandbox: vi.fn(),
      canUploadFile: true,
      hasSelectedDataset: true,
      useAgentSandbox: true
    });

    const myToolsMenu = await manager.skillOption.onSelect?.('myTools');
    expect(myToolsMenu?.onClick).toBeDefined();

    // 选中已删除的旧菜单项（即使本地 selectedTools 仍持有删除前数据）：实时预览发现回退后拒绝插入
    const staleMcpRes = await myToolsMenu!.onClick!(`mcp-${appId}/catalog/search`);
    expect(staleMcpRes).toBeUndefined();
    const staleHttpRes = await myToolsMenu!.onClick!(`http-${httpAppId}//api/v1/users`);
    expect(staleHttpRes).toBeUndefined();
    expect(onUpdateOrAddTool).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledTimes(2);
    expect(mocks.toast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'common:core.workflow.check.tool_missing',
        status: 'warning'
      })
    );

    // 选中真实存在的 mcp-appId/search：实时校验通过后复用已有工具并写出与注册表一致的 V2 规范键
    const validRes = await myToolsMenu!.onClick!(`mcp-${appId}/search`);
    expect(mocks.getNewToolPreviewNode).toHaveBeenCalledTimes(3);
    expect(onUpdateOrAddTool).not.toHaveBeenCalled();
    expect(validRes?.id).toBe(`app:team:${appId}/search`);
    expect(manager.promptRefRegistry.resolve(validRes!.id).status).toBe('resolved');
  });

  it('disables clicking and adding unknown-source or unknown-type skills in prompt skill picker', async () => {
    mocks.feConfigs = { show_agent_sandbox: true };
    mocks.teamPlanStatus = { standard: { enableSandbox: true } };
    mocks.getSkillListV2.mockResolvedValueOnce({
      list: [
        {
          _id: 'normal-skill',
          source: AgentSkillSourceEnum.personal,
          type: AgentSkillTypeEnum.skill,
          name: 'Normal Skill',
          description: 'ok'
        },
        {
          _id: 'normal-folder',
          source: AgentSkillSourceEnum.personal,
          type: AgentSkillTypeEnum.folder,
          name: 'Normal Folder',
          description: ''
        },
        {
          _id: 'unknown-source-skill',
          source: UNKNOWN_ENUM_VALUE,
          type: AgentSkillTypeEnum.skill,
          name: 'Unknown Source Skill',
          description: ''
        },
        {
          _id: 'unknown-type-skill',
          source: AgentSkillSourceEnum.personal,
          type: UNKNOWN_ENUM_VALUE,
          name: 'Unknown Type Skill',
          description: ''
        }
      ],
      total: 4
    });

    const onAddAgentSkill = vi.fn(() => true);
    const manager = useSkillManager({
      selectedTools: [],
      selectedAgentSkills: [],
      onUpdateOrAddTool: vi.fn(),
      onAddAgentSkill,
      onEnableSandbox: vi.fn(),
      canUploadFile: true,
      hasSelectedDataset: true,
      useAgentSandbox: true
    });

    const agentSkillMenu = await manager.skillOption.onSelect?.('agentSkill');
    expect(agentSkillMenu?.list).toEqual([
      expect.objectContaining({ id: 'normal-skill', isFolder: false, canClick: true }),
      expect.objectContaining({ id: 'normal-folder', isFolder: true, canClick: false }),
      expect.objectContaining({ id: 'unknown-source-skill', isFolder: false, canClick: false }),
      expect.objectContaining({ id: 'unknown-type-skill', isFolder: false, canClick: false })
    ]);

    expect(await agentSkillMenu?.onClick?.('unknown-source-skill')).toBeUndefined();
    expect(await agentSkillMenu?.onClick?.('unknown-type-skill')).toBeUndefined();
    expect(onAddAgentSkill).not.toHaveBeenCalled();

    const added = await agentSkillMenu?.onClick?.('normal-skill');
    expect(added?.id).toBe('skill:team:normal-skill');
    expect(onAddAgentSkill).toHaveBeenCalledTimes(1);
  });

  it.each(['myTools', 'agentSkill'])(
    'drops a cancelled %s folder response before caching it',
    async (id) => {
      mocks.feConfigs = { show_agent_sandbox: true };
      mocks.teamPlanStatus = { standard: { enableSandbox: true } };
      const manager = useSkillManager({
        selectedTools: [],
        selectedAgentSkills: [],
        onUpdateOrAddTool: vi.fn(),
        onAddAgentSkill: vi.fn(() => true),
        onEnableSandbox: vi.fn(),
        canUploadFile: true,
        hasSelectedDataset: true,
        useAgentSandbox: true
      });
      const menu = await manager.skillOption.onSelect?.(id);
      const token = new AbortController();
      const pending = menu?.onFolderLoad?.('old', undefined, { offset: 0, pageSize: 20 }, token);
      token.abort();
      await expect(pending).rejects.toBe(token.signal.reason);
    }
  );

  it('disables clicking and adding team apps/tools with unknown appType while preserving pagination total', async () => {
    mocks.getTeamAppTemplatesV2.mockResolvedValueOnce({
      total: 2,
      list: [
        {
          id: 'known-tool-1',
          name: 'Known Tool',
          intro: 'known',
          avatar: '',
          flowNodeType: FlowNodeTypeEnum.pluginModule,
          isFolder: false,
          appType: AppTypeEnum.workflowTool
        },
        {
          id: 'unknown-app-1',
          name: 'Future App',
          intro: 'future',
          avatar: '',
          flowNodeType: FlowNodeTypeEnum.pluginModule,
          isFolder: false,
          appType: UNKNOWN_ENUM_VALUE
        }
      ]
    });

    const onUpdateOrAddTool = vi.fn();
    const manager = useSkillManager({
      selectedTools: [],
      selectedAgentSkills: [],
      onUpdateOrAddTool,
      onAddAgentSkill: vi.fn(() => true),
      onEnableSandbox: vi.fn(),
      canUploadFile: true,
      hasSelectedDataset: true,
      useAgentSandbox: true
    });

    const myToolsMenu = await manager.skillOption.onSelect?.('myTools');
    expect(myToolsMenu?.total).toBe(2);
    expect(myToolsMenu?.list).toEqual([
      expect.objectContaining({ id: 'known-tool-1', isFolder: false, canClick: true }),
      expect.objectContaining({ id: 'unknown-app-1', isFolder: false, canClick: false })
    ]);

    expect(await myToolsMenu?.onClick?.('unknown-app-1')).toBeUndefined();
    expect(mocks.getNewToolPreviewNode).not.toHaveBeenCalled();
    expect(onUpdateOrAddTool).not.toHaveBeenCalled();
  });

  it('disables incompatible tools and toolsets in the @ picker and blocks adding them via onClick', async () => {
    mocks.getAppToolTemplates.mockResolvedValue([
      {
        id: 'systemTool-compatible',
        name: 'Compatible Tool',
        intro: 'ok',
        avatar: '',
        flowNodeType: FlowNodeTypeEnum.tool,
        isFolder: false,
        compatible: true
      },
      {
        id: 'systemTool-incompatible',
        name: 'Incompatible Tool',
        intro: 'needs newer server',
        avatar: '',
        flowNodeType: FlowNodeTypeEnum.tool,
        isFolder: false,
        compatible: false
      },
      {
        id: 'systemTool-incompatible-set',
        name: 'Incompatible Toolset',
        intro: 'needs newer server',
        avatar: '',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        isFolder: true,
        compatible: false
      }
    ]);
    mocks.getNewToolPreviewNode.mockResolvedValueOnce({
      id: 'systemTool-incompatible',
      pluginId: 'systemTool-incompatible',
      name: 'Incompatible Tool',
      intro: 'needs newer server',
      avatar: '',
      flowNodeType: FlowNodeTypeEnum.tool,
      inputs: [],
      outputs: [],
      compatible: false
    });

    const onUpdateOrAddTool = vi.fn();
    const manager = useSkillManager({
      selectedTools: [],
      selectedAgentSkills: [],
      onUpdateOrAddTool,
      onAddAgentSkill: vi.fn(() => true),
      onEnableSandbox: vi.fn(),
      canUploadFile: true,
      hasSelectedDataset: true,
      useAgentSandbox: true
    });

    const systemToolMenu = await manager.skillOption.onSelect?.('systemTool');
    const folderPage = await systemToolMenu?.onFolderLoad?.('root-folder', undefined, {
      offset: 0,
      pageSize: 20
    });
    expect(folderPage?.list).toEqual([
      expect.objectContaining({
        id: 'systemTool-compatible',
        isFolder: false,
        canClick: true
      }),
      expect.objectContaining({
        id: 'systemTool-incompatible',
        isFolder: false,
        canClick: false
      }),
      expect.objectContaining({
        id: 'systemTool-incompatible-set',
        isFolder: false,
        canClick: false
      })
    ]);

    expect(await systemToolMenu?.onClick?.('systemTool-incompatible')).toBeUndefined();
    expect(mocks.toast).toHaveBeenCalledWith({
      title: 'app:toolkit_plugin_version_too_low',
      status: 'warning'
    });
    expect(onUpdateOrAddTool).not.toHaveBeenCalled();
  });
});
