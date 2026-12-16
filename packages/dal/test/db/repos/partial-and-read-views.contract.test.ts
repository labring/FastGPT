import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum
} from '@fastgpt/global/core/dataset/data/constants';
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

  it('enforces collectionId/collectionIds intersection, stable offset pagination, itemLimit=0/truncation, and error-over-paused precedence', async () => {
    const repo = injectRepo(DatasetTrainingErrorRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const colA = createEntityId();
    const colB = createEntityId();
    const colUnauthorized = createEntityId();

    // colA：同时处于 paused_unpaid 且包含显式分块错误 + rebuildSynonymFailed，共 3 条同 mode+chunkIndex 项用于验翻页稳定排序
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
      doc: {
        _id: new Types.ObjectId(colA),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        name: 'Col A.txt',
        type: DatasetCollectionTypeEnum.file,
        training: { status: 'paused_unpaid' }
      }
    });
    const chunkIds = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()].sort(
      (a, b) => a.toHexString().localeCompare(b.toHexString())
    );
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetDatas,
      doc: {
        _id: chunkIds[0],
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(colA),
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'explicit error wins over paused',
        q: 'chunk-0',
        chunkIndex: 5,
        indexes: []
      }
    });
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetDatas,
      doc: {
        _id: chunkIds[1],
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(colA),
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'second error same chunkIndex',
        q: 'chunk-1',
        chunkIndex: 5,
        indexes: []
      }
    });
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetDatas,
      doc: {
        _id: chunkIds[2],
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(colA),
        indexStatus: DatasetDataIndexStatusEnum.rebuildSynonymFailed,
        indexErrorMsg: 'synonym rebuild failed',
        q: 'chunk-synonym',
        chunkIndex: 1,
        indexes: []
      }
    });

    // colB：另一授权集合（1 条分块失败）
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
      doc: {
        _id: new Types.ObjectId(colB),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        name: 'Col B.txt',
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
        collectionId: new Types.ObjectId(colB),
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'colB error',
        q: 'chunk-b',
        chunkIndex: 1,
        indexes: []
      }
    });

    // colUnauthorized：未授权集合（不应出现在授权交集中）
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
      doc: {
        _id: new Types.ObjectId(colUnauthorized),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        name: 'Secret.txt',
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
        collectionId: new Types.ObjectId(colUnauthorized),
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'secret error',
        q: 'chunk-secret',
        chunkIndex: 1,
        indexes: []
      }
    });

    // 1. collectionId 与 collectionIds 求交：空交集与非法范围统一返回无异常
    expect(
      await repo.hasErrors({
        teamId,
        datasetId,
        collectionId: colUnauthorized,
        collectionIds: [colA, colB]
      })
    ).toBe(false);
    expect(
      await repo.getItemPage({
        scope: { teamId, datasetId, collectionId: colUnauthorized, collectionIds: [colA, colB] },
        offset: 0,
        limit: 10
      })
    ).toEqual({ items: [], total: 0 });
    expect(
      await repo.getCollectionPage({
        scope: { teamId: 'bad-id', datasetId },
        offset: 0,
        limit: 10,
        itemLimit: 5
      })
    ).toEqual({ list: [], total: 0 });

    // 2. 合法交集 + 显式错误优先于 pausedStatus + rebuildSynonymFailed 映射 + offset > 0 翻页稳定排序
    const page1 = await repo.getItemPage({
      scope: { teamId, datasetId, collectionId: colA, collectionIds: [colA, colB] },
      offset: 0,
      limit: 2
    });
    const page2 = await repo.getItemPage({
      scope: { teamId, datasetId, collectionId: colA, collectionIds: [colA, colB] },
      offset: 2,
      limit: 2
    });
    expect(page1.total).toBe(3);
    expect(page2.total).toBe(3);
    const combined = [...page1.items, ...page2.items];
    expect(combined).toHaveLength(3);
    expect(new Set(combined.map((item) => item._id)).size).toBe(3);

    // 两条 index 模式同 chunkIndex=5 项按 _id 升序稳定排列，且显式 errorMsg 优先于 pausedStatus
    const indexItems = combined.filter((item) => item.mode === TrainingModeEnum.index);
    expect(indexItems.map((item) => item._id)).toEqual([
      chunkIds[0].toHexString(),
      chunkIds[1].toHexString()
    ]);
    expect(indexItems[0]?.errorMsg).toBe('explicit error wins over paused');
    expect(indexItems[0]?.pausedStatus).toBeUndefined();

    const synonymItem = combined.find((item) => item.mode === TrainingModeEnum.rebuildSynonym);
    expect(synonymItem).toMatchObject({
      _id: chunkIds[2].toHexString(),
      errorMsg: 'synonym rebuild failed'
    });
    expect(synonymItem?.pausedStatus).toBeUndefined();

    // 3. getCollectionPage：limit <= 0 返回 0，itemLimit = 0 保留集合 total、list 为空，offset > 0 正常翻页，itemLimit 截断预览
    expect(
      await repo.getCollectionPage({
        scope: { teamId, datasetId, collectionIds: [colA, colB] },
        offset: 0,
        limit: 0,
        itemLimit: 5
      })
    ).toEqual({ list: [], total: 0 });

    expect(
      await repo.getCollectionPage({
        scope: { teamId, datasetId, collectionIds: [colA, colB] },
        offset: 0,
        limit: 10,
        itemLimit: 0
      })
    ).toEqual({ list: [], total: 2 });

    const colPage1 = await repo.getCollectionPage({
      scope: { teamId, datasetId, collectionIds: [colA, colB] },
      offset: 0,
      limit: 1,
      itemLimit: 1
    });
    const colPage2 = await repo.getCollectionPage({
      scope: { teamId, datasetId, collectionIds: [colA, colB] },
      offset: 1,
      limit: 1,
      itemLimit: 1
    });
    expect(colPage1.total).toBe(2);
    expect(colPage2.total).toBe(2);
    expect(colPage1.list).toHaveLength(1);
    expect(colPage2.list).toHaveLength(1);
    expect([colPage1.list[0].collection._id, colPage2.list[0].collection._id].sort()).toEqual(
      [colA, colB].sort()
    );
    const colAEntry = [...colPage1.list, ...colPage2.list].find(
      (entry) => entry.collection._id === colA
    );
    expect(colAEntry?.errorCount).toBe(3);
    expect(colAEntry?.items).toHaveLength(1);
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
