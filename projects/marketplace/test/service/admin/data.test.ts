import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';

const repoMocks = vi.hoisted(() => ({
  listAllToolIndexes: vi.fn(),
  getToolManifest: vi.fn()
}));

const downloadMocks = vi.hoisted(() => ({
  getAdminDownloadStats: vi.fn(),
  getPluginDownloadStats: vi.fn()
}));

const s3Mocks = vi.hoisted(() => ({
  getPkgObjectKey: vi.fn(
    ({ pluginId, version }: { pluginId: string; version: string }) =>
      `pkgs/${pluginId}/${version}.pkg`
  ),
  getPkgDownloadURLByKey: vi.fn((key: string) => `https://cdn.example.com/${key}`)
}));

const loggerMocks = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  error: vi.fn()
}));

vi.mock('../../../src/service/plugin/repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/service/plugin/repo')>();
  return {
    ...actual,
    pluginRepo: repoMocks
  };
});

vi.mock('../../../src/service/downloadCount', () => downloadMocks);
vi.mock('../../../src/service/s3', () => s3Mocks);
vi.mock('../../../src/service/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/service/logger')>();
  return {
    ...actual,
    getLogger: () => loggerMocks
  };
});

const createIndex = ({
  type = 'tool',
  pluginId = 'tool-a',
  version = '1.0.0',
  source = 'official',
  etag = `etag-${version}`,
  createTime = new Date('2026-01-01T00:00:00.000Z'),
  updateTime = new Date('2026-01-02T00:00:00.000Z')
}: {
  type?: MarketplacePluginType;
  pluginId?: string;
  version?: string;
  source?: string;
  etag?: string;
  createTime?: Date;
  updateTime?: Date;
} = {}) => ({
  type,
  pluginId,
  version,
  source,
  etag,
  filename: `${pluginId}@${version}@${etag}.pkg`,
  createTime,
  updateTime
});

describe('admin plugin data service', () => {
  beforeEach(() => {
    repoMocks.listAllToolIndexes.mockReset();
    repoMocks.getToolManifest.mockReset();
    downloadMocks.getAdminDownloadStats.mockReset();
    downloadMocks.getPluginDownloadStats.mockReset();
    loggerMocks.warning.mockReset();
    loggerMocks.error.mockReset();
  });

  it('aggregates tool and moderation plugins, counts versions by source, sorts versions descending, and tolerates manifest errors', async () => {
    const toolV1 = createIndex({
      type: 'tool',
      pluginId: 'search-suite',
      version: '1.0.0',
      source: 'community',
      createTime: new Date('2026-01-01T00:00:00.000Z'),
      updateTime: new Date('2026-01-02T00:00:00.000Z')
    });
    const toolV2 = createIndex({
      type: 'tool',
      pluginId: 'search-suite',
      version: '2.1.0',
      source: 'official',
      createTime: new Date('2026-02-01T00:00:00.000Z'),
      updateTime: new Date('2026-02-05T00:00:00.000Z')
    });
    const moderationV1 = createIndex({
      type: 'moderation',
      pluginId: 'content-guard',
      version: '0.5.0',
      source: 'community',
      createTime: new Date('2026-02-03T00:00:00.000Z'),
      updateTime: new Date('2026-02-04T00:00:00.000Z')
    });
    const brokenPlugin = createIndex({
      type: 'tool',
      pluginId: 'broken-tool',
      version: '1.0.0',
      source: 'partner'
    });

    repoMocks.listAllToolIndexes.mockResolvedValue([toolV1, toolV2, moderationV1, brokenPlugin]);
    repoMocks.getToolManifest.mockImplementation(
      async (index: { pluginId: string; version: string }) => {
        if (index.pluginId === 'broken-tool') {
          throw new Error('S3 object missing');
        }
        if (index.pluginId === 'search-suite') {
          return {
            ...toolV2,
            // 故意让 manifest.source 与索引 source 不一致，验证列表项以权威索引为准
            source: 'community',
            downloadObjectKey: 'pkgs/official/search-suite@2.1.0@etag-2.1.0.pkg',
            downloadUrl: 'https://cdn.example.com/search-suite-2.1.0.pkg',
            size: 4096,
            tool: {
              name: { en: 'Search Suite', 'zh-CN': '搜索套件' },
              description: { en: 'Web search tools', 'zh-CN': '网页搜索工具集' },
              icon: 'https://cdn.example.com/search.svg',
              author: 'FastGPT',
              tags: ['search'],
              permission: ['userInfo:read'],
              secretSchema: {
                type: 'object',
                properties: {
                  apiKey: { type: 'string' }
                }
              },
              children: [
                { id: 'web', name: { en: 'Web' } },
                { id: 'news', name: { en: 'News' } }
              ]
            }
          };
        }

        return {
          ...moderationV1,
          downloadObjectKey: 'pkgs/community/content-guard@0.5.0@etag-0.5.0.pkg',
          downloadUrl: 'https://cdn.example.com/content-guard-0.5.0.pkg',
          size: 1024,
          tool: {
            name: { en: 'Content Guard', 'zh-CN': '内容审核卫士' },
            description: { en: 'Moderation plugin' },
            icon: 'https://cdn.example.com/guard.svg',
            author: 'CommunityDev',
            tags: []
          }
        };
      }
    );

    downloadMocks.getAdminDownloadStats.mockResolvedValue({
      byPlugin: new Map([
        ['tool:search-suite', { total: 120, last7d: 18, last30d: 60 }],
        ['moderation:content-guard', { total: 45, last7d: 5, last30d: 20 }]
      ]),
      totalDownloads: 165,
      downloads7d: 23,
      downloads30d: 80,
      dailyDownloads: [{ date: '2026-02-05', count: 12 }]
    });

    const { getAdminPluginList } = await import('../../../src/service/admin/data');
    const result = await getAdminPluginList();

    expect(result.summary).toMatchObject({
      totalPlugins: 3,
      toolCount: 2,
      moderationCount: 1,
      totalVersions: 4,
      officialVersionCount: 1,
      communityVersionCount: 2,
      otherVersionCount: 1,
      totalDownloads: 165,
      downloads7d: 23,
      downloads30d: 80
    });

    expect(result.list.map((item) => item.pluginId)).toEqual([
      'search-suite',
      'content-guard',
      'broken-tool'
    ]);

    expect(result.list[0]).toMatchObject({
      pluginId: 'search-suite',
      type: 'tool',
      source: 'official',
      sources: ['official', 'community'],
      latestVersion: '2.1.0',
      versionCount: 2,
      isToolset: true,
      childCount: 2,
      hasSecret: true,
      permission: ['userInfo:read'],
      downloadCount: 120,
      downloads7d: 18,
      downloads30d: 60,
      size: 4096
    });
    expect(result.list[0].versions.map((v) => v.version)).toEqual(['2.1.0', '1.0.0']);

    expect(result.list[2]).toMatchObject({
      pluginId: 'broken-tool',
      source: 'partner',
      manifestLoadError: 'S3 object missing',
      downloadUrl: 'https://cdn.example.com/pkgs/broken-tool/1.0.0.pkg'
    });
    expect(loggerMocks.warning).toHaveBeenCalledTimes(1);
  });

  it('falls back to empty downloadUrl when fallback S3 URL construction throws during manifest degradation', async () => {
    const brokenPlugin = createIndex({
      type: 'tool',
      pluginId: 's3-init-failed',
      version: '1.0.0',
      source: 'official'
    });
    repoMocks.listAllToolIndexes.mockResolvedValue([brokenPlugin]);
    repoMocks.getToolManifest.mockRejectedValue(new Error('S3 client init failed'));
    s3Mocks.getPkgDownloadURLByKey.mockImplementationOnce(() => {
      throw new Error('Invalid S3 endpoint');
    });
    downloadMocks.getAdminDownloadStats.mockResolvedValue({
      byPlugin: new Map(),
      totalDownloads: 0,
      downloads7d: 0,
      downloads30d: 0,
      dailyDownloads: []
    });

    const { getAdminPluginList } = await import('../../../src/service/admin/data');
    const result = await getAdminPluginList();

    expect(result.list).toHaveLength(1);
    expect(result.list[0]).toMatchObject({
      pluginId: 's3-init-failed',
      downloadUrl: '',
      manifestLoadError: 'S3 client init failed'
    });
  });

  it('loads specific version detail with full manifest and download trends', async () => {
    const v1 = createIndex({ pluginId: 'tool-a', version: '1.0.0' });
    const v2 = createIndex({ pluginId: 'tool-a', version: '2.0.0' });
    repoMocks.listAllToolIndexes.mockResolvedValue([v1, v2]);
    repoMocks.getToolManifest.mockResolvedValue({
      ...v1,
      downloadObjectKey: 'pkgs/official/tool-a@1.0.0@etag-1.0.0.pkg',
      downloadUrl: 'https://cdn.example.com/tool-a-1.0.0.pkg',
      readmeUrl: 'https://cdn.example.com/README.md',
      readmeUrls: { en: 'https://cdn.example.com/README.en.md', 'zh-CN': undefined },
      size: 2048,
      tool: {
        name: { en: 'Tool A' },
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } }
      }
    });
    downloadMocks.getPluginDownloadStats.mockResolvedValue({
      total: 33,
      last7d: 4,
      last30d: 12,
      daily: [{ date: '2026-02-05', count: 2 }]
    });

    const { getAdminPluginDetail } = await import('../../../src/service/admin/data');
    const detail = await getAdminPluginDetail({
      pluginId: 'tool-a',
      type: 'tool',
      version: '1.0.0'
    });

    expect(detail).not.toBeNull();
    expect(detail?.latestVersion).toBe('2.0.0');
    expect(detail?.selectedVersion).toBe('1.0.0');
    expect(detail?.versions.map((v) => v.version)).toEqual(['2.0.0', '1.0.0']);
    expect(detail?.manifest?.readmeUrls).toEqual({
      en: 'https://cdn.example.com/README.en.md'
    });
    expect(detail?.manifestLoadError).toBeUndefined();
    expect(detail?.downloads.total).toBe(33);
    expect(repoMocks.getToolManifest).toHaveBeenCalledWith(v1);
  });

  it('degrades gracefully with manifest=null when S3 manifest is corrupted or missing', async () => {
    const v1 = createIndex({ pluginId: 'broken-tool', version: '1.0.0' });
    const v2 = createIndex({ pluginId: 'broken-tool', version: '2.0.0' });
    repoMocks.listAllToolIndexes.mockResolvedValue([v1, v2]);
    repoMocks.getToolManifest.mockRejectedValue(new Error('NoSuchKey: manifest.json'));
    downloadMocks.getPluginDownloadStats.mockResolvedValue({
      total: 10,
      last7d: 1,
      last30d: 4,
      daily: [{ date: '2026-02-05', count: 1 }]
    });

    const { getAdminPluginDetail } = await import('../../../src/service/admin/data');
    const detail = await getAdminPluginDetail({
      pluginId: 'broken-tool',
      type: 'tool',
      version: '2.0.0'
    });

    expect(detail).toMatchObject({
      pluginId: 'broken-tool',
      type: 'tool',
      latestVersion: '2.0.0',
      selectedVersion: '2.0.0',
      manifest: null,
      manifestLoadError: 'NoSuchKey: manifest.json',
      downloads: {
        total: 10,
        last7d: 1,
        last30d: 4
      }
    });
    expect(detail?.versions.map((v) => v.version)).toEqual(['2.0.0', '1.0.0']);
    expect(loggerMocks.warning).toHaveBeenCalledTimes(1);
  });

  it('returns null when plugin or requested version does not exist', async () => {
    repoMocks.listAllToolIndexes.mockResolvedValue([]);
    const { getAdminPluginDetail } = await import('../../../src/service/admin/data');

    await expect(getAdminPluginDetail({ pluginId: 'missing', type: 'tool' })).resolves.toBeNull();

    repoMocks.listAllToolIndexes.mockResolvedValue([
      createIndex({ pluginId: 'tool-a', version: '1.0.0' })
    ]);
    await expect(
      getAdminPluginDetail({ pluginId: 'tool-a', type: 'tool', version: '9.9.9' })
    ).resolves.toBeNull();
  });
});
