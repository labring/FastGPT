import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum
} from '@fastgpt/global/core/dataset/data/constants';
import {
  GetDatasetTrainingErrorResponseSchema,
  GetTrainingErrorResponseSchema
} from '@fastgpt/global/openapi/core/dataset/training/api';
import { injectRepo } from '@fastgpt/dal/db/container';
import { createMongoTestHarness, type MongoTestHarness } from '@fastgpt/dal/testing';
import { EvaluationStatusEnum } from '@fastgpt/global/core/app/evaluation/constants';
import { EvaluationRecoveryRepoToken } from '@fastgpt/dal/db/repos/evaluationRecovery/repo';
import { evaluationRecoveryMongoCollection } from '../../../db/repos/evaluationRecovery/mongo/schema';
import { DatasetTrainingErrorRepoToken } from '@fastgpt/dal/db/repos/datasetTrainingError/repo';
import { DatasetTrainingErrorItemReadSchema } from '@fastgpt/dal/db/repos/datasetTrainingError/repo.type';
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
    // 反向插入两条同 chunkIndex=5 记录（先插较大 _id 的 chunkIds[1]），防止自然插入顺序掩盖 _id 副键排序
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
    // 同排名按 (chunkIndex ASC, _id ASC) 稳定分页：page1 为 [chunkIds[2](chunkIndex=1), chunkIds[0](chunkIndex=5)]，page2 为 [chunkIds[1](chunkIndex=5)]
    expect(page1.items.map((item) => item._id)).toEqual([
      chunkIds[2].toHexString(),
      chunkIds[0].toHexString()
    ]);
    expect(page2.items.map((item) => item._id)).toEqual([chunkIds[1].toHexString()]);

    expect(page1.items[0]).toMatchObject({
      _id: chunkIds[2].toHexString(),
      mode: TrainingModeEnum.rebuildSynonym,
      errorMsg: 'synonym rebuild failed'
    });
    expect(page1.items[0]?.pausedStatus).toBeUndefined();
    expect(page1.items[1]).toMatchObject({
      _id: chunkIds[0].toHexString(),
      mode: TrainingModeEnum.index,
      errorMsg: 'explicit error wins over paused'
    });
    expect(page1.items[1]?.pausedStatus).toBeUndefined();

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
    expect(colAEntry?.items[0]?._id).toBe(page1.items[0]?._id);
  });

  it('tolerates legacy unknown index types, non-plain metadata (scalars, Date, ObjectId), and non-string imageDescMap entries identically to DatasetData', async () => {
    const repo = injectRepo(DatasetTrainingErrorRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const unknownIndexChunkId = new Types.ObjectId();
    const scalarMetadataChunkId = new Types.ObjectId();
    const dateMetadataChunkId = new Types.ObjectId();
    const oidMetadataChunkId = new Types.ObjectId();
    const mixedImageDescChunkId = new Types.ObjectId();
    const nestedDate = new Date('2026-01-02T00:00:00.000Z');

    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
      doc: {
        _id: new Types.ObjectId(collectionId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        name: 'Legacy Dirty Chunks.txt',
        type: DatasetCollectionTypeEnum.file
      }
    });

    await Promise.all([
      harness.insertRawRow({
        collection: DAL_MONGO_COLLECTION_NAMES.datasetDatas,
        doc: {
          _id: unknownIndexChunkId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          datasetId: new Types.ObjectId(datasetId),
          collectionId: new Types.ObjectId(collectionId),
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true,
          indexErrorMsg: 'unknown index type err',
          q: 'chunk-unknown-index',
          chunkIndex: 1,
          metadata: { source: 'pdf', createdAt: nestedDate },
          indexes: [{ type: 'future_index_type', text: 'future vector text' }]
        }
      }),
      harness.insertRawRow({
        collection: DAL_MONGO_COLLECTION_NAMES.datasetDatas,
        doc: {
          _id: scalarMetadataChunkId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          datasetId: new Types.ObjectId(datasetId),
          collectionId: new Types.ObjectId(collectionId),
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true,
          indexErrorMsg: 'scalar metadata err',
          q: 'chunk-scalar-metadata',
          chunkIndex: 2,
          metadata: 'legacy-string',
          indexes: []
        }
      }),
      harness.insertRawRow({
        collection: DAL_MONGO_COLLECTION_NAMES.datasetDatas,
        doc: {
          _id: dateMetadataChunkId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          datasetId: new Types.ObjectId(datasetId),
          collectionId: new Types.ObjectId(collectionId),
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true,
          indexErrorMsg: 'bson date metadata err',
          q: 'chunk-date-metadata',
          chunkIndex: 3,
          metadata: new Date('2026-01-01T00:00:00.000Z'),
          indexes: []
        }
      }),
      harness.insertRawRow({
        collection: DAL_MONGO_COLLECTION_NAMES.datasetDatas,
        doc: {
          _id: oidMetadataChunkId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          datasetId: new Types.ObjectId(datasetId),
          collectionId: new Types.ObjectId(collectionId),
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true,
          indexErrorMsg: 'bson objectId metadata err',
          q: 'chunk-oid-metadata',
          chunkIndex: 4,
          metadata: new Types.ObjectId(),
          indexes: []
        }
      }),
      harness.insertRawRow({
        collection: DAL_MONGO_COLLECTION_NAMES.datasetDatas,
        doc: {
          _id: mixedImageDescChunkId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          datasetId: new Types.ObjectId(datasetId),
          collectionId: new Types.ObjectId(collectionId),
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true,
          indexErrorMsg: 'mixed imageDescMap err',
          q: 'chunk-mixed-image-desc',
          chunkIndex: 5,
          imageDescMap: { img1: 'ok', img2: 123, img3: null },
          indexes: 'legacy-scalar-indexes'
        }
      })
    ]);

    expect(await repo.hasErrors({ teamId, datasetId })).toBe(true);

    const itemPage = await repo.getItemPage({
      scope: { teamId, datasetId, collectionId },
      offset: 0,
      limit: 10
    });
    expect(itemPage.total).toBe(5);
    expect(itemPage.items).toHaveLength(5);

    const unknownIndexItem = itemPage.items.find(
      (item) => item._id === unknownIndexChunkId.toHexString()
    );
    expect(unknownIndexItem?.indexes).toEqual([
      { type: UNKNOWN_ENUM_VALUE, text: 'future vector text' }
    ]);
    expect(unknownIndexItem?.dataMetadata).toEqual({ source: 'pdf', createdAt: nestedDate });

    for (const badId of [scalarMetadataChunkId, dateMetadataChunkId, oidMetadataChunkId]) {
      const badMetaItem = itemPage.items.find((item) => item._id === badId.toHexString());
      expect(badMetaItem?.dataMetadata).toBeUndefined();
    }

    const mixedImageDescItem = itemPage.items.find(
      (item) => item._id === mixedImageDescChunkId.toHexString()
    );
    expect(mixedImageDescItem?.imageDescMap).toEqual({ img1: 'ok' });
    expect(mixedImageDescItem?.indexes).toEqual([]);

    const colPage = await repo.getCollectionPage({
      scope: { teamId, datasetId },
      offset: 0,
      limit: 10,
      itemLimit: 10
    });
    expect(colPage.total).toBe(1);
    expect(colPage.list).toHaveLength(1);
    expect(colPage.list[0].errorCount).toBe(5);
    expect(colPage.list[0].items).toHaveLength(5);

    // 验证 DAL 归一化结果直接通过对外 OpenAPI 响应契约校验
    expect(
      GetTrainingErrorResponseSchema.parse({
        total: itemPage.total,
        list: itemPage.items
      }).list
    ).toHaveLength(5);
    expect(
      GetDatasetTrainingErrorResponseSchema.parse({
        total: colPage.total,
        list: colPage.list.map(({ collection, items, errorCount }) => ({
          collection: {
            _id: collection._id,
            collectionId: collection._id,
            name: collection.name,
            type: collection.type
          },
          items,
          errorCount,
          hasMoreItems: items.length < errorCount
        }))
      }).list[0].items
    ).toHaveLength(5);
  });

  it('degrades unknown persisted collection.type, item.mode, and pausedStatus instead of dropping or corrupting error views', async () => {
    const repo = injectRepo(DatasetTrainingErrorRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const unknownTypeColId = createEntityId();

    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
      doc: {
        _id: new Types.ObjectId(unknownTypeColId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        name: 'Future Source Doc',
        type: 'future_source_v2'
      }
    });
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetDatas,
      doc: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(unknownTypeColId),
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'future collection error',
        q: 'chunk-in-future-collection',
        chunkIndex: 0,
        indexes: []
      }
    });

    const colPage = await repo.getCollectionPage({
      scope: { teamId, datasetId },
      offset: 0,
      limit: 10,
      itemLimit: 10
    });
    expect(colPage.total).toBe(1);
    expect(colPage.list).toHaveLength(1);
    expect(colPage.list[0].collection.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(colPage.list[0].items).toHaveLength(1);
    expect(
      GetDatasetTrainingErrorResponseSchema.parse({
        total: colPage.total,
        list: colPage.list.map(({ collection, items, errorCount }) => ({
          collection: {
            _id: collection._id,
            collectionId: collection._id,
            name: collection.name,
            type: collection.type
          },
          items,
          errorCount,
          hasMoreItems: items.length < errorCount
        }))
      }).list[0].collection.type
    ).toBe(UNKNOWN_ENUM_VALUE);

    const parsedUnknownItem = DatasetTrainingErrorItemReadSchema.parse({
      _id: createEntityId(),
      teamId,
      tmbId,
      datasetId,
      collectionId: unknownTypeColId,
      expireAt: new Date(0),
      lockTime: new Date(0),
      mode: 'future_mode_v2',
      pausedStatus: 'paused_future_quota',
      indexes: []
    });
    expect(parsedUnknownItem.mode).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsedUnknownItem.pausedStatus).toBeUndefined();

    const parsedNullPaused = DatasetTrainingErrorItemReadSchema.parse({
      _id: createEntityId(),
      teamId,
      tmbId,
      datasetId,
      collectionId: unknownTypeColId,
      expireAt: new Date(0),
      lockTime: new Date(0),
      mode: TrainingModeEnum.parse,
      pausedStatus: null,
      indexes: []
    });
    expect(parsedNullPaused.pausedStatus).toBeUndefined();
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
