import { describe, expect, it } from 'vitest';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { normalizeSqlFullTextScope } from '@fastgpt/service/common/vectorDB/fullText/utils';
import { DATASET_DATA_COLLECTION_NAME, insertDatasetDataDoc } from '@test/utils/datasetDataFixture';

describe('SQL full-text scope normalization', () => {
  it('converts IDs from an actual persisted MongoDB document before SQL drivers can JSON-encode them', async () => {
    const teamId = new Types.ObjectId(),
      datasetId = new Types.ObjectId(),
      collectionId = new Types.ObjectId();
    const inserted = await insertDatasetDataDoc({
      teamId,
      datasetId,
      collectionId,
      tmbId: new Types.ObjectId(),
      indexes: []
    });
    const doc = await connectionMongo.connection
      .db!.collection<{
        _id: Types.ObjectId;
        teamId: string;
        datasetId: string;
        collectionId: string;
      }>(DATASET_DATA_COLLECTION_NAME)
      .findOne({ _id: inserted._id });
    expect(doc).not.toBeNull();
    expect(typeof doc!.teamId).toBe('object');
    const normalized = normalizeSqlFullTextScope({
      teamId: doc!.teamId,
      datasetIds: [doc!.datasetId],
      filterCollectionIdList: [doc!.collectionId],
      forbidCollectionIdList: [doc!.collectionId],
      query: '原始查询',
      limit: 10
    });
    expect(normalized).toEqual({
      teamId: String(teamId),
      datasetIds: [String(datasetId)],
      filterCollectionIdList: [String(collectionId)],
      forbidCollectionIdList: [String(collectionId)],
      query: '原始查询',
      limit: 10
    });
  });
});
