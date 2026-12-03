import fs from 'node:fs';
import path from 'node:path';
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertPhase1APureOceanBaseFailClosed,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  createMongoTestHarness,
  inspectMongoExplainResult,
  type ContractBackendContext,
  type MongoTestHarness
} from '@fastgpt/dal/db/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetSynonymSchemaVersion } from '@fastgpt/global/core/dataset/synonym';
import {
  DatasetSynonymCollectionName,
  datasetSynonymMongoCollection
} from '../../../../db/repos/datasetSynonym/mongo/schema';

const READ_PROJECTION_KEYS = [
  '_id',
  'teamId',
  'datasetId',
  'fileName',
  'size',
  'uploadTime',
  'uploaderId',
  'version',
  'enabled',
  'emptyVersions',
  'schemaVersion',
  'updateTime'
].sort();

const getReadPreferenceMode = (readPreference: unknown): unknown => {
  if (typeof readPreference === 'string') {
    return readPreference;
  }
  if (readPreference !== null && typeof readPreference === 'object' && 'mode' in readPreference) {
    return readPreference.mode;
  }
  return undefined;
};

describe('DatasetSynonymRepository Phase 1A dialect, schema purity & index guards', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('keeps repo.type.ts 100% database-driver independent', () => {
    const repoTypePath = path.resolve(
      import.meta.dirname,
      '../../../../db/repos/datasetSynonym/repo.type.ts'
    );
    const source = fs.readFileSync(repoTypePath, 'utf8');

    expect(source).not.toMatch(/from\s+['"](mongoose|mongodb|kysely|mysql2)/);
    expect(source).not.toContain('Schema.Types.ObjectId');
  });

  it('fails closed in pure OceanBase dialect without fallbackMongo', async () => {
    await assertPhase1APureOceanBaseFailClosed({
      expectedMessagePattern: /DatasetSynonymRepo|Phase 1A|not yet implemented/i,
      invocations: [
        () => DatasetSynonymRepoToken.resolveFactory('oceanbase'),
        () =>
          injectRepo(DatasetSynonymRepoToken).findByTeamAndDataset({
            teamId: createEntityId(),
            datasetId: createEntityId()
          }),
        () =>
          injectRepo(DatasetSynonymRepoToken).create({
            data: {
              teamId: createEntityId(),
              datasetId: createEntityId()
            }
          })
      ]
    });
  });

  it('supports hybrid OceanBase + fallbackMongo reads/writes and rejects cross-dialect sessions', async () => {
    const obTxRunner = vi.fn(
      async ({ execute }: { execute: (nativeTx: unknown) => Promise<unknown> }) =>
        execute({ obTx: 'mock' })
    );
    const harness = await createHybridOceanBaseMongoTestHarness({
      collections: [datasetSynonymMongoCollection],
      oceanBaseTransactionRunner: obTxRunner
    });

    try {
      const repo = injectRepo(DatasetSynonymRepoToken);
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const created = await repo.create({
        data: {
          teamId,
          datasetId,
          fileName: 'hybrid.csv',
          size: 42
        }
      });

      const foundOutsideTx = await repo.findByTeamAndDataset({ teamId, datasetId });
      expect(foundOutsideTx?._id).toBe(created._id);

      const foundInMongoTx = await runInTransaction(
        async (mongoTx) => repo.findById({ id: created._id, tx: mongoTx }),
        { dialect: 'mongo' }
      );
      expect(foundInMongoTx?._id).toBe(created._id);

      await expect(
        runInTransaction(
          async (obTx) => repo.findByTeamAndDataset({ teamId, datasetId, tx: obTx }),
          { dialect: 'oceanbase' }
        )
      ).rejects.toThrow(DbConfigurationError);
      expect(obTxRunner).toHaveBeenCalledTimes(1);
    } finally {
      await harness.close();
    }
  });

  it('upgrades legacy unnamed MongoDB indexes with zero missingIndexes and zero optionDriftWarnings', async () => {
    const harness: MongoTestHarness = await createMongoTestHarness({
      collections: [datasetSynonymMongoCollection]
    });

    try {
      const collection = harness.client.connection.db!.collection(DatasetSynonymCollectionName);
      await collection.dropIndexes().catch(() => undefined);
      // 模拟线上存量旧集合：存在 mongoose 默认命名且未设置自定义 name 的 { teamId: 1, datasetId: 1 } 唯一索引
      await collection.createIndex({ teamId: 1, datasetId: 1 }, { unique: true });

      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: [datasetSynonymMongoCollection]
      });
      expect(syncReport.created).toEqual([]);
      expect(syncReport.errors).toEqual([]);
      expect(syncReport.optionDriftWarnings).toEqual([]);
      expect(syncReport.skippedExisting).toEqual([
        {
          collection: DatasetSynonymCollectionName,
          indexName: 'teamId_1_datasetId_1',
          matchedLiveName: 'teamId_1_datasetId_1'
        }
      ]);

      const inspectReport = await inspectMongoIndexes({
        client: harness.client,
        collections: [datasetSynonymMongoCollection]
      });
      expect(inspectReport.missingIndexes).toEqual([]);
      expect(inspectReport.optionMismatches).toEqual([]);
      expect(inspectReport.extraManagedIndexes).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it('enforces explicit projections, primary/replica read preferences, and IXSCAN explain plans without COLLSCAN', async () => {
    const harness = await createMongoTestHarness({
      collections: [datasetSynonymMongoCollection]
    });

    try {
      const repo = injectRepo(DatasetSynonymRepoToken);
      const model = harness.getModel(datasetSynonymMongoCollection);
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const uploaderId = createEntityId();

      const created = await repo.create({
        data: {
          teamId,
          datasetId,
          uploaderId,
          fileName: 'explain.csv',
          size: 120
        }
      });

      const capturedQueries: Array<{
        projection: unknown;
        readPreference: unknown;
        hasSession: boolean;
        queryClone: ReturnType<typeof model.findOne>;
      }> = [];

      const origFindOne = model.findOne.bind(model);
      vi.spyOn(model, 'findOne').mockImplementation((...args: Parameters<typeof model.findOne>) => {
        const query = origFindOne(...args);
        const origLean = query.lean.bind(query);
        vi.spyOn(query, 'lean').mockImplementation((...leanArgs: Parameters<typeof query.lean>) => {
          const opts = query.getOptions();
          capturedQueries.push({
            projection: opts.projection ?? query.projection(),
            readPreference: opts.readPreference,
            hasSession: opts.session !== undefined,
            queryClone: query.clone()
          });
          return origLean(...leanArgs);
        });
        return query;
      });

      await repo.findById({ id: created._id });
      await repo.findByTeamAndDataset({ teamId, datasetId });
      await repo.findByTeamAndDataset({ teamId, datasetId, useReadReplica: true });
      await runInTransaction(async (tx) => {
        await repo.findByTeamAndDataset({ teamId, datasetId, tx, useReadReplica: true });
      });

      expect(capturedQueries).toHaveLength(4);

      for (const entry of capturedQueries) {
        const keys =
          entry.projection !== null && typeof entry.projection === 'object'
            ? Object.keys(entry.projection).sort()
            : [];
        expect(keys).toEqual(READ_PROJECTION_KEYS);
      }

      // 顺便核对真实 Mongo 文档将实体 ID 保存为原生 BSON ObjectId 且未启用 __v
      const rawDoc = await harness.client.connection
        .db!.collection(DatasetSynonymCollectionName)
        .findOne({ _id: new Types.ObjectId(created._id) });
      expect(rawDoc).not.toBeNull();
      expect(rawDoc?.teamId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc?.datasetId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc?.uploaderId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc && '__v' in rawDoc).toBe(false);

      // 默认强主库读语义：未传 tx 且未开启副本读时强制 primary
      expect(getReadPreferenceMode(capturedQueries[0].readPreference)).toBe('primary');
      expect(getReadPreferenceMode(capturedQueries[1].readPreference)).toBe('primary');
      expect(getReadPreferenceMode(capturedQueries[2].readPreference)).toBe('secondaryPreferred');
      // 活跃事务中强一致性优先：必须带 session 且不路由从库
      expect(capturedQueries[3].hasSession).toBe(true);
      expect(getReadPreferenceMode(capturedQueries[3].readPreference)).not.toBe(
        'secondaryPreferred'
      );

      const explainById = inspectMongoExplainResult(
        await capturedQueries[0].queryClone.explain('executionStats')
      );
      expect(explainById.hasCollscan).toBe(false);
      expect(explainById.usesIndex('_id_')).toBe(true);

      const explainByTeamAndDataset = inspectMongoExplainResult(
        await capturedQueries[1].queryClone.explain('executionStats')
      );
      expect(explainByTeamAndDataset.hasCollscan).toBe(false);
      expect(explainByTeamAndDataset.usesIndex('teamId_1_datasetId_1')).toBe(true);
    } finally {
      await harness.close();
    }
  });
});

const contractBackends = createContractBackends({
  mongoCollections: [datasetSynonymMongoCollection]
});

describe.each(contractBackends)('DatasetSynonymRepository contract ($name)', (backend) => {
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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('creates, normalizes uppercase EntityIds, persists BSON ObjectIds with versionKey=false, and reads back', async () => {
    const repo = injectRepo(DatasetSynonymRepoToken);
    const id = createEntityId().toUpperCase();
    const teamId = createEntityId().toUpperCase();
    const datasetId = createEntityId().toUpperCase();
    const uploaderId = createEntityId().toUpperCase();
    const uploadTime = new Date('2026-03-01T10:00:00.000Z');

    const created = await repo.create({
      data: {
        _id: id,
        teamId,
        datasetId,
        fileName: 'Syn.csv',
        size: 512,
        uploadTime,
        uploaderId,
        emptyVersions: [1, 2]
      }
    });

    expect(created).toEqual({
      _id: id.toLowerCase(),
      teamId: teamId.toLowerCase(),
      datasetId: datasetId.toLowerCase(),
      fileName: 'Syn.csv',
      size: 512,
      uploadTime,
      uploaderId: uploaderId.toLowerCase(),
      version: 1,
      enabled: true,
      emptyVersions: [1, 2],
      schemaVersion: DatasetSynonymSchemaVersion,
      updateTime: expect.any(Date)
    });

    const byId = await repo.findById({ id: created._id.toUpperCase() });
    expect(byId).toEqual(created);

    const byTeamDataset = await repo.findByTeamAndDataset({ teamId, datasetId });
    expect(byTeamDataset).toEqual(created);

    // 非法 EntityId 只读查询安全返回 null，不触发 CastError
    await expect(repo.findById({ id: 'invalid-id' })).resolves.toBeNull();
    await expect(repo.findByTeamAndDataset({ teamId: 'bad', datasetId })).resolves.toBeNull();
  });

  it('performs CAS activateVersion, disableVersion, pullEmptyVersions, and deleteByDatasets scope filtering', async () => {
    const repo = injectRepo(DatasetSynonymRepoToken);
    const teamId = createEntityId();
    const datasetA = createEntityId();
    const datasetB = createEntityId();
    const datasetC = createEntityId();
    const uploader1 = createEntityId();
    const uploader2 = createEntityId();

    const configA = await repo.create({
      data: {
        teamId,
        datasetId: datasetA,
        fileName: 'v1.csv',
        size: 100,
        uploaderId: uploader1,
        version: 1,
        enabled: true,
        emptyVersions: []
      }
    });

    // CAS expectedVersion 不匹配时拒绝更新
    await expect(
      repo.activateVersion({
        data: {
          id: configA._id,
          teamId,
          datasetId: datasetA,
          expectedVersion: 99,
          version: 2,
          fileName: 'v2.csv'
        }
      })
    ).resolves.toBe(false);

    // CAS 匹配时激活新版本并写入 emptyVersions
    const t2 = new Date('2026-04-01T00:00:00.000Z');
    await expect(
      repo.activateVersion({
        data: {
          id: configA._id,
          teamId,
          datasetId: datasetA,
          expectedVersion: 1,
          version: 2,
          fileName: 'v2.csv',
          size: 256,
          uploadTime: t2,
          uploaderId: uploader2,
          emptyVersions: [1, 2],
          updateTime: t2
        }
      })
    ).resolves.toBe(true);

    const afterActivate = await repo.findById({ id: configA._id });
    expect(afterActivate).toMatchObject({
      version: 2,
      enabled: true,
      fileName: 'v2.csv',
      size: 256,
      uploadTime: t2,
      uploaderId: uploader2,
      emptyVersions: [1, 2]
    });

    // pullEmptyVersions 幂等移除指定空版本
    await expect(
      repo.pullEmptyVersions({
        id: configA._id,
        teamId,
        datasetId: datasetA,
        expectedVersion: 2,
        versions: [1, 1]
      })
    ).resolves.toBe(true);
    expect((await repo.findById({ id: configA._id }))?.emptyVersions).toEqual([2]);

    await expect(
      repo.pullEmptyVersions({
        id: configA._id,
        teamId,
        datasetId: datasetA,
        expectedVersion: 2,
        versions: []
      })
    ).resolves.toBe(false);

    // 历史 emptyVersions: null 记录执行 pullEmptyVersions 不得触发 Mongo BadValue 崩溃，安全返回 false
    const legacyNullId = createEntityId();
    const legacyNullDatasetId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetSynonymCollectionName,
      row: {
        _id: new Types.ObjectId(legacyNullId),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(legacyNullDatasetId),
        version: 2,
        enabled: true,
        emptyVersions: null,
        schemaVersion: 2,
        updateTime: t2
      }
    });
    await expect(
      repo.pullEmptyVersions({
        id: legacyNullId,
        teamId,
        datasetId: legacyNullDatasetId,
        expectedVersion: 2,
        versions: [1]
      })
    ).resolves.toBe(false);
    await repo.deleteByDatasets({ teamId, datasetId: legacyNullDatasetId });

    // disableVersion 原子清空文件字段并将 enabled 置为 false
    await expect(
      repo.disableVersion({
        data: {
          id: configA._id,
          teamId,
          datasetId: datasetA,
          expectedVersion: 1,
          version: 3
        }
      })
    ).resolves.toBe(false);

    await expect(
      repo.disableVersion({
        data: {
          id: configA._id,
          teamId,
          datasetId: datasetA,
          expectedVersion: 2,
          version: 3,
          emptyVersions: [2, 3]
        }
      })
    ).resolves.toBe(true);

    const afterDisable = await repo.findById({ id: configA._id });
    expect(afterDisable).toMatchObject({
      version: 3,
      enabled: false,
      emptyVersions: [2, 3]
    });
    expect(afterDisable?.fileName).toBeUndefined();
    expect(afterDisable?.size).toBeUndefined();
    expect(afterDisable?.uploadTime).toBeUndefined();
    expect(afterDisable?.uploaderId).toBeUndefined();

    // deleteByDatasets 单数/复数交集与隔离边界
    await repo.create({ data: { teamId, datasetId: datasetB, fileName: 'b.csv' } });
    await repo.create({ data: { teamId, datasetId: datasetC, fileName: 'c.csv' } });

    // datasetId 不在 datasetIds 中，交集为空 -> 删除 0 条
    await expect(
      repo.deleteByDatasets({
        teamId,
        datasetId: datasetA,
        datasetIds: [datasetB, datasetC]
      })
    ).resolves.toBe(0);

    // 交集命中 datasetA -> 仅删除 datasetA
    await expect(
      repo.deleteByDatasets({
        teamId,
        datasetId: datasetA,
        datasetIds: [datasetA, datasetB]
      })
    ).resolves.toBe(1);
    expect(await repo.findByTeamAndDataset({ teamId, datasetId: datasetA })).toBeNull();
    expect(await repo.findByTeamAndDataset({ teamId, datasetId: datasetB })).not.toBeNull();

    // 批量删除 datasetB & datasetC
    await expect(
      repo.deleteByDatasets({
        teamId,
        datasetIds: [datasetB, datasetC, 'invalid-id']
      })
    ).resolves.toBe(2);
    expect(await repo.findByTeamAndDataset({ teamId, datasetId: datasetB })).toBeNull();
    expect(await repo.findByTeamAndDataset({ teamId, datasetId: datasetC })).toBeNull();
  });

  it('maps duplicate (teamId, datasetId) violations to DbUniqueConflictError inside and outside transactions', async () => {
    const repo = injectRepo(DatasetSynonymRepoToken);
    const teamId = createEntityId();
    const datasetId = createEntityId();

    await repo.create({
      data: { teamId, datasetId, fileName: 'first.csv' }
    });

    await expect(
      repo.create({
        data: { teamId, datasetId, fileName: 'dup.csv' }
      })
    ).rejects.toThrow(DbUniqueConflictError);

    await expect(
      runInTransaction(async (tx) => {
        await repo.create({
          data: { teamId, datasetId, fileName: 'dup-in-tx.csv' },
          tx
        });
      })
    ).rejects.toThrow(DbUniqueConflictError);
  });

  it('normalizes legacy nullable fields and fails fast on corrupted single-row records', async () => {
    const repo = injectRepo(DatasetSynonymRepoToken);
    const teamId = createEntityId();
    const legacyDatasetId = createEntityId();
    const corruptDatasetId = createEntityId();
    const legacyId = createEntityId();
    const corruptId = createEntityId();

    await ctx.insertRawRow({
      table: DatasetSynonymCollectionName,
      row: {
        _id: new Types.ObjectId(legacyId),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(legacyDatasetId),
        fileName: null,
        size: null,
        uploadTime: null,
        uploaderId: null,
        version: 1,
        enabled: null,
        emptyVersions: null,
        schemaVersion: null,
        updateTime: new Date('2026-01-01T00:00:00.000Z')
      }
    });

    const legacyDoc = await repo.findById({ id: legacyId });
    expect(legacyDoc).toEqual({
      _id: legacyId,
      teamId,
      datasetId: legacyDatasetId,
      fileName: undefined,
      size: undefined,
      uploadTime: undefined,
      uploaderId: undefined,
      version: 1,
      enabled: false,
      emptyVersions: [],
      schemaVersion: DatasetSynonymSchemaVersion,
      updateTime: new Date('2026-01-01T00:00:00.000Z')
    });

    const missingEnabledId = createEntityId();
    const missingEnabledDatasetId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetSynonymCollectionName,
      row: {
        _id: new Types.ObjectId(missingEnabledId),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(missingEnabledDatasetId),
        version: 1,
        updateTime: new Date('2026-01-02T00:00:00.000Z')
      }
    });
    const missingEnabledExpected = {
      _id: missingEnabledId,
      teamId,
      datasetId: missingEnabledDatasetId,
      fileName: undefined,
      size: undefined,
      uploadTime: undefined,
      uploaderId: undefined,
      version: 1,
      enabled: false,
      emptyVersions: [],
      schemaVersion: DatasetSynonymSchemaVersion,
      updateTime: new Date('2026-01-02T00:00:00.000Z')
    };
    expect(await repo.findById({ id: missingEnabledId })).toEqual(missingEnabledExpected);
    expect(await repo.findByTeamAndDataset({ teamId, datasetId: missingEnabledDatasetId })).toEqual(
      missingEnabledExpected
    );

    await ctx.insertRawRow({
      table: DatasetSynonymCollectionName,
      row: {
        _id: new Types.ObjectId(corruptId),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(corruptDatasetId),
        version: 'corrupted-version',
        updateTime: new Date()
      }
    });

    await expect(repo.findById({ id: corruptId })).rejects.toThrow(DbRecordCorruptedError);
    await expect(
      repo.findByTeamAndDataset({ teamId, datasetId: corruptDatasetId })
    ).rejects.toThrow(DbRecordCorruptedError);
  });

  it('supports real transaction commit/afterCommit, rollback, active-tx read visibility, and rejects mismatched DbSession', async () => {
    const repo = injectRepo(DatasetSynonymRepoToken);
    const teamId = createEntityId();
    const datasetCommitted = createEntityId();
    const datasetRolledBack = createEntityId();
    const afterCommitSpy = vi.fn();

    const committed = await runInTransaction(async (tx) => {
      tx.afterCommit(afterCommitSpy);
      const created = await repo.create({
        data: { teamId, datasetId: datasetCommitted, fileName: 'tx-commit.csv' },
        tx
      });
      // 即使传入 useReadReplica: true，活跃事务内仍优先读本事务未提交写入
      const visibleInTx = await repo.findById({
        id: created._id,
        tx,
        useReadReplica: true
      });
      expect(visibleInTx?._id).toBe(created._id);
      return created;
    });

    expect(afterCommitSpy).toHaveBeenCalledTimes(1);
    expect(await repo.findById({ id: committed._id })).toEqual(committed);

    const abortedCallback = vi.fn();
    await expect(
      runInTransaction(async (tx) => {
        tx.afterCommit(abortedCallback);
        await repo.create({
          data: { teamId, datasetId: datasetRolledBack, fileName: 'tx-rollback.csv' },
          tx
        });
        throw new Error('force rollback');
      })
    ).rejects.toThrow('force rollback');

    expect(abortedCallback).not.toHaveBeenCalled();
    expect(await repo.findByTeamAndDataset({ teamId, datasetId: datasetRolledBack })).toBeNull();

    const wrongDialectTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: {}
    }).session;
    await expect(repo.findById({ id: committed._id, tx: wrongDialectTx })).rejects.toThrow(
      DbConfigurationError
    );

    const wrongDatasourceTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'log',
      nativeTx: {}
    }).session;
    await expect(repo.findById({ id: committed._id, tx: wrongDatasourceTx })).rejects.toThrow(
      DbConfigurationError
    );
  });
});
