import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { browserSession } from '@fastgpt/web/common/auth/session';
import { instance } from '@/web/common/api/request';
import {
  getMarketplaceDownloadURLs,
  getMarketplaceToolDetail,
  getMarketplaceTools,
  getMarketplaceToolVersions
} from '@/web/core/plugin/marketplace/api';
import { buildMarketplaceDisplayTools } from '@/web/core/plugin/marketplace/utils';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';

vi.mock('@fastgpt/web/common/system/utils', () => ({
  getWebReqUrl: vi.fn((path: string) => `http://fastgpt.test${path}`),
  subRoute: ''
}));

const makeSession = () => {
  const now = Date.now();
  return {
    sessionId: 'test:device',
    contextVersion: 1,
    generation: 1,
    serverTime: now,
    createdAt: now,
    accessExpiresAt: now + 900_000,
    refreshExpiresAt: now + 604_800_000,
    absoluteExpiresAt: now + 2_592_000_000
  };
};

describe('app marketplace api client read boundary', () => {
  const requestSpy = vi.spyOn(instance, 'request');

  beforeEach(() => {
    requestSpy.mockReset();
    browserSession.observe(makeSession(), { login: true });
  });

  afterEach(() => {
    requestSpy.mockReset();
  });

  it('normalizes unknown future types to unknown while preserving tool and legacy omitted type through getMarketplaceTools and card projection', async () => {
    const rawHttpResponseJson = JSON.stringify({
      code: 200,
      message: '',
      data: {
        total: 4,
        list: [
          {
            id: 'future-plugin',
            toolId: 'future-plugin',
            pluginId: 'future-plugin',
            type: 'future',
            version: '1.0.0',
            etag: 'etag-future',
            source: 'official',
            isToolset: false,
            hasSecret: false,
            name: { en: 'Future Plugin', 'zh-CN': '未来插件' },
            description: { en: 'Introduced in newer marketplace' },
            icon: 'future.svg',
            downloadCount: 10,
            downloadUrl: 'https://cdn.example.com/future-plugin.pkg'
          },
          {
            id: 'tool-a',
            toolId: 'tool-a',
            pluginId: 'tool-a',
            type: 'tool',
            version: '1.2.0',
            etag: 'etag-tool-a',
            source: 'official',
            isToolset: false,
            hasSecret: false,
            name: { en: 'Tool A', 'zh-CN': '工具 A' },
            description: { en: 'Standard tool' },
            icon: 'tool-a.svg',
            tags: ['search'],
            downloadCount: 20,
            downloadUrl: 'https://cdn.example.com/tool-a.pkg'
          },
          {
            id: 'legacy-tool',
            toolId: 'legacy-tool',
            pluginId: 'legacy-tool',
            version: '0.9.0',
            etag: 'etag-legacy',
            isToolset: false,
            hasSecret: false,
            name: { en: 'Legacy Tool', 'zh-CN': '旧版工具' },
            description: { en: 'Legacy response omitting type' },
            icon: 'legacy.svg',
            downloadCount: 5,
            downloadUrl: 'https://cdn.example.com/legacy-tool.pkg'
          },
          {
            id: 'mod-a',
            toolId: 'mod-a',
            pluginId: 'mod-a',
            type: 'moderation',
            version: '1.0.0',
            etag: 'etag-mod-a',
            source: 'official',
            isToolset: false,
            hasSecret: false,
            name: { en: 'Mod A' },
            description: { en: 'Moderation plugin' },
            icon: 'mod.svg',
            downloadCount: 3,
            downloadUrl: 'https://cdn.example.com/mod-a.pkg'
          }
        ]
      }
    });

    requestSpy.mockResolvedValueOnce({
      data: JSON.parse(rawHttpResponseJson),
      headers: {},
      config: {}
    });

    const response = await getMarketplaceTools({
      offset: 0,
      pageSize: 20,
      type: 'tool'
    });

    expect(response.total).toBe(4);
    expect(response.list.map((item) => ({ id: item.toolId, type: item.type }))).toEqual([
      { id: 'future-plugin', type: UNKNOWN_ENUM_VALUE },
      { id: 'tool-a', type: 'tool' },
      { id: 'legacy-tool', type: 'tool' },
      { id: 'mod-a', type: 'moderation' }
    ]);

    const cards = buildMarketplaceDisplayTools({
      tools: response.list,
      allTags: [
        {
          tagId: 'search',
          tagName: { en: 'Search', 'zh-CN': '搜索' },
          tagOrder: 0,
          isSystem: true
        }
      ],
      language: 'en'
    });

    // 未知类型不得生成可操作卡片；显式 tool、省略 type 的旧版响应与 moderation 均保持可操作。
    expect(cards.find((card) => card.id === 'future-plugin')).toBeUndefined();
    expect(cards.map((card) => ({ id: card.id, type: card.type }))).toEqual([
      { id: 'tool-a', type: 'tool' },
      { id: 'legacy-tool', type: 'tool' },
      { id: 'mod-a', type: 'moderation' }
    ]);
    expect(cards.find((card) => card.id === 'tool-a')?.tags).toEqual(['Search']);

    // 指定 activeTab 时过滤掉不匹配的类型（兼容旧版未实现 type 筛选的远端市场）
    const externalCards = buildMarketplaceDisplayTools({
      tools: response.list,
      allTags: [],
      language: 'en',
      activeTab: 'externalDataset'
    });
    expect(externalCards).toEqual([]);
    const moderationCards = buildMarketplaceDisplayTools({
      tools: response.list,
      allTags: [],
      language: 'en',
      activeTab: 'moderation'
    });
    expect(moderationCards.map((card) => card.id)).toEqual(['mod-a']);
  });

  it('normalizes tool types in getMarketplaceToolDetail and getMarketplaceToolVersions responses', async () => {
    const rawDetailJson = JSON.stringify({
      code: 200,
      message: '',
      data: {
        downloadCount: 4,
        downloadUrl: 'https://cdn.example.com/pkg.pkg',
        tools: [
          {
            id: 'future-detail',
            toolId: 'future-detail',
            pluginId: 'future-detail',
            type: 'future',
            version: '1.0.0',
            etag: 'etag-1',
            isToolset: false,
            isLatestVersion: true,
            name: 'Future Detail',
            description: 'Future',
            icon: 'icon.svg',
            downloadCount: 1,
            readme: ''
          },
          {
            id: 'legacy-detail',
            toolId: 'legacy-detail',
            pluginId: 'legacy-detail',
            version: '1.0.0',
            etag: 'etag-2',
            isToolset: false,
            isLatestVersion: true,
            name: 'Legacy Detail',
            description: 'Legacy',
            icon: 'icon.svg',
            downloadCount: 3,
            readme: ''
          }
        ]
      }
    });

    const rawVersionsJson = JSON.stringify({
      code: 200,
      message: '',
      data: [
        { toolId: 'future-plugin', version: '1.0.0', type: 'future' },
        { toolId: 'tool-a', version: '1.2.0', type: 'tool' },
        { toolId: 'legacy-tool', version: '0.9.0' }
      ]
    });

    requestSpy
      .mockResolvedValueOnce({
        data: JSON.parse(rawDetailJson),
        headers: {},
        config: {}
      })
      .mockResolvedValueOnce({
        data: JSON.parse(rawVersionsJson),
        headers: {},
        config: {}
      });

    const detail = await getMarketplaceToolDetail({ toolId: 'legacy-detail' });
    expect(detail.tools.map((item) => ({ id: item.toolId, type: item.type }))).toEqual([
      { id: 'future-detail', type: UNKNOWN_ENUM_VALUE },
      { id: 'legacy-detail', type: 'tool' }
    ]);

    const versions = await getMarketplaceToolVersions();
    expect(versions).toEqual([
      { toolId: 'future-plugin', version: '1.0.0', type: undefined },
      { toolId: 'tool-a', version: '1.2.0', type: 'tool' },
      { toolId: 'legacy-tool', version: '0.9.0', type: undefined }
    ]);
  });

  it('passes plugin type in getMarketplaceDownloadURLs and detects same-version externalDataset etag updates', async () => {
    requestSpy
      .mockResolvedValueOnce({
        data: {
          code: 200,
          message: '',
          data: ['https://cdn.example.com/dify-dataset.pkg']
        },
        headers: {},
        config: {}
      })
      .mockResolvedValueOnce({
        data: {
          code: 200,
          message: '',
          data: ['https://cdn.example.com/tool-a.pkg']
        },
        headers: {},
        config: {}
      });

    await expect(getMarketplaceDownloadURLs(['dify-dataset'], 'externalDataset')).resolves.toEqual([
      'https://cdn.example.com/dify-dataset.pkg'
    ]);
    expect(requestSpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        url: '/marketplace/api/tool/getDownloadUrl',
        method: 'POST',
        data: {
          toolIds: ['dify-dataset'],
          type: 'externalDataset'
        }
      })
    );

    await expect(getMarketplaceDownloadURLs(['tool-a'])).resolves.toEqual([
      'https://cdn.example.com/tool-a.pkg'
    ]);
    expect(requestSpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        url: '/marketplace/api/tool/getDownloadUrl',
        method: 'POST',
        data: {
          toolIds: ['tool-a']
        }
      })
    );

    const installedDify = {
      id: 'dify-dataset',
      type: 'externalDataset' as const,
      systemToolId: 'dify-dataset',
      status: PluginStatusEnum.Normal,
      version: '1.0.0',
      etag: 'etag-old'
    };
    const installedRagflow = {
      id: 'ragflow-dataset',
      type: 'externalDataset' as const,
      systemToolId: 'ragflow-dataset',
      status: PluginStatusEnum.Normal,
      version: '1.0.0',
      etag: 'etag-same'
    };

    const cards = buildMarketplaceDisplayTools({
      tools: [
        {
          id: 'dify-dataset',
          toolId: 'dify-dataset',
          pluginId: 'dify-dataset',
          type: 'externalDataset',
          version: '1.0.0',
          etag: 'etag-new',
          source: 'official',
          isToolset: false,
          hasSecret: false,
          name: { en: 'Dify KB', 'zh-CN': 'Dify 知识库' },
          description: { en: 'Dify' },
          icon: 'dify.svg',
          downloadCount: 1,
          downloadUrl: 'https://cdn.example.com/dify-dataset.pkg'
        },
        {
          id: 'ragflow-dataset',
          toolId: 'ragflow-dataset',
          pluginId: 'ragflow-dataset',
          type: 'externalDataset',
          version: '1.0.0',
          etag: 'etag-same',
          source: 'official',
          isToolset: false,
          hasSecret: false,
          name: { en: 'RAGFlow KB', 'zh-CN': 'RAGFlow 知识库' },
          description: { en: 'RAGFlow' },
          icon: 'ragflow.svg',
          downloadCount: 1,
          downloadUrl: 'https://cdn.example.com/ragflow-dataset.pkg'
        }
      ],
      allTags: [],
      language: 'zh-CN',
      activeTab: 'externalDataset',
      systemInstalledPlugins: {
        ids: new Set(['dify-dataset', 'ragflow-dataset']),
        map: new Map([
          ['dify-dataset', installedDify],
          ['ragflow-dataset', installedRagflow]
        ]),
        allMap: new Map([
          ['dify-dataset', installedDify],
          ['ragflow-dataset', installedRagflow]
        ]),
        list: [installedDify, installedRagflow]
      }
    });

    expect(cards.find((card) => card.id === 'dify-dataset')?.update).toBe(true);
    expect(cards.find((card) => card.id === 'ragflow-dataset')?.update).toBe(false);
  });
});
