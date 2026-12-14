import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { delCollection } from '@fastgpt/service/core/dataset/collection/controller';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  delDatasetRelevantData,
  findDatasetAndAllChildren
} from '@fastgpt/service/core/dataset/controller';
import { clearExpiredMinioFiles } from '@fastgpt/service/common/s3/lifecycle/cleanup';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import {
  datasetSynonymService,
  getDatasetSynonymMatcher
} from '@fastgpt/service/core/dataset/synonym/service';
import { normalizeSynonymTerm } from '@fastgpt/service/core/dataset/synonym/utils';
import { serviceEnv } from '@fastgpt/service/env';
import { s3FileDeleteMQService } from '@fastgpt/dal/redis/bullmq';
import { S3PrivateBucket } from '@fastgpt/service/common/s3/buckets/private';
import {
  findDatasetDataDocById,
  findOneDatasetDataDoc,
  insertDatasetDataDoc
} from '@test/utils/datasetDataFixture';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { getS3ParsedPrefix } from '@fastgpt/service/common/s3/opaqueKey';
import { mockVectorDelete } from '@test/mocks/common/vector';
import { createDatasetCollectionFixture } from '@test/datas/dataset';

const { executeS3DeleteJob } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/queue/delete')
>('@fastgpt/service/common/s3/queue/delete');

const originalDatasetSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;

/**
 * 构造「冬瓜 ← 枕瓜」词条的两个版本：version-1 是历史残留，version 是当前生效版本。
 */
const seedSynonymConfig = async ({
  teamId,
  datasetId,
  version = 2
}: {
  teamId: string;
  datasetId: string;
  version?: number;
}) => {
  const config = await datasetSynonymService.createConfig({
    data: { teamId, datasetId, version, enabled: true }
  });
  await datasetSynonymService.createMappings({
    items: [version - 1, version].map((fileVersion) => ({
      teamId,
      datasetId,
      synonymFileId: config._id,
      fileVersion,
      standardizedTerm: '冬瓜',
      normalizedStandardizedTerm: normalizeSynonymTerm('冬瓜'),
      synonymTerms: ['枕瓜'],
      normalizedSynonymTerms: [normalizeSynonymTerm('枕瓜')],
      allTerms: '冬瓜 枕瓜',
      fingerprint: `v${fileVersion}`
    }))
  });
  return config;
};

it('rolls back collection, QA source and pending chunk deletion together', async () => {
  const teamId = new Types.ObjectId().toString();
  const datasetId = new Types.ObjectId().toString();
  const tmbId = new Types.ObjectId().toString();
  const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        teamId,
        datasetId,
        tmbId,
        name: 'Deleting document',
        nameSortKey: buildDatasetCollectionNameSortKey('Deleting document'),
        type: DatasetCollectionTypeEnum.virtual
      }
    ]
  });
  const scope = { teamId, datasetId, tmbId, collectionId: collection._id };
  const [qa] = await datasetQaTrainingService.createMany({
    items: [
      {
        teamId: String(teamId),
        datasetId: String(datasetId),
        tmbId: String(tmbId),
        collectionId: String(collection._id),
        q: 'Pending QA source'
      }
    ]
  });
  const chunk = await insertDatasetDataDoc({
    ...scope,
    q: 'Pending index chunk',
    indexes: [{ type: DatasetDataIndexTypeEnum.default, text: 'old', dataId: '123' }],
    indexStatus: DatasetDataIndexStageEnum.index
  });
  const datasets = [{ _id: datasetId, teamId }];
  mockVectorDelete.mockClear();
  const failure = new Error('Dataset delete failed after cleaning its contents');

  await expect(
    runInTransaction(async (tx) => {
      await delDatasetRelevantData({ datasets, tx });
      throw failure;
    })
  ).rejects.toBe(failure);

  expect(await injectRepo(DatasetCollectionRepoToken).existsById({ id: collection._id })).toBe(
    true
  );
  expect(await datasetQaTrainingService.exists({ id: qa._id })).toBe(true);
  expect(await findDatasetDataDocById(chunk._id)).toBeTruthy();

  expect(mockVectorDelete).not.toHaveBeenCalled();
  await runInTransaction((tx) => delDatasetRelevantData({ datasets, tx }));
  expect(mockVectorDelete).toHaveBeenCalledExactlyOnceWith({
    teamId,
    datasetId,
    collectionId: collection._id,
    idList: ['123']
  });

  expect(await injectRepo(DatasetCollectionRepoToken).existsById({ id: collection._id })).toBe(
    false
  );
  expect(await datasetQaTrainingService.exists({ id: qa._id })).toBe(false);
  expect(await findDatasetDataDocById(chunk._id)).toBeNull();
});

it('rolls back collection images without dispatching vector deletion', async () => {
  const { collection, scope } = await createDatasetCollectionFixture();
  const data = await insertDatasetDataDoc({ ...scope, q: 'retain on rollback' });
  const images = connectionMongo.connection.collection('images');
  const image = await images.insertOne({
    teamId: new Types.ObjectId(scope.teamId),
    metadata: { relatedId: scope.collectionId },
    binary: Buffer.from('image')
  });
  mockVectorDelete.mockClear();
  await expect(
    runInTransaction(async (tx) => {
      await delCollection({
        tx,
        delImg: true,
        delFile: false,
        collections: [{ ...collection, metadata: { relatedImgId: scope.collectionId } }]
      });
      throw new Error('intentional collection rollback');
    })
  ).rejects.toThrow('intentional collection rollback');
  expect(await images.countDocuments({ _id: image.insertedId })).toBe(1);
  expect(await findDatasetDataDocById(data._id)).toBeTruthy();
  expect(await injectRepo(DatasetCollectionRepoToken).existsById({ id: scope.collectionId })).toBe(
    true
  );
  expect(mockVectorDelete).not.toHaveBeenCalled();
});

it('does not coerce malformed collection metadata into an image deletion key', async () => {
  const { collection, scope } = await createDatasetCollectionFixture();
  const images = connectionMongo.connection.collection('images');
  const image = await images.insertOne({
    teamId: new Types.ObjectId(scope.teamId),
    metadata: { relatedId: '42' },
    binary: Buffer.from('keep')
  });
  await runInTransaction((tx) =>
    delCollection({
      tx,
      delImg: true,
      delFile: false,
      collections: [{ ...collection, metadata: { relatedImgId: 42 } }]
    })
  );
  expect(await images.countDocuments({ _id: image.insertedId })).toBe(1);
});

describe('delDatasetRelevantData synonym retention', () => {
  beforeEach(() => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
  });

  afterAll(() => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: originalDatasetSynonymEnabled });
  });

  // 网站知识库改分块设置是「数据重建」而不是删除知识库：清理完旧分块后，
  // 重建出的分块仍要按同一份词表做 embedding/重排/引用注入，所以词表必须可用。
  it('keeps the active vocabulary readable and matchable after a web re-chunk cleanup', async () => {
    const teamId = new Types.ObjectId().toString();
    const datasetId = new Types.ObjectId().toString();
    const config = await seedSynonymConfig({ teamId, datasetId, version: 2 });

    await runInTransaction((tx) =>
      delDatasetRelevantData({ datasets: [{ _id: datasetId, teamId }], tx }, { keepSynonyms: true })
    );

    // 配置仍可读取，且版本未变化（重建后的分块写入仍以该版本为准）。
    const keptConfig = await datasetSynonymService.getConfig({ teamId, datasetId });
    expect(keptConfig?._id.toString()).toBe(config._id.toString());
    expect(keptConfig?.version).toBe(2);

    // 当前版本的映射原地保留，历史版本残留被顺手回收。
    const [v1Mappings, v2Mappings] = await Promise.all([
      datasetSynonymService.getMappings({ teamId, datasetId, fileVersion: 1 }),
      datasetSynonymService.getMappings({ teamId, datasetId, fileVersion: 2 })
    ]);
    const remainingVersions = Array.from(
      new Set([...v1Mappings, ...v2Mappings].map((item) => item.fileVersion))
    );
    expect(remainingVersions).toEqual([2]);

    // 真实检索能力：matcher 仍能命中「枕瓜 → 冬瓜」。
    const matcher = await getDatasetSynonymMatcher({ teamId, datasetId, fileVersion: 2 });
    expect(matcher.hasMappings).toBe(true);
    expect(matcher.transform('问一下枕瓜排骨汤').usedMappings).toMatchObject([
      { matchedTerm: '枕瓜', standardizedTerm: '冬瓜' }
    ]);
  });

  it('still cascades the vocabulary when the dataset itself is deleted and preserves cache on rollback', async () => {
    const teamId = new Types.ObjectId().toString();
    const datasetId = new Types.ObjectId().toString();
    await seedSynonymConfig({ teamId, datasetId, version: 2 });

    // 先预热 matcher 缓存：回滚不得提前失效缓存，提交后才失效。
    const warmMatcher = await getDatasetSynonymMatcher({ teamId, datasetId, fileVersion: 2 });
    expect(warmMatcher.hasMappings).toBe(true);

    const getMappingsSpy = vi.spyOn(datasetSynonymService, 'getMappings');
    await expect(
      runInTransaction(async (tx) => {
        await delDatasetRelevantData({ datasets: [{ _id: datasetId, teamId }], tx });
        throw new Error('rollback delete');
      })
    ).rejects.toThrow('rollback delete');
    // 事务回滚后仍命中本地热缓存（未回库查询）。
    const afterRollbackMatcher = await getDatasetSynonymMatcher({
      teamId,
      datasetId,
      fileVersion: 2
    });
    expect(afterRollbackMatcher).toBe(warmMatcher);
    expect(getMappingsSpy).not.toHaveBeenCalled();
    getMappingsSpy.mockRestore();

    await runInTransaction((tx) =>
      delDatasetRelevantData({ datasets: [{ _id: datasetId, teamId }], tx })
    );

    expect(await datasetSynonymService.getConfig({ teamId, datasetId })).toBeNull();
    expect(await datasetSynonymService.countMappings({ teamId, datasetId })).toBe(0);

    const matcher = await getDatasetSynonymMatcher({ teamId, datasetId, fileVersion: 2 });
    expect(matcher.hasMappings).toBe(false);
    expect(matcher.transform('问一下枕瓜排骨汤').usedMappings).toEqual([]);
  });
});

describe('delDatasetRelevantData', () => {
  it('rolls back collection and image rows together when clearing fails', async () => {
    const { scope } = await createDatasetCollectionFixture();
    const data = await insertDatasetDataDoc({
      ...scope,
      q: 'retain on rollback',
      imageId: `dataset/${scope.datasetId}/file/${'2'.repeat(32)}.png`
    });
    await expect(
      runInTransaction(async (tx) => {
        await delDatasetRelevantData({
          datasets: [{ _id: scope.datasetId, teamId: scope.teamId }],
          tx
        });
        throw new Error('rollback');
      })
    ).rejects.toThrow('rollback');
    expect(
      await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
    ).toBeTruthy();
    expect(await findDatasetDataDocById(data._id)).toBeTruthy();
    expect(await connectionMongo.connection.db!.collection('s3_ttls').countDocuments()).toBe(0);
  });

  it('retries clearing old resources without deleting new resources in the retained dataset', async () => {
    const { scope } = await createDatasetCollectionFixture();
    const oldFile = `dataset/${scope.datasetId}/file/${'a'.repeat(32)}.pdf`;
    const oldImagePrefix = `dataset/${scope.datasetId}/chunk-images/${scope.collectionId}/`;
    const oldKeys = [
      oldFile,
      `${getS3ParsedPrefix(oldFile)}${'b'.repeat(32)}.png`,
      `${oldImagePrefix}file/${'c'.repeat(32)}.png`,
      `dataset/${scope.datasetId}/file/${'1'.repeat(32)}.png`
    ];
    await connectionMongo.connection.db!.collection('dataset_collections').updateOne(
      { _id: new Types.ObjectId(scope.collectionId) },
      {
        $set: {
          fileId: oldFile,
          chunkImagePrefixId: scope.collectionId
        }
      }
    );
    const bucket = new S3PrivateBucket();
    const originalBuckets = global.s3BucketMap;
    const enqueue = vi
      .spyOn(s3FileDeleteMQService, 'addJob')
      .mockRejectedValue(new Error('queue offline'));
    global.s3BucketMap = { [S3Buckets.private]: bucket };
    try {
      await insertDatasetDataDoc({ ...scope, q: 'old image', imageId: oldKeys[3] });
      for (const key of oldKeys)
        await bucket.client.uploadObject({ key, body: Buffer.from('old') });
      expect((await findOneDatasetDataDoc({ collectionId: scope.collectionId }))?.imageId).toBe(
        oldKeys[3]
      );
      await runInTransaction((tx) =>
        delDatasetRelevantData({
          datasets: [{ _id: scope.datasetId, teamId: scope.teamId }],
          tx
        })
      );
      // 事务提交后即时冲刷遇队列离线：业务提交成功，两条 Outbox 记录（oldImagePrefix + old keys）保留在 s3_ttls 等待 Cron 重试。
      expect(await injectRepo(DatasetRepoToken).findById({ id: scope.datasetId })).toBeTruthy();
      expect(
        await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
      ).toBeNull();
      const pendingOutbox = await connectionMongo.connection
        .db!.collection('s3_ttls')
        .find({})
        .toArray();
      expect(pendingOutbox).toHaveLength(2);
      expect(pendingOutbox.find((doc) => doc.prefixKey === oldImagePrefix)).toBeTruthy();
      expect(pendingOutbox.find((doc) => Array.isArray(doc.keys))?.keys).toEqual([
        oldFile,
        oldKeys[3]
      ]);

      // 同库新集合可能在补投发生前已经写入。清空的删除范围不能扩大为整个 dataset/ 目录。
      const [next] = await injectRepo(DatasetCollectionRepoToken).createMany({
        items: [
          {
            teamId: scope.teamId,
            tmbId: scope.tmbId,
            datasetId: scope.datasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'new collection',
            nameSortKey: buildDatasetCollectionNameSortKey('new collection')
          }
        ]
      });
      const newFile = `dataset/${scope.datasetId}/file/${'d'.repeat(32)}.pdf`;
      const newKeys = [
        newFile,
        `${getS3ParsedPrefix(newFile)}${'e'.repeat(32)}.png`,
        `dataset/${scope.datasetId}/chunk-images/${next._id}/file/${'f'.repeat(32)}.png`
      ];
      for (const key of newKeys)
        await bucket.client.uploadObject({ key, body: Buffer.from('new') });

      const dispatchedJobs: Parameters<typeof executeS3DeleteJob>[0][] = [];
      enqueue.mockClear().mockImplementation(async (job) => {
        dispatchedJobs.push(job);
      });
      // 队列恢复后，Cron 从 s3_ttls 捞起保留的旧范围记录并投递删除，不会误删新导入文件。
      await clearExpiredMinioFiles();
      expect(enqueue).toHaveBeenCalledTimes(2);
      for (const job of dispatchedJobs) await executeS3DeleteJob(job);
      for (const key of oldKeys)
        await expect(bucket.client.getObjectMetadata({ key })).rejects.toThrow();
      for (const key of newKeys)
        expect(await bucket.client.getObjectMetadata({ key })).toBeTruthy();
      expect(await injectRepo(DatasetCollectionRepoToken).findById({ id: next._id })).toBeTruthy();
      expect(await connectionMongo.connection.db!.collection('s3_ttls').countDocuments()).toBe(0);
    } finally {
      global.s3BucketMap = originalBuckets;
      enqueue.mockRestore();
    }
  });
});

describe('findDatasetAndAllChildren', () => {
  it('uses minimal caller projections, normalizes BSON ObjectId avatar, and fails fast on unreadable cleanup fields', async () => {
    const teamId = new Types.ObjectId();
    const tmbId = new Types.ObjectId();
    const rootId = new Types.ObjectId();
    const midFolderId = new Types.ObjectId();
    const leafId = new Types.ObjectId();
    const avatarObjectId = new Types.ObjectId();

    const rawCollection = connectionMongo.connection.collection('datasets');
    await rawCollection.insertMany([
      {
        _id: rootId,
        teamId,
        tmbId,
        parentId: null,
        type: DatasetTypeEnum.folder,
        name: 'Root Folder',
        deleteTime: null
      },
      {
        _id: midFolderId,
        teamId,
        tmbId,
        parentId: rootId,
        type: DatasetTypeEnum.folder,
        name: 'Legacy ObjectId Avatar Folder',
        avatar: avatarObjectId,
        deleteTime: null
      },
      {
        _id: leafId,
        teamId,
        tmbId,
        parentId: midFolderId,
        type: DatasetTypeEnum.dataset,
        name: 'Healthy Leaf Dataset',
        avatar: '/imgs/leaf.png',
        deleteTime: null
      }
    ]);

    const expectedIds = [rootId, midFolderId, leafId].map((id) => id.toHexString());

    const idOnly = await findDatasetAndAllChildren({
      teamId: teamId.toHexString(),
      datasetId: rootId.toHexString(),
      fields: '_id'
    });
    expect(idOnly.map((item) => item._id)).toEqual(expectedIds);

    const stateOnly = await findDatasetAndAllChildren({
      teamId: teamId.toHexString(),
      datasetId: rootId.toHexString(),
      fields: '_id deleteTime'
    });
    expect(stateOnly.map((item) => item._id)).toEqual(expectedIds);

    const cleanupNodes = await findDatasetAndAllChildren({
      teamId: teamId.toHexString(),
      datasetId: rootId.toHexString(),
      fields: '_id teamId avatar'
    });
    expect(cleanupNodes).toEqual([
      { _id: rootId.toHexString(), teamId: teamId.toHexString(), avatar: undefined },
      {
        _id: midFolderId.toHexString(),
        teamId: teamId.toHexString(),
        avatar: avatarObjectId.toHexString()
      },
      { _id: leafId.toHexString(), teamId: teamId.toHexString(), avatar: '/imgs/leaf.png' }
    ]);

    const fullNodes = await findDatasetAndAllChildren({
      teamId: teamId.toHexString(),
      datasetId: rootId.toHexString()
    });
    expect(fullNodes.map((item) => item._id)).toEqual(expectedIds);

    // 子目录头像损坏为非字符串对象时：仅查 _id 与 _id deleteTime 仍必须完整收集整棵三级树；
    // 物理清理投影 _id teamId avatar 必须显式 Fail-Fast 抛错，避免静默跳过分支留下孤儿记录。
    await rawCollection.updateOne({ _id: midFolderId }, { $set: { avatar: { broken: true } } });

    const idOnlyWithDirtyAvatar = await findDatasetAndAllChildren({
      teamId: teamId.toHexString(),
      datasetId: rootId.toHexString(),
      fields: '_id'
    });
    expect(idOnlyWithDirtyAvatar.map((item) => item._id)).toEqual(expectedIds);

    const stateOnlyWithDirtyAvatar = await findDatasetAndAllChildren({
      teamId: teamId.toHexString(),
      datasetId: rootId.toHexString(),
      fields: '_id deleteTime'
    });
    expect(stateOnlyWithDirtyAvatar.map((item) => item._id)).toEqual(expectedIds);

    await expect(
      findDatasetAndAllChildren({
        teamId: teamId.toHexString(),
        datasetId: rootId.toHexString(),
        fields: '_id teamId avatar'
      })
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);
  });
});
