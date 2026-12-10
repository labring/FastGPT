import { describe, expect, it } from 'vitest';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { MongoDatasetData } from '@fastgpt/service/core/dataset/data/schema';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { getRootUser } from '@test/datas/users';
import { hasSameValue } from '@/service/core/dataset/data/utils';

const createDatasetContext = async () => {
  const root = await getRootUser();
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      name: 'test dataset',
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      type: DatasetTypeEnum.dataset,
      vectorModel: 'text-embedding-3-small',
      agentModel: 'gpt-4o-mini'
    }
  });
  const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        name: 'test collection',
        nameSortKey: buildDatasetCollectionNameSortKey('test collection'),
        type: DatasetCollectionTypeEnum.file,
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        datasetId: String(dataset._id)
      }
    ]
  });

  return { root, dataset, collection };
};

describe('hasSameValue', () => {
  it('should resolve when no data has identical q and a in the same collection', async () => {
    const { root, dataset, collection } = await createDatasetContext();

    await MongoDatasetData.create({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      q: 'same question',
      a: 'old answer',
      indexes: []
    });

    await expect(
      hasSameValue({
        teamId: String(root.teamId),
        datasetId: String(dataset._id),
        collectionId: String(collection._id),
        q: 'same question',
        a: 'new answer'
      })
    ).resolves.toBeUndefined();
  });

  it('should reject when identical q and a already exist', async () => {
    const { root, dataset, collection } = await createDatasetContext();

    await MongoDatasetData.create({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      q: 'same question',
      a: '',
      indexes: []
    });

    await expect(
      hasSameValue({
        teamId: String(root.teamId),
        datasetId: String(dataset._id),
        collectionId: String(collection._id),
        q: 'same question'
      })
    ).rejects.toBe('已经存在完全一致的数据');
  });
});
