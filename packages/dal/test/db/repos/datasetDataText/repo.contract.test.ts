import { Mongoose, Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { DatasetDataTextRepoToken } from '@fastgpt/dal/db/repos/datasetDataText/repo';
import {
  DatasetDataTextDomainReadSchema,
  DatasetDataTextSearchHitReadSchema
} from '@fastgpt/dal/db/repos/datasetDataText/repo.type';
import { DATASET_DATA_TEXT_UPSERT_CHUNK_SIZE } from '../../../../db/repos/datasetDataText/mongo/repo';
import {
  DatasetDataTextCollectionName,
  datasetDataTextMongoCollection,
  type DatasetDataTextMongoDoc
} from '../../../../db/repos/datasetDataText/mongo/schema';

const buildLegacyDatasetDataTextSchema = () =>
  new Schema({
    teamId: { type: Schema.Types.ObjectId, ref: 'teams', required: true },
    datasetId: { type: Schema.Types.ObjectId, ref: 'datasets', required: true },
    collectionId: { type: Schema.Types.ObjectId, ref: 'dataset_collections', required: true },
    dataId: { type: Schema.Types.ObjectId, ref: 'dataset_datas', required: true },
    fullTextToken: String
  });

describe('DatasetDataTextRepository Phase 1A purity, schema & OceanBase guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves frozen collection name, main datasource, schema options, and exact 3 legacy indexes', () => {
    expect(DatasetDataTextCollectionName).toBe('dataset_data_texts');
    expect(datasetDataTextMongoCollection.datasource).toBe('main');
    expect(datasetDataTextMongoCollection.schema.get('versionKey')).toBe(false);
    expect(
      datasetDataTextMongoCollection.indexes.map(({ key, options }) => ({
        key,
        name: options?.name,
        default_language: options?.default_language
      }))
    ).toEqual([
      {
        key: { teamId: 1, fullTextToken: 'text' },
        name: 'teamId_1_fullTextToken_text',
        default_language: 'none'
      },
      {
        key: { teamId: 1, datasetId: 1, collectionId: 1 },
        name: undefined,
        default_language: undefined
      },
      {
        key: { dataId: 'hashed' },
        name: undefined,
        default_language: undefined
      }
    ]);
  });

  it('normalizes BSON ObjectIds, uppercase hex, and nullish fields in ReadSchemas', () => {
    const id = createEntityId();
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const dataId = createEntityId();

    expect(
      DatasetDataTextDomainReadSchema.parse({
        _id: new Types.ObjectId(id),
        teamId: teamId.toUpperCase(),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(collectionId),
        dataId: dataId.toUpperCase(),
        fullTextToken: null
      })
    ).toEqual({
      _id: id,
      teamId,
      datasetId,
      collectionId,
      dataId,
      fullTextToken: ''
    });

    expect(
      DatasetDataTextDomainReadSchema.parse({
        _id: id,
        teamId,
        datasetId,
        collectionId,
        dataId
      })
    ).toEqual({
      _id: id,
      teamId,
      datasetId,
      collectionId,
      dataId,
      fullTextToken: ''
    });

    expect(
      DatasetDataTextSearchHitReadSchema.parse({
        _id: new Types.ObjectId(id),
        dataId: new Types.ObjectId(dataId),
        collectionId: collectionId.toUpperCase(),
        score: null
      })
    ).toEqual({
      dataId,
      collectionId,
      score: 0
    });

    expect(() =>
      DatasetDataTextSearchHitReadSchema.parse({
        dataId,
        collectionId,
        score: Number.NaN
      })
    ).toThrow();
    expect(() =>
      DatasetDataTextSearchHitReadSchema.parse({
        dataId: 'not-an-entity-id',
        collectionId,
        score: 1.5
      })
    ).toThrow();
  });

  it('fails closed in pure OceanBase mode across all repository methods before any early return', async () => {
    const repo = injectRepo(DatasetDataTextRepoToken);

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () =>
          repo.search({
            teamId: 'invalid-id',
            datasetIds: [],
            searchText: '',
            limit: 0
          }),
        () => repo.upsertMany({ items: [] }),
        () => repo.deleteByDataId({ dataId: 'invalid-id' }),
        () => repo.deleteByDatasetIds({ teamId: 'invalid-id', datasetIds: [] }),
        () =>
          repo.deleteByCollectionIds({
            teamId: 'invalid-id',
            datasetIds: [],
            collectionIds: []
          }),
        () => repo.clearAll()
      ],
      expectedMessagePattern: /DatasetDataTextRepository/
    });
  });

  it('routes Mongo-only transactions cleanly in Phase 1A hybrid mode and rejects OceanBase transactions', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const dataId = createEntityId();

    await runPhase1AHybridVerification({
      collections: [datasetDataTextMongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(DatasetDataTextRepoToken);

        await runInTransaction(
          async (tx) => {
            await repo.upsertMany({
              items: [
                {
                  teamId,
                  datasetId,
                  collectionId,
                  dataId,
                  fullTextToken: 'hybrid alpha beta'
                }
              ],
              tx
            });

            const hits = await repo.search({
              teamId,
              datasetIds: [datasetId],
              searchText: 'alpha',
              limit: 10,
              tx
            });
            expect(hits).toEqual([
              {
                dataId,
                collectionId,
                score: expect.any(Number)
              }
            ]);
          },
          { repos: [DatasetDataTextRepoToken] }
        );
        expect(getOceanBaseTxCalls()).toBe(0);

        const deleted = await repo.deleteByDataId({ dataId });
        expect(deleted).toBe(1);

        await assertRejectsOceanBaseTx((obTx) =>
          repo.search({
            teamId: 'invalid-id',
            datasetIds: [],
            searchText: '',
            limit: 0,
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.upsertMany({ items: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByDataId({ dataId: 'invalid-id', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByDatasetIds({ teamId: 'invalid-id', datasetIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByCollectionIds({
            teamId: 'invalid-id',
            datasetIds: [],
            collectionIds: [],
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.clearAll({ tx: obTx }));
      }
    });
  });
});

describe('DatasetDataTextRepository legacy upgrade & index parity', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades a legacy MongoDB dataset_data_texts collection in place with zero drift and bidirectional doc compatibility', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const legacyProbe = new Mongoose();
      const legacyModel = legacyProbe.model(
        DatasetDataTextCollectionName,
        buildLegacyDatasetDataTextSchema()
      );
      expect(legacyModel.collection.name).toBe(DatasetDataTextCollectionName);

      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: datasetDataTextMongoCollection,
        legacyIndexes: [
          {
            key: { teamId: 1, fullTextToken: 'text' },
            options: { name: 'teamId_1_fullTextToken_text', default_language: 'none' }
          },
          { key: { teamId: 1, datasetId: 1, collectionId: 1 } },
          { key: { dataId: 'hashed' } }
        ]
      });

      expect(syncReport.created).toEqual([]);
      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'dataId_hashed',
        'teamId_1_datasetId_1_collectionId_1',
        'teamId_1_fullTextToken_text'
      ]);
      const textIndex = liveIndexes.find((idx) => idx.name === 'teamId_1_fullTextToken_text');
      expect(textIndex).toMatchObject({
        default_language: 'none',
        weights: { fullTextToken: 1 }
      });

      // 旧写新读：历史文档直接被新仓储检索、原地更新并保留原始 _id
      const legacyId = new Types.ObjectId();
      const teamOid = new Types.ObjectId();
      const datasetOid = new Types.ObjectId();
      const collectionOid = new Types.ObjectId();
      const legacyDataOid = new Types.ObjectId();
      await harness.insertRawRow({
        collection: DatasetDataTextCollectionName,
        doc: {
          _id: legacyId,
          teamId: teamOid,
          datasetId: datasetOid,
          collectionId: collectionOid,
          dataId: legacyDataOid,
          fullTextToken: '历史 检索 词条'
        }
      });

      const repo = injectRepo(DatasetDataTextRepoToken);
      const legacyHits = await repo.search({
        teamId: teamOid.toHexString(),
        datasetIds: [datasetOid.toHexString()],
        searchText: '检索',
        limit: 5
      });
      expect(legacyHits).toEqual([
        {
          dataId: legacyDataOid.toHexString(),
          collectionId: collectionOid.toHexString(),
          score: expect.any(Number)
        }
      ]);

      // 新写旧读：新仓储落库 BSON 类型与旧 Schema 完全一致（四个外键均为 ObjectId，fullTextToken 为 string）
      const newDataId = createEntityId();
      await repo.upsertMany({
        items: [
          {
            teamId: teamOid.toHexString(),
            datasetId: datasetOid.toHexString(),
            collectionId: collectionOid.toHexString(),
            dataId: legacyDataOid.toHexString(),
            fullTextToken: '更新 历史 词条'
          },
          {
            teamId: teamOid.toHexString(),
            datasetId: datasetOid.toHexString(),
            collectionId: collectionOid.toHexString(),
            dataId: newDataId,
            fullTextToken: '新版 写入 词条'
          }
        ]
      });

      const nativeCol = harness.client.connection.db!.collection(DatasetDataTextCollectionName);
      const updatedLegacyDoc = await nativeCol.findOne({ dataId: legacyDataOid });
      expect(updatedLegacyDoc?._id).toEqual(legacyId);
      expect(updatedLegacyDoc?.fullTextToken).toBe('更新 历史 词条');

      const newRawDoc = await nativeCol.findOne({ dataId: new Types.ObjectId(newDataId) });
      expect(newRawDoc).not.toBeNull();
      expect(newRawDoc?._id).toBeInstanceOf(Types.ObjectId);
      expect(newRawDoc?.teamId).toBeInstanceOf(Types.ObjectId);
      expect(newRawDoc?.datasetId).toBeInstanceOf(Types.ObjectId);
      expect(newRawDoc?.collectionId).toBeInstanceOf(Types.ObjectId);
      expect(newRawDoc?.dataId).toBeInstanceOf(Types.ObjectId);
      expect(newRawDoc?.fullTextToken).toBe('新版 写入 词条');
      expect(newRawDoc).not.toHaveProperty('__v');

      // 全量注册表同步与巡检：按目标集合过滤断言零漂移
      const fullSyncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: coreMongoCollections
      });
      const inspectReport = await inspectMongoIndexes({
        client: harness.client,
        collections: coreMongoCollections
      });
      expect(
        fullSyncReport.errors.filter((entry) => entry.collection === DatasetDataTextCollectionName)
      ).toEqual([]);
      expect(
        fullSyncReport.created.filter((entry) => entry.collection === DatasetDataTextCollectionName)
      ).toEqual([]);
      expect(
        inspectReport.missingIndexes.filter(
          (entry) => entry.collection === DatasetDataTextCollectionName
        )
      ).toEqual([]);
      expect(
        inspectReport.optionMismatches.filter(
          (entry) => entry.collection === DatasetDataTextCollectionName
        )
      ).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});

const contractBackends = createContractBackends({
  mongoCollections: [datasetDataTextMongoCollection]
});

describe.each(contractBackends)('DatasetDataTextRepository contract ($name)', (backend) => {
  let ctx: ContractBackendContext;

  beforeAll(async () => {
    ctx = await backend.setup();
  });

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('upserts idempotently by dataId, deduplicates same-batch duplicates, and handles cross-chunk writes', async () => {
    const repo = injectRepo(DatasetDataTextRepoToken);
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const dupDataId = createEntityId();

    const totalItems = DATASET_DATA_TEXT_UPSERT_CHUNK_SIZE + 1;
    const batchItems = Array.from({ length: totalItems }, (_, idx) => ({
      teamId: idx === 0 ? teamId.toUpperCase() : teamId,
      datasetId,
      collectionId,
      dataId: idx === 0 ? dupDataId.toUpperCase() : createEntityId(),
      fullTextToken: `chunk_item_${idx} sharedtoken`
    }));
    // 同批重复 dataId（大小写不同），后写入覆盖前者，禁止插入双行。
    batchItems.push({
      teamId,
      datasetId,
      collectionId,
      dataId: dupDataId,
      fullTextToken: 'deduped_final_token sharedtoken'
    });

    await repo.upsertMany({ items: batchItems });

    const hits = await repo.search({
      teamId,
      datasetIds: [datasetId],
      searchText: 'sharedtoken',
      limit: totalItems + 10
    });
    expect(hits).toHaveLength(totalItems);

    const dedupHits = await repo.search({
      teamId,
      datasetIds: [datasetId],
      searchText: 'deduped_final_token',
      limit: 10
    });
    expect(dedupHits).toEqual([
      {
        dataId: dupDataId,
        collectionId,
        score: expect.any(Number)
      }
    ]);
    expect(
      await repo.search({
        teamId,
        datasetIds: [datasetId],
        searchText: 'chunk_item_0',
        limit: 10
      })
    ).toEqual([]);

    // 再次 upsert 同一 dataId 覆写新内容
    await repo.upsertMany({
      items: [
        {
          teamId,
          datasetId,
          collectionId,
          dataId: dupDataId,
          fullTextToken: 'updated_second_pass'
        }
      ]
    });
    expect(
      await repo.search({
        teamId,
        datasetIds: [datasetId],
        searchText: 'deduped_final_token',
        limit: 10
      })
    ).toEqual([]);
    expect(
      await repo.search({
        teamId,
        datasetIds: [datasetId],
        searchText: 'updated_second_pass',
        limit: 10
      })
    ).toHaveLength(1);
  });

  it('scopes search by team, datasets, whitelist/blacklist collections, default_language=none, limit, tie-break, and warns-and-skips corrupted rows', async () => {
    const repo = injectRepo(DatasetDataTextRepoToken);
    const teamA = createEntityId();
    const teamB = createEntityId();
    const ds1 = createEntityId();
    const ds2 = createEntityId();
    const colAllowed = createEntityId();
    const colForbidden = createEntityId();
    const colOther = createEntityId();
    const data1 = createEntityId();
    const data2 = createEntityId();
    const data3 = createEntityId();
    const dataOtherTeam = createEntityId();

    await repo.upsertMany({
      items: [
        {
          teamId: teamA,
          datasetId: ds1,
          collectionId: colAllowed,
          dataId: data1,
          fullTextToken: '数据库 索引 running'
        },
        {
          teamId: teamA,
          datasetId: ds1,
          collectionId: colForbidden,
          dataId: data2,
          fullTextToken: '数据库 索引 running'
        },
        {
          teamId: teamA,
          datasetId: ds2,
          collectionId: colOther,
          dataId: data3,
          fullTextToken: '数据库 备份 run'
        },
        {
          teamId: teamB,
          datasetId: ds1,
          collectionId: colAllowed,
          dataId: dataOtherTeam,
          fullTextToken: '数据库 索引 running'
        }
      ]
    });

    // default_language='none'：英文不做词干还原，'running' 不应命中 'run'
    const runningHits = await repo.search({
      teamId: teamA,
      datasetIds: [ds1, ds2],
      searchText: 'running',
      limit: 10,
      useReadReplica: true
    });
    expect(runningHits.map((h) => h.dataId)).toEqual([data1, data2]);

    // 白名单与黑名单组合（含大小写归一化交集排斥）
    const filteredHits = await repo.search({
      teamId: teamA,
      datasetIds: [ds1, ds2],
      searchText: '数据库',
      limit: 10,
      filterCollectionIds: [colAllowed.toUpperCase(), colForbidden],
      forbidCollectionIds: [colForbidden.toUpperCase()]
    });
    expect(filteredHits.map((h) => h.dataId)).toEqual([data1]);

    // 仅黑名单排除
    const blacklistHits = await repo.search({
      teamId: teamA,
      datasetIds: [ds1, ds2],
      searchText: '数据库',
      limit: 10,
      forbidCollectionIds: [colForbidden]
    });
    expect(blacklistHits.map((h) => h.dataId)).toEqual([data1, data3]);

    // 白名单为空或全部被黑名单排除时短路返回 []
    expect(
      await repo.search({
        teamId: teamA,
        datasetIds: [ds1],
        searchText: '数据库',
        limit: 10,
        filterCollectionIds: []
      })
    ).toEqual([]);
    expect(
      await repo.search({
        teamId: teamA,
        datasetIds: [ds1],
        searchText: '数据库',
        limit: 10,
        filterCollectionIds: [colForbidden],
        forbidCollectionIds: [colForbidden]
      })
    ).toEqual([]);

    // 限制条数与边界值
    const limited = await repo.search({
      teamId: teamA,
      datasetIds: [ds1, ds2],
      searchText: '数据库',
      limit: 1
    });
    expect(limited).toHaveLength(1);
    expect(
      await repo.search({ teamId: teamA, datasetIds: [ds1], searchText: '数据库', limit: 0 })
    ).toEqual([]);
    expect(
      await repo.search({ teamId: teamA, datasetIds: [ds1], searchText: '数据库', limit: -5 })
    ).toEqual([]);
    expect(
      await repo.search({
        teamId: teamA,
        datasetIds: [ds1],
        searchText: '   ',
        limit: 10
      })
    ).toEqual([]);
    expect(
      await repo.search({
        teamId: 'invalid-team',
        datasetIds: [ds1],
        searchText: '数据库',
        limit: 10
      })
    ).toEqual([]);
    expect(
      await repo.search({
        teamId: teamA,
        datasetIds: ['invalid-ds'],
        searchText: '数据库',
        limit: 10
      })
    ).toEqual([]);

    // 坏行隔离：脏 dataId 跳过而不阻断正常命中
    await ctx.insertRawRow({
      table: DatasetDataTextCollectionName,
      row: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamA),
        datasetId: new Types.ObjectId(ds1),
        collectionId: new Types.ObjectId(colAllowed),
        dataId: 'corrupted-data-id',
        fullTextToken: 'corruptedguardtoken'
      }
    });
    await repo.upsertMany({
      items: [
        {
          teamId: teamA,
          datasetId: ds1,
          collectionId: colAllowed,
          dataId: data1,
          fullTextToken: 'corruptedguardtoken'
        }
      ]
    });
    const resilientHits = await repo.search({
      teamId: teamA,
      datasetIds: [ds1],
      searchText: 'corruptedguardtoken',
      limit: 10
    });
    expect(resilientHits).toEqual([
      {
        dataId: data1,
        collectionId: colAllowed,
        score: expect.any(Number)
      }
    ]);
  });

  it('deletes accurately by dataId, datasetIds, collectionIds (including cross-chunk), and clearAll', async () => {
    const repo = injectRepo(DatasetDataTextRepoToken);
    const teamA = createEntityId();
    const teamB = createEntityId();
    const ds1 = createEntityId();
    const ds2 = createEntityId();
    const col1 = createEntityId();
    const col2 = createEntityId();
    const dataDup = createEntityId();
    const dataDs1Col2 = createEntityId();
    const dataDs2Col1 = createEntityId();
    const dataTeamB = createEntityId();

    // 注入历史重复 dataId 行，验证 deleteByDataId 走 deleteMany 全量清除
    await ctx.insertRawRow({
      table: DatasetDataTextCollectionName,
      row: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamA),
        datasetId: new Types.ObjectId(ds1),
        collectionId: new Types.ObjectId(col1),
        dataId: new Types.ObjectId(dataDup),
        fullTextToken: 'dup row one'
      }
    });
    await ctx.insertRawRow({
      table: DatasetDataTextCollectionName,
      row: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamA),
        datasetId: new Types.ObjectId(ds1),
        collectionId: new Types.ObjectId(col1),
        dataId: new Types.ObjectId(dataDup),
        fullTextToken: 'dup row two'
      }
    });

    await repo.upsertMany({
      items: [
        {
          teamId: teamA,
          datasetId: ds1,
          collectionId: col2,
          dataId: dataDs1Col2,
          fullTextToken: 'scope_ds1_col2'
        },
        {
          teamId: teamA,
          datasetId: ds2,
          collectionId: col1,
          dataId: dataDs2Col1,
          fullTextToken: 'scope_ds2_col1'
        },
        {
          teamId: teamB,
          datasetId: ds1,
          collectionId: col2,
          dataId: dataTeamB,
          fullTextToken: 'scope_teamB'
        }
      ]
    });

    expect(await repo.deleteByDataId({ dataId: 'invalid-id' })).toBe(0);
    expect(await repo.deleteByDataId({ dataId: dataDup })).toBe(2);

    // 跨分片 deleteByCollectionIds（CHUNK_SIZE + 1）
    const extraCollectionIds = Array.from({ length: DEFAULT_MONGO_INSERT_CHUNK_SIZE }, () =>
      createEntityId()
    );
    expect(
      await repo.deleteByCollectionIds({
        teamId: teamA,
        datasetIds: [ds1],
        collectionIds: [...extraCollectionIds, col2]
      })
    ).toBe(1);
    expect(
      await repo.search({
        teamId: teamA,
        datasetIds: [ds1],
        searchText: 'scope_ds1_col2',
        limit: 5
      })
    ).toEqual([]);
    // 同 datasetId 的其他 team 未被误删
    expect(
      await repo.search({
        teamId: teamB,
        datasetIds: [ds1],
        searchText: 'scope_teamB',
        limit: 5
      })
    ).toHaveLength(1);

    // deleteByDatasetIds 仅删目标团队的目标知识库
    expect(await repo.deleteByDatasetIds({ teamId: 'invalid', datasetIds: [ds2] })).toBe(0);
    expect(await repo.deleteByDatasetIds({ teamId: teamA, datasetIds: [] })).toBe(0);
    expect(await repo.deleteByDatasetIds({ teamId: teamA, datasetIds: [ds2] })).toBe(1);
    expect(
      await repo.search({
        teamId: teamA,
        datasetIds: [ds2],
        searchText: 'scope_ds2_col1',
        limit: 5
      })
    ).toEqual([]);

    // clearAll 清空剩余全部文档
    expect(await repo.clearAll()).toBe(1);
    expect(
      await repo.search({
        teamId: teamB,
        datasetIds: [ds1],
        searchText: 'scope_teamB',
        limit: 5
      })
    ).toEqual([]);
  });
});

describe('DatasetDataTextRepository real MongoDB transactions, bridged sessions & query explain', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('commits and rolls back atomically across runInTransaction (CSOT), bridged ClientSession, and plain non-tx ClientSession', async () => {
    const harness = await createMongoTestHarness({
      collections: [datasetDataTextMongoCollection]
    });

    try {
      const repo = injectRepo(DatasetDataTextRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        DatasetDataTextMongoDoc,
        Model<DatasetDataTextMongoDoc>
      >(datasetDataTextMongoCollection);
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const collectionId = createEntityId();
      const dataId1 = createEntityId();
      const dataId2 = createEntityId();
      const capturedDeleteOptions: Array<Record<string, unknown> | undefined> = [];
      const originalDeleteMany = model.deleteMany;
      Object.defineProperty(model, 'deleteMany', {
        configurable: true,
        writable: true,
        value: function (
          this: Model<DatasetDataTextMongoDoc>,
          filter: unknown,
          options?: Record<string, unknown>
        ) {
          capturedDeleteOptions.push(options ? { ...options } : undefined);
          return Reflect.apply(originalDeleteMany, this, [filter, options]);
        }
      });

      try {
        // 1. runInTransaction 提交 + 事务内读己之写 + CSOT 下 deleteByDatasetIds 省略 maxTimeMS
        await runInTransaction(async (tx) => {
          await repo.upsertMany({
            items: [
              {
                teamId,
                datasetId,
                collectionId,
                dataId: dataId1,
                fullTextToken: 'tx_commit_token'
              }
            ],
            tx
          });
          const inTxHits = await repo.search({
            teamId,
            datasetIds: [datasetId],
            searchText: 'tx_commit_token',
            limit: 5,
            useReadReplica: true,
            tx
          });
          expect(inTxHits).toHaveLength(1);
        });

        // 2. runInTransaction 回滚：写入与删除均回滚，且 CSOT 会话不叠加 maxTimeMS
        capturedDeleteOptions.length = 0;
        await expect(
          runInTransaction(async (tx) => {
            await repo.upsertMany({
              items: [
                {
                  teamId,
                  datasetId,
                  collectionId,
                  dataId: dataId2,
                  fullTextToken: 'tx_rollback_token'
                }
              ],
              tx
            });
            await repo.deleteByDatasetIds({ teamId, datasetIds: [datasetId], tx });
            throw new Error('force rollback');
          })
        ).rejects.toThrow('force rollback');
        expect(capturedDeleteOptions).toHaveLength(1);
        expect(capturedDeleteOptions[0]?.maxTimeMS).toBeUndefined();

        expect(
          await repo.search({
            teamId,
            datasetIds: [datasetId],
            searchText: 'tx_commit_token',
            limit: 5
          })
        ).toHaveLength(1);
        expect(
          await repo.search({
            teamId,
            datasetIds: [datasetId],
            searchText: 'tx_rollback_token',
            limit: 5
          })
        ).toEqual([]);

        // 3. 原生 ClientSession 桥接非 CSOT 事务（模拟 mongoSessionRun 的 maxCommitTimeMS 事务）保留 maxTimeMS: 300_000
        const nativeSession = await harness.client.startSession();
        try {
          capturedDeleteOptions.length = 0;
          await expect(
            nativeSession.withTransaction(
              async () => {
                const managed = createManagedDbSession({
                  dialect: 'mongo',
                  datasource: 'main',
                  nativeTx: nativeSession
                });
                try {
                  await repo.deleteByDatasetIds({
                    teamId,
                    datasetIds: [datasetId],
                    tx: managed.session
                  });
                  throw new Error('abort bridged tx');
                } finally {
                  managed.dispose('aborted');
                }
              },
              { maxCommitTimeMS: 60_000 }
            )
          ).rejects.toThrow('abort bridged tx');
          expect(capturedDeleteOptions).toHaveLength(1);
          expect(capturedDeleteOptions[0]?.maxTimeMS).toBe(300_000);
          expect(capturedDeleteOptions[0]?.session).toBe(nativeSession);

          // 普通非事务 ClientSession（inTransaction() === false，timeoutContext === null）同样保留 maxTimeMS: 300_000
          expect(nativeSession.inTransaction()).toBe(false);
          capturedDeleteOptions.length = 0;
          const plainManaged = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: nativeSession
          });
          try {
            await repo.upsertMany({
              items: [
                {
                  teamId,
                  datasetId,
                  collectionId,
                  dataId: dataId2,
                  fullTextToken: 'plain_session_token'
                }
              ],
              tx: plainManaged.session
            });
            const deleted = await repo.deleteByDatasetIds({
              teamId,
              datasetIds: [datasetId],
              tx: plainManaged.session
            });
            expect(deleted).toBe(2);
          } finally {
            plainManaged.dispose('committed');
          }
          expect(capturedDeleteOptions).toHaveLength(1);
          expect(capturedDeleteOptions[0]?.maxTimeMS).toBe(300_000);
          expect(capturedDeleteOptions[0]?.session).toBe(nativeSession);
        } finally {
          await nativeSession.endSession();
        }

        // 4. 无会话调用 deleteByDatasetIds 同样透传 maxTimeMS: 300_000
        capturedDeleteOptions.length = 0;
        expect(await repo.deleteByDatasetIds({ teamId, datasetIds: [datasetId] })).toBe(0);
        expect(capturedDeleteOptions).toHaveLength(1);
        expect(capturedDeleteOptions[0]?.maxTimeMS).toBe(300_000);
        expect(capturedDeleteOptions[0]?.session).toBeUndefined();
      } finally {
        Object.defineProperty(model, 'deleteMany', {
          configurable: true,
          writable: true,
          value: originalDeleteMany
        });
      }
    } finally {
      await harness.close();
    }
  });

  it('uses declared indexes without COLLSCAN across search, deleteByDataId, deleteByDatasetIds, and deleteByCollectionIds', async () => {
    const harness = await createMongoTestHarness({
      collections: [datasetDataTextMongoCollection]
    });

    try {
      const repo = injectRepo(DatasetDataTextRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        DatasetDataTextMongoDoc,
        Model<DatasetDataTextMongoDoc>
      >(datasetDataTextMongoCollection);

      const teamId = createEntityId();
      const datasetId = createEntityId();
      const collectionId = createEntityId();
      const dataId = createEntityId();

      await repo.upsertMany({
        items: [
          {
            teamId,
            datasetId,
            collectionId,
            dataId,
            fullTextToken: 'explain_index_probe'
          }
        ]
      });

      // 1. 拦截 repo.search 真实发出的聚合管道并执行 explain，确认命中复合 text 索引 `teamId_1_fullTextToken_text`（零 COLLSCAN）
      let capturedSearchPipeline: unknown[] | undefined;
      const originalAggregate = model.aggregate;
      Object.defineProperty(model, 'aggregate', {
        configurable: true,
        writable: true,
        value: function (
          this: Model<DatasetDataTextMongoDoc>,
          pipeline: unknown[],
          options?: unknown
        ) {
          capturedSearchPipeline = pipeline;
          return Reflect.apply(originalAggregate, this, [pipeline, options]);
        }
      });
      try {
        const searchHits = await repo.search({
          teamId,
          datasetIds: [datasetId],
          searchText: 'explain_index_probe',
          limit: 10
        });
        expect(searchHits).toHaveLength(1);
      } finally {
        Object.defineProperty(model, 'aggregate', {
          configurable: true,
          writable: true,
          value: originalAggregate
        });
      }
      expect(capturedSearchPipeline).toBeDefined();
      const rawSearchExplain = await model
        .aggregate(capturedSearchPipeline as Parameters<typeof model.aggregate>[0])
        .explain('executionStats');
      const searchExplain = inspectMongoExplainResult(rawSearchExplain);
      expect(searchExplain.hasCollscan).toBe(false);
      expect(searchExplain.usesIndex('teamId_1_fullTextToken_text')).toBe(true);

      // 2. deleteByDataId 命中 `dataId_hashed`
      const byDataExplain = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: () => repo.deleteByDataId({ dataId })
      });
      expect(byDataExplain.explain.hasCollscan).toBe(false);
      expect(byDataExplain.explain.usesIndex('dataId_hashed')).toBe(true);

      // 3. deleteByDatasetIds 命中 `teamId_1_datasetId_1_collectionId_1`
      const byDatasetExplain = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: () => repo.deleteByDatasetIds({ teamId, datasetIds: [datasetId] })
      });
      expect(byDatasetExplain.explain.hasCollscan).toBe(false);
      expect(byDatasetExplain.explain.usesIndex('teamId_1_datasetId_1_collectionId_1')).toBe(true);

      // 4. deleteByCollectionIds 命中 `teamId_1_datasetId_1_collectionId_1`
      const byCollectionExplain = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: () =>
          repo.deleteByCollectionIds({
            teamId,
            datasetIds: [datasetId],
            collectionIds: [collectionId]
          })
      });
      expect(byCollectionExplain.explain.hasCollscan).toBe(false);
      expect(byCollectionExplain.explain.usesIndex('teamId_1_datasetId_1_collectionId_1')).toBe(
        true
      );
    } finally {
      await harness.close();
    }
  });
});
