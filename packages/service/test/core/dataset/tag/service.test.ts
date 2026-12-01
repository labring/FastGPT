import { describe, expect, it, vi } from 'vitest';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { ensureDatasetTagMigrationCarrier } from '@fastgpt/service/core/dataset/collection/utils';
import { MongoDatasetCollectionTagsV2 } from '@fastgpt/service/core/dataset/tag/schemaV2';
import { datasetCollectionTagService } from '@fastgpt/service/core/dataset/tag/service';

// 验证真实 MongoDB 副本集事务内通过 bridgeClientSessionToDbSession 桥接后的搬迁载体初始化与删除清理
vi.unmock('@fastgpt/service/common/mongo/sessionRun');
const { mongoSessionRun } = await import('@fastgpt/service/common/mongo/sessionRun');

describe('DatasetCollectionTagService & ensureDatasetTagMigrationCarrier (MongoDB replica set integration)', () => {
  it('initializes carrier options from legacy dataset_collection_tags outside tx and honors mongoSessionRun commit/rollback', async () => {
    const teamId = new Types.ObjectId().toHexString();
    const otherTeamId = new Types.ObjectId().toHexString();
    const datasetId = new Types.ObjectId().toHexString();
    const otherDatasetId = new Types.ObjectId().toHexString();

    const rawCollection = connectionMongo.connection.db!.collection('dataset_collection_tags');
    await rawCollection.insertMany([
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: '  security  '
      },
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'compliance'
      },
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'security'
      },
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: '   '
      },
      // 损坏旧记录与隔离对照组不应泄漏到当前承载记录
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: null
      },
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(otherTeamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'other-team-secret'
      },
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(otherDatasetId),
        tag: 'other-dataset-secret'
      }
    ]);

    // 1. 直接读取验证去重/去空/隔离效果（原始 '  security  ' 因首字符空格按字典序排在 'compliance' 之前）
    expect(await datasetCollectionTagService.listLegacyTagNames({ teamId, datasetId })).toEqual([
      'security',
      'compliance'
    ]);

    // 2. 事务回滚时，通过 bridgeClientSessionToDbSession 桥接读取正常，创建的 v2 承载记录随事务回滚
    await expect(
      mongoSessionRun(async (session) => {
        const carrier = await ensureDatasetTagMigrationCarrier({
          teamId,
          datasetId,
          session
        });
        expect(carrier.options).toEqual(['security', 'compliance']);
        expect(carrier.fromMigration).toBe(true);
        throw new Error('rollback-carrier');
      })
    ).rejects.toThrow('rollback-carrier');

    expect(
      await MongoDatasetCollectionTagsV2.findOne({ teamId, datasetId, fromMigration: true }).lean()
    ).toBeNull();

    // 3. 事务提交后 v2 承载记录落库且包含去重/去空后的历史标签选项
    const committed = await mongoSessionRun((session) =>
      ensureDatasetTagMigrationCarrier({
        teamId,
        datasetId,
        session
      })
    );
    expect(committed.options).toEqual(['security', 'compliance']);

    const persisted = await MongoDatasetCollectionTagsV2.findOne({
      teamId,
      datasetId,
      fromMigration: true
    }).lean();
    expect(persisted?.options).toEqual(['security', 'compliance']);

    // 4. 清理验证仅删除指定团队指定知识库记录
    expect(
      await datasetCollectionTagService.deleteByDatasets({ teamId, datasetIds: [datasetId] })
    ).toBe(5);
    expect(
      await datasetCollectionTagService.listLegacyTagNames({
        teamId: otherTeamId,
        datasetId
      })
    ).toEqual(['other-team-secret']);
    expect(
      await datasetCollectionTagService.listLegacyTagNames({
        teamId,
        datasetId: otherDatasetId
      })
    ).toEqual(['other-dataset-secret']);
  });
});
