import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { createMongoTestHarness, type MongoTestHarness } from '@fastgpt/dal/testing';
import { EvaluationStatusEnum } from '@fastgpt/global/core/app/evaluation/constants';
import { EvaluationRecoveryRepoToken } from '@fastgpt/dal/db/repos/evaluationRecovery/repo';
import { evaluationRecoveryMongoCollection } from '../../../db/repos/evaluationRecovery/mongo/schema';
import { DatasetTrainingErrorRepoToken } from '@fastgpt/dal/db/repos/datasetTrainingError/repo';
import { DAL_MONGO_COLLECTION_NAMES } from '../../../db/repos/_catalog/mongoCollectionNames';
import { datasetCollectionMongoCollection } from '../../../db/repos/datasetCollection/mongo/schema';
import { datasetQaTrainingMongoCollection } from '../../../db/repos/datasetQaTraining/mongo/schema';
import { datasetTrainingErrorMongoCollection } from '../../../db/repos/datasetTrainingError/mongo/schema';

describe('CQRS DatasetTrainingErrorRepository live Mongo contract', () => {
  let harness!: MongoTestHarness;

  beforeAll(async () => {
    harness = await createMongoTestHarness({
      collections: [
        datasetCollectionMongoCollection,
        datasetQaTrainingMongoCollection,
        datasetTrainingErrorMongoCollection
      ]
    });
  }, 60_000);

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await harness.clearAll();
    const db = harness.client.connection.db;
    if (db !== undefined) {
      await db.collection(DAL_MONGO_COLLECTION_NAMES.datasetDatas).deleteMany({});
    }
  });

  it('queries DatasetTrainingErrorRepository across parse, QA, and chunk errors including structured pausedStatus', async () => {
    const repo = injectRepo(DatasetTrainingErrorRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const colPaused = createEntityId();
    const colPausedCapacity = createEntityId();
    const colQaErr = createEntityId();
    const colChunkErr = createEntityId();
    const now = new Date('2026-12-01T10:00:00.000Z');

    // 1. 欠费暂停集合（training.status === 'paused_unpaid' 且 parse 处于 active）
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
      doc: {
        _id: new Types.ObjectId(colPaused),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        name: 'Paused Doc.pdf',
        type: DatasetCollectionTypeEnum.file,
        training: { status: 'paused_unpaid', parse: { status: 'active' } }
      }
    });

    // 1b. 容量不足暂停集合（training.status === 'paused_capacity' 且 parse 处于 active）
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
      doc: {
        _id: new Types.ObjectId(colPausedCapacity),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        name: 'Capacity Paused Doc.pdf',
        type: DatasetCollectionTypeEnum.file,
        training: { status: 'paused_capacity', parse: { status: 'active' } }
      }
    });

    // 2. QA 失败项
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
      doc: {
        _id: new Types.ObjectId(colQaErr),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        name: 'QA Error Doc.md',
        type: DatasetCollectionTypeEnum.file
      }
    });
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetQaTrainings,
      doc: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(colQaErr),
        q: 'qa broken text',
        chunkIndex: 1,
        status: 'error',
        errorMsg: 'qa model timeout',
        retryCount: 0,
        createTime: now,
        updateTime: now
      }
    });

    // 3. 分块最终失败项（dataset_datas 中 indexError: true）
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
      doc: {
        _id: new Types.ObjectId(colChunkErr),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        name: 'Chunk Error Doc.txt',
        type: DatasetCollectionTypeEnum.file
      }
    });
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetDatas,
      doc: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(colChunkErr),
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'vector dim mismatch',
        q: 'chunk failed text',
        chunkIndex: 2,
        indexes: []
      }
    });

    expect(await repo.hasErrors({ teamId, datasetId }, { useReadReplica: true })).toBe(true);
    expect(await repo.hasErrors({ teamId, datasetId, collectionIds: [] })).toBe(false);

    const itemPage = await repo.getItemPage({
      scope: { teamId, datasetId },
      offset: 0,
      limit: 10
    });
    expect(itemPage.total).toBe(4);

    const pausedItem = itemPage.items.find((item) => item.collectionId === colPaused);
    expect(pausedItem?.pausedStatus).toBe('paused_unpaid');
    expect(pausedItem?.errorMsg).toBeUndefined();

    const capacityPausedItem = itemPage.items.find(
      (item) => item.collectionId === colPausedCapacity
    );
    expect(capacityPausedItem?.pausedStatus).toBe('paused_capacity');
    expect(capacityPausedItem?.errorMsg).toBeUndefined();

    const qaItem = itemPage.items.find((item) => item.collectionId === colQaErr);
    expect(qaItem).toMatchObject({
      mode: TrainingModeEnum.qa,
      errorMsg: 'qa model timeout'
    });
    expect(qaItem?.pausedStatus).toBeUndefined();

    const chunkItem = itemPage.items.find((item) => item.collectionId === colChunkErr);
    expect(chunkItem).toMatchObject({
      mode: TrainingModeEnum.index,
      errorMsg: 'vector dim mismatch'
    });
    expect(chunkItem?.pausedStatus).toBeUndefined();

    const colPage = await repo.getCollectionPage({
      scope: { teamId, datasetId },
      offset: 0,
      limit: 10,
      itemLimit: 5
    });
    expect(colPage.total).toBe(4);
    expect(colPage.list.map((entry) => entry.collection._id).sort()).toEqual(
      [colPaused, colPausedCapacity, colQaErr, colChunkErr].sort()
    );

    // 显式直连主库读取路径同样工作
    expect(await repo.hasErrors({ teamId, datasetId }, { useReadReplica: false })).toBe(true);
  });
});

it('recovers an unfinished evaluation once, then only after an exhausted item is retried', async () => {
  const harness = await createMongoTestHarness({
    collections: [evaluationRecoveryMongoCollection]
  });
  try {
    const db = harness.client.connection.db!;
    const teamId = new Types.ObjectId();
    const appId = new Types.ObjectId();
    const evalId = new Types.ObjectId();
    const evaluations = db.collection(DAL_MONGO_COLLECTION_NAMES.evals);
    const items = db.collection(DAL_MONGO_COLLECTION_NAMES.evalItems);
    await db.collection(DAL_MONGO_COLLECTION_NAMES.apps).insertOne({ _id: appId, teamId });
    await evaluations.insertOne({ _id: evalId, appId, teamId });
    await items.insertOne({ evalId, status: EvaluationStatusEnum.evaluating, retry: 0 });
    const recover = () =>
      Array.fromAsync(injectRepo(EvaluationRecoveryRepoToken).iterateRunnableIds());
    expect(await recover()).toEqual([String(evalId)]);
    await evaluations.updateOne({ _id: evalId }, { $set: { finishTime: new Date() } });
    expect(await recover()).toEqual([]);
    await items.updateOne({ evalId }, { $set: { status: EvaluationStatusEnum.queuing, retry: 1 } });
    expect(await recover()).toEqual([String(evalId)]);
  } finally {
    await harness.close();
  }
});
