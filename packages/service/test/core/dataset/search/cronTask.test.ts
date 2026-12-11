import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatasetDataRepository } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const {
  mockGetVectorDataByTime,
  mockDeleteDatasetDataVector,
  mockExistsByVectorId,
  datasetDataRepoOverrides
} = vi.hoisted(() => ({
  mockGetVectorDataByTime: vi.fn(),
  mockDeleteDatasetDataVector: vi.fn(),
  mockExistsByVectorId: vi.fn(),
  datasetDataRepoOverrides: {} as Partial<DatasetDataRepository>
}));

vi.mock('@fastgpt/service/common/vectorDB/controller', () => ({
  deleteDatasetDataVector: mockDeleteDatasetDataVector,
  getVectorDataByTime: mockGetVectorDataByTime
}));
vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetDataRepository',
    overrides: datasetDataRepoOverrides
  });
});

import { checkInvalidVector } from '@/service/common/system/cronTask';

const VECTOR_ID = '1234567890123456';

beforeEach(() => {
  mockGetVectorDataByTime.mockReset().mockResolvedValue([]);
  mockDeleteDatasetDataVector.mockReset();
  mockExistsByVectorId.mockReset().mockResolvedValue(true);
  datasetDataRepoOverrides.existsByVectorId = mockExistsByVectorId;
});

afterEach(() => {
  resetDalRepoOverrides(datasetDataRepoOverrides);
});

describe('checkInvalidVector orphan cleanup', () => {
  it('TC-17.1 deletes orphan when vector id has no dataset_data', async () => {
    /*
     * 被测函数名: checkInvalidVector  等级: 3-High
     * 单测函数思路(异常场景-孤儿行):
     * modeldata_v2 行按向量 id 反查 DatasetData 仓储 existsByVectorId,
     * 不存在视为悬空行，删除时补齐知识库上下文以失效计数缓存。
     */
    mockGetVectorDataByTime.mockResolvedValue([
      { id: VECTOR_ID, teamId: 'team-1', datasetId: 'dataset-1' }
    ]);
    mockExistsByVectorId.mockResolvedValue(false);

    await checkInvalidVector(new Date(0), new Date());

    expect(mockExistsByVectorId).toHaveBeenCalledWith({
      teamId: 'team-1',
      datasetId: 'dataset-1',
      vectorId: VECTOR_ID
    });
    expect(mockDeleteDatasetDataVector).toHaveBeenCalledWith({
      teamId: 'team-1',
      datasetId: 'dataset-1',
      id: VECTOR_ID
    });
  });

  it('TC-17.2 keeps row when vector id exists', async () => {
    /*
     * 被测函数名: checkInvalidVector  等级: 3-High
     * 单测函数思路(正常场景-有效行):
     * modeldata_v2 行按向量 id 反查 DatasetData 仓储 existsByVectorId=true,
     * 期望: 不删除(deleteDatasetDataVector 不被调用)。
     */
    mockGetVectorDataByTime.mockResolvedValue([
      { id: VECTOR_ID, teamId: 'team-1', datasetId: 'dataset-1' }
    ]);
    mockExistsByVectorId.mockResolvedValue(true);

    await checkInvalidVector(new Date(0), new Date());

    expect(mockExistsByVectorId).toHaveBeenCalledWith({
      teamId: 'team-1',
      datasetId: 'dataset-1',
      vectorId: VECTOR_ID
    });
    expect(mockDeleteDatasetDataVector).not.toHaveBeenCalled();
  });
});
