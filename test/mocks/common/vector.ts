import { SEEKDB_ADDRESS } from '@fastgpt/service/common/vectorDB/constants';
import { vi } from 'vitest';

/**
 * Mock Vector Controller for testing
 */

export const mockVectorInsert = vi.fn(async () => ({
  insertIds: ['id_1', 'id_2', 'id_3']
}));

export const mockVectorDelete = vi.fn(async () => undefined);
export const mockVectorRefreshCreateTime = vi.fn().mockResolvedValue(undefined);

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

export const mockGetVectorDataByTime = vi.fn().mockResolvedValue([
  { id: '1', teamId: 'team_1', datasetId: 'dataset_1' },
  { id: '2', teamId: 'team_1', datasetId: 'dataset_2' }
]);

export const mockGetVectorCountByTeamId = vi.fn().mockResolvedValue(100);

export const mockGetVectorCount = vi.fn().mockResolvedValue(50);

const MockVectorCtrl = vi.fn().mockImplementation(function () {
  return {
    init: mockVectorInit,
    insert: mockVectorInsert,
    delete: mockVectorDelete,
    refreshCreateTime: mockVectorRefreshCreateTime,
    embRecall: mockVectorEmbRecall,
    fullTextRecall: mockVectorFullTextRecall,
    getVectorDataByTime: mockGetVectorDataByTime,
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
  mockVectorRefreshCreateTime.mockClear();
  mockVectorEmbRecall.mockClear();
  mockVectorFullTextRecall.mockClear();
  mockVectorInit.mockClear();
  mockGetVectorDataByTime.mockClear();
  mockGetVectorCountByTeamId.mockClear();
  mockGetVectorCount.mockClear();
};
