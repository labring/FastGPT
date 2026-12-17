import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type { DatasetCollectionTagRepository } from '@fastgpt/dal/db/repos/datasetCollectionTag/repo.type';
import { DatasetCollectionTagService } from '@fastgpt/service/core/dataset/tag/service';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const createMockRepo = () => {
  const listByDataset = vi.fn<DatasetCollectionTagRepository['listByDataset']>(async () => []);
  const deleteByDatasets = vi.fn<DatasetCollectionTagRepository['deleteByDatasets']>(async () => 0);

  const repo: DatasetCollectionTagRepository = {
    listByDataset,
    deleteByDatasets
  };

  return { repo, listByDataset, deleteByDatasets };
};

describe('DatasetCollectionTagService (DI unit tests)', () => {
  it('trims, drops empty tags, deduplicates preserving repo order, and forwards tx and useReadReplica', async () => {
    const mocks = createMockRepo();
    const service = new DatasetCollectionTagService({
      datasetCollectionTagRepo: mocks.repo,
      hasLegacyMongoSource: () => true
    });
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const fakeTx = createTestDbSession();

    mocks.listByDataset.mockResolvedValueOnce([
      { _id: createEntityId(), tag: '  alpha  ' },
      { _id: createEntityId(), tag: '   ' },
      { _id: createEntityId(), tag: '' },
      { _id: createEntityId(), tag: 'alpha' },
      { _id: createEntityId(), tag: 'beta' },
      { _id: createEntityId(), tag: '  beta' }
    ]);

    const result = await service.listLegacyTagNames({
      teamId,
      datasetId,
      tx: fakeTx,
      useReadReplica: true
    });

    expect(result).toEqual(['alpha', 'beta']);
    expect(mocks.listByDataset).toHaveBeenCalledWith({
      teamId,
      datasetId,
      tx: fakeTx,
      useReadReplica: true
    });
  });

  it('forwards deleteByDatasets arguments directly (including empty datasetIds) and returns deletedCount', async () => {
    const mocks = createMockRepo();
    const service = new DatasetCollectionTagService({
      datasetCollectionTagRepo: mocks.repo,
      hasLegacyMongoSource: () => true
    });
    const teamId = createEntityId();
    const ds1 = createEntityId();
    const ds2 = createEntityId();
    const fakeTx = createTestDbSession();

    mocks.deleteByDatasets.mockResolvedValueOnce(4);
    await expect(
      service.deleteByDatasets({ teamId, datasetIds: [ds1, ds2], tx: fakeTx })
    ).resolves.toBe(4);
    expect(mocks.deleteByDatasets).toHaveBeenCalledWith({
      teamId,
      datasetIds: [ds1, ds2],
      tx: fakeTx
    });

    // 空数组仍透传至仓储层，确保无效 tx 会按契约触发 fail-closed 检查
    await expect(service.deleteByDatasets({ teamId, datasetIds: [], tx: fakeTx })).resolves.toBe(0);
    expect(mocks.deleteByDatasets).toHaveBeenLastCalledWith({
      teamId,
      datasetIds: [],
      tx: fakeTx
    });
  });

  it('short-circuits before touching repository or OceanBase tx when hasLegacyMongoSource is false', async () => {
    const mocks = createMockRepo();
    const service = new DatasetCollectionTagService({
      datasetCollectionTagRepo: mocks.repo,
      hasLegacyMongoSource: () => false
    });
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const oceanBaseTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: {}
    }).session;

    await expect(
      service.listLegacyTagNames({
        teamId,
        datasetId,
        tx: oceanBaseTx,
        useReadReplica: true
      })
    ).resolves.toEqual([]);
    await expect(
      service.deleteByDatasets({
        teamId,
        datasetIds: [datasetId],
        tx: oceanBaseTx
      })
    ).resolves.toBe(0);

    expect(mocks.listByDataset).not.toHaveBeenCalled();
    expect(mocks.deleteByDatasets).not.toHaveBeenCalled();
  });
});
