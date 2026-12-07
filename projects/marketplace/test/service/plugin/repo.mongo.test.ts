import { randomUUID } from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const s3Objects = vi.hoisted(() => new Map<string, string>());

const s3Mocks = vi.hoisted(() => ({
  deleteObjectFromS3: vi.fn(async (objectKey: string) => {
    s3Objects.delete(objectKey);
  }),
  deleteObjectsByPrefixFromS3: vi.fn(async (prefix: string) => {
    for (const key of Array.from(s3Objects.keys())) {
      if (key.startsWith(prefix)) {
        s3Objects.delete(key);
      }
    }
    return { keys: [] as string[] };
  }),
  downloadBufferFromS3: vi.fn(async (objectKey: string) => {
    const val = s3Objects.get(objectKey);
    if (val === undefined) {
      throw new Error(`Missing S3 object: ${objectKey}`);
    }
    return Buffer.from(val);
  }),
  getPkgDownloadURLByKey: vi.fn((key: string) => `https://cdn.example.com/${key}`),
  getPkgFilename: vi.fn(
    ({ pluginId, version, etag }: { pluginId: string; version: string; etag: string }) =>
      `${pluginId}@${version}@${etag}.pkg`
  ),
  getPkgObjectKey: vi.fn(
    ({
      source,
      pluginId,
      version,
      filename,
      publishId
    }: {
      source?: string;
      pluginId: string;
      version: string;
      filename?: string;
      publishId?: string;
    }) =>
      publishId
        ? source && filename
          ? `pkgs/${source}/${publishId}/${filename}`
          : `pkgs/${pluginId}/${publishId}/${version}.pkg`
        : source && filename
          ? `pkgs/${source}/${filename}`
          : `pkgs/${pluginId}/${version}.pkg`
  ),
  getPluginAssetObjectKey: vi.fn(
    ({
      source,
      pluginId,
      version,
      etag,
      publishId,
      filePath
    }: {
      source?: string;
      pluginId: string;
      version: string;
      etag: string;
      publishId?: string;
      filePath: string[];
    }) =>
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
  getPluginAssetPrefix: vi.fn(
    ({
      source,
      pluginId,
      version,
      etag,
      publishId
    }: {
      source?: string;
      pluginId: string;
      version: string;
      etag: string;
      publishId?: string;
    }) =>
      publishId
        ? [source ?? 'system', 'plugin', 'revisions', publishId, pluginId, version, etag].join('/')
        : [source ?? 'assets', pluginId, version, etag].join('/')
  ),
  getPublicURLByKey: vi.fn((key: string) => `https://cdn.example.com/${key}`),
  getToolManifestObjectKey: vi.fn(
    ({
      source,
      pluginId,
      version,
      publishId
    }: {
      source?: string;
      pluginId: string;
      version: string;
      publishId?: string;
    }) =>
      source
        ? publishId
          ? `marketplace/tools/${source}/${pluginId}/${version}/${publishId}.json`
          : `marketplace/tools/${source}/${pluginId}/${version}.json`
        : publishId
          ? `marketplace/tools/${pluginId}/${version}/${publishId}.json`
          : `marketplace/tools/${pluginId}/${version}.json`
  ),
  uploadJsonToS3: vi.fn(async ({ objectKey, data }: { objectKey: string; data: unknown }) => {
    s3Objects.set(objectKey, JSON.stringify(data));
  })
}));

const loggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  warning: vi.fn(),
  error: vi.fn()
}));

vi.mock('../../../src/service/s3', () => s3Mocks);
vi.mock('../../../src/service/logger', () => ({
  LogCategories: {
    INFRA: {
      MONGO: 'mongo'
    },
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
  source?: 'official' | 'community';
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

const createDeferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const waitForCondition = async (
  predicate: () => Promise<boolean> | boolean,
  { timeoutMs = 5_000, intervalMs = 25 }: { timeoutMs?: number; intervalMs?: number } = {}
) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
};

const getIsolatedMongoUri = (sharedUri: string) => {
  const url = new URL(sharedUri);
  url.pathname = `/fastgpt_test_marketplace_repo_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
  return url.toString();
};

describe('PluginRepo (real MongoDB pipelines, locking & deferred revision cleanup)', () => {
  let replset: MongoMemoryReplSet | undefined;

  beforeAll(async () => {
    const sharedUri = process.env.FASTGPT_TEST_MONGODB_URI;
    let mongoUri: string;
    if (sharedUri) {
      mongoUri = getIsolatedMongoUri(sharedUri);
    } else {
      replset = await MongoMemoryReplSet.create({
        replSet: {
          count: 1,
          args: ['--setParameter', 'diagnosticDataCollectionEnabled=false']
        }
      });
      mongoUri = replset.getUri();
    }

    const { connectionMongo, connectMongo } = await import('../../../src/service/mongo');
    await connectMongo(connectionMongo, mongoUri);

    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const { MongoMarketplaceVersionLock } =
      await import('../../../src/service/mongo/models/versionLock');
    const { MongoMarketplaceRevisionCleanup } =
      await import('../../../src/service/mongo/models/revisionCleanup');

    await Promise.all([
      MongoMarketplaceTool.syncIndexes(),
      MongoMarketplaceVersionLock.syncIndexes(),
      MongoMarketplaceRevisionCleanup.syncIndexes()
    ]);
  }, 60_000);

  afterAll(async () => {
    const { connectionMongo } = await import('../../../src/service/mongo');
    await connectionMongo.connection.db?.dropDatabase();
    await connectionMongo.disconnect();
    Reflect.deleteProperty(globalThis, 'mongodb');
    if (replset) {
      await replset.stop();
    }
  }, 30_000);

  beforeEach(async () => {
    s3Objects.clear();
    Object.values(s3Mocks).forEach((mock) => {
      if (typeof mock === 'function' && 'mockClear' in mock) {
        mock.mockClear();
      }
    });
    loggerMocks.info.mockClear();
    loggerMocks.warning.mockClear();
    loggerMocks.error.mockClear();
    Reflect.deleteProperty(globalThis, 'marketplacePluginManifestCache');
    if (globalThis.marketplaceSupersededRevisionCleanupSweeper) {
      clearInterval(globalThis.marketplaceSupersededRevisionCleanupSweeper);
      Reflect.deleteProperty(globalThis, 'marketplaceSupersededRevisionCleanupSweeper');
    }

    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const { MongoMarketplaceVersionLock } =
      await import('../../../src/service/mongo/models/versionLock');
    const { MongoMarketplaceRevisionCleanup } =
      await import('../../../src/service/mongo/models/revisionCleanup');

    await Promise.all([
      MongoMarketplaceTool.deleteMany({}),
      MongoMarketplaceVersionLock.deleteMany({}),
      MongoMarketplaceRevisionCleanup.deleteMany({})
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (globalThis.marketplaceSupersededRevisionCleanupSweeper) {
      clearInterval(globalThis.marketplaceSupersededRevisionCleanupSweeper);
      Reflect.deleteProperty(globalThis, 'marketplaceSupersededRevisionCleanupSweeper');
    }
  });

  it('keeps fresh inserts clean, unsets legacy inline fields on overwrite, and cleans up superseded objects', async () => {
    const { MongoMarketplaceTool, MarketplaceToolIndexZodSchema } =
      await import('../../../src/service/mongo/models/tool');
    const { PluginRepo } = await import('../../../src/service/plugin/repo');

    // 验证稀疏索引已正确创建。
    const indexes = await MongoMarketplaceTool.collection.indexes();
    const pendingIdx = indexes.find((idx) => idx.name === 'fg_mp_tool_pending_cleanup');
    expect(pendingIdx?.sparse).toBe(true);

    const repo = new PluginRepo({ supersededCleanupDelayMs: 0 });

    // 1. 首次插入：不应落入 pendingCleanupRevisions 字段。
    const freshRecord = createManifest(
      createIndex({
        pluginId: 'tool-fresh',
        version: '1.0.0',
        etag: 'etag-1',
        source: 'official',
        publishId: 'pub-fresh'
      })
    );
    await repo.publishToolVersion({ record: freshRecord });
    const freshDoc = await MongoMarketplaceTool.collection.findOne({
      pluginId: 'tool-fresh',
      version: '1.0.0'
    });
    expect(freshDoc?.publishId).toBe('pub-fresh');
    expect('pendingCleanupRevisions' in (freshDoc ?? {})).toBe(false);

    // 2. 遗留文档（无 source/filename/publishId 且含旧内联字段）被覆盖后：
    //    保留原 createTime、清理内联字段、不向普通索引查询泄露暂存字段、旧 S3 对象被回收。
    const legacyCreateTime = new Date('2024-01-01T00:00:00.000Z');
    await MongoMarketplaceTool.collection.insertOne({
      type: 'tool',
      pluginId: 'tool-a',
      version: '1.0.0',
      etag: 'old-etag',
      tool: { legacy: true },
      downloadObjectKey: 'pkgs/tool-a/1.0.0.pkg',
      downloadUrl: 'https://cdn.example.com/pkgs/tool-a/1.0.0.pkg',
      readmeUrl: 'https://cdn.example.com/tool-a/README.md',
      readmeUrls: { en: 'https://cdn.example.com/tool-a/README.md' },
      size: 123,
      createTime: legacyCreateTime,
      updateTime: legacyCreateTime
    });
    s3Objects.set('marketplace/tools/tool-a/1.0.0.json', '{}');
    s3Objects.set('pkgs/tool-a/1.0.0.pkg', 'old-pkg');
    s3Objects.set('assets/tool-a/1.0.0/old-etag/icon.svg', 'old-icon');

    const nextRecord = createManifest(
      createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'new-etag',
        source: 'official',
        publishId: 'pub-1'
      })
    );
    await repo.publishToolVersion({ record: nextRecord });

    const rawDoc = await MongoMarketplaceTool.collection.findOne({
      pluginId: 'tool-a',
      version: '1.0.0'
    });
    expect(rawDoc).toBeTruthy();
    expect(rawDoc?.publishId).toBe('pub-1');
    expect(rawDoc?.createTime).toEqual(legacyCreateTime);
    expect('tool' in (rawDoc ?? {})).toBe(false);
    expect('downloadObjectKey' in (rawDoc ?? {})).toBe(false);
    expect('downloadUrl' in (rawDoc ?? {})).toBe(false);
    expect('readmeUrl' in (rawDoc ?? {})).toBe(false);
    expect('readmeUrls' in (rawDoc ?? {})).toBe(false);
    expect('size' in (rawDoc ?? {})).toBe(false);
    expect('pendingCleanupRevisions' in (rawDoc ?? {})).toBe(false);
    expect('pendingCleanupRevisions' in MarketplaceToolIndexZodSchema.parse(rawDoc)).toBe(false);

    expect(s3Objects.has('marketplace/tools/tool-a/1.0.0.json')).toBe(false);
    expect(s3Objects.has('pkgs/tool-a/1.0.0.pkg')).toBe(false);
    expect(s3Objects.has('assets/tool-a/1.0.0/old-etag/icon.svg')).toBe(false);
    expect(s3Objects.has('marketplace/tools/official/tool-a/1.0.0/pub-1.json')).toBe(true);
  });

  it('reports failed asset keys without failing a completed version publish and keeps cleanup task for retry', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const { MongoMarketplaceRevisionCleanup } =
      await import('../../../src/service/mongo/models/revisionCleanup');
    const { PluginRepo } = await import('../../../src/service/plugin/repo');

    await MongoMarketplaceTool.collection.insertOne(
      createIndex({ pluginId: 'tool-a', version: '1.0.0', etag: 'old-etag' })
    );
    s3Mocks.deleteObjectsByPrefixFromS3.mockResolvedValueOnce({
      keys: ['assets/tool-a/1.0.0/old-etag/failed.svg']
    });

    const record = createManifest(
      createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'new-etag',
        source: 'official',
        publishId: 'pub-2'
      })
    );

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
    expect(await MongoMarketplaceRevisionCleanup.countDocuments({})).toBe(1);
  });

  it('serializes same-ETag re-upload and overlapping delete across two independent module instances (upload first)', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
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
    await MongoMarketplaceTool.collection.insertOne(initial);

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

    // 构造两个无进程内共享状态的独立模块实例，仅通过真实 MongoDB 锁集合互斥。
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
    expect(s3Objects.has(newManifestKey)).toBe(true);
    expect(s3Objects.has(newPkgKey)).toBe(true);

    releasePublish.resolve();
    await Promise.all([uploadPromise, deletePromise]);

    expect(
      await MongoMarketplaceTool.collection.findOne({ pluginId: 'tool-a', version: '1.0.0' })
    ).toBeNull();
    expect(s3Objects.size).toBe(0);
  });

  it('serializes delete and overlapping same-ETag re-upload across two independent module instances (delete first)', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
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
    await MongoMarketplaceTool.collection.insertOne(initial);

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
      expect(uploadStarted).toBe(false);
      expect(s3Objects.has(newPkgKey)).toBe(false);
    } finally {
      releaseDelete.resolve();
    }
    await Promise.all([deletePromise, uploadPromise]);

    const committed = await MongoMarketplaceTool.collection.findOne({
      pluginId: 'tool-a',
      version: '1.0.0'
    });
    expect(committed?.etag).toBe('etag-same');
    expect(committed?.publishId).toBe('pub-new');
    expect(s3Objects.has(oldManifestKey)).toBe(false);
    expect(s3Objects.has(oldPkgKey)).toBe(false);
    expect(s3Objects.has(oldAssetKey)).toBe(false);
    expect(s3Objects.has(newManifestKey)).toBe(true);
    expect(s3Objects.get(newPkgKey)).toBe('reuploaded-pkg');
    expect(s3Objects.get(newAssetKey)).toBe('reuploaded-readme');
  });

  it('rejects stale-ETag delete with 409 after concurrent new-ETag republish completes', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const initial = createIndex({
      pluginId: 'tool-a',
      version: '1.0.0',
      etag: 'etag-old',
      source: 'official',
      filename: 'tool-a@1.0.0@etag-old.pkg'
    });
    const updatedManifest = createManifest(
      createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'etag-new',
        source: 'official',
        filename: 'tool-a@1.0.0@etag-new.pkg',
        publishId: 'pub-new'
      })
    );
    await MongoMarketplaceTool.collection.insertOne(initial);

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

    const committed = await MongoMarketplaceTool.collection.findOne({
      pluginId: 'tool-a',
      version: '1.0.0'
    });
    expect(committed?.etag).toBe('etag-new');
    expect(committed?.publishId).toBe('pub-new');
    expect(s3Objects.has(newManifestKey)).toBe(true);
    expect(JSON.parse(s3Objects.get(newManifestKey) ?? '{}').etag).toBe('etag-new');
    expect(s3Objects.get(newPkgKey)).toBe('new-pkg');
    expect(s3Objects.get(newAssetKey)).toBe('new-readme');
    expect(s3Objects.has(oldManifestKey)).toBe(false);
    expect(s3Objects.has(oldPkgKey)).toBe(false);
    expect(s3Objects.has(oldAssetKey)).toBe(false);
  });

  it('isolates and reclaims late-finishing PUT after lease expiry and concurrent delete without resurrecting deleted keys', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const { MongoMarketplaceVersionLock } =
      await import('../../../src/service/mongo/models/versionLock');

    const committed = createIndex({
      pluginId: 'tool-a',
      version: '1.0.0',
      etag: 'etag-same',
      source: 'official',
      filename: 'tool-a@1.0.0@etag-same.pkg'
    });
    await MongoMarketplaceTool.collection.insertOne(committed);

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

    // 模拟服务端锁到期并被并发删除抢占。
    const lockKey = JSON.stringify(['tool-a', '1.0.0']);
    await MongoMarketplaceVersionLock.updateOne(
      { _id: lockKey },
      { $set: { expiredTime: new Date(Date.now() - 1_000) } }
    );

    await repo.deleteToolVersion({
      pluginId: 'tool-a',
      version: '1.0.0',
      source: 'official',
      etag: 'etag-same'
    });

    expect(
      await MongoMarketplaceTool.collection.findOne({ pluginId: 'tool-a', version: '1.0.0' })
    ).toBeNull();
    expect(s3Objects.has(legacyManifestKey)).toBe(false);
    expect(s3Objects.has(legacyPkgKey)).toBe(false);
    expect(s3Objects.has(legacyAssetKey)).toBe(false);

    finishLatePut.resolve();

    await expect(stalePublishPromise).rejects.toSatisfy(
      (err: unknown) => err instanceof MarketplaceVersionLockLostError && err.status === 503
    );

    expect(
      await MongoMarketplaceTool.collection.findOne({ pluginId: 'tool-a', version: '1.0.0' })
    ).toBeNull();
    expect(s3Objects.size).toBe(0);
  });

  it('rejects commit with 503 and cleans up uncommitted objects when lock is preempted right before Mongo update', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const { MongoMarketplaceVersionLock } =
      await import('../../../src/service/mongo/models/versionLock');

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

    s3Mocks.uploadJsonToS3.mockImplementationOnce(
      async ({ objectKey, data }: { objectKey: string; data: unknown }) => {
        s3Objects.set(objectKey, JSON.stringify(data));
        await MongoMarketplaceVersionLock.updateOne(
          { _id: JSON.stringify(['tool-a', '1.0.0']) },
          {
            $set: {
              ownerToken: 'preempting-owner',
              expiredTime: new Date(Date.now() + 30_000)
            }
          }
        );
      }
    );

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    const { MarketplaceVersionLockLostError } =
      await import('../../../src/service/plugin/versionLock');

    const updateOneSpy = vi.spyOn(MongoMarketplaceTool, 'updateOne');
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

    expect(updateOneSpy).not.toHaveBeenCalled();
    expect(
      await MongoMarketplaceTool.collection.findOne({ pluginId: 'tool-a', version: '1.0.0' })
    ).toBeNull();
    expect(s3Objects.has(manifestKey)).toBe(false);
    expect(s3Objects.has(pkgKey)).toBe(false);
    expect(s3Objects.has(assetKey)).toBe(false);
    expect(s3Objects.size).toBe(0);
    const lockDoc = await MongoMarketplaceVersionLock.collection.findOne({
      _id: JSON.stringify(['tool-a', '1.0.0']) as any
    });
    expect(lockDoc?.ownerToken).toBe('preempting-owner');
  });

  it('releases the version lock and cleans up uncommitted objects when publish fails so subsequent operations proceed', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const initial = createIndex({
      pluginId: 'tool-a',
      version: '1.0.0',
      etag: 'etag-1',
      source: 'official',
      filename: 'tool-a@1.0.0@etag-1.pkg'
    });
    await MongoMarketplaceTool.collection.insertOne(initial);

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
    expect(
      await MongoMarketplaceTool.collection.findOne({ pluginId: 'tool-a', version: '1.0.0' })
    ).toBeNull();
  });

  it('preserves publishId objects when Mongo updateOne fails with an indeterminate write outcome', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const initial = createIndex({
      pluginId: 'tool-a',
      version: '1.0.0',
      etag: 'etag-1',
      source: 'official',
      filename: 'tool-a@1.0.0@etag-1.pkg',
      publishId: 'pub-old'
    });
    const nextRecord = createManifest(
      createIndex({
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'etag-2',
        source: 'official',
        filename: 'tool-a@1.0.0@etag-2.pkg',
        publishId: 'pub-indeterminate'
      })
    );
    await MongoMarketplaceTool.collection.insertOne(initial);

    const manifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-indeterminate.json';
    const pkgKey = 'pkgs/official/pub-indeterminate/tool-a@1.0.0@etag-2.pkg';
    const assetKey = 'official/plugin/revisions/pub-indeterminate/tool-a/1.0.0/etag-2/README.md';

    const realUpdateOne = MongoMarketplaceTool.updateOne.bind(MongoMarketplaceTool);
    vi.spyOn(MongoMarketplaceTool, 'updateOne').mockImplementationOnce((async (...args: any[]) => {
      await (realUpdateOne as (...params: any[]) => Promise<unknown>)(...args);
      throw new Error('MongoNetworkError: connection closed before response');
    }) as any);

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

    const committed = await MongoMarketplaceTool.collection.findOne({
      pluginId: 'tool-a',
      version: '1.0.0'
    });
    expect(committed?.publishId).toBe('pub-indeterminate');
    expect(committed?.pendingCleanupRevisions).toHaveLength(1);
    expect(committed?.pendingCleanupRevisions[0].publishId).toBe('pub-old');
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
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const { MongoMarketplaceRevisionCleanup } =
      await import('../../../src/service/mongo/models/revisionCleanup');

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
    await MongoMarketplaceTool.collection.insertOne(initial);

    const oldManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-1.json';
    const oldPkgKey = 'pkgs/official/pub-1/tool-a@1.0.0@etag-same.pkg';
    const oldAssetKey = 'official/plugin/revisions/pub-1/tool-a/1.0.0/etag-same/README.md';
    s3Objects.set(oldManifestKey, JSON.stringify(createManifest(initial)));
    s3Objects.set(oldPkgKey, 'old-pkg');
    s3Objects.set(oldAssetKey, 'old-readme');

    const newManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-2.json';
    const newPkgKey = 'pkgs/official/pub-2/tool-a@1.0.0@etag-same.pkg';
    const newAssetKey = 'official/plugin/revisions/pub-2/tool-a/1.0.0/etag-same/README.md';

    const { MARKETPLACE_TOOL_LIST_CACHE_TTL_MS, PluginRepo, SUPERSEDED_REVISION_CLEANUP_DELAY_MS } =
      await import('../../../src/service/plugin/repo');

    expect(SUPERSEDED_REVISION_CLEANUP_DELAY_MS).toBeGreaterThan(
      MARKETPLACE_TOOL_LIST_CACHE_TTL_MS
    );

    const repo = new PluginRepo();
    const beforePublishMs = Date.now();
    await repo.publishToolVersion({
      record: nextRecord,
      uploadObjects: async () => {
        s3Objects.set(newPkgKey, 'new-pkg');
        s3Objects.set(newAssetKey, 'new-readme');
      }
    });

    const activeDoc = await MongoMarketplaceTool.collection.findOne({
      pluginId: 'tool-a',
      version: '1.0.0'
    });
    expect(activeDoc?.publishId).toBe('pub-2');
    expect('pendingCleanupRevisions' in (activeDoc ?? {})).toBe(false);

    // 持久化回收任务的 deleteAfter 由真实 MongoDB $$NOW 设定，严格晚于 10 分钟列表缓存 TTL。
    const queuedTask = await MongoMarketplaceRevisionCleanup.findOne({}).lean();
    expect(queuedTask?.publishId).toBe('pub-1');
    expect(queuedTask?.deleteAfter).toBeInstanceOf(Date);
    expect(queuedTask!.deleteAfter.getTime()).toBeGreaterThanOrEqual(
      beforePublishMs + SUPERSEDED_REVISION_CLEANUP_DELAY_MS - 2_000
    );

    // 宽限期内即使主动扫表也绝不删除旧对象。
    await expect(repo.cleanupDueSupersededRevisions()).resolves.toBe(0);
    expect(s3Objects.has(oldManifestKey)).toBe(true);
    expect(s3Objects.get(oldPkgKey)).toBe('old-pkg');
    expect(s3Objects.get(oldAssetKey)).toBe('old-readme');

    // 模拟宽限期满（deleteAfter <= $$NOW）：旧对象回收干净，新对象保持完整。
    await MongoMarketplaceRevisionCleanup.updateMany(
      {},
      { $set: { deleteAfter: new Date(Date.now() - 1_000) } }
    );
    await expect(repo.cleanupDueSupersededRevisions()).resolves.toBe(1);
    expect(await MongoMarketplaceRevisionCleanup.countDocuments({})).toBe(0);
    expect(s3Objects.has(oldManifestKey)).toBe(false);
    expect(s3Objects.has(oldPkgKey)).toBe(false);
    expect(s3Objects.has(oldAssetKey)).toBe(false);
    expect(s3Objects.has(newManifestKey)).toBe(true);
    expect(s3Objects.get(newPkgKey)).toBe('new-pkg');
    expect(s3Objects.get(newAssetKey)).toBe('new-readme');
  });

  it('skips deferred superseded cleanup when active index check fails or still references the candidate revision', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const { MongoMarketplaceRevisionCleanup } =
      await import('../../../src/service/mongo/models/revisionCleanup');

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
    await MongoMarketplaceTool.collection.insertOne(initial);

    const oldManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-1.json';
    const oldPkgKey = 'pkgs/official/pub-1/tool-a@1.0.0@etag-1.pkg';
    const oldAssetKey = 'official/plugin/revisions/pub-1/tool-a/1.0.0/etag-1/README.md';
    s3Objects.set(oldManifestKey, JSON.stringify(createManifest(initial)));
    s3Objects.set(oldPkgKey, 'old-pkg');
    s3Objects.set(oldAssetKey, 'old-readme');

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    const repo = new PluginRepo();

    // 场景 1：到期回收时权威索引已被回滚为仍指向 pub-1，必须跳过删除。
    await repo.publishToolVersion({
      record: nextRecord,
      uploadObjects: async () => {
        s3Objects.set('pkgs/official/pub-2/tool-a@1.0.0@etag-2.pkg', 'new-pkg');
      }
    });
    await MongoMarketplaceTool.collection.replaceOne(
      { pluginId: 'tool-a', version: '1.0.0' },
      initial
    );
    await MongoMarketplaceRevisionCleanup.updateMany(
      {},
      { $set: { deleteAfter: new Date(Date.now() - 1_000) } }
    );

    await expect(repo.cleanupDueSupersededRevisions()).resolves.toBe(1);
    expect(s3Objects.has(oldManifestKey)).toBe(true);
    expect(s3Objects.get(oldPkgKey)).toBe('old-pkg');
    expect(s3Objects.get(oldAssetKey)).toBe('old-readme');

    // 场景 2：到期回收复核权威索引时 MongoDB 查询异常，必须记录告警并保留任务待重试。
    await repo.publishToolVersion({
      record: nextRecord,
      uploadObjects: async () => {
        s3Objects.set('pkgs/official/pub-2/tool-a@1.0.0@etag-2.pkg', 'new-pkg');
      }
    });
    await MongoMarketplaceRevisionCleanup.updateMany(
      {},
      { $set: { deleteAfter: new Date(Date.now() - 1_000) } }
    );
    vi.spyOn(MongoMarketplaceTool, 'findOne').mockImplementationOnce(
      () => ({ lean: vi.fn().mockRejectedValue(new Error('Mongo read timeout')) }) as any
    );

    await expect(repo.cleanupDueSupersededRevisions()).resolves.toBe(0);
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
    expect(await MongoMarketplaceRevisionCleanup.countDocuments({})).toBe(1);
  });

  it('reclaims superseded revision after writer process exits when replacement process deletes current version past grace window', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const { MongoMarketplaceRevisionCleanup } =
      await import('../../../src/service/mongo/models/revisionCleanup');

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

    const rev1ManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-1.json';
    const rev1PkgKey = 'pkgs/official/pub-1/tool-a@1.0.0@etag-1.pkg';
    const rev1AssetKey = 'official/plugin/revisions/pub-1/tool-a/1.0.0/etag-1/README.md';
    const rev2ManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-2.json';
    const rev2PkgKey = 'pkgs/official/pub-2/tool-a@1.0.0@etag-2.pkg';
    const rev2AssetKey = 'official/plugin/revisions/pub-2/tool-a/1.0.0/etag-2/README.md';

    vi.resetModules();
    const { PluginRepo: PluginRepoProcessA } = await import('../../../src/service/plugin/repo');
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

    expect(await MongoMarketplaceRevisionCleanup.countDocuments({})).toBe(1);

    // 接替进程 B 启动（独立模块实例，无进程 A 的任何进程内状态）。
    vi.resetModules();
    const { PluginRepo: PluginRepoProcessB } = await import('../../../src/service/plugin/repo');
    expect(PluginRepoProcessB).not.toBe(PluginRepoProcessA);
    const processB = new PluginRepoProcessB();

    // 宽限期内：主动扫表不会删除 rev1。
    await expect(processB.cleanupDueSupersededRevisions()).resolves.toBe(0);
    expect(s3Objects.has(rev1ManifestKey)).toBe(true);
    expect(s3Objects.get(rev1PkgKey)).toBe('rev1-pkg');
    expect(s3Objects.get(rev1AssetKey)).toBe('rev1-readme');

    // 过宽限期后接替进程删除当前版本 rev2：rev2 与历史 rev1 均被回收干净。
    await MongoMarketplaceRevisionCleanup.updateMany(
      {},
      { $set: { deleteAfter: new Date(Date.now() - 1_000) } }
    );
    await processB.deleteToolVersion({
      pluginId: 'tool-a',
      version: '1.0.0',
      source: 'official',
      etag: 'etag-2'
    });

    expect(await MongoMarketplaceTool.countDocuments({})).toBe(0);
    expect(await MongoMarketplaceRevisionCleanup.countDocuments({})).toBe(0);
    expect(s3Objects.has(rev2ManifestKey)).toBe(false);
    expect(s3Objects.has(rev2PkgKey)).toBe(false);
    expect(s3Objects.has(rev2AssetKey)).toBe(false);
    expect(s3Objects.has(rev1ManifestKey)).toBe(false);
    expect(s3Objects.has(rev1PkgKey)).toBe(false);
    expect(s3Objects.has(rev1AssetKey)).toBe(false);
    expect(s3Objects.size).toBe(0);
  });

  it('reclaims superseded revision after writer process exits via idle replacement replica sweeper', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const { MongoMarketplaceRevisionCleanup } =
      await import('../../../src/service/mongo/models/revisionCleanup');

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
    await MongoMarketplaceTool.collection.insertOne(rev1);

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
    const { PluginRepo: PluginRepoProcessA } = await import('../../../src/service/plugin/repo');
    await new PluginRepoProcessA().publishToolVersion({
      record: createManifest(rev2),
      uploadObjects: async () => {
        s3Objects.set(rev2PkgKey, 'rev2-pkg');
        s3Objects.set(rev2AssetKey, 'rev2-readme');
      }
    });

    // 模拟宽限期已过，空闲接替副本仅启动定期扫表（无任何写流量）。
    await MongoMarketplaceRevisionCleanup.updateMany(
      {},
      { $set: { deleteAfter: new Date(Date.now() - 1_000) } }
    );

    vi.resetModules();
    const { startSupersededRevisionCleanupSweeper } =
      await import('../../../src/service/plugin/repo');
    const sweeper = startSupersededRevisionCleanupSweeper(40);
    try {
      await waitForCondition(
        async () => (await MongoMarketplaceRevisionCleanup.countDocuments({})) === 0
      );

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
  });

  it('retains persisted cleanup record for retry after claim lease expires when S3 deletion partially fails', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const { MongoMarketplaceRevisionCleanup } =
      await import('../../../src/service/mongo/models/revisionCleanup');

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
    await MongoMarketplaceTool.collection.insertOne(rev1);

    const rev1ManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-1.json';
    const rev1PkgKey = 'pkgs/official/pub-1/tool-a@1.0.0@etag-1.pkg';
    const rev1AssetKey = 'official/plugin/revisions/pub-1/tool-a/1.0.0/etag-1/README.md';
    s3Objects.set(rev1ManifestKey, JSON.stringify(createManifest(rev1)));
    s3Objects.set(rev1PkgKey, 'rev1-pkg');
    s3Objects.set(rev1AssetKey, 'rev1-readme');

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
    const repo = new PluginRepo();

    await repo.publishToolVersion({
      record: createManifest(rev2),
      uploadObjects: async () => {
        s3Objects.set('pkgs/official/pub-2/tool-a@1.0.0@etag-2.pkg', 'rev2-pkg');
      }
    });

    await MongoMarketplaceRevisionCleanup.updateMany(
      {},
      { $set: { deleteAfter: new Date(Date.now() - 1_000) } }
    );

    // 首次到期清理时 S3 附件前缀删除部分失败：任务保留且带有认领租约，不被同一轮立刻重复认领。
    s3Mocks.deleteObjectsByPrefixFromS3.mockResolvedValueOnce({
      keys: [rev1AssetKey]
    });

    await expect(repo.cleanupDueSupersededRevisions()).resolves.toBe(0);
    const claimedDoc = await MongoMarketplaceRevisionCleanup.findOne({}).lean();
    expect(claimedDoc?.claimToken).toBeTruthy();
    expect(claimedDoc?.claimedUntil).toBeInstanceOf(Date);
    expect(s3Objects.has(rev1AssetKey)).toBe(true);

    // 认领租约尚未过期前再次扫表不会重复认领。
    await expect(repo.cleanupDueSupersededRevisions()).resolves.toBe(0);

    // 认领租约过期且 S3 恢复后，下一次扫表重新认领并彻底清理残留附件及任务文档。
    await MongoMarketplaceRevisionCleanup.updateMany(
      {},
      { $set: { claimedUntil: new Date(Date.now() - 1_000) } }
    );
    await expect(repo.cleanupDueSupersededRevisions()).resolves.toBe(1);
    expect(await MongoMarketplaceRevisionCleanup.countDocuments({})).toBe(0);
    expect(s3Objects.has(rev1AssetKey)).toBe(false);
  });

  it('atomically stages superseded revision during lost-response overwrite commit (with IXSCAN) and reclaims it via replacement retry/delete after grace window', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const { MongoMarketplaceRevisionCleanup } =
      await import('../../../src/service/mongo/models/revisionCleanup');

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
    await MongoMarketplaceTool.collection.insertOne(revA);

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

    // 模拟 A -> B 的真实 MongoDB updateOne 在服务端原子提交，但客户端断连丢应答。
    const realUpdateOne = MongoMarketplaceTool.updateOne.bind(MongoMarketplaceTool);
    vi.spyOn(MongoMarketplaceTool, 'updateOne').mockImplementationOnce((async (...args: any[]) => {
      await (realUpdateOne as (...params: any[]) => Promise<unknown>)(...args);
      throw new Error('MongoNetworkError: connection reset after server commit');
    }) as any);

    vi.resetModules();
    const { PluginRepo: PluginRepoProcessA } = await import('../../../src/service/plugin/repo');

    await expect(
      new PluginRepoProcessA().publishToolVersion({
        record: createManifest(revB),
        uploadObjects: async () => {
          s3Objects.set(revBPkgKey, 'revB-pkg');
          s3Objects.set(revBAssetKey, 'revB-readme');
        }
      })
    ).rejects.toThrow('MongoNetworkError: connection reset after server commit');

    // 写后丢应答未执行独立入队，但单文档内已原子暂存 A，且 B 完整可读。
    expect(await MongoMarketplaceRevisionCleanup.countDocuments({})).toBe(0);
    const docAfterLostAck = await MongoMarketplaceTool.collection.findOne({
      pluginId: 'tool-a',
      version: '1.0.0'
    });
    expect(docAfterLostAck?.publishId).toBe('pub-b');
    expect(docAfterLostAck?.pendingCleanupRevisions).toHaveLength(1);
    expect(docAfterLostAck?.pendingCleanupRevisions[0].publishId).toBe('pub-a');
    expect(s3Objects.has(revBManifestKey)).toBe(true);
    expect(s3Objects.get(revBPkgKey)).toBe('revB-pkg');
    expect(s3Objects.get(revBAssetKey)).toBe('revB-readme');

    // 验证稀疏索引 fg_mp_tool_pending_cleanup 命中 IXSCAN。
    const explain = await MongoMarketplaceTool.collection
      .find(
        { 'pendingCleanupRevisions.deleteAfter': { $gte: new Date(0) } },
        { projection: { pluginId: 1, version: 1, pendingCleanupRevisions: 1 } }
      )
      .explain('executionStats');
    const winningPlanJson = JSON.stringify(explain.queryPlanner ?? explain);
    expect(winningPlanJson).toContain('fg_mp_tool_pending_cleanup');
    expect(winningPlanJson).toContain('IXSCAN');

    // 接替进程 B 启动后重试发布 C：一并将暂存的 A 与新覆盖的 B 提升入队并移除暂存字段。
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

    const docAfterRetryC = await MongoMarketplaceTool.collection.findOne({
      pluginId: 'tool-a',
      version: '1.0.0'
    });
    expect(docAfterRetryC?.publishId).toBe('pub-c');
    expect('pendingCleanupRevisions' in (docAfterRetryC ?? {})).toBe(false);
    expect(s3Objects.has(revCManifestKey)).toBe(true);
    expect(await MongoMarketplaceRevisionCleanup.countDocuments({})).toBe(2);

    // 宽限期内 A 与 B 均保持可读。
    await expect(processB.cleanupDueSupersededRevisions()).resolves.toBe(0);
    expect(s3Objects.has(revAManifestKey)).toBe(true);
    expect(s3Objects.get(revAPkgKey)).toBe('revA-pkg');
    expect(s3Objects.get(revAAssetKey)).toBe('revA-readme');
    expect(s3Objects.has(revBManifestKey)).toBe(true);

    // 宽限期满后接替进程删除当前版本 C：C 以及被覆盖的 A、B 全部回收干净。
    await MongoMarketplaceRevisionCleanup.updateMany(
      {},
      { $set: { deleteAfter: new Date(Date.now() - 1_000) } }
    );
    await processB.deleteToolVersion({
      pluginId: 'tool-a',
      version: '1.0.0',
      source: 'official',
      etag: 'etag-c'
    });

    expect(await MongoMarketplaceTool.countDocuments({})).toBe(0);
    expect(await MongoMarketplaceRevisionCleanup.countDocuments({})).toBe(0);
    expect(s3Objects.size).toBe(0);
  });

  it('reclaims superseded revision after lost-response overwrite commit via idle replacement sweeper while keeping new revision readable', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const { MongoMarketplaceRevisionCleanup } =
      await import('../../../src/service/mongo/models/revisionCleanup');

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
    await MongoMarketplaceTool.collection.insertOne(revA);

    const revAManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-a.json';
    const revAPkgKey = 'pkgs/official/pub-a/tool-a@1.0.0@etag-a.pkg';
    const revAAssetKey = 'official/plugin/revisions/pub-a/tool-a/1.0.0/etag-a/README.md';
    const revBManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-b.json';
    const revBPkgKey = 'pkgs/official/pub-b/tool-a@1.0.0@etag-b.pkg';
    const revBAssetKey = 'official/plugin/revisions/pub-b/tool-a/1.0.0/etag-b/README.md';

    s3Objects.set(revAManifestKey, JSON.stringify(createManifest(revA)));
    s3Objects.set(revAPkgKey, 'revA-pkg');
    s3Objects.set(revAAssetKey, 'revA-readme');

    const realUpdateOne = MongoMarketplaceTool.updateOne.bind(MongoMarketplaceTool);
    vi.spyOn(MongoMarketplaceTool, 'updateOne').mockImplementationOnce((async (...args: any[]) => {
      await (realUpdateOne as (...params: any[]) => Promise<unknown>)(...args);
      throw new Error('MongoNetworkError: socket closed after server commit');
    }) as any);

    vi.resetModules();
    const { PluginRepo: PluginRepoProcessA } = await import('../../../src/service/plugin/repo');

    await expect(
      new PluginRepoProcessA().publishToolVersion({
        record: createManifest(revB),
        uploadObjects: async () => {
          s3Objects.set(revBPkgKey, 'revB-pkg');
          s3Objects.set(revBAssetKey, 'revB-readme');
        }
      })
    ).rejects.toThrow('MongoNetworkError: socket closed after server commit');

    // 空闲接替副本仅启动定期扫表，无任何后续上传或删除。
    vi.resetModules();
    const { startSupersededRevisionCleanupSweeper } =
      await import('../../../src/service/plugin/repo');
    const sweeper = startSupersededRevisionCleanupSweeper(40);
    try {
      // 宽限期内：扫表已把 A 提升入独立回收队列并移除暂存字段，但 A 对象仍保持可读。
      await waitForCondition(async () => {
        const [queueCount, doc] = await Promise.all([
          MongoMarketplaceRevisionCleanup.countDocuments({}),
          MongoMarketplaceTool.collection.findOne({ pluginId: 'tool-a', version: '1.0.0' })
        ]);
        return queueCount === 1 && doc !== null && !('pendingCleanupRevisions' in doc);
      });
      const docAfterPromote = await MongoMarketplaceTool.collection.findOne({
        pluginId: 'tool-a',
        version: '1.0.0'
      });
      expect('pendingCleanupRevisions' in (docAfterPromote ?? {})).toBe(false);
      expect(s3Objects.has(revAManifestKey)).toBe(true);
      expect(s3Objects.get(revAPkgKey)).toBe('revA-pkg');
      expect(s3Objects.get(revAAssetKey)).toBe('revA-readme');

      // 宽限期满后，定期扫表彻底回收 A，同时活跃版本 B 完整可读。
      await MongoMarketplaceRevisionCleanup.updateMany(
        {},
        { $set: { deleteAfter: new Date(Date.now() - 1_000) } }
      );
      await waitForCondition(
        async () => (await MongoMarketplaceRevisionCleanup.countDocuments({})) === 0
      );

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
  });

  it('preserves staged superseded revision when promotion fails during delete, preserves later deleteAfter/claimToken on re-promotion, and reclaims after grace window', async () => {
    const { MongoMarketplaceTool } = await import('../../../src/service/mongo/models/tool');
    const { MongoMarketplaceRevisionCleanup, getMarketplaceRevisionCleanupKey } =
      await import('../../../src/service/mongo/models/revisionCleanup');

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
    await MongoMarketplaceTool.collection.insertOne(revA);

    const revAManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-a.json';
    const revAPkgKey = 'pkgs/official/pub-a/tool-a@1.0.0@etag-a.pkg';
    const revAAssetKey = 'official/plugin/revisions/pub-a/tool-a/1.0.0/etag-a/README.md';
    const revBManifestKey = 'marketplace/tools/official/tool-a/1.0.0/pub-b.json';
    const revBPkgKey = 'pkgs/official/pub-b/tool-a@1.0.0@etag-b.pkg';
    const revBAssetKey = 'official/plugin/revisions/pub-b/tool-a/1.0.0/etag-b/README.md';

    s3Objects.set(revAManifestKey, JSON.stringify(createManifest(revA)));
    s3Objects.set(revAPkgKey, 'revA-pkg');
    s3Objects.set(revAAssetKey, 'revA-readme');

    const realUpdateOne = MongoMarketplaceTool.updateOne.bind(MongoMarketplaceTool);
    vi.spyOn(MongoMarketplaceTool, 'updateOne').mockImplementationOnce((async (...args: any[]) => {
      await (realUpdateOne as (...params: any[]) => Promise<unknown>)(...args);
      throw new Error('MongoNetworkError: response lost');
    }) as any);

    const { PluginRepo } = await import('../../../src/service/plugin/repo');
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

    // 删除当前版本 B 时若提升暂存记录失败，必须在删除索引前中止，防止丢失 A 的回收凭据。
    vi.spyOn(MongoMarketplaceRevisionCleanup, 'updateOne').mockRejectedValueOnce(
      new Error('Mongo write failed')
    );
    await expect(
      repo.deleteToolVersion({
        pluginId: 'tool-a',
        version: '1.0.0',
        source: 'official',
        etag: 'etag-b'
      })
    ).rejects.toThrow('Persist pending superseded marketplace revision cleanup failed');

    const docStillPresent = await MongoMarketplaceTool.collection.findOne({
      pluginId: 'tool-a',
      version: '1.0.0'
    });
    expect(docStillPresent?.publishId).toBe('pub-b');
    expect(docStillPresent?.pendingCleanupRevisions).toHaveLength(1);
    expect(s3Objects.has(revBManifestKey)).toBe(true);

    // 验证重入队时 $max 不会缩短已有更晚的 deleteAfter，也不会覆盖正在进行的 claimToken。
    const stagedA = docStillPresent!.pendingCleanupRevisions[0];
    const keyA = getMarketplaceRevisionCleanupKey(revA);
    const laterDate = new Date(stagedA.deleteAfter.getTime() + 60_000);
    await MongoMarketplaceRevisionCleanup.collection.insertOne({
      _id: keyA as any,
      pluginId: revA.pluginId,
      version: revA.version,
      etag: revA.etag,
      source: revA.source,
      filename: revA.filename,
      publishId: revA.publishId,
      deleteAfter: laterDate,
      claimToken: 'existing-claim-token',
      claimedUntil: laterDate,
      createTime: new Date()
    });

    // 重试删除 B：A 在删索引前安全提升（保留更晚的 deleteAfter 与 claimToken），B 立即被删除。
    await repo.deleteToolVersion({
      pluginId: 'tool-a',
      version: '1.0.0',
      source: 'official',
      etag: 'etag-b'
    });

    expect(await MongoMarketplaceTool.countDocuments({})).toBe(0);
    expect(s3Objects.has(revBManifestKey)).toBe(false);
    expect(s3Objects.has(revBPkgKey)).toBe(false);
    expect(s3Objects.has(revBAssetKey)).toBe(false);

    const queueDocA = await MongoMarketplaceRevisionCleanup.collection.findOne({
      _id: keyA as any
    });
    expect(queueDocA?.deleteAfter).toEqual(laterDate);
    expect(queueDocA?.claimToken).toBe('existing-claim-token');

    // 宽限期内 A 保持可读；期满且认领租约过期后自动回收干净。
    expect(s3Objects.has(revAManifestKey)).toBe(true);
    expect(s3Objects.get(revAPkgKey)).toBe('revA-pkg');
    expect(s3Objects.get(revAAssetKey)).toBe('revA-readme');

    await MongoMarketplaceRevisionCleanup.updateMany(
      {},
      {
        $set: {
          deleteAfter: new Date(Date.now() - 1_000),
          claimedUntil: new Date(Date.now() - 1_000)
        }
      }
    );
    await expect(repo.cleanupDueSupersededRevisions()).resolves.toBe(1);
    expect(await MongoMarketplaceRevisionCleanup.countDocuments({})).toBe(0);
    expect(s3Objects.size).toBe(0);
  });
});
