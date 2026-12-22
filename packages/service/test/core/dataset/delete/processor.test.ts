import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetParseChunkRepoToken } from '@fastgpt/dal/db/repos/datasetParseChunk/repo';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  DatasetCollectionTagTypeEnum,
  DatasetTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import {
  datasetDeleteProcessor,
  deleteTeamAllDatasets
} from '@fastgpt/service/core/dataset/delete/processor';
import { markDatasetsForDeletion } from '@fastgpt/service/core/dataset/delete/mongo/mark';
import { datasetCollectionTagService } from '@fastgpt/service/core/dataset/tag/service';
import {
  countResourcePermissionDocs,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import { getUser } from '@test/datas/users';
import { getDatasetCollectionTagV2Collection } from '@test/utils/datasetCollectionTagV2Fixture';
import { datasetSynonymService } from '@fastgpt/service/core/dataset/synonym/service';
import { DatasetSynonymSchemaVersion } from '@fastgpt/global/core/dataset/synonym';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { serviceEnv } from '@fastgpt/service/env';
import * as vectorTasks from '@fastgpt/service/core/dataset/vectorTask/service';
import { countDatasetDataDocs, insertDatasetDataDocs } from '@test/utils/datasetDataFixture';
import { mockVectorDelete } from '@test/mocks/common/vector';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { S3PrivateBucket } from '@fastgpt/service/common/s3/buckets/private';
import * as imageController from '@fastgpt/service/common/file/image/controller';
import { clearExpiredMinioFiles } from '@fastgpt/service/common/s3/lifecycle/cleanup';
import { s3FileDeleteMQService, type DatasetDeleteJobData } from '@fastgpt/dal/redis/bullmq';

const mocks = vi.hoisted(() => ({
  removeIndexes: vi.fn(),
  addDeleteJob: vi.fn<(data: DatasetDeleteJobData) => Promise<void>>()
}));
vi.mock('@fastgpt/service/core/dataset/vectorData/service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  removeDatasetVectorIndexes: mocks.removeIndexes
}));
vi.mock('@fastgpt/service/core/dataset/delete/index', () => ({
  addDatasetDeleteJob: mocks.addDeleteJob
}));
vi.mock('@fastgpt/service/core/dataset/datasetSync', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  removeDatasetSyncJobScheduler: vi.fn(async () => {})
}));

vi.unmock('@fastgpt/service/common/mongo/sessionRun');
const { executeS3DeleteJob } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/queue/delete')
>('@fastgpt/service/common/s3/queue/delete');

const originalDatasetSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;

const createDeleteJob = (data: DatasetDeleteJobData) => ({ data });

describe('datasetDeleteProcessor', () => {
  beforeEach(() => {
    mocks.removeIndexes.mockReset().mockResolvedValue(undefined);
    mocks.addDeleteJob.mockReset().mockResolvedValue(undefined);
    mockVectorDelete.mockClear();
  });
  afterEach(() => {
    Reflect.set(serviceEnv, 'DATASET_SYNONYM_ENABLED', originalDatasetSynonymEnabled);
  });

  it('rolls back the deletion marker and training ownership together', async () => {
    const { scope } = await createDatasetCollectionFixture();
    const training = {
      status: 'active',
      revision: 1,
      usageId: String(new Types.ObjectId()),
      runId: 'in-flight',
      runningItems: { [scope.collectionId]: TrainingModeEnum.parse }
    };
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne({ _id: new Types.ObjectId(scope.collectionId) }, { $set: { training } });
    const abort = new Error('Abort dataset deletion');

    await expect(
      runInTransaction(
        async (tx) => {
          await markDatasetsForDeletion(
            { teamId: scope.teamId, datasetIds: [scope.datasetId] },
            tx
          );
          throw abort;
        },
        { dialect: 'mongo' }
      )
    ).rejects.toBe(abort);

    expect(
      await injectRepo(DatasetRepoToken).existsActive({ id: scope.datasetId, teamId: scope.teamId })
    ).toBe(true);
    expect(
      await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
    ).toMatchObject({
      training
    });
  });

  it('blocks old worker commits on deletion decision and replays pending training revocation before deletion', async () => {
    const { scope } = await createDatasetCollectionFixture();
    const training = {
      status: 'active',
      revision: 1,
      usageId: String(new Types.ObjectId()),
      runId: 'in-flight',
      runningItems: { [scope.collectionId]: TrainingModeEnum.parse }
    };
    const collections = connectionMongo.connection.db!.collection('dataset_collections');
    await collections.updateOne(
      { _id: new Types.ObjectId(scope.collectionId) },
      { $set: { training } }
    );

    // 模拟删除决定已提交，但提交后撤销训练的分批任务尚未执行（进程中断）。
    await injectRepo(DatasetRepoToken).markDeleted({
      teamId: scope.teamId,
      datasetIds: [scope.datasetId]
    });
    expect(
      await injectRepo(DatasetRepoToken).lockForTrainingCommit({
        teamId: scope.teamId,
        datasetId: scope.datasetId
      })
    ).toBe(false);
    expect(
      (await collections.findOne({ _id: new Types.ObjectId(scope.collectionId) }))?.training
    ).toMatchObject({ status: 'active', runId: 'in-flight', revision: 1 });

    let revokedBeforeIndexRemoval: unknown;
    mocks.removeIndexes.mockImplementationOnce(async () => {
      const doc = await collections.findOne({ _id: new Types.ObjectId(scope.collectionId) });
      revokedBeforeIndexRemoval = doc?.training;
    });

    await datasetDeleteProcessor(
      createDeleteJob({ teamId: scope.teamId, datasetId: scope.datasetId })
    );
    expect(revokedBeforeIndexRemoval).toMatchObject({
      status: 'active',
      revision: 2
    });
    expect(revokedBeforeIndexRemoval).not.toHaveProperty('runId');
    expect(revokedBeforeIndexRemoval).not.toHaveProperty('runningItems');
    expect(await injectRepo(DatasetRepoToken).findById({ id: scope.datasetId })).toBeNull();
  });

  it('waits for index removal before deleting vectors or the dataset record', async () => {
    const user = await getUser('dataset-delete-index-order');
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        name: 'deleting',
        type: DatasetTypeEnum.dataset,
        deleteTime: new Date()
      }
    });
    let release!: () => void;
    mocks.removeIndexes.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    const deleting = datasetDeleteProcessor(
      createDeleteJob({
        teamId: user.teamId,
        datasetId: String(dataset._id)
      })
    );
    try {
      await vi.waitFor(() => expect(mocks.removeIndexes).toHaveBeenCalledOnce());
      expect(await injectRepo(DatasetRepoToken).findById({ id: dataset._id })).not.toBeNull();
      expect(mockVectorDelete).not.toHaveBeenCalled();
    } finally {
      release();
      await deleting;
    }
    expect(await injectRepo(DatasetRepoToken).findById({ id: dataset._id })).toBeNull();
  });

  it('retains all deletion records on DROP failure and can finish the next attempt', async () => {
    const user = await getUser('dataset-delete-index-retry');
    const root = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        name: 'folder',
        type: DatasetTypeEnum.folder,
        deleteTime: new Date()
      }
    });
    const child = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        name: 'child',
        parentId: root._id,
        type: DatasetTypeEnum.dataset,
        deleteTime: new Date()
      }
    });
    const tagV2Repo = injectRepo(DatasetCollectionTagV2RepoToken);
    const rawTagV2Collection = getDatasetCollectionTagV2Collection();
    const rawDatasetsCollection = connectionMongo.connection.collection('datasets');
    await tagV2Repo.create({
      teamId: user.teamId,
      datasetId: String(child._id),
      tag: 'keep-until-index-removed',
      tagType: DatasetCollectionTagTypeEnum.string
    });
    const job = createDeleteJob({ teamId: user.teamId, datasetId: String(root._id) });
    mocks.removeIndexes.mockRejectedValueOnce(new Error('DROP connection lost'));
    await expect(datasetDeleteProcessor(job)).rejects.toThrow('DROP connection lost');
    expect(
      await rawDatasetsCollection.countDocuments({
        _id: { $in: [new Types.ObjectId(root._id), new Types.ObjectId(child._id)] }
      })
    ).toBe(2);
    expect(
      await rawTagV2Collection.countDocuments({ datasetId: new Types.ObjectId(child._id) })
    ).toBe(1);
    expect(mockVectorDelete).not.toHaveBeenCalled();
    await datasetDeleteProcessor(job);
    expect(
      await rawDatasetsCollection.countDocuments({
        _id: { $in: [new Types.ObjectId(root._id), new Types.ObjectId(child._id)] }
      })
    ).toBe(0);
    expect(mocks.removeIndexes).toHaveBeenCalledTimes(2);
  });

  it('commits each chunk batch with its vector tasks and resumes a failed dataset deletion', async () => {
    const { scope } = await createDatasetCollectionFixture();
    const { teamId, datasetId, collectionId } = scope;
    const job = createDeleteJob({ teamId, datasetId });
    const rows = Array.from({ length: 502 }, (_, i) => ({
      ...scope,
      q: 'text',
      chunkIndex: i,
      indexes: i === 0 ? [] : [{ dataId: String(i) }]
    }));
    await insertDatasetDataDocs(rows);
    await markDatasetsForDeletion({ teamId, datasetIds: [datasetId] });

    // 在尾批已登记向量但尚未提交时中断，前一批应保留进度。
    const schedule = vectorTasks.scheduleBatchVectorDeletion;
    const failLast = vi
      .spyOn(vectorTasks, 'scheduleBatchVectorDeletion')
      .mockImplementation(async (params) => {
        const id = await schedule(params);
        if (params.rows.length === 2) throw new Error('interrupted after vector registration');
        return id;
      });
    try {
      await expect(datasetDeleteProcessor(job)).rejects.toThrow(
        'interrupted after vector registration'
      );
    } finally {
      failLast.mockRestore();
    }
    expect(await countDatasetDataDocs({ collectionId })).toBe(2);
    expect(
      await injectRepo(DatasetRepoToken).listDeletedIdsByIds({ teamId, datasetIds: [datasetId] })
    ).toEqual([datasetId]);
    const db = connectionMongo.connection.db!;
    expect(await db.collection('vector_tasks').countDocuments({ datasetId })).toBe(0);
    expect(
      await db.collection('s3_ttls').countDocuments({ prefixKey: `dataset/${datasetId}/` })
    ).toBe(0);

    await datasetDeleteProcessor(job);
    expect(await countDatasetDataDocs({ collectionId })).toBe(0);
    expect(await injectRepo(DatasetRepoToken).findById({ id: datasetId })).toBeNull();
    const deleted = mockVectorDelete.mock.calls.flatMap(([call]) => call.idList);
    expect(deleted.sort()).toEqual(
      rows.flatMap((row) => row.indexes.map((index) => index.dataId)).sort()
    );
  });

  it('cleans marked collections, permissions and legacy images even with a corrupt image prefix', async () => {
    const {
      scope: { teamId, tmbId, datasetId }
    } = await createDatasetCollectionFixture();
    const collections = connectionMongo.connection.collection('dataset_collections');
    const images = connectionMongo.connection.collection('images');
    const _id = new Types.ObjectId();
    const relatedId = String(_id);
    const owner = { teamId: new Types.ObjectId(teamId) };
    await collections.insertOne({
      ...owner,
      _id,
      datasetId: new Types.ObjectId(datasetId),
      deleteTime: new Date(),
      chunkImagePrefixId: 42,
      metadata: { relatedImgId: relatedId }
    });
    await images.insertOne({ ...owner, metadata: { relatedId } });
    const permission = {
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceId: String(_id)
    };
    await insertResourcePermissionDocs([{ ...permission, tmbId, permission: ReadRoleVal }]);
    await markDatasetsForDeletion({ teamId, datasetIds: [datasetId] });

    await datasetDeleteProcessor(createDeleteJob({ teamId, datasetId }));

    expect(await collections.countDocuments({ datasetId: new Types.ObjectId(datasetId) })).toBe(0);
    expect(await countResourcePermissionDocs(permission)).toBe(0);
    expect(await images.countDocuments({ 'metadata.relatedId': relatedId })).toBe(0);
  });

  it('cleans orphan chunks and multiple QA batches even after their collection is gone', async () => {
    const { scope } = await createDatasetCollectionFixture();
    const { teamId, datasetId, collectionId } = scope;
    const staged = injectRepo(DatasetParseChunkRepoToken);
    const run = { ...scope, parseRunId: 'orphan' };
    await staged.createMany({
      items: [{ ...run, target: 'qa', seq: 0, createdAt: new Date() }]
    });
    const qa = injectRepo(DatasetQaTrainingRepoToken);
    await qa.createMany({
      items: Array.from({ length: 501 }, (_, chunkIndex) => ({ ...scope, chunkIndex }))
    });
    await insertDatasetDataDocs([{ ...scope, indexes: [{ dataId: '712' }] }]);
    await injectRepo(DatasetCollectionRepoToken).deleteByIds({
      teamId,
      collectionIds: [collectionId]
    });
    await markDatasetsForDeletion({ teamId, datasetIds: [datasetId] });

    await datasetDeleteProcessor(createDeleteJob({ teamId, datasetId }));

    expect(await staged.countByParseRun(run)).toBe(0);
    expect(await qa.count({ teamId, datasetId })).toBe(0);
    expect(await countDatasetDataDocs({ datasetId })).toBe(0);
    expect(mockVectorDelete).toHaveBeenCalledWith({
      teamId,
      datasetId,
      collectionId,
      idList: ['712']
    });
  });

  it('clears the remaining QA when a collection worker deletes the first batch concurrently', async () => {
    const { scope, collection } = await createDatasetCollectionFixture();
    const { teamId, datasetId, tmbId, collectionId } = scope;
    const [other] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        { teamId, datasetId, tmbId, type: collection.type, name: 'other', nameSortKey: 'other' }
      ]
    });
    const qa = injectRepo(DatasetQaTrainingRepoToken);
    await qa.createMany({
      items: [
        ...Array.from({ length: 500 }, (_, chunkIndex) => ({ ...scope, chunkIndex })),
        { ...scope, collectionId: other._id, chunkIndex: 0 }
      ]
    });
    await markDatasetsForDeletion({ teamId, datasetIds: [datasetId] });

    // 整库任务已选中首批 ID，集合任务抢先提交这 500 条的删除。
    const raw = connectionMongo.connection.collection('dataset_qa_trainings');
    const remove = raw.deleteMany.bind(raw);
    const competing = vi.spyOn(raw, 'deleteMany').mockImplementationOnce(async (...args) => {
      const count = await runInTransaction((tx) =>
        qa.deleteMany({ teamId, datasetId, collectionIds: [collectionId], batchSize: 500, tx })
      );
      expect(count).toBe(500);
      return remove(...args);
    });
    try {
      await datasetDeleteProcessor(createDeleteJob({ teamId, datasetId }));
      expect(competing).toHaveBeenCalled();
      expect(await qa.count({ teamId, datasetId })).toBe(0);
      expect(await injectRepo(DatasetRepoToken).findById({ id: datasetId })).toBeNull();
    } finally {
      competing.mockRestore();
    }
  });

  it('keeps unmarked datasets intact because the delete marker prevents later builds', async () => {
    const user = await getUser('dataset-delete-index-marker');
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        name: 'active',
        type: DatasetTypeEnum.dataset
      }
    });
    await expect(
      datasetDeleteProcessor(
        createDeleteJob({
          teamId: user.teamId,
          datasetId: String(dataset._id)
        })
      )
    ).rejects.toThrow('marked for deletion');
    expect(mocks.removeIndexes).not.toHaveBeenCalled();
    expect(await injectRepo(DatasetRepoToken).findById({ id: dataset._id })).not.toBeNull();
  });

  it('routes a team and its nested datasets through the same index removal barrier', async () => {
    const user = await getUser('team-delete-indexes');
    const datasetRepo = injectRepo(DatasetRepoToken);
    const root = await datasetRepo.create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        name: 'folder',
        type: DatasetTypeEnum.folder
      }
    });
    const child = await datasetRepo.create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        parentId: root._id,
        name: 'child',
        type: DatasetTypeEnum.dataset
      }
    });
    const standalone = await datasetRepo.create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        name: 'standalone',
        type: DatasetTypeEnum.dataset
      }
    });
    await deleteTeamAllDatasets(user.teamId);
    const jobs = mocks.addDeleteJob.mock.calls.map(([data]) => data);
    expect(jobs.map(({ datasetId }) => String(datasetId)).sort()).toEqual(
      [String(root._id), String(standalone._id)].sort()
    );
    expect(
      await connectionMongo.connection
        .collection('datasets')
        .countDocuments({ teamId: new Types.ObjectId(user.teamId), deleteTime: { $ne: null } })
    ).toBe(3);
    for (const data of jobs) await datasetDeleteProcessor(createDeleteJob(data));
    expect(
      mocks.removeIndexes.mock.calls.flatMap(([scope]) => scope.datasetIds.map(String)).sort()
    ).toEqual([root, child, standalone].map((dataset) => String(dataset._id)).sort());
    expect(await datasetRepo.count({ teamId: String(user.teamId) })).toBe(0);
  });

  it('deletes permissions for the dataset and all its children', async () => {
    Reflect.set(serviceEnv, 'DATASET_SYNONYM_ENABLED', false);
    const user = await getUser('dataset-delete-permission');
    const otherTeamUser = await getUser('dataset-delete-permission-other-team');
    const deleteTime = new Date();

    const datasetRepo = injectRepo(DatasetRepoToken);
    const rootDataset = await datasetRepo.create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        name: 'root folder',
        type: DatasetTypeEnum.folder,
        deleteTime
      }
    });
    const childDataset = await datasetRepo.create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        parentId: rootDataset._id,
        name: 'child dataset',
        type: DatasetTypeEnum.dataset,
        deleteTime
      }
    });
    const retainedDataset = await datasetRepo.create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        name: 'retained dataset',
        type: DatasetTypeEnum.dataset
      }
    });
    const otherTeamDataset = await datasetRepo.create({
      data: {
        teamId: String(otherTeamUser.teamId),
        tmbId: String(otherTeamUser.tmbId),
        name: 'other team dataset',
        type: DatasetTypeEnum.dataset,
        deleteTime
      }
    });
    const rootDatasetObjId = new Types.ObjectId(rootDataset._id);
    const childDatasetObjId = new Types.ObjectId(childDataset._id);
    const retainedDatasetObjId = new Types.ObjectId(retainedDataset._id);
    const otherTeamDatasetObjId = new Types.ObjectId(otherTeamDataset._id);
    const synonym = await datasetSynonymService.createConfig({
      data: {
        teamId: String(user.teamId),
        datasetId: String(childDataset._id),
        version: 1,
        enabled: true,
        schemaVersion: DatasetSynonymSchemaVersion
      }
    });
    await datasetSynonymService.createMappings({
      items: [
        {
          teamId: String(user.teamId),
          datasetId: String(childDataset._id),
          synonymFileId: synonym._id,
          fileVersion: 1,
          standardizedTerm: '退款',
          normalizedStandardizedTerm: '退款',
          synonymTerms: ['退钱'],
          normalizedSynonymTerms: ['退钱'],
          allTerms: '退款 退钱',
          fingerprint: 'refund'
        }
      ]
    });

    const legacyTagCollection =
      connectionMongo.connection.db!.collection('dataset_collection_tags');
    await legacyTagCollection.insertMany([
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(user.teamId),
        datasetId: childDatasetObjId,
        tag: 'legacy-child-tag'
      },
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(user.teamId),
        datasetId: retainedDatasetObjId,
        tag: 'legacy-retained-tag'
      },
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(otherTeamUser.teamId),
        datasetId: rootDatasetObjId,
        tag: 'legacy-other-team-same-dataset'
      }
    ]);
    const tagV2Repo = injectRepo(DatasetCollectionTagV2RepoToken);
    await tagV2Repo.createMany({
      items: [
        {
          teamId: user.teamId,
          datasetId: String(rootDataset._id),
          tag: 'root-v2-tag',
          tagType: DatasetCollectionTagTypeEnum.string
        },
        {
          teamId: user.teamId,
          datasetId: String(childDataset._id),
          tag: 'child-v2-tag',
          tagType: DatasetCollectionTagTypeEnum.string
        },
        {
          teamId: user.teamId,
          datasetId: String(retainedDataset._id),
          tag: 'retained-v2-tag-1',
          tagType: DatasetCollectionTagTypeEnum.string
        },
        {
          teamId: user.teamId,
          datasetId: String(retainedDataset._id),
          tag: 'retained-v2-tag-2',
          tagType: DatasetCollectionTagTypeEnum.string
        },
        {
          teamId: otherTeamUser.teamId,
          datasetId: String(rootDataset._id),
          tag: 'other-team-same-dataset-id',
          tagType: DatasetCollectionTagTypeEnum.string
        },
        {
          teamId: otherTeamUser.teamId,
          datasetId: String(otherTeamDataset._id),
          tag: 'other-team-dataset-tag',
          tagType: DatasetCollectionTagTypeEnum.string
        }
      ]
    });

    await insertResourcePermissionDocs([
      {
        teamId: user.teamId,
        tmbId: user.tmbId,
        resourceType: PerResourceTypeEnum.dataset,
        resourceId: rootDataset._id,
        permission: OwnerRoleVal
      },
      {
        teamId: user.teamId,
        tmbId: user.tmbId,
        resourceType: PerResourceTypeEnum.dataset,
        resourceId: childDataset._id,
        permission: ReadRoleVal
      },
      {
        teamId: user.teamId,
        tmbId: user.tmbId,
        resourceType: PerResourceTypeEnum.dataset,
        resourceId: retainedDataset._id,
        permission: OwnerRoleVal
      },
      {
        teamId: user.teamId,
        tmbId: user.tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: rootDataset._id,
        permission: OwnerRoleVal
      },
      {
        teamId: otherTeamUser.teamId,
        tmbId: otherTeamUser.tmbId,
        resourceType: PerResourceTypeEnum.dataset,
        resourceId: rootDataset._id,
        permission: OwnerRoleVal
      }
    ]);

    await datasetDeleteProcessor(
      createDeleteJob({
        teamId: user.teamId,
        datasetId: String(rootDataset._id)
      })
    );

    expect(
      await countResourcePermissionDocs({
        teamId: user.teamId,
        resourceType: PerResourceTypeEnum.dataset,
        resourceId: { $in: [rootDataset._id, childDataset._id] }
      })
    ).toBe(0);
    expect(
      await countResourcePermissionDocs({
        teamId: user.teamId,
        resourceType: PerResourceTypeEnum.dataset,
        resourceId: retainedDataset._id
      })
    ).toBe(1);
    expect(
      await countResourcePermissionDocs({
        teamId: user.teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: rootDataset._id
      })
    ).toBe(1);
    expect(
      await countResourcePermissionDocs({
        teamId: otherTeamUser.teamId,
        resourceType: PerResourceTypeEnum.dataset,
        resourceId: rootDataset._id
      })
    ).toBe(1);

    const rawDatasetsCollection = connectionMongo.connection.collection('datasets');
    expect(
      await rawDatasetsCollection.countDocuments({
        _id: { $in: [rootDatasetObjId, childDatasetObjId] }
      })
    ).toBe(0);
    expect(await rawDatasetsCollection.countDocuments({ _id: retainedDatasetObjId })).toBe(1);
    expect(
      await datasetCollectionTagService.listLegacyTagNames({
        teamId: user.teamId,
        datasetId: String(childDataset._id)
      })
    ).toEqual([]);
    expect(
      await legacyTagCollection.countDocuments({
        teamId: new Types.ObjectId(user.teamId),
        datasetId: childDatasetObjId
      })
    ).toBe(0);
    expect(
      await legacyTagCollection.countDocuments({
        teamId: new Types.ObjectId(user.teamId),
        datasetId: retainedDatasetObjId
      })
    ).toBe(1);
    expect(
      await legacyTagCollection.countDocuments({
        teamId: new Types.ObjectId(otherTeamUser.teamId),
        datasetId: rootDatasetObjId
      })
    ).toBe(1);
    const rawTagV2Collection = getDatasetCollectionTagV2Collection();
    expect(
      await rawTagV2Collection.countDocuments({
        teamId: new Types.ObjectId(user.teamId),
        datasetId: { $in: [rootDatasetObjId, childDatasetObjId] }
      })
    ).toBe(0);
    expect(
      await rawTagV2Collection.countDocuments({
        teamId: new Types.ObjectId(user.teamId),
        datasetId: retainedDatasetObjId
      })
    ).toBe(2);
    expect(
      await rawTagV2Collection.countDocuments({
        teamId: new Types.ObjectId(otherTeamUser.teamId),
        datasetId: rootDatasetObjId
      })
    ).toBe(1);
    expect(
      await rawTagV2Collection.countDocuments({
        teamId: new Types.ObjectId(otherTeamUser.teamId),
        datasetId: otherTeamDatasetObjId
      })
    ).toBe(1);
    await expect(
      datasetSynonymService.getConfig({
        teamId: String(user.teamId),
        datasetId: String(childDataset._id)
      })
    ).resolves.toBeNull();
    await expect(
      datasetSynonymService.countMappings({
        teamId: String(user.teamId),
        datasetId: String(childDataset._id)
      })
    ).resolves.toBe(0);
  });

  it('defers dataset avatar deletion into the final hard-delete transaction with session', async () => {
    const user = await getUser('dataset-delete-avatar-tx');
    const avatar = `/api/system/img/avatar/${user.teamId}/ds-del.png`;
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        name: 'avatar-dataset',
        avatar,
        type: DatasetTypeEnum.dataset,
        deleteTime: new Date()
      }
    });
    const removeAvatarSpy = vi.spyOn(imageController, 'removeImageByPath');
    mocks.removeIndexes.mockRejectedValueOnce(new Error('vector offline'));
    const job = createDeleteJob({ teamId: user.teamId, datasetId: String(dataset._id) });

    try {
      await expect(datasetDeleteProcessor(job)).rejects.toThrow('vector offline');
      expect(removeAvatarSpy).not.toHaveBeenCalled();

      // 已登记目录但最终事务失败，不能丢失删除标记或提前提交目录清理。
      removeAvatarSpy.mockRejectedValueOnce(new Error('avatar cleanup failed'));
      await expect(datasetDeleteProcessor(job)).rejects.toThrow('avatar cleanup failed');
      const prefixKey = `dataset/${dataset._id}/`;
      const ttls = connectionMongo.connection.collection('s3_ttls');
      expect(await ttls.countDocuments({ prefixKey })).toBe(0);
      expect(
        await injectRepo(DatasetRepoToken).listDeletedIdsByIds({
          teamId: user.teamId,
          datasetIds: [dataset._id]
        })
      ).toEqual([dataset._id]);
      removeAvatarSpy.mockClear();

      await datasetDeleteProcessor(job);
      expect(await ttls.countDocuments({ prefixKey })).toBe(1);
      expect(removeAvatarSpy).toHaveBeenCalledExactlyOnceWith(avatar, expect.anything());
      expect(await injectRepo(DatasetRepoToken).findById({ id: dataset._id })).toBeNull();
    } finally {
      removeAvatarSpy.mockRestore();
    }
  });

  it('cleans 3-level subtree with BSON ObjectId avatar and fails fast without orphaning when a required cleanup field is unreadable', async () => {
    const user = await getUser('dataset-delete-corrupted-branch');
    const teamOid = new Types.ObjectId(user.teamId);
    const tmbOid = new Types.ObjectId(user.tmbId);
    const deletedAt = new Date();
    const rawDatasets = connectionMongo.connection.collection('datasets');

    // 1. 历史 BSON ObjectId avatar 正常归一化并清理整棵三级树
    const bsonRootId = new Types.ObjectId();
    const bsonMidId = new Types.ObjectId();
    const bsonLeafId = new Types.ObjectId();
    const legacyAvatarOid = new Types.ObjectId();
    await rawDatasets.insertMany([
      {
        _id: bsonRootId,
        teamId: teamOid,
        tmbId: tmbOid,
        parentId: null,
        type: DatasetTypeEnum.folder,
        name: 'bson-root',
        deleteTime: deletedAt
      },
      {
        _id: bsonMidId,
        teamId: teamOid,
        tmbId: tmbOid,
        parentId: bsonRootId,
        type: DatasetTypeEnum.folder,
        name: 'bson-mid',
        avatar: legacyAvatarOid,
        deleteTime: deletedAt
      },
      {
        _id: bsonLeafId,
        teamId: teamOid,
        tmbId: tmbOid,
        parentId: bsonMidId,
        type: DatasetTypeEnum.dataset,
        name: 'bson-leaf',
        deleteTime: deletedAt
      }
    ]);

    await datasetDeleteProcessor(
      createDeleteJob({ teamId: user.teamId, datasetId: bsonRootId.toHexString() })
    );
    expect(
      await rawDatasets.countDocuments({ _id: { $in: [bsonRootId, bsonMidId, bsonLeafId] } })
    ).toBe(0);

    // 2. 物理删除必需字段无法解析时任务必须失败并保留全部记录，绝不删掉根节点留下孤儿后代
    const corruptRootId = new Types.ObjectId();
    const corruptMidId = new Types.ObjectId();
    const corruptLeafId = new Types.ObjectId();
    await rawDatasets.insertMany([
      {
        _id: corruptRootId,
        teamId: teamOid,
        tmbId: tmbOid,
        parentId: null,
        type: DatasetTypeEnum.folder,
        name: 'corrupt-root',
        deleteTime: deletedAt
      },
      {
        _id: corruptMidId,
        teamId: teamOid,
        tmbId: tmbOid,
        parentId: corruptRootId,
        type: DatasetTypeEnum.folder,
        name: 'corrupt-mid',
        avatar: { invalid: true },
        deleteTime: deletedAt
      },
      {
        _id: corruptLeafId,
        teamId: teamOid,
        tmbId: tmbOid,
        parentId: corruptMidId,
        type: DatasetTypeEnum.dataset,
        name: 'corrupt-leaf',
        deleteTime: deletedAt
      }
    ]);

    await expect(
      datasetDeleteProcessor(
        createDeleteJob({ teamId: user.teamId, datasetId: corruptRootId.toHexString() })
      )
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);
    expect(
      await rawDatasets.countDocuments({
        _id: { $in: [corruptRootId, corruptMidId, corruptLeafId] }
      })
    ).toBe(3);
  });
});

describe('deleteTeamAllDatasets', () => {
  beforeEach(() => {
    mocks.removeIndexes.mockReset().mockResolvedValue(undefined);
    mocks.addDeleteJob.mockReset().mockResolvedValue(undefined);
    mockVectorDelete.mockClear();
  });

  it('queues every dataset tree and cleans images after the team record is gone', async () => {
    const user = await getUser('team-image-cleanup');
    const datasetRepo = injectRepo(DatasetRepoToken);
    const folder = await datasetRepo.create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        name: 'folder',
        type: DatasetTypeEnum.folder
      }
    });
    const child = await createDatasetCollectionFixture({ user });
    const independent = await createDatasetCollectionFixture({ user });
    await datasetRepo.moveById({ id: child.dataset._id, parentId: folder._id });
    const contexts = [child, independent];
    const bucket = new S3PrivateBucket();
    const originalBuckets = global.s3BucketMap;
    const enqueue = vi
      .spyOn(s3FileDeleteMQService, 'addJob')
      .mockRejectedValue(new Error('queue offline'));
    global.s3BucketMap = { [S3Buckets.private]: bucket };
    try {
      const images = contexts.map(({ scope }) => {
        const prefix = `dataset/${scope.datasetId}/chunk-images/${scope.collectionId}/`;
        return {
          prefix: `dataset/${scope.datasetId}/`,
          key: `${prefix}file/${'f'.repeat(32)}.png`,
          legacyKey: `dataset/${scope.datasetId}/file/${'e'.repeat(32)}.pdf`
        };
      });
      for (const [index, { scope }] of contexts.entries()) {
        await injectRepo(DatasetCollectionRepoToken).ensureChunkImagePrefixId({
          teamId: scope.teamId,
          datasetId: scope.datasetId,
          collectionId: scope.collectionId
        });
        await bucket.client.uploadObject({ key: images[index].key, body: Buffer.from('fixture') });
        await bucket.client.uploadObject({
          key: images[index].legacyKey,
          body: Buffer.from('old source file')
        });
      }

      await deleteTeamAllDatasets(user.teamId);
      const jobs = mocks.addDeleteJob.mock.calls.map(([data]) => data);
      expect(jobs.map(({ datasetId }) => String(datasetId)).sort()).toEqual(
        [String(folder._id), independent.scope.datasetId].sort()
      );
      expect(
        await connectionMongo.connection
          .collection('datasets')
          .countDocuments({ teamId: new Types.ObjectId(user.teamId), deleteTime: { $ne: null } })
      ).toBe(3);
      expect(await connectionMongo.connection.db!.collection('s3_ttls').countDocuments()).toBe(0);

      // 账号/团队元数据被删除后，Dataset 和 S3 worker 仍须仅依靠任务范围继续执行。
      await injectRepo(TeamRepoToken).deleteById({ id: String(user.teamId) });
      // Redis/队列离线时，删除事务仍可原子提交并持久化 0s Outbox 前缀记录，不阻塞数据库清理。
      for (const data of jobs) await datasetDeleteProcessor({ data });
      expect(await datasetRepo.count({ teamId: String(user.teamId) })).toBe(0);
      expect(
        await connectionMongo.connection
          .db!.collection('dataset_collections')
          .countDocuments({ teamId: new Types.ObjectId(user.teamId) })
      ).toBe(0);
      const pendingOutbox = await connectionMongo.connection
        .db!.collection('s3_ttls')
        .find({ prefixKey: { $exists: true } })
        .toArray();
      expect(pendingOutbox.map((doc) => doc.prefixKey).sort()).toEqual(
        [
          `dataset/${String(folder._id)}/`,
          `dataset/${child.scope.datasetId}/`,
          `dataset/${independent.scope.datasetId}/`
        ].sort()
      );
      for (const { key } of images) {
        expect(await bucket.client.getObjectMetadata({ key })).toBeTruthy();
      }

      // 队列恢复后，Cron（clearExpiredMinioFiles）补发残留 Outbox 记录并由 worker 完成物理清理。
      enqueue.mockClear().mockResolvedValue(undefined);
      await clearExpiredMinioFiles();
      expect(enqueue).toHaveBeenCalledTimes(3);
      for (const { prefix, key } of images) {
        expect(enqueue).toHaveBeenCalledWith({
          bucketName: S3Buckets.private,
          prefix,
          ttlId: expect.any(String)
        });
        expect(await bucket.client.getObjectMetadata({ key })).toBeTruthy();
      }
      for (const [job] of enqueue.mock.calls) await executeS3DeleteJob(job);
      for (const { key, legacyKey } of images) {
        await expect(bucket.client.getObjectMetadata({ key })).rejects.toThrow();
        await expect(bucket.client.getObjectMetadata({ key: legacyKey })).rejects.toThrow();
      }
      expect(await connectionMongo.connection.db!.collection('s3_ttls').countDocuments()).toBe(0);
    } finally {
      global.s3BucketMap = originalBuckets;
      enqueue.mockRestore();
    }
  });
});
