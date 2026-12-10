import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { describe, expect, it } from 'vitest';
import type {
  AdminPluginDetailResponse,
  AdminPluginsListResponse
} from '../../../src/global/admin/type';
import { buildAdminApiUrl } from '../../../src/web/admin/api';
import {
  buildAdminLatestDeleteTarget,
  buildAdminPluginDetailTarget,
  extractChildTools,
  extractJsonSchemaFields,
  extractLocalizedText,
  formatNumber,
  getAdminPluginTypeTagMeta,
  getSafeHttpUrl,
  hasMeaningfulSchema,
  isActionableAdminPluginType,
  isSortOption,
  reconcilePluginDetailAfterDelete,
  reconcilePluginsListAfterDelete
} from '../../../src/web/admin/utils';

const createListFixture = (): AdminPluginsListResponse => ({
  summary: {
    totalPlugins: 2,
    toolCount: 1,
    moderationCount: 1,
    totalVersions: 3,
    officialVersionCount: 2,
    communityVersionCount: 1,
    otherVersionCount: 0,
    totalDownloads: 150,
    downloads7d: 25,
    downloads30d: 80,
    dailyDownloads: [{ date: '2026-05-03', count: 10 }]
  },
  list: [
    {
      pluginId: 'tool-a',
      type: 'tool',
      source: 'official',
      sources: ['official', 'community'],
      latestVersion: '2.0.0',
      etag: 'etag-200',
      versionCount: 2,
      versions: [
        {
          version: '2.0.0',
          source: 'official',
          etag: 'etag-200',
          createTime: '2026-05-02T00:00:00.000Z',
          updateTime: '2026-05-03T00:00:00.000Z'
        },
        {
          version: '1.0.0',
          source: 'community',
          etag: 'etag-100',
          createTime: '2026-05-01T00:00:00.000Z',
          updateTime: '2026-05-01T12:00:00.000Z'
        }
      ],
      name: { en: 'Tool A v2', 'zh-CN': '工具 A v2' },
      description: { en: 'Desc A v2' },
      icon: 'https://cdn.example.com/tool-a-v2.png',
      author: 'FastGPT Team',
      tags: ['search'],
      size: 2048,
      isToolset: true,
      childCount: 2,
      hasSecret: true,
      permission: ['read'],
      downloadUrl: 'https://cdn.example.com/tool-a-2.0.0.pkg',
      downloadCount: 100,
      downloads7d: 20,
      downloads30d: 60,
      createTime: '2026-05-01T00:00:00.000Z',
      updateTime: '2026-05-03T00:00:00.000Z',
      manifestLoadError: 'stale error'
    },
    {
      pluginId: 'mod-a',
      type: 'moderation',
      source: 'official',
      sources: ['official'],
      latestVersion: '1.0.0',
      etag: 'etag-mod',
      versionCount: 1,
      versions: [
        {
          version: '1.0.0',
          source: 'official',
          etag: 'etag-mod',
          createTime: '2026-05-01T00:00:00.000Z',
          updateTime: '2026-05-01T00:00:00.000Z'
        }
      ],
      name: { en: 'Mod A' },
      description: '',
      icon: '',
      tags: [],
      size: 1024,
      isToolset: false,
      childCount: 0,
      hasSecret: false,
      permission: [],
      downloadUrl: 'https://cdn.example.com/mod-a-1.0.0.pkg',
      downloadCount: 50,
      downloads7d: 5,
      downloads30d: 20,
      createTime: '2026-05-01T00:00:00.000Z',
      updateTime: '2026-05-01T00:00:00.000Z'
    }
  ],
  generatedAt: '2026-05-03T00:00:00.000Z'
});

describe('admin web helpers', () => {
  it('builds absolute API URLs respecting optional basePath', () => {
    expect(buildAdminApiUrl({ path: '/api/admin/plugins' })).toBe('/api/admin/plugins');
    expect(buildAdminApiUrl({ basePath: '/marketplace/', path: 'api/admin/plugins' })).toBe(
      '/marketplace/api/admin/plugins'
    );
  });

  it('formats numbers safely with locale support', () => {
    expect(formatNumber(12345, 'en')).toBe('12,345');
    expect(formatNumber(Number.NaN, 'en')).toBe('0');
  });

  it('extracts localized text respecting preferredLocale and graceful fallbacks', () => {
    expect(extractLocalizedText({ value: { en: 'Search', 'zh-CN': '搜索' } })).toBe('Search');
    expect(
      extractLocalizedText({ value: { en: 'Search', 'zh-CN': '搜索' }, preferredLocale: 'zh-CN' })
    ).toBe('搜索');
    expect(
      extractLocalizedText({
        value: { en: 'Search', 'zh-CN': '搜索', 'zh-Hant': '搜尋' },
        preferredLocale: 'zh-Hant'
      })
    ).toBe('搜尋');
    expect(
      extractLocalizedText({
        value: { en: 'Search', 'zh-CN': '搜索' },
        preferredLocale: 'ko-KR'
      })
    ).toBe('Search');
    expect(extractLocalizedText({ value: { ja: '検索' }, preferredLocale: 'en' })).toBe('検索');
    expect(extractLocalizedText({ value: 'Plain text' })).toBe('Plain text');
  });

  it('validates external URLs and blocks non-HTTP(S) schemes', () => {
    expect(getSafeHttpUrl('https://github.com/labring/FastGPT')).toBe(
      'https://github.com/labring/FastGPT'
    );
    expect(getSafeHttpUrl('  http://localhost:3000/docs  ')).toBe('http://localhost:3000/docs');
    expect(getSafeHttpUrl('javascript:alert(sessionStorage.getItem("token"))')).toBeUndefined();
    expect(getSafeHttpUrl('JAVASCRIPT:alert(1)')).toBeUndefined();
    expect(getSafeHttpUrl('data:text/html,<script>alert(1)</script>')).toBeUndefined();
    expect(getSafeHttpUrl('vbscript:msgbox(1)')).toBeUndefined();
    expect(getSafeHttpUrl('/relative/path')).toBeUndefined();
    expect(getSafeHttpUrl('')).toBeUndefined();
    expect(getSafeHttpUrl(undefined)).toBeUndefined();
  });

  it('detects meaningful JSON schemas and ignores empty objects', () => {
    expect(hasMeaningfulSchema(undefined)).toBe(false);
    expect(hasMeaningfulSchema(null)).toBe(false);
    expect(hasMeaningfulSchema({})).toBe(false);
    expect(hasMeaningfulSchema({ type: 'object', properties: {} })).toBe(true);
    expect(hasMeaningfulSchema({ type: 'string' })).toBe(true);
  });

  it('validates sort option values with type guard', () => {
    expect(isSortOption('downloads')).toBe(true);
    expect(isSortOption('downloads7d')).toBe(true);
    expect(isSortOption('updated')).toBe(true);
    expect(isSortOption('versions')).toBe(true);
    expect(isSortOption('pluginId')).toBe(true);
    expect(isSortOption('unknown')).toBe(false);
  });

  it('parses JSON schema properties and child tools', () => {
    const fields = extractJsonSchemaFields(
      {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Search query' },
          localized: { type: 'string', description: { en: 'English desc', 'zh-CN': '中文说明' } },
          tags: { type: 'array', items: { type: 'string' }, default: [] },
          mode: { type: 'string', enum: ['fast', 'deep'] },
          emptyMeta: { type: [], enum: [] }
        }
      },
      'zh-CN'
    );

    expect(fields).toEqual([
      {
        key: 'query',
        type: 'string',
        required: true,
        description: 'Search query',
        defaultValue: undefined,
        enumValues: undefined
      },
      {
        key: 'localized',
        type: 'string',
        required: false,
        description: '中文说明',
        defaultValue: undefined,
        enumValues: undefined
      },
      {
        key: 'tags',
        type: 'array<string>',
        required: false,
        description: undefined,
        defaultValue: '[]',
        enumValues: undefined
      },
      {
        key: 'mode',
        type: 'string',
        required: false,
        description: undefined,
        defaultValue: undefined,
        enumValues: ['fast', 'deep']
      },
      {
        key: 'emptyMeta',
        type: 'unknown',
        required: false,
        description: undefined,
        defaultValue: undefined,
        enumValues: undefined
      }
    ]);

    expect(
      extractChildTools({
        children: [
          { id: 'sub-1', name: { en: 'Sub 1' }, inputSchema: { type: 'object' } },
          { name: { en: 'Invalid without id' } }
        ]
      })
    ).toHaveLength(1);
  });

  it('resets manifest-derived fields when deleting the latest version of a multi-version plugin', () => {
    const data = createListFixture();
    const next = reconcilePluginsListAfterDelete({
      data,
      target: {
        pluginId: 'tool-a',
        type: 'tool',
        version: '2.0.0',
        source: 'official'
      }
    });

    expect(next.list).toHaveLength(2);
    expect(next.list[0]).toEqual({
      pluginId: 'tool-a',
      type: 'tool',
      source: 'community',
      sources: ['community'],
      latestVersion: '1.0.0',
      etag: 'etag-100',
      versionCount: 1,
      versions: [
        {
          version: '1.0.0',
          source: 'community',
          etag: 'etag-100',
          createTime: '2026-05-01T00:00:00.000Z',
          updateTime: '2026-05-01T12:00:00.000Z'
        }
      ],
      name: 'tool-a',
      description: '',
      icon: '',
      author: undefined,
      tags: [],
      isToolset: false,
      childCount: 0,
      hasSecret: false,
      permission: [],
      size: 0,
      downloadUrl: '',
      manifestLoadError: undefined,
      downloadCount: 100,
      downloads7d: 20,
      downloads30d: 60,
      createTime: '2026-05-01T00:00:00.000Z',
      updateTime: '2026-05-01T12:00:00.000Z'
    });
    expect(next.summary).toMatchObject({
      totalPlugins: 2,
      toolCount: 1,
      moderationCount: 1,
      totalVersions: 2,
      officialVersionCount: 1,
      communityVersionCount: 1,
      otherVersionCount: 0
    });
  });

  it('preserves latest manifest summary when deleting a non-latest version', () => {
    const data = createListFixture();
    const next = reconcilePluginsListAfterDelete({
      data,
      target: {
        pluginId: 'tool-a',
        type: 'tool',
        version: '1.0.0',
        source: 'community'
      }
    });

    expect(next.list).toHaveLength(2);
    expect(next.list[0]).toMatchObject({
      pluginId: 'tool-a',
      source: 'official',
      sources: ['official'],
      latestVersion: '2.0.0',
      etag: 'etag-200',
      versionCount: 1,
      name: { en: 'Tool A v2', 'zh-CN': '工具 A v2' },
      description: { en: 'Desc A v2' },
      icon: 'https://cdn.example.com/tool-a-v2.png',
      author: 'FastGPT Team',
      tags: ['search'],
      isToolset: true,
      childCount: 2,
      hasSecret: true,
      permission: ['read'],
      size: 2048,
      downloadUrl: 'https://cdn.example.com/tool-a-2.0.0.pkg',
      createTime: '2026-05-02T00:00:00.000Z',
      updateTime: '2026-05-03T00:00:00.000Z'
    });
    expect(next.summary).toMatchObject({
      totalPlugins: 2,
      toolCount: 1,
      moderationCount: 1,
      totalVersions: 2,
      officialVersionCount: 2,
      communityVersionCount: 0,
      otherVersionCount: 0
    });
  });

  it('removes plugin entry from local list when deleting its last remaining version', () => {
    const data = createListFixture();
    const next = reconcilePluginsListAfterDelete({
      data,
      target: {
        pluginId: 'mod-a',
        type: 'moderation',
        version: '1.0.0',
        source: 'official'
      }
    });

    expect(next.list.map((item) => item.pluginId)).toEqual(['tool-a']);
    expect(next.summary).toMatchObject({
      totalPlugins: 1,
      toolCount: 1,
      moderationCount: 0,
      totalVersions: 2,
      officialVersionCount: 1,
      communityVersionCount: 1
    });

    // Deleting a non-existent version leaves the reference untouched
    expect(
      reconcilePluginsListAfterDelete({
        data,
        target: { pluginId: 'missing', type: 'tool', version: '9.9.9', source: 'official' }
      })
    ).toBe(data);
  });

  it('reconciles plugin detail state after deleting selected vs non-selected versions', () => {
    const detail: AdminPluginDetailResponse = {
      pluginId: 'tool-a',
      type: 'tool',
      selectedVersion: '1.0.0',
      latestVersion: '2.0.0',
      versions: [
        {
          version: '2.0.0',
          source: 'official',
          etag: 'etag-200',
          createTime: '2026-05-02T00:00:00.000Z',
          updateTime: '2026-05-03T00:00:00.000Z'
        },
        {
          version: '1.0.0',
          source: 'community',
          etag: 'etag-100',
          createTime: '2026-05-01T00:00:00.000Z',
          updateTime: '2026-05-01T12:00:00.000Z'
        }
      ],
      manifest: null,
      downloads: { total: 100, last7d: 20, last30d: 60, daily: [] }
    };

    // Deleting a non-selected version trims versions and updates latestVersion while keeping the view open
    const pruned = reconcilePluginDetailAfterDelete({
      detail,
      target: { pluginId: 'tool-a', type: 'tool', version: '2.0.0', source: 'official' }
    });
    expect(pruned).toMatchObject({
      selectedVersion: '1.0.0',
      latestVersion: '1.0.0',
      versions: [{ version: '1.0.0', source: 'community', etag: 'etag-100' }]
    });

    // Deleting the currently viewed version returns null so the drawer can close or switch cleanly
    expect(
      reconcilePluginDetailAfterDelete({
        detail,
        target: { pluginId: 'tool-a', type: 'tool', version: '1.0.0', source: 'community' }
      })
    ).toBeNull();

    // Unrelated plugin leaves detail untouched
    expect(
      reconcilePluginDetailAfterDelete({
        detail,
        target: { pluginId: 'other', type: 'tool', version: '1.0.0', source: 'official' }
      })
    ).toBe(detail);
  });

  it('guards unknown plugin types from action targets and does not miscount them as tools during list reconciliation', () => {
    expect(isActionableAdminPluginType('tool')).toBe(true);
    expect(isActionableAdminPluginType('moderation')).toBe(true);
    expect(isActionableAdminPluginType(UNKNOWN_ENUM_VALUE)).toBe(false);
    expect(getAdminPluginTypeTagMeta('moderation')).toEqual({
      colorSchema: 'purple',
      labelKey: 'marketplace:tab_moderation'
    });
    expect(getAdminPluginTypeTagMeta('tool')).toEqual({
      colorSchema: 'blue',
      labelKey: 'marketplace:tab_system_tool'
    });
    expect(getAdminPluginTypeTagMeta(UNKNOWN_ENUM_VALUE)).toEqual({
      colorSchema: 'gray',
      labelKey: 'common:UnKnow'
    });

    const data = createListFixture();
    const unknownItem = {
      ...data.list[1],
      pluginId: 'future-a',
      type: UNKNOWN_ENUM_VALUE
    };
    expect(buildAdminPluginDetailTarget({ item: unknownItem })).toBeNull();
    expect(buildAdminLatestDeleteTarget({ item: unknownItem, pluginName: 'Future A' })).toBeNull();

    const withUnknown: AdminPluginsListResponse = {
      ...data,
      summary: {
        ...data.summary,
        totalPlugins: 3
      },
      list: [...data.list, unknownItem]
    };

    const reconciled = reconcilePluginsListAfterDelete({
      data: withUnknown,
      target: { pluginId: 'mod-a', type: 'moderation', version: '1.0.0', source: 'official' }
    });
    expect(reconciled.list.map((item) => item.pluginId)).toEqual(['tool-a', 'future-a']);
    expect(reconciled.summary).toMatchObject({
      totalPlugins: 2,
      toolCount: 1,
      moderationCount: 0
    });
  });
});
