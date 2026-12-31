import type {
  InsertVectorControllerPropsType,
  VectorCollectionScope,
  VectorControllerType
} from '@fastgpt/service/common/vectorDB/type';
import { vi } from 'vitest';

/**
 * Mock Vector Controller for testing
 */

export const mockVectorInsert = vi.fn(async ({ vectors }: InsertVectorControllerPropsType) => ({
  insertIds: vectors.map((_, i) => 'id_' + (i + 1))
}));

export const mockVectorDelete = vi.fn(
  async (_target: VectorCollectionScope & { idList: string[] }) => undefined
);

export const mockVectorEmbRecall = vi.fn().mockResolvedValue({
  results: [
    { id: '1', collectionId: 'col_1', score: 0.95 },
    { id: '2', collectionId: 'col_2', score: 0.85 }
  ]
});

export const mockVectorFullTextRecall = vi.fn().mockResolvedValue({
  results: []
});

export const mockVectorInit = vi.fn().mockResolvedValue(undefined);

export const mockListVectorIds = vi.fn().mockResolvedValue([]);

export const mockGetVectorCountByTeamId = vi.fn().mockResolvedValue(100);

export const mockGetVectorCount = vi.fn().mockResolvedValue(50);

const insert: VectorControllerType['insert'] = async (props, beforeInsert) => {
  await beforeInsert?.();
  return mockVectorInsert(props);
};

const MockVectorCtrl = vi.fn().mockImplementation(function () {
  return {
    init: mockVectorInit,
    insert,
    delete: mockVectorDelete,
    embRecall: mockVectorEmbRecall,
    fullTextRecall: mockVectorFullTextRecall,
    listVectorIds: mockListVectorIds,
    getVectorCountByTeamId: mockGetVectorCountByTeamId,
    getVectorCount: mockGetVectorCount
  };
});

// Mock PgVectorCtrl
vi.mock('@fastgpt/service/common/vectorDB/pg', () => ({
  PgVectorCtrl: MockVectorCtrl
}));

vi.mock('@fastgpt/service/common/vectorDB/mongo', () => ({
  MongoVectorCtrl: MockVectorCtrl
}));

// Mock ObVectorCtrl
vi.mock('@fastgpt/service/common/vectorDB/oceanbase', () => ({
  ObVectorCtrl: MockVectorCtrl
}));

// Mock MilvusCtrl
vi.mock('@fastgpt/service/common/vectorDB/milvus', () => ({
  MilvusCtrl: MockVectorCtrl
}));

// Mock constants - use PG_ADDRESS to ensure PgVectorCtrl is used
vi.mock('@fastgpt/service/common/vectorDB/constants', () => ({
  DatasetVectorDbName: 'fastgpt',
  DatasetVectorTableName: 'modeldata',
  DatasetEmbeddingCollectionName: 'dataset_data_embeddings',
  SEARCH_MONGO_ADDRESS: undefined,
  DatasetVectorTableNameV2: 'modeldata_v2',
  FULL_TEXT_WRITE_BATCH_SIZE: 50,
  getVectorType: () => 'pg',
  getDatasetVectorTableName: () => 'modeldata',
  PG_ADDRESS: 'mock://pg',
  OCEANBASE_ADDRESS: undefined,
  MILVUS_ADDRESS: undefined,
  MILVUS_TOKEN: undefined,
  SEEKDB_ADDRESS: undefined
}));

// Export mocks for test assertions
export const resetVectorMocks = () => {
  mockVectorInsert.mockClear();
  mockVectorDelete.mockClear();
  mockVectorEmbRecall.mockClear();
  mockVectorFullTextRecall.mockClear();
  mockVectorInit.mockClear();
  mockListVectorIds.mockClear();
  mockGetVectorCountByTeamId.mockClear();
  mockGetVectorCount.mockClear();
};
