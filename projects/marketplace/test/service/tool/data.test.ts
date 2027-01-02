import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';

const repoMocks = vi.hoisted(() => ({
  listToolIndexes: vi.fn(),
  listCachedToolIndexes: vi.fn(),
  getToolManifest: vi.fn(),
  invalidateToolCache: vi.fn()
}));

const downloadMocks = vi.hoisted(() => ({
  getDownloadCounts: vi.fn()
}));

const compareVersions = (a: string, b: string) => {
  const aParts = a.split(/[.-]/).map((item) => Number(item));
  const bParts = b.split(/[.-]/).map((item) => Number(item));
  const maxLength = Math.max(aParts.length, bParts.length);

  for (let index = 0; index < maxLength; index++) {
    const aPart = aParts[index] ?? 0;
    const bPart = bParts[index] ?? 0;
    if (Number.isNaN(aPart) || Number.isNaN(bPart)) return a.localeCompare(b);
    if (aPart !== bPart) return aPart - bPart;
  }

  return 0;
};

vi.mock('../../../src/service/plugin/repo', () => ({
  compareVersions,
  MARKETPLACE_TOOL_LIST_CACHE_TTL_MS: 10 * 60 * 1000,
  TOOL_INDEX_IN_QUERY_CHUNK_SIZE: 100,
  pluginRepo: repoMocks
}));

vi.mock('../../../src/service/downloadCount', () => downloadMocks);

const createIndex = ({
  pluginId = 'tool-a',
  version = '1.0.0',
  etag = `etag-${version}`,
  publishId,
  type = 'tool' as const,
  engines
}: {
  pluginId?: string;
  version?: string;
  etag?: string;
  publishId?: string;
  type?: MarketplacePluginType;
  engines?: { pluginServer?: string };
}) => ({
  pluginId,
  version,
  etag,
  ...(publishId ? { publishId } : {}),
  type,
  ...(engines ? { engines } : {})
});

const createManifest = ({
  pluginId = 'tool-a',
  version = '1.0.0',
  etag = `etag-${version}`,
  children = [],
  engines
}: {
  pluginId?: string;
  version?: string;
  etag?: string;
  children?: Array<Record<string, unknown>>;
  engines?: { pluginServer?: string };
} = {}) => ({
  type: 'tool',
  pluginId,
  version,
  etag,
  ...(engines ? { engines } : {}),
  tool: {
    type: 'tool',
    pluginId,
    version,
    etag,
    ...(engines ? { engines } : {}),
    name: { en: pluginId },
    description: { en: `${pluginId} description` },
    icon: 'icon.svg',
    author: 'FastGPT',
    tags: ['search'],
    children
  },
  downloadObjectKey: `pkgs/${pluginId}/${version}.pkg`,
  downloadUrl: `https://cdn.example.com/${pluginId}/${version}.pkg`,
  readmeUrl: `https://cdn.example.com/${pluginId}/README.md`,
  readmeUrls: {
    en: `https://cdn.example.com/${pluginId}/README.en.md`,
    'zh-CN': `https://cdn.example.com/${pluginId}/README.zh-CN.md`
  },
  filename: `${pluginId}@${version}@${etag}.pkg`,
  source: 'official',
  size: 12,
  createTime: new Date('2024-01-01T00:00:00.000Z'),
  updateTime: new Date('2024-01-02T00:00:00.000Z')
});

describe('marketplace tool data service', () => {
  beforeEach(() => {
    repoMocks.listToolIndexes.mockReset();
    repoMocks.listCachedToolIndexes.mockReset();
    repoMocks.getToolManifest.mockReset();
    repoMocks.invalidateToolCache.mockReset();
    downloadMocks.getDownloadCounts.mockReset();
    downloadMocks.getDownloadCounts.mockResolvedValue(new Map());
    Reflect.deleteProperty(globalThis, 'marketplaceDownloadCountsCache');
    Reflect.deleteProperty(globalThis, 'marketplaceDownloadCountsInflight');
  });

  it('sorts version list and filters compatibility by client mode', async () => {
    repoMocks.listToolIndexes.mockResolvedValue([
      createIndex({ pluginId: 'tool-a', version: '1.0.0', etag: 'a1' }),
      createIndex({
        pluginId: 'tool-a',
        version: '2.0.0',
        etag: 'a2',
        engines: { pluginServer: '>=1.4.0' }
      })
    ]);

    const { getToolVersionList } = await import('../../../src/service/tool/data');

    await expect(
      getToolVersionList({
        toolId: 'tool-a',
        client: { mode: 'legacy', serverVersion: '1.3.2' }
      })
    ).resolves.toEqual([
      { toolId: 'tool-a', version: '1.0.0', etag: 'a1', type: 'tool', compatible: true }
    ]);

    await expect(
      getToolVersionList({
        toolId: 'tool-a',
        client: { mode: 'versioned', serverVersion: '1.3.2' }
      })
    ).resolves.toEqual([
      {
        toolId: 'tool-a',
        version: '2.0.0',
        etag: 'a2',
        type: 'tool',
        engines: { pluginServer: '>=1.4.0' },
        compatible: false
      },
      { toolId: 'tool-a', version: '1.0.0', etag: 'a1', type: 'tool', compatible: true }
    ]);
  });

  it('returns only highest compatible versions when listing all versions without toolId', async () => {
    repoMocks.listCachedToolIndexes.mockResolvedValue([
      createIndex({ pluginId: 'tool-a', version: '1.0.0', etag: 'a1' }),
      createIndex({
        pluginId: 'tool-a',
        version: '2.0.0',
        etag: 'a2',
        engines: { pluginServer: '>=1.4.0' }
      }),
      createIndex({
        pluginId: 'tool-new',
        version: '1.0.0',
        etag: 'n1',
        engines: { pluginServer: '>=1.4.0' }
      })
    ]);

    const { getToolVersionList } = await import('../../../src/service/tool/data');

    await expect(
      getToolVersionList({ client: { mode: 'versioned', serverVersion: '1.3.2' } })
    ).resolves.toEqual([
      { toolId: 'tool-a', version: '1.0.0', etag: 'a1', type: 'tool', compatible: true }
    ]);
  });

  it('maps repo manifests into parent and child marketplace tools with compatibility metadata', async () => {
    const idx = createIndex({ version: '1.0.0' });
    repoMocks.listCachedToolIndexes.mockResolvedValue([idx]);
    repoMocks.getToolManifest.mockResolvedValue(
      createManifest({
        children: [
          {
            id: 'child',
            name: { en: 'Child tool' },
            description: { en: 'Child description' },
            inputSchema: {},
            outputSchema: {}
          }
        ]
      })
    );
    downloadMocks.getDownloadCounts.mockResolvedValue(
      new Map([['tool-a', { type: 'tool', downloadCount: 7 }]])
    );

    const { getToolList } = await import('../../../src/service/tool/data');
    const list = await getToolList();

    expect(list).toMatchObject([
      {
        pluginId: 'tool-a',
        toolId: 'tool-a',
        id: 'tool-a',
        version: '1.0.0',
        isLatestVersion: true,
        compatible: true,
        latestVersion: '1.0.0',
        isToolset: true,
        source: 'official',
        downloadCount: 7,
        downloadUrl: 'https://cdn.example.com/tool-a/1.0.0.pkg'
      },
      {
        pluginId: 'tool-a/child',
        toolId: 'tool-a/child',
        id: 'tool-a/child',
        parentId: 'tool-a',
        version: '1.0.0',
        compatible: true,
        downloadCount: 0
      }
    ]);
  });

  it('hides incompatible plugins for legacy clients and keeps them disabled for versioned clients', async () => {
    const newOnlyIdx = createIndex({
      pluginId: 'tool-new',
      version: '1.0.0',
      engines: { pluginServer: '>=1.4.0' }
    });
    const mixedOldIdx = createIndex({ pluginId: 'tool-mixed', version: '1.0.0' });
    const mixedNewIdx = createIndex({
      pluginId: 'tool-mixed',
      version: '2.0.0',
      engines: { pluginServer: '>=1.4.0' }
    });

    repoMocks.listCachedToolIndexes.mockResolvedValue([newOnlyIdx, mixedOldIdx, mixedNewIdx]);
    repoMocks.getToolManifest.mockImplementation(async (index: { pluginId: string; version: string; engines?: { pluginServer?: string } }) =>
      createManifest({
        pluginId: index.pluginId,
        version: index.version,
        engines: index.engines
      })
    );

    const { getToolList } = await import('../../../src/service/tool/data');

    const legacyList = await getToolList({
      client: { mode: 'legacy', serverVersion: '1.3.2' }
    });
    expect(legacyList.map((i) => `${i.toolId}@${i.version}:${i.compatible}`)).toEqual([
      'tool-mixed@1.0.0:true'
    ]);

    const versionedList = await getToolList({
      client: { mode: 'versioned', serverVersion: '1.3.2' }
    });
    expect(
      versionedList.map((i) => ({
        id: i.toolId,
        version: i.version,
        compatible: i.compatible,
        isLatestVersion: i.isLatestVersion,
        latestVersion: i.latestVersion
      }))
    ).toEqual([
      {
        id: 'tool-mixed',
        version: '1.0.0',
        compatible: true,
        isLatestVersion: false,
        latestVersion: '2.0.0'
      },
      {
        id: 'tool-new',
        version: '1.0.0',
        compatible: false,
        isLatestVersion: true,
        latestVersion: '1.0.0'
      }
    ]);
  });

  it('falls back to incompatible version in getToolDetails when child only exists in newer version for versioned clients', async () => {
    const v1 = createIndex({ pluginId: 'suite', version: '1.0.0' });
    const v2 = createIndex({
      pluginId: 'suite',
      version: '2.0.0',
      engines: { pluginServer: '>=1.4.0' }
    });
    repoMocks.listToolIndexes.mockResolvedValue([v1, v2]);
    repoMocks.getToolManifest.mockImplementation(async (index: { version: string; engines?: { pluginServer?: string } }) =>
      createManifest({
        pluginId: 'suite',
        version: index.version,
        engines: index.engines,
        children:
          index.version === '2.0.0'
            ? [
                {
                  id: 'newChild',
                  name: { en: 'New Child' },
                  description: { en: 'Only in v2' },
                  inputSchema: {},
                  outputSchema: {}
                }
              ]
            : []
      })
    );

    const { getToolDetails } = await import('../../../src/service/tool/data');

    const legacyDetail = await getToolDetails({
      toolId: 'suite/newChild',
      client: { mode: 'legacy', serverVersion: '1.3.2' }
    });
    expect(legacyDetail.tools).toEqual([]);

    const versionedDetail = await getToolDetails({
      toolId: 'suite/newChild',
      client: { mode: 'versioned', serverVersion: '1.3.2' }
    });
    expect(versionedDetail.tools).toHaveLength(1);
    expect(versionedDetail.tools[0]).toMatchObject({
      toolId: 'suite/newChild',
      version: '2.0.0',
      compatible: false,
      engines: { pluginServer: '>=1.4.0' }
    });
  });

  it('surfaces incompatible version in legacy mode for download target resolution without reading download counts', async () => {
    const indexV2 = createIndex({
      pluginId: 'tool-a',
      version: '2.0.0',
      engines: { pluginServer: '>=1.4.0' }
    });
    repoMocks.listToolIndexes.mockResolvedValue([indexV2]);
    repoMocks.getToolManifest.mockResolvedValue(
      createManifest({
        pluginId: 'tool-a',
        version: '2.0.0',
        engines: { pluginServer: '>=1.4.0' }
      })
    );

    const { resolveToolDownloadTarget } = await import('../../../src/service/tool/data');
    const withVersion = await resolveToolDownloadTarget({
      toolId: 'tool-a',
      version: '2.0.0',
      client: { mode: 'legacy', serverVersion: '1.3.2' }
    });
    expect(withVersion).toMatchObject({
      toolId: 'tool-a',
      version: '2.0.0',
      compatible: false
    });

    const withoutVersion = await resolveToolDownloadTarget({
      toolId: 'tool-a',
      client: { mode: 'legacy', serverVersion: '1.3.2' }
    });
    expect(withoutVersion).toMatchObject({
      toolId: 'tool-a',
      version: '2.0.0',
      compatible: false
    });
    expect(downloadMocks.getDownloadCounts).not.toHaveBeenCalled();
  });

  it('matches child tools across compatible versions identically in detail, single download, and batch download', async () => {
    const indexV2 = createIndex({
      pluginId: 'suite-a',
      version: '2.0.0',
      engines: { pluginServer: '>=1.4.0' }
    });
    const indexV11 = createIndex({
      pluginId: 'suite-a',
      version: '1.1.0',
      engines: { pluginServer: '>=1.0.0' }
    });
    const indexV10 = createIndex({
      pluginId: 'suite-a',
      version: '1.0.0',
      engines: { pluginServer: '>=1.0.0' }
    });

    repoMocks.listToolIndexes.mockResolvedValue([indexV2, indexV11, indexV10]);
    repoMocks.getToolManifest.mockImplementation(async (index: { version: string }) =>
      createManifest({
        pluginId: 'suite-a',
        version: index.version,
        children:
          index.version === '2.0.0' || index.version === '1.0.0'
            ? [
                {
                  id: 'child',
                  name: { en: 'Child' },
                  description: { en: `child@${index.version}` },
                  icon: 'icon.svg'
                }
              ]
            : []
      })
    );

    const { getToolDetails, resolveToolDownloadTarget, resolveToolDownloadTargets } = await import(
      '../../../src/service/tool/data'
    );
    const client = { mode: 'versioned' as const, serverVersion: '1.3.2' };

    const detail = await getToolDetails({ toolId: 'suite-a/child', client });
    expect(detail.packageTool?.version).toBe('1.0.0');
    expect(detail.tools[0]).toMatchObject({
      toolId: 'suite-a/child',
      version: '1.0.0',
      compatible: true
    });

    downloadMocks.getDownloadCounts.mockClear();
    const singleTarget = await resolveToolDownloadTarget({ toolId: 'suite-a/child', client });
    expect(singleTarget).toEqual({
      toolId: 'suite-a/child',
      type: 'tool',
      version: '1.0.0',
      downloadUrl: 'https://cdn.example.com/suite-a/1.0.0.pkg',
      compatible: true
    });

    const batchTargets = await resolveToolDownloadTargets({
      toolIds: ['suite-a/child', 'suite-a'],
      client
    });
    expect(batchTargets.get('suite-a/child')).toEqual({
      toolId: 'suite-a/child',
      type: 'tool',
      version: '1.0.0',
      downloadUrl: 'https://cdn.example.com/suite-a/1.0.0.pkg',
      compatible: true
    });
    expect(batchTargets.get('suite-a')).toEqual({
      toolId: 'suite-a',
      type: 'tool',
      version: '1.1.0',
      downloadUrl: 'https://cdn.example.com/suite-a/1.1.0.pkg',
      compatible: true
    });
    expect(downloadMocks.getDownloadCounts).not.toHaveBeenCalled();
  });

  it('caches download counts across list requests, narrows batch download indexes, isolates unrelated package failures, and bounds manifest concurrency', async () => {
    const indexes = Array.from({ length: 12 }, (_, idx) =>
      createIndex({ pluginId: `tool-${String(idx).padStart(2, '0')}`, version: '1.0.0' })
    );
    repoMocks.listCachedToolIndexes.mockResolvedValue(indexes);

    let inFlight = 0;
    let maxInFlight = 0;
    repoMocks.getToolManifest.mockImplementation(async (index: { pluginId: string; version: string }) => {
      if (index.pluginId === 'broken-b') {
        throw new Error('broken S3 object');
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return createManifest({ pluginId: index.pluginId, version: index.version });
    });
    downloadMocks.getDownloadCounts.mockResolvedValue(
      new Map([['tool-00', { type: 'tool', downloadCount: 42 }]])
    );

    const { getToolList, refreshToolList, resolveToolDownloadTargets } = await import(
      '../../../src/service/tool/data'
    );

    const first = await getToolList({ client: { mode: 'all' } });
    const second = await getToolList({ client: { mode: 'all' } });
    expect(first[0]?.downloadCount).toBe(42);
    expect(second[0]?.downloadCount).toBe(42);
    expect(downloadMocks.getDownloadCounts).toHaveBeenCalledTimes(1);
    expect(maxInFlight).toBeLessThanOrEqual(8);

    // 批量下载仅查询请求的 tool-00 索引，跳过下载统计，不受无关 broken-b 损坏影响。
    repoMocks.listToolIndexes.mockImplementation(async (filter: { toolIds?: string[] }) =>
      indexes.filter((item) => !filter.toolIds || filter.toolIds.includes(item.pluginId))
    );
    const batch = await resolveToolDownloadTargets({
      toolIds: ['tool-00'],
      client: { mode: 'versioned', serverVersion: '1.3.2' }
    });
    expect(repoMocks.listToolIndexes).toHaveBeenCalledWith({ toolIds: ['tool-00'] });
    expect(batch.get('tool-00')?.downloadUrl).toBe('https://cdn.example.com/tool-00/1.0.0.pkg');
    expect(downloadMocks.getDownloadCounts).toHaveBeenCalledTimes(1);

    // 手动刷新清除下载统计缓存后，下次列表重新聚合。
    await refreshToolList();
    await getToolList({ client: { mode: 'all' } });
    expect(downloadMocks.getDownloadCounts).toHaveBeenCalledTimes(2);
  });

  it('only falls back to the global latest incompatible version when querying a missing child tool', async () => {
    const indexV3 = createIndex({
      pluginId: 'toolset-a',
      version: '3.0.0',
      engines: { pluginServer: '>=2.0.0' }
    });
    const indexV2 = createIndex({
      pluginId: 'toolset-a',
      version: '2.0.0',
      engines: { pluginServer: '>=1.5.0' }
    });
    const indexV1 = createIndex({
      pluginId: 'toolset-a',
      version: '1.0.0',
      engines: { pluginServer: '>=1.0.0' }
    });
    repoMocks.listToolIndexes.mockResolvedValue([indexV3, indexV2, indexV1]);
    repoMocks.getToolManifest.mockImplementation(async (index: { version: string }) => {
      if (index.version === '1.0.0') {
        return createManifest({
          pluginId: 'toolset-a',
          version: '1.0.0',
          engines: { pluginServer: '>=1.0.0' },
          children: []
        });
      }
      if (index.version === '2.0.0') {
        return createManifest({
          pluginId: 'toolset-a',
          version: '2.0.0',
          engines: { pluginServer: '>=1.5.0' },
          children: [
            {
              id: 'only-in-v2',
              name: { en: 'Only in v2' },
              description: { en: 'v2 child' },
              icon: 'icon.svg'
            }
          ]
        });
      }
      return createManifest({
        pluginId: 'toolset-a',
        version: '3.0.0',
        engines: { pluginServer: '>=2.0.0' },
        children: []
      });
    });

    const { getToolDetails } = await import('../../../src/service/tool/data');
    const result = await getToolDetails({
      toolId: 'toolset-a/only-in-v2',
      client: { mode: 'versioned', serverVersion: '1.3.2' }
    });

    expect(result.tools).toEqual([]);
    expect(repoMocks.getToolManifest).toHaveBeenCalledTimes(2);
    expect(
      repoMocks.getToolManifest.mock.calls.map(([index]) => (index as { version: string }).version)
    ).toEqual(['1.0.0', '3.0.0']);
  });

  it('refreshes list by invalidating repo cache and guards download counts against stale inflight overwrite', async () => {
    let resolveFirstCounts!: (counts: Map<string, { downloadCount: number }>) => void;
    const firstCountsPromise = new Promise<Map<string, { downloadCount: number }>>((resolve) => {
      resolveFirstCounts = resolve;
    });
    let resolveSecondCounts!: (counts: Map<string, { downloadCount: number }>) => void;
    const secondCountsPromise = new Promise<Map<string, { downloadCount: number }>>((resolve) => {
      resolveSecondCounts = resolve;
    });

    const index = createIndex({ pluginId: 'tool-a', version: '1.0.0' });
    repoMocks.listCachedToolIndexes.mockResolvedValue([index]);
    repoMocks.getToolManifest.mockResolvedValue(
      createManifest({ pluginId: 'tool-a', version: '1.0.0' })
    );
    downloadMocks.getDownloadCounts
      .mockReturnValueOnce(firstCountsPromise)
      .mockReturnValueOnce(secondCountsPromise);

    const { getToolList, refreshToolList } = await import('../../../src/service/tool/data');
    await refreshToolList();
    expect(repoMocks.invalidateToolCache).toHaveBeenCalledTimes(1);

    const staleListPromise = getToolList({ client: { mode: 'all' } });
    // 等待第一批 listCachedToolIndexes resolve 并真正进入 getDownloadCounts 在途态后再触发 refreshToolList
    await vi.waitFor(() => {
      expect(downloadMocks.getDownloadCounts).toHaveBeenCalledTimes(1);
    });
    await refreshToolList();

    const freshListPromise = getToolList({ client: { mode: 'all' } });
    const dedupedFreshPromise = getToolList({ client: { mode: 'all' } });
    await vi.waitFor(() => {
      expect(downloadMocks.getDownloadCounts).toHaveBeenCalledTimes(2);
    });

    resolveFirstCounts(new Map([['tool-a', { downloadCount: 1 }]]));
    await staleListPromise;

    // 旧请求结束后不得解除新请求的在途锁，也不得写入陈旧计数
    const thirdDuringSecondInflight = getToolList({ client: { mode: 'all' } });
    resolveSecondCounts(new Map([['tool-a', { downloadCount: 99 }]]));

    const [freshList, dedupedList, thirdList] = await Promise.all([
      freshListPromise,
      dedupedFreshPromise,
      thirdDuringSecondInflight
    ]);
    expect(freshList[0]?.downloadCount).toBe(99);
    expect(dedupedList[0]?.downloadCount).toBe(99);
    expect(thirdList[0]?.downloadCount).toBe(99);
    expect(downloadMocks.getDownloadCounts).toHaveBeenCalledTimes(2);
  });

  it('recovers from stale cross-replica index cache when another replica deletes a version, while preserving genuine NotFound errors when index is unchanged', async () => {
    const indexA11 = createIndex({
      pluginId: 'plugin-a',
      version: '1.1.0',
      etag: 'etag-a11',
      publishId: 'pub-a11'
    });
    const indexA10 = createIndex({
      pluginId: 'plugin-a',
      version: '1.0.0',
      etag: 'etag-a10',
      publishId: 'pub-a10'
    });
    const indexC10 = createIndex({
      pluginId: 'plugin-c',
      version: '1.0.0',
      etag: 'etag-c10',
      publishId: 'pub-c10'
    });

    // 模拟副本甲缓存仍保留已被副本乙删除的 A@1.1.0，但 Mongo 权威索引仅剩 A@1.0.0 与 C@1.0.0
    const staleCachedIndexes = [indexA11, indexA10, indexC10];
    let authoritativeAIndexes = [indexA10];
    const notFoundErr = Object.assign(new Error('NoSuchKey: missing object'), {
      name: 'NoSuchKey',
      $metadata: { httpStatusCode: 404 }
    });

    repoMocks.listCachedToolIndexes.mockResolvedValue(staleCachedIndexes);
    repoMocks.listToolIndexes.mockImplementation(async (filter: { toolId?: string }) =>
      filter.toolId === 'plugin-a' ? authoritativeAIndexes : [indexC10]
    );
    repoMocks.getToolManifest.mockImplementation(
      async (index: { pluginId: string; version: string }) => {
        if (index.pluginId === 'plugin-a' && index.version === '1.1.0') {
          throw notFoundErr;
        }
        return createManifest({ pluginId: index.pluginId, version: index.version });
      }
    );
    downloadMocks.getDownloadCounts.mockResolvedValue(new Map());

    const { getToolList } = await import('../../../src/service/tool/data');

    for (const client of [
      { mode: 'versioned' as const, serverVersion: '1.3.2' },
      { mode: 'legacy' as const, serverVersion: '1.3.2' }
    ]) {
      const list = await getToolList({ client });
      expect(list.map((item) => `${item.toolId}@${item.version}`)).toEqual([
        'plugin-a@1.0.0',
        'plugin-c@1.0.0'
      ]);
      expect(repoMocks.invalidateToolCache).toHaveBeenCalledWith({
        pluginId: 'plugin-a',
        version: '1.1.0'
      });
    }

    // 权威索引未变（仍存在 A@1.1.0）但 S3 报 NoSuchKey -> 保留原错误上抛，不静默吞错
    authoritativeAIndexes = [indexA11, indexA10];
    await expect(
      getToolList({ client: { mode: 'versioned', serverVersion: '1.3.2' } })
    ).rejects.toThrow('NoSuchKey: missing object');

    // 存储桶故障（NoSuchBucket / HTTP 404）即使权威索引已变且旧版可读，也绝不能被当成对象缺失吞掉
    authoritativeAIndexes = [indexA10];
    const bucketErr = Object.assign(new Error('NoSuchBucket: bucket missing'), {
      name: 'NoSuchBucket',
      $metadata: { httpStatusCode: 404 }
    });
    repoMocks.getToolManifest.mockImplementation(
      async (index: { pluginId: string; version: string }) => {
        if (index.pluginId === 'plugin-a' && index.version === '1.1.0') {
          throw bucketErr;
        }
        return createManifest({ pluginId: index.pluginId, version: index.version });
      }
    );
    await expect(
      getToolList({ client: { mode: 'versioned', serverVersion: '1.3.2' } })
    ).rejects.toThrow('NoSuchBucket: bucket missing');
  });

  it('chunks 101+ parent plugins into bounded index queries and selects versions per batch', async () => {
    const parentIds = Array.from({ length: 101 }, (_, i) => `tool-${String(i).padStart(3, '0')}`);
    const allIndexes = parentIds.flatMap((pluginId) => [
      createIndex({ pluginId, version: '2.0.0', engines: { pluginServer: '>=2.0.0' } }),
      createIndex({ pluginId, version: '1.0.0', engines: { pluginServer: '>=1.0.0' } })
    ]);

    const queriedChunkSizes: number[] = [];
    repoMocks.listToolIndexes.mockImplementation(async (filter: { toolIds?: string[] }) => {
      queriedChunkSizes.push(filter.toolIds?.length ?? 0);
      return allIndexes.filter((item) => !filter.toolIds || filter.toolIds.includes(item.pluginId));
    });
    repoMocks.getToolManifest.mockImplementation(
      async (index: { pluginId: string; version: string }) =>
        createManifest({ pluginId: index.pluginId, version: index.version })
    );

    const { resolveToolDownloadTargets } = await import('../../../src/service/tool/data');
    const result = await resolveToolDownloadTargets({
      toolIds: parentIds,
      client: { mode: 'versioned', serverVersion: '1.3.2' }
    });

    expect(queriedChunkSizes).toEqual([100, 1]);
    expect(result.size).toBe(101);
    expect(result.get('tool-000')?.version).toBe('1.0.0');
    expect(result.get('tool-100')?.version).toBe('1.0.0');
  });
});
