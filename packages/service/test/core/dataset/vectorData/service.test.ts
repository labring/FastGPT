import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';

const mocks = vi.hoisted(() => ({ count: vi.fn(), removeIndex: vi.fn(), provider: 'pg' }));
vi.mock('@fastgpt/service/common/vectorDB/pg/datasetIndex', () => ({
  removePgDatasetIndex: mocks.removeIndex
}));
vi.mock('@fastgpt/service/common/vectorDB/controller', () => ({ getVectorCount: mocks.count }));
vi.mock('@fastgpt/service/common/vectorDB/constants', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getVectorType: () => mocks.provider
}));
import {
  getDatasetVectorSearchData,
  removeDatasetVectorIndexes
} from '@fastgpt/service/core/dataset/vectorData/service';

beforeEach(() => {
  mocks.provider = 'pg';
  mocks.count.mockReset().mockResolvedValue(50);
  mocks.removeIndex.mockReset().mockResolvedValue(undefined);
});

describe('getDatasetVectorSearchData', () => {
  it('reads one metadata snapshot, deduplicates datasets and keeps counts outside Mongo', async () => {
    const teamId = String(new Types.ObjectId());
    const datasetRepo = injectRepo(DatasetRepoToken);
    const datasets = await Promise.all(
      (['none', 'ready'] as const).map(async (pgIndex) => {
        const created = await datasetRepo.create({
          data: {
            teamId,
            tmbId: String(new Types.ObjectId()),
            name: pgIndex,
            type: DatasetTypeEnum.dataset
          }
        });
        if (pgIndex === 'ready') {
          await connectionMongo.connection
            .collection('datasets')
            .updateOne(
              { _id: new Types.ObjectId(created._id) },
              { $set: { vectorData: { pgIndex, pgIndexCheckedAt: new Date() } } }
            );
        }
        return created;
      })
    );
    const datasetIds = datasets.map((d) => String(d._id));
    const result = await getDatasetVectorSearchData({
      teamId,
      datasetIds: [...datasetIds, datasetIds[0]]
    });
    expect(result).toEqual([
      { datasetId: datasetIds[0], rows: 50, pgIndex: 'none' },
      { datasetId: datasetIds[1], rows: 50, pgIndex: 'ready' }
    ]);
    expect(mocks.count).toHaveBeenCalledTimes(2);
    expect(
      await getDatasetVectorSearchData({
        teamId,
        datasetIds: [datasetIds[1], datasetIds[0], datasetIds[1]]
      })
    ).toEqual([
      { datasetId: datasetIds[1], rows: 50, pgIndex: 'ready' },
      { datasetId: datasetIds[0], rows: 50, pgIndex: 'none' }
    ]);
    expect(
      (
        await connectionMongo.connection
          .collection('datasets')
          .findOne({ _id: new Types.ObjectId(datasetIds[0]) })
      )?.vectorData
    ).toBeUndefined();
    expect(
      await getDatasetVectorSearchData({ teamId: String(new Types.ObjectId()), datasetIds })
    ).toEqual([]);
  });

  it('skips empty scopes and other providers', async () => {
    expect(await getDatasetVectorSearchData({ teamId: 'team', datasetIds: [] })).toBeUndefined();
    mocks.provider = 'milvus';
    expect(
      await getDatasetVectorSearchData({ teamId: 'team', datasetIds: ['id'] })
    ).toBeUndefined();
    expect(mocks.count).not.toHaveBeenCalled();
  });

  it('bounds concurrent cold counts to four', async () => {
    const teamId = String(new Types.ObjectId());
    const datasetRepo = injectRepo(DatasetRepoToken);
    const datasets = await Promise.all(
      Array.from({ length: 9 }, () =>
        datasetRepo.create({
          data: {
            teamId,
            tmbId: String(new Types.ObjectId()),
            name: 'vectors',
            type: DatasetTypeEnum.dataset
          }
        })
      )
    );
    let active = 0;
    let maxActive = 0;
    mocks.count.mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      return 40;
    });
    const result = await getDatasetVectorSearchData({
      teamId,
      datasetIds: datasets.map((d) => String(d._id))
    });
    expect(result).toHaveLength(9);
    expect(maxActive).toBe(4);
  });

  it('normalizes uppercase 24-hex teamId and datasetIds when loading vector routing data', async () => {
    const teamId = String(new Types.ObjectId());
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId: String(new Types.ObjectId()),
        name: 'hex-case',
        type: DatasetTypeEnum.dataset
      }
    });
    const datasetId = String(dataset._id);
    mocks.count.mockResolvedValueOnce(12);

    const result = await getDatasetVectorSearchData({
      teamId: teamId.toUpperCase(),
      datasetIds: [datasetId.toUpperCase(), datasetId]
    });
    expect(result).toEqual([{ datasetId, rows: 12, pgIndex: 'none' }]);
    expect(mocks.count).toHaveBeenCalledExactlyOnceWith({ teamId, datasetId });
  });
});

describe('removeDatasetVectorIndexes', () => {
  it('deduplicates dataset IDs and waits for each confirmed removal', async () => {
    await removeDatasetVectorIndexes({ teamId: 'team', datasetIds: ['a', 'b', 'a'] });
    expect(mocks.removeIndex.mock.calls).toEqual([
      [{ teamId: 'team', datasetId: 'a' }],
      [{ teamId: 'team', datasetId: 'b' }]
    ]);
  });

  it('stops the deletion batch when an index cannot be removed', async () => {
    mocks.removeIndex.mockRejectedValueOnce(new Error('DROP failed'));
    await expect(
      removeDatasetVectorIndexes({
        teamId: 'team',
        datasetIds: ['a', 'b']
      })
    ).rejects.toThrow('DROP failed');
    expect(mocks.removeIndex).toHaveBeenCalledOnce();
  });

  it('does not contact PG for other providers or an empty dataset list', async () => {
    await removeDatasetVectorIndexes({ teamId: 'team', datasetIds: [] });
    mocks.provider = 'milvus';
    await removeDatasetVectorIndexes({ teamId: 'team', datasetIds: ['a'] });
    expect(mocks.removeIndex).not.toHaveBeenCalled();
  });
});
