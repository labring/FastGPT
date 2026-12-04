import { beforeEach, describe, expect, it, vi } from 'vitest';

const modelMocks = vi.hoisted(() => ({
  find: vi.fn(),
  findOne: vi.fn(),
  findOneAndDelete: vi.fn(),
  updateOne: vi.fn(),
  deleteOne: vi.fn()
}));

const lockModelMocks = vi.hoisted(() => ({
  findOneAndUpdate: vi.fn(),
  deleteOne: vi.fn()
}));

const s3Mocks = vi.hoisted(() => ({
  deleteObjectFromS3: vi.fn(),
  deleteObjectsByPrefixFromS3: vi.fn(),
  downloadBufferFromS3: vi.fn(),
  getPkgDownloadURLByKey: vi.fn((key: string) => `https://cdn.example.com/${key}`),
  getPkgFilename: vi.fn(({ pluginId, version, etag }) => `${pluginId}@${version}@${etag}.pkg`),
  getPkgObjectKey: vi.fn(({ source, pluginId, version, filename }) =>
    source && filename ? `pkgs/${source}/${filename}` : `pkgs/${pluginId}/${version}.pkg`
  ),
  getPluginAssetObjectKey: vi.fn(({ source, pluginId, version, etag, filePath }) =>
    [source ?? 'assets', pluginId, version, etag, ...filePath].join('/')
  ),
  getPluginAssetPrefix: vi.fn(({ source, pluginId, version, etag }) =>
    [source ?? 'assets', pluginId, version, etag].join('/')
  ),
  getPublicURLByKey: vi.fn((key: string) => `https://cdn.example.com/${key}`),
  getToolManifestObjectKey: vi.fn(({ source, pluginId, version }) =>
    source
      ? `marketplace/tools/${source}/${pluginId}/${version}.json`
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

vi.mock('../../../src/service/mongo/models/tool', () => ({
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

vi.mock('../../../src/service/mongo/models/versionLock', () => ({
  MongoMarketplaceVersionLock: lockModelMocks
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
  filename
}: {
  type?: 'tool' | 'moderation';
  pluginId?: string;
  version?: string;
  etag?: string;
  source?: string;
  filename?: string;
} = {}) => ({
  type,
  pluginId,
  version,
  etag,
  ...(source ? { source } : {}),
  ...(filename ? { filename } : {}),
  createTime: new Date('2024-01-01T00:00:00.000Z'),
  updateTime: new Date('2024-01-02T00:00:00.000Z')
});

const createManifest = (index = createIndex()) => ({
  ...index,
  tool: {
    type: 'tool',
    pluginId: index.pluginId,
    version: index.version,
    etag: index.etag,
    name: { en: index.pluginId },
    description: { en: `${index.pluginId} description` }
  },
  downloadObjectKey: `pkgs/${index.pluginId}/${index.version}.pkg`,
  downloadUrl: `https://cdn.example.com/${index.pluginId}/${index.version}.pkg`,
  readmeUrl: `https://cdn.example.com/${index.pluginId}/README.md`,
  filename: `${index.pluginId}@${index.version}@${index.etag}.pkg`,
  source: index.source ?? 'official',
  size: 10
});

const mockLean = (value: unknown) => ({ lean: vi.fn().mockResolvedValue(value) });

const setupInMemoryVersionLockStore = () => {
  const lockDocs = new Map<string, { _id: string; ownerToken: string; expiredTime: Date }>();

  const evalSet = (pipeline: unknown, nowMs: number) => {
    const out: Record<string, unknown> = {};
    if (!Array.isArray(pipeline) || pipeline.length === 0) return out;
    const first = pipeline[0];
    if (typeof first !== 'object' || first === null || !('$set' in first)) return out;
    const setStage: unknown = Reflect.get(first, '$set');
    if (typeof setStage !== 'object' || setStage === null) return out;
    for (const [k, v] of Object.entries(setStage as Record<string, unknown>)) {
      if (typeof v === 'object' && v !== null) {
        if ('$literal' in v) {
          out[k] = Reflect.get(v, '$literal');
          continue;
        }
        if ('$add' in v) {
          const operands: unknown = Reflect.get(v, '$add');
          if (
            Array.isArray(operands) &&
            operands[0] === '$$NOW' &&
            typeof operands[1] === 'number'
          ) {
            out[k] = new Date(nowMs + operands[1]);
            continue;
          }
        }
      }
      out[k] = v;
    }
    return out;
  };

  lockModelMocks.findOneAndUpdate.mockImplementation(
    (filter: Record<string, unknown>, pipeline: unknown, options?: { upsert?: boolean }) => ({
      lean: async () => {
        const nowMs = Date.now();
        const lockKey = typeof filter._id === 'string' ? filter._id : '';
        const existing = lockDocs.get(lockKey);
        const setValues = evalSet(pipeline, nowMs);

        if (typeof filter.ownerToken === 'string') {
          if (!existing || existing.ownerToken !== filter.ownerToken) return null;
          if (existing.expiredTime.getTime() <= nowMs) return null;
          const next = {
            ...existing,
            expiredTime:
              setValues.expiredTime instanceof Date ? setValues.expiredTime : existing.expiredTime
          };
          lockDocs.set(lockKey, next);
          return { ...next };
        }

        if ('$expr' in filter && !options?.upsert) {
          if (!existing || existing.expiredTime.getTime() > nowMs) return null;
          const next = {
            _id: lockKey,
            ownerToken: String(setValues.ownerToken ?? ''),
            expiredTime:
              setValues.expiredTime instanceof Date ? setValues.expiredTime : new Date(nowMs)
          };
          lockDocs.set(lockKey, next);
          return { ...next };
        }

        if (options?.upsert) {
          if (existing) {
            throw Object.assign(new Error('E11000 duplicate key error'), {
              code: 11000,
              codeName: 'DuplicateKey'
            });
          }
          const next = {
            _id: lockKey,
            ownerToken: String(setValues.ownerToken ?? ''),
            expiredTime:
              setValues.expiredTime instanceof Date ? setValues.expiredTime : new Date(nowMs)
          };
          lockDocs.set(lockKey, next);
          return { ...next };
        }

        return null;
      }
    })
  );

  lockModelMocks.deleteOne.mockImplementation(
    async (filter: { _id: string; ownerToken: string }) => {
      const existing = lockDocs.get(filter._id);
      if (existing && existing.ownerToken === filter.ownerToken) {
        lockDocs.delete(filter._id);
        return { deletedCount: 1 };
      }
      return { deletedCount: 0 };
    }
  );

  return lockDocs;
};

describe('PluginRepo', () => {
  beforeEach(() => {
    modelMocks.find.mockReset();
    modelMocks.findOne.mockReset();
    modelMocks.findOneAndDelete.mockReset();
    modelMocks.updateOne.mockReset();
    modelMocks.deleteOne.mockReset();
    lockModelMocks.findOneAndUpdate.mockReset();
    lockModelMocks.deleteOne.mockReset();
    setupInMemoryVersionLockStore();
    Object.values(s3Mocks).forEach((mock) => {
      if (typeof mock === 'function' && 'mockClear' in mock) {
        mock.mockClear();
      }
    });
    sdkMocks.parsePkg.mockReset();
    loggerMocks.warning.mockReset();
    loggerMocks.error.mockReset();
    Reflect.deleteProperty(globalThis, 'marketplacePluginManifestCache');
  });

  it('compares numeric versions segment by segment', async () => {
    const { compareVersions } = await import('../../../src/service/plugin/repo');

    expect(compareVersions('1.10.0', '1.2.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '1.0')).toBe(0);
    expect(compareVersions('1.0.0-alpha', '1.0.0')).toBeGreaterThan(0);
  });

  it('returns only latest version per tool when no toolId filter is provided', async () => {
    modelMocks.find.mockReturnValue(
      mockLean([
        createIndex({ pluginId: 'tool-a', version: '1.0.0', etag: 'a1' }),
        createIndex({ pluginId: 'tool-a', version: '2.0.0', etag: 'a2' }),
        createIndex({ pluginId: 'tool-b', version: '1.5.0', etag: 'b1' })
      ])
    );

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    const result = await new PluginRepo().listToolVersionIndexes();

    expect(result.map(({ pluginId, version }) => `${pluginId}@${version}`)).toEqual([
      'tool-a@2.0.0',
      'tool-b@1.5.0'
    ]);
    expect(modelMocks.find).toHaveBeenCalledWith({ type: 'tool' });
  });

  it('returns all versions for a specific tool', async () => {
    modelMocks.find.mockReturnValue(
      mockLean([
        createIndex({ pluginId: 'tool-a', version: '1.0.0' }),
        createIndex({ pluginId: 'tool-a', version: '2.0.0' })
      ])
    );

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    const result = await new PluginRepo().listToolVersionIndexes('tool-a');

    expect(result).toHaveLength(2);
    expect(modelMocks.find).toHaveBeenCalledWith({ type: 'tool', pluginId: 'tool-a' });
  });

  it('loads manifest JSON from storage and caches it by etag', async () => {
    const index = createIndex({ pluginId: 'tool-a', version: '1.0.0', etag: 'etag-1' });
    const manifest = createManifest(index);
    modelMocks.find.mockReturnValue(mockLean([index]));
    s3Mocks.downloadBufferFromS3.mockResolvedValue(Buffer.from(JSON.stringify(manifest)));

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    const repo = new PluginRepo();

    await expect(repo.listToolManifests()).resolves.toEqual([manifest]);
    await expect(repo.listToolManifests()).resolves.toEqual([manifest]);

    expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledTimes(1);
    expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledWith(
      'marketplace/tools/tool-a/1.0.0.json'
    );
  });

  it('falls back to parsing pkg when manifest etag is stale', async () => {
    const index = createIndex({ pluginId: 'tool-a', version: '1.0.0', etag: 'etag-new' });
    modelMocks.find.mockReturnValue(mockLean([index]));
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
    const [manifest] = await new PluginRepo().listToolManifests();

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

  it('publishes manifest index and deletes old assets when etag changes', async () => {
    const existing = createIndex({ pluginId: 'tool-a', version: '1.0.0', etag: 'old-etag' });
    const record = createManifest(
      createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'new-etag',
        source: 'official'
      })
    );
    modelMocks.findOne.mockReturnValue(mockLean(existing));
    modelMocks.updateOne.mockResolvedValue({ acknowledged: true });
    s3Mocks.uploadJsonToS3.mockResolvedValue(undefined);
    s3Mocks.deleteObjectsByPrefixFromS3.mockResolvedValue({ keys: [] });

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    await new PluginRepo().publishToolManifest(record);

    const indexFilter = {
      pluginId: 'tool-a',
      version: '1.0.0'
    };

    expect(modelMocks.findOne).toHaveBeenCalledWith(indexFilter);
    expect(s3Mocks.uploadJsonToS3).toHaveBeenCalledWith({
      objectKey: 'marketplace/tools/official/tool-a/1.0.0.json',
      data: {
        ...record,
        createTime: existing.createTime
      }
    });
    expect(modelMocks.updateOne).toHaveBeenCalledWith(
      {
        pluginId: 'tool-a',
        version: '1.0.0'
      },
      expect.objectContaining({
        $set: expect.objectContaining({ etag: 'new-etag', source: 'official' }),
        $setOnInsert: { createTime: existing.createTime }
      }),
      { strict: false, upsert: true }
    );
    expect(s3Mocks.deleteObjectsByPrefixFromS3).toHaveBeenCalledWith(
      'assets/tool-a/1.0.0/old-etag/'
    );
  });

  it('reports failed asset keys without failing a completed manifest publish', async () => {
    const existing = createIndex({ pluginId: 'tool-a', version: '1.0.0', etag: 'old-etag' });
    const record = createManifest(
      createIndex({ pluginId: 'tool-a', version: '1.0.0', etag: 'new-etag' })
    );
    modelMocks.findOne.mockReturnValue(mockLean(existing));
    modelMocks.updateOne.mockResolvedValue({ acknowledged: true });
    s3Mocks.uploadJsonToS3.mockResolvedValue(undefined);
    s3Mocks.deleteObjectsByPrefixFromS3.mockResolvedValue({
      keys: ['assets/tool-a/1.0.0/old-etag/failed.svg']
    });

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    await expect(new PluginRepo().publishToolManifest(record)).resolves.toBeUndefined();

    expect(loggerMocks.warning).toHaveBeenCalledWith(
      'Delete old marketplace tool assets partially failed',
      expect.objectContaining({
        failedKeys: ['assets/tool-a/1.0.0/old-etag/failed.svg']
      })
    );
  });

  it('rejects non-official manifests when the toolId already exists under another source', async () => {
    const record = createManifest(
      createIndex({
        pluginId: 'tool-a',
        version: '2.0.0',
        etag: 'new-etag',
        source: 'community'
      })
    );

    modelMocks.findOne
      .mockReturnValueOnce(mockLean(null))
      .mockReturnValueOnce(
        mockLean(createIndex({ pluginId: 'tool-a', version: '1.0.0', source: 'official' }))
      );

    const { PluginRepo } = await import('../../../src/service/plugin/repo');

    await expect(new PluginRepo().publishToolManifest(record)).rejects.toThrow(
      'Marketplace toolId already exists: tool-a'
    );

    expect(modelMocks.findOne).toHaveBeenNthCalledWith(2, {
      pluginId: 'tool-a',
      source: { $ne: 'community' }
    });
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
        source: 'community'
      })
    );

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

    await expect(new PluginRepo().publishToolManifest(record)).rejects.toThrow(
      'Marketplace toolId already exists: tool-a'
    );

    expect(modelMocks.findOne).toHaveBeenNthCalledWith(2, {
      pluginId: 'tool-a',
      source: { $ne: 'community' }
    });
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

  describe('publish and delete concurrency coordination', () => {
    const createDeferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const setupInMemoryStore = (initialDocs: Array<ReturnType<typeof createIndex>>) => {
      const mongoDocs = new Map<string, ReturnType<typeof createIndex>>();
      for (const doc of initialDocs) {
        mongoDocs.set(`${doc.pluginId}@${doc.version}`, { ...doc });
      }
      const s3Objects = new Map<string, string>();

      const matchesSource = (doc: ReturnType<typeof createIndex>, query: Record<string, any>) => {
        if (Array.isArray(query.$or)) {
          return query.$or.some((clause: Record<string, any>) => {
            if ('source' in clause) {
              if (clause.source === null) return doc.source === null;
              if (typeof clause.source === 'object' && '$exists' in clause.source) {
                return clause.source.$exists ? doc.source !== undefined : doc.source === undefined;
              }
              return doc.source === clause.source;
            }
            return false;
          });
        }
        if (query.source !== undefined) {
          if (typeof query.source === 'object' && '$ne' in query.source) {
            return doc.source !== query.source.$ne;
          }
          return doc.source === query.source;
        }
        return true;
      };

      const findMatching = (query: Record<string, any>) => {
        for (const doc of mongoDocs.values()) {
          if (query.type !== undefined && doc.type !== query.type) continue;
          if (query.pluginId !== undefined && doc.pluginId !== query.pluginId) continue;
          if (query.version !== undefined && doc.version !== query.version) continue;
          if (query.etag !== undefined && doc.etag !== query.etag) continue;
          if (!matchesSource(doc, query)) continue;
          return doc;
        }
        return null;
      };

      modelMocks.findOne.mockImplementation((query: Record<string, any>) =>
        mockLean(findMatching(query))
      );
      modelMocks.findOneAndDelete.mockImplementation((query: Record<string, any>) => {
        const matched = findMatching(query);
        if (matched) {
          mongoDocs.delete(`${matched.pluginId}@${matched.version}`);
        }
        return mockLean(matched);
      });
      modelMocks.updateOne.mockImplementation(
        async (filter: Record<string, any>, update: Record<string, any>) => {
          const key = `${filter.pluginId}@${filter.version}`;
          const existing = mongoDocs.get(key);
          const next = {
            ...(existing ?? {}),
            ...(update.$setOnInsert && !existing ? update.$setOnInsert : {}),
            ...(update.$set ?? {})
          } as ReturnType<typeof createIndex>;
          mongoDocs.set(key, next);
          return { acknowledged: true };
        }
      );

      s3Mocks.uploadJsonToS3.mockImplementation(
        async ({ objectKey, data }: { objectKey: string; data: unknown }) => {
          s3Objects.set(objectKey, JSON.stringify(data));
        }
      );
      s3Mocks.deleteObjectFromS3.mockImplementation(async (objectKey: string) => {
        s3Objects.delete(objectKey);
      });
      s3Mocks.deleteObjectsByPrefixFromS3.mockImplementation(async (prefix: string) => {
        for (const key of Array.from(s3Objects.keys())) {
          if (key.startsWith(prefix)) {
            s3Objects.delete(key);
          }
        }
        return { keys: [] };
      });

      return { mongoDocs, s3Objects };
    };

    it('serializes same-ETag re-upload and overlapping delete across two independent module instances (upload first)', async () => {
      const initial = createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'etag-same',
        source: 'official',
        filename: 'tool-a@1.0.0@etag-same.pkg'
      });
      const manifest = createManifest(initial);
      const { mongoDocs, s3Objects } = setupInMemoryStore([initial]);

      const manifestKey = 'marketplace/tools/official/tool-a/1.0.0.json';
      const pkgKey = 'pkgs/official/tool-a@1.0.0@etag-same.pkg';
      const assetKey = 'official/tool-a/1.0.0/etag-same/README.md';
      s3Objects.set(manifestKey, JSON.stringify(manifest));
      s3Objects.set(pkgKey, 'old-pkg');
      s3Objects.set(assetKey, 'old-readme');

      const manifestWritten = createDeferred();
      const releasePublish = createDeferred();
      s3Mocks.uploadJsonToS3.mockImplementationOnce(
        async ({ objectKey, data }: { objectKey: string; data: unknown }) => {
          s3Objects.set(objectKey, JSON.stringify(data));
          manifestWritten.resolve();
          await releasePublish.promise;
        }
      );

      // 通过 vi.resetModules() 构造两个无任何进程内共享状态的独立写入者，仅通过共享 Mongo 锁集合互斥。
      vi.resetModules();
      const { PluginRepo: PluginRepoA } = await import('../../../src/service/plugin/repo');
      vi.resetModules();
      const { PluginRepo: PluginRepoB } = await import('../../../src/service/plugin/repo');
      expect(PluginRepoA).not.toBe(PluginRepoB);

      const writerA = new PluginRepoA();
      const writerB = new PluginRepoB();

      const uploadPromise = writerA.publishToolVersion({
        pluginId: 'tool-a',
        version: '1.0.0',
        uploadObjects: async () => {
          s3Objects.set(pkgKey, 'reuploaded-pkg');
          s3Objects.set(assetKey, 'reuploaded-readme');
        },
        createRecord: () => manifest
      });

      await manifestWritten.promise;

      let deleteFinished = false;
      const deletePromise = writerB
        .deleteToolVersion({
          pluginId: 'tool-a',
          version: '1.0.0',
          source: 'official',
          etag: 'etag-same'
        })
        .then((res) => {
          deleteFinished = true;
          return res;
        });

      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(deleteFinished).toBe(false);
      // 删除必须等待发布完成，不能在发布提交索引前就删掉刚写入的 Manifest。
      expect(s3Objects.has(manifestKey)).toBe(true);
      expect(s3Objects.has(pkgKey)).toBe(true);

      releasePublish.resolve();
      await Promise.all([uploadPromise, deletePromise]);

      // 最终状态完全一致：索引与对象均已被串行后的删除清理干净，无悬空索引。
      expect(mongoDocs.has('tool-a@1.0.0')).toBe(false);
      expect(s3Objects.has(manifestKey)).toBe(false);
      expect(s3Objects.has(pkgKey)).toBe(false);
      expect(s3Objects.has(assetKey)).toBe(false);
    });

    it('serializes delete and overlapping same-ETag re-upload across two independent module instances (delete first)', async () => {
      const initial = createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'etag-same',
        source: 'official',
        filename: 'tool-a@1.0.0@etag-same.pkg'
      });
      const manifest = createManifest(initial);
      const { mongoDocs, s3Objects } = setupInMemoryStore([initial]);

      const manifestKey = 'marketplace/tools/official/tool-a/1.0.0.json';
      const pkgKey = 'pkgs/official/tool-a@1.0.0@etag-same.pkg';
      const assetKey = 'official/tool-a/1.0.0/etag-same/README.md';
      s3Objects.set(manifestKey, JSON.stringify(manifest));
      s3Objects.set(pkgKey, 'old-pkg');
      s3Objects.set(assetKey, 'old-readme');

      const deleteInProgress = createDeferred();
      const releaseDelete = createDeferred();
      s3Mocks.deleteObjectFromS3.mockImplementationOnce(async (objectKey: string) => {
        deleteInProgress.resolve();
        await releaseDelete.promise;
        s3Objects.delete(objectKey);
      });

      vi.resetModules();
      const { PluginRepo: PluginRepoA } = await import('../../../src/service/plugin/repo');
      vi.resetModules();
      const { PluginRepo: PluginRepoB } = await import('../../../src/service/plugin/repo');
      expect(PluginRepoA).not.toBe(PluginRepoB);

      const writerA = new PluginRepoA();
      const writerB = new PluginRepoB();

      const deletePromise = writerA.deleteToolVersion({
        pluginId: 'tool-a',
        version: '1.0.0',
        source: 'official',
        etag: 'etag-same'
      });

      await deleteInProgress.promise;

      let uploadStarted = false;
      const uploadPromise = writerB.publishToolVersion({
        pluginId: 'tool-a',
        version: '1.0.0',
        uploadObjects: async () => {
          uploadStarted = true;
          s3Objects.set(pkgKey, 'reuploaded-pkg');
          s3Objects.set(assetKey, 'reuploaded-readme');
        },
        createRecord: () => manifest
      });

      try {
        await new Promise((resolve) => setTimeout(resolve, 80));
        // 锁尚未释放，重传不得在删除清理完成前提前写包。
        expect(uploadStarted).toBe(false);
        expect(s3Objects.get(pkgKey)).not.toBe('reuploaded-pkg');
      } finally {
        releaseDelete.resolve();
      }
      await Promise.all([deletePromise, uploadPromise]);

      // 删除先完成清理，随后重传写入对象并提交索引：最终索引与全部 S3 对象均完整存在。
      expect(mongoDocs.get('tool-a@1.0.0')?.etag).toBe('etag-same');
      expect(s3Objects.has(manifestKey)).toBe(true);
      expect(s3Objects.get(pkgKey)).toBe('reuploaded-pkg');
      expect(s3Objects.get(assetKey)).toBe('reuploaded-readme');
    });

    it('rejects stale-ETag delete with 409 after concurrent new-ETag republish completes', async () => {
      const initial = createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'etag-old',
        source: 'official',
        filename: 'tool-a@1.0.0@etag-old.pkg'
      });
      const updated = createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'etag-new',
        source: 'official',
        filename: 'tool-a@1.0.0@etag-new.pkg'
      });
      const updatedManifest = createManifest(updated);
      const { mongoDocs, s3Objects } = setupInMemoryStore([initial]);

      const manifestKey = 'marketplace/tools/official/tool-a/1.0.0.json';
      const oldAssetKey = 'official/tool-a/1.0.0/etag-old/README.md';
      const newPkgKey = 'pkgs/official/tool-a@1.0.0@etag-new.pkg';
      const newAssetKey = 'official/tool-a/1.0.0/etag-new/README.md';
      s3Objects.set(manifestKey, JSON.stringify(createManifest(initial)));
      s3Objects.set(oldAssetKey, 'old-readme');

      const manifestWritten = createDeferred();
      const releasePublish = createDeferred();
      s3Mocks.uploadJsonToS3.mockImplementationOnce(
        async ({ objectKey, data }: { objectKey: string; data: unknown }) => {
          s3Objects.set(objectKey, JSON.stringify(data));
          manifestWritten.resolve();
          await releasePublish.promise;
        }
      );

      const { MarketplaceDeleteConflictError, PluginRepo } =
        await import('../../../src/service/plugin/repo');
      const repo = new PluginRepo();

      const publishPromise = repo.publishToolVersion({
        pluginId: 'tool-a',
        version: '1.0.0',
        uploadObjects: async () => {
          s3Objects.set(newPkgKey, 'new-pkg');
          s3Objects.set(newAssetKey, 'new-readme');
        },
        createRecord: () => updatedManifest
      });

      await manifestWritten.promise;

      const staleDeletePromise = repo.deleteToolVersion({
        pluginId: 'tool-a',
        version: '1.0.0',
        source: 'official',
        etag: 'etag-old'
      });

      releasePublish.resolve();

      await publishPromise;
      await expect(staleDeletePromise).rejects.toThrow(MarketplaceDeleteConflictError);

      expect(mongoDocs.get('tool-a@1.0.0')?.etag).toBe('etag-new');
      expect(s3Objects.has(manifestKey)).toBe(true);
      expect(JSON.parse(s3Objects.get(manifestKey) ?? '{}').etag).toBe('etag-new');
      expect(s3Objects.get(newPkgKey)).toBe('new-pkg');
      expect(s3Objects.get(newAssetKey)).toBe('new-readme');
      expect(s3Objects.has(oldAssetKey)).toBe(false);
    });

    it('releases the version lock when publish fails so subsequent operations proceed', async () => {
      const initial = createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'etag-1',
        source: 'official',
        filename: 'tool-a@1.0.0@etag-1.pkg'
      });
      const { mongoDocs } = setupInMemoryStore([initial]);
      s3Mocks.uploadJsonToS3.mockRejectedValueOnce(new Error('S3 upload failed'));

      const { PluginRepo } = await import('../../../src/service/plugin/repo');
      const repo = new PluginRepo();

      await expect(repo.publishToolManifest(createManifest(initial))).rejects.toThrow(
        'S3 upload failed'
      );

      await expect(
        repo.deleteToolVersion({
          pluginId: 'tool-a',
          version: '1.0.0',
          source: 'official',
          etag: 'etag-1'
        })
      ).resolves.toEqual({
        pluginId: 'tool-a',
        version: '1.0.0',
        source: 'official'
      });
      expect(mongoDocs.has('tool-a@1.0.0')).toBe(false);
    });
  });
});
