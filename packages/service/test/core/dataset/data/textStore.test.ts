import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { ClientSession } from '@fastgpt/service/common/mongo';

const createMockSession = (): ClientSession =>
  ({
    inTransaction: () => false
  }) as ClientSession;

const mockAggregate = vi.hoisted(() => vi.fn());
const mockBulkWrite = vi.hoisted(() => vi.fn());
const mockDeleteMany = vi.hoisted(() => vi.fn());
const mockJiebaSplit = vi.hoisted(() => vi.fn());
const fullTextConfig = vi.hoisted(() => ({
  compatibility: true
}));
vi.mock('@fastgpt/service/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/env')>();
  return {
    ...actual,
    serviceEnv: {
      ...actual.serviceEnv,
      get TMP_MIGRATE_FULL_TEXT() {
        return fullTextConfig.compatibility;
      }
    }
  };
});

vi.mock('@fastgpt/service/core/dataset/data/dataTextSchema', () => ({
  MongoDatasetDataText: {
    aggregate: mockAggregate,
    bulkWrite: mockBulkWrite,
    deleteMany: mockDeleteMany
  }
}));
vi.mock('@fastgpt/service/common/string/jieba/index', () => ({
  jiebaSplit: mockJiebaSplit
}));
vi.mock('@fastgpt/service/common/vectorDB/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@fastgpt/service/common/vectorDB/constants')>();
  return {
    ...orig,
    getVectorType: () =>
      (process.env.TEXT_STORE_VECTOR_TYPE as
        | 'milvus'
        | 'pg'
        | 'oceanbase'
        | 'seekdb'
        | 'opengauss') ?? 'pg'
  };
});

const originalVectorType = process.env.TEXT_STORE_VECTOR_TYPE;

const loadTextStore = async (provider: 'milvus' | 'pg' | 'oceanbase' | 'seekdb' | 'opengauss') => {
  vi.resetModules();
  process.env.TEXT_STORE_VECTOR_TYPE = provider;
  return import('@fastgpt/service/core/dataset/data/textStore');
};

beforeEach(() => {
  fullTextConfig.compatibility = true;
  mockAggregate
    .mockReset()
    .mockResolvedValue([{ dataId: '68ad85a7463006c963799a05', collectionId: 'col1', score: 1.5 }]);
  mockBulkWrite.mockReset().mockResolvedValue({});
  mockDeleteMany
    .mockReset()
    .mockReturnValue({ maxTimeMS: vi.fn().mockResolvedValue({ deletedCount: 1 }) });
  mockJiebaSplit.mockReset().mockResolvedValue('token');
});
afterEach(() => {
  process.env.TEXT_STORE_VECTOR_TYPE = originalVectorType;
});

describe('textStore', () => {
  it('TC-7.1 getFullTextStore exposes singleton MongoFullTextStore for legacy compatibility CRUD & search', async () => {
    const { getFullTextStore, MongoFullTextStore } = await loadTextStore('pg');
    const store = getFullTextStore();
    expect(store).toBeInstanceOf(MongoFullTextStore);
    expect(getFullTextStore()).toBe(store);

    const hits = await store.search({
      teamId: '68ad85a7463006c963799a05',
      datasetIds: ['68ad85a7463006c963799a05'],
      query: 'q',
      limit: 10,
      forbidCollectionIdList: []
    });
    expect(mockAggregate).toHaveBeenCalledOnce();
    expect(hits).toEqual([
      {
        dataId: '68ad85a7463006c963799a05',
        collectionId: 'col1',
        score: 1.5
      }
    ]);
  });

  it('TC-7.2 skips legacy Mongo writes and deletes for milvus', async () => {
    const { getFullTextStore } = await loadTextStore('milvus');
    const store = getFullTextStore();

    await store.write([
      { dataId: 'd', teamId: 't', datasetId: 'ds', collectionId: 'c', fullText: 'text' }
    ]);
    await store.deleteByDataId('d');
    await store.deleteByDatasetIds({ teamId: 't', datasetIds: ['ds'] });
    await store.deleteByCollectionIds({ teamId: 't', datasetIds: ['ds'], collectionIds: ['c'] });
    expect(mockJiebaSplit).not.toHaveBeenCalled();
    expect(mockBulkWrite).not.toHaveBeenCalled();
    expect(mockDeleteMany).not.toHaveBeenCalled();
  });

  it('TC-7.3 write tokenizes fullText internally and upserts by dataId with session in compat mode', async () => {
    mockJiebaSplit.mockResolvedValue('token d1');
    const { getFullTextStore } = await loadTextStore('pg');
    const store = getFullTextStore();
    const session = createMockSession();
    await store.write(
      [
        { dataId: 'd1', teamId: 't1', datasetId: 'ds1', collectionId: 'c1', fullText: 'q a' },
        { dataId: 'd2', teamId: 't1', datasetId: 'ds1', collectionId: 'c1', fullText: 'q b' }
      ],
      session
    );
    expect(mockJiebaSplit).toHaveBeenCalledTimes(2);
    expect(mockJiebaSplit).toHaveBeenCalledWith({ text: 'q a' });
    expect(mockBulkWrite).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          updateOne: expect.objectContaining({
            filter: { dataId: 'd1' },
            update: { $set: expect.objectContaining({ fullTextToken: 'token d1' }) },
            upsert: true
          })
        }),
        expect.objectContaining({
          updateOne: expect.objectContaining({
            filter: { dataId: 'd2' },
            upsert: true
          })
        })
      ]),
      { ordered: false, session }
    );
  });

  it('TC-7.4 deleteByDataId, deleteByDatasetIds and deleteByCollectionIds forward session in compat mode', async () => {
    const { getFullTextStore } = await loadTextStore('pg');
    const store = getFullTextStore();
    const session = createMockSession();
    await store.deleteByDataId('d1', session);
    expect(mockDeleteMany).toHaveBeenCalledWith({ dataId: 'd1' }, { session });

    mockDeleteMany.mockClear();
    await store.deleteByDatasetIds({ teamId: 't1', datasetIds: ['ds1', 'ds2'] }, session);
    expect(mockDeleteMany).toHaveBeenNthCalledWith(
      1,
      { teamId: 't1', datasetId: 'ds1' },
      { session }
    );
    expect(mockDeleteMany).toHaveBeenNthCalledWith(
      2,
      { teamId: 't1', datasetId: 'ds2' },
      { session }
    );
    expect(mockDeleteMany.mock.results[0].value.maxTimeMS).toHaveBeenCalledWith(300000);

    mockDeleteMany.mockClear();
    await store.deleteByCollectionIds(
      { teamId: 't1', datasetIds: ['ds1'], collectionIds: ['c1'] },
      session
    );
    expect(mockDeleteMany).toHaveBeenCalledWith(
      { teamId: 't1', datasetId: { $in: ['ds1'] }, collectionId: { $in: ['c1'] } },
      { session }
    );
  });

  it.each(['pg', 'oceanbase', 'seekdb', 'opengauss'] as const)(
    'TC-7.5 skips Mongo compatibility writes and deletes for %s when TMP_MIGRATE_FULL_TEXT is off',
    async (provider) => {
      const { getFullTextStore } = await loadTextStore(provider);
      fullTextConfig.compatibility = false;
      const store = getFullTextStore();
      await store.write([
        { dataId: 'd', teamId: 't', datasetId: 'ds', collectionId: 'c', fullText: 'text' }
      ]);
      await store.deleteByDataId('d');
      await store.deleteByDatasetIds({ teamId: 't', datasetIds: ['ds'] });
      await store.deleteByCollectionIds({ teamId: 't', datasetIds: ['ds'], collectionIds: ['c'] });
      expect(mockJiebaSplit).not.toHaveBeenCalled();
      expect(mockBulkWrite).not.toHaveBeenCalled();
      expect(mockDeleteMany).not.toHaveBeenCalled();
    }
  );
});
