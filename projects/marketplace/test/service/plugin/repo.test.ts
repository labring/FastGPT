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

vi.mock('../../../src/service/mongo/models/tool', () => ({
  MarketplacePendingCleanupRevisionZodSchema: {
    safeParse: (value: any) => {
      if (
        typeof value !== 'object' ||
        value === null ||
        typeof value.pluginId !== 'string' ||
        typeof value.version !== 'string' ||
        typeof value.etag !== 'string' ||
        !value.deleteAfter
      ) {
        return { success: false, error: new Error('Invalid pending cleanup revision') };
      }
      return {
        success: true,
        data: {
          pluginId: value.pluginId,
          version: value.version,
          etag: value.etag,
          source: value.source ?? undefined,
          filename: value.filename || undefined,
          publishId: value.publishId || undefined,
          deleteAfter: new Date(value.deleteAfter)
        }
      };
    }
  },
  MarketplaceToolIndexZodSchema: {
    parse: (value: any) => {
      const rest = { ...value };
      delete rest.pendingCleanupRevisions;
      return {
        ...rest,
        createTime: new Date(value.createTime),
        updateTime: new Date(value.updateTime)
      };
    }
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
    parse: (value: any) => ({
      ...value,
      source: value.source ?? undefined,
      filename: value.filename || undefined,
      publishId: value.publishId || undefined,
      deleteAfter: new Date(value.deleteAfter),
      claimedUntil: value.claimedUntil ? new Date(value.claimedUntil) : undefined,
      claimToken: value.claimToken || undefined,
      createTime: new Date(value.createTime)
    })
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
  type?: 'tool' | 'moderation';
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

type InMemoryRevisionCleanupDoc = {
  _id: string;
  pluginId: string;
  version: string;
  etag: string;
  source?: string;
  filename?: string;
  publishId?: string;
  deleteAfter: Date;
  claimedUntil?: Date;
  claimToken?: string;
  createTime: Date;
};

const setupInMemoryRevisionCleanupStore = () => {
  const cleanupDocs = new Map<string, InMemoryRevisionCleanupDoc>();

  const evalExpr = (
    expr: unknown,
    existing: Record<string, unknown> | undefined,
    nowMs: number
  ): unknown => {
    if (expr === '$$REMOVE') return '$$REMOVE';
    if (expr === '$$NOW') return new Date(nowMs);
    if (typeof expr === 'string' && expr.startsWith('$') && !expr.startsWith('$$')) {
      return existing?.[expr.slice(1)];
    }
    if (expr instanceof Date) return expr;
    if (typeof expr === 'object' && expr !== null) {
      if ('$literal' in expr) {
        return Reflect.get(expr, '$literal');
      }
      if ('$add' in expr) {
        const operands: unknown = Reflect.get(expr, '$add');
        if (Array.isArray(operands) && operands[0] === '$$NOW' && typeof operands[1] === 'number') {
          return new Date(nowMs + operands[1]);
        }
      }
      if ('$ifNull' in expr) {
        const operands: unknown = Reflect.get(expr, '$ifNull');
        if (Array.isArray(operands) && operands.length === 2) {
          const val = evalExpr(operands[0], existing, nowMs);
          return val !== undefined && val !== null ? val : evalExpr(operands[1], existing, nowMs);
        }
      }
      if ('$cond' in expr) {
        const cond: unknown = Reflect.get(expr, '$cond');
        if (Array.isArray(cond) && cond.length === 3) {
          const predicate = cond[0];
          let passed = false;
          if (typeof predicate === 'object' && predicate !== null && '$eq' in predicate) {
            const eqArgs: unknown = Reflect.get(predicate, '$eq');
            if (Array.isArray(eqArgs) && eqArgs.length === 2) {
              const lhs = eqArgs[0];
              const rhs = eqArgs[1];
              if (typeof lhs === 'object' && lhs !== null && '$type' in lhs) {
                const val = evalExpr(Reflect.get(lhs, '$type'), existing, nowMs);
                const actualType =
                  val instanceof Date
                    ? 'date'
                    : typeof val === 'string'
                      ? 'string'
                      : val === undefined
                        ? 'missing'
                        : typeof val;
                passed = actualType === rhs;
              }
            }
          }
          return evalExpr(passed ? cond[1] : cond[2], existing, nowMs);
        }
      }
      if ('$max' in expr) {
        const operands: unknown = Reflect.get(expr, '$max');
        if (Array.isArray(operands)) {
          const values = operands.map((item) => evalExpr(item, existing, nowMs));
          const times = values
            .filter((item): item is Date => item instanceof Date)
            .map((item) => item.getTime());
          if (times.length > 0) {
            return new Date(Math.max(...times));
          }
        }
      }
    }
    return expr;
  };

  const evalStage = (
    pipeline: unknown,
    existing: InMemoryRevisionCleanupDoc | undefined,
    nowMs: number
  ) => {
    const next: Record<string, unknown> = existing ? { ...existing } : {};
    if (!Array.isArray(pipeline)) return next;

    for (const stage of pipeline) {
      if (typeof stage !== 'object' || stage === null || !('$set' in stage)) continue;
      const setStage: unknown = Reflect.get(stage, '$set');
      if (typeof setStage !== 'object' || setStage === null) continue;

      const snapshot = { ...next };
      for (const [key, expr] of Object.entries(setStage as Record<string, unknown>)) {
        const value = evalExpr(expr, snapshot, nowMs);
        if (value === '$$REMOVE') {
          delete next[key];
        } else {
          next[key] = value;
        }
      }
    }

    return next;
  };

  cleanupModelMocks.updateOne.mockImplementation(
    async (filter: { _id: string }, pipeline: unknown) => {
      const nowMs = Date.now();
      const existing = cleanupDocs.get(filter._id);
      const next = evalStage(pipeline, existing, nowMs);
      next._id = filter._id;
      cleanupDocs.set(filter._id, next as InMemoryRevisionCleanupDoc);
      return { acknowledged: true };
    }
  );

  cleanupModelMocks.findOneAndUpdate.mockImplementation(
    (filter: { pluginId?: string; version?: string }, pipeline: unknown) => ({
      lean: async () => {
        const nowMs = Date.now();
        const candidates = Array.from(cleanupDocs.values())
          .filter((doc) => {
            if (filter.pluginId && doc.pluginId !== filter.pluginId) return false;
            if (filter.version && doc.version !== filter.version) return false;
            if (doc.deleteAfter.getTime() > nowMs) return false;
            if (doc.claimedUntil instanceof Date && doc.claimedUntil.getTime() > nowMs) {
              return false;
            }
            return true;
          })
          .sort((a, b) => a.deleteAfter.getTime() - b.deleteAfter.getTime());

        const matched = candidates[0];
        if (!matched) return null;

        const updated = evalStage(pipeline, matched, nowMs) as InMemoryRevisionCleanupDoc;
        cleanupDocs.set(matched._id, updated);
        return { ...updated };
      }
    })
  );

  cleanupModelMocks.deleteOne.mockImplementation(
    async (filter: { _id: string; claimToken?: string }) => {
      const existing = cleanupDocs.get(filter._id);
      if (!existing) return { deletedCount: 0 };
      if (filter.claimToken !== undefined && existing.claimToken !== filter.claimToken) {
        return { deletedCount: 0 };
      }
      cleanupDocs.delete(filter._id);
      return { deletedCount: 1 };
    }
  );

  return cleanupDocs;
};

describe('PluginRepo', () => {
  let activeLockDocs: Map<string, { _id: string; ownerToken: string; expiredTime: Date }>;
  let activeCleanupDocs: Map<string, InMemoryRevisionCleanupDoc>;

  beforeEach(() => {
    modelMocks.find.mockReset();
    modelMocks.find.mockImplementation(() => mockLean([]));
    modelMocks.findOne.mockReset();
    modelMocks.findOneAndDelete.mockReset();
    modelMocks.updateOne.mockReset();
    modelMocks.deleteOne.mockReset();
    lockModelMocks.findOneAndUpdate.mockReset();
    lockModelMocks.deleteOne.mockReset();
    cleanupModelMocks.updateOne.mockReset();
    cleanupModelMocks.findOneAndUpdate.mockReset();
    cleanupModelMocks.deleteOne.mockReset();
    activeLockDocs = setupInMemoryVersionLockStore();
    activeCleanupDocs = setupInMemoryRevisionCleanupStore();
    Object.values(s3Mocks).forEach((mock) => {
      if (typeof mock === 'function' && 'mockClear' in mock) {
        mock.mockClear();
      }
    });
    sdkMocks.parsePkg.mockReset();
    loggerMocks.warning.mockReset();
    loggerMocks.error.mockReset();
    Reflect.deleteProperty(globalThis, 'marketplacePluginManifestCache');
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

  it('publishes manifest index under publishId and cleans up superseded revision objects', async () => {
    const existing = createIndex({ pluginId: 'tool-a', version: '1.0.0', etag: 'old-etag' });
    const committedIndex = createIndex({
      pluginId: 'tool-a',
      version: '1.0.0',
      etag: 'new-etag',
      source: 'official',
      publishId: 'pub-1'
    });
    const record = createManifest(committedIndex);
    modelMocks.findOne
      .mockReturnValueOnce(mockLean(existing))
      .mockReturnValueOnce(mockLean(committedIndex));
    modelMocks.find
      .mockReturnValueOnce(
        mockLean([
          {
            pluginId: existing.pluginId,
            version: existing.version,
            pendingCleanupRevisions: [
              {
                pluginId: existing.pluginId,
                version: existing.version,
                etag: existing.etag,
                deleteAfter: new Date(Date.now())
              }
            ]
          }
        ])
      )
      .mockReturnValue(mockLean([]));
    modelMocks.updateOne.mockResolvedValue({ acknowledged: true });
    s3Mocks.uploadJsonToS3.mockResolvedValue(undefined);
    s3Mocks.deleteObjectFromS3.mockResolvedValue(undefined);
    s3Mocks.deleteObjectsByPrefixFromS3.mockResolvedValue({ keys: [] });

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    await new PluginRepo({ supersededCleanupDelayMs: 0 }).publishToolVersion({ record });

    const indexFilter = {
      pluginId: 'tool-a',
      version: '1.0.0'
    };

    expect(modelMocks.findOne).toHaveBeenCalledWith(indexFilter);
    expect(s3Mocks.uploadJsonToS3).toHaveBeenCalledWith({
      objectKey: 'marketplace/tools/official/tool-a/1.0.0/pub-1.json',
      data: {
        ...record,
        createTime: existing.createTime
      }
    });
    expect(modelMocks.updateOne).toHaveBeenNthCalledWith(
      1,
      {
        pluginId: 'tool-a',
        version: '1.0.0'
      },
      [
        expect.objectContaining({
          $set: expect.objectContaining({
            pendingCleanupRevisions: expect.any(Object),
            createTime: { $ifNull: ['$createTime', existing.createTime] }
          })
        }),
        {
          $set: expect.objectContaining({
            etag: { $literal: 'new-etag' },
            source: { $literal: 'official' },
            publishId: { $literal: 'pub-1' }
          })
        },
        {
          $unset: ['tool', 'downloadObjectKey', 'downloadUrl', 'readmeUrl', 'readmeUrls', 'size']
        }
      ],
      { strict: false, upsert: true, setDefaultsOnInsert: false }
    );
    expect(s3Mocks.deleteObjectFromS3).toHaveBeenCalledWith('marketplace/tools/tool-a/1.0.0.json');
    expect(s3Mocks.deleteObjectFromS3).toHaveBeenCalledWith('pkgs/tool-a/1.0.0.pkg');
    expect(s3Mocks.deleteObjectsByPrefixFromS3).toHaveBeenCalledWith(
      'assets/tool-a/1.0.0/old-etag/'
    );
  });

  it('reports failed asset keys without failing a completed version publish', async () => {
    const existing = createIndex({ pluginId: 'tool-a', version: '1.0.0', etag: 'old-etag' });
    const committedIndex = createIndex({
      pluginId: 'tool-a',
      version: '1.0.0',
      etag: 'new-etag',
      publishId: 'pub-2'
    });
    const record = createManifest(committedIndex);
    modelMocks.findOne
      .mockReturnValueOnce(mockLean(existing))
      .mockReturnValueOnce(mockLean(committedIndex));
    modelMocks.find
      .mockReturnValueOnce(
        mockLean([
          {
            pluginId: existing.pluginId,
            version: existing.version,
            pendingCleanupRevisions: [
              {
                pluginId: existing.pluginId,
                version: existing.version,
                etag: existing.etag,
                deleteAfter: new Date(Date.now())
              }
            ]
          }
        ])
      )
      .mockReturnValue(mockLean([]));
    modelMocks.updateOne.mockResolvedValue({ acknowledged: true });
    s3Mocks.uploadJsonToS3.mockResolvedValue(undefined);
    s3Mocks.deleteObjectFromS3.mockResolvedValue(undefined);
    s3Mocks.deleteObjectsByPrefixFromS3.mockResolvedValue({
      keys: ['assets/tool-a/1.0.0/old-etag/failed.svg']
    });

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    await expect(
      new PluginRepo({ supersededCleanupDelayMs: 0 }).publishToolVersion({ record })
    ).resolves.toMatchObject({
      pluginId: 'tool-a',
      version: '1.0.0',
      etag: 'new-etag',
      publishId: 'pub-2'
    });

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

  describe('publish and delete concurrency coordination', () => {
    const createDeferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    type InMemoryToolDoc = ReturnType<typeof createIndex> & {
      pendingCleanupRevisions?: Array<{
        pluginId: string;
        version: string;
        etag: string;
        source?: string;
        filename?: string;
        publishId?: string;
        deleteAfter: Date;
      }>;
    };

    const setupInMemoryStore = (initialDocs: Array<InMemoryToolDoc>) => {
      const mongoDocs = new Map<string, InMemoryToolDoc>();
      for (const doc of initialDocs) {
        mongoDocs.set(`${doc.pluginId}@${doc.version}`, { ...doc });
      }
      const s3Objects = new Map<string, string>();

      const resolveFieldPath = (
        path: string,
        doc: Record<string, unknown>,
        vars: Record<string, unknown>
      ): unknown => {
        if (path.startsWith('$$')) {
          const [varName, ...rest] = path.slice(2).split('.');
          let current: unknown = vars[varName];
          for (const segment of rest) {
            if (typeof current !== 'object' || current === null) return undefined;
            current = Reflect.get(current, segment);
          }
          return current;
        }
        if (path.startsWith('$')) {
          const segments = path.slice(1).split('.');
          let current: unknown = doc;
          for (const segment of segments) {
            if (typeof current !== 'object' || current === null) return undefined;
            current = Reflect.get(current, segment);
          }
          return current;
        }
        return path;
      };

      const valuesEqual = (a: unknown, b: unknown) => {
        if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
        return a === b;
      };

      const evalAggExpr = (
        expr: unknown,
        doc: Record<string, unknown>,
        nowMs: number,
        vars: Record<string, unknown> = {}
      ): unknown => {
        if (expr === '$$REMOVE') return '$$REMOVE';
        if (expr === '$$NOW') return new Date(nowMs);
        if (typeof expr === 'string' && expr.startsWith('$')) {
          return resolveFieldPath(expr, doc, vars);
        }
        if (expr instanceof Date || expr === null || typeof expr !== 'object') {
          return expr;
        }
        if (Array.isArray(expr)) {
          return expr.map((item) => evalAggExpr(item, doc, nowMs, vars));
        }
        if ('$literal' in expr) {
          return Reflect.get(expr, '$literal');
        }
        if ('$type' in expr) {
          const val = evalAggExpr(Reflect.get(expr, '$type'), doc, nowMs, vars);
          if (val === undefined) return 'missing';
          if (val === null) return 'null';
          if (val instanceof Date) return 'date';
          if (Array.isArray(val)) return 'array';
          return typeof val;
        }
        if ('$isArray' in expr) {
          return Array.isArray(evalAggExpr(Reflect.get(expr, '$isArray'), doc, nowMs, vars));
        }
        if ('$size' in expr) {
          const val = evalAggExpr(Reflect.get(expr, '$size'), doc, nowMs, vars);
          return Array.isArray(val) ? val.length : 0;
        }
        if ('$eq' in expr) {
          const args = Reflect.get(expr, '$eq') as unknown[];
          return valuesEqual(
            evalAggExpr(args[0], doc, nowMs, vars),
            evalAggExpr(args[1], doc, nowMs, vars)
          );
        }
        if ('$gt' in expr) {
          const args = Reflect.get(expr, '$gt') as unknown[];
          const a = evalAggExpr(args[0], doc, nowMs, vars);
          const b = evalAggExpr(args[1], doc, nowMs, vars);
          return Number(a) > Number(b);
        }
        if ('$and' in expr) {
          const args = Reflect.get(expr, '$and') as unknown[];
          return args.every((item) => Boolean(evalAggExpr(item, doc, nowMs, vars)));
        }
        if ('$or' in expr) {
          const args = Reflect.get(expr, '$or') as unknown[];
          return args.some((item) => Boolean(evalAggExpr(item, doc, nowMs, vars)));
        }
        if ('$not' in expr) {
          const args = Reflect.get(expr, '$not') as unknown[];
          return !Boolean(evalAggExpr(args[0], doc, nowMs, vars));
        }
        if ('$ifNull' in expr) {
          const args = Reflect.get(expr, '$ifNull') as unknown[];
          const primary = evalAggExpr(args[0], doc, nowMs, vars);
          return primary !== undefined && primary !== null
            ? primary
            : evalAggExpr(args[1], doc, nowMs, vars);
        }
        if ('$add' in expr) {
          const args = Reflect.get(expr, '$add') as unknown[];
          const first = evalAggExpr(args[0], doc, nowMs, vars);
          const second = evalAggExpr(args[1], doc, nowMs, vars);
          if (first instanceof Date && typeof second === 'number') {
            return new Date(first.getTime() + second);
          }
          return Number(first) + Number(second);
        }
        if ('$concatArrays' in expr) {
          const args = Reflect.get(expr, '$concatArrays') as unknown[];
          return args.flatMap((item) => {
            const evaluated = evalAggExpr(item, doc, nowMs, vars);
            return Array.isArray(evaluated) ? evaluated : [];
          });
        }
        if ('$cond' in expr) {
          const args = Reflect.get(expr, '$cond') as unknown[];
          const condition = Boolean(evalAggExpr(args[0], doc, nowMs, vars));
          return evalAggExpr(condition ? args[1] : args[2], doc, nowMs, vars);
        }
        if ('$let' in expr) {
          const spec = Reflect.get(expr, '$let') as {
            vars: Record<string, unknown>;
            in: unknown;
          };
          const nextVars = { ...vars };
          for (const [k, v] of Object.entries(spec.vars)) {
            nextVars[k] = evalAggExpr(v, doc, nowMs, vars);
          }
          return evalAggExpr(spec.in, doc, nowMs, nextVars);
        }
        if ('$filter' in expr) {
          const spec = Reflect.get(expr, '$filter') as {
            input: unknown;
            as: string;
            cond: unknown;
          };
          const input = evalAggExpr(spec.input, doc, nowMs, vars);
          if (!Array.isArray(input)) return [];
          return input.filter((item) =>
            Boolean(evalAggExpr(spec.cond, doc, nowMs, { ...vars, [spec.as]: item }))
          );
        }
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(expr)) {
          const evaluated = evalAggExpr(v, doc, nowMs, vars);
          if (evaluated !== undefined && evaluated !== '$$REMOVE') {
            out[k] = evaluated;
          }
        }
        return out;
      };

      const matchesSource = (doc: InMemoryToolDoc, query: Record<string, any>) => {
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

      const matchesQuery = (doc: InMemoryToolDoc, query: Record<string, any>) => {
        if (query.type !== undefined && doc.type !== query.type) return false;
        if (query.pluginId !== undefined && doc.pluginId !== query.pluginId) return false;
        if (query.version !== undefined && doc.version !== query.version) return false;
        if (query.etag !== undefined && doc.etag !== query.etag) return false;
        if (!matchesSource(doc, query)) return false;
        const pendingClause = query['pendingCleanupRevisions.deleteAfter'];
        if (pendingClause !== undefined) {
          const entries = Array.isArray(doc.pendingCleanupRevisions)
            ? doc.pendingCleanupRevisions
            : [];
          if (typeof pendingClause === 'object' && pendingClause !== null) {
            if ('$gte' in pendingClause && pendingClause.$gte instanceof Date) {
              const minMs = pendingClause.$gte.getTime();
              if (
                !entries.some(
                  (entry) =>
                    entry.deleteAfter instanceof Date && entry.deleteAfter.getTime() >= minMs
                )
              ) {
                return false;
              }
            }
            if ('$exists' in pendingClause) {
              const hasAny = entries.some((entry) => entry.deleteAfter !== undefined);
              if (pendingClause.$exists ? !hasAny : hasAny) return false;
            }
          }
        }
        return true;
      };

      const findMatching = (query: Record<string, any>) => {
        for (const doc of mongoDocs.values()) {
          if (matchesQuery(doc, query)) return doc;
        }
        return null;
      };

      const applyToolUpdate = (
        filter: Record<string, any>,
        update: unknown,
        options?: { upsert?: boolean }
      ) => {
        const key = `${filter.pluginId}@${filter.version}`;
        const existing = mongoDocs.get(key);
        if (existing && !matchesQuery(existing, filter)) {
          return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
        }
        if (!existing && !options?.upsert) {
          return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
        }

        const nowMs = Date.now();
        let next: Record<string, unknown> = existing
          ? { ...existing }
          : {
              pluginId: filter.pluginId,
              version: filter.version
            };

        if (Array.isArray(update)) {
          for (const stage of update) {
            if (typeof stage !== 'object' || stage === null) continue;
            if ('$set' in stage) {
              const snapshot = { ...next };
              const setObj = Reflect.get(stage, '$set') as Record<string, unknown>;
              for (const [field, expr] of Object.entries(setObj)) {
                const value = evalAggExpr(expr, snapshot, nowMs);
                if (value === '$$REMOVE') {
                  delete next[field];
                } else {
                  next[field] = value;
                }
              }
            } else if ('$unset' in stage) {
              const fields = Reflect.get(stage, '$unset');
              const list = Array.isArray(fields) ? fields : [fields];
              for (const field of list) {
                if (typeof field === 'string') {
                  delete next[field];
                }
              }
            }
          }
        } else if (typeof update === 'object' && update !== null) {
          const updateObj = update as Record<string, any>;
          next = {
            ...next,
            ...(updateObj.$setOnInsert && !existing ? updateObj.$setOnInsert : {}),
            ...(updateObj.$set ?? {})
          };
        }

        mongoDocs.set(key, next as InMemoryToolDoc);
        return { acknowledged: true, matchedCount: existing ? 1 : 0, modifiedCount: 1 };
      };

      modelMocks.find.mockImplementation((query: Record<string, any> = {}) => {
        const matched = Array.from(mongoDocs.values())
          .filter((doc) => matchesQuery(doc, query))
          .map((doc) => ({ ...doc }));
        return {
          lean: vi.fn().mockResolvedValue(matched),
          limit: vi.fn((limitCount: number) => ({
            lean: vi.fn().mockResolvedValue(matched.slice(0, limitCount))
          }))
        };
      });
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
        async (filter: Record<string, any>, update: unknown, options?: { upsert?: boolean }) =>
          applyToolUpdate(filter, update, options)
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

      return { mongoDocs, s3Objects, applyToolUpdate };
    };

    it('serializes same-ETag re-upload and overlapping delete across two independent module instances (upload first)', async () => {
      const initial = createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'etag-same',
        source: 'official',
        filename: 'tool-a@1.0.0@etag-same.pkg',
        publishId: 'pub-old'
      });
      const republishRecord = createManifest(
        createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-same',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-same.pkg',
          publishId: 'pub-new'
        })
      );
      const { mongoDocs, s3Objects } = setupInMemoryStore([initial]);

      const oldManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-old.json';
      const oldPkgKey = 'pkgs/official/pub-old/tool-a@1.0.0@etag-same.pkg';
      const oldAssetKey = 'official/plugin/revisions/pub-old/tool-a/1.0.0/etag-same/README.md';
      s3Objects.set(oldManifestKey, JSON.stringify(createManifest(initial)));
      s3Objects.set(oldPkgKey, 'old-pkg');
      s3Objects.set(oldAssetKey, 'old-readme');

      const newManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-new.json';
      const newPkgKey = 'pkgs/official/pub-new/tool-a@1.0.0@etag-same.pkg';
      const newAssetKey = 'official/plugin/revisions/pub-new/tool-a/1.0.0/etag-same/README.md';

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

      const writerA = new PluginRepoA({ supersededCleanupDelayMs: 0 });
      const writerB = new PluginRepoB({ supersededCleanupDelayMs: 0 });

      const uploadPromise = writerA.publishToolVersion({
        record: republishRecord,
        uploadObjects: async () => {
          s3Objects.set(newPkgKey, 'reuploaded-pkg');
          s3Objects.set(newAssetKey, 'reuploaded-readme');
        }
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
      expect(s3Objects.has(newManifestKey)).toBe(true);
      expect(s3Objects.has(newPkgKey)).toBe(true);

      releasePublish.resolve();
      await Promise.all([uploadPromise, deletePromise]);

      // 最终状态完全一致：索引与新旧对象均已被清理干净，无悬空索引或泄漏对象。
      expect(mongoDocs.has('tool-a@1.0.0')).toBe(false);
      expect(s3Objects.size).toBe(0);
    });

    it('serializes delete and overlapping same-ETag re-upload across two independent module instances (delete first)', async () => {
      const initial = createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'etag-same',
        source: 'official',
        filename: 'tool-a@1.0.0@etag-same.pkg',
        publishId: 'pub-old'
      });
      const republishRecord = createManifest(
        createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-same',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-same.pkg',
          publishId: 'pub-new'
        })
      );
      const { mongoDocs, s3Objects } = setupInMemoryStore([initial]);

      const oldManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-old.json';
      const oldPkgKey = 'pkgs/official/pub-old/tool-a@1.0.0@etag-same.pkg';
      const oldAssetKey = 'official/plugin/revisions/pub-old/tool-a/1.0.0/etag-same/README.md';
      s3Objects.set(oldManifestKey, JSON.stringify(createManifest(initial)));
      s3Objects.set(oldPkgKey, 'old-pkg');
      s3Objects.set(oldAssetKey, 'old-readme');

      const newManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-new.json';
      const newPkgKey = 'pkgs/official/pub-new/tool-a@1.0.0@etag-same.pkg';
      const newAssetKey = 'official/plugin/revisions/pub-new/tool-a/1.0.0/etag-same/README.md';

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

      const writerA = new PluginRepoA({ supersededCleanupDelayMs: 0 });
      const writerB = new PluginRepoB({ supersededCleanupDelayMs: 0 });

      const deletePromise = writerA.deleteToolVersion({
        pluginId: 'tool-a',
        version: '1.0.0',
        source: 'official',
        etag: 'etag-same'
      });

      await deleteInProgress.promise;

      let uploadStarted = false;
      const uploadPromise = writerB.publishToolVersion({
        record: republishRecord,
        uploadObjects: async () => {
          uploadStarted = true;
          s3Objects.set(newPkgKey, 'reuploaded-pkg');
          s3Objects.set(newAssetKey, 'reuploaded-readme');
        }
      });

      try {
        await new Promise((resolve) => setTimeout(resolve, 80));
        // 锁尚未释放，重传不得在删除清理完成前提前写包。
        expect(uploadStarted).toBe(false);
        expect(s3Objects.has(newPkgKey)).toBe(false);
      } finally {
        releaseDelete.resolve();
      }
      await Promise.all([deletePromise, uploadPromise]);

      // 删除先完成清理，随后重传写入新隔离对象并提交索引：最终索引与全部新 S3 对象均完整存在，旧对象已清除。
      expect(mongoDocs.get('tool-a@1.0.0')?.etag).toBe('etag-same');
      expect(mongoDocs.get('tool-a@1.0.0')?.publishId).toBe('pub-new');
      expect(s3Objects.has(oldManifestKey)).toBe(false);
      expect(s3Objects.has(oldPkgKey)).toBe(false);
      expect(s3Objects.has(oldAssetKey)).toBe(false);
      expect(s3Objects.has(newManifestKey)).toBe(true);
      expect(s3Objects.get(newPkgKey)).toBe('reuploaded-pkg');
      expect(s3Objects.get(newAssetKey)).toBe('reuploaded-readme');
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
        filename: 'tool-a@1.0.0@etag-new.pkg',
        publishId: 'pub-new'
      });
      const updatedManifest = createManifest(updated);
      const { mongoDocs, s3Objects } = setupInMemoryStore([initial]);

      const oldManifestKey = 'marketplace/tools/official/tool-a/1.0.0.json';
      const oldPkgKey = 'pkgs/official/tool-a@1.0.0@etag-old.pkg';
      const oldAssetKey = 'official/tool-a/1.0.0/etag-old/README.md';
      const newManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-new.json';
      const newPkgKey = 'pkgs/official/pub-new/tool-a@1.0.0@etag-new.pkg';
      const newAssetKey = 'official/plugin/revisions/pub-new/tool-a/1.0.0/etag-new/README.md';
      s3Objects.set(oldManifestKey, JSON.stringify(createManifest(initial, '')));
      s3Objects.set(oldPkgKey, 'old-pkg');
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
      const repo = new PluginRepo({ supersededCleanupDelayMs: 0 });

      const publishPromise = repo.publishToolVersion({
        record: updatedManifest,
        uploadObjects: async () => {
          s3Objects.set(newPkgKey, 'new-pkg');
          s3Objects.set(newAssetKey, 'new-readme');
        }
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
      expect(mongoDocs.get('tool-a@1.0.0')?.publishId).toBe('pub-new');
      expect(s3Objects.has(newManifestKey)).toBe(true);
      expect(JSON.parse(s3Objects.get(newManifestKey) ?? '{}').etag).toBe('etag-new');
      expect(s3Objects.get(newPkgKey)).toBe('new-pkg');
      expect(s3Objects.get(newAssetKey)).toBe('new-readme');
      expect(s3Objects.has(oldManifestKey)).toBe(false);
      expect(s3Objects.has(oldPkgKey)).toBe(false);
      expect(s3Objects.has(oldAssetKey)).toBe(false);
    });

    it('isolates and reclaims late-finishing PUT after lease expiry and concurrent delete without resurrecting deleted keys', async () => {
      // 模拟存量已发布版本（无 publishId 的历史记录）
      const committed = createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'etag-same',
        source: 'official',
        filename: 'tool-a@1.0.0@etag-same.pkg'
      });
      const { mongoDocs, s3Objects } = setupInMemoryStore([committed]);

      const legacyManifestKey = 'marketplace/tools/official/tool-a/1.0.0.json';
      const legacyPkgKey = 'pkgs/official/tool-a@1.0.0@etag-same.pkg';
      const legacyAssetKey = 'official/tool-a/1.0.0/etag-same/README.md';
      s3Objects.set(legacyManifestKey, JSON.stringify(createManifest(committed, '')));
      s3Objects.set(legacyPkgKey, 'committed-pkg');
      s3Objects.set(legacyAssetKey, 'committed-readme');

      const staleAttemptRecord = createManifest(
        createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-same',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-same.pkg',
          publishId: 'pub-stale'
        })
      );
      const stalePkgKey = 'pkgs/official/pub-stale/tool-a@1.0.0@etag-same.pkg';
      const staleAssetKey = 'official/plugin/revisions/pub-stale/tool-a/1.0.0/etag-same/README.md';

      const putStarted = createDeferred();
      const finishLatePut = createDeferred();

      const { PluginRepo } = await import('../../../src/service/plugin/repo');
      const { MarketplaceVersionLockLostError } =
        await import('../../../src/service/plugin/versionLock');
      const repo = new PluginRepo();

      const stalePublishPromise = repo.publishToolVersion({
        record: staleAttemptRecord,
        uploadObjects: async () => {
          putStarted.resolve();
          await finishLatePut.promise;
          s3Objects.set(stalePkgKey, 'late-put-pkg');
          s3Objects.set(staleAssetKey, 'late-put-readme');
        }
      });

      await putStarted.promise;

      // 模拟旧上传在途期间续租中断并超过 TTL，新持有者抢占锁并完成删除。
      const lockKey = JSON.stringify(['tool-a', '1.0.0']);
      const heldLock = activeLockDocs.get(lockKey);
      expect(heldLock).toBeDefined();
      if (heldLock) {
        activeLockDocs.set(lockKey, {
          ...heldLock,
          expiredTime: new Date(Date.now() - 1_000)
        });
      }

      await repo.deleteToolVersion({
        pluginId: 'tool-a',
        version: '1.0.0',
        source: 'official',
        etag: 'etag-same'
      });

      // 删除返回时，索引与原版本全部 S3 对象均已清除。
      expect(mongoDocs.has('tool-a@1.0.0')).toBe(false);
      expect(s3Objects.has(legacyManifestKey)).toBe(false);
      expect(s3Objects.has(legacyPkgKey)).toBe(false);
      expect(s3Objects.has(legacyAssetKey)).toBe(false);

      // 此时旧上传的慢 PUT 才完成：它只能写到自身隔离的 pub-stale 键，服务端租约核验拒绝提交并回收未提交对象。
      finishLatePut.resolve();

      await expect(stalePublishPromise).rejects.toSatisfy(
        (err: unknown) => err instanceof MarketplaceVersionLockLostError && err.status === 503
      );

      // 最终状态：索引保持为空、原包键绝不复活、未提交的隔离对象也已回收干净。
      expect(mongoDocs.has('tool-a@1.0.0')).toBe(false);
      expect(s3Objects.has(legacyPkgKey)).toBe(false);
      expect(s3Objects.has(stalePkgKey)).toBe(false);
      expect(s3Objects.has(staleAssetKey)).toBe(false);
      expect(s3Objects.size).toBe(0);
    });

    it('rejects commit with 503 and cleans up uncommitted objects when lock is preempted right before Mongo update', async () => {
      const { mongoDocs, s3Objects } = setupInMemoryStore([]);
      const record = createManifest(
        createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-1',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-1.pkg',
          publishId: 'pub-fenced'
        })
      );
      const manifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-fenced.json';
      const pkgKey = 'pkgs/official/pub-fenced/tool-a@1.0.0@etag-1.pkg';
      const assetKey = 'official/plugin/revisions/pub-fenced/tool-a/1.0.0/etag-1/README.md';

      // 在 manifest 写完、但本地 leaseDeadline 远未到期时，模拟服务端锁被另一持有者接管。
      s3Mocks.uploadJsonToS3.mockImplementationOnce(
        async ({ objectKey, data }: { objectKey: string; data: unknown }) => {
          s3Objects.set(objectKey, JSON.stringify(data));
          activeLockDocs.set(JSON.stringify(['tool-a', '1.0.0']), {
            _id: JSON.stringify(['tool-a', '1.0.0']),
            ownerToken: 'preempting-owner',
            expiredTime: new Date(Date.now() + 30_000)
          });
        }
      );

      const { PluginRepo } = await import('../../../src/service/plugin/repo');
      const { MarketplaceVersionLockLostError } =
        await import('../../../src/service/plugin/versionLock');

      await expect(
        new PluginRepo().publishToolVersion({
          record,
          uploadObjects: async () => {
            s3Objects.set(pkgKey, 'pkg-data');
            s3Objects.set(assetKey, 'readme-data');
          }
        })
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof MarketplaceVersionLockLostError && err.status === 503
      );

      expect(modelMocks.updateOne).not.toHaveBeenCalled();
      expect(mongoDocs.has('tool-a@1.0.0')).toBe(false);
      expect(s3Objects.has(manifestKey)).toBe(false);
      expect(s3Objects.has(pkgKey)).toBe(false);
      expect(s3Objects.has(assetKey)).toBe(false);
      expect(s3Objects.size).toBe(0);
      expect(activeLockDocs.get(JSON.stringify(['tool-a', '1.0.0']))?.ownerToken).toBe(
        'preempting-owner'
      );
    });

    it('releases the version lock and cleans up uncommitted objects when publish fails so subsequent operations proceed', async () => {
      const initial = createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'etag-1',
        source: 'official',
        filename: 'tool-a@1.0.0@etag-1.pkg'
      });
      const failedRecord = createManifest(
        createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-1',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-1.pkg',
          publishId: 'pub-failed'
        })
      );
      const { mongoDocs, s3Objects } = setupInMemoryStore([initial]);
      const failedPkgKey = 'pkgs/official/pub-failed/tool-a@1.0.0@etag-1.pkg';
      const failedAssetKey = 'official/plugin/revisions/pub-failed/tool-a/1.0.0/etag-1/README.md';
      s3Mocks.uploadJsonToS3.mockRejectedValueOnce(new Error('S3 upload failed'));

      const { PluginRepo } = await import('../../../src/service/plugin/repo');
      const repo = new PluginRepo();

      await expect(
        repo.publishToolVersion({
          record: failedRecord,
          uploadObjects: async () => {
            s3Objects.set(failedPkgKey, 'failed-pkg');
            s3Objects.set(failedAssetKey, 'failed-readme');
          }
        })
      ).rejects.toThrow('S3 upload failed');

      expect(s3Objects.has(failedPkgKey)).toBe(false);
      expect(s3Objects.has(failedAssetKey)).toBe(false);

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

    it('preserves publishId objects when Mongo updateOne fails with an indeterminate write outcome', async () => {
      const initial = createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'etag-1',
        source: 'official',
        filename: 'tool-a@1.0.0@etag-1.pkg',
        publishId: 'pub-old'
      });
      const nextIndex = createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'etag-2',
        source: 'official',
        filename: 'tool-a@1.0.0@etag-2.pkg',
        publishId: 'pub-indeterminate'
      });
      const nextRecord = createManifest(nextIndex);
      const { mongoDocs, s3Objects, applyToolUpdate } = setupInMemoryStore([initial]);

      const manifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-indeterminate.json';
      const pkgKey = 'pkgs/official/pub-indeterminate/tool-a@1.0.0@etag-2.pkg';
      const assetKey = 'official/plugin/revisions/pub-indeterminate/tool-a/1.0.0/etag-2/README.md';

      // 模拟服务端已落库更新权威索引、但响应丢失导致客户端 updateOne 抛出网络异常。
      modelMocks.updateOne.mockImplementationOnce(
        async (filter: Record<string, any>, update: unknown, options?: { upsert?: boolean }) => {
          applyToolUpdate(filter, update, options);
          throw new Error('MongoNetworkError: connection closed before response');
        }
      );

      const { PluginRepo } = await import('../../../src/service/plugin/repo');
      await expect(
        new PluginRepo().publishToolVersion({
          record: nextRecord,
          uploadObjects: async () => {
            s3Objects.set(pkgKey, 'new-pkg');
            s3Objects.set(assetKey, 'new-readme');
          }
        })
      ).rejects.toThrow('MongoNetworkError: connection closed before response');

      // 索引已指向新 publishId，对应 S3 对象必须完整保留，禁止触发未提交对象回收。
      expect(mongoDocs.get('tool-a@1.0.0')?.publishId).toBe('pub-indeterminate');
      expect(s3Objects.has(manifestKey)).toBe(true);
      expect(s3Objects.get(pkgKey)).toBe('new-pkg');
      expect(s3Objects.get(assetKey)).toBe('new-readme');
      expect(s3Mocks.deleteObjectFromS3).not.toHaveBeenCalled();
      expect(s3Mocks.deleteObjectsByPrefixFromS3).not.toHaveBeenCalled();
      expect(loggerMocks.warning).toHaveBeenCalledWith(
        'Preserving publishId objects after indeterminate Mongo index commit error',
        expect.objectContaining({
          pluginId: 'tool-a',
          version: '1.0.0',
          publishId: 'pub-indeterminate'
        })
      );
    });

    it('retains superseded revision S3 objects across the multi-replica list cache TTL window before deferred cleanup', async () => {
      vi.useFakeTimers();
      try {
        const initial = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-same',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-same.pkg',
          publishId: 'pub-1'
        });
        const nextRecord = createManifest(
          createIndex({
            pluginId: 'tool-a',
            version: '1.0.0',
            etag: 'etag-same',
            source: 'official',
            filename: 'tool-a@1.0.0@etag-same.pkg',
            publishId: 'pub-2'
          })
        );
        const { mongoDocs, s3Objects } = setupInMemoryStore([initial]);

        const oldManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-1.json';
        const oldPkgKey = 'pkgs/official/pub-1/tool-a@1.0.0@etag-same.pkg';
        const oldAssetKey = 'official/plugin/revisions/pub-1/tool-a/1.0.0/etag-same/README.md';
        s3Objects.set(oldManifestKey, JSON.stringify(createManifest(initial)));
        s3Objects.set(oldPkgKey, 'old-pkg');
        s3Objects.set(oldAssetKey, 'old-readme');

        const newManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-2.json';
        const newPkgKey = 'pkgs/official/pub-2/tool-a@1.0.0@etag-same.pkg';
        const newAssetKey = 'official/plugin/revisions/pub-2/tool-a/1.0.0/etag-same/README.md';

        const {
          MARKETPLACE_TOOL_LIST_CACHE_TTL_MS,
          PluginRepo,
          SUPERSEDED_REVISION_CLEANUP_DELAY_MS
        } = await import('../../../src/service/plugin/repo');

        expect(SUPERSEDED_REVISION_CLEANUP_DELAY_MS).toBeGreaterThan(
          MARKETPLACE_TOOL_LIST_CACHE_TTL_MS
        );

        await new PluginRepo().publishToolVersion({
          record: nextRecord,
          uploadObjects: async () => {
            s3Objects.set(newPkgKey, 'new-pkg');
            s3Objects.set(newAssetKey, 'new-readme');
          }
        });

        expect(mongoDocs.get('tool-a@1.0.0')?.publishId).toBe('pub-2');
        // 发布刚完成以及多副本 10 分钟列表缓存 TTL 尚未超过前，旧 publishId 对象均保持可读。
        expect(s3Objects.has(oldManifestKey)).toBe(true);
        expect(s3Objects.get(oldPkgKey)).toBe('old-pkg');
        expect(s3Objects.get(oldAssetKey)).toBe('old-readme');

        await vi.advanceTimersByTimeAsync(MARKETPLACE_TOOL_LIST_CACHE_TTL_MS);
        expect(s3Objects.has(oldManifestKey)).toBe(true);
        expect(s3Objects.get(oldPkgKey)).toBe('old-pkg');
        expect(s3Objects.get(oldAssetKey)).toBe('old-readme');

        // 超过延迟回收窗口后，被替换的旧对象被自动清理，新对象保持完整。
        await vi.advanceTimersByTimeAsync(
          SUPERSEDED_REVISION_CLEANUP_DELAY_MS - MARKETPLACE_TOOL_LIST_CACHE_TTL_MS
        );
        expect(s3Objects.has(oldManifestKey)).toBe(false);
        expect(s3Objects.has(oldPkgKey)).toBe(false);
        expect(s3Objects.has(oldAssetKey)).toBe(false);
        expect(s3Objects.has(newManifestKey)).toBe(true);
        expect(s3Objects.get(newPkgKey)).toBe('new-pkg');
        expect(s3Objects.get(newAssetKey)).toBe('new-readme');
      } finally {
        vi.useRealTimers();
      }
    });

    it('skips deferred superseded cleanup when active index check fails or still references the candidate revision', async () => {
      vi.useFakeTimers();
      try {
        const initial = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-1',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-1.pkg',
          publishId: 'pub-1'
        });
        const nextRecord = createManifest(
          createIndex({
            pluginId: 'tool-a',
            version: '1.0.0',
            etag: 'etag-2',
            source: 'official',
            filename: 'tool-a@1.0.0@etag-2.pkg',
            publishId: 'pub-2'
          })
        );
        const { mongoDocs, s3Objects } = setupInMemoryStore([initial]);

        const oldManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-1.json';
        const oldPkgKey = 'pkgs/official/pub-1/tool-a@1.0.0@etag-1.pkg';
        const oldAssetKey = 'official/plugin/revisions/pub-1/tool-a/1.0.0/etag-1/README.md';
        s3Objects.set(oldManifestKey, JSON.stringify(createManifest(initial)));
        s3Objects.set(oldPkgKey, 'old-pkg');
        s3Objects.set(oldAssetKey, 'old-readme');

        const { PluginRepo, SUPERSEDED_REVISION_CLEANUP_DELAY_MS } =
          await import('../../../src/service/plugin/repo');
        const repo = new PluginRepo();

        // 场景 1：延迟回收触发时权威索引已被回滚为仍指向 pub-1，必须跳过删除。
        await repo.publishToolVersion({
          record: nextRecord,
          uploadObjects: async () => {
            s3Objects.set('pkgs/official/pub-2/tool-a@1.0.0@etag-2.pkg', 'new-pkg');
          }
        });
        mongoDocs.set('tool-a@1.0.0', initial);

        await vi.advanceTimersByTimeAsync(SUPERSEDED_REVISION_CLEANUP_DELAY_MS);
        expect(s3Objects.has(oldManifestKey)).toBe(true);
        expect(s3Objects.get(oldPkgKey)).toBe('old-pkg');
        expect(s3Objects.get(oldAssetKey)).toBe('old-readme');

        // 场景 2：延迟回收复核权威索引时 MongoDB 查询异常，必须记录告警并跳过删除。
        await repo.publishToolVersion({
          record: nextRecord,
          uploadObjects: async () => {
            s3Objects.set('pkgs/official/pub-2/tool-a@1.0.0@etag-2.pkg', 'new-pkg');
          }
        });
        modelMocks.findOne.mockImplementationOnce(() => ({
          lean: vi.fn().mockRejectedValue(new Error('Mongo read timeout'))
        }));

        await vi.advanceTimersByTimeAsync(SUPERSEDED_REVISION_CLEANUP_DELAY_MS);
        expect(s3Objects.has(oldManifestKey)).toBe(true);
        expect(s3Objects.get(oldPkgKey)).toBe('old-pkg');
        expect(s3Objects.get(oldAssetKey)).toBe('old-readme');
        expect(loggerMocks.warning).toHaveBeenCalledWith(
          'Skip superseded marketplace revision cleanup because active index check failed',
          expect.objectContaining({
            pluginId: 'tool-a',
            version: '1.0.0',
            publishId: 'pub-1'
          })
        );
        // 索引复核失败时任务必须保留在持久化队列中，供认领租约过期后重试。
        expect(activeCleanupDocs.size).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reclaims superseded revision after writer process exits when replacement process deletes current version past grace window', async () => {
      vi.useFakeTimers();
      try {
        const rev1 = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-1',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-1.pkg',
          publishId: 'pub-1'
        });
        const rev2 = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-2',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-2.pkg',
          publishId: 'pub-2'
        });
        const { mongoDocs, s3Objects } = setupInMemoryStore([]);

        const rev1ManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-1.json';
        const rev1PkgKey = 'pkgs/official/pub-1/tool-a@1.0.0@etag-1.pkg';
        const rev1AssetKey = 'official/plugin/revisions/pub-1/tool-a/1.0.0/etag-1/README.md';
        const rev2ManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-2.json';
        const rev2PkgKey = 'pkgs/official/pub-2/tool-a@1.0.0@etag-2.pkg';
        const rev2AssetKey = 'official/plugin/revisions/pub-2/tool-a/1.0.0/etag-2/README.md';

        // 进程 A 连续发布 rev1 与覆盖发布 rev2，随后正常退出（清空其进程内全部定时器）。
        vi.resetModules();
        const {
          PluginRepo: PluginRepoProcessA,
          MARKETPLACE_TOOL_LIST_CACHE_TTL_MS,
          SUPERSEDED_REVISION_CLEANUP_DELAY_MS
        } = await import('../../../src/service/plugin/repo');
        const processA = new PluginRepoProcessA();

        await processA.publishToolVersion({
          record: createManifest(rev1),
          uploadObjects: async () => {
            s3Objects.set(rev1PkgKey, 'rev1-pkg');
            s3Objects.set(rev1AssetKey, 'rev1-readme');
          }
        });
        await processA.publishToolVersion({
          record: createManifest(rev2),
          uploadObjects: async () => {
            s3Objects.set(rev2PkgKey, 'rev2-pkg');
            s3Objects.set(rev2AssetKey, 'rev2-readme');
          }
        });

        // 模拟进程 A 退出：进程内所有 setTimeout 全部丢失，仅剩共享 MongoDB 中的持久化清理任务。
        vi.clearAllTimers();
        expect(activeCleanupDocs.size).toBe(1);

        // 接替进程 B 启动（独立模块实例，无进程 A 的任何内存状态）。
        vi.resetModules();
        const { PluginRepo: PluginRepoProcessB } = await import('../../../src/service/plugin/repo');
        expect(PluginRepoProcessB).not.toBe(PluginRepoProcessA);
        const processB = new PluginRepoProcessB();

        // 仍在 10 分钟缓存宽限期内：即使接替进程主动扫表，旧对象仍保持可读。
        await vi.advanceTimersByTimeAsync(MARKETPLACE_TOOL_LIST_CACHE_TTL_MS);
        await expect(processB.cleanupDueSupersededRevisions()).resolves.toBe(0);
        expect(s3Objects.has(rev1ManifestKey)).toBe(true);
        expect(s3Objects.get(rev1PkgKey)).toBe('rev1-pkg');
        expect(s3Objects.get(rev1AssetKey)).toBe('rev1-readme');

        // 超过 11 分钟宽限期后，接替进程 B 删除当前版本 rev2：
        // 当前版本与被覆盖的 rev1（pkg、manifest、附件）均应被回收干净。
        await vi.advanceTimersByTimeAsync(
          SUPERSEDED_REVISION_CLEANUP_DELAY_MS - MARKETPLACE_TOOL_LIST_CACHE_TTL_MS
        );
        await processB.deleteToolVersion({
          pluginId: 'tool-a',
          version: '1.0.0',
          source: 'official',
          etag: 'etag-2'
        });

        expect(mongoDocs.size).toBe(0);
        expect(activeCleanupDocs.size).toBe(0);
        expect(s3Objects.has(rev2ManifestKey)).toBe(false);
        expect(s3Objects.has(rev2PkgKey)).toBe(false);
        expect(s3Objects.has(rev2AssetKey)).toBe(false);
        expect(s3Objects.has(rev1ManifestKey)).toBe(false);
        expect(s3Objects.has(rev1PkgKey)).toBe(false);
        expect(s3Objects.has(rev1AssetKey)).toBe(false);
        expect(s3Objects.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reclaims superseded revision after writer process exits via idle replacement replica sweeper', async () => {
      vi.useFakeTimers();
      try {
        const rev1 = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-1',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-1.pkg',
          publishId: 'pub-1'
        });
        const rev2 = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-2',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-2.pkg',
          publishId: 'pub-2'
        });
        const { s3Objects } = setupInMemoryStore([rev1]);

        const rev1ManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-1.json';
        const rev1PkgKey = 'pkgs/official/pub-1/tool-a@1.0.0@etag-1.pkg';
        const rev1AssetKey = 'official/plugin/revisions/pub-1/tool-a/1.0.0/etag-1/README.md';
        const rev2ManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-2.json';
        const rev2PkgKey = 'pkgs/official/pub-2/tool-a@1.0.0@etag-2.pkg';
        const rev2AssetKey = 'official/plugin/revisions/pub-2/tool-a/1.0.0/etag-2/README.md';
        s3Objects.set(rev1ManifestKey, JSON.stringify(createManifest(rev1)));
        s3Objects.set(rev1PkgKey, 'rev1-pkg');
        s3Objects.set(rev1AssetKey, 'rev1-readme');

        vi.resetModules();
        const {
          PluginRepo: PluginRepoProcessA,
          SUPERSEDED_REVISION_CLEANUP_DELAY_MS,
          SUPERSEDED_REVISION_CLEANUP_SWEEP_INTERVAL_MS
        } = await import('../../../src/service/plugin/repo');
        await new PluginRepoProcessA().publishToolVersion({
          record: createManifest(rev2),
          uploadObjects: async () => {
            s3Objects.set(rev2PkgKey, 'rev2-pkg');
            s3Objects.set(rev2AssetKey, 'rev2-readme');
          }
        });

        // 模拟写入副本退出，原进程内定时器销毁。
        vi.clearAllTimers();

        // 空闲接替副本仅启动定期扫表，无任何新写请求。
        vi.resetModules();
        const { startSupersededRevisionCleanupSweeper } =
          await import('../../../src/service/plugin/repo');
        const sweeper = startSupersededRevisionCleanupSweeper();
        try {
          await vi.advanceTimersByTimeAsync(
            SUPERSEDED_REVISION_CLEANUP_DELAY_MS + SUPERSEDED_REVISION_CLEANUP_SWEEP_INTERVAL_MS
          );

          expect(activeCleanupDocs.size).toBe(0);
          expect(s3Objects.has(rev1ManifestKey)).toBe(false);
          expect(s3Objects.has(rev1PkgKey)).toBe(false);
          expect(s3Objects.has(rev1AssetKey)).toBe(false);
          expect(s3Objects.has(rev2ManifestKey)).toBe(true);
          expect(s3Objects.get(rev2PkgKey)).toBe('rev2-pkg');
          expect(s3Objects.get(rev2AssetKey)).toBe('rev2-readme');
        } finally {
          clearInterval(sweeper);
          Reflect.deleteProperty(globalThis, 'marketplaceSupersededRevisionCleanupSweeper');
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('retains persisted cleanup record for retry after claim lease expires when S3 deletion partially fails', async () => {
      vi.useFakeTimers();
      try {
        const rev1 = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-1',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-1.pkg',
          publishId: 'pub-1'
        });
        const rev2 = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-2',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-2.pkg',
          publishId: 'pub-2'
        });
        const { s3Objects } = setupInMemoryStore([rev1]);

        const rev1ManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-1.json';
        const rev1PkgKey = 'pkgs/official/pub-1/tool-a@1.0.0@etag-1.pkg';
        const rev1AssetKey = 'official/plugin/revisions/pub-1/tool-a/1.0.0/etag-1/README.md';
        s3Objects.set(rev1ManifestKey, JSON.stringify(createManifest(rev1)));
        s3Objects.set(rev1PkgKey, 'rev1-pkg');
        s3Objects.set(rev1AssetKey, 'rev1-readme');

        const {
          PluginRepo,
          SUPERSEDED_REVISION_CLEANUP_CLAIM_TTL_MS,
          SUPERSEDED_REVISION_CLEANUP_DELAY_MS
        } = await import('../../../src/service/plugin/repo');
        const repo = new PluginRepo();

        await repo.publishToolVersion({
          record: createManifest(rev2),
          uploadObjects: async () => {
            s3Objects.set('pkgs/official/pub-2/tool-a@1.0.0@etag-2.pkg', 'rev2-pkg');
          }
        });
        vi.clearAllTimers();

        // 首次到期清理时 S3 附件前缀删除部分失败：任务应保留且带有认领租约，不被同一轮立刻重复认领。
        s3Mocks.deleteObjectsByPrefixFromS3.mockResolvedValueOnce({
          keys: [rev1AssetKey]
        });

        await vi.advanceTimersByTimeAsync(SUPERSEDED_REVISION_CLEANUP_DELAY_MS);
        await expect(repo.cleanupDueSupersededRevisions()).resolves.toBe(0);
        expect(activeCleanupDocs.size).toBe(1);
        expect(s3Objects.has(rev1AssetKey)).toBe(true);

        // 认领租约尚未过期前再次扫表不会重复认领。
        await expect(repo.cleanupDueSupersededRevisions()).resolves.toBe(0);

        // 认领租约过期且 S3 恢复后，下一次扫表重新认领并彻底清理残留附件及任务文档。
        await vi.advanceTimersByTimeAsync(SUPERSEDED_REVISION_CLEANUP_CLAIM_TTL_MS);
        await expect(repo.cleanupDueSupersededRevisions()).resolves.toBe(1);
        expect(activeCleanupDocs.size).toBe(0);
        expect(s3Objects.has(rev1AssetKey)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('atomically stages superseded revision during lost-response overwrite commit and reclaims it via replacement retry/delete after grace window', async () => {
      vi.useFakeTimers();
      try {
        const revA = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-a',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-a.pkg',
          publishId: 'pub-a'
        });
        const revB = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-b',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-b.pkg',
          publishId: 'pub-b'
        });
        const revC = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-c',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-c.pkg',
          publishId: 'pub-c'
        });
        const { mongoDocs, s3Objects, applyToolUpdate } = setupInMemoryStore([revA]);

        const revAManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-a.json';
        const revAPkgKey = 'pkgs/official/pub-a/tool-a@1.0.0@etag-a.pkg';
        const revAAssetKey = 'official/plugin/revisions/pub-a/tool-a/1.0.0/etag-a/README.md';
        const revBManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-b.json';
        const revBPkgKey = 'pkgs/official/pub-b/tool-a@1.0.0@etag-b.pkg';
        const revBAssetKey = 'official/plugin/revisions/pub-b/tool-a/1.0.0/etag-b/README.md';
        const revCManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-c.json';
        const revCPkgKey = 'pkgs/official/pub-c/tool-a@1.0.0@etag-c.pkg';
        const revCAssetKey = 'official/plugin/revisions/pub-c/tool-a/1.0.0/etag-c/README.md';

        s3Objects.set(revAManifestKey, JSON.stringify(createManifest(revA)));
        s3Objects.set(revAPkgKey, 'revA-pkg');
        s3Objects.set(revAAssetKey, 'revA-readme');

        // 模拟 A -> B 的 MongoDB updateOne 在服务端原子提交，但响应丢失导致客户端抛异常且进程 A 退出。
        modelMocks.updateOne.mockImplementationOnce(
          async (filter: Record<string, any>, update: unknown, options?: { upsert?: boolean }) => {
            applyToolUpdate(filter, update, options);
            throw new Error('MongoNetworkError: connection reset after server commit');
          }
        );

        vi.resetModules();
        const {
          MARKETPLACE_TOOL_LIST_CACHE_TTL_MS,
          PluginRepo: PluginRepoProcessA,
          SUPERSEDED_REVISION_CLEANUP_DELAY_MS
        } = await import('../../../src/service/plugin/repo');

        await expect(
          new PluginRepoProcessA().publishToolVersion({
            record: createManifest(revB),
            uploadObjects: async () => {
              s3Objects.set(revBPkgKey, 'revB-pkg');
              s3Objects.set(revBAssetKey, 'revB-readme');
            }
          })
        ).rejects.toThrow('MongoNetworkError: connection reset after server commit');

        // 进程 A 退出，未执行后续独立入队；但单文档内已原子暂存 A，且 B 完整可读。
        vi.clearAllTimers();
        expect(activeCleanupDocs.size).toBe(0);
        expect(mongoDocs.get('tool-a@1.0.0')?.publishId).toBe('pub-b');
        expect(mongoDocs.get('tool-a@1.0.0')?.pendingCleanupRevisions).toHaveLength(1);
        expect(mongoDocs.get('tool-a@1.0.0')?.pendingCleanupRevisions?.[0]?.publishId).toBe(
          'pub-a'
        );
        expect(s3Objects.has(revBManifestKey)).toBe(true);
        expect(s3Objects.get(revBPkgKey)).toBe('revB-pkg');
        expect(s3Objects.get(revBAssetKey)).toBe('revB-readme');

        // 接替进程 B 启动后重试发布 C：应一并将暂存的 A 与新覆盖的 B 提升到独立回收队列并清空暂存字段。
        vi.resetModules();
        const { PluginRepo: PluginRepoProcessB } = await import('../../../src/service/plugin/repo');
        const processB = new PluginRepoProcessB();

        await processB.publishToolVersion({
          record: createManifest(revC),
          uploadObjects: async () => {
            s3Objects.set(revCPkgKey, 'revC-pkg');
            s3Objects.set(revCAssetKey, 'revC-readme');
          }
        });
        vi.clearAllTimers();

        expect(mongoDocs.get('tool-a@1.0.0')?.publishId).toBe('pub-c');
        expect(mongoDocs.get('tool-a@1.0.0')?.pendingCleanupRevisions).toBeUndefined();
        expect(s3Objects.has(revCManifestKey)).toBe(true);
        expect(activeCleanupDocs.size).toBe(2);

        // 10 分钟列表缓存 TTL 尚未过期前，A 与 B 均保持可读。
        await vi.advanceTimersByTimeAsync(MARKETPLACE_TOOL_LIST_CACHE_TTL_MS);
        await expect(processB.cleanupDueSupersededRevisions()).resolves.toBe(0);
        expect(s3Objects.has(revAManifestKey)).toBe(true);
        expect(s3Objects.get(revAPkgKey)).toBe('revA-pkg');
        expect(s3Objects.get(revAAssetKey)).toBe('revA-readme');
        expect(s3Objects.has(revBManifestKey)).toBe(true);

        // 超过 11 分钟宽限期后，接替进程删除当前版本 C：C 以及被覆盖的 A、B 全部回收干净。
        await vi.advanceTimersByTimeAsync(
          SUPERSEDED_REVISION_CLEANUP_DELAY_MS - MARKETPLACE_TOOL_LIST_CACHE_TTL_MS
        );
        await processB.deleteToolVersion({
          pluginId: 'tool-a',
          version: '1.0.0',
          source: 'official',
          etag: 'etag-c'
        });

        expect(mongoDocs.size).toBe(0);
        expect(activeCleanupDocs.size).toBe(0);
        expect(s3Objects.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reclaims superseded revision after lost-response overwrite commit via idle replacement sweeper while keeping new revision readable', async () => {
      vi.useFakeTimers();
      try {
        const revA = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-a',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-a.pkg',
          publishId: 'pub-a'
        });
        const revB = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-b',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-b.pkg',
          publishId: 'pub-b'
        });
        const { mongoDocs, s3Objects, applyToolUpdate } = setupInMemoryStore([revA]);

        const revAManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-a.json';
        const revAPkgKey = 'pkgs/official/pub-a/tool-a@1.0.0@etag-a.pkg';
        const revAAssetKey = 'official/plugin/revisions/pub-a/tool-a/1.0.0/etag-a/README.md';
        const revBManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-b.json';
        const revBPkgKey = 'pkgs/official/pub-b/tool-a@1.0.0@etag-b.pkg';
        const revBAssetKey = 'official/plugin/revisions/pub-b/tool-a/1.0.0/etag-b/README.md';

        s3Objects.set(revAManifestKey, JSON.stringify(createManifest(revA)));
        s3Objects.set(revAPkgKey, 'revA-pkg');
        s3Objects.set(revAAssetKey, 'revA-readme');

        modelMocks.updateOne.mockImplementationOnce(
          async (filter: Record<string, any>, update: unknown, options?: { upsert?: boolean }) => {
            applyToolUpdate(filter, update, options);
            throw new Error('MongoNetworkError: socket closed after server commit');
          }
        );

        vi.resetModules();
        const {
          MARKETPLACE_TOOL_LIST_CACHE_TTL_MS,
          PluginRepo: PluginRepoProcessA,
          SUPERSEDED_REVISION_CLEANUP_DELAY_MS,
          SUPERSEDED_REVISION_CLEANUP_SWEEP_INTERVAL_MS
        } = await import('../../../src/service/plugin/repo');

        await expect(
          new PluginRepoProcessA().publishToolVersion({
            record: createManifest(revB),
            uploadObjects: async () => {
              s3Objects.set(revBPkgKey, 'revB-pkg');
              s3Objects.set(revBAssetKey, 'revB-readme');
            }
          })
        ).rejects.toThrow('MongoNetworkError: socket closed after server commit');
        vi.clearAllTimers();

        // 空闲接替副本仅运行定期扫表，没有任何后续上传或删除请求。
        vi.resetModules();
        const { startSupersededRevisionCleanupSweeper } =
          await import('../../../src/service/plugin/repo');
        const sweeper = startSupersededRevisionCleanupSweeper();
        try {
          // 10 分钟列表缓存 TTL 内：扫表已把 A 从单文档提升入独立回收队列并清理暂存字段，但 A 对象仍保持可读。
          await vi.advanceTimersByTimeAsync(MARKETPLACE_TOOL_LIST_CACHE_TTL_MS);
          expect(mongoDocs.get('tool-a@1.0.0')?.pendingCleanupRevisions).toBeUndefined();
          expect(activeCleanupDocs.size).toBe(1);
          expect(s3Objects.has(revAManifestKey)).toBe(true);
          expect(s3Objects.get(revAPkgKey)).toBe('revA-pkg');
          expect(s3Objects.get(revAAssetKey)).toBe('revA-readme');

          // 超过 11 分钟宽限期 + 扫表周期后，A 彻底回收，活跃版本 B 完整可读。
          await vi.advanceTimersByTimeAsync(
            SUPERSEDED_REVISION_CLEANUP_DELAY_MS -
              MARKETPLACE_TOOL_LIST_CACHE_TTL_MS +
              SUPERSEDED_REVISION_CLEANUP_SWEEP_INTERVAL_MS
          );

          expect(activeCleanupDocs.size).toBe(0);
          expect(s3Objects.has(revAManifestKey)).toBe(false);
          expect(s3Objects.has(revAPkgKey)).toBe(false);
          expect(s3Objects.has(revAAssetKey)).toBe(false);
          expect(s3Objects.has(revBManifestKey)).toBe(true);
          expect(s3Objects.get(revBPkgKey)).toBe('revB-pkg');
          expect(s3Objects.get(revBAssetKey)).toBe('revB-readme');
        } finally {
          clearInterval(sweeper);
          Reflect.deleteProperty(globalThis, 'marketplaceSupersededRevisionCleanupSweeper');
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('preserves staged superseded revision when promotion fails during delete and reclaims it after retry and grace window', async () => {
      vi.useFakeTimers();
      try {
        const revA = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-a',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-a.pkg',
          publishId: 'pub-a'
        });
        const revB = createIndex({
          pluginId: 'tool-a',
          version: '1.0.0',
          etag: 'etag-b',
          source: 'official',
          filename: 'tool-a@1.0.0@etag-b.pkg',
          publishId: 'pub-b'
        });
        const { mongoDocs, s3Objects, applyToolUpdate } = setupInMemoryStore([revA]);

        const revAManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-a.json';
        const revAPkgKey = 'pkgs/official/pub-a/tool-a@1.0.0@etag-a.pkg';
        const revAAssetKey = 'official/plugin/revisions/pub-a/tool-a/1.0.0/etag-a/README.md';
        const revBManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-b.json';
        const revBPkgKey = 'pkgs/official/pub-b/tool-a@1.0.0@etag-b.pkg';
        const revBAssetKey = 'official/plugin/revisions/pub-b/tool-a/1.0.0/etag-b/README.md';

        s3Objects.set(revAManifestKey, JSON.stringify(createManifest(revA)));
        s3Objects.set(revAPkgKey, 'revA-pkg');
        s3Objects.set(revAAssetKey, 'revA-readme');

        modelMocks.updateOne.mockImplementationOnce(
          async (filter: Record<string, any>, update: unknown, options?: { upsert?: boolean }) => {
            applyToolUpdate(filter, update, options);
            throw new Error('MongoNetworkError: response lost');
          }
        );

        const {
          MARKETPLACE_TOOL_LIST_CACHE_TTL_MS,
          PluginRepo,
          SUPERSEDED_REVISION_CLEANUP_DELAY_MS
        } = await import('../../../src/service/plugin/repo');
        const repo = new PluginRepo();

        await expect(
          repo.publishToolVersion({
            record: createManifest(revB),
            uploadObjects: async () => {
              s3Objects.set(revBPkgKey, 'revB-pkg');
              s3Objects.set(revBAssetKey, 'revB-readme');
            }
          })
        ).rejects.toThrow('MongoNetworkError: response lost');

        // 删除当前版本 B 时若提升暂存记录到独立回收队列失败，必须在删除索引前中止，防止丢失 A 的回收凭据。
        cleanupModelMocks.updateOne.mockRejectedValueOnce(new Error('Mongo write failed'));
        await expect(
          repo.deleteToolVersion({
            pluginId: 'tool-a',
            version: '1.0.0',
            source: 'official',
            etag: 'etag-b'
          })
        ).rejects.toThrow('Persist pending superseded marketplace revision cleanup failed');
        expect(mongoDocs.has('tool-a@1.0.0')).toBe(true);
        expect(mongoDocs.get('tool-a@1.0.0')?.pendingCleanupRevisions).toHaveLength(1);
        expect(s3Objects.has(revBManifestKey)).toBe(true);

        // Mongo 恢复后重试删除 B：A 在删索引前安全提升入队，B 立即被删除，A 在宽限期内保留、期满后自动回收。
        await repo.deleteToolVersion({
          pluginId: 'tool-a',
          version: '1.0.0',
          source: 'official',
          etag: 'etag-b'
        });

        expect(mongoDocs.size).toBe(0);
        expect(activeCleanupDocs.size).toBe(1);
        expect(s3Objects.has(revBManifestKey)).toBe(false);
        expect(s3Objects.has(revBPkgKey)).toBe(false);
        expect(s3Objects.has(revBAssetKey)).toBe(false);

        await vi.advanceTimersByTimeAsync(MARKETPLACE_TOOL_LIST_CACHE_TTL_MS);
        expect(s3Objects.has(revAManifestKey)).toBe(true);
        expect(s3Objects.get(revAPkgKey)).toBe('revA-pkg');
        expect(s3Objects.get(revAAssetKey)).toBe('revA-readme');

        await vi.advanceTimersByTimeAsync(
          SUPERSEDED_REVISION_CLEANUP_DELAY_MS - MARKETPLACE_TOOL_LIST_CACHE_TTL_MS
        );
        expect(activeCleanupDocs.size).toBe(0);
        expect(s3Objects.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
