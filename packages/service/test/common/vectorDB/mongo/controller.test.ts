import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  connectEmbeddingMongo,
  ensureMongoEmbeddingSearchIndex,
  initEmbeddingMongo,
  MongoEmbeddingSearchDefinition
} from '@fastgpt/service/common/vectorDB/mongo/controller';
import type {
  MongoIndexSyncReport,
  syncMongoCollectionIndexes
} from '@fastgpt/dal/db/mongo/indexSync';

const emptySyncReport = (): MongoIndexSyncReport => ({
  created: [],
  skippedExisting: [],
  ttlUpdated: [],
  optionDriftWarnings: [],
  errors: []
});

const mocks = vi.hoisted(() => ({
  env: {
    SEARCH_MONGO_URL: 'mongodb://search/fastgpt_search',
    MONGODB_URI: 'mongodb://business/fastgpt',
    DB_MAX_LINK: 10
  },
  connection: { readyState: 0 },
  connect: vi.fn<(uri: string, options?: { dbName?: string }) => Promise<void>>(),
  list: vi.fn<() => Promise<unknown[]>>(),
  create: vi.fn<(...args: unknown[]) => Promise<string>>(),
  syncIndexes: vi.fn<typeof syncMongoCollectionIndexes>(),
  collectionDef: { name: 'dataset_data_embeddings' }
}));
vi.mock('@fastgpt/service/env', () => ({ serviceEnv: mocks.env }));
vi.mock('@fastgpt/dal/db/mongo/indexSync', () => ({
  syncMongoCollectionIndexes: mocks.syncIndexes
}));
vi.mock('@fastgpt/service/common/vectorDB/mongo/schema', () => ({
  embeddingMongo: { connection: mocks.connection, connect: mocks.connect },
  datasetDataEmbeddingMongoCollection: mocks.collectionDef,
  MongoDatasetDataEmbedding: {
    collection: {
      listSearchIndexes: () => ({ toArray: mocks.list }),
      createSearchIndex: mocks.create
    }
  }
}));
const ready = () => ({
  status: 'READY',
  queryable: true,
  latestDefinition: MongoEmbeddingSearchDefinition
});

describe('Mongo embedding initialization', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mocks.env.SEARCH_MONGO_URL = 'mongodb://search/fastgpt_search';
    mocks.connection.readyState = 0;
    global.embeddingMongoConnecting = undefined;
    mocks.connect.mockReset().mockResolvedValue(undefined);
    mocks.list.mockReset().mockResolvedValue([ready()]);
    mocks.create.mockReset().mockResolvedValue('embedding_int8');
    mocks.syncIndexes.mockReset().mockResolvedValue(emptySyncReport());
  });

  it('requires a dedicated URL and reuses an established connection', async () => {
    mocks.env.SEARCH_MONGO_URL = '';
    await expect(connectEmbeddingMongo()).rejects.toThrow('SEARCH_MONGO_URL');
    mocks.env.SEARCH_MONGO_URL = 'mongodb://search/fastgpt_search';
    mocks.connection.readyState = 1;
    await connectEmbeddingMongo();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it('shares concurrent connections and allows retry after failure', async () => {
    mocks.connect.mockRejectedValueOnce(new Error('offline'));
    await expect(connectEmbeddingMongo()).rejects.toThrow('offline');
    await Promise.all([connectEmbeddingMongo(), connectEmbeddingMongo()]);
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    expect(mocks.connect).toHaveBeenCalledWith(
      'mongodb://search/fastgpt_search',
      expect.objectContaining({ maxPoolSize: 10 })
    );
    expect(global.embeddingMongoConnecting).toBeUndefined();
  });

  it.each([
    { uri: 'mongodb://search:27017', dbName: 'fastgpt_search' },
    { uri: 'mongodb://user:pass@search:27017/?authSource=admin', dbName: 'fastgpt_search' },
    { uri: 'mongodb://search-1:27017,search-2:27017/?replicaSet=rs0', dbName: 'fastgpt_search' },
    {
      uri: 'mongodb+srv://user:pass@search.example.com/?retryWrites=true',
      dbName: 'fastgpt_search'
    },
    { uri: 'mongodb://search:27017/custom_search?authSource=admin', dbName: undefined }
  ])(
    'uses the default search database only when the URI omits it ($uri)',
    async ({ uri, dbName }) => {
      mocks.env.SEARCH_MONGO_URL = uri;
      await connectEmbeddingMongo();
      expect(mocks.connect).toHaveBeenCalledWith(uri, expect.any(Object));
      expect(mocks.connect.mock.calls[0]?.[1]?.dbName).toBe(dbName);
    }
  );

  it('creates scalar/INT8 and tenant filter fields only when the managed index is absent', async () => {
    mocks.list.mockResolvedValueOnce([]);
    await ensureMongoEmbeddingSearchIndex();
    expect(mocks.create).toHaveBeenCalledWith({
      name: 'embedding_int8',
      type: 'vectorSearch',
      definition: expect.objectContaining({
        fields: expect.arrayContaining([
          expect.objectContaining({
            type: 'vector',
            hnswOptions: { maxEdges: 32, numEdgeCandidates: 256 }
          })
        ])
      })
    });
    mocks.create.mockClear();
    await ensureMongoEmbeddingSearchIndex();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('allows a concurrent creator but propagates unrelated errors', async () => {
    mocks.list.mockResolvedValueOnce([]);
    mocks.create.mockRejectedValueOnce(Object.assign(new Error('exists'), { code: 68 }));
    await ensureMongoEmbeddingSearchIndex();
    mocks.list.mockResolvedValueOnce([]);
    mocks.create.mockRejectedValueOnce(new Error('permission denied'));
    await expect(ensureMongoEmbeddingSearchIndex()).rejects.toThrow('permission denied');
  });

  it('rejects incompatible or failed indexes without replacing them', async () => {
    mocks.list.mockResolvedValue([{ ...ready(), latestDefinition: { fields: [] } }]);
    await expect(ensureMongoEmbeddingSearchIndex()).rejects.toThrow('incompatible');
    mocks.list.mockResolvedValue([{ ...ready(), status: 'FAILED' }]);
    await expect(ensureMongoEmbeddingSearchIndex()).rejects.toThrow('build failed');
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('accepts a catalog definition with the default indexing method omitted', async () => {
    const fields = structuredClone(MongoEmbeddingSearchDefinition.fields).map((field) => {
      if (!('indexingMethod' in field)) return field;
      const { indexingMethod: _method, ...rest } = field;
      return rest;
    });
    mocks.list.mockResolvedValue([{ ...ready(), latestDefinition: { fields } }]);
    await ensureMongoEmbeddingSearchIndex();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('rejects mismatched vector definitions, including old build parameters', async () => {
    for (const override of [
      { indexingMethod: 'flat' },
      { quantization: 'binary' },
      { hnswOptions: undefined },
      { hnswOptions: { maxEdges: 16, numEdgeCandidates: 100 } }
    ]) {
      mocks.list.mockResolvedValue([
        {
          ...ready(),
          latestDefinition: {
            fields: MongoEmbeddingSearchDefinition.fields.map((field) =>
              field.type === 'vector' ? { ...field, ...override } : field
            )
          }
        }
      ]);
      await expect(ensureMongoEmbeddingSearchIndex()).rejects.toThrow('incompatible');
    }
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('bounds initialization time for indexes that never become ready', async () => {
    vi.useFakeTimers();
    try {
      mocks.list.mockResolvedValue([{ ...ready(), status: 'PENDING', queryable: false }]);
      const result = expect(ensureMongoEmbeddingSearchIndex()).rejects.toThrow('180 seconds');
      await vi.advanceTimersByTimeAsync(180000);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces concurrent vector init calls and allows retry after failure', async () => {
    mocks.syncIndexes
      .mockRejectedValueOnce(new Error('index error'))
      .mockResolvedValueOnce({
        ...emptySyncReport(),
        errors: [
          {
            collection: 'dataset_data_embeddings',
            indexName: 'teamId_1_datasetId_1_collectionId_1',
            error: 'createIndex failed'
          }
        ]
      })
      .mockResolvedValueOnce({
        ...emptySyncReport(),
        optionDriftWarnings: [
          {
            collection: 'dataset_data_embeddings',
            indexName: 'teamId_1_datasetId_1_collectionId_1',
            reason: 'Index options conflict'
          }
        ]
      })
      .mockResolvedValue(emptySyncReport());
    await expect(initEmbeddingMongo()).rejects.toThrow('index error');
    await expect(initEmbeddingMongo()).rejects.toThrow('createIndex failed');
    await expect(initEmbeddingMongo()).rejects.toThrow('Index options conflict');
    expect(mocks.list).not.toHaveBeenCalled();
    await Promise.all([initEmbeddingMongo(), initEmbeddingMongo()]);
    await initEmbeddingMongo();
    expect(mocks.syncIndexes).toHaveBeenCalledTimes(4);
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(mocks.syncIndexes).toHaveBeenLastCalledWith(
      expect.objectContaining({
        client: expect.any(Object),
        collections: [mocks.collectionDef]
      })
    );
  });
});
