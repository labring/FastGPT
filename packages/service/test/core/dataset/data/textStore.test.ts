import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatasetDataTextRepository } from '@fastgpt/dal/db/repos/datasetDataText/repo.type';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { createDalRepoContainerMock, resetDalRepoOverrides } from '../../../utils/dalRepoMock';

const repoOverrides = vi.hoisted(() => ({}) as Partial<DatasetDataTextRepository>);
const mockSearch = vi.hoisted(() => vi.fn<DatasetDataTextRepository['search']>());
const mockUpsertMany = vi.hoisted(() => vi.fn<DatasetDataTextRepository['upsertMany']>());
const mockDeleteByDataId = vi.hoisted(() => vi.fn<DatasetDataTextRepository['deleteByDataId']>());
const mockDeleteByDatasetIds = vi.hoisted(() =>
  vi.fn<DatasetDataTextRepository['deleteByDatasetIds']>()
);
const mockDeleteByCollectionIds = vi.hoisted(() =>
  vi.fn<DatasetDataTextRepository['deleteByCollectionIds']>()
);
const mockClearAll = vi.hoisted(() => vi.fn<DatasetDataTextRepository['clearAll']>());
const mockJiebaSplit = vi.hoisted(() => vi.fn());
const fullTextConfig = vi.hoisted(() => ({
  compatibility: true
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) =>
  createDalRepoContainerMock({
    actual: await importOriginal<typeof import('@fastgpt/dal/db/container')>(),
    tokenName: 'DatasetDataTextRepository',
    overrides: repoOverrides
  })
);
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

const createFakeRepo = (): DatasetDataTextRepository => ({
  search: mockSearch,
  upsertMany: mockUpsertMany,
  deleteByDataId: mockDeleteByDataId,
  deleteByDatasetIds: mockDeleteByDatasetIds,
  deleteByCollectionIds: mockDeleteByCollectionIds,
  clearAll: mockClearAll
});

beforeEach(() => {
  fullTextConfig.compatibility = true;
  resetDalRepoOverrides(repoOverrides);
  Object.assign(repoOverrides, createFakeRepo());

  mockSearch.mockReset().mockResolvedValue([
    {
      dataId: '68ad85a7463006c963799a05',
      collectionId: '68ad85a7463006c963799a06',
      score: 1.5
    }
  ]);
  mockUpsertMany.mockReset().mockResolvedValue(undefined);
  mockDeleteByDataId.mockReset().mockResolvedValue(1);
  mockDeleteByDatasetIds.mockReset().mockResolvedValue(1);
  mockDeleteByCollectionIds.mockReset().mockResolvedValue(1);
  mockClearAll.mockReset().mockResolvedValue(0);
  mockJiebaSplit.mockReset().mockResolvedValue('token');
});
afterEach(() => {
  process.env.TEXT_STORE_VECTOR_TYPE = originalVectorType;
  resetDalRepoOverrides(repoOverrides);
});

describe('textStore', () => {
  it('TC-7.1 getFullTextStore exposes singleton MongoFullTextStore and delegates search via DatasetDataTextRepository', async () => {
    const { getFullTextStore, MongoFullTextStore } = await loadTextStore('pg');
    const store = getFullTextStore();
    expect(store).toBeInstanceOf(MongoFullTextStore);
    expect(getFullTextStore()).toBe(store);

    const hits = await store.search({
      teamId: '68ad85a7463006c963799a05',
      datasetIds: ['68ad85a7463006c963799a05'],
      query: 'q',
      limit: 10,
      forbidCollectionIdList: ['68ad85a7463006c963799a07'],
      filterCollectionIdList: ['68ad85a7463006c963799a06']
    });
    expect(mockJiebaSplit).toHaveBeenCalledWith({ text: 'q' });
    expect(mockSearch).toHaveBeenCalledWith({
      teamId: '68ad85a7463006c963799a05',
      datasetIds: ['68ad85a7463006c963799a05'],
      searchText: 'token',
      limit: 10,
      forbidCollectionIds: ['68ad85a7463006c963799a07'],
      filterCollectionIds: ['68ad85a7463006c963799a06'],
      useReadReplica: true
    });
    expect(hits).toEqual([
      {
        dataId: '68ad85a7463006c963799a05',
        collectionId: '68ad85a7463006c963799a06',
        score: 1.5
      }
    ]);

    mockSearch.mockClear();
    mockJiebaSplit.mockClear();
    expect(
      await store.search({
        teamId: '68ad85a7463006c963799a05',
        datasetIds: [],
        query: 'q',
        limit: 10,
        forbidCollectionIdList: []
      })
    ).toEqual([]);
    expect(
      await store.search({
        teamId: '68ad85a7463006c963799a05',
        datasetIds: ['68ad85a7463006c963799a05'],
        query: 'q',
        limit: 0,
        forbidCollectionIdList: []
      })
    ).toEqual([]);
    expect(mockJiebaSplit).not.toHaveBeenCalled();
    expect(mockSearch).not.toHaveBeenCalled();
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
    expect(mockUpsertMany).not.toHaveBeenCalled();
    expect(mockDeleteByDataId).not.toHaveBeenCalled();
    expect(mockDeleteByDatasetIds).not.toHaveBeenCalled();
    expect(mockDeleteByCollectionIds).not.toHaveBeenCalled();
  });

  it('TC-7.3 write tokenizes fullText internally and delegates upsertMany with DbSession in compat mode', async () => {
    mockJiebaSplit.mockResolvedValue('token d1');
    const { MongoFullTextStore } = await loadTextStore('pg');
    const store = new MongoFullTextStore({ repo: createFakeRepo() });
    const managed = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });

    try {
      await store.write(
        [
          { dataId: 'd1', teamId: 't1', datasetId: 'ds1', collectionId: 'c1', fullText: 'q a' },
          { dataId: 'd2', teamId: 't1', datasetId: 'ds1', collectionId: 'c1', fullText: 'q b' }
        ],
        managed.session
      );
      expect(mockJiebaSplit).toHaveBeenCalledTimes(2);
      expect(mockJiebaSplit).toHaveBeenCalledWith({ text: 'q a' });
      expect(mockUpsertMany).toHaveBeenCalledWith({
        items: [
          {
            teamId: 't1',
            datasetId: 'ds1',
            collectionId: 'c1',
            dataId: 'd1',
            fullTextToken: 'token d1'
          },
          {
            teamId: 't1',
            datasetId: 'ds1',
            collectionId: 'c1',
            dataId: 'd2',
            fullTextToken: 'token d1'
          }
        ],
        tx: managed.session
      });
    } finally {
      managed.dispose('committed');
    }
  });

  it('TC-7.4 deleteByDataId, deleteByDatasetIds and deleteByCollectionIds forward DbSession in compat mode', async () => {
    const { MongoFullTextStore } = await loadTextStore('pg');
    const store = new MongoFullTextStore({ repo: createFakeRepo() });
    const managed = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });

    try {
      await store.deleteByDataId('d1', managed.session);
      expect(mockDeleteByDataId).toHaveBeenCalledWith({ dataId: 'd1', tx: managed.session });

      await store.deleteByDatasetIds({ teamId: 't1', datasetIds: ['ds1', 'ds2'] }, managed.session);
      expect(mockDeleteByDatasetIds).toHaveBeenCalledWith({
        teamId: 't1',
        datasetIds: ['ds1', 'ds2'],
        tx: managed.session
      });

      await store.deleteByCollectionIds(
        { teamId: 't1', datasetIds: ['ds1'], collectionIds: ['c1'] },
        managed.session
      );
      expect(mockDeleteByCollectionIds).toHaveBeenCalledWith({
        teamId: 't1',
        datasetIds: ['ds1'],
        collectionIds: ['c1'],
        tx: managed.session
      });
    } finally {
      managed.dispose('committed');
    }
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
      expect(mockUpsertMany).not.toHaveBeenCalled();
      expect(mockDeleteByDataId).not.toHaveBeenCalled();
      expect(mockDeleteByDatasetIds).not.toHaveBeenCalled();
      expect(mockDeleteByCollectionIds).not.toHaveBeenCalled();
    }
  );
});
