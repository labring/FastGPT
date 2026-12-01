import fs from 'node:fs';
import path from 'node:path';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoWinningPlanStages,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  createMongoTestHarness,
  isMongoIndexScanStage,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { DatasetCollectionTagRepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTag/repo';
import { DatasetCollectionTagNameReadSchema } from '@fastgpt/dal/db/repos/datasetCollectionTag/repo.type';
import {
  DatasetCollectionTagCollectionName,
  datasetCollectionTagMongoCollection,
  type DatasetCollectionTagMongoDoc
} from '../../../../db/repos/datasetCollectionTag/mongo/schema';

describe('DatasetCollectionTagRepository Phase 1A dialect, schema purity & contract guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('keeps repo.type.ts 100% database-driver independent', () => {
    const repoTypePath = path.resolve(
      import.meta.dirname,
      '../../../../db/repos/datasetCollectionTag/repo.type.ts'
    );
    const source = fs.readFileSync(repoTypePath, 'utf8');

    expect(source).not.toMatch(
      /\b(mongoose|mongodb|bson|kysely|mysql2|ObjectId|ClientSession|FilterQuery)\b/i
    );
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', () => {
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });

    const repo = injectRepo(DatasetCollectionTagRepoToken);
    const teamId = createEntityId();
    const datasetId = createEntityId();

    expect(() => repo.listByDataset({ teamId, datasetId })).toThrow(DbConfigurationError);
    expect(() => repo.listByDataset({ teamId, datasetId })).toThrow(
      /DatasetCollectionTagRepository/
    );
    expect(() => repo.deleteByDatasets({ teamId, datasetIds: [datasetId] })).toThrow(
      DbConfigurationError
    );
    expect(() => repo.deleteByDatasets({ teamId, datasetIds: [] })).toThrow(DbConfigurationError);
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [datasetCollectionTagMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('DatasetCollectionTagRepository live contract (Phase 1A MongoDB)', () => {
  // Phase 1A 显式省略 oceanBaseTables / oceanBaseDdls，避免 CI 开启 SeekDB 强门禁时误报。
  const backends = createContractBackends({
    mongoCollections: [datasetCollectionTagMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(DatasetCollectionTagRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('lists dataset tags deterministically with team/dataset isolation, ID normalization, read replica routing, and warn-and-skip on corrupted rows', async () => {
        const teamId = createEntityId();
        const otherTeamId = createEntityId();
        const datasetId = createEntityId();
        const otherDatasetId = createEntityId();

        const idB = createEntityId();
        const idA = createEntityId();
        const idBlank = createEntityId();

        await ctx.insertRawRow({
          table: DatasetCollectionTagCollectionName,
          row: {
            _id: new Types.ObjectId(idB),
            teamId: new Types.ObjectId(teamId),
            datasetId: new Types.ObjectId(datasetId),
            tag: 'zeta'
          }
        });
        await ctx.insertRawRow({
          table: DatasetCollectionTagCollectionName,
          row: {
            _id: new Types.ObjectId(idA),
            teamId: new Types.ObjectId(teamId),
            datasetId: new Types.ObjectId(datasetId),
            tag: '  alpha  '
          }
        });
        await ctx.insertRawRow({
          table: DatasetCollectionTagCollectionName,
          row: {
            _id: new Types.ObjectId(idBlank),
            teamId: new Types.ObjectId(teamId),
            datasetId: new Types.ObjectId(datasetId),
            tag: '   '
          }
        });
        // 隔离对照组：同 team 不同 dataset、同 dataset 不同 team
        await ctx.insertRawRow({
          table: DatasetCollectionTagCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            datasetId: new Types.ObjectId(otherDatasetId),
            tag: 'other-dataset-tag'
          }
        });
        await ctx.insertRawRow({
          table: DatasetCollectionTagCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(otherTeamId),
            datasetId: new Types.ObjectId(datasetId),
            tag: 'other-team-tag'
          }
        });

        const tags = await repo.listByDataset({
          teamId: teamId.toUpperCase(),
          datasetId: datasetId.toUpperCase(),
          useReadReplica: true
        });
        expect(tags).toEqual([
          { _id: idBlank, tag: '   ' },
          { _id: idA, tag: '  alpha  ' },
          { _id: idB, tag: 'zeta' }
        ]);
        expect(
          tags.every((item) => DatasetCollectionTagNameReadSchema.safeParse(item).success)
        ).toBe(true);

        // 非法实体 ID 返回空列表且不抛 CastError
        expect(await repo.listByDataset({ teamId: 'bad-id', datasetId })).toEqual([]);
        expect(await repo.listByDataset({ teamId, datasetId: 'bad-id' })).toEqual([]);

        // 损坏历史记录（缺失或非字符串 tag）走 Warn & Skip，不影响健康行读取
        await ctx.insertRawRow({
          table: DatasetCollectionTagCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            datasetId: new Types.ObjectId(datasetId),
            tag: null
          }
        });
        await ctx.insertRawRow({
          table: DatasetCollectionTagCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            datasetId: new Types.ObjectId(datasetId),
            tag: 12345
          }
        });

        const errorSpy = vi.spyOn(getDbRuntime().getLogger(), 'error');
        try {
          const healthy = await repo.listByDataset({ teamId, datasetId });
          expect(healthy).toEqual([
            { _id: idBlank, tag: '   ' },
            { _id: idA, tag: '  alpha  ' },
            { _id: idB, tag: 'zeta' }
          ]);
          expect(errorSpy).toHaveBeenCalledTimes(2);
        } finally {
          errorSpy.mockRestore();
        }
      });

      it('deletes tags by team and datasetIds with deduplication, team isolation, and invalid-input guards', async () => {
        const teamA = createEntityId();
        const teamB = createEntityId();
        const ds1 = createEntityId();
        const ds2 = createEntityId();
        const dsKeep = createEntityId();

        await ctx.insertRawRow({
          table: DatasetCollectionTagCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamA),
            datasetId: new Types.ObjectId(ds1),
            tag: 'a-1-1'
          }
        });
        await ctx.insertRawRow({
          table: DatasetCollectionTagCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamA),
            datasetId: new Types.ObjectId(ds1),
            tag: 'a-1-2'
          }
        });
        await ctx.insertRawRow({
          table: DatasetCollectionTagCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamA),
            datasetId: new Types.ObjectId(ds2),
            tag: 'a-2-1'
          }
        });
        await ctx.insertRawRow({
          table: DatasetCollectionTagCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamA),
            datasetId: new Types.ObjectId(dsKeep),
            tag: 'a-keep'
          }
        });
        await ctx.insertRawRow({
          table: DatasetCollectionTagCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamB),
            datasetId: new Types.ObjectId(ds1),
            tag: 'b-keep-same-dataset'
          }
        });

        expect(await repo.deleteByDatasets({ teamId: teamA, datasetIds: [] })).toBe(0);
        expect(await repo.deleteByDatasets({ teamId: 'bad-team', datasetIds: [ds1] })).toBe(0);
        expect(await repo.deleteByDatasets({ teamId: teamA, datasetIds: ['bad-ds'] })).toBe(0);

        const deletedCount = await repo.deleteByDatasets({
          teamId: teamA.toUpperCase(),
          datasetIds: [ds1, ds1.toUpperCase(), 'invalid-id', ds2]
        });
        expect(deletedCount).toBe(3);

        expect(await repo.listByDataset({ teamId: teamA, datasetId: ds1 })).toEqual([]);
        expect(await repo.listByDataset({ teamId: teamA, datasetId: ds2 })).toEqual([]);
        expect(
          (await repo.listByDataset({ teamId: teamA, datasetId: dsKeep })).map((item) => item.tag)
        ).toEqual(['a-keep']);
        expect(
          (await repo.listByDataset({ teamId: teamB, datasetId: ds1 })).map((item) => item.tag)
        ).toEqual(['b-keep-same-dataset']);
      });

      it('supports real transactions (commit/rollback/read-your-own-writes), non-tx sessions, and fail-closed wrong-datasource sessions', async () => {
        const teamId = createEntityId();
        const datasetId = createEntityId();
        const tagId = createEntityId();

        await ctx.insertRawRow({
          table: DatasetCollectionTagCollectionName,
          row: {
            _id: new Types.ObjectId(tagId),
            teamId: new Types.ObjectId(teamId),
            datasetId: new Types.ObjectId(datasetId),
            tag: 'tx-tag'
          }
        });

        // 1. 事务回滚：事务内读己之写可见删除结果，异常回滚后原记录完整保留
        await expect(
          runInTransaction(async (tx) => {
            expect(await repo.deleteByDatasets({ teamId, datasetIds: [datasetId], tx })).toBe(1);
            // 事务内即使传入 useReadReplica: true 也必须走主库会话保证读己之写
            expect(
              await repo.listByDataset({ teamId, datasetId, tx, useReadReplica: true })
            ).toEqual([]);
            throw new Error('force-rollback');
          })
        ).rejects.toThrow('force-rollback');

        expect(await repo.listByDataset({ teamId, datasetId })).toEqual([
          { _id: tagId, tag: 'tx-tag' }
        ]);

        // 2. 事务提交：删除持久化生效
        const committedCount = await runInTransaction((tx) =>
          repo.deleteByDatasets({ teamId, datasetIds: [datasetId], tx })
        );
        expect(committedCount).toBe(1);
        expect(await repo.listByDataset({ teamId, datasetId })).toEqual([]);

        // 3. 真实非事务 ClientSession（startSession 未开启事务）透传读写正常执行
        const keptId = createEntityId();
        await ctx.insertRawRow({
          table: DatasetCollectionTagCollectionName,
          row: {
            _id: new Types.ObjectId(keptId),
            teamId: new Types.ObjectId(teamId),
            datasetId: new Types.ObjectId(datasetId),
            tag: 'non-tx-session-tag'
          }
        });
        const model = getDbRuntime().bindMongoModel<
          DatasetCollectionTagMongoDoc,
          Model<DatasetCollectionTagMongoDoc>
        >(datasetCollectionTagMongoCollection);
        const nativeSession = await model.db.startSession();
        try {
          const nonTxSession = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: nativeSession
          }).session;
          expect(await repo.listByDataset({ teamId, datasetId, tx: nonTxSession })).toEqual([
            { _id: keptId, tag: 'non-tx-session-tag' }
          ]);
          expect(
            await repo.deleteByDatasets({ teamId, datasetIds: [datasetId], tx: nonTxSession })
          ).toBe(1);
          expect(await repo.listByDataset({ teamId, datasetId })).toEqual([]);

          // 4. 错误数据源（log）会话即使对非法 ID 或空 datasetIds 也必须先 fail-closed
          const wrongDatasourceTx = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'log',
            nativeTx: nativeSession
          }).session;
          await expect(
            repo.listByDataset({
              teamId: 'invalid-team',
              datasetId: 'invalid-ds',
              tx: wrongDatasourceTx
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.deleteByDatasets({ teamId, datasetIds: [], tx: wrongDatasourceTx })
          ).rejects.toThrow(DbConfigurationError);
        } finally {
          await nativeSession.endSession();
        }
      });
    });
  }
});

describe('DatasetCollectionTagRepository MongoDB legacy upgrade, index plans & OceanBase mixed mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades a pre-existing legacy collection in place with zero index rebuild, zero drift, and full __v compatibility', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      // 按旧 Schema 在隔离库预建集合、存量索引与带 __v 的历史文档
      const collection = db.collection(DatasetCollectionTagCollectionName);
      await collection.createIndex(
        { teamId: 1, datasetId: 1, tag: 1 },
        { name: 'teamId_1_datasetId_1_tag_1' }
      );
      const teamId = new Types.ObjectId();
      const datasetId = new Types.ObjectId();
      const docId = new Types.ObjectId();
      await collection.insertOne({
        _id: docId,
        teamId,
        datasetId,
        tag: 'legacy-preexisting',
        __v: 0
      });

      const indexesBefore = await collection.listIndexes().toArray();
      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: [datasetCollectionTagMongoCollection]
      });
      const indexesAfter = await collection.listIndexes().toArray();
      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [datasetCollectionTagMongoCollection]
      });

      expect(syncReport.errors).toEqual([]);
      expect(syncReport.optionDriftWarnings).toEqual([]);
      expect(syncReport.created).toEqual([]);
      expect(syncReport.skippedExisting).toEqual([
        {
          collection: DatasetCollectionTagCollectionName,
          indexName: 'teamId_1_datasetId_1_tag_1',
          matchedLiveName: 'teamId_1_datasetId_1_tag_1'
        }
      ]);
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);
      expect(indexesAfter).toEqual(indexesBefore);

      const repo = injectRepo(DatasetCollectionTagRepoToken);
      expect(
        await repo.listByDataset({
          teamId: teamId.toHexString(),
          datasetId: datasetId.toHexString()
        })
      ).toEqual([{ _id: docId.toHexString(), tag: 'legacy-preexisting' }]);
      expect(
        await repo.deleteByDatasets({
          teamId: teamId.toHexString(),
          datasetIds: [datasetId.toHexString()]
        })
      ).toBe(1);
    } finally {
      await harness.close();
    }
  });

  it('preserves the legacy composite index and executes IXSCAN with zero COLLSCAN and zero SORT', async () => {
    const harness = await createMongoTestHarness({
      collections: [datasetCollectionTagMongoCollection]
    });

    try {
      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [datasetCollectionTagMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(DatasetCollectionTagCollectionName);
      const liveIndexes = await collection.indexes();
      const targetIndex = liveIndexes.find((idx) => idx.name === 'teamId_1_datasetId_1_tag_1');
      expect(targetIndex?.key).toEqual({ teamId: 1, datasetId: 1, tag: 1 });
      expect(targetIndex?.unique).toBeUndefined();

      const teamIds = Array.from({ length: 6 }, () => new Types.ObjectId());
      const datasetIds = Array.from({ length: 6 }, () => new Types.ObjectId());
      await collection.insertMany(
        Array.from({ length: 120 }, (_, index) => ({
          _id: new Types.ObjectId(),
          teamId: teamIds[index % teamIds.length],
          datasetId: datasetIds[index % datasetIds.length],
          tag: `tag-${String(120 - index).padStart(3, '0')}`
        }))
      );

      const repo = injectRepo(DatasetCollectionTagRepoToken);
      const model = getDbRuntime().bindMongoModel<
        DatasetCollectionTagMongoDoc,
        Model<DatasetCollectionTagMongoDoc>
      >(datasetCollectionTagMongoCollection);

      const targetTeam = teamIds[1]!;
      const targetDataset = datasetIds[1]!;

      const findSpy = vi.spyOn(model, 'find');
      let listQuery: ReturnType<typeof model.find> | undefined;
      try {
        await repo.listByDataset({
          teamId: targetTeam.toHexString(),
          datasetId: targetDataset.toHexString()
        });
        const firstResult = findSpy.mock.results[0];
        if (firstResult?.type === 'return') {
          listQuery = firstResult.value;
        }
      } finally {
        findSpy.mockRestore();
      }

      expect(listQuery).toBeDefined();
      expect(listQuery?.projection()).toEqual({ _id: 1, tag: 1 });
      expect(listQuery?.getOptions().sort).toEqual({ tag: 1 });

      const listExplain = MongoExplainStatsSchema.parse(
        await listQuery!.clone().explain('executionStats')
      );
      const listStages = collectMongoWinningPlanStages(listExplain);
      expect(listStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(listStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        listStages.some((stage) => isMongoIndexScanStage(stage, 'teamId_1_datasetId_1_tag_1')),
        `Expected IXSCAN with teamId_1_datasetId_1_tag_1, got ${JSON.stringify(listStages)}`
      ).toBe(true);

      // 校验真实仓储 deleteByDatasets Query 的执行计划同样命中 teamId_1_datasetId_1_tag_1
      const deleteManySpy = vi.spyOn(model, 'deleteMany');
      let deleteQuery: ReturnType<typeof model.deleteMany> | undefined;
      try {
        await repo.deleteByDatasets({
          teamId: targetTeam.toHexString(),
          datasetIds: [targetDataset.toHexString(), datasetIds[2]!.toHexString()]
        });
        const firstResult = deleteManySpy.mock.results[0];
        if (firstResult?.type === 'return') {
          deleteQuery = firstResult.value;
        }
      } finally {
        deleteManySpy.mockRestore();
      }
      expect(deleteQuery).toBeDefined();

      const deleteExplain = MongoExplainStatsSchema.parse(
        await deleteQuery!.clone().explain('executionStats')
      );
      const deleteStages = collectMongoWinningPlanStages(deleteExplain);
      expect(deleteStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        deleteStages.some((stage) => isMongoIndexScanStage(stage, 'teamId_1_datasetId_1_tag_1')),
        `Expected delete IXSCAN with teamId_1_datasetId_1_tag_1, got ${JSON.stringify(deleteStages)}`
      ).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode and fails closed on OceanBase transactions', async () => {
    const obTxRunner = vi.fn(async ({ execute }) => execute({ engine: 'oceanbase-mock' }));
    const harness = await createHybridOceanBaseMongoTestHarness({
      collections: [datasetCollectionTagMongoCollection],
      oceanBaseTransactionRunner: obTxRunner
    });

    try {
      const repo = injectRepo(DatasetCollectionTagRepoToken);
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const tagId = createEntityId();

      await harness.insertRawRow({
        collection: DatasetCollectionTagCollectionName,
        doc: {
          _id: new Types.ObjectId(tagId),
          teamId: new Types.ObjectId(teamId),
          datasetId: new Types.ObjectId(datasetId),
          tag: 'hybrid-legacy-tag'
        }
      });

      const readInsideMongoTx = await runInTransaction(
        async (mongoTx) => repo.listByDataset({ teamId, datasetId, tx: mongoTx }),
        { dialect: 'mongo' }
      );
      expect(readInsideMongoTx).toEqual([{ _id: tagId, tag: 'hybrid-legacy-tag' }]);

      // 混合模式下回滚 Mongo 事务不落盘
      await expect(
        runInTransaction(
          async (mongoTx) => {
            expect(
              await repo.deleteByDatasets({ teamId, datasetIds: [datasetId], tx: mongoTx })
            ).toBe(1);
            throw new Error('hybrid-mongo-rollback');
          },
          { dialect: 'mongo' }
        )
      ).rejects.toThrow('hybrid-mongo-rollback');

      expect(await repo.listByDataset({ teamId, datasetId })).toEqual([
        { _id: tagId, tag: 'hybrid-legacy-tag' }
      ]);

      const deletedInsideMongoTx = await runInTransaction(
        async (mongoTx) => repo.deleteByDatasets({ teamId, datasetIds: [datasetId], tx: mongoTx }),
        { dialect: 'mongo' }
      );
      expect(deletedInsideMongoTx).toBe(1);
      expect(obTxRunner).not.toHaveBeenCalled();

      // 混合模式下默认主事务为 oceanbase，传入 Mongo-only 仓储（即使为空列表或非法 ID）必须 fail-closed
      await expect(
        runInTransaction(async (obTx) =>
          repo.listByDataset({ teamId: 'bad-id', datasetId: 'bad-id', tx: obTx })
        )
      ).rejects.toThrow(/dialect mismatch/i);
      await expect(
        runInTransaction(async (obTx) =>
          repo.deleteByDatasets({ teamId, datasetIds: [], tx: obTx })
        )
      ).rejects.toThrow(/dialect mismatch/i);
      expect(obTxRunner).toHaveBeenCalledTimes(2);
    } finally {
      await harness.close();
    }
  });
});
