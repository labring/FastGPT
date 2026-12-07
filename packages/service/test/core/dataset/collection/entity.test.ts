import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { Types } from '@fastgpt/service/common/mongo';
import { MongoDatasetCollection } from '@fastgpt/service/core/dataset/collection/schema';
import {
  countDatasetCollectionsByDatasetIds,
  updateApiFileCollectionSyncMetadata
} from '@fastgpt/service/core/dataset/collection/entity';
import { API_FILE_UPDATE_TIME_METADATA_KEY } from '@fastgpt/service/core/dataset/apiDataset/utils';
import {
  bridgeClientSessionToDbSession,
  mongoSessionRun
} from '@fastgpt/service/common/mongo/sessionRun';

// 全局 mock 会用 fn(null) 跳过真实事务；本文件需要验证事务回滚，必须使用真实实现。
vi.unmock('@fastgpt/service/common/mongo/sessionRun');

const teamId = new Types.ObjectId('65f000000000000000000101');
const otherTeamId = new Types.ObjectId('65f000000000000000000102');
const tmbId = new Types.ObjectId('65f000000000000000000103');
const datasetId = new Types.ObjectId('65f000000000000000000104');
const otherDatasetId = new Types.ObjectId('65f000000000000000000105');
const emptyDatasetId = new Types.ObjectId('65f000000000000000000106');
const folderId = new Types.ObjectId('65f000000000000000000107');
const otherTeamDatasetId = new Types.ObjectId('65f000000000000000000108');

const collection = ({
  dataset = datasetId,
  team = teamId,
  type,
  parentId,
  name
}: {
  dataset?: Types.ObjectId;
  team?: Types.ObjectId;
  type: DatasetCollectionTypeEnum;
  parentId?: Types.ObjectId;
  name: string;
}) => ({
  teamId: team,
  tmbId,
  datasetId: dataset,
  type,
  name,
  ...(parentId ? { parentId } : {})
});

describe('countDatasetCollectionsByDatasetIds', () => {
  beforeEach(async () => {
    await MongoDatasetCollection.deleteMany({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('counts non-folder collections only, including nested files', async () => {
    await MongoDatasetCollection.collection.insertMany([
      collection({ type: DatasetCollectionTypeEnum.folder, name: 'folder' }),
      collection({ type: DatasetCollectionTypeEnum.file, name: 'file' }),
      collection({ type: DatasetCollectionTypeEnum.link, name: 'link' }),
      collection({ type: DatasetCollectionTypeEnum.virtual, name: 'virtual' }),
      collection({ type: DatasetCollectionTypeEnum.images, name: 'images' }),
      collection({
        type: DatasetCollectionTypeEnum.file,
        parentId: folderId,
        name: 'nested file'
      })
    ]);

    const counts = await countDatasetCollectionsByDatasetIds({
      teamId: String(teamId),
      datasetIds: [String(datasetId)]
    });

    expect(counts.get(String(datasetId))).toBe(5);
  });

  it('counts each dataset independently and returns 0 for datasets without collections', async () => {
    await MongoDatasetCollection.collection.insertMany([
      collection({ type: DatasetCollectionTypeEnum.file, name: 'a-1' }),
      collection({ type: DatasetCollectionTypeEnum.file, name: 'a-2' }),
      collection({
        dataset: otherDatasetId,
        type: DatasetCollectionTypeEnum.folder,
        name: 'b-folder'
      })
    ]);

    const counts = await countDatasetCollectionsByDatasetIds({
      teamId: String(teamId),
      datasetIds: [String(datasetId), String(otherDatasetId), String(emptyDatasetId)]
    });

    expect(counts.get(String(datasetId))).toBe(2);
    expect(counts.get(String(otherDatasetId))).toBe(0);
    expect(counts.get(String(emptyDatasetId))).toBe(0);
  });

  it('ignores collections from another team', async () => {
    await MongoDatasetCollection.collection.insertMany([
      collection({
        dataset: otherTeamDatasetId,
        team: otherTeamId,
        type: DatasetCollectionTypeEnum.file,
        name: 'other team file'
      })
    ]);

    const counts = await countDatasetCollectionsByDatasetIds({
      teamId: String(teamId),
      datasetIds: [String(otherTeamDatasetId)]
    });

    expect(counts.get(String(otherTeamDatasetId))).toBe(0);
  });

  it.each([{ datasetIds: [] }, { datasetIds: ['invalid-dataset-id'] }])(
    'returns zero counts without querying mongo when there are no valid dataset IDs: $datasetIds',
    async ({ datasetIds }) => {
      const aggregateSpy = vi.spyOn(MongoDatasetCollection, 'aggregate');

      await expect(
        countDatasetCollectionsByDatasetIds({ teamId: String(teamId), datasetIds })
      ).resolves.toEqual(new Map(datasetIds.map((id) => [id, 0])));
      expect(aggregateSpy).not.toHaveBeenCalled();
    }
  );
});

describe('updateApiFileCollectionSyncMetadata', () => {
  beforeEach(async () => {
    await MongoDatasetCollection.deleteMany({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes name and confirmed update time in one update scoped by team and dataset', async () => {
    const { insertedIds } = await MongoDatasetCollection.collection.insertMany([
      collection({ type: DatasetCollectionTypeEnum.apiFile, name: 'old name' }),
      collection({
        team: otherTeamId,
        type: DatasetCollectionTypeEnum.apiFile,
        name: 'other team'
      })
    ]);
    const [collectionId, otherCollectionId] = Object.values(insertedIds);

    await updateApiFileCollectionSyncMetadata({
      collectionId: String(collectionId),
      teamId: String(teamId),
      datasetId: String(datasetId),
      name: 'new name',
      updateTimeMs: 1732590324759
    });

    const updated = await MongoDatasetCollection.findById(collectionId).lean();
    expect(updated?.name).toBe('new name');
    expect(updated?.metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY]).toBe(1732590324759);

    // 条件含 teamId：同名 _id 在其他团队不应被改写
    await updateApiFileCollectionSyncMetadata({
      collectionId: String(otherCollectionId),
      teamId: String(teamId),
      datasetId: String(datasetId),
      name: 'should not apply'
    });
    const untouched = await MongoDatasetCollection.findById(otherCollectionId).lean();
    expect(untouched?.name).toBe('other team');
  });

  it('writes inside the caller transaction and rolls back with it', async () => {
    const { insertedIds } = await MongoDatasetCollection.collection.insertMany([
      collection({ type: DatasetCollectionTypeEnum.apiFile, name: 'old name' })
    ]);
    const collectionId = Object.values(insertedIds)[0];

    await expect(
      mongoSessionRun(async (session) => {
        await updateApiFileCollectionSyncMetadata({
          collectionId: String(collectionId),
          teamId: String(teamId),
          datasetId: String(datasetId),
          name: 'tx name',
          updateTimeMs: 1732590324759,
          tx: bridgeClientSessionToDbSession(session)
        });
        throw new Error('rollback');
      })
    ).rejects.toThrow('rollback');

    const row = await MongoDatasetCollection.findById(collectionId).lean();
    expect(row?.name).toBe('old name');
    expect(row?.metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY]).toBeUndefined();
  });

  it('skips the update when there is nothing to write', async () => {
    const updateSpy = vi.spyOn(MongoDatasetCollection, 'updateOne');

    await updateApiFileCollectionSyncMetadata({
      collectionId: String(folderId),
      teamId: String(teamId),
      datasetId: String(datasetId)
    });

    expect(updateSpy).not.toHaveBeenCalled();
  });
});
