import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';

const modelMocks = vi.hoisted(() => ({
  find: vi.fn(),
  findOne: vi.fn(),
  findOneAndDelete: vi.fn(),
  updateOne: vi.fn(),
  deleteOne: vi.fn()
}));

const cleanupModelMocks = vi.hoisted(() => ({
  updateOne: vi.fn(),
  findOneAndUpdate: vi.fn(),
  deleteOne: vi.fn()
}));

const s3Mocks = vi.hoisted(() => ({
  deleteObjectFromS3: vi.fn(),
  deleteObjectsByPrefixFromS3: vi.fn(),
  downloadBufferFromS3: vi.fn(),
  getPkgDownloadURLByKey: vi.fn((key: string) => `https://cdn.example.com/${key}`),
  getPkgFilename: vi.fn(({ pluginId, version, etag }) => `${pluginId}@${version}@${etag}.pkg`),
  getPkgObjectKey: vi.fn(({ source, pluginId, version, filename, publishId }) =>
    publishId
      ? source && filename
        ? `pkgs/${source}/${publishId}/${filename}`
        : `pkgs/${pluginId}/${publishId}/${version}.pkg`
      : source && filename
        ? `pkgs/${source}/${filename}`
        : `pkgs/${pluginId}/${version}.pkg`
  ),
  getPluginAssetObjectKey: vi.fn(({ source, pluginId, version, etag, publishId, filePath }) =>
    publishId
      ? [
          source ?? 'system',
          'plugin',
          'revisions',
          publishId,
          pluginId,
          version,
          etag,
          ...filePath
        ].join('/')
      : [source ?? 'assets', pluginId, version, etag, ...filePath].join('/')
  ),
  getPluginAssetPrefix: vi.fn(({ source, pluginId, version, etag, publishId }) =>
    publishId
      ? [source ?? 'system', 'plugin', 'revisions', publishId, pluginId, version, etag].join('/')
      : [source ?? 'assets', pluginId, version, etag].join('/')
  ),
  getPublicURLByKey: vi.fn((key: string) => `https://cdn.example.com/${key}`),
  getToolManifestObjectKey: vi.fn(({ source, pluginId, version, publishId }) =>
    source
      ? publishId
        ? `marketplace/tools/${source}/${pluginId}/${version}/${publishId}.json`
        : `marketplace/tools/${source}/${pluginId}/${version}.json`
      : publishId
        ? `marketplace/tools/${pluginId}/${version}/${publishId}.json`
        : `marketplace/tools/${pluginId}/${version}.json`
  ),
  uploadJsonToS3: vi.fn()
}));

const sdkMocks = vi.hoisted(() => ({
  parsePkg: vi.fn()
}));

const loggerMocks = vi.hoisted(() => ({
  warning: vi.fn(),
  error: vi.fn()
}));

vi.mock('../../../src/service/plugin/versionLock', () => ({
  withMarketplaceVersionLock: vi.fn(
    async (
      _key: unknown,
      fn: (lease: {
        assertLeaseValid: () => void;
        assertLeaseHeld: () => Promise<void>;
      }) => Promise<unknown>
    ) =>
      fn({
        assertLeaseValid: vi.fn(),
        assertLeaseHeld: vi.fn().mockResolvedValue(undefined)
      })
  )
}));

vi.mock('../../../src/service/mongo/models/tool', () => ({
  MarketplacePendingCleanupRevisionZodSchema: {
    safeParse: (value: any) => ({ success: true, data: value })
  },
  MarketplaceToolIndexZodSchema: {
    parse: (value: any) => ({
      ...value,
      createTime: new Date(value.createTime),
      updateTime: new Date(value.updateTime)
    })
  },
  MarketplaceToolManifestZodSchema: {
    parse: (value: any) => ({
      ...value,
      createTime: new Date(value.createTime),
      updateTime: new Date(value.updateTime)
    })
  },
  MongoMarketplaceTool: modelMocks
}));

vi.mock('../../../src/service/mongo/models/revisionCleanup', () => ({
  MongoMarketplaceRevisionCleanup: cleanupModelMocks,
  getMarketplaceRevisionCleanupKey: ({
    pluginId,
    version,
    etag,
    source,
    filename,
    publishId
  }: {
    pluginId: string;
    version: string;
    etag: string;
    source?: string;
    filename?: string;
    publishId?: string;
  }) => JSON.stringify([pluginId, version, etag, source ?? '', filename ?? '', publishId ?? '']),
  MarketplaceRevisionCleanupZodSchema: {
    parse: (value: any) => value
  }
}));

vi.mock('../../../src/service/s3', () => s3Mocks);

vi.mock('@fastgpt/global/sdk/fastgpt-plugin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/global/sdk/fastgpt-plugin')>()),
  ...sdkMocks
}));

vi.mock('../../../src/service/logger', () => ({
  LogCategories: {
    MODULE: {
      API: 'api'
    }
  },
  getLogger: () => loggerMocks
}));

const createIndex = ({
  type = 'tool',
  pluginId = 'tool-a',
  version = '1.0.0',
  etag = `etag-${version}`,
  source,
  filename,
  publishId
}: {
  type?: MarketplacePluginType;
  pluginId?: string;
  version?: string;
  etag?: string;
  source?: string;
  filename?: string;
  publishId?: string;
} = {}) => ({
  type,
  pluginId,
  version,
  etag,
  ...(source ? { source } : {}),
  ...(filename ? { filename } : {}),
  ...(publishId ? { publishId } : {}),
  createTime: new Date('2024-01-01T00:00:00.000Z'),
  updateTime: new Date('2024-01-02T00:00:00.000Z')
});

const createManifest = (index = createIndex(), publishId = index.publishId ?? 'pub-default') => {
  const source = index.source ?? 'official';
  const filename = index.filename ?? `${index.pluginId}@${index.version}@${index.etag}.pkg`;
  const downloadObjectKey = publishId
    ? `pkgs/${source}/${publishId}/${filename}`
    : `pkgs/${index.pluginId}/${index.version}.pkg`;
  return {
    ...index,
    publishId,
    tool: {
      type: index.type,
      pluginId: index.pluginId,
      version: index.version,
      etag: index.etag,
      name: { en: index.pluginId },
      description: { en: `${index.pluginId} description` }
    },
    downloadObjectKey,
    downloadUrl: `https://cdn.example.com/${downloadObjectKey}`,
    readmeUrl: `https://cdn.example.com/${index.pluginId}/README.md`,
    filename,
    source,
    size: 10
  };
};

const mockLean = (value: unknown) => ({
  lean: vi.fn().mockResolvedValue(value),
  limit: vi.fn().mockReturnValue({
    lean: vi.fn().mockResolvedValue(value)
  })
});

describe('PluginRepo', () => {
  beforeEach(() => {
    modelMocks.find.mockReset();
    modelMocks.find.mockImplementation(() => mockLean([]));
    modelMocks.findOne.mockReset();
    modelMocks.findOneAndDelete.mockReset();
    modelMocks.updateOne.mockReset();
    modelMocks.deleteOne.mockReset();
    cleanupModelMocks.updateOne.mockReset();
    cleanupModelMocks.updateOne.mockResolvedValue({ acknowledged: true });
    cleanupModelMocks.findOneAndUpdate.mockReset();
    cleanupModelMocks.findOneAndUpdate.mockReturnValue(mockLean(null));
    cleanupModelMocks.deleteOne.mockReset();
    cleanupModelMocks.deleteOne.mockResolvedValue({ deletedCount: 1 });
    Object.values(s3Mocks).forEach((mock) => {
      if (typeof mock === 'function' && 'mockClear' in mock) {
        mock.mockClear();
      }
    });
    sdkMocks.parsePkg.mockReset();
    loggerMocks.warning.mockReset();
    loggerMocks.error.mockReset();
    Reflect.deleteProperty(globalThis, 'marketplacePluginManifestCache');
    Reflect.deleteProperty(globalThis, 'marketplacePluginIndexCache');
    if (globalThis.marketplaceSupersededRevisionCleanupSweeper) {
      clearInterval(globalThis.marketplaceSupersededRevisionCleanupSweeper);
      Reflect.deleteProperty(globalThis, 'marketplaceSupersededRevisionCleanupSweeper');
    }
  });

  it('compares numeric versions segment by segment', async () => {
    const { compareVersions } = await import('../../../src/service/plugin/repo');

    expect(compareVersions('1.10.0', '1.2.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '1.0')).toBe(0);
    expect(compareVersions('1.0.0-alpha', '1.0.0')).toBeGreaterThan(0);
  });

  it('queries tool indexes by type, single toolId, or chunked toolIds and caches full index lists', async () => {
    const indexes = [
      createIndex({ pluginId: 'tool-a', version: '1.0.0', etag: 'a1' }),
      createIndex({ pluginId: 'tool-a', version: '2.0.0', etag: 'a2' }),
      createIndex({ pluginId: 'tool-b', version: '1.5.0', etag: 'b1' })
    ];
    modelMocks.find.mockReturnValue(mockLean(indexes));

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    const repo = new PluginRepo();

    await expect(repo.listCachedToolIndexes('tool')).resolves.toHaveLength(3);
    await expect(repo.listCachedToolIndexes('tool')).resolves.toHaveLength(3);
    expect(modelMocks.find).toHaveBeenCalledTimes(1);
    expect(modelMocks.find).toHaveBeenCalledWith({ type: 'tool' });

    repo.invalidateToolCache();
    await repo.listCachedToolIndexes('tool');
    expect(modelMocks.find).toHaveBeenCalledTimes(2);

    modelMocks.find.mockClear();
    modelMocks.find.mockReturnValue(mockLean([indexes[0], indexes[1]]));
    const singleResult = await repo.listToolIndexes({ toolId: 'tool-a' });
    expect(singleResult).toHaveLength(2);
    expect(modelMocks.find).toHaveBeenCalledWith({ type: 'tool', pluginId: 'tool-a' });

    modelMocks.find.mockClear();
    modelMocks.find.mockReturnValue(mockLean([indexes[0], indexes[2]]));
    const batchResult = await repo.listToolIndexes({ toolIds: ['tool-a', 'tool-b', 'tool-a'] });
    expect(batchResult).toHaveLength(2);
    expect(modelMocks.find).toHaveBeenCalledWith({
      type: 'tool',
      pluginId: { $in: ['tool-a', 'tool-b'] }
    });
  });

  it('loads manifest JSON from storage and caches it by etag', async () => {
    const index = createIndex({ pluginId: 'tool-a', version: '1.0.0', etag: 'etag-1' });
    const manifest = createManifest(index);
    s3Mocks.downloadBufferFromS3.mockResolvedValue(Buffer.from(JSON.stringify(manifest)));

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    const repo = new PluginRepo();

    await expect(repo.getToolManifest(index)).resolves.toEqual(manifest);
    await expect(repo.getToolManifest(index)).resolves.toEqual(manifest);

    expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledTimes(1);
    expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledWith(
      'marketplace/tools/tool-a/1.0.0.json'
    );
  });

  it('falls back to parsing pkg when manifest etag is stale', async () => {
    const index = createIndex({ pluginId: 'tool-a', version: '1.0.0', etag: 'etag-new' });
    s3Mocks.downloadBufferFromS3
      .mockResolvedValueOnce(Buffer.from(JSON.stringify(createManifest({ ...index, etag: 'old' }))))
      .mockResolvedValueOnce(Buffer.from('pkg-buffer'));
    sdkMocks.parsePkg.mockResolvedValue([
      {
        info: {
          type: 'tool',
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-new',
          readmeUrl: 'https://cdn.example.com/tool-a/README.md'
        }
      },
      null
    ]);

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    const manifest = await new PluginRepo().getToolManifest(index);

    expect(manifest).toMatchObject({
      pluginId: 'tool-a',
      version: '1.0.0',
      etag: 'etag-new',
      downloadObjectKey: 'pkgs/tool-a/1.0.0.pkg',
      filename: 'tool-a@1.0.0@etag-new.pkg'
    });
    expect(sdkMocks.parsePkg).toHaveBeenCalledWith({
      input: Buffer.from('pkg-buffer'),
      getAccessURL: expect.any(Function)
    });
  });

  it('rejects non-official manifests when the toolId already exists under another source', async () => {
    const record = createManifest(
      createIndex({
        pluginId: 'tool-a',
        version: '2.0.0',
        etag: 'new-etag',
        source: 'community',
        publishId: 'pub-3'
      })
    );
    const uploadObjects = vi.fn();

    modelMocks.findOne
      .mockReturnValueOnce(mockLean(null))
      .mockReturnValueOnce(
        mockLean(createIndex({ pluginId: 'tool-a', version: '1.0.0', source: 'official' }))
      );

    const { PluginRepo } = await import('../../../src/service/plugin/repo');

    await expect(new PluginRepo().publishToolVersion({ record, uploadObjects })).rejects.toThrow(
      'Marketplace toolId already exists: tool-a'
    );

    expect(modelMocks.findOne).toHaveBeenNthCalledWith(2, {
      pluginId: 'tool-a',
      source: { $ne: 'community' }
    });
    expect(uploadObjects).not.toHaveBeenCalled();
    expect(s3Mocks.uploadJsonToS3).not.toHaveBeenCalled();
    expect(modelMocks.updateOne).not.toHaveBeenCalled();
  });

  it('rejects non-official moderation manifests when the pluginId already exists under another source', async () => {
    const record = createManifest(
      createIndex({
        type: 'moderation',
        pluginId: 'tool-a',
        version: '2.0.0',
        etag: 'new-etag',
        source: 'community',
        publishId: 'pub-4'
      })
    );
    const uploadObjects = vi.fn();

    modelMocks.findOne.mockReturnValueOnce(mockLean(null)).mockReturnValueOnce(
      mockLean(
        createIndex({
          type: 'moderation',
          pluginId: 'tool-a',
          version: '1.0.0',
          source: 'official'
        })
      )
    );

    const { PluginRepo } = await import('../../../src/service/plugin/repo');

    await expect(new PluginRepo().publishToolVersion({ record, uploadObjects })).rejects.toThrow(
      'Marketplace toolId already exists: tool-a'
    );

    expect(modelMocks.findOne).toHaveBeenNthCalledWith(2, {
      pluginId: 'tool-a',
      source: { $ne: 'community' }
    });
    expect(uploadObjects).not.toHaveBeenCalled();
    expect(s3Mocks.uploadJsonToS3).not.toHaveBeenCalled();
    expect(modelMocks.updateOne).not.toHaveBeenCalled();
  });

  it('deletes a tool version record, manifest, pkg and assets atomically by source and optional etag', async () => {
    const index = createIndex({
      pluginId: 'tool-a',
      version: '1.0.0',
      etag: 'etag-1',
      source: 'official',
      filename: 'tool-a@1.0.0@etag-1.pkg'
    });
    modelMocks.findOneAndDelete.mockReturnValue(mockLean(index));
    s3Mocks.deleteObjectFromS3.mockResolvedValue(undefined);
    s3Mocks.deleteObjectsByPrefixFromS3.mockResolvedValue({ keys: [] });

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    const repo = new PluginRepo();
    const result = await repo.deleteToolVersion({
      pluginId: 'tool-a',
      version: '1.0.0',
      source: 'official',
      etag: 'etag-1'
    });

    expect(modelMocks.findOneAndDelete).toHaveBeenCalledWith({
      type: 'tool',
      pluginId: 'tool-a',
      version: '1.0.0',
      etag: 'etag-1',
      $or: [{ source: 'official' }, { source: { $exists: false } }, { source: null }]
    });
    expect(modelMocks.findOne).not.toHaveBeenCalled();
    expect(modelMocks.deleteOne).not.toHaveBeenCalled();
    expect(s3Mocks.deleteObjectFromS3).toHaveBeenCalledWith(
      'marketplace/tools/official/tool-a/1.0.0.json'
    );
    expect(s3Mocks.deleteObjectFromS3).toHaveBeenCalledWith(
      'pkgs/official/tool-a@1.0.0@etag-1.pkg'
    );
    expect(s3Mocks.deleteObjectsByPrefixFromS3).toHaveBeenCalledWith(
      'official/tool-a/1.0.0/etag-1/'
    );
    expect(result).toEqual({
      pluginId: 'tool-a',
      version: '1.0.0',
      source: 'official'
    });
  });

  it('throws MarketplaceDeleteConflictError and skips S3 deletion when etag no longer matches', async () => {
    const republished = createIndex({
      pluginId: 'tool-a',
      version: '1.0.0',
      etag: 'etag-new',
      source: 'official'
    });
    modelMocks.findOneAndDelete.mockReturnValue(mockLean(null));
    modelMocks.findOne.mockReturnValue(mockLean(republished));

    const { MarketplaceDeleteConflictError, PluginRepo } =
      await import('../../../src/service/plugin/repo');

    await expect(
      new PluginRepo().deleteToolVersion({
        pluginId: 'tool-a',
        version: '1.0.0',
        source: 'official',
        etag: 'etag-stale'
      })
    ).rejects.toThrow(MarketplaceDeleteConflictError);

    expect(modelMocks.findOneAndDelete).toHaveBeenCalledWith({
      type: 'tool',
      pluginId: 'tool-a',
      version: '1.0.0',
      etag: 'etag-stale',
      $or: [{ source: 'official' }, { source: { $exists: false } }, { source: null }]
    });
    expect(modelMocks.findOne).toHaveBeenCalledWith({
      type: 'tool',
      pluginId: 'tool-a',
      version: '1.0.0',
      $or: [{ source: 'official' }, { source: { $exists: false } }, { source: null }]
    });
    expect(s3Mocks.deleteObjectFromS3).not.toHaveBeenCalled();
    expect(s3Mocks.deleteObjectsByPrefixFromS3).not.toHaveBeenCalled();
  });

  it('rejects deleting a missing tool version before touching storage', async () => {
    modelMocks.findOneAndDelete.mockReturnValue(mockLean(null));
    modelMocks.findOne.mockReturnValue(mockLean(null));

    const { PluginRepo } = await import('../../../src/service/plugin/repo');

    await expect(
      new PluginRepo().deleteToolVersion({
        pluginId: 'tool-a',
        version: '9.9.9',
        source: 'official',
        etag: 'etag-missing'
      })
    ).rejects.toThrow('Marketplace tool not found: tool-a@9.9.9');

    expect(modelMocks.deleteOne).not.toHaveBeenCalled();
    expect(s3Mocks.deleteObjectFromS3).not.toHaveBeenCalled();
    expect(s3Mocks.deleteObjectsByPrefixFromS3).not.toHaveBeenCalled();
  });

  it('uses legacy asset prefix when deleting an official record without source or etag', async () => {
    const index = createIndex({
      pluginId: 'tool-a',
      version: '1.0.0',
      etag: 'etag-1'
    });
    modelMocks.findOneAndDelete.mockReturnValue(mockLean(index));
    s3Mocks.deleteObjectFromS3.mockResolvedValue(undefined);
    s3Mocks.deleteObjectsByPrefixFromS3.mockResolvedValue({ keys: [] });

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    await new PluginRepo().deleteToolVersion({
      pluginId: 'tool-a',
      version: '1.0.0',
      source: 'official'
    });

    expect(modelMocks.findOneAndDelete).toHaveBeenCalledWith({
      type: 'tool',
      pluginId: 'tool-a',
      version: '1.0.0',
      $or: [{ source: 'official' }, { source: { $exists: false } }, { source: null }]
    });
    expect(s3Mocks.deleteObjectFromS3).toHaveBeenCalledWith('marketplace/tools/tool-a/1.0.0.json');
    expect(s3Mocks.deleteObjectsByPrefixFromS3).toHaveBeenCalledWith('assets/tool-a/1.0.0/etag-1/');
  });

  it('lists indexes across both tool and moderation types via listAllToolIndexes', async () => {
    modelMocks.find.mockReturnValue(
      mockLean([
        createIndex({ type: 'tool', pluginId: 'tool-a', version: '1.0.0' }),
        createIndex({ type: 'moderation', pluginId: 'mod-a', version: '1.0.0' })
      ])
    );

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    const result = await new PluginRepo().listAllToolIndexes();

    expect(modelMocks.find).toHaveBeenCalledWith({});
    expect(result.map((item) => `${item.type}:${item.pluginId}`)).toEqual([
      'tool:tool-a',
      'moderation:mod-a'
    ]);
  });

  it('does not write stale inflight index results back to cache after concurrent invalidateToolCache', async () => {
    let resolveFirst!: (rows: unknown[]) => void;
    const firstPromise = new Promise<unknown[]>((resolve) => {
      resolveFirst = resolve;
    });

    modelMocks.find
      .mockReturnValueOnce({ lean: vi.fn(() => firstPromise) })
      .mockReturnValueOnce(
        mockLean([createIndex({ type: 'tool', pluginId: 'tool-fresh', version: '2.0.0' })])
      );

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    const repo = new PluginRepo();
    repo.invalidateToolCache();

    const staleCall = repo.listCachedToolIndexes('tool');
    repo.invalidateToolCache();

    const freshCall = repo.listCachedToolIndexes('tool');
    const freshResult = await freshCall;
    expect(freshResult.map((item) => item.pluginId)).toEqual(['tool-fresh']);

    resolveFirst([createIndex({ type: 'tool', pluginId: 'tool-stale', version: '1.0.0' })]);
    await staleCall;

    const cachedAfterStale = await repo.listCachedToolIndexes('tool');
    expect(cachedAfterStale.map((item) => item.pluginId)).toEqual(['tool-fresh']);
    expect(modelMocks.find).toHaveBeenCalledTimes(2);
  });
});
