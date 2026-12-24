import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

const mocks = vi.hoisted(() => ({
  getAppDetailById: vi.fn(),
  GET: vi.fn(),
  getAllApps: vi.fn(),
  getMyAppsV2: vi.fn(),
  post: vi.fn()
}));

vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));

vi.mock('@/web/common/api/request', () => ({
  GET: mocks.GET,
  POST: mocks.post
}));

vi.mock('@/web/core/app/api', () => ({
  getAppDetailById: mocks.getAppDetailById,
  getAllApps: mocks.getAllApps,
  getMyAppsV2: mocks.getMyAppsV2
}));

import {
  getTeamAppTemplates,
  getTeamAppTemplatesV2,
  getNewToolPreviewNode,
  getClientToolPreviewNode
} from '@/web/core/app/api/tool';

describe('getTeamAppTemplates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes root type filters and maps root team apps', async () => {
    mocks.getAllApps.mockResolvedValueOnce([
      {
        _id: 'tool-folder',
        type: AppTypeEnum.toolFolder,
        avatar: 'folder-avatar',
        name: 'My tools',
        intro: 'Tool folder'
      },
      {
        _id: 'workflow-tool',
        type: AppTypeEnum.workflowTool,
        avatar: 'tool-avatar',
        name: 'My tool',
        intro: 'Tool app'
      }
    ]);

    const templates = await getTeamAppTemplates({
      parentId: null,
      type: [AppTypeEnum.toolFolder, AppTypeEnum.workflowTool]
    });

    expect(mocks.getAllApps).toHaveBeenCalledWith({
      parentId: null,
      type: [AppTypeEnum.toolFolder, AppTypeEnum.workflowTool]
    });
    expect(templates).toMatchObject([
      {
        id: 'tool-folder',
        pluginId: 'tool-folder',
        isFolder: true,
        appType: AppTypeEnum.toolFolder
      },
      {
        id: 'workflow-tool',
        pluginId: 'workflow-tool',
        isFolder: false,
        appType: AppTypeEnum.workflowTool
      }
    ]);

    mocks.getAllApps.mockResolvedValueOnce([
      {
        _id: 'agent-folder',
        type: AppTypeEnum.folder,
        avatar: 'agent-folder-avatar',
        name: 'My agents',
        intro: 'Agent folder'
      },
      {
        _id: 'chat-agent',
        type: AppTypeEnum.chatAgent,
        avatar: 'chat-agent-avatar',
        name: 'My chat agent',
        intro: 'Chat agent app'
      },
      {
        _id: 'workflow-agent',
        type: AppTypeEnum.workflow,
        avatar: 'agent-avatar',
        name: 'My agent',
        intro: 'Agent app'
      }
    ]);

    const agentTemplates = await getTeamAppTemplates({
      parentId: null,
      type: [AppTypeEnum.folder, AppTypeEnum.chatAgent, AppTypeEnum.workflow]
    });

    expect(mocks.getAllApps).toHaveBeenNthCalledWith(2, {
      parentId: null,
      type: [AppTypeEnum.folder, AppTypeEnum.chatAgent, AppTypeEnum.workflow]
    });
    expect(agentTemplates).toMatchObject([
      {
        id: 'agent-folder',
        pluginId: 'agent-folder',
        isFolder: true,
        appType: AppTypeEnum.folder
      },
      {
        id: 'chat-agent',
        pluginId: 'chat-agent',
        isFolder: false,
        flowNodeType: FlowNodeTypeEnum.appModule,
        appType: AppTypeEnum.chatAgent
      },
      {
        id: 'workflow-agent',
        pluginId: 'workflow-agent',
        isFolder: false,
        flowNodeType: FlowNodeTypeEnum.appModule,
        appType: AppTypeEnum.workflow
      }
    ]);
  });

  it('marks MCP and HTTP toolset children as selectable tools', async () => {
    mocks.GET.mockResolvedValueOnce({
      type: AppTypeEnum.mcpToolSet,
      tools: [{ id: 'mcp-mcp-set/search', name: 'search', description: 'Search' }]
    });

    const mcpTemplates = await getTeamAppTemplates({
      parentId: 'mcp-set',
      parentType: AppTypeEnum.mcpToolSet
    });
    expect(mcpTemplates[0]).toMatchObject({
      id: 'mcp-mcp-set/search',
      flowNodeType: FlowNodeTypeEnum.tool,
      isTool: true
    });

    mocks.GET.mockResolvedValueOnce({
      type: AppTypeEnum.httpToolSet,
      tools: [
        { id: 'http-http-set/create', name: 'create', description: 'Create', avatar: 'avatar' }
      ]
    });

    const httpTemplates = await getTeamAppTemplates({
      parentId: 'http-set',
      parentType: AppTypeEnum.httpToolSet
    });
    expect(httpTemplates[0]).toMatchObject({
      id: 'http-http-set/create',
      flowNodeType: FlowNodeTypeEnum.tool,
      isTool: true
    });
    expect(mocks.GET).toHaveBeenNthCalledWith(1, {
      url: '/core/app/tool/getToolSetChildren',
      params: {
        appId: 'mcp-set',
        searchKey: undefined
      }
    });
    expect(mocks.GET).toHaveBeenNthCalledWith(2, {
      url: '/core/app/tool/getToolSetChildren',
      params: {
        appId: 'http-set',
        searchKey: undefined
      }
    });
    expect(mocks.getAppDetailById).not.toHaveBeenCalled();
    expect(mocks.getAllApps).not.toHaveBeenCalled();
  });

  it('lists normal folders directly and preserves filters without sending parentType', async () => {
    mocks.getAllApps.mockResolvedValueOnce([]);
    const query = {
      parentId: 'folder',
      parentType: AppTypeEnum.toolFolder,
      searchKey: 'search',
      type: [AppTypeEnum.workflowTool]
    };
    expect(await getTeamAppTemplates(query)).toEqual([]);
    expect(mocks.getAllApps).toHaveBeenCalledExactlyOnceWith({
      parentId: 'folder',
      searchKey: 'search',
      type: [AppTypeEnum.workflowTool]
    });
    expect(mocks.GET).not.toHaveBeenCalled();
    expect(mocks.getAppDetailById).not.toHaveBeenCalled();
  });

  it.each([undefined, AppTypeEnum.folder, AppTypeEnum.mcpToolSet])(
    'keeps Agent lists on list regardless of cached parent type: %j',
    async (parentType) => {
      mocks.getAllApps.mockResolvedValueOnce([]);
      const type = [AppTypeEnum.folder, AppTypeEnum.simple, AppTypeEnum.workflow];
      expect(await getTeamAppTemplates({ parentId: 'agent-folder', parentType, type })).toEqual([]);
      expect(mocks.getAllApps).toHaveBeenCalledExactlyOnceWith({ parentId: 'agent-folder', type });
      expect(mocks.GET).not.toHaveBeenCalled();
    }
  );

  it('preserves appType in root items so navigation can select its endpoint without detail', async () => {
    mocks.getAllApps.mockResolvedValueOnce([
      { _id: 'mcp-set', type: AppTypeEnum.mcpToolSet, name: 'MCP', avatar: '', intro: '' }
    ]);
    const [parent] = await getTeamAppTemplates();
    mocks.GET.mockResolvedValueOnce({ type: AppTypeEnum.mcpToolSet, tools: [] });
    await getTeamAppTemplates({ parentId: parent.id, parentType: parent.appType });
    expect(mocks.getAllApps).toHaveBeenCalledTimes(1);
    expect(mocks.GET).toHaveBeenCalledExactlyOnceWith({
      url: '/core/app/tool/getToolSetChildren',
      params: {
        appId: 'mcp-set',
        searchKey: undefined
      }
    });
    expect(mocks.getAppDetailById).not.toHaveBeenCalled();
  });

  it('loads root without fetching a parent resource', async () => {
    mocks.getAllApps.mockResolvedValueOnce([]);
    expect(await getTeamAppTemplates()).toEqual([]);
    expect(mocks.GET).not.toHaveBeenCalled();
  });

  it('does not fall back to folder listing for empty toolsets', async () => {
    mocks.GET.mockResolvedValueOnce({ type: AppTypeEnum.httpToolSet, tools: [] });
    expect(
      await getTeamAppTemplates({ parentId: 'empty', parentType: AppTypeEnum.httpToolSet })
    ).toEqual([]);
    expect(mocks.getAllApps).not.toHaveBeenCalled();
  });

  it('propagates denied access without requesting full details', async () => {
    mocks.GET.mockRejectedValueOnce(new Error('unAuthApp'));
    await expect(
      getTeamAppTemplates({ parentId: 'denied', parentType: AppTypeEnum.mcpToolSet })
    ).rejects.toThrow('unAuthApp');
    expect(mocks.getAllApps).not.toHaveBeenCalled();
    expect(mocks.getAppDetailById).not.toHaveBeenCalled();
  });

  it('loads root team templates through the paginated app list API', async () => {
    mocks.getMyAppsV2.mockResolvedValueOnce({
      list: [
        {
          _id: 'workflow-tool',
          type: AppTypeEnum.workflowTool,
          avatar: 'tool-avatar',
          name: 'My tool',
          intro: 'Tool app'
        }
      ],
      total: 51
    });
    const cancelToken = new AbortController();

    const result = await getTeamAppTemplatesV2(
      {
        parentId: '',
        searchKey: 'tool',
        type: [AppTypeEnum.toolFolder, AppTypeEnum.workflowTool],
        excludeAppId: 'current-app',
        offset: 50,
        pageSize: 50
      },
      cancelToken
    );

    expect(mocks.getMyAppsV2).toHaveBeenCalledWith(
      {
        parentId: '',
        searchKey: 'tool',
        type: [AppTypeEnum.toolFolder, AppTypeEnum.workflowTool],
        excludeAppId: 'current-app',
        offset: 50,
        pageSize: 50
      },
      cancelToken
    );
    expect(result).toMatchObject({
      total: 51,
      list: [
        {
          id: 'workflow-tool',
          pluginId: 'workflow-tool',
          flowNodeType: FlowNodeTypeEnum.pluginModule,
          isTool: true
        }
      ]
    });
  });

  it.each([AppTypeEnum.folder, AppTypeEnum.mcpToolSet])(
    'stops a stale %s lookup before the second request',
    async (type) => {
      const dom = new JSDOM('<div id="root"></div>');
      vi.stubGlobal('window', dom.window);
      vi.stubGlobal('document', dom.window.document);
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      const root = createRoot(document.getElementById('root')!);
      const detail = Promise.withResolvers<{ type: AppTypeEnum }>();
      const row = { _id: 'new', type: AppTypeEnum.workflowTool, name: 'New tool' };
      const current = Promise.withResolvers<{ list: (typeof row)[]; total: number }>();
      mocks.getAppDetailById.mockReturnValueOnce(detail.promise);
      mocks.getMyAppsV2.mockReturnValueOnce(current.promise);
      function Folder({ parentId }: { parentId?: string }) {
        const { isLoading, data } = useScrollPagination(getTeamAppTemplatesV2, {
          params: { parentId }
        });
        return React.createElement(
          'span',
          null,
          isLoading ? 'loading' : data.map((item) => item.id).join(',')
        );
      }
      try {
        await act(async () => root.render(React.createElement(Folder, { parentId: 'old' })));
        const controller = mocks.getAppDetailById.mock.lastCall?.[1]?.cancelToken;
        await act(async () => root.render(React.createElement(Folder, {})));
        await act(async () => detail.resolve({ type }));
        expect(mocks.post).not.toHaveBeenCalled();
        expect(mocks.getMyAppsV2).toHaveBeenCalledOnce();
        expect(controller?.signal.aborted).toBe(true);
        expect(document.body.textContent).toBe('loading');
        await act(async () => current.resolve({ list: [row], total: 1 }));
        expect(document.body.textContent).toBe(row._id);
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
        vi.unstubAllGlobals();
      }
    }
  );

  it('loads paginated tools from an MCP or HTTP toolset', async () => {
    mocks.getAppDetailById.mockResolvedValueOnce({
      type: AppTypeEnum.mcpToolSet,
      _id: 'mcp-set'
    });
    mocks.post.mockResolvedValueOnce({
      list: [
        {
          id: 'mcp-set/search',
          name: 'search',
          intro: 'Search',
          flowNodeType: FlowNodeTypeEnum.tool,
          templateType: 'teamApp',
          appType: AppTypeEnum.mcpToolSet,
          isTool: true,
          isFolder: false
        }
      ],
      total: 1
    });
    const cancelToken = new AbortController();

    const result = await getTeamAppTemplatesV2(
      {
        parentId: 'mcp-set',
        searchKey: 'search',
        offset: 10,
        pageSize: 10
      },
      cancelToken
    );

    expect(mocks.post).toHaveBeenCalledWith({
      url: '/core/app/toolSet/listV2',
      data: {
        parentId: 'mcp-set',
        searchKey: 'search',
        offset: 10,
        pageSize: 10
      },
      config: { cancelToken }
    });
    expect(result).toMatchObject({ total: 1, list: [{ id: 'mcp-set/search', isTool: true }] });
  });

  it('keeps Agent pages on the app list when the cached parent is a toolset', async () => {
    const type = [AppTypeEnum.folder, AppTypeEnum.simple, AppTypeEnum.workflow];
    mocks.getMyAppsV2.mockResolvedValueOnce({ list: [], total: 0 });

    await expect(
      getTeamAppTemplatesV2({
        parentId: 'mcp-set',
        parentType: AppTypeEnum.mcpToolSet,
        type
      })
    ).resolves.toEqual({ list: [], total: 0 });

    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.getMyAppsV2).toHaveBeenCalledWith(
      {
        parentId: 'mcp-set',
        searchKey: undefined,
        type,
        excludeAppId: undefined
      },
      undefined
    );
  });
});

describe('getNewToolPreviewNode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['507f1f77bcf86cd799439011', true],
    ['personal-507f1f77bcf86cd799439011', true],
    ['systemTool-search', true],
    ['commercial-507f1f77bcf86cd799439011', true],
    ['mcp-507f1f77bcf86cd799439011/search', true],
    ['http-507f1f77bcf86cd799439011/search', true]
  ])('uses the correct initial version policy for %s', async (appId, getLatestVersion) => {
    const preview = {
      pluginId: appId,
      inputs: [],
      outputs: [],
      version: 'latest-version',
      versionLabel: 'Latest'
    };
    mocks.GET.mockResolvedValueOnce(preview);

    const result = await getNewToolPreviewNode({ appId, source: 'system' });
    if (
      appId.startsWith('systemTool') ||
      appId.startsWith('commercial-') ||
      appId.startsWith('mcp-') ||
      appId.startsWith('http-')
    ) {
      expect(result).toBe(preview);
    } else {
      expect(result).toMatchObject({ version: '', versionLabel: undefined, isLatestVersion: true });
    }
    const expectedQuery = {
      appId,
      source: 'system',
      getLatestVersion
    };
    expect(mocks.GET).toHaveBeenCalledWith({
      url: '/core/app/tool/getPreviewNode',
      params: expectedQuery
    });
  });

  it('uses the returned tool type for a V2 child lookup containing hyphens', async () => {
    const appId = '507f1f77bcf86cd799439011/get-weather';
    const preview = {
      pluginId: `mcp-${appId}`,
      version: 'child-version',
      inputs: [],
      outputs: []
    };
    mocks.GET.mockResolvedValueOnce(preview);

    await expect(getNewToolPreviewNode({ appId })).resolves.toBe(preview);
    expect(mocks.GET).toHaveBeenCalledExactlyOnceWith({
      url: '/core/app/tool/getPreviewNode',
      params: {
        appId,
        getLatestVersion: true
      }
    });
  });
});

describe('getClientToolPreviewNode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['507f1f77bcf86cd799439099', ''])(
    'preserves explicitly selected version %s',
    async (versionId) => {
      const data = { appId: '507f1f77bcf86cd799439011', versionId };
      await getClientToolPreviewNode(data);
      expect(mocks.GET).toHaveBeenCalledWith({
        url: '/core/app/tool/getPreviewNode',
        params: data
      });
    }
  );
});
